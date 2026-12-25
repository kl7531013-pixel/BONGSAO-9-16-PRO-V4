
(() => {
  const $ = id => document.getElementById(id);

  const ids = [
    "blurX", "blurY", "blurWidth",
    "blurHeight", "blurAmount"
  ];

  const box = $("blurBox");
  const preview = $("blurPreview");

  if (!box || !preview) return;

  const defaults = {
    blurX: 18,
    blurY: 88,
    blurWidth: 80,
    blurHeight: 12,
    blurAmount: 10
  };

  function update() {
    const x = +$("blurX").value;
    const y = +$("blurY").value;
    const w = +$("blurWidth").value;
    const h = +$("blurHeight").value;

    box.style.left = x + "%";
    box.style.top = y + "%";
    box.style.width = Math.min(w, 100 - x) + "%";
    box.style.height = Math.min(h, 100 - y) + "%";

    ids.forEach(id => {
      const output = $(id + "Value");
      if (output) output.textContent = $(id).value +
        (id === "blurAmount" ? "" : "%");
    });

    window.BONGSAO_BLUR = {
      enabled: $("blurEnabled").checked,
      x: x / 100,
      y: y / 100,
      width: Math.min(w, 100 - x) / 100,
      height: Math.min(h, 100 - y) / 100,
      amount: +$("blurAmount").value
    };
  }

  ids.forEach(id => {
    $(id).addEventListener("input", update);
  });

  $("blurEnabled").addEventListener("change", update);

  $("blurReset").addEventListener("click", () => {
    Object.entries(defaults).forEach(([id, value]) => {
      $(id).value = value;
    });
    $("blurEnabled").checked = true;
    update();
  });

  let mode = null;
  let startX = 0;
  let startY = 0;
  let initial = null;

  box.addEventListener("pointerdown", event => {
    if (event.target.id === "blurResize") {
      mode = "resize";
    } else {
      mode = "move";
    }

    event.preventDefault();
    event.stopPropagation();

    box.setPointerCapture(event.pointerId);

    startX = event.clientX;
    startY = event.clientY;

    initial = {
      x: +$("blurX").value,
      y: +$("blurY").value,
      w: +$("blurWidth").value,
      h: +$("blurHeight").value
    };
  });

  box.addEventListener("pointermove", event => {
    if (!mode || !initial) return;

    const rect = preview.getBoundingClientRect();

    const dx = (event.clientX - startX) / rect.width * 100;
    const dy = (event.clientY - startY) / rect.height * 100;

    if (mode === "move") {
      $("blurX").value = Math.max(
        0, Math.min(99, initial.x + dx)
      );

      $("blurY").value = Math.max(
        0, Math.min(99, initial.y + dy)
      );
    }

    if (mode === "resize") {
      $("blurWidth").value = Math.max(
        1, Math.min(100 - initial.x, initial.w + dx)
      );

      $("blurHeight").value = Math.max(
        1, Math.min(100 - initial.y, initial.h + dy)
      );
    }

    update();
  });

  function stop() {
    mode = null;
    initial = null;
  }

  box.addEventListener("pointerup", stop);
  box.addEventListener("pointercancel", stop);

  update();
})();
