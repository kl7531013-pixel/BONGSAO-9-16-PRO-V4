
"use strict";

const $ = (id) => document.getElementById(id);

let selectedVideo = null;
let uploadedVideoId = null;
let paused = false;
let stopped = false;

const video = $("videoPreview");

function status(message) {
  $("jobStatus").textContent = message;
}

function progress(value) {
  $("progress").value = value;
  $("progressText").textContent = value + "%";
}

// Video selection
$("videoFile").addEventListener("change", (event) => {
  const file = event.target.files[0];
  if (!file) return;

  if (!file.type.startsWith("video/")) {
    alert("សូមជ្រើសរើស Video");
    return;
  }

  selectedVideo = file;
  uploadedVideoId = null;

  video.src = URL.createObjectURL(file);
  video.load();

  status("បានជ្រើសរើសវីដេអូ: " + file.name);
  updateChunks();
});

// Original audio
$("originalAudio").addEventListener("change", (event) => {
  video.muted = !event.target.checked;
});

// Seek video
$("minus").onclick = () => {
  video.currentTime = Math.max(0, video.currentTime - 1);
};

$("plus").onclick = () => {
  video.currentTime = Math.min(
    video.duration || 0,
    video.currentTime + 1
  );
};

// Calculate video chunks
function updateChunks() {
  const seconds = Number($("chunkDuration").value);

  if (!video.duration || !seconds || seconds < 1) {
    $("chunkCount").textContent = "មិនទាន់មានវីដេអូ";
    return;
  }

  const count = Math.ceil(video.duration / seconds);

  $("chunkCount").textContent =
    "ប្រវែង: " + Math.floor(video.duration) +
    " វិនាទី | ចំនួនកង់: " + count;
}

video.addEventListener("loadedmetadata", updateChunks);
$("chunkDuration").addEventListener("input", updateChunks);

// Read SRT
$("srtFile").addEventListener("change", async (event) => {
  const file = event.target.files[0];
  if (!file) return;

  $("srtText").value = await file.text();
});

// Download SRT
$("downloadSrt").onclick = () => {
  const text = $("srtText").value.trim();

  if (!text) {
    alert("មិនមានអត្ថបទ SRT");
    return;
  }

  const blob = new Blob([text], {
    type: "text/plain;charset=utf-8"
  });

  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");

  a.href = url;
  a.download = "BONGSAO-Khmer.srt";
  a.click();

  URL.revokeObjectURL(url);
};

// Create six API key fields
for (let i = 1; i <= 6; i++) {
  const label = document.createElement("label");
  label.textContent = "Gemini API Key #" + i;

  const input = document.createElement("input");
  input.type = "password";
  input.id = "geminiKey" + i;
  input.autocomplete = "off";
  input.placeholder = "បញ្ចូល API Key #" + i;

  label.appendChild(input);
  $("apiKeys").appendChild(label);

  try {
    input.value = localStorage.getItem(
      "bongsao_gemini_" + i
    ) || "";
  } catch (_) {}
}

// Save keys
$("saveKeys").onclick = () => {
  try {
    for (let i = 1; i <= 6; i++) {
      localStorage.setItem(
        "bongsao_gemini_" + i,
        $("geminiKey" + i).value.trim()
      );
    }

    alert("រក្សាទុក API Keys ក្នុងទូរសព្ទរួចរាល់");
  } catch (error) {
    alert("មិនអាចរក្សាទុក Keys: " + error.message);
  }
};

// Check backend
$("checkServer").onclick = async () => {
  const url = $("backendUrl").value.trim().replace(/\/+$/, "");

  if (!url) {
    $("serverStatus").textContent =
      "សូមបញ្ចូល Render Backend URL";
    return;
  }

  $("serverStatus").textContent = "កំពុងពិនិត្យ Server...";

  try {
    const response = await fetch(url + "/api/health");
    const data = await response.json();

    if (!response.ok || !data.ok) {
      throw new Error("Backend មិនទាន់រួចរាល់");
    }

    $("serverStatus").textContent =
      "ភ្ជាប់បាន! " +
      data.service + " | Gemini Keys: " +
      data.geminiKeysConfigured;

  } catch (error) {
    $("serverStatus").textContent =
      "ភ្ជាប់មិនបាន: " + error.message;
  }
};

// Upload video
async function uploadVideo() {
  const url = $("backendUrl").value.trim().replace(/\/+$/, "");

  if (!url || !selectedVideo) {
    throw new Error("សូមបញ្ចូល Backend និងជ្រើស Video");
  }

  const form = new FormData();
  form.append("video", selectedVideo);

  const response = await fetch(url + "/api/upload", {
    method: "POST",
    body: form
  });

  const data = await response.json();

  if (!response.ok || !data.ok) {
    throw new Error(data.error || "Upload failed");
  }

  uploadedVideoId = data.file.id;
  return data;
}

$("startTranslate").onclick = async () => {
  if (!selectedVideo) {
    status("សូមជ្រើសរើសវីដេអូជាមុន");
    return;
  }

  paused = false;
  stopped = false;
  progress(0);

  try {
    status("កំពុង Upload វីដេអូទៅ Backend...");

    const result = await uploadVideo();

    progress(10);

    status(
      "Upload បានជោគជ័យ។ File ID: " +
      result.file.id +
      "។ ប្រព័ន្ធ AI បកប្រែមិនទាន់បានភ្ជាប់ទេ។"
    );

  } catch (error) {
    status("មានបញ្ហា: " + error.message);
  }
};

// Pause / stop controls
$("pauseTranslate").onclick = () => {
  paused = !paused;

  $("pauseTranslate").textContent =
    paused ? "▶ បន្ត" : "⏸ ផ្អាក";

  status(paused ? "បានផ្អាក" : "បានស្នើបន្ត");
};

$("stopTranslate").onclick = () => {
  stopped = true;
  paused = false;
  status("បានស្នើបញ្ឈប់");
};

// MP4 export is not yet implemented
$("downloadMp4").disabled = true;

status("BONGSAO 9:16 PRO v4 បានត្រៀម UI រួចរាល់");
progress(0);
