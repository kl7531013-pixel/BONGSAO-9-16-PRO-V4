/* =========================================
   BONGSAO 9:16 PRO V4.1
   COMPLETE APP.JS (BATCH + VOICE + BLUR)
========================================= */

(() => {
  "use strict";

  const $ = (id) => document.getElementById(id);

  const API_DEFAULT = "https://bongsao-9-16-pro-v4.onrender.com";

  let videoFile = null;
  let videoFileId = null;
  let videoURL = null;
  let currentJobId = null;
  let currentJob = null;
  let currentDownloadURL = null;
  let controller = null;
  let stopped = false;
  let lastTranslatedSourceHash = "";

  const blurIds = ["blurX", "blurY", "blurWidth", "blurHeight", "blurAmount"];
  const defaults = {
    blurX: 18,
    blurY: 88,
    blurWidth: 80,
    blurHeight: 12,
    blurAmount: 10,
  };

  const box = $("blurBox");
  const preview = $("blurPreview");
  const video = $("videoPreview");

  function setStatus(message) {
    if ($("jobStatus")) $("jobStatus").textContent = message;
  }

  function setProgress(value, message) {
    const n = Math.max(0, Math.min(100, value));
    if ($("progress")) $("progress").value = n;
    if ($("progressText")) $("progressText").textContent = Math.round(n) + "%";
    if (message) setStatus(message);
  }

  function backend() {
    const raw = $("backendUrl")?.value?.trim() || API_DEFAULT;
    return raw.replace(/\/+$/, "");
  }

  function getApiKeys() {
    const el = $("geminiApiKeys") || $("apiKeys");
    if (!el || !el.value) return [];
    return el.value
      .split(/[\n,]+/)
      .map((k) => k.trim())
      .filter(Boolean)
      .slice(0, 7);
  }

  function getVoiceMode() {
    const el = $("voiceMode") || $("audioMode");
    const v = String(el?.value || "auto").toLowerCase();
    if (v === "human" || v === "ai" || v === "auto") return v;
    return "auto";
  }

  function getFrameMode() {
    const el = $("frameMode");
    return el?.value === "crop" ? "crop" : "blur";
  }

  function getSegmentMinutes() {
    const raw = Number($("segmentMinutes")?.value || $("chunkDuration")?.value || 5);
    if (raw >= 10) return 10;
    return 5;
  }

  function simpleHash(str) {
    let h = 0;
    for (let i = 0; i < str.length; i++) {
      h = (h * 31 + str.charCodeAt(i)) | 0;
    }
    return String(h);
  }

  async function api(path, options = {}) {
    const response = await fetch(backend() + path, {
      ...options,
      signal: controller ? controller.signal : undefined,
    });

    const data = await response.json().catch(() => ({}));

    if (!response.ok || data.ok === false) {
      const error = new Error(data.error || "Server Error: " + response.status);
      error.details = data.details || "";
      throw error;
    }

    return data;
  }

  function showError(error) {
    let message = error?.message || "Unknown Error";
    if (error?.details) {
      message += "\n\nDetails:\n" + error.details;
    }
    setStatus("បរាជ័យ: " + message);
    console.error(error);
  }

  /* =====================================
     SAVE SETTINGS
  ===================================== */

  if ($("backendUrl")) {
    $("backendUrl").value =
      localStorage.getItem("bongsaoBackend") || API_DEFAULT;
  }

  $("saveSettings")?.addEventListener("click", () => {
    localStorage.setItem("bongsaoBackend", backend());
    setStatus("បានរក្សាទុក Settings រួចរាល់");
  });

  /* =====================================
     VIDEO PREVIEW
  ===================================== */

  $("videoFile")?.addEventListener("change", (event) => {
    const file = event.target.files?.[0];
    if (!file) return;

    if (!file.type.startsWith("video/")) {
      setStatus("សូមជ្រើសរើស Video File");
      return;
    }

    videoFile = file;
    videoFileId = null;
    currentJobId = null;
    currentJob = null;
    lastTranslatedSourceHash = "";

    if (videoURL) URL.revokeObjectURL(videoURL);
    videoURL = URL.createObjectURL(file);

    if (video) {
      video.src = videoURL;
      video.load();
      video.onloadedmetadata = () => {
        updateChunkCount();
        setStatus("Video រួចរាល់: " + video.duration.toFixed(1) + " វិនាទី");
      };
    }

    if ($("chunkCount")) $("chunkCount").textContent = "0";
    setStatus("បានជ្រើសរើសវីដេអូ: " + file.name);
  });

  $("backOne")?.addEventListener("click", () => {
    if (!video?.duration) return;
    video.currentTime = Math.max(0, video.currentTime - 1);
  });

  $("forwardOne")?.addEventListener("click", () => {
    if (!video?.duration) return;
    video.currentTime = Math.min(video.duration, video.currentTime + 1);
  });

  $("playPause")?.addEventListener("click", () => {
    if (!video?.src) return;
    if (video.paused) video.play().catch(console.error);
    else video.pause();
  });

  function updateChunkCount() {
    if (!$("chunkCount")) return;
    if (!video?.duration || !Number.isFinite(video.duration)) {
      $("chunkCount").textContent = "0";
      return;
    }
    const sec = getSegmentMinutes() * 60;
    $("chunkCount").textContent = String(Math.ceil(video.duration / sec));
  }

  $("chunkDuration")?.addEventListener("input", updateChunkCount);
  $("segmentMinutes")?.addEventListener("change", updateChunkCount);

  /* =====================================
     MANUAL BLUR
  ===================================== */

  if (box && preview) {
    function readBlur() {
      const x = Number($("blurX")?.value ?? defaults.blurX);
      const y = Number($("blurY")?.value ?? defaults.blurY);
      const w = Number($("blurWidth")?.value ?? defaults.blurWidth);
      const h = Number($("blurHeight")?.value ?? defaults.blurHeight);

      return {
        x,
        y,
        width: Math.min(w, 100 - x),
        height: Math.min(h, 100 - y),
      };
    }

    function updateBlur() {
      const b = readBlur();

      box.style.left = b.x + "%";
      box.style.top = b.y + "%";
      box.style.width = b.width + "%";
      box.style.height = b.height + "%";

      blurIds.forEach((id) => {
        const output = $(id + "Value");
        if (output && $(id)) {
          output.textContent = $(id).value + (id === "blurAmount" ? "" : "%");
        }
      });

      const enabled = $("blurEnabled")?.checked ?? true;
      box.style.display = enabled ? "block" : "none";

      window.BONGSAO_BLUR = {
        enabled,
        x: b.x / 100,
        y: b.y / 100,
        width: b.width / 100,
        height: b.height / 100,
        amount: Number($("blurAmount")?.value ?? defaults.blurAmount),
      };
    }

    blurIds.forEach((id) => $(id)?.addEventListener("input", updateBlur));
    $("blurEnabled")?.addEventListener("change", updateBlur);

    $("blurReset")?.addEventListener("click", () => {
      Object.entries(defaults).forEach(([id, value]) => {
        if ($(id)) $(id).value = value;
      });
      if ($("blurEnabled")) $("blurEnabled").checked = true;
      updateBlur();
    });

    let mode = null;
    let startX = 0;
    let startY = 0;
    let initial = null;
    let activePointer = null;

    box.addEventListener("pointerdown", (event) => {
      if (!($("blurEnabled")?.checked ?? true)) return;
      event.preventDefault();
      event.stopPropagation();

      mode = event.target.id === "blurResize" ? "resize" : "move";
      activePointer = event.pointerId;
      box.setPointerCapture(event.pointerId);

      startX = event.clientX;
      startY = event.clientY;
      initial = readBlur();
    });

    box.addEventListener("pointermove", (event) => {
      if (!mode || !initial || event.pointerId !== activePointer) return;
      const rect = preview.getBoundingClientRect();
      if (!rect.width || !rect.height) return;

      const dx = ((event.clientX - startX) / rect.width) * 100;
      const dy = ((event.clientY - startY) / rect.height) * 100;

      if (mode === "move") {
        $("blurX").value = Math.round(
          Math.max(0, Math.min(100 - initial.width, initial.x + dx))
        );
        $("blurY").value = Math.round(
          Math.max(0, Math.min(100 - initial.height, initial.y + dy))
        );
      } else if (mode === "resize") {
        $("blurWidth").value = Math.round(
          Math.max(1, Math.min(100 - initial.x, initial.width + dx))
        );
        $("blurHeight").value = Math.round(
          Math.max(1, Math.min(100 - initial.y, initial.height + dy))
        );
      }

      updateBlur();
    });

    function stopPointer(event) {
      if (activePointer !== null && event.pointerId !== activePointer) return;
      mode = null;
      initial = null;
      activePointer = null;
    }

    box.addEventListener("pointerup", stopPointer);
    box.addEventListener("pointercancel", stopPointer);
    box.addEventListener("lostpointercapture", () => {
      mode = null;
      initial = null;
      activePointer = null;
    });

    updateBlur();
  }

  /* =====================================
     SRT & TTS ACTIONS
  ===================================== */

  $("srtFile")?.addEventListener("change", async (event) => {
    const file = event.target.files?.[0];
    if (!file) return;
    try {
      $("srtText").value = await file.text();
      lastTranslatedSourceHash = "";
      setStatus("បានបញ្ចូល SRT: " + file.name);
    } catch (error) {
      showError(error);
    }
  });

  $("downloadSrt")?.addEventListener("click", () => {
    const text = $("srtText")?.value?.trim() || "";
    if (!text) {
      setStatus("មិនមានអត្ថបទ SRT សម្រាប់ទាញយកទេ");
      return;
    }
    const blob = new Blob(["\uFEFF" + text], {
      type: "text/plain;charset=utf-8",
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = "BONGSAO-KHMER.srt";
    a.click();
    URL.revokeObjectURL(url);
  });

  async function uploadVideo() {
    if (!videoFile) throw new Error("សូមជ្រើសរើសវីដេអូជាមុន");
    if (videoFileId) return videoFileId;

    setProgress(10, "កំពុង Upload វីដេអូ...");
    const form = new FormData();
    form.append("video", videoFile);

    const result = await api("/api/upload", { method: "POST", body: form });
    if (!result.file?.id) throw new Error("Upload មិនបានបញ្ជូន File ID");

    videoFileId = result.file.id;
    setProgress(20, "Upload វីដេអូជោគជ័យ");
    return videoFileId;
  }

  async function translateSrt(force = false) {
    const source = $("srtText")?.value?.trim() || "";
    if (!source) return "";

    const lang = $("targetLanguage")?.value || "Khmer";
    const hash = simpleHash(source + "|" + lang);
    if (!force && hash === lastTranslatedSourceHash) return source;

    setProgress(30, "Gemini កំពុងបកប្រែ SRT ទៅជាភាសាខ្មែរ...");
    const result = await api("/api/translate-srt", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        srtText: source,
        apiKeys: getApiKeys(),
      }),
    });

    if (!result.srtText) throw new Error("Gemini មិនបានបញ្ជូន SRT");

    $("srtText").value = result.srtText;
    lastTranslatedSourceHash = simpleHash(result.srtText.trim() + "|" + lang);
    return result.srtText;
  }

  $("translateSrtBtn")?.addEventListener("click", async () => {
    controller = new AbortController();
    try {
      await translateSrt(true);
      setStatus("បកប្រែ SRT រួចរាល់");
    } catch (err) {
      showError(err);
    } finally {
      controller = null;
    }
  });

  $("autoTranscribeBtn")?.addEventListener("click", async () => {
    controller = new AbortController();
    try {
      const fileId = await uploadVideo();
      setProgress(35, "Gemini កំពុងស្តាប់សំឡេង និងបង្កើត SRT ខ្មែរ...");
      const result = await api("/api/transcribe-translate", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          fileId,
          apiKeys: getApiKeys(),
        }),
      });
      if (!result.srtText) throw new Error("មិនបានបង្កើត SRT");
      $("srtText").value = result.srtText;
      lastTranslatedSourceHash = simpleHash(
        result.srtText.trim() + "|" + ($("targetLanguage")?.value || "Khmer")
      );
      setProgress(60, "បង្កើត SRT ខ្មែររួចរាល់");
    } catch (err) {
      showError(err);
    } finally {
      controller = null;
    }
  });

  /* =====================================
     CHECK SERVER
  ===================================== */

  $("checkServer")?.addEventListener("click", async () => {
    if ($("serverStatus")) $("serverStatus").textContent = "កំពុងពិនិត្យ Server...";
    try {
      const response = await fetch(backend() + "/api/health");
      const data = await response.json();
      if (!response.ok || !data.ok) throw new Error("Server មិនទាន់ដំណើរការ");

      if ($("serverStatus")) {
        $("serverStatus").textContent =
          "Server ដំណើរការ: " +
          data.model +
          " | TTS: " +
          data.ttsModel +
          " | EnvKeys: " +
          data.envKeysCount;
      }
    } catch (error) {
      if ($("serverStatus")) {
        $("serverStatus").textContent = "Server Error: " + error.message;
      }
    }
  });

  /* =====================================
     BATCH RENDERING & RENDER-MP4
  ===================================== */

  function renderBatchList(job) {
    currentJob = job;
    const container = $("batchParts") || $("partsList");
    const chunks = Array.isArray(job?.chunks) ? job.chunks : [];

    const firstReady = chunks.find((c) => c.hasKhmerVideo && c.videoUrl);
    if (firstReady && $("downloadMp4")) {
      currentDownloadURL = backend() + firstReady.videoUrl;
      $("downloadMp4").href = currentDownloadURL;
      $("downloadMp4").hidden = false;
    }

    if (!container) return;
    container.innerHTML = "";

    chunks.forEach((chunk) => {
      const partName = String(chunk.file || "").replace(/\.mp4$/i, "");
      const row = document.createElement("div");
      row.className = "batch-part-row";
      row.style.cssText =
        "border:1px solid #334155;border-radius:8px;padding:10px;margin-top:8px;";

      const title = document.createElement("div");
      title.textContent = `ភាគទី ${chunk.index} (${partName}) — Audio: ${chunk.audioSource || "none"}`;
      row.appendChild(title);

      if (chunk.srtText && $("srtText")) {
        $("srtText").value = chunk.srtText;
      }

      if (chunk.audioUrl) {
        const audioEl = document.createElement("audio");
        audioEl.controls = true;
        audioEl.src = backend() + chunk.audioUrl;
        audioEl.style.cssText = "width:100%;margin-top:6px;";
        row.appendChild(audioEl);
      }

      const controls = document.createElement("div");
      controls.style.cssText = "display:flex;gap:8px;flex-wrap:wrap;margin-top:8px;";

      const humanInput = document.createElement("input");
      humanInput.type = "file";
      humanInput.accept = "audio/*";

      const uploadHumanBtn = document.createElement("button");
      uploadHumanBtn.type = "button";
      uploadHumanBtn.textContent = "Upload សំឡេងមនុស្សពិត";
      uploadHumanBtn.addEventListener("click", async () => {
        const f = humanInput.files?.[0];
        if (!f) {
          setStatus("សូមជ្រើសរើស file សំឡេងមនុស្សពិតជាមុន");
          return;
        }
        try {
          setStatus(`កំពុង Upload សំឡេងមនុស្សពិតសម្រាប់ ${partName}...`);
          const form = new FormData();
          form.append("audio", f);
          await api(`/api/batch/${job.jobId}/human-audio/${partName}`, {
            method: "POST",
            body: form,
          });
          setStatus(`បាន Upload សំឡេងមនុស្សពិតសម្រាប់ ${partName} រួចរាល់`);
        } catch (err) {
          showError(err);
        }
      });

      const renderBtn = document.createElement("button");
      renderBtn.type = "button";
      renderBtn.textContent = "Render MP4 (បិទសំឡេងដើម)";
      renderBtn.addEventListener("click", async () => {
        try {
          setStatus(`កំពុង Render MP4 សម្រាប់ ${partName}...`);
          const res = await api(`/api/batch/${job.jobId}/render-mp4`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              partName,
              voiceMode: getVoiceMode(),
            }),
          });
          chunk.hasKhmerVideo = true;
          chunk.audioSource = res.audioSource;
          chunk.videoUrl = res.videoUrl;
          renderBatchList(job);
          setStatus(`Render ${partName} រួចរាល់ (${res.audioSource})`);
        } catch (err) {
          showError(err);
        }
      });

      controls.appendChild(humanInput);
      controls.appendChild(uploadHumanBtn);
      controls.appendChild(renderBtn);

      if (chunk.hasKhmerVideo && chunk.videoUrl) {
        const dl = document.createElement("a");
        dl.href = backend() + chunk.videoUrl;
        dl.download = `${partName}_km.mp4`;
        dl.textContent = `ទាញយក ${partName}_km.mp4`;
        dl.style.cssText = "align-self:center;font-weight:600;";
        controls.appendChild(dl);
      }

      row.appendChild(controls);
      container.appendChild(row);
    });
  }

  async function pollBatchJob(jobId) {
    while (!stopped) {
      const data = await api(`/api/batch/${jobId}`);
      const job = data.job;
      if (!job) throw new Error("មិនទទួលបានព័ត៌មាន Job");

      renderBatchList(job);

      const count = Array.isArray(job.chunks) ? job.chunks.length : 0;
      if (job.status === "splitting") {
        setProgress(35, "FFmpeg កំពុងកាត់វីដេអូ 9:16 និងបិទសំឡេងដើម ១០០%...");
      } else if (job.status === "translating") {
        const p = Math.min(92, 45 + count * 12);
        setProgress(p, `កំពុងបកប្រែ និងបង្កើតសំឡេងខ្មែរ (${count} ភាគ)...`);
      } else if (job.status === "done") {
        const anyVideo = (job.chunks || []).some((c) => c.hasKhmerVideo);
        if (anyVideo) {
          setProgress(100, "ជោគជ័យ! វីដេអូ 9:16 សំឡេងខ្មែររួចរាល់");
        } else {
          setProgress(
            95,
            "បកប្រែរួច តែមិនទាន់មានសំឡេងខ្មែរ — សូម Upload សំឡេងមនុស្សពិត ឬពិនិត្យ TTS"
          );
        }
        return job;
      } else if (job.status === "error") {
        throw new Error(job.error || "Batch job failed");
      }

      await new Promise((r) => setTimeout(r, 3500));
    }
  }

  async function processVideo() {
    if (!videoFile) throw new Error("សូមជ្រើសរើសវីដេអូជាមុន");

    controller = new AbortController();
    stopped = false;

    if ($("startProcess")) $("startProcess").disabled = true;
    if ($("stopProcess")) $("stopProcess").disabled = false;
    if ($("downloadMp4")) $("downloadMp4").hidden = true;

    setProgress(0, "ចាប់ផ្ដើមដំណើរការ Batch 9:16...");

    try {
      const fileId = await uploadVideo();
      if (stopped) return;

      const startRes = await api("/api/process-km-batch", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          fileId,
          segmentMinutes: getSegmentMinutes(),
          frameMode: getFrameMode(),
          voiceMode: getVoiceMode(),
          rate: $("ttsRate")?.value || "+0%",
          apiKeys: getApiKeys(),
        }),
      });

      currentJobId = startRes.jobId;
      await pollBatchJob(currentJobId);
    } catch (error) {
      if (error.name === "AbortError") setStatus("បានបញ្ឈប់ដំណើរការ");
      else showError(error);
    } finally {
      controller = null;
      if ($("startProcess")) $("startProcess").disabled = false;
      if ($("stopProcess")) $("stopProcess").disabled = false;
    }
  }

  $("startProcess")?.addEventListener("click", processVideo);

  $("stopProcess")?.addEventListener("click", () => {
    stopped = true;
    if (controller) controller.abort();
    if ($("startProcess")) $("startProcess").disabled = false;
    setStatus("បានស្នើបញ្ឈប់ដំណើរការ");
  });

  if ($("progress")) $("progress").value = 0;
  if ($("progressText")) $("progressText").textContent = "0%";
  if ($("stopProcess")) $("stopProcess").disabled = false;
  updateChunkCount();

  console.log("BONGSAO 9:16 PRO V4.1 batch client initialized");
