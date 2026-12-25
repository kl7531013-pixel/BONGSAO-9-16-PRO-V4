
"use strict";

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
const UPLOADS = path.join(ROOT, "uploads");
const OUTPUTS = path.join(ROOT, "outputs");

for (const dir of [UPLOADS, OUTPUTS]) {
  fs.mkdirSync(dir, { recursive: true });
}

app.use(express.json({ limit: "20mb" }));
app.use(express.urlencoded({ extended: true }));
app.use(express.static(PUBLIC));

app.use((req, res, next) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET,POST,OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type,Authorization");
  if (req.method === "OPTIONS") return res.sendStatus(204);
  next();
});

// --------------------------------
// GEMINI MULTI API KEYS
// --------------------------------

function getGeminiKeys() {
  const keys = [];

  if (process.env.GEMINI_API_KEYS) {
    keys.push(
      ...process.env.GEMINI_API_KEYS.split(/[\n,;]+/)
    );
  }

  for (let i = 1; i <= 30; i++) {
    const key =
      process.env[`GEMINI_API_KEY_${i}`];

    if (key) keys.push(key);
  }

  if (process.env.GEMINI_API_KEY) {
    keys.push(process.env.GEMINI_API_KEY);
  }

  return [...new Set(
    keys.map(k => k.trim()).filter(Boolean)
  )];
}

let keyIndex = 0;

async function geminiRequest(contents) {
  const keys = getGeminiKeys();

  if (!keys.length) {
    throw new Error("មិនទាន់មាន Gemini API Key ក្នុង Render");
  }

  const model =
    process.env.GEMINI_MODEL || "gemini-2.5-flash";

  let lastError;

  for (let i = 0; i < keys.length; i++) {
    const index = (keyIndex + i) % keys.length;

    try {
      const response = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${keys[index]}`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json"
          },
          body: JSON.stringify({
            contents,
            generationConfig: {
              temperature: 0.2
            }
          })
        }
      );

      const data = await response.json();

      if (!response.ok) {
        lastError = new Error(
          data.error?.message || "Gemini API Error"
        );
        continue;
      }

      keyIndex = (index + 1) % keys.length;

      const result =
        data.candidates?.[0]?.content?.parts
          ?.map(p => p.text || "")
          .join("")
          .trim();

      if (!result) {
        throw new Error("Gemini មិនបានបញ្ជូនអត្ថបទមកវិញ");
      }

      return result;

    } catch (error) {
      lastError = error;
    }
  }

  throw lastError || new Error("Gemini Keys ទាំងអស់បរាជ័យ");
}

// --------------------------------
// FILE UPLOAD
// --------------------------------

const storage = multer.diskStorage({
  destination: UPLOADS,
  filename: (req, file, cb) => {
    cb(
      null,
      crypto.randomUUID() +
      path.extname(file.originalname || ".bin")
    );
  }
});

const upload = multer({
  storage,
  limits: {
    fileSize: 512 * 1024 * 1024
  }
});

const jobs = new Map();

async function removeFile(file) {
  if (!file) return;
  try {
    await fsp.unlink(file);
  } catch (_) {}
}

function getFile(id) {
  const file = jobs.get(id);

  if (!file || !fs.existsSync(file)) {
    throw new Error("រកមិនឃើញឯកសារវីដេអូ");
  }

  return file;
}

// --------------------------------
// FFMPEG
// --------------------------------

function runFFmpeg(args) {
  return new Promise((resolve, reject) => {
    const proc = spawn("ffmpeg", args, {
      stdio: ["ignore", "ignore", "pipe"]
    });

    let stderr = "";

    proc.stderr.on("data", chunk => {
      stderr += chunk.toString();

      if (stderr.length > 12000) {
        stderr = stderr.slice(-12000);
      }
    });

    proc.on("error", reject);

    proc.on("close", code => {
      if (code === 0) return resolve();

      const error = new Error(
        "FFmpeg បរាជ័យ: " + code
      );

      error.details = stderr;
      reject(error);
    });
  });
}

function num(value, fallback, min, max) {
  const n = Number(value);

  if (!Number.isFinite(n)) return fallback;

  return Math.max(min, Math.min(max, n));
}

function pct(value, fallback) {
  if (value === undefined || value === null || value === "") {
    return fallback;
  }

  const n = Number(String(value).replace("%", ""));

  if (!Number.isFinite(n)) return fallback;

  return n > 1 ? n / 100 : n;
}

// --------------------------------
// HEALTH
// --------------------------------

app.get("/health", health);
app.get("/api/health", health);

function health(req, res) {
  const keys = getGeminiKeys();

  res.json({
    ok: true,
    service: "BONGSAO 9:16 PRO v4",
    geminiKeysConfigured: keys.length,
    geminiReady: keys.length > 0,
    ffmpegReady: true
  });
}

// --------------------------------
// UPLOAD VIDEO
// --------------------------------

app.post("/api/upload", upload.single("video"), (req, res) => {
  if (!req.file) {
    return res.status(400).json({
      ok: false,
      error: "សូមជ្រើសរើសវីដេអូ"
    });
  }

  const id = crypto.randomUUID();

  jobs.set(id, req.file.path);

  res.json({
    ok: true,
    file: {
      id,
      name: req.file.originalname,
      size: req.file.size
    }
  });
});

// --------------------------------
// GEMINI SRT TRANSLATION
// --------------------------------

function splitSrt(text) {
  return text
    .trim()
    .replace(/\r/g, "")
    .split(/\n\s*\n/)
    .filter(Boolean);
}

app.post("/api/translate-srt", async (req, res) => {
  try {
    const source = String(req.body.srtText || "").trim();

    if (!source) {
      return res.status(400).json({
        ok: false,
        error: "ត្រូវការអត្ថបទ SRT ដើមសិន។ មិនអាចបង្កើតចំណងជើងរងពីវីដេអូដោយស្វ័យប្រវត្តិដោយគ្មានការស្តាប់សំឡេងបានទេ។"
      });
    }

    const blocks = splitSrt(source);
    const translated = [];

    for (let i = 0; i < blocks.length; i += 15) {
      const batch = blocks.slice(i, i + 15).join("\n\n");

      const prompt = `
Translate subtitle dialogue into natural Khmer.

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

      const result = await geminiRequest([
        {
          role: "user",
          parts: [{ text: prompt }]
        }
      ]);

      translated.push(
        result
          .replace(/^```(?:srt)?/i, "")
          .replace(/```$/i, "")
          .trim()
      );
    }

    res.json({
      ok: true,
      srtText: translated.join("\n\n")
    });

  } catch (error) {
    res.status(500).json({
      ok: false,
      error: error.message
    });
  }
});

// --------------------------------
// VIDEO PROCESSING
// --------------------------------

app.post("/api/process/portrait", async (req, res) => {
  const body = req.body || {};

  try {
    const input = getFile(body.fileId);
    const jobId = crypto.randomUUID();
    const output = path.join(
      OUTPUTS,
      jobId + ".mp4"
    );

    const bx = pct(body.blur?.x, 0.18);
    const by = pct(body.blur?.y, 0.88);
    const bw = pct(body.blur?.width, 0.80);
    const bh = pct(body.blur?.height, 0.12);

    const x = num(bx, 0.18, 0, 0.99);
    const y = num(by, 0.88, 0, 0.99);
    const w = num(bw, 0.80, 0.01, 1 - x);
    const h = num(bh, 0.12, 0.01, 1 - y);

    const blurEnabled = body.blur?.enabled !== false;
    const radius = num(body.blurAmount, 10, 0, 30);

    const filters = [];

    filters.push(
      "[0:v]scale=1080:1920:force_original_aspect_ratio=increase,crop=1080:1920,setsar=1,split=2[base][src]"
    );

    let current = "[base]";

    if (blurEnabled && radius > 0) {
      filters.push(
        `[src]crop=iw*${w}:ih*${h}:iw*${x}:ih*${y},boxblur=${Math.max(1, Math.round(radius / 2))}:2[blur]`
      );

      filters.push(
        `[base][blur]overlay=W*${x}:H*${y}[vblur]`
      );

      current = "[vblur]";
    }

    if (body.srtText && body.srtText.trim()) {
      const srtPath = path.join(
        UPLOADS,
        jobId + ".srt"
      );

      await fsp.writeFile(
        srtPath,
        body.srtText,
        "utf8"
      );

      const escaped = srtPath
        .replace(/\\/g, "/")
        .replace(/:/g, "\\:")
        .replace(/'/g, "\\'");

      filters.push(
        `${current}subtitles='${escaped}':force_style='FontSize=18,Alignment=2,MarginV=120'[vsub]`
      );

      current = "[vsub]";
    }

    const args = [
      "-y",
      "-i", input,
      "-filter_complex", filters.join(";"),
      "-map", current,
      "-map", "0:a?",
      "-c:v", "libx264",
      "-preset", "veryfast",
      "-crf", "23",
      "-pix_fmt", "yuv420p",
      "-c:a", "aac",
      "-b:a", "128k",
      "-movflags", "+faststart",
      output
    ];

    if (body.originalAudio === false) {
      const audioIndex = args.indexOf("0:a?");
      if (audioIndex !== -1) {
        args.splice(audioIndex - 1, 2);
      }
    }

    await runFFmpeg(args);

    if (!fs.existsSync(output)) {
      throw new Error("MP4 មិនត្រូវបានបង្កើត");
    }

    res.json({
      ok: true,
      file: {
        id: jobId,
        downloadUrl: `/api/download/${jobId}`
      }
    });

  } catch (error) {
    res.status(500).json({
      ok: false,
      error: error.message,
      details: error.details || ""
    });
  }
});

// --------------------------------
// DOWNLOAD MP4
// --------------------------------

app.get("/api/download/:id", (req, res) => {
  const file = path.join(
    OUTPUTS,
    path.basename(req.params.id) + ".mp4"
  );

  if (!fs.existsSync(file)) {
    return res.status(404).json({
      ok: false,
      error: "រកមិនឃើញ MP4"
    });
  }

  res.download(file, "BONGSAO-9-16-PRO.mp4");
});

// --------------------------------
// ERROR HANDLER
// --------------------------------

app.use((err, req, res, next) => {
  console.error(err);

  res.status(500).json({
    ok: false,
    error: err.message || "Server Error"
  });
});

app.listen(PORT, () => {
  console.log(
    `BONGSAO 9:16 PRO v4 listening on ${PORT}`
  );
});
