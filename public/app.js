"use strict";

const $ = id => document.getElementById(id);
const video = $("videoPreview");

let selectedVideo = null;
let outputUrl = null;
let busy = false;

function status(message) {
  $("jobStatus").textContent = message;
}

function progress(value) {
  $("progress").value = value;
  $("progressText").textContent = value + "%";
}

function backend() {
  return $("backendUrl").value.trim().replace(/\/+$/, "");
}

function joinUrl(base, path) {
  if (!path) return "";
  if (/^https?:\/\//i.test(path)) return path;
  return base.replace(/\/+$/, "") + "/" + path.replace(/^\/+/, "");
}

async function api(endpoint, options = {}) {
  const response = await fetch(backend() + endpoint, options);
  const data = await response.json();

  if (!response.ok || !data.ok) {
    throw new Error(data.error || "Backend Error");
  }

  return data;
}

function getEditorPayload(fileId) {
  return {
    fileId,
    chunkDuration: Number($("chunkDuration")?.value || 0),
    originalAudio: Boolean($("originalAudio")?.checked),
    targetLang: $("targetLang")?.value || "km",
    voice: $("voiceSelect")?.value || "km-KH-SreymomNeural",
    srtText: $("srtText")?.value || "",
    blur: {
      enabled: Boolean($("blurEnabled")?.checked ?? true),
      x: Number($("blurX")?.value || 0),
      y: Number($("blurY")?.value || 0),
      width: Number($("blurW")?.value || 0),
      height: Number($("blurH")?.value || 0)
    }
  };
}

// Select video
$("videoFile").addEventListener("change", e => {
  const file = e.target.files[0];
  if (!file) return;

  if (!file.type.startsWith("video/")) {
    alert("សូមជ្រើសរើស Video");
    return;
  }

  selectedVideo = file;
  video.src = URL.createObjectURL(file);
  video.load();
  status("បានជ្រើសរើសវីដេអូរួចរាល់");
  $("downloadMp4").disabled = true;
});

// Original sound
$("originalAudio").addEventListener("change", e => {
  video.muted = !e.target.checked;
});

// Video controls
$("minus").onclick = () => {
  video.currentTime = Math.max(0, video.currentTime - 1);
};

$("plus").onclick = () => {
  video.currentTime = Math.min(
    video.duration || 0,
    video.currentTime + 1
  );
};

// Chunk calculator
function updateChunks() {
  const seconds = Number($("chunkDuration").value);

  if (!video.duration || seconds < 1) {
    $("chunkCount").textContent = "មិនទាន់មានវីដេអូ";
    return;
  }

  $("chunkCount").textContent =
    "ចំនួនកង់: " + Math.ceil(video.duration / seconds);
}

video.addEventListener("loadedmetadata", updateChunks);
$("chunkDuration").addEventListener("input", updateChunks);

// SRT
$("srtFile").addEventListener("change", async e => {
  const file = e.target.files[0];
  if (file) $("srtText").value = await file.text();
});

$("downloadSrt").onclick = () => {
  const blob = new Blob(
    [$("srtText").value],
    { type: "text/plain;charset=utf-8" }
  );

  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = "BONGSAO-Khmer.srt";
  a.click();
  URL.revokeObjectURL(url);
};

// API key safety
$("saveKeys").onclick = () => {
  alert("សូមដាក់ Gemini API Keys ក្នុង Render Environment Variables ដើម្បីរក្សាសុវត្ថិភាព។");
};

// Server health
$("checkServer").onclick = async () => {
  $("serverStatus").textContent = "កំពុងពិនិត្យ...";

  try {
    const data = await api("/api/health");

    $("serverStatus").textContent =
      "Server ដំណើរការ: " + data.service +
      " | Keys: " + data.geminiKeysConfigured;
  } catch (err) {
    $("serverStatus").textContent = err.message;
  }
};

// Upload
async function uploadVideo() {
  const form = new FormData();
  form.append("video", selectedVideo);

  const data = await api("/api/upload", {
    method: "POST",
    body: form
  });

  return data.file.id;
}

// Convert video
$("startTranslate").onclick = async () => {
  if (busy) return;

  if (!selectedVideo) {
    status("សូមជ្រើសរើសវីដេអូជាមុន");
    return;
  }

  if (!backend()) {
    status("សូមបញ្ចូល Backend URL");
    return;
  }

  busy = true;
  $("startTranslate").disabled = true;
  $("downloadMp4").disabled = true;

  try {
    progress(10);
    status("កំពុង Upload វីដេអូ...");
    const fileId = await uploadVideo();

    const payload = getEditorPayload(fileId);

    if (!payload.srtText.trim()) {
      progress(30);
      status("កំពុងបកប្រែ និងបង្កើត SRT ខ្មែរ...");
      try {
        const subRes = await api("/api/translate-srt", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            fileId,
            targetLang: payload.targetLang,
            voice: payload.voice
          })
        });
        if (subRes.srtText && $("srtText")) {
          $("srtText").value = subRes.srtText;
          payload.srtText = subRes.srtText;
        }
      } catch (_) {}
    }

    progress(60);
    status("កំពុង Render 9:16 + Blur + SRT + សំឡេង AI...");

    const result = await api("/api/process/portrait", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload)
    });

    const downloadPath = result.file?.downloadUrl || result.downloadUrl;
    if (!downloadPath) {
      throw new Error("Server មិនបានបញ្ជូន downloadUrl មកវិញទេ");
    }

    outputUrl = joinUrl(backend(), downloadPath);

    video.src = outputUrl;
    video.muted = false;
    video.load();

    progress(100);
    status("បម្លែង MP4 រួចរាល់! (ផ្ទៀងផ្ទាត់ក្នុង Player មុនទាញយក)");
    $("downloadMp4").disabled = false;
  } catch (err) {
    progress(0);
    status("បរាជ័យ: " + err.message);
  } finally {
    busy = false;
    $("startTranslate").disabled = false;
  }
};

// Download MP4
$("downloadMp4").disabled = true;

$("downloadMp4").onclick = () => {
  if (!outputUrl) return;

  const a = document.createElement("a");
  a.href = outputUrl;
  a.download = "BONGSAO-9-16-PRO.mp4";
  a.click();
};

$("pauseTranslate").onclick = () => {
  status("មុខងារផ្អាក Server មិនទាន់បានភ្ជាប់");
};

$("stopTranslate").onclick = () => {
  status("មុខងារបញ្ឈប់ Server មិនទាន់បានភ្ជាប់");
};

status("BONGSAO 9:16 PRO v4 Ready");
progress(0);
