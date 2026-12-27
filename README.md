# TRANSLAT KHMER AI STUDIO PRO 2027.4

## Included
- Whisper speech recognition with automatic language detection.
- Gemini translation into conversational Khmer.
- Khmer male (`km-KH-PisethNeural`) and female (`km-KH-SreymomNeural`) TTS selection.
- Per-utterance TTS timing fit, with bounded time-stretch to reduce drift.
- Original audio kept quietly under Khmer dubbing (configurable).
- Optional sampled-frame OCR; recognized on-screen text is translated into Khmer SRT subtitles.
- FastAPI upload/job/status/download endpoints and mobile-friendly web interface.

## Important limitations
- A selected male/female voice is currently used for all dialogue. Automatic speaker diarization and per-character voice assignment are not implemented.
- Timing fit aligns each generated utterance to the recognized speech interval, but it is not phoneme-level lip synchronization. Perfect mouth/gesture matching cannot be guaranteed.
- OCR subtitles are written to the SRT file; OCR text is not painted over the original video frames.
- OCR quality depends on Tesseract language packs, text size, motion blur, and sampling rate.
- Whisper/Gemini/TTS accuracy depends on audio quality, network access, model availability, and API quota. No system can promise 100% accuracy for every video.

## Server requirements
- Python 3.11+
- FFmpeg + FFprobe
- Tesseract OCR plus required language packs (for OCR)
- CPU/RAM appropriate for the selected Whisper model; `medium` is more accurate but slower. Set `WHISPER_MODEL=small` for lower-resource servers.
- `GEMINI_API_KEY` environment variable from Google AI Studio

## Install (Ubuntu/Debian)
```bash
sudo apt-get update
sudo apt-get install -y ffmpeg tesseract-ocr tesseract-ocr-eng tesseract-ocr-chi-sim tesseract-ocr-tha tesseract-ocr-vie tesseract-ocr-jpn tesseract-ocr-kor
python -m venv .venv
source .venv/bin/activate
pip install -r requirements.txt
export GEMINI_API_KEY='YOUR_KEY'
uvicorn main:app --host 0.0.0.0 --port 8000
```

## Environment variables
- `GEMINI_API_KEY` required
- `GEMINI_TEXT_MODEL` default `gemini-2.5-flash`
- `WHISPER_MODEL` default `medium` (use `small` to reduce CPU/RAM)
- `WHISPER_COMPUTE_TYPE` default `int8`
- `OCR_LANG` default `eng+chi_sim+tha+vie+jpn+kor`
- `KEEP_ORIGINAL_AUDIO` default `true`
- `ORIGINAL_AUDIO_VOLUME` default `0.10` (0.0–0.35)
- `MAX_UPLOAD_MB` default `1200`
- `DATA_DIR` default `/tmp/translat-khmer-studio`

## Deploy
Keep `main.py`, `index.html`, `requirements.txt`, and `README.md` in the same project root. Add `GEMINI_API_KEY` in the hosting provider's secret environment settings; do not put it in HTML or source control.
