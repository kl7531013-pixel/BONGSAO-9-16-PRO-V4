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

const GEMINI_MODEL = (process.env.GEMINI_MODEL || "gemini-3.5-flash-lite").trim();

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

for (const dir of [PUBLIC_DIR, UPLOAD_DIR, OUTPUT_DIR]) {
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
  return match ? path.join(UPLOAD_DIR, match) : null;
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

async function callGemini(parts, systemInstruction) {
  if (!GEMINI_KEYS.length) throw new Error("មិនមាន GEMINI_API_KEYS ឬ GEMINI_API_KEY");
  let lastErr = null;
  for (let i = 0; i < GEMINI_KEYS.length; i++) {
    const apiKey = GEMINI_KEYS[(Date.now() + i) % GEMINI_KEYS.length];
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
      GEMINI_MODEL
    )}:generateContent?key=${encodeURIComponent(apiKey)}`;
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          systemInstruction: systemInstruction ? { parts: [{ text: systemInstruction }] } : undefined,
          contents: [{ role: "user", parts }],
          generationConfig: { temperature: 0.2 },
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error?.message || `Gemini HTTP ${res.status}`);
      const text = data?.candidates?.[0]?.content?.parts?.map((p) => p.text || "").join("").trim();
      if (!text) throw new Error("Empty Gemini response");
      return text;
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr;
}

app.get("/api/health", (_req, res) => {
  res.json({
    ok: true,
    ffmpegReady: Boolean(FFMPEG_PATH),
    geminiKeysConfigured: GEMINI_KEYS.length,
    model: GEMINI_MODEL,
  });
});

app.post("/api/upload", upload.single("video"), (req, res) => {
  if (!req.file) return res.status(400).json({ ok: false, error: "មិនមាន file វីដេអូ" });
  res.json({ ok: true, file: { id: path.parse(req.file.filename).name, name: req.file.originalname } });
});

app.post("/api/transcribe-translate", async (req, res) => {
  try {
    const srcPath = await resolveUploadedVideoPath(req.body?.fileId);
    if (!srcPath) return res.status(404).json({ ok: false, error: "រកមិនឃើញវីដេអូ" });
    const stat = await fsp.stat(srcPath);
    if (stat.size > 18 * 1024 * 1024) {
      return res.status(413).json({ ok: false, error: "វីដេអូធំជាង 18MB សម្រាប់ inline transcribe" });
    }
    const b64 = (await fsp.readFile(srcPath)).toString("base64");
    const srtText = await callGemini([
      { inlineData: { mimeType: "video/mp4", data: b64 } },
      { text: "Transcribe and translate to 100% natural Khmer SRT. Return ONLY raw SRT." },
    ]);
    res.json({ ok: true, srtText });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.post("/api/translate-srt", async (req, res) => {
  try {
    const srtText = String(req.body?.srtText || "").trim();
    if (!srtText) return res.status(400).json({ ok: false, error: "សូមបញ្ចូល SRT" });
    const translated = await callGemini([
      { text: `Translate this SRT into 100% natural Khmer. Keep timestamps.\n\n${srtText}` },
    ]);
    res.json({ ok: true, srtText: translated });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.post("/api/process/portrait", async (req, res) => {
  try {
    const { fileId, blur = {}, blurAmount = 26, originalAudio = true, resolution = "720p" } = req.body || {};
    const srcPath = await resolveUploadedVideoPath(fileId);
    if (!srcPath) return res.status(404).json({ ok: false, error: "រកមិនឃើញវីដេអូ" });
    const jobId = crypto.randomUUID();
    const outName = `render_${jobId}.mp4`;
    const outPath = path.join(OUTPUT_DIR, outName);
    jobs.set(jobId, { id: jobId, status: "running", progress: 20, message: "កំពុង Render...", downloadUrl: null });

    (async () => {
      try {
        const [w, h] = resolution === "1080p" ? [1080, 1920] : [720, 1280];
        const filters = [`scale=${w}:${h}:force_original_aspect_ratio=decrease`, `pad=${w}:${h}:(ow-iw)/2:(oh-ih)/2:black`];
        if (blur.enabled !== false) {
          const bx = Math.max(0, Math.round((Number(blur.x) || 0.05) * w));
          const by = Math.max(0, Math.round((Number(blur.y) || 0.75) * h));
          const bw = Math.max(10, Math.round((Number(blur.width) || 0.9) * w));
          const bh = Math.max(10, Math.round((Number(blur.height) || 0.19) * h));
          const amt = Math.max(1, Math.min(30, Number(blurAmount || 26)));
          filters.push(`split[a][b];[b]crop=${bw}:${bh}:${bx}:${by},boxblur=${amt}:${Math.max(1, Math.round(amt / 2))}[c];[a][c]overlay=${bx}:${by}`);
        }
        const args = ["-y", "-i", srcPath, "-vf", filters.join(",")];
        if (originalAudio) args.push("-c:v", "libx264", "-preset", "veryfast", "-crf", "23", "-c:a", "aac");
        else args.push("-an", "-c:v", "libx264", "-preset", "veryfast", "-crf", "23");
        args.push("-movflags", "+faststart", outPath);
        await runFfmpeg(args);
        jobs.set(jobId, {
          id: jobId,
          status: "done",
          progress: 100,
          message: "រួចរាល់!",
          downloadUrl: `/api/download/mp4/${encodeURIComponent(outName)}`,
        });
      } catch (err) {
        jobs.set(jobId, { id: jobId, status: "error", progress: 0, message: err.message, error: err.message });
      }
    })();

    res.json({ ok: true, jobId });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.get("/api/job/:jobId", (req, res) => {
  const job = jobs.get(safeSegment(req.params.jobId));
  if (!job) return res.status(404).json({ ok: false, error: "Job not found" });
  res.json({ ok: true, job });
});

app.get("/api/download/mp4/:name", (req, res) => {
  const filePath = path.join(OUTPUT_DIR, safeSegment(req.params.name));
  if (!fs.existsSync(filePath)) return res.status(404).json({ ok: false, error: "MP4 not found" });
  res.download(filePath);
});

app.head("/api/download/apk", (_req, res) => {
  if (fs.existsSync(APK_LOCAL_PATH)) return res.status(200).end();
  if (APK_RELEASE_URL) return res.redirect(302, APK_RELEASE_URL);
  return res.status(404).end();
});

app.get("/api/download/apk", (_req, res) => {
  if (fs.existsSync(APK_LOCAL_PATH)) return res.download(APK_LOCAL_PATH, "bongsao-9-16-pro-v4.apk");
  if (APK_RELEASE_URL) return res.redirect(302, APK_RELEASE_URL);
  return res.status(404).json({ ok: false, error: "មិនទាន់មាន File APK" });
});

app.get("*", (_req, res) => res.sendFile(path.join(PUBLIC_DIR, "index.html")));

app.listen(PORT, () => console.log(`BONGSAO 9:16 PRO v4.2 listening on ${PORT}`));
