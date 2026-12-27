# TRANSLAT KHMER AI STUDIO PRO 2027 — V2

## Files
- `main.py` — FastAPI backend, Gemini translation, Faster-Whisper speech recognition, Khmer TTS, FFmpeg render and downloads.
- `index.html` — responsive Khmer UI.
- `requirements.txt`, `apt.txt`, `render.yaml` — deployment configuration.

## Render setup
1. Upload all files to the root of a new GitHub repository.
2. Create a Render Web Service from that repository.
3. Add `GEMINI_API_KEY` in Render Environment. Never put the key in HTML or GitHub.
4. Deploy with `pip install -r requirements.txt` and `uvicorn main:app --host 0.0.0.0 --port $PORT`.
5. Ensure FFmpeg is installed on the Render instance. `apt.txt` is included for Render native Python builds.
6. Choose a Render instance with enough RAM, CPU and disk. A 1–2 hour video may exceed free-tier limits.

## Environment variables
- `GEMINI_API_KEY` — required for translation.
- `GEMINI_TEXT_MODEL` — default `gemini-2.5-flash`; use a model enabled for your account.
- `WHISPER_MODEL` — default `small`; `base` uses less memory, `medium` may improve accuracy but needs more resources.
- `MAX_UPLOAD_MB` — default 1200.

## Important limitations
- Khmer TTS voice names are requested from Edge TTS and can change or become unavailable. The app reports provider errors; test voice availability on the deployed server.
- This version creates time-aligned utterance narration but speech duration may overlap nearby utterances. It is not professional lip-sync.
- Blur is a fixed rectangular area, not moving-subtitle OCR tracking.
- The original audio is mixed quietly under the Khmer narration. This can still need manual audio-level adjustment.
- Job state and uploaded files are local to the running instance. Restarting or redeploying can interrupt jobs; production deployment should use persistent storage and a task queue.
- API calls and speech recognition may incur costs or use significant compute.
- The label 2027 is the app version name, not a claim about unreleased future AI models.
