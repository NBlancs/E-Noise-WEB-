---
title: E-Noise ML Service
emoji: 🔊
colorFrom: green
colorTo: blue
sdk: docker
app_port: 7860
pinned: false
---
<!-- The block above is read by Hugging Face Spaces (Docker SDK). Leave it at the very top. -->

# Project E-Noise ML classification service

A small FastAPI microservice that classifies a short audio clip into one of
this project's five noise categories (`Loud Conversation`, `Mobile Phone Noise`,
`Music`, `Impact Noise`, `Ambient Baseline`) using Google's pretrained **YAMNet**
model (521-class AudioSet classifier, loaded from TensorFlow Hub). The backend
uses this label to describe a violation confirmed by sustained dB readings.

The Node backend (`server/`) never runs inference itself — it forwards
each WAV clip it receives from a table's ESP32 node over MQTT to this
service's `/classify` endpoint and stores only the classification result.
The service decodes clips in memory and discards them after inference.

## Model and validation status

This maps YAMNet's 521 pretrained AudioSet classes to the project's 5
categories with explicit class-name lists plus two index ranges
(`category_mapping.py`). Phase 6 uses the original model weights. Automated
tests verify the classification rules and audio input contract with fixtures.
Classification accuracy on the MAX4466 prototype still needs physical testing.

## Setup

```bash
cd ml-service
python -m venv .venv
.venv\Scripts\activate          # macOS/Linux: source .venv/bin/activate
pip install -r requirements.txt
uvicorn app:app --host 127.0.0.1 --port 8001
```

The API expects the service on **port 8001** (`ML_SERVICE_URL=http://localhost:8001`).
`127.0.0.1` keeps it reachable only from this computer (and through the
Cloudflare tunnel); `0.0.0.0` would open it to everyone on the same Wi-Fi.

First run downloads YAMNet from TensorFlow Hub (~15 MB) and caches it
locally (`TFHUB_CACHE_DIR`, defaults to a temp dir — set that env var to
pin it somewhere persistent so it isn't re-downloaded every restart).

Point the Node backend at it via `server/.env`:
```
ML_SERVICE_URL=http://localhost:8001
ML_API_KEY=            # optional locally; must match the service's ML_API_KEY
```

### Environment variables

| Name | Default | Purpose |
|---|---|---|
| `ML_API_KEY` | empty | Shared secret. When set, `/classify` needs the header `X-API-Key: <value>`. Always set it on Hugging Face (Spaces are public). |
| `TFHUB_CACHE_DIR` | temp dir | Where YAMNet is cached. |
| `YAMNET_URL` | `https://tfhub.dev/google/yamnet/1` | Model location (rarely changed). |
| `MIN_CONFIDENCE` | `0.5` | Default minimum score for direct requests. The backend forwards its configured minimum on each classification request. |
| `AUDIO_INPUT_DIAGNOSTICS` | off | `1` logs rates, sample counts, channel counts, model dtype, and whether the rate was checked against firmware capture timing. |

### Classification diagnostics

Each `/classify` request emits one `classification` JSON event. It records
the top five YAMNet classes with scores and mapped categories, the winning
category and score, the threshold used, and the clip outcome. Rejected
requests or failed inference have an empty top-five list and a fixed failure
reason. The event contains no clip, sample values, request identity, or API
key. Phase 6 removed the former raw-clip debug mode.

### Troubleshooting: "contains neither 'saved_model.pb' nor 'saved_model.pbtxt'"

An earlier YAMNet download was interrupted (laptop asleep, Wi-Fi dropped) and
left a half-empty folder in the TF Hub cache. The service now repairs this by
itself: it logs `Cached YAMNet at ... is incomplete`, deletes that one folder
(only if it is inside the TF Hub cache and has no `saved_model.pb`; see
`model_cache.py`) and downloads the model again (~15 MB, needs internet).

If it still fails (e.g. no internet), delete the folder by hand and start again:

```powershell
Remove-Item -Recurse -Force "$env:TEMP\tfhub_modules\9616fd04ec2360621642ef9455b84f4b668e219e"
```

Use the folder named in the error. With `TFHUB_CACHE_DIR` set, it is inside that folder instead.

## Deploying on Hugging Face Spaces (free CPU)

1. Create a new Space -> SDK **Docker** -> blank template, hardware **CPU basic (free)**.
2. Push the contents of this `ml-service/` folder (not the whole repo) to the Space's git repo.
   The `Dockerfile` installs the requirements, downloads YAMNet during the build and
   listens on port 7860.
3. In the Space -> Settings -> **Variables and secrets**, add a secret `ML_API_KEY`
   (a long random string). Put the same value in the backend's `ML_API_KEY`.
4. The Space URL is `https://<username>-<space-name>.hf.space`; set that as
   `ML_SERVICE_URL` on the backend. Check `https://<...>.hf.space/health`.

Free Spaces go to sleep when unused and take a while to wake up. The backend
gives up on a classification request after 15 s and can still confirm
General Noise violations from the readings.

## API

### `POST /classify`
Send up to 2 MB of WAV audio with `Content-Type: audio/wav`. Include
`X-API-Key` if the service requires it. The backend sends `X-Min-Confidence`
with its configured threshold. The service checks reported capture timing
when present and resamples to 16 kHz mono float32 on a fixed amplitude scale.
Legacy WAV files still decode using their declared rate. [Capture timing and verification](../docs/YAMNET_CAPTURE.md)

Response:
```json
{ "category": "Loud Conversation", "confidence": 0.81, "top_class": "Conversation" }
```
`category` is one of the five project categories or `Unclassified`. A clip
is Unclassified when available windows fail to agree on a clear category.
The API still reports the strongest category score and a representative
AudioSet class. The backend uses reliable clips to describe the violation
and records General Noise when the available clips are inconclusive.

### `GET /health`
Returns `{"status": "ok", "model_loaded": true}` once YAMNet has finished
loading (loading happens once at startup, not per-request).

## How the mapping works

`category_mapping.py` assigns every one of YAMNet's 521 classes explicitly:
- **Loud Conversation**: Speech, Conversation, Shout, Yell, Bellow, Whoop,
  Screaming, Laughter, Giggle, Snicker, Belly laugh, Chuckle,
  Chatter, Hubbub, and Children shouting (20 classes). Crying,
  whispering, sighing, coughing are deliberately not included.
- **Mobile Phone Noise**: Telephone bell ringing, Ringtone,
  Telephone dialing, Dial tone, Busy signal (5). Not Vibration, Doorbell,
  Water tap, Engine knocking, alarms or beeps.
- **Music**: the class-map ranges 24-31 (Singing ... Rapping) and 132-276
  (Music ... Scary music), minus bells, chimes and a tuning fork (-> Ambient)
  and rattle / scratching / guitar tapping (-> Impact) (142).
- **Impact Noise**: Door, Slam, Knock, Tap, Bang, Thump, Smash, Breaking,
  Glass, Dishes, Cutlery, Drawer, Cupboard, Scrape, Clatter... (34).
- **Ambient Baseline**: everything else (typing, air conditioning, fans,
  traffic, footsteps, vibration, wind, silence...) (320).

`verify_class_map()` checks the loaded class map against the expected names
at the range boundaries, so a different model version can't silently shift
the indexes. `python category_mapping.py` prints the boundary names and the
bucket sizes; `python -m unittest discover -s tests` runs the 16 mapping
tests over all 521 classes (`tests/yamnet_class_map.csv` is the model's own
class map).

The service takes the strongest class per category in each complete YAMNet
window. A window votes only if its best category meets `MIN_CONFIDENCE` and
leads the runner-up by at least 0.10. A category must win a strict majority
of the windows and meet the confidence threshold on average. Two-second
firmware clips yield three complete windows. The overlap margin is provisional
and needs validation on recordings from the installed MAX4466 nodes. Music
has the same category whether played from a phone or another source.

During the physical MAX4466 check, compare each known test sound with its
top five classes, clip outcome, and final incident result. Keep the numeric
and categorical observations. Test similar or mixed sounds as separate
cases because the general AudioSet mapping can confuse them.
