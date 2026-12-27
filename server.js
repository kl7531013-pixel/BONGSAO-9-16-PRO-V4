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
const BATCH_DIR = path.join(WORK_DIR, "batches");
const HUMAN_AUDIO_DIR = path.join(WORK_DIR, "human_audio");

for (const dir of [PUBLIC_DIR, UPLOAD_DIR, TTS_DIR, BATCH_DIR, HUMAN_AUDIO_DIR]) {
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

const GEMINI_MODELS = Array.from(
  new Set(
    [
      process.env.GEMINI_MODEL,
      GEMINI_MODEL,
      "gemini-3.5-flash-lite",
      "gemini-3.6-flash",
      "gemini-3.8-flash",
    ]
      .map((m) => String(m || "").trim())
      .filter((m) => m && !m.includes("2.5-flash"))
  )
);


const GEMINI_TTS_MODEL = (
  process.env.GEMINI_TTS_MODEL || "gemini-3.8-flash-tts"
).trim();

const GEMINI_TTS_FALLBACK_MODELS = (
  process.env.GEMINI_TTS_FALLBACK_MODELS || GEMINI_TTS_MODEL
)
  .split(/[\n,]+/)
  .map((m) => m.trim())
  .filter((m, i, a) => m && a.indexOf(m) === i);

const MALE_VOICE = (process.env.KM_MALE_VOICE || "Charon").trim();
const FEMALE_VOICE = (process.env.KM_FEMALE_VOICE || "Aoede").trim();

const BATCH_JOBS = new Map();

const upload = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, cb) => cb(null, UPLOAD_DIR),
    filename: (_req, file, cb) => {
      const ext = path.extname(file.originalname || ".mp4") || ".mp4";
      cb(null, `${crypto.randomUUID()}${ext}`);
    },
  }),
  limits: { fileSize: 1024 * 1024 * 1024 * 3 },
});

const uploadAudio = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, cb) => cb(null, HUMAN_AUDIO_DIR),
    filename: (_req, file, cb) => {
      const ext = path.extname(file.originalname || ".mp3") || ".mp3";
      cb(null, `${crypto.randomUUID()}${ext}`);
    },
  }),
  limits: { fileSize: 1024 * 1024 * 500 },
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function safeSegment(value) {
  return String(value || "").replace(/[^a-zA-Z0-9._-]/g, "");
}

function stripChinese(text) {
  return String(text || "")
    .replace(/[\u4E00-\u9FFF\u3400-\u4DBF\uF900-\uFAFF]/g, "")
    .replace(/[ \t]{2,}/g, " ")
    .trim();
}

function sanitizeKhmerLine(text) {
  return stripChinese(String(text || ""))
    .replace(/^(here is|sure|translation|khmer srt|output)\s*:?\s*/i, "")
    .replace(/^\[?(M|F|MALE|FEMALE|ប្រុស|ស្រី)\]?[:\-\s]+/i, "")
    .replace(/\s+/g, " ")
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

function isTransientDemandError(err) {
  const msg = String(err?.message || err || "").toLowerCase();
  return (
    msg.includes("high demand") ||
    msg.includes("overloaded") ||
    msg.includes("unavailable") ||
    msg.includes("503") ||
    msg.includes("429") ||
    msg.includes("quota") ||
    msg.includes("resource_exhausted")
  );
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

      for (let attempt = 0; attempt < 2; attempt++) {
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
          if (mIdx === 0 && !primaryErr) primaryErr = err;
          if (isTransientDemandError(err) && attempt < 1) {
            await sleep(1200 * (attempt + 1));
          } else {
            break;
          }
        }
      }
    }
  }

  throw primaryErr || lastErr || new Error("Gemini request failed");
}

function detectKhmerSpeaker(text) {
  const s = String(text || "").trim();
  if (
    /^\[?(M|MALE|ប្រុស)\]?[:\-\s]/i.test(s) ||
    /(លោក|ថៅកែ|បងប្រុស|ពូ|តា|មេបញ្ជាការ|បញ្ជា|បិទទីតាំង)/.test(s)
  ) {
    return { speaker: "Male", voice: MALE_VOICE, edgeVoice: "km-KH-PisethNeural" };
  }
  if (
    /^\[?(F|FEMALE|ស្រី)\]?[:\-\s]/i.test(s) ||
    /(បងស្រី|មីង|អ្នកនាង|កញ្ញា|អូនស្រី)/.test(s)
  ) {
    return {
      speaker: "Female",
      voice: FEMALE_VOICE,
      edgeVoice: "km-KH-SreymomNeural",
    };
  }
  return {
    speaker: "Female",
    voice: FEMALE_VOICE,
    edgeVoice: "km-KH-SreymomNeural",
  };
}

function parseSrtTimeToMs(ts) {
  const m = String(ts || "")
    .trim()
    .match(/(\d{2}):(\d{2}):(\d{2})[,.](\d{3})/);
  if (!m) return null;
  return (
    Number(m[1]) * 3600000 +
    Number(m[2]) * 60000 +
    Number(m[3]) * 1000 +
    Number(m[4])
  );
}

function parseSrtBlocks(srt) {
  return String(srt || "")
    .trim()
    .split(/\r?\n\r?\n/)
    .map((block) => {
      const lines = block
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean);
      if (lines.length < 2) return null;
      const timeMatch = lines[1].match(/(.+?)\s*-->\s*(.+)/);
      const startMs = timeMatch ? parseSrtTimeToMs(timeMatch[1]) : null;
      const endMs = timeMatch ? parseSrtTimeToMs(timeMatch[2]) : null;
      const text = sanitizeKhmerLine(lines.slice(2).join(" "));
      if (!text) return null;
      return { text, startMs, endMs };
    })
    .filter(Boolean);
}

async function geminiKhmerTtsToWav(text, voiceName, outWav, apiKeys = []) {
  const cleanText = sanitizeKhmerLine(text);
  if (!cleanText) throw new Error("Empty Khmer text");

  const keys = mergeKeys(apiKeys);
  if (!keys.length) throw new Error("Missing Gemini API keys");

  const prompt = [
    "Read the following Khmer text naturally with clear emotion and native pacing.",
    "Do not add any intro, outro, translation, or English words:",
    cleanText,
  ].join("\n");

  let lastErr = null;
  for (const model of GEMINI_TTS_FALLBACK_MODELS) {
    for (const key of keys) {
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
            model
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
            ]).catch(async () => {
              await runCmd("ffmpeg", [
                "-y",
                "-i", rawPath,
                "-ar", "48000",
                "-ac", "2",
                outWav,
              ]);
            });
            await fsp.unlink(rawPath).catch(() => {});
          }

          if (fs.existsSync(outWav) && fs.statSync(outWav).size > 0) {
            return outWav;
          }
          throw new Error("Generated WAV is empty");
        } catch (err) {
          lastErr = err;
          if (isTransientDemandError(err) && attempt < 1) {
            await sleep(1200 * (attempt + 1));
          } else {
            break;
          }
        }
      }
    }
  }

  throw lastErr || new Error("Gemini TTS failed");
}
async function generateKhmerVoiceoverFromSrt(
  srtText,
  workDir,
  rate = "+0%",
  apiKeys = []
) {
  const blocks = parseSrtBlocks(srtText);
  const items = blocks.length
    ? blocks
    : [sanitizeKhmerLine(srtText)]
        .filter(Boolean)
        .map((text) => ({ text, startMs: null, endMs: null }));

  if (!items.length) return null;

  const timedEntries = [];
  for (let i = 0; i < items.length; i++) {
    const { text, startMs } = items[i];
    const speaker = detectKhmerSpeaker(text);
    const wavPath = path.join(workDir, `line_${String(i).padStart(3, "0")}.wav`);

    try {
      await geminiKhmerTtsToWav(text, speaker.voice, wavPath, apiKeys);
      timedEntries.push({ wavPath, startMs });
    } catch (err) {
      console.warn(`Gemini TTS fallback to edge-tts line ${i}:`, err.message);
      const mp3Fallback = `${wavPath}.mp3`;
      try {
        await runCmd("edge-tts", [
          "--voice", speaker.edgeVoice,
          "--rate", rate,
          "--text", text,
          "--write-media", mp3Fallback,
        ]);
        await runCmd("ffmpeg", [
          "-y",
          "-i", mp3Fallback,
          "-ar", "48000",
          "-ac", "2",
          wavPath,
        ]);
        await fsp.unlink(mp3Fallback).catch(() => {});
        if (fs.existsSync(wavPath) && fs.statSync(wavPath).size > 0) {
          timedEntries.push({ wavPath, startMs });
        }
      } catch (edgeErr) {
        console.warn(`edge-tts failed line ${i}:`, edgeErr.message);
      }
    }
  }

  if (!timedEntries.length) return null;

  const mergedWav = path.join(workDir, "khmer_dub_full.wav");
  const hasTimestamps = timedEntries.every((e) => typeof e.startMs === "number");

  if (hasTimestamps && timedEntries.length > 1) {
    const args = ["-y"];
    const filterParts = [];
    const mixInputs = [];

    timedEntries.forEach((entry, idx) => {
      args.push("-i", entry.wavPath);
      const delayMs = Math.max(0, Math.round(entry.startMs));
      const label = `d${idx}`;
      filterParts.push(
        `[${idx}:a]aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo,adelay=${delayMs}|${delayMs}[${label}]`
      );
      mixInputs.push(`[${label}]`);
    });

    filterParts.push(
      `${mixInputs.join("")}amix=inputs=${timedEntries.length}:duration=longest:normalize=0,loudnorm=I=-16:TP=-1.5:LRA=11[out]`
    );

    args.push(
      "-filter_complex", filterParts.join(";"),
      "-map", "[out]",
      "-c:a", "pcm_s16le",
      "-ar", "48000",
      "-ac", "2",
      mergedWav
    );

    await runCmd("ffmpeg", args);
  } else {
    const listPath = path.join(workDir, "concat_list.txt");
    const listContent = timedEntries
      .map((e) => `file '${e.wavPath.replace(/'/g, "'\\''")}'`)
      .join("\n");
    await fsp.writeFile(listPath, listContent, "utf8");

    const rawConcat = path.join(workDir, "khmer_dub_raw.wav");
    await runCmd("ffmpeg", [
      "-y",
      "-f", "concat",
      "-safe", "0",
      "-i", listPath,
      "-c:a", "pcm_s16le",
      "-ar", "48000",
      "-ac", "2",
      rawConcat,
    ]);
    await runCmd("ffmpeg", [
      "-y",
      "-i", rawConcat,
      "-af", "loudnorm=I=-16:TP=-1.5:LRA=11",
      "-c:a", "pcm_s16le",
      "-ar", "48000",
      "-ac", "2",
      mergedWav,
    ]);
    await fsp.unlink(rawConcat).catch(() => {});
  }

  return fs.existsSync(mergedWav) && fs.statSync(mergedWav).size > 0
    ? mergedWav
    : null;
}

async function resolveKhmerAudioSource({ jobId, partName, voiceMode = "auto", aiWavPath }) {
  const mode = ["auto", "human", "ai"].includes(voiceMode) ? voiceMode : "auto";
  const humanWav = path.join(BATCH_DIR, jobId, partName, "human_voice.wav");
  const hasHuman = fs.existsSync(humanWav) && fs.statSync(humanWav).size > 0;
  const hasAi = aiWavPath && fs.existsSync(aiWavPath) && fs.statSync(aiWavPath).size > 0;

  if (mode === "human") {
    if (!hasHuman) throw new Error("បានជ្រើសសំឡេងមនុស្សពិត តែមិនទាន់មាន file សំឡេង");
    return { source: "human", audioPath: humanWav };
  }
  if (mode === "ai") {
    if (!hasAi) throw new Error("បានជ្រើសសំឡេង AI តែបង្កើតសំឡេង AI មិនបាន");
    return { source: "ai", audioPath: aiWavPath };
  }
  if (hasHuman) return { source: "human", audioPath: humanWav };
  if (hasAi) return { source: "ai", audioPath: aiWavPath };
  return { source: "none", audioPath: null };
}

function build916Filter(mode = "blur") {
  if (mode === "crop") {
    return "crop=ih*(9/16):ih:(iw-ih*(9/16))/2:0,scale=1080:1920,setsar=1";
  }
  return [
    "[0:v]scale=1080:1920:force_original_aspect_ratio=increase,crop=1080:1920,boxblur=20:5[bg]",
    "[0:v]scale=1080:1920:force_original_aspect_ratio=decrease[fg]",
    "[bg][fg]overlay=(W-w)/2:(H-h)/2,setsar=1",
  ].join(";");
}

async function mergeVideoWithKhmerAudioOnly(video916Path, khmerAudioPath, outMp4Path) {
  if (!khmerAudioPath || !fs.existsSync(khmerAudioPath)) {
    throw new Error("មិនមានសំឡេងខ្មែរសម្រាប់ផ្គុំទេ");
  }
  if (fs.statSync(khmerAudioPath).size === 0) {
    throw new Error("File សំឡេងខ្មែរទទេ (0 bytes)");
  }

  await runCmd("ffmpeg", [
    "-y",
    "-i", video916Path,
    "-i", khmerAudioPath,
    "-map", "0:v:0",
    "-map", "1:a:0",
    "-c:v", "copy",
    "-c:a", "aac",
    "-b:a", "192k",
    "-shortest",
    outMp4Path,
  ]);

  if (!fs.existsSync(outMp4Path) || fs.statSync(outMp4Path).size === 0) {
    throw new Error("បរាជ័យក្នុងការបង្កើតវីដេអូចុងក្រោយ");
  }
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
    "-i", chunkPath,
    "-vn",
    "-ac", "1",
    "-ar", "16000",
    "-b:a", "48k",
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

app.get("/api/health", (_req, res) => {
  res.json({
    ok: true,
    model: GEMINI_MODEL,
    models: GEMINI_MODELS,
    ttsModel: GEMINI_TTS_MODEL,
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
        error: "វីដេអូធំជាង 18MB សម្រាប់ inline transcribe — សូមដាក់ .SRT ឬកាត់ខ្លីជាមុន",
      });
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

app.post("/api/tts", async (req, res) => {
  try {
    const text = String(req.body?.text || "").trim();
    const rate = String(req.body?.rate || "+0%").trim();
    const apiKeys = req.body?.apiKeys || [];
    if (!text) {
      return res.status(400).json({ ok: false, error: "ទទេ" });
    }

    const speaker = detectKhmerSpeaker(text);
    const requestedVoice = safeSegment(req.body?.voice || speaker.voice) || speaker.voice;
    const hash = crypto
      .createHash("sha1")
      .update(`km-auto|${requestedVoice}|${rate}|${text}`)
      .digest("hex");
    const outWav = path.join(TTS_DIR, `${hash}.wav`);

    if (!fs.existsSync(outWav) || fs.statSync(outWav).size === 0) {
      try {
        await geminiKhmerTtsToWav(text, requestedVoice, outWav, apiKeys);
      } catch {
        const outMp3 = path.join(TTS_DIR, `${hash}.mp3`);
        await runCmd("edge-tts", [
          "--voice", speaker.edgeVoice,
          "--rate", rate,
          "--text", sanitizeKhmerLine(text),
          "--write-media", outMp3,
        ]);
        await runCmd("ffmpeg", ["-y", "-i", outMp3, "-ar", "48000", "-ac", "2", outWav]);
        await fsp.unlink(outMp3).catch(() => {});
      }
    }

    res.setHeader("Content-Type", "audio/wav");
    res.sendFile(outWav);
  } catch (err) {
    res.status(503).json({
      ok: false,
      error: "Server TTS មិនទាន់បានដំឡើង — ប្រើ browser speechSynthesis ជំនួស",
      detail: err.message,
    });
  }
});
app.post("/api/batch/:jobId/human-audio/:partName", uploadAudio.single("audio"), async (req, res) => {
  try {
    const jobId = safeSegment(req.params.jobId);
    const partName = safeSegment(req.params.partName);
    if (!req.file) {
      return res.status(400).json({ ok: false, error: "មិនមាន file សំឡេងមនុស្សពិត" });
    }
    const targetDir = path.join(BATCH_DIR, jobId, partName);
    await fsp.mkdir(targetDir, { recursive: true });
    const savedWav = path.join(targetDir, "human_voice.wav");

    await runCmd("ffmpeg", [
      "-y",
      "-i", req.file.path,
      "-vn",
      "-ar", "48000",
      "-ac", "2",
      "-af", "loudnorm=I=-16:TP=-1.5:LRA=11",
      savedWav,
    ]);
    await fsp.unlink(req.file.path).catch(() => {});

    res.json({
      ok: true,
      jobId,
      partName,
      humanAudioUrl: `/api/batch/${jobId}/human-audio/${partName}`,
    });
  } catch (err) {
    console.error("human-audio upload error:", err);
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.get("/api/batch/:jobId/human-audio/:partName", (req, res) => {
  const jobId = safeSegment(req.params.jobId);
  const partName = safeSegment(req.params.partName);
  const savedWav = path.join(BATCH_DIR, jobId, partName, "human_voice.wav");
  if (!fs.existsSync(savedWav)) {
    return res.status(404).json({ ok: false, error: "មិនទាន់មានសំឡេងមនុស្សពិត" });
  }
  res.setHeader("Content-Type", "audio/wav");
  res.sendFile(savedWav);
});

app.post("/api/batch/:jobId/render-mp4", async (req, res) => {
  try {
    const jobId = safeSegment(req.params.jobId);
    const partName = safeSegment(req.body?.partName || "part_000");
    const voiceMode = String(req.body?.voiceMode || "auto");
    const job = BATCH_JOBS.get(jobId);
    if (!job) return res.status(404).json({ ok: false, error: "រកមិនឃើញ job" });

    const jobDir = path.join(BATCH_DIR, jobId);
    const chunkPath = path.join(jobDir, "chunks", `${partName}.mp4`);
    const aiWav = path.join(jobDir, partName, "khmer_dub_full.wav");
    const finalMp4 = path.join(jobDir, `${partName}_km.mp4`);

    if (!fs.existsSync(chunkPath)) {
      return res.status(404).json({ ok: false, error: "រកមិនឃើញកង់វីដេអូ 9:16" });
    }

    const picked = await resolveKhmerAudioSource({
      jobId,
      partName,
      voiceMode,
      aiWavPath: aiWav,
    });

    if (!picked.audioPath) {
      return res.status(400).json({ ok: false, error: "មិនមានសំឡេងខ្មែរសម្រាប់ផ្គុំ" });
    }

    await mergeVideoWithKhmerAudioOnly(chunkPath, picked.audioPath, finalMp4);
    const item = job.chunks.find((c) => path.parse(c.file).name === partName);
    if (item) {
      item.audioSource = picked.source;
      item.hasKhmerVideo = true;
      item.videoUrl = `/api/batch/${jobId}/video/${partName}`;
    }

    res.json({
      ok: true,
      audioSource: picked.source,
      videoUrl: `/api/batch/${jobId}/video/${partName}`,
    });
  } catch (err) {
    console.error("render-mp4 error:", err);
    res.status(400).json({ ok: false, error: err.message });
  }
});

app.post("/api/process-km-batch", async (req, res) => {
  try {
    const {
      fileId,
      segmentMinutes = 5,
      frameMode = "blur",
      voiceMode = "auto",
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
      voiceMode: ["auto", "human", "ai"].includes(voiceMode) ? voiceMode : "auto",
      chunks: [],
      error: null,
    };
    BATCH_JOBS.set(jobId, job);

    (async () => {
      try {
        const pattern = path.join(chunksDir, "part_%03d.mp4");
        const filter = build916Filter(job.frameMode);
        const ffmpegArgs =
          job.frameMode === "crop"
            ? [
                "-y", "-i", srcPath, "-vf", filter, "-an",
                "-c:v", "libx264", "-crf", "20", "-preset", "veryfast",
                "-f", "segment", "-segment_time", String(segSec), "-reset_timestamps", "1",
                pattern,
              ]
            : [
                "-y", "-i", srcPath, "-filter_complex", filter, "-an",
                "-c:v", "libx264", "-crf", "20", "-preset", "veryfast",
                "-f", "segment", "-segment_time", String(segSec), "-reset_timestamps", "1",
                pattern,
              ];

        await runCmd("ffmpeg", ffmpegArgs);

        const files = (await fsp.readdir(chunksDir))
          .filter((f) => f.endsWith(".mp4"))
          .sort();

        job.status = "translating";
        for (let i = 0; i < files.length; i++) {
          const fname = files[i];
          const baseName = path.parse(fname).name;
          const chunkPath = path.join(chunksDir, fname);
          const partWorkDir = path.join(jobDir, baseName);
          await fsp.mkdir(partWorkDir, { recursive: true });

          const srtText = await transcribeChunkToKhmerSrt(chunkPath, apiKeys);
          const mergedWav =
            job.voiceMode === "human"
              ? null
              : await generateKhmerVoiceoverFromSrt(srtText, partWorkDir, rate, apiKeys);

          let hasVideo = false;
          let audioSource = "none";
          const finalMp4 = path.join(jobDir, `${baseName}_km.mp4`);

          try {
            const picked = await resolveKhmerAudioSource({
              jobId,
              partName: baseName,
              voiceMode: job.voiceMode,
              aiWavPath: mergedWav,
            });
            if (picked.audioPath) {
              await mergeVideoWithKhmerAudioOnly(chunkPath, picked.audioPath, finalMp4);
              hasVideo = true;
              audioSource = picked.source;
            }
          } catch (err) {
            console.error(`merge failed for ${baseName}:`, err);
            hasVideo = false;
          }

          job.chunks.push({
            index: i + 1,
            file: fname,
            srtText,
            audioSource,
            hasKhmerAudio: Boolean(mergedWav),
            audioUrl: mergedWav ? `/api/batch/${jobId}/audio/${baseName}` : null,
            hasKhmerVideo: hasVideo,
            videoUrl: hasVideo ? `/api/batch/${jobId}/video/${baseName}` : null,
          });
        }

        job.status = "done";
      } catch (err) {
        console.error("process-km-batch error:", err);
        job.status = "error";
        job.error = err.message;
      }
    })();

    res.json({
      ok: true,
      jobId,
      segmentMinutes: mins,
      frameMode: job.frameMode,
      voiceMode: job.voiceMode,
    });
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
  const audioPath = path.join(BATCH_DIR, jobId, partName, "khmer_dub_full.wav");
  if (!fs.existsSync(audioPath)) {
    return res.status(404).json({ ok: false, error: "រកមិនឃើញសំឡេងខ្មែរ" });
  }
  res.setHeader("Content-Type", "audio/wav");
  res.sendFile(audioPath);
});

app.get("/api/batch/:jobId/video/:partName", (req, res) => {
  const jobId = safeSegment(req.params.jobId);
  const partName = safeSegment(req.params.partName);
  const videoPath = path.join(BATCH_DIR, jobId, `${partName}_km.mp4`);
  if (!fs.existsSync(videoPath)) {
    return res.status(404).json({ ok: false, error: "រកមិនឃើញវីដេអូខ្មែរ" });
  }
  res.setHeader("Content-Type", "video/mp4");
  res.sendFile(videoPath);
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
