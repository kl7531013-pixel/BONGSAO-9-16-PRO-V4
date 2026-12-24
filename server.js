
const express = require("express");
const multer = require("multer");
const path = require("path");
const fs = require("fs");

const app = express();
const PORT = process.env.PORT || 10000;

const uploadDir = path.join(__dirname, "uploads");

if (!fs.existsSync(uploadDir)) {
  fs.mkdirSync(uploadDir, { recursive: true });
}

app.use(express.json({ limit: "10mb" }));
app.use(express.static(path.join(__dirname, "public")));

const storage = multer.diskStorage({
  destination: (_req, _file, cb) => {
    cb(null, uploadDir);
  },
  filename: (_req, file, cb) => {
    const ext = path.extname(file.originalname);
    cb(null, Date.now() + "-" + Math.random().toString(36).slice(2) + ext);
  }
});

const upload = multer({
  storage,
  limits: {
    fileSize: 512 * 1024 * 1024
  },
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

app.get("/api/health", (_req, res) => {
  res.json({
    ok: true,
    service: "BONGSAO 9:16 PRO v4",
    version: "4.0.0",
    geminiKeysConfigured: getGeminiKeys().length,
    videoUpload: true,
    videoAnalysis: false,
    khmerTTS: false,
    automaticBlur: false,
    subtitleExport: false,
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
      error: "សូមជ្រើសរើសវីដេអូជាមុន"
    });
  }

  res.json({
    ok: true,
    message: "Upload successful",
    file: {
      name: req.file.originalname,
      size: req.file.size,
      id: req.file.filename
    }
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

  res.status(400).json({
    ok: false,
    error: err.message || "Server error"
  });
});

app.get("*", (_req, res) => {
  res.sendFile(path.join(__dirname, "public", "index.html"));
});

app.listen(PORT, "0.0.0.0", () => {
  console.log("BONGSAO 9:16 PRO v4 READY");
  console.log("PORT:", PORT);
});
