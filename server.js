"use strict";

const express = require("express");
const multer = require("multer");
const path = require("path");
const fs = require("fs");
const crypto = require("crypto");
const { spawn } = require("child_process");
const videoEngine = require("./video-engine");

const app = express();
const PORT = process.env.PORT || 10000;

const uploadDir = path.join(__dirname, "uploads");
const outputDir = path.join(__dirname, "outputs");
const tempDir = path.join(__dirname, "temp");
const publicDir = path.join(__dirname, "public");

for (const dir of [uploadDir, outputDir, tempDir]) {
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

function mapVoiceToEdge(voice) {
  const v = String(voice || "").toLowerCase();
  if (v.includes("piseth") || v.includes("male")) return "km-KH-PisethNeural";
  if (v.includes("sreymom") || v.includes("female")) return "km-KH-SreymomNeural";
  if (voice && voice.includes("Neural")) return voice;
  return "km-KH-PisethNeural";
}

function srtToPlainText(srtText) {
  return String(srtText || "")
    .replace(/\r/g, "")
    .split("\n")
    .filter(line => {
      const t = line.trim();
      if (!t) return false;
      if (/^\d+$/.test(t)) return false;
      if (/^\d{2}:\d{2}:\d{2}[,\.]\d{3}\s*-->\s*\d{2}:\d{2}:\d{2}[,\.]\d{3}/.test(t)) return false;
      return true;
    })
    .join(" ")
    .trim();
}

function runEdgeTts(text, voiceName, outFile) {
  return new Promise((resolve, reject) => {
    const proc = spawn("edge-tts", [
      "--voice", voiceName,
      "--text", text,
      "--write-media", outFile
    ]);

    let stderr = "";
    proc.stderr.on("data", d => { stderr += d.toString(); });
    proc.on("error", err => reject(err));
    proc.on("close", code => {
      if (code === 0 && fs.existsSync(outFile)) resolve(outFile);
      else reject(new Error(stderr.slice(-500) || "edge-tts failed"));
    });
  });
}

async function generateKhmerVoiceFromSrt(srtText, voice) {
  const plainText = srtToPlainText(srtText);
  if (!plainText) return null;

  const voiceName = mapVoiceToEdge(voice);
  const outFile = path.join(tempDir, `tts-${crypto.randomUUID()}.mp3`);

  try {
    await runEdgeTts(plainText.slice(0, 2500), voiceName, outFile);
    return outFile;
  } catch (_) {
    return null;
  }
}

async function translateVideoToKhmerSrt(inputPath, targetLang = "km") {
  const keys = getGeminiKeys();
  if (!keys.length) {
    throw new Error("មិនមាន Gemini API Key ក្នុង Render Environment Variables");
  }

  const fileBytes = fs.readFileSync(inputPath);
  const base64Data = fileBytes.toString("base64");
  const ext = path.extname(inputPath).toLowerCase();
  const mimeType = ext === ".mov" ? "video/quicktime" : "video/mp4";

  const prompt =
    `ស្តាប់សំឡេង និងមើលអក្សរក្នុងវីដេអូនេះ រួចបង្កើតជាអត្ថបទរត់ទម្រង់ SRT ជាភាសាខ្មែរ (${targetLang}) ` +
    `ដោយមានពេលវេលាត្រឹមត្រូវ (00:00:00,000 --> 00:00:03,000)។ ` +
    `សូមត្រឡប់តែអត្ថបទ SRT សុទ្ធ មិនបាច់មាន markdown \`\`\` ទេ។`;

  const models = ["gemini-2.5-flash", "gemini-2.0-flash"];
  let lastError = null;

  for (const key of keys) {
    for (const model of models) {
      try {
        const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(key)}`;
        const resp = await fetch(url, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            contents: [{
              parts: [
                { inline_data: { mime_type: mimeType, data: base64Data } },
                { text: prompt }
              ]
            }]
          })
        });

        const data = await resp.json();
        if (!resp.ok) {
          throw new Error(data?.error?.message || `Gemini HTTP ${resp.status}`);
        }

        const text = data?.candidates?.[0]?.content?.parts
          ?.map(p => p.text || "")
          .join("")
          .replace(/^```(?:srt)?\s*/i, "")
          .replace(/```$/i, "")
          .trim();

        if (text) return text;
      } catch (err) {
        lastError = err;
      }
    }
  }

  throw new Error("បកប្រែ SRT បរាជ័យ: " + (lastError?.message || "Unknown error"));
}

app.get("/api/health", (_req, res) => {
  res.json({
    ok: true,
    service: "BONGSAO 9:16 PRO v4",
    version: "4.1.0",
    geminiKeysConfigured: getGeminiKeys().length,
    videoUpload: true,
    portraitConversion: true,
    videoChunking: true,
    khmerTTS: true,
    automaticBlur: true,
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

app.post("/api/translate-srt", asyncRoute(async (req, res) => {
  const input = getUploadedVideo(req.body.fileId);
  const targetLang = req.body.targetLang || "km";
  const srtText = await translateVideoToKhmerSrt(input, targetLang);

  res.json({
    ok: true,
    srtText
  });
}));

app.post("/api/process/portrait", asyncRoute(async (req, res) => {
  const input = getUploadedVideo(req.body.fileId);
  const name = crypto.randomUUID() + "-portrait.mp4";
  const output = path.join(outputDir, name);

  const blur = req.body.blur || {
    enabled: true,
    x: 18,
    y: 88,
    width: 80,
    height: 12
  };
  const srtText = req.body.srtText || "";
  const voice = req.body.voice || "km-KH-PisethNeural";
  const originalAudio = req.body.originalAudio !== false;

  let voiceAudioPath = null;
  if (srtText.trim()) {
    voiceAudioPath = await generateKhmerVoiceFromSrt(srtText, voice);
  }

  try {
    if (typeof videoEngine.renderEditedVideo === "function") {
      await videoEngine.renderEditedVideo(input, output, {
        blur,
        srtText,
        voiceAudioPath,
        originalAudio
      });
    } else {
      await videoEngine.createPortraitVideo(input, output);
    }
  } finally {
    if (voiceAudioPath && fs.existsSync(voiceAudioPath)) {
      fs.unlinkSync(voiceAudioPath);
    }
  }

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
