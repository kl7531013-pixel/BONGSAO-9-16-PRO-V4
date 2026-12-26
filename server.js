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
const BATCH_DIR = path.join(WORK_DIR, "batches");
fs.mkdirSync(BATCH_DIR, { recursive: true });

const BATCH_JOBS = new Map();
const GEMINI_TTS_MODEL = (
  process.env.GEMINI_TTS_MODEL || "gemini-3.8-flash-tts"
).trim();
const MALE_VOICE = (process.env.KM_MALE_VOICE || "Charon").trim();
const FEMALE_VOICE = (process.env.KM_FEMALE_VOICE || "Aoede").trim();

function detectKhmerSpeaker(text) {
  const s = String(text || "").trim();
  if (/^\[?(M|MALE|ប្រុស)\]?[:\-\s]/i.test(s) || /(លោក|ថៅកែ|បងប្រុស|ពូ|តា|មេបញ្ជាការ)/.test(s)) {
    return { speaker: "Male", voice: MALE_VOICE };
  }
  if (/^\[?(F|FEMALE|ស្រី)\]?[:\-\s]/i.test(s) || /(បងស្រី|មីង|អ្នកនាង|កញ្ញា|អូនស្រី)/.test(s)) {
    return { speaker: "Female", voice: FEMALE_VOICE };
  }
  return { speaker: "Female", voice: FEMALE_VOICE };
}

function cleanDialogueLine(text) {
  return stripChinese(String(text || ""))
    .replace(/^\[?(M|F|MALE|FEMALE|ប្រុស|ស្រី)\]?[:\-\s]+/i, "")
    .trim();
}

async function geminiKhmerTtsToWav(text, voiceName, outWav, apiKeys = []) {
  const cleanText = cleanDialogueLine(text);
  if (!cleanText) throw new Error("Empty Khmer text");

  const keys = mergeKeys(apiKeys);
  if (!keys.length) throw new Error("Missing Gemini API keys");

  const prompt = [
    "Read the following Khmer text naturally with clear emotion and native pacing.",
    "Do not add any intro, outro, translation, or English words:",
    cleanText,
  ].join("\n");

  let lastErr = null;
  for (const key of keys) {
    try {
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
        GEMINI_TTS_MODEL
      )}:generateContent?key=${encodeURIComponent(key)}`;

      const res = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          contents: [{ role: "user", parts: [{ text: prompt }] }],
          generationConfig: {
            responseModalities: ["AUDIO"],
            speechConfig: {
              languageCode: "km-KH",
              voiceConfig: {
                prebuiltVoiceConfig: { voiceName },
              },
            },
          },
        }),
      });

      const data = await res.json();
      if (!res.ok) {
        throw new Error(data?.error?.message || `TTS HTTP ${res.status}`);
      }

      const part = data?.candidates?.[0]?.content?.parts?.find(
        (p) => p?.inlineData?.data
      );
      if (!part?.inlineData?.data) {
        throw new Error("No audio inlineData returned");
      }

      const mime = String(part.inlineData.mimeType || "");
      const buf = Buffer.from(part.inlineData.data, "base64");

      if (mime.includes("wav")) {
        await fsp.writeFile(outWav, buf);
      } else {
        const rawPath = `${outWav}.pcm`;
        await fsp.writeFile(rawPath, buf);
        await runCmd("ffmpeg", [
          "-y",
          "-f", "s16le",
          "-ar", "24000",
          "-ac", "1",
          "-i", rawPath,
          "-ar", "48000",
          "-ac", "2",
          outWav,
        ]);
        await fsp.unlink(rawPath).catch(() => {});
      }

      return outWav;
    } catch (err) {
      lastErr = err;
    }
  }

  throw lastErr || new Error("Gemini TTS failed");
}

function runCmd(cmd, args) {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args);
    let stderr = "";
    let stdout = "";
    p.stdout.on("data", (d) => (stdout += d.toString()));
    p.stderr.on("data", (d) => (stderr += d.toString()));
    p.on("error", reject);
    p.on("close", (code) => {
      if (code === 0) resolve({ stdout, stderr });
      else reject(new Error(stderr || `${cmd} exited with ${code}`));
    });
  });
}

function build916Filter(mode = "blur") {
  if (mode === "crop") {
    return "crop=ih*(9/16):ih:(iw-ih*(9/16))/2:0,scale=1080:1920,setsar=1";
  }
  // រក្សាវីដេអូដើមពេញ 9:16 ដោយមានផ្ទៃ Blur នៅលើ/ក្រោម
  return [
    "[0:v]scale=1080:1920:force_original_aspect_ratio=increase,crop=1080:1920,boxblur=20:5[bg]",
    "[0:v]scale=1080:1920:force_original_aspect_ratio=decrease[fg]",
    "[bg][fg]overlay=(W-w)/2:(H-h)/2,setsar=1",
  ].join(";");
}

async function findUploadedFile(fileId) {
  const cleanId = safeSegment(fileId);
  if (!cleanId) return null;
  const entries = await fsp.readdir(UPLOAD_DIR);
  const match = entries.find(
    (f) => path.parse(f).name === cleanId || f === cleanId
  );
  return match ? path.join(UPLOAD_DIR, match) : null;
}

async function transcribeChunkToKhmerSrt(chunkPath, apiKeys) {
  const stat = await fsp.stat(chunkPath);
  const sys =
    "You are a professional Khmer video translator. Output 100% natural Khmer SRT only. Zero Chinese, zero Pinyin, zero English explanations.";

  // ប្រសិនបើ chunk តូចជាង 18MB ផ្ញើវីដេអូផ្ទាល់ តែបើធំជាង ស្រង់សំឡេង MP3 ជំនួស
  if (stat.size <= 18 * 1024 * 1024) {
    const b64 = (await fsp.readFile(chunkPath)).toString("base64");
    return callGeminiWithKeys(
      [
        { inlineData: { mimeType: "video/mp4", data: b64 } },
        { text: "Transcribe and translate to 100% natural Khmer SRT. Return ONLY raw SRT." },
      ],
      apiKeys,
      sys
    );
  }

  const audioPath = `${chunkPath}.mp3`;
  await runCmd("ffmpeg", [
    "-y",
    "-i",
    chunkPath,
    "-vn",
    "-ac",
    "1",
    "-ar",
    "16000",
    "-b:a",
    "48k",
    audioPath,
  ]);
  const b64Audio = (await fsp.readFile(audioPath)).toString("base64");
  await fsp.unlink(audioPath).catch(() => {});

  return callGeminiWithKeys(
    [
      { inlineData: { mimeType: "audio/mp3", data: b64Audio } },
      { text: "Transcribe and translate this audio into 100% natural Khmer SRT. Return ONLY raw SRT." },
    ],
    apiKeys,
    sys
  );
}

function srtToPlainKhmerText(srt) {
  return String(srt || "")
    .split(/\r?\n/)
    .filter((line) => {
      const t = line.trim();
      if (!t) return false;
      if (/^\d+$/.test(t)) return false;
      if (/\d{2}:\d{2}:\d{2}[,.]\d{3}\s*-->\s*\d{2}:\d{2}:\d{2}[,.]\d{3}/.test(t)) {
        return false;
      }
      return true;
    })
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();
}

async function generateKhmerVoiceover(text, voice = "km-KH-SreymomNeural", rate = "+0%", outMp3) {
  if (!text) return false;
  try {
    await runCmd("edge-tts", [
      "--voice",
      safeSegment(voice) || "km-KH-SreymomNeural",
      "--rate",
      rate,
      "--text",
      text,
      "--write-media",
      outMp3,
    ]);
    return fs.existsSync(outMp3);
  } catch {
    return false;
  }
}

app.post("/api/process-km-batch", async (req, res) => {
  try {
    const {
      fileId,
      segmentMinutes = 5, // 5 ឬ 10 នាទី
      frameMode = "blur", // "blur" | "crop"
      voice = "km-KH-SreymomNeural",
      rate = "+0%",
      apiKeys = [],
    } = req.body || {};

    const srcPath = await findUploadedFile(fileId);
    if (!srcPath) {
      return res.status(404).json({ ok: false, error: "រកមិនឃើញវីដេអូដើម" });
    }

    const mins = Number(segmentMinutes) === 10 ? 10 : 5;
    const segSec = mins * 60;
    const jobId = crypto.randomUUID();
    const jobDir = path.join(BATCH_DIR, jobId);
    const chunksDir = path.join(jobDir, "chunks");
    await fsp.mkdir(chunksDir, { recursive: true });

    const job = {
      jobId,
      status: "splitting",
      segmentMinutes: mins,
      frameMode: frameMode === "crop" ? "crop" : "blur",
      chunks: [],
      error: null,
    };
    BATCH_JOBS.set(jobId, job);

    // ដំណើរការផ្ទៃខាងក្រោយ ដើម្បីកុំឱ្យ timeout
    (async () => {
      try {
        const pattern = path.join(chunksDir, "part_%03d.mp4");
        const filter = build916Filter(job.frameMode);
        const ffmpegArgs =
          job.frameMode === "crop"
            ? [
                "-y",
                "-i",
                srcPath,
                "-vf",
                filter,
                "-c:v",
                "libx264",
                "-crf",
                "20",
                "-preset",
                "veryfast",
                "-c:a",
                "aac",
                "-b:a",
                "160k",
                "-f",
                "segment",
                "-segment_time",
                String(segSec),
                "-reset_timestamps",
                "1",
                pattern,
              ]
            : [
                "-y",
                "-i",
                srcPath,
                "-filter_complex",
                filter,
                "-c:v",
                "libx264",
                "-crf",
                "20",
                "-preset",
                "veryfast",
                "-c:a",
                "aac",
                "-b:a",
                "160k",
                "-f",
                "segment",
                "-segment_time",
                String(segSec),
                "-reset_timestamps",
                "1",
                pattern,
              ];

        await runCmd("ffmpeg", ffmpegArgs);

        const files = (await fsp.readdir(chunksDir))
          .filter((f) => f.endsWith(".mp4"))
          .sort();

        job.status = "translating";
        for (let i = 0; i < files.length; i++) {
          const fname = files[i];
          const chunkPath = path.join(chunksDir, fname);
          const srtText = await transcribeChunkToKhmerSrt(chunkPath, apiKeys);
          const plainKh = srtToPlainKhmerText(srtText);
          const audioFile = path.join(jobDir, `${path.parse(fname).name}.mp3`);
          const hasAudio = await generateKhmerVoiceover(plainKh, voice, rate, audioFile);

          job.chunks.push({
            index: i + 1,
            file: fname,
            srtText,
            hasKhmerAudio: hasAudio,
            audioUrl: hasAudio ? `/api/batch/${jobId}/audio/${path.parse(fname).name}` : null,
          });
        }

        job.status = "done";
      } catch (err) {
        job.status = "error";
        job.error = err.message;
      }
    })();

    res.json({ ok: true, jobId, segmentMinutes: mins, frameMode: job.frameMode });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.get("/api/batch/:jobId", (req, res) => {
  const job = BATCH_JOBS.get(safeSegment(req.params.jobId));
  if (!job) return res.status(404).json({ ok: false, error: "រកមិនឃើញ job" });
  res.json({ ok: true, job });
});

app.get("/api/batch/:jobId/audio/:partName", (req, res) => {
  const jobId = safeSegment(req.params.jobId);
  const partName = safeSegment(req.params.partName);
  const audioPath = path.join(BATCH_DIR, jobId, `${partName}.mp3`);
  if (!fs.existsSync(audioPath)) {
    return res.status(404).json({ ok: false, error: "រកមិនឃើញសំឡេងខ្មែរ" });
  }
  res.setHeader("Content-Type", "audio/mpeg");
  res.sendFile(audioPath);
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
