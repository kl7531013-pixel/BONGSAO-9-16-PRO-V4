
/* =========================================
   BONGSAO 9:16 PRO V4
   COMPLETE APP.JS
   VIDEO + GEMINI SRT + MANUAL BLUR + MP4
========================================= */

(() => {
  "use strict";

  const $ = id => document.getElementById(id);

  const API_DEFAULT =
    "https://bongsao-9-16-pro-v4.onrender.com";

  let videoFile = null;
  let videoFileId = null;
  let videoURL = null;
  let currentDownloadURL = null;
  let controller = null;
  let stopped = false;

  const blurIds = [
    "blurX",
    "blurY",
    "blurWidth",
    "blurHeight",
    "blurAmount"
  ];

  const defaults = {
    blurX: 18,
    blurY: 88,
    blurWidth: 80,
    blurHeight: 12,
    blurAmount: 10
  };

  const box = $("blurBox");
  const preview = $("blurPreview");
  const video = $("videoPreview");

  /* =====================================
     HELPERS
  ===================================== */

  function setStatus(message) {
    $("jobStatus").textContent = message;
  }

  function setProgress(value, message) {
    const n = Math.max(0, Math.min(100, value));

    $("progress").value = n;
    $("progressText").textContent =
      Math.round(n) + "%";

    if (message) setStatus(message);
  }

  function backend() {
    return (
      $("backendUrl").value.trim() || API_DEFAULT
    ).replace(/\/+$/, "");
  }

  async function api(path, options = {}) {
    const response = await fetch(
      backend() + path,
      {
        ...options,
        signal: controller
          ? controller.signal
          : undefined
      }
    );

    const data = await response.json()
      .catch(() => ({}));

    if (!response.ok || data.ok === false) {
      const error = new Error(
        data.error || "Server Error: " + response.status
      );

      error.details = data.details || "";
      throw error;
    }

    return data;
  }

  function showError(error) {
    let message = error.message || "Unknown Error";

    if (error.details) {
      message += "\n\nFFmpeg Details:\n" + error.details;
    }

    setStatus("បរាជ័យ: " + message);
    console.error(error);
  }

  /* =====================================
     SAVE SETTINGS
  ===================================== */

  $("backendUrl").value =
    localStorage.getItem("bongsaoBackend") ||
    API_DEFAULT;

  $("saveSettings").addEventListener("click", () => {
    localStorage.setItem(
      "bongsaoBackend",
      backend()
    );

    setStatus("បានរក្សាទុក Settings រួចរាល់");
  });

  /* =====================================
     VIDEO PREVIEW
  ===================================== */

  $("videoFile").addEventListener("change", event => {
    const file = event.target.files[0];

    if (!file) return;

    if (!file.type.startsWith("video/")) {
      setStatus("សូមជ្រើសរើស Video File");
      return;
    }

    videoFile = file;
    videoFileId = null;

    if (videoURL) {
      URL.revokeObjectURL(videoURL);
    }

    videoURL = URL.createObjectURL(file);

    video.src = videoURL;
    video.load();

    $("chunkCount").textContent = "0";

    setStatus(
      "បានជ្រើសរើសវីដេអូ: " + file.name
    );

    video.onloadedmetadata = () => {
      updateChunkCount();

      setStatus(
        "Video រួចរាល់: " +
        video.duration.toFixed(1) +
        " វិនាទី"
      );
    };
  });

  $("backOne").addEventListener("click", () => {
    if (!video.duration) return;

    video.currentTime = Math.max(
      0,
      video.currentTime - 1
    );
  });

  $("forwardOne").addEventListener("click", () => {
    if (!video.duration) return;

    video.currentTime = Math.min(
      video.duration,
      video.currentTime + 1
    );
  });

  $("playPause").addEventListener("click", () => {
    if (!video.src) return;

    if (video.paused) {
      video.play().catch(console.error);
    } else {
      video.pause();
    }
  });

  /* =====================================
     CHUNK COUNT
  ===================================== */

  function updateChunkCount() {
    if (!video.duration || !Number.isFinite(video.duration)) {
      $("chunkCount").textContent = "0";
      return;
    }

    const duration = Math.max(
      10,
      Number($("chunkDuration").value) || 60
    );

    $("chunkCount").textContent = Math.ceil(
      video.duration / duration
    );
  }

  $("chunkDuration").addEventListener(
    "input",
    updateChunkCount
  );

  /* =====================================
     MANUAL BLUR
  ===================================== */

  if (box && preview) {

    function readBlur() {
      const x = Number($("blurX").value);
      const y = Number($("blurY").value);
      const w = Number($("blurWidth").value);
      const h = Number($("blurHeight").value);

      return {
        x,
        y,
        width: Math.min(w, 100 - x),
        height: Math.min(h, 100 - y)
      };
    }

    function updateBlur() {
      const b = readBlur();

      box.style.left = b.x + "%";
      box.style.top = b.y + "%";
      box.style.width = b.width + "%";
      box.style.height = b.height + "%";

      blurIds.forEach(id => {
        const output = $(id + "Value");

        if (output) {
          output.textContent =
            $(id).value +
            (id === "blurAmount" ? "" : "%");
        }
      });

      const enabled = $("blurEnabled").checked;

      box.style.display = enabled ? "block" : "none";

      window.BONGSAO_BLUR = {
        enabled,
        x: b.x / 100,
        y: b.y / 100,
        width: b.width / 100,
        height: b.height / 100,
        amount: Number($("blurAmount").value)
      };
    }

    blurIds.forEach(id => {
      $(id).addEventListener(
        "input",
        updateBlur
      );
    });

    $("blurEnabled").addEventListener(
      "change",
      updateBlur
    );

    $("blurReset").addEventListener("click", () => {
      Object.entries(defaults).forEach(
        ([id, value]) => {
          $(id).value = value;
        }
      );

      $("blurEnabled").checked = true;

      updateBlur();
    });

    /* MOVE AND RESIZE */

    let mode = null;
    let startX = 0;
    let startY = 0;
    let initial = null;
    let activePointer = null;

    box.addEventListener("pointerdown", event => {
      if (!$("blurEnabled").checked) return;

      event.preventDefault();
      event.stopPropagation();

      mode =
        event.target.id === "blurResize"
          ? "resize"
          : "move";

      activePointer = event.pointerId;

      box.setPointerCapture(event.pointerId);

      startX = event.clientX;
      startY = event.clientY;

      initial = readBlur();
    });

    box.addEventListener("pointermove", event => {
      if (!mode || !initial) return;

      if (event.pointerId !== activePointer) return;

      const rect = preview.getBoundingClientRect();

      if (!rect.width || !rect.height) return;

      const dx =
        (event.clientX - startX) /
        rect.width * 100;

      const dy =
        (event.clientY - startY) /
        rect.height * 100;

      if (mode === "move") {
        const maxX = 100 - initial.width;
        const maxY = 100 - initial.height;

        $("blurX").value = Math.round(
          Math.max(
            0,
            Math.min(maxX, initial.x + dx)
          )
        );

        $("blurY").value = Math.round(
          Math.max(
            0,
            Math.min(maxY, initial.y + dy)
          )
        );
      }

      if (mode === "resize") {
        $("blurWidth").value = Math.round(
          Math.max(
            1,
            Math.min(
              100 - initial.x,
              initial.width + dx
            )
          )
        );

        $("blurHeight").value = Math.round(
          Math.max(
            1,
            Math.min(
              100 - initial.y,
              initial.height + dy
            )
          )
        );
      }

      updateBlur();
    });

    function stopPointer(event) {
      if (
        activePointer !== null &&
        event.pointerId !== activePointer
      ) return;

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
     SRT FILE
  ===================================== */

  $("srtFile").addEventListener("change", async event => {
    const file = event.target.files[0];

    if (!file) return;

    try {
      $("srtText").value = await file.text();

      setStatus(
        "បានបញ្ចូល SRT: " + file.name
      );
    } catch (error) {
      showError(error);
    }
  });

  $("downloadSrt").addEventListener("click", () => {
    const text = $("srtText").value.trim();

    if (!text) {
      setStatus("មិនមានអត្ថបទ SRT សម្រាប់ទាញយកទេ");
      return;
    }

    const blob = new Blob(
      ["\uFEFF" + text],
      { type: "text/plain;charset=utf-8" }
    );

    const url = URL.createObjectURL(blob);

    const a = document.createElement("a");
    a.href = url;
    a.download = "BONGSAO-KHMER.srt";
    a.click();

    URL.revokeObjectURL(url);
  });

  /* =====================================
     CHECK SERVER
  ===================================== */

  $("checkServer").addEventListener("click", async () => {
    $("serverStatus").textContent =
      "កំពុងពិនិត្យ Server...";

    try {
      const response = await fetch(
        backend() + "/health"
      );

      const data = await response.json();

      if (!response.ok || !data.ok) {
        throw new Error("Server មិនទាន់ដំណើរការ");
      }

      $("serverStatus").textContent =
        "Server ដំណើរការ: " +
        data.service +
        " | Keys: " +
        data.geminiKeysConfigured;

    } catch (error) {
      $("serverStatus").textContent =
        "Server Error: " + error.message;
    }
  });

  /* =====================================
     UPLOAD VIDEO
  ===================================== */

  async function uploadVideo() {
    if (!videoFile) {
      throw new Error("សូមជ្រើសរើសវីដេអូជាមុន");
    }

    setProgress(5, "កំពុង Upload វីដេអូ...");

    const form = new FormData();

    form.append("video", videoFile);

    const result = await api(
      "/api/upload",
      {
        method: "POST",
        body: form
      }
    );

    if (!result.file || !result.file.id) {
      throw new Error("Upload មិនបានបញ្ជូន File ID");
    }

    videoFileId = result.file.id;

    setProgress(25, "Upload វីដេអូជោគជ័យ");

    return videoFileId;
  }

  /* =====================================
     GEMINI SRT TRANSLATION
  ===================================== */

  async function translateSrt() {
    const source = $("srtText").value.trim();

    if (!source) return "";

    setProgress(35, "Gemini កំពុងបកប្រែ SRT...");

    const result = await api(
      "/api/translate-srt",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json"
        },
        body: JSON.stringify({
          srtText: source
        })
      }
    );

    if (!result.srtText) {
      throw new Error("Gemini មិនបានបញ្ជូន SRT");
    }

    $("srtText").value = result.srtText;

    return result.srtText;
  }

  /* =====================================
     PROCESS VIDEO
  ===================================== */

  async function processVideo() {
    if (!videoFile) {
      throw new Error("សូមជ្រើសរើសវីដេអូជាមុន");
    }

    controller = new AbortController();
    stopped = false;

    $("startProcess").disabled = true;
    $("stopProcess").disabled = false;

    $("downloadMp4").hidden = true;

    setProgress(0, "ចាប់ផ្ដើមដំណើរការ...");

    try {

      /* 1. UPLOAD */

      const fileId = await uploadVideo();

      if (stopped) return;

      /* 2. TRANSLATE SRT IF PROVIDED */

      let srtText = $("srtText").value.trim();

      if (srtText) {
        srtText = await translateSrt();
      }

      if (stopped) return;

      /* 3. BLUR SETTINGS */

      const blur = window.BONGSAO_BLUR || {
        enabled: true,
        x: 0.18,
        y: 0.88,
        width: 0.80,
        height: 0.12,
        amount: 10
      };

      /* 4. PROCESS */

      setProgress(50, "FFmpeg កំពុងបម្លែងវីដេអូ 9:16...");

      const result = await api(
        "/api/process/portrait",
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json"
          },
          body: JSON.stringify({
            fileId,
            blur: {
              enabled: blur.enabled,
              x: blur.x,
              y: blur.y,
              width: blur.width,
              height: blur.height
            },
            blurAmount: blur.amount,
            originalAudio: $("originalAudio").checked,
            srtText,
            title: $("videoTitle").value,
            sourceLanguage: $("sourceLanguage").value,
            targetLanguage: $("targetLanguage").value,
            voice: $("voice").value,
            audioMode: $("audioMode").value,
            chunkDuration: Number(
              $("chunkDuration").value
            )
          })
        }
      );

      if (stopped) return;

      if (
        !result.file ||
        !result.file.downloadUrl
      ) {
        throw new Error("មិនទទួលបាន MP4 Download URL");
      }

      /* 5. DOWNLOAD */

      currentDownloadURL =
        backend() + result.file.downloadUrl;

      $("downloadMp4").href = currentDownloadURL;
      $("downloadMp4").hidden = false;

      setProgress(
        100,
        "ជោគជ័យ! MP4 រួចរាល់សម្រាប់ទាញយក"
      );

    } catch (error) {

      if (error.name === "AbortError") {
        setStatus("បានបញ្ឈប់ដំណើរការ");
      } else {
        showError(error);
      }

    } finally {
      controller = null;
      $("startProcess").disabled = false;
      $("stopProcess").disabled = false;
    }
  }

  /* =====================================
     START
  ===================================== */

  $("startProcess").addEventListener(
    "click",
    processVideo
  );

  /* =====================================
     STOP
  ===================================== */

  $("stopProcess").addEventListener("click", () => {
    stopped = true;

    if (controller) {
      controller.abort();
    }

    $("startProcess").disabled = false;

    setStatus("បានស្នើបញ្ឈប់ដំណើរការ");
  });

  /* =====================================
     INITIALIZE
  ===================================== */

  $("progress").value = 0;
  $("progressText").textContent = "0%";

  $("stopProcess").disabled = false;

  updateChunkCount();

  console.log(
    "BONGSAO 9:16 PRO V4 initialized"
  );

})();
