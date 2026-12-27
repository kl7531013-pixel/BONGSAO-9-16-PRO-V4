from __future__ import annotations

import os
import uuid
import shutil
import subprocess
import threading
import traceback
import asyncio
import json
from pathlib import Path
from typing import Any

from fastapi import FastAPI, UploadFile, File, Form, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse
from pydantic import BaseModel
from google import genai
import edge_tts

APP_DIR = Path(__file__).parent
DATA_DIR = Path(os.getenv("DATA_DIR", "/tmp/translat-khmer-studio"))
DATA_DIR.mkdir(parents=True, exist_ok=True)
MAX_MB = int(os.getenv("MAX_UPLOAD_MB", "1200"))
TEXT_MODEL = os.getenv("GEMINI_TEXT_MODEL", "gemini-2.5-flash")
WHISPER_MODEL = os.getenv("WHISPER_MODEL", "small")
WHISPER_COMPUTE = os.getenv("WHISPER_COMPUTE_TYPE", "int8")
TTS_RATE = os.getenv("KHMER_TTS_RATE", "+0%")
TTS_VOLUME = os.getenv("KHMER_TTS_VOLUME", "+15%")
KEEP_ORIGINAL_AUDIO = os.getenv("KEEP_ORIGINAL_AUDIO", "true").lower() == "true"
ORIGINAL_AUDIO_VOLUME = float(os.getenv("ORIGINAL_AUDIO_VOLUME", "0.10"))
_whisper_instance = None
_whisper_lock = threading.Lock()
# Read the current AI Studio key from the server environment; never hard-code it.
GEMINI_KEY_ENV = "GEMINI_API_KEY"
OCR_LANG = os.getenv("OCR_LANG", "eng+chi_sim+tha+vie+jpn+kor")
app = FastAPI(title="TRANSLAT KHMER AI STUDIO PRO", version="2027.4.0")
app.add_middleware(CORSMiddleware, allow_origins=["*"], allow_methods=["*"], allow_headers=["*"])

jobs: dict[str, dict[str, Any]] = {}
guard = threading.Lock()


class TranslateRequest(BaseModel):
    text: str
    source_lang: str = "auto"


def update_job(job_id: str, **values):
    with guard:
        if job_id in jobs:
            jobs[job_id].update(values)


def run(args: list[str], timeout: int | None = None) -> str:
    p = subprocess.run(args, capture_output=True, text=True, timeout=timeout)
    if p.returncode:
        raise RuntimeError((p.stderr or p.stdout or "Command failed")[-3500:])
    return p.stdout.strip()


def have_ffmpeg() -> bool:
    return shutil.which("ffmpeg") is not None and shutil.which("ffprobe") is not None


def have_tesseract() -> bool:
    return shutil.which("tesseract") is not None


def duration(path: Path) -> float:
    return float(run([
        "ffprobe", "-v", "error", "-show_entries", "format=duration",
        "-of", "default=noprint_wrappers=1:nokey=1", str(path)
    ]) or 0)


def translate_text(text: str, source: str) -> str:
    api_key = os.getenv(GEMINI_KEY_ENV, "").strip()
    if not api_key:
        raise RuntimeError(
            "Missing new Gemini API key. Add GEMINI_API_KEY in Render Environment "
            "using a key created in Google AI Studio."
        )
    client = genai.Client(api_key=api_key)
    names = {
        "zh": "Chinese", "en": "English", "th": "Thai", "vi": "Vietnamese",
        "ja": "Japanese", "ko": "Korean", "auto": "detected source language"
    }
    prompt = (
        f"Translate this spoken {names.get(source, source)} into natural conversational Khmer. "
        "Preserve meaning, names, tone and all information. Do not summarize. "
        "Return only the Khmer translation.\n\n" + text
    )
    try:
        answer = client.models.generate_content(model=TEXT_MODEL, contents=prompt)
        result = (answer.text or "").strip()
    finally:
        client.close()
    if not result:
        raise RuntimeError("Gemini returned an empty translation.")
    return result


def get_whisper_model():
    global _whisper_instance
    with _whisper_lock:
        if _whisper_instance is None:
            from faster_whisper import WhisperModel
            _whisper_instance = WhisperModel(WHISPER_MODEL, device="cpu", compute_type=WHISPER_COMPUTE)
        return _whisper_instance


def whisper_segments(audio: Path, lang: str):
    model = get_whisper_model()
    kwargs = {"vad_filter": True, "beam_size": 5, "word_timestamps": False} 
    if lang != "auto":
        kwargs["language"] = lang
    segments, info = model.transcribe(str(audio), **kwargs)
    result = [
        (float(s.start), float(s.end), s.text.strip())
        for s in segments if s.text.strip()
    ]
    return result, (getattr(info, "language", None) or lang)


def srt_stamp(sec: float) -> str:
    ms = max(0, round(sec * 1000))
    h, ms = divmod(ms, 3600000)
    m, ms = divmod(ms, 60000)
    s, ms = divmod(ms, 1000)
    return f"{h:02}:{m:02}:{s:02},{ms:03}"


def escape_drawtext(value: str) -> str:
    # FFmpeg drawtext escaping for text values.
    return (value.replace("\\", "\\\\").replace(":", "\\:")
            .replace("'", "\\'").replace("%", "\\%")
            .replace(",", "\\,").replace("[", "\\[")
            .replace("]", "\\]").replace("\n", " "))


async def make_tts(text: str, voice: str, out: Path):
    voice_id = "km-KH-SreymomNeural" if voice == "female" else "km-KH-PisethNeural"
    await edge_tts.Communicate(text, voice_id, rate=TTS_RATE, volume=TTS_VOLUME).save(str(out))


def media_duration(path: Path) -> float:
    return float(run(["ffprobe", "-v", "error", "-show_entries", "format=duration",
                      "-of", "default=noprint_wrappers=1:nokey=1", str(path)]) or 0)


def atempo_chain(speed: float) -> str:
    # FFmpeg atempo accepts 0.5..2.0 per filter; chain for larger changes.
    speed = max(0.5, min(3.0, speed))
    parts = []
    while speed > 2.0:
        parts.append("atempo=2.0")
        speed /= 2.0
    while speed < 0.5:
        parts.append("atempo=0.5")
        speed /= 0.5
    parts.append(f"atempo={speed:.5f}")
    return ",".join(parts)


def fit_tts_to_window(path: Path, target_seconds: float):
    """Time-compress/expand a Khmer line to its source utterance window."""
    actual = media_duration(path)
    if actual <= 0 or target_seconds <= 0:
        return
    # Do not stretch speech beyond natural intelligibility; preserve timing and flag excess.
    speed = actual / target_seconds
    speed = max(0.75, min(2.0, speed))
    if abs(speed - 1.0) < 0.025:
        return
    temp = path.with_name(path.stem + "_fit.mp3")
    run(["ffmpeg", "-y", "-i", str(path), "-filter:a", atempo_chain(speed),
         "-codec:a", "libmp3lame", "-q:a", "3", str(temp)])
    temp.replace(path)


def extract_and_translate_ocr(clip: Path, folder: Path, index: int, start_time: float,
                              rows: list[tuple[float, float, str]], job_id: str, source_lang: str):
    """Sample frames, OCR visible text and translate it into Khmer subtitles."""
    if not have_tesseract():
        update_job(job_id, ocr_message="OCR skipped: install Tesseract and language packs on the server.")
        return
    frames_dir = folder / f"ocr_{index:04}"
    frames_dir.mkdir(exist_ok=True)
    run(["ffmpeg", "-y", "-i", str(clip), "-vf", "fps=1,scale='min(1280,iw)':-2",
         str(frames_dir / "frame_%05d.png")])
    seen: dict[str, tuple[str, float]] = {}
    for frame in sorted(frames_dir.glob("*.png")):
        try:
            raw = run(["tesseract", str(frame), "stdout", "-l", OCR_LANG, "--psm", "11"])
        except Exception:
            raw = run(["tesseract", str(frame), "stdout", "--psm", "11"])
        lines = [" ".join(x.split()) for x in raw.splitlines() if len(x.strip()) >= 2]
        sec = start_time + (int(frame.stem.split("_")[-1]) - 1)
        for line in lines:
            key = line.casefold()
            if key not in seen:
                seen[key] = (line, sec)
    for line, sec in sorted(seen.values(), key=lambda x:x[1]):
        try:
            translated = translate_text(line, source_lang)
            rows.append((sec, sec + 2.5, translated))
        except Exception as exc:
            update_job(job_id, ocr_message=f"OCR translation warning: {str(exc)[:180]}")
    update_job(job_id, ocr_message=f"OCR translated {len(seen)} unique text lines into Khmer subtitles.")


def has_audio(path: Path) -> bool:
    p = subprocess.run(
        ["ffprobe", "-v", "error", "-select_streams", "a:0",
         "-show_entries", "stream=index", "-of", "csv=p=0", str(path)],
        capture_output=True, text=True
    )
    return bool(p.stdout.strip())


def clamp_region(region: dict[str, Any] | None, x: int, y: int, w: int, h: int):
    if region:
        # HTML region coordinates are normalized 0..1.
        rx = max(0.0, min(1.0, float(region.get("x", 0))))
        ry = max(0.0, min(1.0, float(region.get("y", 0))))
        rw = max(0.0, min(1.0 - rx, float(region.get("w", 0))))
        rh = max(0.0, min(1.0 - ry, float(region.get("h", 0))))
        if rw > 0.005 and rh > 0.005:
            return rx, ry, rw, rh
    xx = max(0, min(95, x)) / 100
    yy = max(0, min(95, y)) / 100
    ww = max(3, min(100 - int(xx * 100), w)) / 100
    hh = max(3, min(100 - int(yy * 100), h)) / 100
    return xx, yy, ww, hh


def make_video_filters(blur_on: bool, region: dict | None,
                       blur_x: int, blur_y: int, blur_w: int, blur_h: int,
                       blur_px: int, title: str, ticker: str,
                       auto_track: bool, ocr_on: bool):
    filters = []
    if blur_on:
        x, y, w, h = clamp_region(region, blur_x, blur_y, blur_w, blur_h)
        # Use an even-pixel crop and overlay; the selected region is frame-relative.
        filters.append(
            f"split=2[base][tmp];"
            f"[tmp]crop=w='trunc(iw*{w}/2)*2':h='trunc(ih*{h}/2)*2':"
            f"x='trunc(iw*{x}/2)*2':y='trunc(ih*{y}/2)*2',"
            f"boxblur={max(1, min(30, blur_px))}:2[patch];"
            f"[base][patch]overlay=x= W*{x}:y= H*{y}"
        )
    if title.strip():
        filters.append(
            f"drawtext=text='{escape_drawtext(title)}':fontcolor=white:"
            "fontsize=h*0.035:box=1:boxcolor=black@0.6:boxborderw=8:"
            "x=(w-text_w)/2:y=h*0.03"
        )
    if ticker.strip():
        filters.append(
            f"drawtext=text='{escape_drawtext(ticker)}':fontcolor=white:"
            "fontsize=h*0.025:box=1:boxcolor=black@0.65:boxborderw=7:"
            "x=w-mod(t*90\\,w+text_w):y=h-text_h-h*0.02"
        )
    return filters


def extract_ocr_frames(clip: Path, folder: Path, index: int,
                       start_time: float, rows: list[tuple[float, float, str]],
                       job_id: str):
    """Optional OCR of sampled video frames; requires Tesseract + language packs."""
    if not have_tesseract():
        update_job(job_id, ocr_message="OCR skipped: Tesseract is not installed.")
        return
    frames_dir = folder / f"ocr_{index:04}"
    frames_dir.mkdir(exist_ok=True)
    # Sample at 1 frame per 2 seconds to keep CPU use bounded.
    run([
        "ffmpeg", "-y", "-i", str(clip), "-vf", "fps=0.5,scale='min(1280,iw)':-2",
        str(frames_dir / "frame_%05d.png")
    ])
    seen: set[str] = set()
    for frame in sorted(frames_dir.glob("*.png")):
        try:
            text = run(["tesseract", str(frame), "stdout", "-l", OCR_LANG, "--psm", "6"])
        except Exception:
            text = run(["tesseract", str(frame), "stdout", "--psm", "6"])
        text = " ".join(text.split())
        if text and text not in seen:
            seen.add(text)
            # Frame sample time approximated from sequence index.
            number = int(frame.stem.split("_")[-1]) - 1
            t = start_time + number * 2.0
            rows.append((t, t + 2.0, text))
    update_job(job_id, ocr_message=f"OCR sampled {len(seen)} unique text lines.")


def process_job(job_id: str, source: Path, chunk_minutes: int, source_lang: str,
                voice: str, blur_on: bool, blur_x: int, blur_y: int,
                blur_w: int, blur_h: int, blur_px: int, title: str, ticker: str,
                ocr_on: bool, auto_track: bool, blur_region: dict | None):
    folder = source.parent
    try:
        if not have_ffmpeg():
            raise RuntimeError("FFmpeg/FFprobe are missing on the server.")
        total = duration(source)
        if total <= 0:
            raise RuntimeError("Cannot read video duration.")
        chunk_secs = max(60, min(3600, chunk_minutes * 60))
        count = int((total + chunk_secs - 1) // chunk_secs)
        rendered: list[Path] = []
        subtitle_rows: list[tuple[float, float, str]] = []
        ocr_rows: list[tuple[float, float, str]] = []

        for index in range(count):
            start = index * chunk_secs
            length = min(chunk_secs, total - start)
            update_job(
                job_id, status="processing", progress=int(index / count * 90),
                message=f"Processing part {index + 1} of {count}: extracting audio"
            )
            clip = folder / f"clip_{index:04}.mp4"
            wav = folder / f"audio_{index:04}.wav"
            run([
                "ffmpeg", "-y", "-ss", str(start), "-i", str(source), "-t", str(length),
                "-map", "0:v:0", "-map", "0:a:0?", "-c:v", "libx264",
                "-preset", "ultrafast", "-crf", "25", "-c:a", "aac", "-b:a", "96k",
                str(clip)
            ])
            if has_audio(clip):
                run(["ffmpeg", "-y", "-i", str(clip), "-vn", "-ac", "1",
                     "-ar", "16000", str(wav)])
                spoken, detected = whisper_segments(wav, source_lang)
            else:
                spoken, detected = [], source_lang

            if ocr_on:
                update_job(job_id, message=f"Part {index + 1}/{count}: sampling frames for OCR")
                extract_and_translate_ocr(clip, folder, index, start, ocr_rows, job_id, detected if source_lang == "auto" else source_lang)

            narration_parts: list[tuple[Path, int, float]] = []
            for n, (a, b, spoken_text) in enumerate(spoken):
                update_job(
                    job_id,
                    message=f"Part {index + 1}/{count}: translating line {n + 1}/{len(spoken)}"
                )
                khmer = translate_text(
                    spoken_text, detected if source_lang == "auto" else source_lang
                )
                subtitle_rows.append((start + a, start + b, khmer))
                speech = folder / f"tts_{index:04}_{n:04}.mp3"
                asyncio.run(make_tts(khmer, voice, speech))
                fit_tts_to_window(speech, max(0.45, b - a))
                narration_parts.append((speech, max(0, int(a * 1000)), max(0.45, b - a)))

            # OCR text is included in SRT as source text if no spoken captions exist;
            # it is not automatically translated to avoid duplicating dialogue.
            inputs: list[str] = []
            audio_filters: list[str] = []
            for n, (speech, delay, window) in enumerate(narration_parts):
                inputs += ["-i", str(speech)]
                # Trim each line to its assigned utterance window, then place it at its original timestamp.
                audio_filters.append(
                    f"[{n + 1}:a]aresample=44100,apad,atrim=0:{window:.3f},"
                    f"adelay={delay}|{delay},volume=1.15[a{n}]"
                )

            if narration_parts:
                labels = "".join(f"[a{n}]" for n in range(len(narration_parts)))
                audio_filters.append(
                    f"{labels}amix=inputs={len(narration_parts)}:duration=longest:"
                    f"normalize=0,alimiter=limit=0.95,apad,atrim=0:{length}[dub]"
                )
                if has_audio(clip) and KEEP_ORIGINAL_AUDIO:
                    audio_filters.append(f"[0:a]volume={max(0.0, min(0.35, ORIGINAL_AUDIO_VOLUME))}[bg]")
                    audio_filters.append("[bg][dub]amix=inputs=2:duration=first:normalize=0,alimiter=limit=0.95[aout]")
                else:
                    audio_filters.append("[dub]anull[aout]")
            elif has_audio(clip):
                audio_filters.append("[0:a]anull[aout]")
            else:
                audio_filters.append(f"anullsrc=r=44100:cl=stereo,atrim=0:{length}[aout]")

            video_filters = make_video_filters(
                blur_on, blur_region, blur_x, blur_y, blur_w, blur_h, blur_px,
                title, ticker, auto_track, ocr_on
            )
            fc = ";".join(audio_filters)
            if video_filters:
                fc += ";[0:v]" + ",".join(video_filters) + "[vout]"
            else:
                fc += ";[0:v]null[vout]"

            output = folder / f"out_{index:04}.mp4"
            run([
                "ffmpeg", "-y", "-i", str(clip), *inputs,
                "-filter_complex", fc, "-map", "[vout]", "-map", "[aout]",
                "-c:v", "libx264", "-preset", "veryfast", "-crf", "23",
                "-c:a", "aac", "-b:a", "160k", "-t", str(length), str(output)
            ])
            rendered.append(output)

        update_job(job_id, progress=94, message="Joining final video and writing subtitles")
        concat = folder / "concat.txt"
        concat.write_text(
            "".join(f"file '{p.as_posix()}'\n" for p in rendered), encoding="utf-8"
        )
        final_video = folder / "TRANSLAT_KHMER_2027.mp4"
        run([
            "ffmpeg", "-y", "-f", "concat", "-safe", "0", "-i", str(concat),
            "-c", "copy", str(final_video)
        ])

        srt = folder / "TRANSLAT_KHMER_2027.srt"
        # Merge speech translations and sampled OCR lines, ordered by time.
        all_rows = sorted(subtitle_rows + ocr_rows, key=lambda row: row[0])
        srt.write_text(
            "\n\n".join(
                f"{i}\n{srt_stamp(a)} --> {srt_stamp(b)}\n{text}"
                for i, (a, b, text) in enumerate(all_rows, 1)
            ) + ("\n" if all_rows else ""),
            encoding="utf-8"
        )
        update_job(
            job_id, status="completed", progress=100, message="Completed",
            video_url=f"/api/jobs/{job_id}/video",
            subtitle_url=f"/api/jobs/{job_id}/subtitle",
            ocr_message=jobs.get(job_id, {}).get("ocr_message", "OCR not requested"),
            tracking_message=(
                "Static selected-region blur applied. Dynamic object tracking is not enabled."
                if auto_track else "Auto tracking disabled."
            )
        )
    except Exception as exc:
        update_job(
            job_id, status="error", progress=0, message=str(exc),
            debug=traceback.format_exc()[-2500:]
        )


@app.get("/")
def home():
    return FileResponse(APP_DIR / "index.html")


@app.get("/api/status")
def status():
    return {
        "ok": True, "version": app.version,
        "gemini_configured": bool(os.getenv(GEMINI_KEY_ENV, "").strip()),
        "gemini_key_source": GEMINI_KEY_ENV,
        "ffmpeg": have_ffmpeg(),
        "tesseract": have_tesseract(),
        "text_model": TEXT_MODEL,
        "whisper_model": WHISPER_MODEL,
        "ocr_languages": OCR_LANG,
        "tts": {"provider": "Edge TTS", "male": "km-KH-PisethNeural", "female": "km-KH-SreymomNeural", "timing_fit": True},
        "features": {"speech_translation": True, "ocr_translation": have_tesseract(), "segment_timing": True, "speaker_diarization": False}
    }


@app.post("/api/translate")
def translate_endpoint(body: TranslateRequest):
    if not body.text.strip():
        raise HTTPException(400, "Please enter text.")
    try:
        return {"translation": translate_text(body.text, body.source_lang)}
    except Exception as exc:
        raise HTTPException(502, str(exc))


@app.post("/api/jobs")
async def create_job(
    video: UploadFile = File(...),
    chunk_minutes: int = Form(10),
    source_lang: str = Form("zh"),
    voice: str = Form("female"),
    blur_on: bool = Form(False),
    ocr_on: bool = Form(False),
    auto_track: bool = Form(False),
    blur_region: str = Form(""),
    blur_x: int = Form(8), blur_y: int = Form(68),
    blur_w: int = Form(84), blur_h: int = Form(14),
    blur_px: int = Form(12),
    title: str = Form(""), ticker: str = Form("")
):
    allowed = {".mp4", ".mov", ".mkv", ".webm", ".avi"}
    suffix = Path(video.filename or "").suffix.lower()
    if suffix not in allowed:
        raise HTTPException(400, "Supported formats: MP4, MOV, MKV, WEBM, AVI.")
    if not have_ffmpeg():
        raise HTTPException(503, "FFmpeg is not installed.")
    if voice not in {"male", "female"}:
        raise HTTPException(400, "Voice must be male or female.")

    parsed_region = None
    if blur_region:
        try:
            parsed_region = json.loads(blur_region)
            if not isinstance(parsed_region, dict):
                raise ValueError("blur_region must be a JSON object")
        except Exception:
            raise HTTPException(400, "Invalid blur_region JSON.")

    job_id = uuid.uuid4().hex[:12]
    folder = DATA_DIR / job_id
    folder.mkdir(parents=True, exist_ok=True)
    target = folder / f"source{suffix}"
    size = 0
    try:
        with target.open("wb") as out:
            while True:
                block = await video.read(1024 * 1024)
                if not block:
                    break
                size += len(block)
                if size > MAX_MB * 1024 * 1024:
                    raise HTTPException(413, f"File exceeds {MAX_MB} MB limit.")
                out.write(block)
    except Exception:
        shutil.rmtree(folder, ignore_errors=True)
        raise
    finally:
        await video.close()

    with guard:
        jobs[job_id] = {
            "job_id": job_id, "status": "queued", "progress": 0,
            "message": "Upload complete"
        }
    thread = threading.Thread(
        target=process_job,
        args=(
            job_id, target, max(1, min(60, chunk_minutes)), source_lang,
            voice, blur_on, blur_x, blur_y, blur_w, blur_h, blur_px,
            title, ticker, ocr_on, auto_track, parsed_region
        ),
        daemon=True
    )
    thread.start()
    return {"job_id": job_id}


@app.get("/api/jobs/{job_id}")
def get_job(job_id: str):
    with guard:
        item = jobs.get(job_id)
    if not item:
        raise HTTPException(404, "Job not found or server restarted.")
    return item


@app.get("/api/jobs/{job_id}/video")
def download_video(job_id: str):
    path = DATA_DIR / job_id / "TRANSLAT_KHMER_2027.mp4"
    if not path.exists():
        raise HTTPException(404, "Video is not ready.")
    return FileResponse(path, media_type="video/mp4", filename=path.name)


@app.get("/api/jobs/{job_id}/subtitle")
def download_subtitle(job_id: str):
    path = DATA_DIR / job_id / "TRANSLAT_KHMER_2027.srt"
    if not path.exists():
        raise HTTPException(404, "Subtitle is not ready.")
    return FileResponse(path, media_type="application/x-subrip", filename=path.name)
