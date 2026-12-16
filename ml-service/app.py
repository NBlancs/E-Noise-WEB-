"""
Project E-Noise ML classification service.

Loads YAMNet once at startup, exposes POST /classify for the Node backend
to forward WAV clips to. See README.md for setup and the mapping approach.

Security: when ML_API_KEY is set (always set it on Hugging Face, where the
Space is public), /classify only accepts requests with the header
"X-API-Key: <ML_API_KEY>". /health stays open for uptime checks.
"""

import hmac
import io
import json
import logging
import math
import os
import shutil
import struct
from contextlib import asynccontextmanager
from fractions import Fraction

import numpy as np
import soundfile as sf
import tensorflow as tf
import tensorflow_hub as hub
from anyio import CapacityLimiter, to_thread
from fastapi import FastAPI, Request, HTTPException
from fastapi.responses import JSONResponse
from scipy.signal import butter, resample_poly, sosfilt
from starlette.requests import ClientDisconnect

from category_mapping import CATEGORIES, build_class_index_to_bucket, summarize_scores
from model_cache import broken_cache_dir

logging.basicConfig(level=logging.INFO)
log = logging.getLogger("ml-service")

YAMNET_SAMPLE_RATE = 16000  # YAMNet requires 16kHz mono float32 waveform input
MAX_UPLOAD_BYTES = 2 * 1024 * 1024  # a 1 s 16 kHz clip is ~32 KB; reject anything huge
MAX_WAV_RATE = 192000
YAMNET_URL = os.environ.get("YAMNET_URL", "https://tfhub.dev/google/yamnet/1")
API_KEY = os.environ.get("ML_API_KEY", "")
AUDIO_INPUT_DIAGNOSTICS = os.environ.get("AUDIO_INPUT_DIAGNOSTICS") == "1"
CONDITION_HPF_HZ = 80.0
NORMALIZE_TARGET_RMS = 0.18
NORMALIZE_GATE_RMS = 0.002
NORMALIZE_MAX_GAIN = 20.0
NORMALIZE_PEAK_CEILING = 0.95
_HPF_SOS = butter(2, CONDITION_HPF_HZ, btype="highpass", fs=YAMNET_SAMPLE_RATE, output="sos")


def _confidence_threshold(value: str) -> float:
    threshold = float(value)
    if not math.isfinite(threshold) or not 0 <= threshold <= 1:
        raise ValueError("Confidence threshold must be between 0 and 1.")
    return threshold


MIN_CONFIDENCE = _confidence_threshold(os.environ.get("MIN_CONFIDENCE", "0.5"))
_state = {"model": None, "class_buckets": None}
_inference_limit = CapacityLimiter(1)


@asynccontextmanager
async def lifespan(_app):
    load_model()
    yield


app = FastAPI(title="Project E-Noise ML Service", lifespan=lifespan)


def _load_yamnet():
    """hub.load(), repairing a half-downloaded model once (see model_cache.py)."""
    try:
        return hub.load(YAMNET_URL)
    except ValueError as err:
        broken = broken_cache_dir(str(err))
        if not broken:
            raise
        log.warning("Cached YAMNet at %s is incomplete (interrupted download). Deleting it and downloading again.", broken)
        shutil.rmtree(broken)
        return hub.load(YAMNET_URL)


def load_model():
    log.info("Loading YAMNet from TensorFlow Hub (first run downloads ~15MB)...")
    model = _load_yamnet()

    class_map_path = model.class_map_path().numpy().decode("utf-8")
    class_names = _load_class_names(class_map_path)
    class_buckets = build_class_index_to_bucket(class_names)

    _state["model"] = model
    _state["class_names"] = class_names
    _state["class_buckets"] = class_buckets
    log.info("YAMNet loaded (%d classes mapped to %d categories; class map indexes verified).", len(class_names), len(CATEGORIES))
    if not API_KEY:
        log.warning("ML_API_KEY is not set: /classify accepts requests from anyone. Set it when deploying.")


def _load_class_names(class_map_csv_path: str) -> list[str]:
    import csv

    names = []
    with tf.io.gfile.GFile(class_map_csv_path) as f:
        reader = csv.reader(f)
        next(reader)  # header: index,mid,display_name
        for row in reader:
            names.append(row[2])
    return names


@app.get("/health")
def health():
    return {"status": "ok", "model_loaded": _state["model"] is not None}


@app.post("/classify")
async def classify(request: Request):
    diagnostic = {"event": "classification", "top_five": [], "winning_category": None, "winning_confidence": None}
    outcome = "Unavailable"
    status = 503
    try:
        if API_KEY and not hmac.compare_digest(request.headers.get("x-api-key", "").encode(), API_KEY.encode()):
            raise HTTPException(status_code=401, detail="Missing or wrong X-API-Key header.")
        if _state["model"] is None:
            raise HTTPException(status_code=503, detail="Model still loading, try again shortly.")

        override = request.headers.get("x-min-confidence")
        try:
            threshold = MIN_CONFIDENCE if override is None else _confidence_threshold(override)
        except ValueError:
            raise HTTPException(status_code=400, detail="Invalid confidence threshold.") from None
        diagnostic["min_confidence"] = threshold

        raw_bytes = await _read_clip(request)
        result, scores = await to_thread.run_sync(_classify_clip, raw_bytes, threshold, limiter=_inference_limit)
        diagnostic.update(scores)
        outcome = result["category"]
        status = 200
        return JSONResponse(result)
    except HTTPException as exc:
        status = exc.status_code
        if status < 500:
            outcome = "Rejected"
        diagnostic["reason"] = exc.detail
        raise
    finally:
        log.info("%s", json.dumps({**diagnostic, "outcome": outcome, "http_status": status}, allow_nan=False))


async def _read_clip(request: Request) -> bytes:
    content_length = request.headers.get("content-length")
    if content_length is not None:
        try:
            announced_size = int(content_length)
            if announced_size < 0:
                raise ValueError
        except ValueError:
            raise HTTPException(status_code=400, detail="Invalid Content-Length header.") from None
        if announced_size > MAX_UPLOAD_BYTES:
            raise HTTPException(status_code=413, detail="Audio clip is too large.")

    body = bytearray()
    try:
        async for chunk in request.stream():
            if len(body) + len(chunk) > MAX_UPLOAD_BYTES:
                raise HTTPException(status_code=413, detail="Audio clip is too large.")
            body.extend(chunk)
    except ClientDisconnect:
        raise HTTPException(status_code=400, detail="Incomplete request body.") from None
    if not body:
        raise HTTPException(status_code=400, detail="Empty request body.")
    return bytes(body)


def _classify_clip(raw_bytes: bytes, threshold: float):
    try:
        waveform = _decode_wav_to_yamnet_input(raw_bytes)
    except (sf.LibsndfileError, ValueError):
        raise HTTPException(status_code=400, detail="Invalid WAV audio or capture timing.") from None
    waveform = _condition_waveform_for_yamnet(waveform)

    try:
        scores, _embeddings, _spectrogram = _state["model"](waveform)
        frames = scores.numpy()
        class_names, class_buckets = _state["class_names"], _state["class_buckets"]
        if (
            frames.ndim != 2 or not len(frames) or frames.shape[1] != len(class_names)
            or not np.isfinite(frames).all() or np.any((frames < 0) | (frames > 1))
        ):
            raise ValueError("Invalid model scores.")
        # YAMNet's 0.96 s patches span 0.975 s of samples including the
        # spectrogram edge. Ignore its zero-padded final patch when possible.
        full_windows = max(1, 1 + (len(waveform) - 15600) // 7680)
        return summarize_scores(frames[:full_windows], class_names, class_buckets, threshold)
    except Exception:  # Inference failure affects only this optional clip.
        raise HTTPException(status_code=503, detail="YAMNet inference unavailable.") from None


def _wav_capture_timing(raw_bytes: bytes) -> tuple[int, int] | None:
    """Read the optional firmware 'enrt' RIFF chunk (PCM frames, elapsed µs)."""
    if len(raw_bytes) < 12 or raw_bytes[:4] != b"RIFF" or raw_bytes[8:12] != b"WAVE":
        return None
    riff_end = struct.unpack_from("<I", raw_bytes, 4)[0] + 8
    if not 12 <= riff_end <= len(raw_bytes):
        raise ValueError("Truncated RIFF container.")
    pos = 12
    timing = None
    while pos + 8 <= riff_end:
        chunk_type, size = struct.unpack_from("<4sI", raw_bytes, pos)
        pos += 8
        if pos + size > riff_end:
            raise ValueError("Truncated RIFF chunk.")
        if chunk_type == b"enrt":
            if size != 8 or timing is not None:
                raise ValueError("Invalid capture timing chunk.")
            timing = struct.unpack_from("<II", raw_bytes, pos)
        pos += size + (size % 2)
    return timing


def _decode_wav_to_yamnet_input(raw_bytes: bytes) -> np.ndarray:
    """Return finite, mono float32 at YAMNet's 16 kHz input rate."""
    with sf.SoundFile(io.BytesIO(raw_bytes)) as wav:
        if wav.format not in {"WAV", "WAVEX", "RF64"}:
            raise ValueError("Expected WAV audio.")
        sample_rate = wav.samplerate
        input_frames = wav.frames
        if not 0 < sample_rate <= MAX_WAV_RATE or input_frames * YAMNET_SAMPLE_RATE > MAX_UPLOAD_BYTES * sample_rate:
            raise ValueError("Decoded audio is too long.")
        timing = _wav_capture_timing(raw_bytes)
        duration = Fraction(input_frames, sample_rate)
        if timing is not None:
            pcm_frames, elapsed_us = timing
            if pcm_frames != input_frames or not pcm_frames or not elapsed_us:
                raise ValueError("Capture timing and WAV length disagree.")
            duration = Fraction(elapsed_us, 1_000_000)
            # The firmware writes its observed rate rounded to the nearest Hz.
            if abs(Fraction(pcm_frames, 1) / duration - sample_rate) > Fraction(1, 2):
                raise ValueError("Capture timing and WAV rate disagree.")
        data = wav.read(dtype="float32")
    if data.size == 0 or len(data) != input_frames or not np.isfinite(data).all():
        raise ValueError("Empty waveform or non-finite samples.")

    input_channels = 1 if data.ndim == 1 else data.shape[1]
    if data.ndim > 1:
        data = data.mean(axis=1, dtype=np.float64).astype(np.float32)

    # PCM decoding provides a fixed scale. Clip float WAVs and filter
    # overshoot to the input range without independently normalizing peaks.
    np.clip(data, -1.0, 1.0, out=data)
    exact_target_frames = duration * YAMNET_SAMPLE_RATE
    if exact_target_frames > MAX_UPLOAD_BYTES:
        raise ValueError("Decoded audio is too long.")
    if exact_target_frames != input_frames:
        ratio = exact_target_frames / input_frames
        if timing is not None:
            ratio = ratio.limit_denominator(YAMNET_SAMPLE_RATE)
        data = resample_poly(data, ratio.numerator, ratio.denominator)[:max(1, round(exact_target_frames))]
        np.clip(data, -1.0, 1.0, out=data)
    data = np.ascontiguousarray(data, dtype=np.float32)
    if AUDIO_INPUT_DIAGNOSTICS:
        log.info(
            "Audio input source_hz=%.3f source_frames=%d source_channels=%d timing=%s "
            "model_hz=%d model_samples=%d model_channels=1 model_dtype=%s",
            input_frames / duration, input_frames, input_channels,
            "capture_report" if timing is not None else "header_only",
            YAMNET_SAMPLE_RATE, len(data), data.dtype,
        )
    return data


def _condition_waveform_for_yamnet(waveform: np.ndarray) -> np.ndarray:
    """Remove DC/low-frequency hum and boost quiet clips to YAMNet's operating range."""
    data = waveform.astype(np.float64) - np.mean(waveform, dtype=np.float64)
    data = sosfilt(_HPF_SOS, data)
    input_rms = float(np.sqrt(np.mean(data * data)))
    peak = float(np.max(np.abs(data))) if data.size else 0.0
    gain = 1.0
    if input_rms >= NORMALIZE_GATE_RMS and peak > 0.0:
        candidate = min(
            NORMALIZE_TARGET_RMS / input_rms,
            NORMALIZE_MAX_GAIN,
            NORMALIZE_PEAK_CEILING / peak,
        )
        if candidate > 1.0:
            gain = candidate
            data = data * gain
    np.clip(data, -1.0, 1.0, out=data)
    conditioned = np.ascontiguousarray(data, dtype=np.float32)
    if AUDIO_INPUT_DIAGNOSTICS:
        conditioned_rms = float(np.sqrt(np.mean(conditioned.astype(np.float64) ** 2)))
        log.info(
            "Audio conditioning input_rms=%.5f conditioned_rms=%.5f peak=%.5f gain=%.2fx",
            input_rms, conditioned_rms, peak, gain,
        )
    return conditioned
