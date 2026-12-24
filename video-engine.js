
"use strict";

const { spawn } = require("child_process");
const fs = require("fs");
const path = require("path");

const UPLOAD_DIR = path.join(__dirname, "uploads");
const OUTPUT_DIR = path.join(__dirname, "outputs");

fs.mkdirSync(UPLOAD_DIR, { recursive: true });
fs.mkdirSync(OUTPUT_DIR, { recursive: true });

function runFFmpeg(args) {
  return new Promise((resolve, reject) => {
    const process = spawn("ffmpeg", args);
    let error = "";

    process.stderr.on("data", data => {
      error += data.toString();
    });

    process.on("error", reject);

    process.on("close", code => {
      if (code === 0) resolve();
      else reject(new Error(error.slice(-2000)));
    });
  });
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

async function splitVideo(input, chunkSeconds = 60) {
  if (!fs.existsSync(input)) {
    throw new Error("រកមិនឃើញវីដេអូ");
  }

  if (!Number.isInteger(chunkSeconds) ||
      chunkSeconds < 10 ||
      chunkSeconds > 600) {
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
  splitVideo,
  createMP4
};
