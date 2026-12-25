"use strict";

/* ==========================================
   BONGSAO 9:16 PRO V4.2 (PART 1/2)
   CONFIG, JOBS, GEMINI, UPLOAD, SRT, APK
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

const filesMap = new Map();
const renderJobs = new Map();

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
   BONGSAO 9:16 PRO V4.2 (PART 2/2)
   BACKGROUND JOB, POLLING, APK, MP4, LISTEN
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
  console.log(`Gemini Keys configured: ${getGeminiKeys().length}`);
});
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
