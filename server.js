// server.js (Node.js + Express + Multer + FFmpeg)
const express = require('express');
const multer = require('multer');
const { spawn } = require('child_process');
const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const crypto = require('crypto');

const app = express();
const PORT = Number(process.env.PORT || 10000);

const BASE_DIR = __dirname;
const UPLOAD_DIR = path.join(BASE_DIR, 'uploads');
const OUTPUT_DIR = path.join(BASE_DIR, 'outputs');

fs.mkdirSync(UPLOAD_DIR, { recursive: true });
fs.mkdirSync(OUTPUT_DIR, { recursive: true });

// CORS (adjust origin for production if needed)
app.use((req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type,Authorization');
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});

const upload = multer({
  dest: UPLOAD_DIR,
  limits: { fileSize: 300 * 1024 * 1024 }, // 300MB
});

function clampNum(val, min, max, fallback) {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

function parsePct(val, fallback) {
  if (val === undefined || val === null || val === '') return fallback;
  const cleaned = String(val).replace('%', '').trim();
  const n = Number(cleaned);
  if (!Number.isFinite(n)) return fallback;
  // Support 0-1 or 0-100
  return n > 1 ? n / 100 : n;
}

// Clamp boxblur radius to FFmpeg's valid range [0..8]
function toBoxblurRadius(blurInput) {
  const raw = Number(blurInput);
  if (!Number.isFinite(raw)) return 4;
  // If UI sends 0..100 scale, map into 0..8; if already small, clamp directly
  const scaled = raw > 8 ? (raw / 100) * 8 : raw;
  return Math.max(0, Math.min(8, Math.round(scaled)));
}

function runFfmpeg(args) {
  return new Promise((resolve, reject) => {
    const proc = spawn('ffmpeg', args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let stderr = '';
    proc.stderr.on('data', (chunk) => {
      const text = chunk.toString();
      stderr += text;
      if (stderr.length > 16000) stderr = stderr.slice(-16000);
    });
    proc.on('error', (err) => reject(err));
    proc.on('close', (code) => {
      if (code === 0) return resolve(stderr);
      const err = new Error(`FFmpeg exited with code ${code}`);
      err.stderr = stderr;
      reject(err);
    });
  });
}

async function safeUnlink(filePath) {
  if (!filePath) return;
  try {
    await fsp.unlink(filePath);
  } catch (_) {}
}

app.get('/health', (req, res) => {
  res.json({
    ok: true,
    service: 'BONGSAO 9:16 PRO v4',
    keys: Number(process.env.GEMINI_KEYS_COUNT || 7),
  });
});

app.post(
  '/api/process',
  upload.fields([
    { name: 'video', maxCount: 1 },
    { name: 'coverAudio', maxCount: 1 },
    { name: 'logo', maxCount: 1 },
    { name: 'srt', maxCount: 1 },
  ]),
  async (req, res) => {
    const files = req.files || {};
    const videoFile = files.video?.[0];
    const coverAudioFile = files.coverAudio?.[0];
    const logoFile = files.logo?.[0];
    const srtFile = files.srt?.[0];

    if (!videoFile) {
      await Promise.all([
        safeUnlink(coverAudioFile?.path),
        safeUnlink(logoFile?.path),
        safeUnlink(srtFile?.path),
      ]);
      return res.status(400).json({ error: 'Missing video file' });
    }

    const jobId = crypto.randomUUID();
    const outputPath = path.join(OUTPUT_DIR, `${jobId}.mp4`);

    // Blur box in normalized 0..1 coordinates (defaults match UI: X 18%, Y 88%, W 80%, H 12%)
    const bx = clampNum(parsePct(req.body.blurX, 0.18), 0, 0.99, 0.18);
    const by = clampNum(parsePct(req.body.blurY, 0.88), 0, 0.99, 0.88);
    const bw = clampNum(parsePct(req.body.blurW, 0.80), 0.01, 1 - bx, 0.80);
    const bh = clampNum(parsePct(req.body.blurH, 0.12), 0.01, 1 - by, 0.12);

    const blurRadius = toBoxblurRadius(req.body.blurLevel ?? req.body.blur ?? 22);
    const lumaPower = clampNum(req.body.blurPower ?? 2, 1, 4, 2);
    const audioOffsetSec = clampNum(req.body.audioOffset ?? 0, -30, 30, 0);
    const keepOriginalAudio = String(req.body.keepOriginalAudio ?? 'true') !== 'false';
    const segmentSec = clampNum(req.body.segmentSec ?? 0, 0, 3600, 0);

    try {
      const args = ['-y', '-i', videoFile.path];

      let nextInputIdx = 1;
      let coverIdx = null;
      if (coverAudioFile) {
        coverIdx = nextInputIdx++;
        args.push('-i', coverAudioFile.path);
      }

      let logoIdx = null;
      if (logoFile) {
        logoIdx = nextInputIdx++;
        args.push('-i', logoFile.path);
      }

      // Build video filter_complex (9:16 1080x1920 + safe clamped boxblur)
      const filters = [];
      filters.push('[0:v]scale=1080:1920:force_original_aspect_ratio=decrease,pad=1080:1920:(ow-iw)/2:(oh-ih)/2,setsar=1,split=2[base][src]');
      filters.push(
        `[src]crop=iw*${bw.toFixed(4)}:ih*${bh.toFixed(4)}:iw*${bx.toFixed(4)}:ih*${by.toFixed(4)},boxblur=${blurRadius}:${lumaPower}[blur]`
      );
      filters.push(
        `[base][blur]overlay=W*${bx.toFixed(4)}:H*${by.toFixed(4)}[vAfterBlur]`
      );

      let currentVideoLabel = '[vAfterBlur]';

      if (logoIdx !== null) {
        filters.push(`[${logoIdx}:v]scale=180:-1[logoScaled]`);
        filters.push(`${currentVideoLabel}[logoScaled]overlay=W-w-36:36[vAfterLogo]`);
        currentVideoLabel = '[vAfterLogo]';
      }

      // Optional SRT burn-in if Khmer fonts are installed in image
      const srtText = (req.body.srtText || '').trim();
      let tempSrtPath = null;
      if (srtFile || srtText) {
        tempSrtPath = srtFile ? srtFile.path : path.join(UPLOAD_DIR, `${jobId}.srt`);
        if (!srtFile) await fsp.writeFile(tempSrtPath, srtText, 'utf8');
        const escapedSrt = tempSrtPath.replace(/\\/g, '/').replace(/:/g, '\\:');
        filters.push(`${currentVideoLabel}subtitles='${escapedSrt}':force_style='FontSize=18,Alignment=2,MarginV=120'[vFinal]`);
        currentVideoLabel = '[vFinal]';
      }

      // Audio routing (safely handles missing coverAudioFile)
      let mapAudio = '0:a?';
      if (coverIdx !== null) {
        const delayMs = Math.round(Math.max(0, audioOffsetSec) * 1000);
        if (keepOriginalAudio) {
          filters.push(`[0:a]volume=0.35[a0]`);
          filters.push(`[${coverIdx}:a]adelay=${delayMs}|${delayMs},volume=1.0[a1]`);
          filters.push(`[a0][a1]amix=inputs=2:duration=first:dropout_transition=2[aOut]`);
          mapAudio = '[aOut]';
        } else {
          filters.push(`[${coverIdx}:a]adelay=${delayMs}|${delayMs},volume=1.0[aOut]`);
          mapAudio = '[aOut]';
        }
      }

      args.push('-filter_complex', filters.join(';'));
      args.push('-map', currentVideoLabel);
      if (mapAudio.startsWith('[')) {
        args.push('-map', mapAudio);
      } else {
        args.push('-map', mapAudio);
      }

      if (segmentSec > 0) {
        args.push('-t', String(segmentSec));
      }

      args.push(
        '-c:v', 'libx264',
        '-preset', 'veryfast',
        '-crf', '23',
        '-pix_fmt', 'yuv420p',
        '-c:a', 'aac',
        '-b:a', '128k',
        '-movflags', '+faststart',
        outputPath
      );

      await runFfmpeg(args);

      res.setHeader('Content-Type', 'video/mp4');
      res.setHeader('Content-Disposition', `attachment; filename="bongsao_${jobId}.mp4"`);

      const stream = fs.createReadStream(outputPath);
      stream.on('close', async () => {
        await Promise.all([
          safeUnlink(videoFile.path),
          safeUnlink(coverAudioFile?.path),
          safeUnlink(logoFile?.path),
          safeUnlink(srtFile?.path),
          tempSrtPath && !srtFile ? safeUnlink(tempSrtPath) : Promise.resolve(),
          safeUnlink(outputPath),
        ]);
      });
      stream.pipe(res);
    } catch (err) {
      await Promise.all([
        safeUnlink(videoFile.path),
        safeUnlink(coverAudioFile?.path),
        safeUnlink(logoFile?.path),
        safeUnlink(srtFile?.path),
        safeUnlink(outputPath),
      ]);

      return res.status(500).json({
        error: err.message || 'Conversion failed',
        stderr: err.stderr || '',
      });
    }
  }
);

app.listen(PORT, () => {
  console.log(`Server listening on port ${PORT}`);
});
