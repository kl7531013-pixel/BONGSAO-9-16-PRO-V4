"use strict";

const { spawn } = require("child_process");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const UPLOAD_DIR = path.join(__dirname, "uploads");
const OUTPUT_DIR = path.join(__dirname, "outputs");
const TEMP_DIR = path.join(__dirname, "temp");

for (const dir of [UPLOAD_DIR, OUTPUT_DIR, TEMP_DIR]) {
  fs.mkdirSync(dir, { recursive: true });
}

function runFFmpeg(args, timeoutMs = 600000) {
  return new Promise((resolve, reject) => {
    const proc = spawn("ffmpeg", args, { stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "";
    let done = false;

    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      proc.kill("SIGKILL");
      reject(new Error(`FFmpeg timeout\n${stderr.slice(-2000)}`));
    }, timeoutMs);

    proc.stderr.on("data", data => {
      stderr += data.toString();
      if (stderr.length > 16000) stderr = stderr.slice(-16000);
    });

    proc.on("error", err => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      reject(err);
    });

    proc.on("close", code => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(new Error(stderr.slice(-2000) || `FFmpeg exited with ${code}`));
    });
  });
}

function escapeSubtitlesPath(filePath) {
  return filePath
    .replace(/\\/g, "/")
    .replace(/:/g, "\\:")
    .replace(/'/g, "\\'")
    .replace(/\[/g, "\\[")
    .replace(/\]/g, "\\]");
}

function clamp(num, min, max) {
  return Math.max(min, Math.min(max, num));
}

function even(n) {
  return Math.max(2, Math.floor(n / 2) * 2);
}

function findFontsDir() {
  const dirs = [
    "/usr/share/fonts/truetype/noto",
    "/usr/share/fonts/opentype/noto",
    "/usr/share/fonts"
  ];
  return dirs.find(d => fs.existsSync(d)) || null;
}

function buildBlurFilter(inputLabel, outputLabel, blur = {}) {
  if (!blur || blur.enabled === false) return null;

  const amount = clamp(Number(blur.amount ?? 20), 0, 60);
  if (amount <= 0) return null;

  const xPct = clamp(Number(blur.x ?? 18), 0, 99) / 100;
  const yPct = clamp(Number(blur.y ?? 88), 0, 99) / 100;
  const wPct = clamp(Number(blur.width ?? 80), 2, 100) / 100;
  const hPct = clamp(Number(blur.height ?? 12), 2, 100) / 100;

  const boxW = even(Math.min(1080, Math.round(1080 * wPct)));
  const boxH = even(Math.min(1920, Math.round(1920 * hPct)));
  const boxX = even(clamp(Math.round(1080 * xPct), 0, 1080 - boxW));
  const boxY = even(clamp(Math.round(1920 * yPct), 0, 1920 - boxH));

  const radius = Math.max(1, Math.round(amount / 2));

  return (
    `${inputLabel}split=2[${inputLabel.slice(1, -1)}_base][${inputLabel.slice(1, -1)}_fg];` +
    `[${inputLabel.slice(1, -1)}_fg]crop=${boxW}:${boxH}:${boxX}:${boxY},boxblur=${radius}:2[${inputLabel.slice(1, -1)}_blur];` +
    `[${inputLabel.slice(1, -1)}_base][${inputLabel.slice(1, -1)}_blur]overlay=${boxX}:${boxY}:shortest=1${outputLabel}`
  );
}

async function createPortraitVideo(input, output) {
  if (!fs.existsSync(input)) {
    throw new Error("រកមិនឃើញវីដេអូដើម");
  }

  const args = [
    "-y",
    "-i", input,
    "-vf", "scale=1080:1920:force_original_aspect_ratio=increase,crop=1080:1920,setsar=1",
    "-c:v", "libx264",
    "-preset", "veryfast",
    "-crf", "23",
    "-pix_fmt", "yuv420p",
    "-c:a", "aac",
    "-b:a", "128k",
    "-movflags", "+faststart",
    output
  ];

  await runFFmpeg(args);
  return output;
}

async function renderEditedVideo(input, output, options = {}) {
  if (!fs.existsSync(input)) {
    throw new Error("រកមិនឃើញវីដេអូដើម");
  }

  const {
    blur = {},
    srtText = "",
    voiceAudioPath = null,
    originalAudio = true
  } = options;

  const args = ["-y", "-i", input];
  const hasVoice = Boolean(voiceAudioPath && fs.existsSync(voiceAudioPath));
  if (hasVoice) {
    args.push("-i", voiceAudioPath);
  }

  const filters = [
    "[0:v]scale=1080:1920:force_original_aspect_ratio=increase,crop=1080:1920,setsar=1[v0]"
  ];
  let currentVideo = "[v0]";

  const blurChain = buildBlurFilter(currentVideo, "[vblur]", blur);
  if (blurChain) {
    filters.push(blurChain);
    currentVideo = "[vblur]";
  }

  let srtFile = null;
  if (srtText && srtText.trim()) {
    srtFile = path.join(TEMP_DIR, `sub-${crypto.randomUUID()}.srt`);
    fs.writeFileSync(srtFile, srtText.replace(/\r\n/g, "\n").trim(), "utf8");

    const escaped = escapeSubtitlesPath(srtFile);
    const fontsDir = findFontsDir();
    const fontsOpt = fontsDir ? `:fontsdir='${escapeSubtitlesPath(fontsDir)}'` : "";

    filters.push(
      `${currentVideo}subtitles='${escaped}':charenc=UTF-8${fontsOpt}:force_style='FontName=Noto Sans Khmer,FontSize=20,PrimaryColour=&H00FFFFFF,OutlineColour=&H80000000,Outline=2,Alignment=2,MarginV=120'[vsub]`
    );
    currentVideo = "[vsub]";
  }

  const maps = ["-map", currentVideo];

  if (hasVoice) {
    const bgVol = originalAudio ? 0.15 : 0.0;
    filters.push(
      `[0:a]volume=${bgVol}[bg];[1:a]volume=1.0[vo];[bg][vo]amix=inputs=2:duration=first[aout]`
    );
    maps.push("-map", "[aout]");
  } else if (originalAudio) {
    maps.push("-map", "0:a?");
  } else {
    args.push("-an");
  }

  args.push(
    "-filter_complex", filters.join(";"),
    ...maps,
    "-c:v", "libx264",
    "-preset", "veryfast",
    "-crf", "23",
    "-pix_fmt", "yuv420p",
    "-c:a", "aac",
    "-b:a", "128k",
    "-movflags", "+faststart",
    output
  );

  try {
    await runFFmpeg(args);
  } finally {
    if (srtFile && fs.existsSync(srtFile)) {
      fs.unlinkSync(srtFile);
    }
  }

  return output;
}

async function splitVideo(input, chunkSeconds = 60) {
  if (!fs.existsSync(input)) {
    throw new Error("រកមិនឃើញវីដេអូ");
  }

  if (
    !Number.isInteger(chunkSeconds) ||
    chunkSeconds < 10 ||
    chunkSeconds > 600
  ) {
    throw new Error("រយៈពេលក្នុងមួយកង់ត្រូវ 10-600 វិនាទី");
  }

  const id = path.parse(input).name;
  const outputPattern = path.join(OUTPUT_DIR, `${id}-chunk-%03d.mp4`);

  await runFFmpeg([
    "-y",
    "-i", input,
    "-map", "0",
    "-c", "copy",
    "-f", "segment",
    "-segment_time", String(chunkSeconds),
    "-reset_timestamps", "1",
    outputPattern
  ]);

  return fs.readdirSync(OUTPUT_DIR)
    .filter(name => name.startsWith(id + "-chunk-"))
    .sort()
    .map(name => path.join(OUTPUT_DIR, name));
}

async function createMP4(input, output) {
  return createPortraitVideo(input, output);
}

module.exports = {
  createPortraitVideo,
  renderEditedVideo,
  splitVideo,
  createMP4
};
