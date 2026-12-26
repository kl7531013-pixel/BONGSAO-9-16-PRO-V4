"use strict";

const express = require("express");
const multer = require("multer");
const fs = require("fs");
const fsp = require("fs/promises");
const path = require("path");
const crypto = require("crypto");

const app = express();
const PORT = Number(process.env.PORT || 10000);

const ROOT_DIR = __dirname;
const PUBLIC_DIR = path.join(ROOT_DIR, "public");
const WORK_DIR = process.env.WORK_DIR || path.join(ROOT_DIR, "tmp_work");
const UPLOAD_DIR = path.join(WORK_DIR, "uploads");

fs.mkdirSync(PUBLIC_DIR, { recursive: true });
fs.mkdirSync(UPLOAD_DIR, { recursive: true });

app.use(express.json({ limit: "25mb" }));
app.use(express.static(PUBLIC_DIR));

const ENV_KEYS = (process.env.GEMINI_API_KEYS || process.env.GEMINI_API_KEY || "")
  .split(/[\n,]+/)
  .map((k) => k.trim())
  .filter(Boolean);

const GEMINI_MODEL = (process.env.GEMINI_MODEL || "gemini-3.5-flash-lite").trim();

const upload = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, cb) => cb(null, UPLOAD_DIR),
    filename: (_req, file, cb) => {
      const ext = path.extname(file.originalname || ".mp4") || ".mp4";
      cb(null, `${crypto.randomUUID()}${ext}`);
    },
  }),
});

function stripChinese(text) {
  return String(text || "")
    .replace(/[\u4E00-\u9FFF\u3400-\u4DBF\uF900-\uFAFF]/g, "")
    .replace(/[ \t]{2,}/g, " ")
    .trim();
}

async function callGeminiWithKeys(parts, clientKeys = []) {
  const keys = Array.from(new Set([...(Array.isArray(clientKeys) ? clientKeys : []), ...ENV_KEYS])).filter(Boolean);
  if (!keys.length) throw new Error("មិនមាន Gemini API Keys ទេ");

  let lastErr = null;
  for (let i = 0; i < keys.length; i++) {
    const key = keys[(Date.now() + i) % keys.length];
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
      GEMINI_MODEL
    )}:generateContent?key=${encodeURIComponent(key)}`;
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          contents: [{ role: "user", parts }],
          generationConfig: { temperature: 0.15 },
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error?.message || `HTTP ${res.status}`);
      const raw = data?.candidates?.[0]?.content?.parts?.map((p) => p.text || "").join("").trim();
      if (!raw) throw new Error("Empty response");
      return stripChinese(raw);
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr;
}

app.get("/api/health", (_req, res) => {
  res.json({ ok: true, model: GEMINI_MODEL, envKeysCount: ENV_KEYS.length });
});

app.post("/api/upload", upload.single("video"), (req, res) => {
  if (!req.file) return res.status(400).json({ ok: false, error: "មិនមាន file វីដេអូ" });
  res.json({ ok: true, file: { id: path.parse(req.file.filename).name, name: req.file.originalname } });
});

app.post("/api/translate-srt", async (req, res) => {
  try {
    const { srtText, apiKeys } = req.body || {};
    if (!String(srtText || "").trim()) return res.status(400).json({ ok: false, error: "ទទេ" });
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
    const entries = await fsp.readdir(UPLOAD_DIR);
    const match = entries.find((f) => path.parse(f).name === fileId);
    if (!match) return res.status(404).json({ ok: false, error: "រកមិនឃើញវីដេអូ" });
    const filePath = path.join(UPLOAD_DIR, match);
    const stat = await fsp.stat(filePath);
    if (stat.size > 18 * 1024 * 1024) {
      return res.status(413).json({ ok: false, error: "វីដេអូធំពេក សូមដាក់ .SRT ឬកាត់ខ្លីជាមុន" });
    }
    const b64 = (await fsp.readFile(filePath)).toString("base64");
    const out = await callGeminiWithKeys(
      [
        { inlineData: { mimeType: "video/mp4", data: b64 } },
        { text: "Transcribe and translate to 100% natural Khmer SRT. Zero Chinese characters. Return ONLY raw SRT." },
      ],
      apiKeys
    );
    res.json({ ok: true, srtText: out });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.get("*", (_req, res) => res.sendFile(path.join(PUBLIC_DIR, "index.html")));

app.listen(PORT, () => console.log(`BONGSAO 9:16 PRO listening on :${PORT}`));
