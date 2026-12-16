import asyncio
import io
import os
import struct
import sys
import unittest
from pathlib import Path
from unittest import mock

import numpy as np
import soundfile as sf
from fastapi import Request

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import app as service


def wav_bytes(samples, rate, subtype="PCM_16"):
    stream = io.BytesIO()
    sf.write(stream, samples, rate, format="WAV", subtype=subtype)
    return stream.getvalue()


def tone(samples, rate, frequency=1000, amplitude=0.7):
    return (amplitude * np.sin(2 * np.pi * frequency * np.arange(samples) / rate)).astype(np.float32)


def add_capture_report(raw, frames, duration_us):
    # Place the chunk before data, as the firmware does.
    chunk = struct.pack("<4sIII", b"enrt", 8, frames, duration_us)
    return raw[:4] + struct.pack("<I", len(raw) + len(chunk) - 8) + raw[8:36] + chunk + raw[36:]


class AudioInputTests(unittest.TestCase):
    def test_native_rate_and_pcm_limits(self):
        data = np.array([-32768, -16384, 0, 16384, 32767], dtype=np.int16)
        result = service._decode_wav_to_yamnet_input(wav_bytes(data, 16000))
        self.assertEqual(result.dtype, np.float32)
        self.assertTrue(result.flags.c_contiguous)
        np.testing.assert_array_equal(result, data / 32768.0)

    def test_measured_clock_offset_is_resampled(self):
        # A firmware clip with 16,000 samples captured at 15,842 samples/s
        # lasts ~1.010 seconds. A 16,000 Hz header would conceal the offset.
        duration_us = 1010000
        raw = wav_bytes(tone(16000, 16000 * 1_000_000 / duration_us), 15842)
        result = service._decode_wav_to_yamnet_input(add_capture_report(raw, 16000, duration_us))
        self.assertEqual(result.shape, (16160,))
        self.assertEqual(result.dtype, np.float32)
        peak_bin = np.argmax(np.abs(np.fft.rfft(result)))
        self.assertAlmostEqual(peak_bin * 16000 / len(result), 1000, delta=1)

    def test_inconsistent_or_invalid_capture_metadata_is_rejected(self):
        raw = wav_bytes(np.zeros(16000, dtype=np.float32), 16000)
        for frames, duration_us in ((16000, 1010000), (15999, 1000000), (16000, 0)):
            with self.subTest(frames=frames, duration_us=duration_us), self.assertRaises(ValueError):
                service._decode_wav_to_yamnet_input(add_capture_report(raw, frames, duration_us))
        report = add_capture_report(raw, 16000, 1000000)
        with self.assertRaises(ValueError):
            service._decode_wav_to_yamnet_input(add_capture_report(report, 16000, 1000000))
        with self.assertRaises(ValueError):
            service._decode_wav_to_yamnet_input(report[:-2])

    def test_stereo_float_is_mixed_clipped_and_resampled(self):
        samples = np.array([[-3, -1], [-0.5, 0.5], [1, 3]], dtype=np.float32)
        native = service._decode_wav_to_yamnet_input(wav_bytes(samples, 16000, "FLOAT"))
        np.testing.assert_array_equal(native, [-1, 0, 1])
        result = service._decode_wav_to_yamnet_input(wav_bytes(samples, 8000, "FLOAT"))
        self.assertEqual(result.shape, (6,))
        self.assertEqual(result.dtype, np.float32)
        self.assertLessEqual(np.max(np.abs(result)), 1.0)

    def test_antialiasing_and_fixed_scale_at_48khz(self):
        for amplitude in (0.1, 0.4):
            audio = tone(48000, 48000, amplitude=amplitude) + tone(48000, 48000, 12000, amplitude)
            result = service._decode_wav_to_yamnet_input(wav_bytes(audio, 48000))
            self.assertEqual(result.shape, (16000,))
            spectrum = 2 * np.abs(np.fft.rfft(result)) / len(result)
            self.assertAlmostEqual(spectrum[1000], amplitude, delta=0.002)
            self.assertLess(spectrum[4000], 0.002, "12 kHz component must not alias to 4 kHz")

    def test_rejects_empty_nonfinite_and_unreasonable_duration(self):
        for samples, rate in (
            ([], 16000), ([np.nan], 16000), ([np.inf], 16000), (np.zeros(1000), 1)
        ):
            with self.subTest(rate=rate, samples=len(samples)), self.assertRaises(ValueError):
                service._decode_wav_to_yamnet_input(wav_bytes(np.asarray(samples), rate, "FLOAT"))

    def test_classify_passes_the_converted_waveform_to_the_model(self):
        class Scores:
            def numpy(self):
                return np.array([[0.7]], dtype=np.float32)

        raw = wav_bytes(tone(16000, 15842), 15842)

        async def receive():
            return {"type": "http.request", "body": raw}

        fake_model = mock.Mock(return_value=(Scores(), None, None))
        model_state = {
            "model": fake_model, "class_names": ["Music"], "class_buckets": ["Music"],
        }
        with (
            mock.patch.object(service, "_state", model_state),
            mock.patch.object(service, "API_KEY", ""),
        ):
            response = asyncio.run(service.classify(Request({"type": "http", "headers": []}, receive)))
        waveform = fake_model.call_args.args[0]
        self.assertEqual(response.status_code, 200)
        self.assertEqual(waveform.shape, (16160,))
        self.assertEqual(waveform.dtype, np.float32)
        self.assertTrue(np.isfinite(waveform).all())
        self.assertLessEqual(np.max(np.abs(waveform)), 1.0)

    @unittest.skipUnless(os.getenv("ENOISE_TEST_YAMNET_DIR"), "Set ENOISE_TEST_YAMNET_DIR to a cached YAMNet v1")
    def test_actual_pretrained_yamnet_accepts_normalized_input(self):
        model = service.hub.load(os.environ["ENOISE_TEST_YAMNET_DIR"])
        raw = wav_bytes(tone(16000, 16000 / 1.01), 15842)
        waveform = service._decode_wav_to_yamnet_input(add_capture_report(raw, 16000, 1010000))
        scores, embeddings, spectrogram = model(waveform)
        self.assertEqual(scores.shape[-1], 521)
        self.assertEqual(embeddings.shape[-1], 1024)
        self.assertEqual(spectrogram.shape[-1], 64)
        self.assertTrue(np.isfinite(scores.numpy()).all())


class ConditioningTests(unittest.TestCase):
    def test_quiet_tone_is_boosted_without_clipping(self):
        # Amplitude 0.02 * sqrt(2) yields rms ~= 0.02, matching MAX4466 ~68 dB levels.
        quiet = tone(32000, 16000, frequency=1000, amplitude=0.02 * np.sqrt(2))
        result = service._condition_waveform_for_yamnet(quiet)
        rms = float(np.sqrt(np.mean(result.astype(np.float64) ** 2)))
        self.assertEqual(result.dtype, np.float32)
        self.assertTrue(result.flags.c_contiguous)
        self.assertAlmostEqual(rms, service.NORMALIZE_TARGET_RMS, delta=0.01)
        self.assertLessEqual(np.max(np.abs(result)), 1.0)

    def test_near_silent_signal_is_not_amplified(self):
        silent = tone(32000, 16000, frequency=1000, amplitude=0.0005 * np.sqrt(2))
        result = service._condition_waveform_for_yamnet(silent)
        rms = float(np.sqrt(np.mean(result.astype(np.float64) ** 2)))
        self.assertLess(rms, 0.001)

    def test_already_loud_signal_is_not_attenuated(self):
        loud = tone(32000, 16000, frequency=1000, amplitude=0.30 * np.sqrt(2))
        result = service._condition_waveform_for_yamnet(loud)
        rms = float(np.sqrt(np.mean(result.astype(np.float64) ** 2)))
        self.assertAlmostEqual(rms, 0.30, delta=0.01)

    def test_high_crest_factor_pulse_respects_peak_ceiling(self):
        pulse = np.zeros(32000, dtype=np.float32)
        pulse[8000:8040] = 0.20 * np.sin(2 * np.pi * 1000 * np.arange(40) / 16000)
        result = service._condition_waveform_for_yamnet(pulse)
        self.assertLessEqual(float(np.max(np.abs(result))), service.NORMALIZE_PEAK_CEILING + 1e-4)

    def test_dc_offset_and_60hz_hum_are_attenuated_while_1khz_passes(self):
        t = np.arange(32000, dtype=np.float32) / 16000.0
        hum_and_tone = 0.25 + 0.1 * np.sin(2 * np.pi * 60 * t) + 0.1 * np.sin(2 * np.pi * 1000 * t)
        result = service._condition_waveform_for_yamnet(hum_and_tone.astype(np.float32))
        # Inspect steady-state second half to avoid initial filter transient.
        steady = result[16000:]
        spectrum = 2 * np.abs(np.fft.rfft(steady)) / len(steady)
        freqs = np.fft.rfftfreq(len(steady), 1 / 16000)
        self.assertLess(abs(float(np.mean(steady))), 0.005)
        amp_60 = float(spectrum[np.argmin(np.abs(freqs - 60))])
        amp_1k = float(spectrum[np.argmin(np.abs(freqs - 1000))])
        self.assertLess(amp_60, 0.55 * amp_1k)
        self.assertGreater(amp_1k, 0.18)
