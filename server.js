"use strict";

/* ==========================================
   BONGSAO 9:16 PRO V4.2
   BACKGROUND JOB + POLLING VIDEO BACKEND
   Node.js 20 + Express + FFmpeg + Gemini
========================================== */

const express = require("express");
const multer = require("multer");
const { spawn } = require("child_process");
const fs = require("fs");
const fsp = require("fs/promises");
const path = require("path");
const crypto = require("crypto");

const app = express();
const PORT = Number(process.env.PORT || 10000);

const ROOT = __dirname;
const PUBLIC = path.join(ROOT, "public");
const RELEASES = path.join(PUBLIC, "releases");
const UPLOADS = path.join(ROOT, "uploads");
const OUTPUTS = path.join(ROOT, "outputs");
const JOBS_FILE = path.join(ROOT, "jobs.json");

const APK_FILE_PATH = path.join(RELEASES, "bongsao-9-16-pro-v4.apk");
const APK_RELEASE_URL = String(process.env.APK_RELEASE_URL || "").trim();

for (const dir of [UPLOADS, OUTPUTS, RELEASES]) {
  fs.mkdirSync(dir, { recursive: true });
}

app.use(express.json({ limit: "25mb" }));
app.use(express.urlencoded({ extended: true }));
app.use(express.static(PUBLIC));

app.use((req, res, next) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET,POST,HEAD,OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type,Authorization");
  if (req.method === "OPTIONS") return res.sendStatus(204);
  next();
});

/* ==========================================
   PERSISTENT FILES & RENDER JOBS
========================================== */

const filesMap = new Map();
const renderJobs = new Map(); // jobId -> { id, status, progress, message, downloadUrl, error, updatedAt }

function loadFilesMap() {
  try {
    if (!fs.existsSync(JOBS_FILE)) return;
    const raw = JSON.parse(fs.readFileSync(JOBS_FILE, "utf8"));
    for (const [id, filePath] of Object.entries(raw || {})) {
      if (typeof filePath === "string" && fs.existsSync(filePath)) {
        filesMap.set(id, filePath);
      }
    }
  } catch (_) {}
}

function saveFilesMap() {
  const obj = Object.fromEntries(filesMap.entries());
  fsp.writeFile(JOBS_FILE, JSON.stringify(obj, null, 2), "utf8").catch(() => {});
}

loadFilesMap();

function setRenderJob(id, patch) {
  const prev = renderJobs.get(id) || {
    id,
    status: "queued",
    progress: 5,
    message: "កំពុងត្រៀម...",
    downloadUrl: null,
    error: null
  };
  const next = { ...prev, ...patch, updatedAt: Date.now() };
  renderJobs.set(id, next);
  return next;
}

/* ==========================================
   GEMINI MULTI API KEYS
========================================== */

function getGeminiKeys() {
  const keys = [];
  if (process.env.GEMINI_API_KEYS) {
    keys.push(...process.env.GEMINI_API_KEYS.split(/[\n,;]+/));
  }
  for (let i = 1; i <= 30; i++) {
    const key = process.env[`GEMINI_API_KEY_${i}`];
    if (key) keys.push(key);
  }
  if (process.env.GEMINI_API_KEY) {
    keys.push(process.env.GEMINI_API_KEY);
  }
  return [...new Set(keys.map(k => String(k).trim()).filter(Boolean))];
}

let keyIndex = 0;

async function geminiRequest(contents, generationConfig = {}) {
  const keys = getGeminiKeys();
  if (!keys.length) {
    throw new Error("មិនទាន់មាន Gemini API Key ក្នុង Render");
  }

  const model = process.env.GEMINI_MODEL || "gemini-2.5-flash";
  let lastError;

  for (let i = 0; i < keys.length; i++) {
    const index = (keyIndex + i) % keys.length;
    const key = keys[index];

    try {
      const response = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(key)}`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            contents,
            generationConfig: { temperature: 0.2, ...generationConfig }
          }),
          signal: AbortSignal.timeout(180000)
        }
      );

      const data = await response.json().catch(() => ({}));
      if (!response.ok) {
        lastError = new Error(data.error?.message || `Gemini HTTP ${response.status}`);
        continue;
      }

      keyIndex = (index + 1) % keys.length;
      const result = data.candidates?.[0]?.content?.parts
        ?.map(p => p.text || "")
        .join("")
        .trim();

      if (!result) throw new Error("Gemini មិនបានបញ្ជូនអត្ថបទមកវិញ");
      return result;
    } catch (error) {
      lastError = error;
    }
  }

  throw lastError || new Error("Gemini Keys ទាំងអស់បរាជ័យ");
}

/* ==========================================
   FILE UPLOAD
========================================== */

const storage = multer.diskStorage({
  destination: UPLOADS,
  filename: (req, file, cb) => {
    const ext = path.extname(file.originalname || ".mp4").replace(/[^a-zA-Z0-9.]/g, "");
    cb(null, crypto.randomUUID() + (ext || ".mp4"));
  }
});

const upload = multer({
  storage,
  limits: { fileSize: 512 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    if (!file.mimetype || !file.mimetype.startsWith("video/")) {
      return cb(new Error("សូមជ្រើសរើស File វីដេអូ"));
    }
    cb(null, true);
  }
});

async function removeFile(file) {
  if (!file) return;
  try {
    await fsp.unlink(file);
  } catch (_) {}
}

function getFile(id) {
  if (!id || !/^[a-f0-9-]{36}$/i.test(id)) {
    throw new Error("Video File ID មិនត្រឹមត្រូវ។ សូម Upload វីដេអូសារជាថ្មី។");
  }
  const file = filesMap.get(id);
  if (!file || !fs.existsSync(file)) {
    throw new Error("រកមិនឃើញឯកសារវីដេអូ (Server អាច Restart)។ សូម Upload ឡើងវិញ។");
  }
  return file;
}

/* ==========================================
   FFMPEG HELPERS
========================================== */

function runCommand(command, args, timeout = 1800000, onProgress = null) {
  return new Promise((resolve, reject) => {
    const proc = spawn(command, args, { stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "";
    let finished = false;

    const timer = setTimeout(() => {
      if (finished) return;
      proc.kill("SIGKILL");
      const error = new Error(`${command} អស់ពេលកំណត់`);
      error.details = stderr;
      finished = true;
      reject(error);
    }, timeout);

    proc.stderr.on("data", chunk => {
      const text = chunk.toString();
      stderr += text;
      if (stderr.length > 16000) stderr = stderr.slice(-16000);
      if (onProgress) onProgress(text);
    });

    proc.on("error", error => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      reject(error);
    });

    proc.on("close", code => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      if (code === 0) return resolve();
      const error = new Error(`FFmpeg បរាជ័យ: ${code}`);
      error.details = stderr;
      reject(error);
    });
  });
}

function runFFmpeg(args, timeout = 1800000, onProgress = null) {
  return runCommand("ffmpeg", args, timeout, onProgress);
}

async function checkFFmpeg() {
  try {
    await runCommand("ffmpeg", ["-version"], 10000);
    return true;
  } catch (_) {
    return false;
  }
}

function parseTimeToSec(str) {
  const m = String(str).match(/(\d+):(\d+):(\d+(?:\.\d+)?)/);
  if (!m) return 0;
  return Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]);
}

async function getVideoDurationSec(filePath) {
  return new Promise(resolve => {
    const proc = spawn("ffprobe", [
      "-v", "error",
      "-show_entries", "format=duration",
      "-of", "default=noprint_wrappers=1:nokey=1",
      filePath
    ]);
    let out = "";
    proc.stdout.on("data", d => (out += d.toString()));
    proc.on("close", () => {
      const n = Number(out.trim());
      resolve(Number.isFinite(n) && n > 0 ? n : 0);
    });
    proc.on("error", () => resolve(0));
  });
}

function num(value, fallback, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

function pct(value, fallback) {
  if (value === undefined || value === null || value === "") return fallback;
  const n = Number(String(value).replace("%", ""));
  if (!Number.isFinite(n)) return fallback;
  return n > 1 ? n / 100 : n;
}

function even(value) {
  return Math.max(2, Math.floor(value / 2) * 2);
}

function parseBoolean(value, fallback = true) {
  if (value === undefined || value === null) return fallback;
  return value === true || value === 1 || value === "true" || value === "1";
}

function splitSrt(text) {
  return String(text).trim().replace(/\r/g, "").split(/\n\s*\n/).filter(Boolean);
}

function cleanSrtOutput(raw) {
  return String(raw || "")
    .replace(/^```(?:srt)?\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim();
}

function findKhmerFontsDir() {
  const candidates = [
    "/usr/share/fonts/truetype/noto",
    "/usr/share/fonts/opentype/noto",
    "/usr/share/fonts"
  ];
  for (const dir of candidates) {
    if (fs.existsSync(dir)) return dir;
  }
  return null;
}

function isSafeHttpUrl(url) {
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:" || parsed.protocol === "http:";
  } catch (_) {
    return false;
  }
}

/* ==========================================
   HEALTH & STATIC
========================================== */

app.get("/", (req, res) => {
  res.sendFile(path.join(PUBLIC, "index.html"));
});

async function health(req, res) {
  const keys = getGeminiKeys();
  const ffmpegReady = await checkFFmpeg();
  const apkAvailable = fs.existsSync(APK_FILE_PATH) || isSafeHttpUrl(APK_RELEASE_URL);
  res.json({
    ok: true,
    service: "BONGSAO 9:16 PRO v4.2",
    geminiKeysConfigured: keys.length,
    geminiReady: keys.length > 0,
    ffmpegReady,
    apkAvailable
  });
}

app.get("/health", health);
app.get("/api/health", health);

/* ==========================================
   UPLOAD VIDEO
========================================== */

app.post("/api/upload", upload.single("video"), (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ ok: false, error: "សូមជ្រើសរើសវីដេអូ" });
    }
    const id = crypto.randomUUID();
    filesMap.set(id, req.file.path);
    saveFilesMap();

    res.json({
      ok: true,
      file: { id, name: req.file.originalname, size: req.file.size }
    });
  } catch (error) {
    res.status(500).json({ ok: false, error: error.message });
  }
});

/* ==========================================
   AUTO TRANSCRIBE + TRANSLATE VIDEO -> SRT
========================================== */

app.post("/api/transcribe-translate", async (req, res) => {
  const tempAudio = path.join(UPLOADS, `${crypto.randomUUID()}.mp3`);
  try {
    const { fileId, targetLang = "Khmer" } = req.body || {};
    const input = getFile(fileId);

    await runFFmpeg([
      "-y", "-i", input, "-vn", "-ac", "1", "-ar", "16000", "-b:a", "48k", tempAudio
    ], 300000);

    const stat = await fsp.stat(tempAudio);
    if (stat.size > 18 * 1024 * 1024) {
      return res.status(413).json({
        ok: false,
        error: "សំឡេងវីដេអូវែងពេកសម្រាប់ inline upload សូមកាត់វីដេអូខ្លីជាងនេះ"
      });
    }

    const base64Audio = (await fsp.readFile(tempAudio)).toString("base64");
    const prompt = `
Listen to this video's audio and generate a clean, accurate SRT subtitle file translated into ${targetLang}.
Rules:
- Keep accurate timestamps (HH:MM:SS,mmm --> HH:MM:SS,mmm).
- Output valid SRT only, no markdown fences, no commentary.
- Use natural, concise spoken ${targetLang}.
`;

    const raw = await geminiRequest([
      {
        role: "user",
        parts: [
          { text: prompt },
          { inline_data: { mime_type: "audio/mpeg", data: base64Audio } }
        ]
      }
    ]);

    res.json({ ok: true, srtText: cleanSrtOutput(raw) });
  } catch (error) {
    console.error("TRANSCRIBE ERROR:", error);
    res.status(500).json({ ok: false, error: error.message });
  } finally {
    await removeFile(tempAudio);
  }
});

/* ==========================================
   GEMINI SRT TRANSLATION
========================================== */

app.post("/api/translate-srt", async (req, res) => {
  try {
    const source = String(req.body?.srtText || "").trim();
    const targetLang = String(req.body?.targetLang || "Khmer").trim();
    if (!source) {
      return res.status(400).json({ ok: false, error: "សូមបញ្ចូលអត្ថបទ SRT ជាមុន" });
    }

    const blocks = splitSrt(source);
    const translated = [];

    for (let i = 0; i < blocks.length; i += 15) {
      const batch = blocks.slice(i, i + 15).join("\n\n");
      const prompt = `
Translate subtitle dialogue into natural ${targetLang}.
Rules:
- Preserve every subtitle number.
- Preserve every timestamp exactly.
- Translate dialogue only.
- Do not remove any subtitle.
- Return valid SRT only.
- Do not add explanations.

SRT:
${batch}
`;
      const result = await geminiRequest([{ role: "user", parts: [{ text: prompt }] }]);
      translated.push(cleanSrtOutput(result));
    }

    res.json({ ok: true, srtText: translated.join("\n\n") });
  } catch (error) {
    console.error("SRT ERROR:", error);
    res.status(500).json({ ok: false, error: error.message });
  }
});

/* ==========================================
   BACKGROUND VIDEO RENDERING (9:16)
========================================== */

async function startPortraitJob(body) {
  const input = getFile(body.fileId);
  const jobId = crypto.randomUUID();
  const output = path.join(OUTPUTS, `${jobId}.mp4`);
  const srtPath = path.join(UPLOADS, `${jobId}.srt`);
  const hasSrt = typeof body.srtText === "string" && body.srtText.trim().length > 0;

  setRenderJob(jobId, {
    status: "processing",
    progress: 10,
    message: "កំពុងចាប់ផ្ដើម FFmpeg...",
    downloadUrl: null,
    error: null
  });

  (async () => {
    try {
      const duration = await getVideoDurationSec(input);
      const is1080 = body.resolution === "1080p";
      const outW = is1080 ? 1080 : 720;
      const outH = is1080 ? 1920 : 1280;

      const blur = body.blur || {};
      const bx = num(pct(blur.x, 0.05), 0.05, 0, 0.99);
      const by = num(pct(blur.y, 0.75), 0.75, 0, 0.99);
      const bw = num(pct(blur.width, 0.9), 0.9, 0.02, 1 - bx);
      const bh = num(pct(blur.height, 0.19), 0.19, 0.02, 1 - by);
      const blurEnabled = parseBoolean(blur.enabled, true);
      const radius = num(body.blurAmount ?? blur.amount, 26, 0, 30);

      const filters = [
        `[0:v]scale=${outW}:${outH}:force_original_aspect_ratio=increase,crop=${outW}:${outH},setsar=1[vbase]`
      ];
      let current = "[vbase]";

      if (blurEnabled && radius > 0) {
        const px = even(bx * outW);
        const py = even(by * outH);
        const pw = even(Math.min(bw * outW, outW - px));
        const ph = even(Math.min(bh * outH, outH - py));
        const safeX = Math.max(0, Math.min(px, outW - pw));
        const safeY = Math.max(0, Math.min(py, outH - ph));
        const luma = Math.max(2, Math.min(20, Math.round(radius * 0.65)));

        filters.push("[vbase]split=2[base][src]");
        filters.push(`[src]crop=${pw}:${ph}:${safeX}:${safeY},boxblur=${luma}:2[blur]`);
        filters.push(`[base][blur]overlay=${safeX}:${safeY}:shortest=1[vblur]`);
        current = "[vblur]";
      }

      if (hasSrt) {
        await fsp.writeFile(srtPath, body.srtText.replace(/\r\n/g, "\n"), "utf8");
        const escaped = srtPath
          .replace(/\\/g, "/")
          .replace(/:/g, "\\:")
          .replace(/'/g, "\\'")
          .replace(/\[/g, "\\[")
          .replace(/\]/g, "\\]");

        const fontsDir = findKhmerFontsDir();
        const fontsOpt = fontsDir ? `:fontsdir='${fontsDir.replace(/:/g, "\\:")}'` : "";
        filters.push(
          `${current}subtitles='${escaped}':charenc=UTF-8${fontsOpt}:force_style='FontName=Noto Sans Khmer,FontSize=18,Alignment=2,MarginV=240,Outline=2,Shadow=1'[vsub]`
        );
        current = "[vsub]";
      }

      const args = ["-y", "-i", input, "-filter_complex", filters.join(";"), "-map", current];
      if (parseBoolean(body.originalAudio, true)) {
        args.push("-map", "0:a?", "-c:a", "aac", "-b:a", "128k");
      } else {
        args.push("-an");
      }

      args.push(
        "-c:v", "libx264",
        "-preset", "ultrafast",
        "-crf", "25",
        "-pix_fmt", "yuv420p",
        "-r", "24",
        "-movflags", "+faststart",
        "-max_muxing_queue_size", "2048",
        output
      );

      await runFFmpeg(args, 1800000, chunk => {
        if (!duration) return;
        const m = chunk.match(/time=(\d+:\d+:\d+(?:\.\d+)?)/);
        if (!m) return;
        const curSec = parseTimeToSec(m[1]);
        const ratio = Math.min(0.96, Math.max(0.15, curSec / duration));
        setRenderJob(jobId, {
          status: "processing",
          progress: Math.round(ratio * 100),
          message: `កំពុង Render (${Math.round(ratio * 100)}%)...`
        });
      });

      if (!fs.existsSync(output) || fs.statSync(output).size === 0) {
        throw new Error("MP4 មិនត្រូវបានបង្កើត");
      }

      setRenderJob(jobId, {
        status: "done",
        progress: 100,
        message: "បម្លែង MP4 រួចរាល់!",
        downloadUrl: `/api/download/${jobId}`
      });
    } catch (error) {
      console.error("VIDEO JOB ERROR:", error);
      setRenderJob(jobId, {
        status: "error",
        progress: 0,
        message: error.message || "Video Processing Error",
        error: error.message || "Video Processing Error"
      });
    } finally {
      await removeFile(srtPath);
    }
  })();

  return jobId;
}

app.post("/api/process/portrait", async (req, res) => {
  try {
    const jobId = await startPortraitJob(req.body || {});
    res.json({ ok: true, jobId, statusUrl: `/api/job/${jobId}` });
  } catch (error) {
    res.status(400).json({ ok: false, error: error.message });
  }
});

app.get("/api/job/:id", (req, res) => {
  const id = req.params.id;
  const job = renderJobs.get(id);
  if (!job) {
    return res.status(404).json({ ok: false, error: "រកមិនឃើញ Job" });
  }
  res.json({ ok: true, job });
});

/* ==========================================
   DOWNLOAD APK (ANDROID)
========================================== */

app.head("/api/download/apk", (req, res) => {
  if (fs.existsSync(APK_FILE_PATH)) {
    res.type("application/vnd.android.package-archive");
    return res.sendStatus(200);
  }
  if (isSafeHttpUrl(APK_RELEASE_URL)) {
    return res.redirect(302, APK_RELEASE_URL);
  }
  return res.sendStatus(404);
});

app.get("/api/download/apk", (req, res) => {
  if (fs.existsSync(APK_FILE_PATH)) {
    res.type("application/vnd.android.package-archive");
    return res.download(APK_FILE_PATH, "BONGSAO-9-16-PRO-V4.apk");
  }
  if (isSafeHttpUrl(APK_RELEASE_URL)) {
    return res.redirect(302, APK_RELEASE_URL);
  }
  return res.status(404).json({
    ok: false,
    error:
      "មិនទាន់មាន File APK នៅលើ Server ទេ។ សូមដាក់ bongsao-9-16-pro-v4.apk ក្នុង public/releases/ ឬកំណត់ APK_RELEASE_URL។"
  });
});

/* ==========================================
   DOWNLOAD MP4
========================================== */

app.get("/api/download/:id", (req, res) => {
  const id = req.params.id;
  if (!/^[a-f0-9-]{36}$/i.test(id)) {
    return res.status(400).json({ ok: false, error: "File ID មិនត្រឹមត្រូវ" });
  }

  const file = path.join(OUTPUTS, `${id}.mp4`);
  if (!fs.existsSync(file)) {
    return res.status(404).json({ ok: false, error: "រកមិនឃើញ MP4" });
  }

  res.download(file, "BONGSAO-9-16-PRO.mp4");
});

/* ==========================================
   ERROR HANDLER
========================================== */

app.use((err, req, res, next) => {
  console.error("SERVER ERROR:", err);
  if (res.headersSent) return next(err);
  res.status(err instanceof multer.MulterError ? 413 : 500).json({
    ok: false,
    error: err.message || "Server Error"
  });
});

app.listen(PORT, "0.0.0.0", () => {
  console.log(`BONGSAO 9:16 PRO v4.2 listening on ${PORT}`);
  console.log(`Gemini Keys configured: ${getGeminiKeys().length
