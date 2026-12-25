"use strict";

const express = require("express");
const multer = require("multer");
const fs = require("fs");
const fsp = require("fs/promises");
const path = require("path");
const crypto = require("crypto");
const { spawn, execFileSync } = require("child_process");

const app = express();
const PORT = Number(process.env.PORT || 10000);

const ROOT_DIR = __dirname;
const PUBLIC_DIR = path.join(ROOT_DIR, "public");
const WORK_DIR = process.env.WORK_DIR || path.join(ROOT_DIR, "tmp_work");
const UPLOAD_DIR = path.join(WORK_DIR, "uploads");
const CHUNK_DIR = path.join(WORK_DIR, "chunks");
const OUTPUT_DIR = path.join(WORK_DIR, "outputs");
const APK_LOCAL_PATH = path.join(PUBLIC_DIR, "releases", "bongsao-9-16-pro-v4.apk");
const APK_RELEASE_URL = (process.env.APK_RELEASE_URL || "").trim();

const GEMINI_KEYS = (
  process.env.GEMINI_API_KEYS ||
  process.env.GEMINI_API_KEY ||
  ""
)
  .split(",")
  .map((k) => k.trim())
  .filter(Boolean);

const GEMINI_MODEL = process.env.GEMINI_MODEL || "gemini-2.5-flash";

function resolveFfmpegPath() {
  if (process.env.FFMPEG_PATH && fs.existsSync(process.env.FFMPEG_PATH)) {
    return process.env.FFMPEG_PATH;
  }
  try {
    const ffmpegStatic = require("ffmpeg-static");
    if (ffmpegStatic && fs.existsSync(ffmpegStatic)) return ffmpegStatic;
  } catch (_) {}
  try {
    execFileSync("ffmpeg", ["-version"], { stdio: "ignore" });
    return "ffmpeg";
  } catch (_) {}
  return null;
}

const FFMPEG_PATH = resolveFfmpegPath();

for (const dir of [PUBLIC_DIR, UPLOAD_DIR, CHUNK_DIR, OUTPUT_DIR]) {
  fs.mkdirSync(dir, { recursive: true });
}

app.use(express.json({ limit: "25mb" }));
app.use(express.static(PUBLIC_DIR));

const upload = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, cb) => cb(null, UPLOAD_DIR),
    filename: (_req, file, cb) => {
      const id = crypto.randomUUID();
      const ext = path.extname(file.originalname || ".mp4") || ".mp4";
      cb(null, `${id}${ext}`);
    },
  }),
  limits: { fileSize: 1024 * 1024 * 1024 * 3 }, // 3GB
});

const jobs = new Map();

function safeSegment(value) {
  return String(value || "").replace(/[^a-zA-Z0-9._-]/g, "");
}

async function resolveUploadedVideoPath(fileId) {
  const cleanId = safeSegment(fileId);
  if (!cleanId) return null;
  const entries = await fsp.readdir(UPLOAD_DIR);
  const match = entries.find((name) => path.parse(name).name === cleanId || name === cleanId);
  if (!match) return null;
  return path.join(UPLOAD_DIR, match);
}

function cutVideoChunkWithFfmpeg(ffmpegPath, inputPath, outputPath, startSec, endSec) {
  return new Promise((resolve, reject) => {
    const start = Math.max(0, Number(startSec) || 0);
    const duration = Math.max(1, (Number(endSec) || start + 1) - start);
    const args = [
      "-y",
      "-ss", String(start),
      "-i", inputPath,
      "-t", String(duration),
      "-c:v", "libx264",
      "-preset", "veryfast",
      "-crf", "23",
      "-c:a", "aac",
      "-b:a", "128k",
      "-movflags", "+faststart",
      outputPath,
    ];
    const p = spawn(ffmpegPath, args, { stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "";
    p.stderr.on("data", (d) => {
      stderr += d.toString();
    });
    p.on("error", reject);
    p.on("close", (code) => {
      if (code === 0) resolve(outputPath);
      else reject(new Error(`FFmpeg cut failed (${code}): ${stderr.slice(-400)}`));
    });
  });
}

function runFfmpeg(args) {
  return new Promise((resolve, reject) => {
    if (!FFMPEG_PATH) return reject(new Error("FFmpeg not found on server"));
    const p = spawn(FFMPEG_PATH, args, { stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "";
    p.stderr.on("data", (d) => {
      stderr += d.toString();
    });
    p.on("error", reject);
    p.on("close", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`FFmpeg failed (${code}): ${stderr.slice(-500)}`));
    });
  });
}

function nextGeminiKey(offset = 0) {
  if (!GEMINI_KEYS.length) return null;
  const idx = (Date.now() + offset) % GEMINI_KEYS.length;
  return GEMINI_KEYS[idx];
}

async function callGemini(parts, systemInstruction) {
  if (!GEMINI_KEYS.length) {
    throw new Error("មិនមាន GEMINI_API_KEYS ឬ GEMINI_API_KEY លើ Server");
  }
  let lastError = null;
  for (let i = 0; i < GEMINI_KEYS.length; i++) {
    const apiKey = nextGeminiKey(i);
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
      GEMINI_MODEL
    )}:generateContent?key=${encodeURIComponent(apiKey)}`;
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          systemInstruction: systemInstruction
            ? { parts: [{ text: systemInstruction }] }
            : undefined,
          contents: [{ role: "user", parts }],
          generationConfig: { temperature: 0.2 },
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data?.error?.message || `Gemini HTTP ${res.status}`);
      }
      const text =
        data?.candidates?.[0]?.content?.parts
          ?.map((p) => p.text || "")
          .join("")
          .trim() || "";
      if (!text) throw new Error("Gemini returned empty response");
      return text;
    } catch (err) {
      lastError = err;
    }
  }
  throw lastError || new Error("Gemini request failed across all keys");
}

function formatSrtTime(sec) {
  const msTotal = Math.max(0, Math.round(Number(sec || 0) * 1000));
  const h = Math.floor(msTotal / 3600000);
  const m = Math.floor((msTotal % 3600000) / 60000);
  const s = Math.floor((msTotal % 60000) / 1000);
  const ms = msTotal % 1000;
  const pad = (n, len = 2) => String(n).padStart(len, "0");
  return `${pad(h)}:${pad(m)}:${pad(s)},${pad(ms, 3)}`;
}

function escapeSrtForDrawtext(srtText) {
  const blocks = String(srtText || "")
    .replace(/\r/g, "")
    .split(/\n\n+/)
    .map((b) => b.trim())
    .filter(Boolean);
  return blocks;
}

function parseSrtBlocks(srtText) {
  const toSec = (ts) => {
    const m = ts.trim().match(/^(\d+):(\d+):(\d+)[,.](\d+)$/);
    if (!m) return 0;
    return Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]) + Number(m[4]) / 1000;
  };
  const out = [];
  for (const block of escapeSrtForDrawtext(srtText)) {
    const lines = block.split("\n");
    const timeLine = lines.find((l) => l.includes("-->"));
    if (!timeLine) continue;
    const [a, b] = timeLine.split("-->");
    const text = lines
      .slice(lines.indexOf(timeLine) + 1)
      .join(" ")
      .replace(/'/g, "’")
      .replace(/:/g, " ")
      .trim();
    if (!text) continue;
    out.push({ start: toSec(a), end: Math.max(toSec(a) + 0.5, toSec(b)), text });
  }
  return out;
}

// Health
app.get("/api/health", (_req, res) => {
  res.json({
    ok: true,
    ffmpegReady: Boolean(FFMPEG_PATH),
    geminiKeysConfigured: GEMINI_KEYS.length,
    apkConfigured: fs.existsSync(APK_LOCAL_PATH) || Boolean(APK_RELEASE_URL),
  });
});

// Upload
app.post("/api/upload", upload.single("video"), (req, res) => {
  if (!req.file) return res.status(400).json({ ok: false, error: "មិនមាន file វីដេអូ" });
  const id = path.parse(req.file.filename).name;
  res.json({
    ok: true,
    file: { id, name: req.file.originalname, size: req.file.size },
  });
});

// Split long video into real chunks with FFmpeg -ss / -t
app.post("/api/chunks/split", async (req, res) => {
  try {
    if (!FFMPEG_PATH) return res.status(500).json({ ok: false, error: "FFmpeg not available" });
    const { fileId, chunkSec = 300, totalDurationSec } = req.body || {};
    const srcPath = await resolveUploadedVideoPath(fileId);
    if (!srcPath) return res.status(404).json({ ok: false, error: "រកមិនឃើញវីដេអូដើម" });

    const cleanId = safeSegment(fileId);
    const step = Math.max(30, Math.min(1800, Number(chunkSec) || 300));
    const total = Math.max(step, Number(totalDurationSec) || step);
    const outDir = path.join(CHUNK_DIR, cleanId);
    await fsp.mkdir(outDir, { recursive: true });

    const chunks = [];
    for (let start = 0, idx = 1; start < total; start += step, idx++) {
      const end = Math.min(total, start + step);
      const outName = `part_${String(idx).padStart(3, "0")}.mp4`;
      const outPath = path.join(outDir, outName);
      await cutVideoChunkWithFfmpeg(FFMPEG_PATH, srcPath, outPath, start, end);
      chunks.push({
        index: idx,
        startSec: start,
        endSec: end,
        chunkFileId: `${cleanId}/${outName}`,
        downloadUrl: `/api/chunks/file/${encodeURIComponent(cleanId)}/${encodeURIComponent(outName)}`,
      });
    }
    res.json({ ok: true, chunks });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// Serve split chunk file
app.get("/api/chunks/file/:fileId/:name", async (req, res) => {
  const cleanId = safeSegment(req.params.fileId);
  const cleanName = safeSegment(req.params.name);
  const target = path.join(CHUNK_DIR, cleanId, cleanName);
  if (!fs.existsSync(target)) return res.status(404).json({ ok: false, error: "Chunk not found" });
  res.download(target, cleanName);
});

// Transcribe & translate audio/video segment into 100% Khmer SRT
app.post("/api/transcribe-translate", async (req, res) => {
  try {
    const { fileId, startSec, endSec } = req.body || {};
    const srcPath = await resolveUploadedVideoPath(fileId);
    if (!srcPath) return res.status(404).json({ ok: false, error: "រកមិនឃើញវីដេអូ" });

    let mediaPath = srcPath;
    let tempCutPath = null;
    if (FFMPEG_PATH && Number.isFinite(Number(startSec)) && Number.isFinite(Number(endSec))) {
      tempCutPath = path.join(WORK_DIR, `asr_${crypto.randomUUID()}.mp3`);
      const dur = Math.max(1, Number(endSec) - Number(startSec));
      await runFfmpeg([
        "-y",
        "-ss", String(Math.max(0, Number(startSec))),
        "-i", srcPath,
        "-t", String(dur),
        "-vn",
        "-ac", "1",
        "-ar", "16000",
        "-b:a", "64k",
        tempCutPath,
      ]);
      mediaPath = tempCutPath;
    }

    try {
      const stat = await fsp.stat(mediaPath);
      if (stat.size > 18 * 1024 * 1024) {
        return res.status(413).json({
          ok: false,
          error: "ផ្នែកសំឡេងធំជាង 18MB — សូមកាត់កង់ឲ្យខ្លីជាងនេះ",
        });
      }
      const b64 = (await fsp.readFile(mediaPath)).toString("base64");
      const mimeType = tempCutPath ? "audio/mpeg" : "video/mp4";
      const prompt = [
        "Listen to the audio and produce a valid SRT subtitle file in 100% natural Khmer.",
        "Strict rules: zero Chinese characters, zero Pinyin, zero English words unless proper brand names have no Khmer equivalent.",
        "Return ONLY raw SRT blocks (index, 00:00:00,000 --> 00:00:03,000, Khmer text).",
      ].join(" ");
      const srtText = await callGemini([{ inlineData: { mimeType, data: b64 } }, { text: prompt }]);
      res.json({ ok: true, srtText });
    } finally {
      if (tempCutPath) await fsp.rm(tempCutPath, { force: true }).catch(() => {});
    }
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// Translate existing SRT into 100% Khmer
app.post("/api/translate-srt", async (req, res) => {
  try {
    const { srtText } = req.body || {};
    if (!srtText || !String(srtText).trim()) {
      return res.status(400).json({ ok: false, error: "សូមបញ្ចូល SRT" });
    }
    const prompt = [
      "Translate this SRT into 100% natural Khmer script.",
      "Keep indices and timestamps unchanged. Zero Chinese characters left.",
      "Return ONLY the SRT text.",
      "",
      String(srtText),
    ].join("\n");
    const translated = await callGemini([{ text: prompt }]);
    res.json({ ok: true, srtText: translated });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// Start 9:16 + blur + SRT job
app.post("/api/process/portrait", async (req, res) => {
  try {
    if (!FFMPEG_PATH) return res.status(500).json({ ok: false, error: "FFmpeg not available" });
    const {
      fileId,
      startSec,
      endSec,
      blur = {},
      blurAmount = 26,
      srtText = "",
      originalAudio = true,
      resolution = "720p",
    } = req.body || {};

    const srcPath = await resolveUploadedVideoPath(fileId);
    if (!srcPath) return res.status(404).json({ ok: false, error: "រកមិនឃើញវីដេអូ" });

    const jobId = crypto.randomUUID();
    const outName = `render_${jobId}.mp4`;
    const outPath = path.join(OUTPUT_DIR, outName);

    jobs.set(jobId, {
      id: jobId,
      status: "running",
      progress: 15,
      message: "កំពុងរៀបចំ Render 9:16...",
      downloadUrl: null,
      error: null,
    });

    (async () => {
      let inputForRender = srcPath;
      let cutTemp = null;
      try {
        if (Number.isFinite(Number(startSec)) && Number.isFinite(Number(endSec))) {
          jobs.get(jobId).progress = 25;
          jobs.get(jobId).message = "កំពុងកាត់កង់វីដេអូដោយ FFmpeg...";
          cutTemp = path.join(WORK_DIR, `cut_${jobId}.mp4`);
          await cutVideoChunkWithFfmpeg(FFMPEG_PATH, srcPath, cutTemp, Number(startSec), Number(endSec));
          inputForRender = cutTemp;
        }

        const [w, h] = resolution === "1080p" ? [1080, 1920] : [720, 1280];
        const filters = [
          `scale=${w}:${h}:force_original_aspect_ratio=decrease`,
          `pad=${w}:${h}:(ow-iw)/2:(oh-ih)/2:black`,
          "setsar=1",
        ];

        if (blur && blur.enabled !== false) {
          const bx = Math.max(0, Math.min(w - 10, Math.round((Number(blur.x) || 0.05) * w)));
          const by = Math.max(0, Math.min(h - 10, Math.round((Number(blur.y) || 0.75) * h)));
          const bw = Math.max(10, Math.min(w - bx, Math.round((Number(blur.width) || 0.9) * w)));
          const bh = Math.max(10, Math.min(h - by, Math.round((Number(blur.height) || 0.19) * h)));
          const amt = Math.max(1, Math.min(30, Number(blurAmount ?? blur.amount ?? 26)));
          filters.push(
            `split[base][fg];[fg]crop=${bw}:${bh}:${bx}:${by},boxblur=${amt}:${Math.max(1, Math.round(amt / 2))}[blurred];[base][blurred]overlay=${bx}:${by}`
          );
        }

        const cues = parseSrtBlocks(srtText);
        for (const cue of cues.slice(0, 120)) {
          const safeTxt = cue.text.replace(/\\/g, "\\\\").replace(/'/g, "\\'");
          filters.push(
            `drawtext=text='${safeTxt}':fontcolor=white:fontsize=${
              resolution === "1080p" ? 42 : 30
            }:box=1:boxcolor=black@0.55:boxborderw=8:x=(w-text_w)/2:y=h*0.86:enable='between(t,${cue.start.toFixed(
              2
            )},${cue.end.toFixed(2)})'`
          );
        }

        jobs.get(jobId).progress = 60;
        jobs.get(jobId).message = "កំពុងបម្លែង MP4...";

        const args = ["-y", "-i", inputForRender, "-vf", filters.join(",")];
        if (originalAudio) {
          args.push("-c:v", "libx264", "-preset", "veryfast", "-crf", "23", "-c:a", "aac", "-b:a", "128k");
        } else {
          args.push("-an", "-c:v", "libx264", "-preset", "veryfast", "-crf", "23");
        }
        args.push("-movflags", "+faststart", outPath);

        await runFfmpeg(args);

        jobs.set(jobId, {
          id: jobId,
          status: "done",
          progress: 100,
          message: "បម្លែង MP4 រួចរាល់!",
          downloadUrl: `/api/download/mp4/${encodeURIComponent(outName)}`,
          error: null,
        });
      } catch (err) {
        jobs.set(jobId, {
          id: jobId,
          status: "error",
          progress: 0,
          message: err.message,
          downloadUrl: null,
          error: err.message,
        });
      } finally {
        if (cutTemp) await fsp.rm(cutTemp, { force: true }).catch(() => {});
      }
    })();

    res.json({ ok: true, jobId });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// Job polling
app.get("/api/job/:jobId", (req, res) => {
  const job = jobs.get(String(req.params.jobId || ""));
  if (!job) return res.status(404).json({ ok: false, error: "Job not found" });
  res.json({ ok: true, job });
});

// Download rendered MP4
app.get("/api/download/mp4/:name", (req, res) => {
  const cleanName = safeSegment(req.params.name);
  const filePath = path.join(OUTPUT_DIR, cleanName);
  if (!fs.existsSync(filePath)) return res.status(404).json({ ok: false, error: "MP4 not found" });
  res.download(filePath, cleanName);
});

// APK endpoint (local file or APK_RELEASE_URL)
app.head("/api/download/apk", (req, res) => {
  if (fs.existsSync(APK_LOCAL_PATH)) return res.status(200).end();
  if (APK_RELEASE_URL) return res.redirect(302, APK_RELEASE_URL);
  return res.status(404).end();
});

app.get("/api/download/apk", (req, res) => {
  if (fs.existsSync(APK_LOCAL_PATH)) {
    return res.download(APK_LOCAL_PATH, "bongsao-9-16-pro-v4.apk");
  }
  if (APK_RELEASE_URL) {
    return res.redirect(302, APK_RELEASE_URL);
  }
  return res.status(404).json({
    ok: false,
    error: "មិនទាន់មាន File APK (404)។ ដាក់នៅ public/releases/bongsao-9-16-pro-v4.apk ឬកំណត់ APK_RELEASE_URL",
  });
});

app.get("*", (_req, res) => {
  res.sendFile(path.join(PUBLIC_DIR, "index.html"));
});

app.listen(PORT, () => {
  console.log(`BONGSAO 9:16 PRO V4.2 server listening on :${PORT}`);
});
