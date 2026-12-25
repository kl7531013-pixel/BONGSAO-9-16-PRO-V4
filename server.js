
"use strict";

/* ==========================================
   BONGSAO 9:16 PRO V4
   COMPLETE VIDEO BACKEND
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
  res.setHeader(
    "Access-Control-Allow-Headers",
    "Content-Type,Authorization"
  );

  if (req.method === "OPTIONS") {
    return res.sendStatus(204);
  }

  next();
});

/* ==========================================
   GEMINI MULTI API KEYS
========================================== */

function getGeminiKeys() {
  const keys = [];

  if (process.env.GEMINI_API_KEYS) {
    keys.push(
      ...process.env.GEMINI_API_KEYS.split(/[\n,;]+/)
    );
  }

  for (let i = 1; i <= 30; i++) {
    const key = process.env[`GEMINI_API_KEY_${i}`];
    if (key) keys.push(key);
  }

  if (process.env.GEMINI_API_KEY) {
    keys.push(process.env.GEMINI_API_KEY);
  }

  return [
    ...new Set(
      keys.map(k => k.trim()).filter(Boolean)
    )
  ];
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
          }),
          signal: AbortSignal.timeout(120000)
        }
      );

      const data = await response.json();

      if (!response.ok) {
        lastError = new Error(
          data.error?.message ||
          `Gemini HTTP ${response.status}`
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
        throw new Error(
          "Gemini មិនបានបញ្ជូនអត្ថបទមកវិញ"
        );
      }

      return result;

    } catch (error) {
      lastError = error;
    }
  }

  throw lastError ||
    new Error("Gemini Keys ទាំងអស់បរាជ័យ");
}

/* ==========================================
   FILE UPLOAD
========================================== */

const storage = multer.diskStorage({
  destination: UPLOADS,

  filename: (req, file, cb) => {
    const ext = path.extname(
      file.originalname || ".bin"
    ).replace(/[^a-zA-Z0-9.]/g, "");

    cb(null, crypto.randomUUID() + ext);
  }
});

const upload = multer({
  storage,

  limits: {
    fileSize: 512 * 1024 * 1024
  },

  fileFilter: (req, file, cb) => {
    if (!file.mimetype.startsWith("video/")) {
      return cb(
        new Error("សូមជ្រើសរើស File វីដេអូ")
      );
    }

    cb(null, true);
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
  if (!id || !/^[a-f0-9-]{36}$/i.test(id)) {
    throw new Error("Video File ID មិនត្រឹមត្រូវ");
  }

  const file = jobs.get(id);

  if (!file || !fs.existsSync(file)) {
    throw new Error("រកមិនឃើញឯកសារវីដេអូ");
  }

  return file;
}

/* ==========================================
   FFMPEG
========================================== */

function runCommand(command, args, timeout = 600000) {
  return new Promise((resolve, reject) => {
    const proc = spawn(command, args, {
      stdio: ["ignore", "ignore", "pipe"]
    });

    let stderr = "";
    let finished = false;

    const timer = setTimeout(() => {
      if (finished) return;

      proc.kill("SIGKILL");

      const error = new Error(
        `${command} អស់ពេលកំណត់`
      );

      error.details = stderr;
      finished = true;
      reject(error);

    }, timeout);

    proc.stderr.on("data", chunk => {
      stderr += chunk.toString();

      if (stderr.length > 16000) {
        stderr = stderr.slice(-16000);
      }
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

      if (code === 0) {
        resolve();
        return;
      }

      const error = new Error(
        `FFmpeg បរាជ័យ: ${code}`
      );

      error.details = stderr;
      reject(error);
    });
  });
}

function runFFmpeg(args) {
  return runCommand("ffmpeg", args);
}

async function checkFFmpeg() {
  try {
    await runCommand("ffmpeg", ["-version"], 10000);
    return true;
  } catch (_) {
    return false;
  }
}

/* ==========================================
   HELPERS
========================================== */

function num(value, fallback, min, max) {
  const n = Number(value);

  if (!Number.isFinite(n)) return fallback;

  return Math.max(min, Math.min(max, n));
}

function pct(value, fallback) {
  if (
    value === undefined ||
    value === null ||
    value === ""
  ) {
    return fallback;
  }

  const n = Number(
    String(value).replace("%", "")
  );

  if (!Number.isFinite(n)) return fallback;

  return n > 1 ? n / 100 : n;
}

function even(value) {
  return Math.max(
    2,
    Math.floor(value / 2) * 2
  );
}

function parseBoolean(value, fallback = true) {
  if (value === undefined || value === null) {
    return fallback;
  }

  return (
    value === true ||
    value === 1 ||
    value === "true" ||
    value === "1"
  );
}

function splitSrt(text) {
  return String(text)
    .trim()
    .replace(/\r/g, "")
    .split(/\n\s*\n/)
    .filter(Boolean);
}

/* ==========================================
   HEALTH
========================================== */

app.get("/", (req, res) => {
  res.sendFile(
    path.join(PUBLIC, "index.html")
  );
});

app.get("/health", health);
app.get("/api/health", health);

async function health(req, res) {
  const keys = getGeminiKeys();
  const ffmpegReady = await checkFFmpeg();

  res.json({
    ok: true,
    service: "BONGSAO 9:16 PRO v4",
    geminiKeysConfigured: keys.length,
    geminiReady: keys.length > 0,
    ffmpegReady
  });
}

/* ==========================================
   UPLOAD VIDEO
========================================== */

app.post(
  "/api/upload",
  upload.single("video"),
  (req, res) => {
    try {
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

    } catch (error) {
      res.status(500).json({
        ok: false,
        error: error.message
      });
    }
  }
);

/* ==========================================
   GEMINI SRT TRANSLATION
========================================== */

app.post(
  "/api/translate-srt",
  async (req, res) => {
    try {
      const source = String(
        req.body.srtText || ""
      ).trim();

      if (!source) {
        return res.status(400).json({
          ok: false,
          error: "សូមបញ្ចូលអត្ថបទ SRT ជាមុន"
        });
      }

      const blocks = splitSrt(source);
      const translated = [];

      for (let i = 0; i < blocks.length; i += 15) {
        const batch = blocks
          .slice(i, i + 15)
          .join("\n\n");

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
      console.error("SRT ERROR:", error);

      res.status(500).json({
        ok: false,
        error: error.message
      });
    }
  }
);

/* ==========================================
   VIDEO PROCESSING 9:16
   MANUAL BLUR + SRT + ORIGINAL AUDIO

   FIX:
   Do not create split outputs unless blur
   is enabled. This prevents:
   "Filter split has an unconnected output"
========================================== */

app.post(
  "/api/process/portrait",
  async (req, res) => {
    const body = req.body || {};

    let srtPath = null;

    try {
      const input = getFile(body.fileId);

      const jobId = crypto.randomUUID();

      const output = path.join(
        OUTPUTS,
        jobId + ".mp4"
      );

      /* MANUAL BLUR SETTINGS */

      const blur = body.blur || {};

      const bx = num(
        pct(blur.x, 0.18),
        0.18,
        0,
        0.99
      );

      const by = num(
        pct(blur.y, 0.88),
        0.88,
        0,
        0.99
      );

      const bw = num(
        pct(blur.width, 0.80),
        0.80,
        0.01,
        1 - bx
      );

      const bh = num(
        pct(blur.height, 0.12),
        0.12,
        0.01,
        1 - by
      );

      const blurEnabled = parseBoolean(
        blur.enabled,
        true
      );

      const radius = num(
        body.blurAmount ?? blur.amount,
        10,
        0,
        30
      );

      /* VIDEO FILTERS */

      const filters = [];

      /*
        First create the portrait video.
        No split is created at this stage.
      */

      filters.push(
        "[0:v]" +
        "scale=1080:1920:force_original_aspect_ratio=increase," +
        "crop=1080:1920," +
        "setsar=1" +
        "[vbase]"
      );

      let current = "[vbase]";

      /* MANUAL BLUR */

      if (blurEnabled && radius > 0) {
        const px = even(bx * 1080);
        const py = even(by * 1920);

        const pw = even(
          Math.min(
            bw * 1080,
            1080 - px
          )
        );

        const ph = even(
          Math.min(
            bh * 1920,
            1920 - py
          )
        );

        const safeX = Math.max(
          0,
          Math.min(px, 1080 - pw)
        );

        const safeY = Math.max(
          0,
          Math.min(py, 1920 - ph)
        );

        /*
          Split is only used when blur is enabled.
          Both [base] and [src] are connected.
        */

        filters.push(
          "[vbase]split=2[base][src]"
        );

        filters.push(
          `[src]crop=${pw}:${ph}:${safeX}:${safeY},` +
          `boxblur=${Math.max(
            1,
            Math.round(radius / 2)
          )}:2[blur]`
        );

        filters.push(
          `[base][blur]overlay=${safeX}:${safeY}:shortest=1[vblur]`
        );

        current = "[vblur]";
      }

      /* SUBTITLE BURN-IN */

      if (
        typeof body.srtText === "string" &&
        body.srtText.trim()
      ) {
        srtPath = path.join(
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
          .replace(/'/g, "\\'")
          .replace(/\[/g, "\\[")
          .replace(/\]/g, "\\]");

        filters.push(
          `${current}subtitles='${escaped}':` +
          "force_style='FontSize=18,Alignment=2,MarginV=120'[vsub]"
        );

        current = "[vsub]";
      }

      /* FFMPEG ARGUMENTS */

      const args = [
        "-y",
        "-i", input,

        "-filter_complex",
        filters.join(";"),

        "-map", current
      ];

      /* ORIGINAL AUDIO */

      const originalAudio = parseBoolean(
        body.originalAudio,
        true
      );

      if (originalAudio) {
        args.push("-map", "0:a?");
        args.push("-c:a", "aac");
        args.push("-b:a", "128k");
      } else {
        args.push("-an");
      }

      /* VIDEO EXPORT */

      args.push(
        "-c:v", "libx264",
        "-preset", "veryfast",
        "-crf", "23",
        "-pix_fmt", "yuv420p",
        "-r", "30",
        "-movflags", "+faststart",
        "-max_muxing_queue_size", "2048",
        output
      );

      console.log("PROCESS START:", jobId);

      console.log("BLUR:", {
        enabled: blurEnabled,
        x: bx,
        y: by,
        width: bw,
        height: bh,
        amount: radius
      });

      console.log(
        "FFMPEG FILTER:",
        filters.join(";")
      );

      await runFFmpeg(args);

      if (
        !fs.existsSync(output) ||
        fs.statSync(output).size === 0
      ) {
        throw new Error(
          "MP4 មិនត្រូវបានបង្កើត"
        );
      }

      console.log(
        "PROCESS COMPLETE:",
        jobId
      );

      res.json({
        ok: true,

        file: {
          id: jobId,
          downloadUrl: `/api/download/${jobId}`
        }
      });

    } catch (error) {
      console.error(
        "VIDEO PROCESS ERROR:",
        error
      );

      if (!res.headersSent) {
        res.status(500).json({
          ok: false,
          error:
            error.message ||
            "Video Processing Error",
          details: error.details || ""
        });
      }

    } finally {
      await removeFile(srtPath);
    }
  }
);

/* ==========================================
   DOWNLOAD MP4
========================================== */

app.get(
  "/api/download/:id",
  (req, res) => {
    const id = req.params.id;

    if (!/^[a-f0-9-]{36}$/i.test(id)) {
      return res.status(400).json({
        ok: false,
        error: "File ID មិនត្រឹមត្រូវ"
      });
    }

    const file = path.join(
      OUTPUTS,
      id + ".mp4"
    );

    if (!fs.existsSync(file)) {
      return res.status(404).json({
        ok: false,
        error: "រកមិនឃើញ MP4"
      });
    }

    res.download(
      file,
      "BONGSAO-9-16-PRO.mp4"
    );
  }
);

/* ==========================================
   ERROR HANDLER
========================================== */

app.use((err, req, res, next) => {
  console.error("SERVER ERROR:", err);

  if (res.headersSent) {
    return next(err);
  }

  res.status(
    err instanceof multer.MulterError ? 413 : 500
  ).json({
    ok: false,
    error: err.message || "Server Error"
  });
});

/* ==========================================
   START SERVER
========================================== */

app.listen(PORT, "0.0.0.0", () => {
  console.log(
    `BONGSAO 9:16 PRO v4 listening on ${PORT}`
  );

  console.log(
    `Gemini Keys configured: ${getGeminiKeys().length}`
  );
});
