
"use strict";

const express = require("express");
const multer = require("multer");
const path = require("path");
const fs = require("fs");
const crypto = require("crypto");
const videoEngine = require("./video-engine");

const app = express();
const PORT = process.env.PORT || 10000;

const uploadDir = path.join(__dirname, "uploads");
const outputDir = path.join(__dirname, "outputs");
const publicDir = path.join(__dirname, "public");

for (const dir of [uploadDir, outputDir]) {
  fs.mkdirSync(dir, { recursive: true });
}

app.use(express.json({ limit: "10mb" }));
app.use(express.static(publicDir));

const storage = multer.diskStorage({
  destination: (_req, _file, cb) => cb(null, uploadDir),
  filename: (_req, file, cb) => {
    const ext = path.extname(file.originalname)
      .toLowerCase().replace(/[^.a-z0-9]/g, "");
    cb(null, crypto.randomUUID() + ext);
  }
});

const upload = multer({
  storage,
  limits: { fileSize: 512 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    if (file.mimetype.startsWith("video/")) {
      cb(null, true);
    } else {
      cb(new Error("សូមជ្រើសរើសឯកសារវីដេអូ"));
    }
  }
});

function getGeminiKeys() {
  return [
    process.env.GEMINI_API_KEY,
    ...Array.from({ length: 6 }, (_, i) =>
      process.env["GEMINI_API_KEY_" + (i + 1)]
    )
  ].filter(Boolean);
}

function asyncRoute(fn) {
  return (req, res, next) =>
    Promise.resolve(fn(req, res, next)).catch(next);
}

function getUploadedVideo(id) {
  if (!id || id !== path.basename(id)) {
    throw new Error("Video ID មិនត្រឹមត្រូវ");
  }

  const file = path.join(uploadDir, id);

  if (!fs.existsSync(file)) {
    throw new Error("រកមិនឃើញវីដេអូ");
  }

  return file;
}

app.get("/api/health", (_req, res) => {
  res.json({
    ok: true,
    service: "BONGSAO 9:16 PRO v4",
    version: "4.0.0",
    geminiKeysConfigured: getGeminiKeys().length,
    videoUpload: true,
    portraitConversion: true,
    videoChunking: true,
    khmerTTS: false,
    automaticBlur: false,
    output: {
      width: 1080,
      height: 1920,
      aspectRatio: "9:16",
      format: "mp4"
    }
  });
});

app.post("/api/upload", upload.single("video"), (req, res) => {
  if (!req.file) {
    return res.status(400).json({
      ok: false,
      error: "សូមជ្រើសរើសវីដេអូ"
    });
  }

  res.json({
    ok: true,
    file: {
      name: req.file.originalname,
      size: req.file.size,
      id: req.file.filename
    }
  });
});

app.post("/api/process/portrait", asyncRoute(async (req, res) => {
  const input = getUploadedVideo(req.body.fileId);
  const name = crypto.randomUUID() + "-portrait.mp4";
  const output = path.join(outputDir, name);

  await videoEngine.createPortraitVideo(input, output);

  res.json({
    ok: true,
    file: {
      id: name,
      downloadUrl: "/api/download/" + name
    }
  });
}));

app.post("/api/process/split", asyncRoute(async (req, res) => {
  const input = getUploadedVideo(req.body.fileId);
  const seconds = Number(req.body.chunkSeconds || 60);

  if (!Number.isInteger(seconds) || seconds < 10 || seconds > 600) {
    throw new Error("កំណត់កង់ពី 10 ដល់ 600 វិនាទី");
  }

  const chunks = await videoEngine.splitVideo(input, seconds);

  res.json({
    ok: true,
    chunks: chunks.map(file => ({
      id: path.basename(file),
      downloadUrl: "/api/download/" + path.basename(file)
    }))
  });
}));

app.get("/api/download/:filename", (req, res, next) => {
  const name = req.params.filename;

  if (!/^[a-zA-Z0-9._-]+\.mp4$/i.test(name)) {
    return res.status(400).json({
      ok: false,
      error: "ឈ្មោះឯកសារមិនត្រឹមត្រូវ"
    });
  }

  const file = path.join(outputDir, name);

  if (!fs.existsSync(file)) {
    return res.status(404).json({
      ok: false,
      error: "រកមិនឃើញ MP4"
    });
  }

  res.download(file, name, err => {
    if (err && !res.headersSent) next(err);
  });
});

app.get("/api/status", (_req, res) => {
  res.json({
    ok: true,
    app: "BONGSAO 9:16 PRO v4",
    status: "running"
  });
});

app.use((err, _req, res, _next) => {
  console.error(err.message);
  if (res.headersSent) return;

  res.status(400).json({
    ok: false,
    error: err.message || "Server error"
  });
});

app.get("*", (_req, res) => {
  res.sendFile(path.join(publicDir, "index.html"));
});

app.listen(PORT, "0.0.0.0", () => {
  console.log("BONGSAO 9:16 PRO v4 READY");
  console.log("PORT:", PORT);
});
