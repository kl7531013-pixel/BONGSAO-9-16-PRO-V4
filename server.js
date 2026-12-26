"use strict";

const express = require("express");
const multer = require("multer");
const fs = require("fs");
const fsp = require("fs/promises");
const path = require("path");
const crypto = require("crypto");
const { spawn } = require("child_process");

const app = express();
const PORT = Number(process.env.PORT || 10000);

const ROOT_DIR = __dirname;
const PUBLIC_DIR = path.join(ROOT_DIR, "public");
const WORK_DIR = process.env.WORK_DIR || path.join(ROOT_DIR, "tmp_work");
const UPLOAD_DIR = path.join(WORK_DIR, "uploads");
const TTS_DIR = path.join(WORK_DIR, "tts_cache");

for (const dir of [PUBLIC_DIR, UPLOAD_DIR, TTS_DIR]) {
  fs.mkdirSync(dir, { recursive: true });
}

app.use(express.json({ limit: "25mb" }));
app.use(express.static(PUBLIC_DIR));

const ENV_KEYS = (process.env.GEMINI_API_KEYS || process.env.GEMINI_API_KEY || "")
  .split(/[\n,]+/)
  .map((k) => k.trim())
  .filter(Boolean);

const RAW_MODEL = (process.env.GEMINI_MODEL || "gemini-3.5-flash-lite").trim();
const GEMINI_MODEL = RAW_MODEL.includes("2.5-flash-lite")
  ? "gemini-3.5-flash-lite"
  : RAW_MODEL;

const GEMINI_MODELS = [GEMINI_MODEL, "gemini-3.5-flash-lite"].filter(
  (v, i, a) => v && !v.includes("2.5-flash-lite") && a.indexOf(v) === i
);

const upload = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, cb) => cb(null, UPLOAD_DIR),
    filename: (_req, file, cb) => {
      const ext = path.extname(file.originalname || ".mp4") || ".mp4";
      cb(null, `${crypto.randomUUID()}${ext}`);
    },
  }),
  limits: { fileSize: 1024 * 1024 * 1024 * 3 }, // 3GB
});

function safeSegment(value) {
  return String(value || "").replace(/[^a-zA-Z0-9._-]/g, "");
}

function stripChinese(text) {
  return String(text || "")
    .replace(/[\u4E00-\u9FFF\u3400-\u4DBF\uF900-\uFAFF]/g, "")
    .replace(/[ \t]{2,}/g, " ")
    .trim();
}

function mergeKeys(clientKeys) {
  const fromClient = Array.isArray(clientKeys)
    ? clientKeys
        .map((k) => String(k || "").trim())
        .filter(Boolean)
        .slice(0, 7)
    : [];
  return Array.from(new Set([...fromClient, ...ENV_KEYS]));
}

async function callGeminiWithKeys(parts, clientKeys = [], systemInstruction = "") {
  const keys = mergeKeys(clientKeys);
  if (!keys.length) {
    throw new Error(
      "មិនមាន Gemini API Keys ទេ (សូមបញ្ចូលក្នុង UI ឬ Render Environment)"
    );
  }

  let primaryErr = null;
  let lastErr = null;
  const startOffset = Date.now();

  for (let mIdx = 0; mIdx < GEMINI_MODELS.length; mIdx++) {
    const model = GEMINI_MODELS[mIdx];
    for (let i = 0; i < keys.length; i++) {
      const key = keys[(startOffset + i) % keys.length];
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
        model
      )}:generateContent?key=${encodeURIComponent(key)}`;
      try {
        const res = await fetch(url, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            systemInstruction: systemInstruction
              ? { parts: [{ text: systemInstruction }] }
              : undefined,
            contents: [{ role: "user", parts }],
            generationConfig: { temperature: 0.15 },
          }),
        });
        const data = await res.json();
        if (!res.ok) {
          throw new Error(data?.error?.message || `Gemini HTTP ${res.status}`);
        }
        const raw =
          data?.candidates?.[0]?.content?.parts
            ?.map((p) => p.text || "")
            .join("")
            .trim() || "";
        if (!raw) throw new Error("Empty Gemini response");
        return stripChinese(raw);
      } catch (err) {
        lastErr = err;
        if (mIdx === 0 && !primaryErr) {
          primaryErr = err;
        }
      }
    }
  }

  throw primaryErr || lastErr || new Error("Gemini request failed");
}

app.get("/api/health", (_req, res) => {
  res.json({
    ok: true,
    model: GEMINI_MODEL,
    models: GEMINI_MODELS,
    envKeysCount: ENV_KEYS.length,
  });
});

app.post("/api/upload", upload.single("video"), (req, res) => {
  if (!req.file) {
    return res.status(400).json({ ok: false, error: "មិនមាន file វីដេអូ" });
  }
  const id = path.parse(req.file.filename).name;
  res.json({
    ok: true,
    file: { id, name: req.file.originalname, size: req.file.size },
  });
});

app.post("/api/translate-srt", async (req, res) => {
  try {
    const { srtText, apiKeys } = req.body || {};
    if (!String(srtText || "").trim()) {
      return res.status(400).json({ ok: false, error: "សូមបញ្ចូល SRT" });
    }
    const prompt = [
      "Translate this SRT into 100% natural Khmer.",
      "CRITICAL: Zero Chinese characters, zero Pinyin. Keep index numbers and timestamps unchanged.",
      "Return ONLY raw SRT.",
      "",
      String(srtText),
    ].join("\n");
    const out = await callGeminiWithKeys([{ text: prompt }], apiKeys);
    res.json({ ok: true, srtText: out });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.post("/api/transcribe-translate", async (req, res) => {
  try {
    const { fileId, apiKeys } = req.body || {};
    const cleanId = safeSegment(fileId);
    if (!cleanId) {
      return res.status(400).json({ ok: false, error: "fileId មិនត្រឹមត្រូវ" });
    }
    const entries = await fsp.readdir(UPLOAD_DIR);
    const match = entries.find(
      (f) => path.parse(f).name === cleanId || f === cleanId
    );
    if (!match) {
      return res.status(404).json({ ok: false, error: "រកមិនឃើញវីដេអូ" });
    }
    const filePath = path.join(UPLOAD_DIR, match);
    const stat = await fsp.stat(filePath);
    if (stat.size > 18 * 1024 * 1024) {
      return res.status(413).json({
        ok: false,
        error:
          "វីដេអូធំជាង 18MB សម្រាប់ inline transcribe — សូមដាក់ .SRT ឬកាត់ខ្លីជាមុន",
      });
    }
    const b64 = (await fsp.readFile(filePath)).toString("base64");
    const out = await callGeminiWithKeys(
      [
        { inlineData: { mimeType: "video/mp4", data: b64 } },
        {
          text: "Transcribe and translate to 100% natural Khmer SRT. Zero Chinese characters. Return ONLY raw SRT.",
        },
      ],
      apiKeys
    );
    res.json({ ok: true, srtText: out });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.post("/api/tts", async (req, res) => {
  try {
    const text = String(req.body?.text || "").trim();
    const voice =
      safeSegment(req.body?.voice || "km-KH-SreymomNeural") ||
      "km-KH-SreymomNeural";
    const rate = String(req.body?.rate || "+0%").trim();
    if (!text) {
      return res.status(400).json({ ok: false, error: "ទទេ" });
    }

    const hash = crypto
      .createHash("sha1")
      .update(`${voice}|${rate}|${text}`)
      .digest("hex");
    const outMp3 = path.join(TTS_DIR, `${hash}.mp3`);

    if (!fs.existsSync(outMp3)) {
      await new Promise((resolve, reject) => {
        const p = spawn("edge-tts", [
          "--voice",
          voice,
          "--rate",
          rate,
          "--text",
          text,
          "--write-media",
          outMp3,
        ]);
        let stderr = "";
        p.stderr.on("data", (d) => {
          stderr += d.toString();
        });
        p.on("error", reject);
        p.on("close", (code) => {
          if (code === 0) resolve();
          else reject(new Error(stderr || `edge-tts exit ${code}`));
        });
      });
    }

    res.setHeader("Content-Type", "audio/mpeg");
    res.sendFile(outMp3);
  } catch (err) {
    res.status(503).json({
      ok: false,
      error:
        "Server TTS មិនទាន់បានដំឡើង — ប្រើ browser speechSynthesis ជំនួស",
      detail: err.message,
    });
  }
});

app.get("*", (_req, res) => {
  const indexPath = path.join(PUBLIC_DIR, "index.html");
  if (!fs.existsSync(indexPath)) {
    return res.status(404).send("Missing public/index.html");
  }
  res.sendFile(indexPath);
});

app.listen(PORT, () => {
  console.log(
    `BONGSAO 9:16 PRO listening on :${PORT} | model=${GEMINI_MODEL} | envKeys=${ENV_KEYS.length}`
  );
});
