"use strict";

const { spawn } = require("child_process");
const fs = require("fs");
const path = require("path");

const UPLOAD_DIR = path.join(__dirname, "uploads");
const OUTPUT_DIR = path.join(__dirname, "outputs");
const TEMP_DIR = path.join(__dirname, "temp");

fs.mkdirSync(UPLOAD_DIR, { recursive: true });
fs.mkdirSync(OUTPUT_DIR, { recursive: true });
fs.mkdirSync(TEMP_DIR, { recursive: true });

function runFFmpeg(args) {
  return new Promise((resolve, reject) => {
    const proc = spawn("ffmpeg", args);
    let error = "";

    proc.stderr.on("data", data => {
      error += data.toString();
    });

    proc.on("error", reject);

    proc.on("close", code => {
      if (code === 0) resolve();
      else reject(new Error(error.slice(-2000)));
    });
  });
}

function escapeSubtitlesPath(filePath) {
  return filePath
    .replace(/\\/g, "/")
    .replace(/:/g, "\\:")
    .replace(/'/g, "\\'");
}

function clamp(num, min, max) {
  return Math.max(min, Math.min(max, num));
}

function buildBlurFilter(blur = {}) {
  if (!blur || blur.enabled === false) return "";

  const xPct = clamp(Number(blur.x ?? 18), 0, 100) / 100;
  const yPct = clamp(Number(blur.y ?? 88), 0, 100) / 100;
  const wPct = clamp(Number(blur.width ?? 80), 1, 100) / 100;
  const hPct = clamp(Number(blur.height ?? 12), 1, 100) / 100;

  const boxW = Math.max(16, Math.round(1080 * wPct));
  const boxH = Math.max(16, Math.round(1920 * hPct));
  const boxX = clamp(Math.round(1080 * xPct), 0, 1080 - boxW);
  const boxY = clamp(Math.round(1920 * yPct), 0, 1920 - boxH);

  return (
    `split=2[base][fg];` +
    `[fg]crop=${boxW}:${boxH}:${boxX}:${boxY},boxblur=22:6[blur];` +
    `[base][blur]overlay=${boxX}:${boxY}[vblur]`
  );
}

async function createPortraitVideo(input, output) {
  if (!fs.existsSync(input)) {
    throw new Error("រកមិនឃើញវីដេអូដើម");
  }

  const args = [
    "-y",
    "-i", input,
    "-vf",
    "scale=1080:1920:force_original_aspect_ratio=increase,crop=1080:1920",
    "-c:v", "libx264",
    "-preset", "ultrafast",
    "-crf", "23",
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
    "[0:v]scale=1080:1920:force_original_aspect_ratio=increase,crop=1080:1920[v0]"
  ];
  let currentVideo = "[v0]";

  const blurChain = buildBlurFilter(blur);
  if (blurChain) {
    filters.push(`${currentVideo}${blurChain}`);
    currentVideo = "[vblur]";
  }

  let srtFile = null;
  if (srtText && srtText.trim()) {
    srtFile = path.join(TEMP_DIR, `sub-${Date.now()}.srt`);
    fs.writeFileSync(srtFile, srtText.trim(), "utf8");
    const escaped = escapeSubtitlesPath(srtFile);
    filters.push(
      `${currentVideo}subtitles='${escaped}':force_style='FontName=Noto Sans Khmer,FontSize=20,PrimaryColour=&H00FFFFFF,OutlineColour=&H80000000,Outline=2,Alignment=2,MarginV=120'[vsub]`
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
  }

  args.push(
    "-filter_complex", filters.join(";"),
    ...maps,
    "-c:v", "libx264",
    "-preset", "ultrafast",
    "-crf", "23",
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
  const outputPattern = path.join(
    OUTPUT_DIR,
    `${id}-chunk-%03d.mp4`
  );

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
