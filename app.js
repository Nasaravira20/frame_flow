/** @typedef {{ index: number, time: number, thumbUrl: string, width: number, height: number }} FrameMeta */

const SOFT_LIMIT_BYTES = 200 * 1024 * 1024;
const DB_NAME = "frameflow-session";
const DB_STORE = "frames";
const THUMB_MAX = 360;

const el = (id) => document.getElementById(id);

const state = {
  file: /** @type {File | null} */ (null),
  videoUrl: /** @type {string | null} */ (null),
  duration: 0,
  segments: /** @type {{ start: number, end: number }[]} */ ([]),
  frames: /** @type {FrameMeta[]} */ ([]),
  selected: new Set(),
  extracting: false,
  cancelled: false,
  globalIndex: 0,
  abortGuard: false,
};

/** @type {IDBDatabase | null} */
let db = null;

/** @type {HTMLVideoElement | null} */
let decoderVideo = null;

function formatBytes(n) {
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

function formatTime(seconds) {
  const m = Math.floor(seconds / 60);
  const s = seconds % 60;
  return `${m}:${s.toFixed(3).padStart(6, "0")}`;
}

function frameFileName(index, time) {
  const idx = String(index).padStart(5, "0");
  const ts = time.toFixed(3);
  return `frame_${idx}_${ts}s.png`;
}

function showToast(msg) {
  const t = el("toast");
  t.textContent = msg;
  t.classList.remove("hidden");
  clearTimeout(showToast._t);
  showToast._t = setTimeout(() => t.classList.add("hidden"), 3500);
}

function openDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => {
      const database = req.result;
      if (!database.objectStoreNames.contains(DB_STORE)) {
        database.createObjectStore(DB_STORE, { keyPath: "index" });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function ensureDb() {
  if (!db) db = await openDb();
  return db;
}

function putFullFrame(index, blob) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(DB_STORE, "readwrite");
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.objectStore(DB_STORE).put({ index, blob });
  });
}

function getFullFrame(index) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(DB_STORE, "readonly");
    const req = tx.objectStore(DB_STORE).get(index);
    req.onsuccess = () => resolve(req.result?.blob ?? null);
    req.onerror = () => reject(req.error);
  });
}

async function clearDb() {
  if (!db) return;
  await new Promise((resolve, reject) => {
    const tx = db.transaction(DB_STORE, "readwrite");
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.objectStore(DB_STORE).clear();
  });
}

function once(target, event) {
  return new Promise((resolve, reject) => {
    const onOk = (...args) => {
      target.removeEventListener(event, onOk);
      target.removeEventListener("error", onErr);
      resolve(args);
    };
    const onErr = () => {
      target.removeEventListener(event, onOk);
      target.removeEventListener("error", onErr);
      reject(new Error(`${event} failed`));
    };
    target.addEventListener(event, onOk, { once: true });
    if (event !== "error") {
      target.addEventListener("error", onErr, { once: true });
    }
  });
}

/** Browsers often decode soft/low-res frames on seek unless the video is laid out at native size. */
function applyNativeVideoLayout(video) {
  const w = video.videoWidth;
  const h = video.videoHeight;
  if (!w || !h) return;
  video.width = w;
  video.height = h;
  video.style.width = `${w}px`;
  video.style.height = `${h}px`;
}

function getDecoderVideo() {
  if (!decoderVideo) {
    decoderVideo = document.createElement("video");
    decoderVideo.className = "decoder-video";
    decoderVideo.muted = true;
    decoderVideo.playsInline = true;
    decoderVideo.setAttribute("playsinline", "");
    decoderVideo.preload = "auto";
    decoderVideo.disablePictureInPicture = true;
    document.body.appendChild(decoderVideo);
  }
  return decoderVideo;
}

function waitDecodedFrame(video) {
  return new Promise((resolve, reject) => {
    if (typeof video.requestVideoFrameCallback === "function") {
      video.requestVideoFrameCallback(() => {
        video.requestVideoFrameCallback(() => resolve());
      });
      return;
    }
    requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
    video.addEventListener(
      "error",
      () => reject(new Error("Video decode failed")),
      { once: true }
    );
  });
}

async function waitSeek(video, time) {
  const clamped = Math.min(Math.max(time, 0), video.duration || time);
  if (Math.abs(video.currentTime - clamped) < 0.0005 && video.readyState >= 2) {
    await waitDecodedFrame(video);
    return;
  }
  video.pause();
  const seeking = once(video, "seeked");
  video.currentTime = clamped;
  await seeking;
  await waitDecodedFrame(video);
}

function canvasToBlob(canvas, type = "image/png") {
  return new Promise((resolve, reject) => {
    canvas.toBlob(
      (b) => (b ? resolve(b) : reject(new Error("Canvas export failed"))),
      type
    );
  });
}

function makeThumbnailCanvas(sourceCanvas, maxSide) {
  const w = sourceCanvas.width;
  const h = sourceCanvas.height;
  const scale = Math.min(1, maxSide / Math.max(w, h));
  const tw = Math.max(1, Math.round(w * scale));
  const th = Math.max(1, Math.round(h * scale));
  const thumb = document.createElement("canvas");
  thumb.width = tw;
  thumb.height = th;
  const ctx = thumb.getContext("2d");
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(sourceCanvas, 0, 0, tw, th);
  return thumb;
}

function buildTimestamps(mode, duration, interval, fps) {
  const times = [];
  if (mode === "interval") {
    const step = Math.max(0.05, interval);
    for (let t = 0; t <= duration; t += step) times.push(Number(t.toFixed(4)));
    if (times[times.length - 1] < duration) times.push(duration);
  } else if (mode === "fps") {
    const step = 1 / Math.max(0.1, fps);
    for (let t = 0; t <= duration; t += step) times.push(Number(t.toFixed(4)));
  } else {
    const assumedFps = 30;
    const step = 1 / assumedFps;
    for (let t = 0; t <= duration; t += step) times.push(Number(t.toFixed(4)));
  }
  return times;
}

function computeSegments(fileSize, duration) {
  if (fileSize <= SOFT_LIMIT_BYTES) {
    return [{ start: 0, end: duration }];
  }
  const count = Math.ceil(fileSize / SOFT_LIMIT_BYTES);
  const len = duration / count;
  const segs = [];
  for (let i = 0; i < count; i++) {
    const start = i * len;
    const end = i === count - 1 ? duration : (i + 1) * len;
    segs.push({ start, end });
  }
  return segs;
}

function setBeforeUnload(active) {
  state.abortGuard = active;
  if (active) {
    window.onbeforeunload = (e) => {
      e.preventDefault();
      e.returnValue = "";
    };
  } else {
    window.onbeforeunload = null;
  }
}

function updateProgress(text, pct, countLabel) {
  el("progress-wrap").classList.remove("hidden");
  el("progress-text").textContent = text;
  el("progress-fill").style.width = `${Math.min(100, pct * 100)}%`;
  if (countLabel) el("progress-count").textContent = countLabel;
}

function appendFrameCard(meta) {
  const grid = el("frame-grid");
  const card = document.createElement("article");
  card.className = "frame-card";
  card.role = "listitem";
  card.dataset.index = String(meta.index);

  const img = document.createElement("img");
  img.src = meta.thumbUrl;
  img.alt = `Frame ${meta.index} at ${meta.time.toFixed(3)}s`;
  img.loading = "lazy";
  img.decoding = "async";

  const check = document.createElement("span");
  check.className = "check";
  check.setAttribute("aria-hidden", "true");

  const metaDiv = document.createElement("div");
  metaDiv.className = "frame-meta";
  metaDiv.innerHTML = `<strong>#${meta.index}</strong><span>${meta.time.toFixed(3)}s · ${meta.width}×${meta.height}</span>`;

  const dl = document.createElement("button");
  dl.type = "button";
  dl.className = "dl-one";
  dl.textContent = "Download PNG";
  dl.addEventListener("click", (e) => {
    e.stopPropagation();
    downloadSingle(meta.index);
  });

  metaDiv.appendChild(dl);
  card.appendChild(check);
  card.appendChild(img);
  card.appendChild(metaDiv);

  card.addEventListener("click", () => toggleSelect(meta.index, card));
  grid.appendChild(card);
  el("frame-total").textContent = String(state.frames.length);
}

function toggleSelect(index, cardEl) {
  if (state.selected.has(index)) {
    state.selected.delete(index);
    cardEl.classList.remove("selected");
  } else {
    state.selected.add(index);
    cardEl.classList.add("selected");
  }
  el("zip-btn").disabled = state.selected.size === 0;
}

function syncSelectionUi() {
  document.querySelectorAll(".frame-card").forEach((card) => {
    const idx = Number(card.dataset.index);
    card.classList.toggle("selected", state.selected.has(idx));
  });
  el("zip-btn").disabled = state.selected.size === 0;
}

async function paintVideoToCanvas(video, canvas, ctx) {
  const w = video.videoWidth;
  const h = video.videoHeight;
  if (!w || !h) throw new Error("Could not read video dimensions");
  canvas.width = w;
  canvas.height = h;
  ctx.imageSmoothingEnabled = false;

  if (typeof createImageBitmap === "function") {
    try {
      const bitmap = await createImageBitmap(video);
      ctx.drawImage(bitmap, 0, 0, w, h);
      bitmap.close();
      return;
    } catch {
      /* fall through */
    }
  }
  ctx.drawImage(video, 0, 0, w, h);
}

async function captureAtTime(video, canvas, ctx, time) {
  await waitSeek(video, time);
  await paintVideoToCanvas(video, canvas, ctx);
  const fullBlob = await canvasToBlob(canvas);
  const thumbCanvas = makeThumbnailCanvas(canvas, THUMB_MAX);
  const thumbBlob = await canvasToBlob(thumbCanvas);
  return {
    fullBlob,
    thumbBlob,
    width: canvas.width,
    height: canvas.height,
  };
}

async function runExtraction() {
  if (!state.file || !state.videoUrl) return;

  const mode = el("mode-select").value;
  const interval = parseFloat(el("interval-input").value) || 1;
  const fps = parseFloat(el("fps-input").value) || 5;

  state.extracting = true;
  state.cancelled = false;
  await clearFramesOnly();
  setBeforeUnload(true);

  el("start-btn").disabled = true;
  el("cancel-btn").disabled = false;
  el("gallery-panel").classList.remove("hidden");

  await ensureDb();

  const video = getDecoderVideo();
  video.src = state.videoUrl;

  if (video.readyState < 1) {
    await once(video, "loadedmetadata");
  }
  applyNativeVideoLayout(video);
  await video.play().catch(() => {});
  video.pause();
  if (video.readyState < 2) {
    await once(video, "loadeddata");
  }

  const canvas = document.createElement("canvas");
  const ctx = canvas.getContext("2d", { alpha: false, willReadFrequently: true });

  const allTimes = buildTimestamps(mode, state.duration, interval, fps);
  const totalAcross = allTimes.length;
  let processed = 0;

  for (let s = 0; s < state.segments.length; s++) {
    if (state.cancelled) break;
    const seg = state.segments[s];
    const segTimes = allTimes.filter((t) => {
      const isLast = s === state.segments.length - 1;
      if (isLast) return t >= seg.start && t <= seg.end + 1e-6;
      return t >= seg.start && t < seg.end;
    });

    updateProgress(
      state.segments.length > 1
        ? `Segment ${s + 1} of ${state.segments.length} — decoding frames…`
        : "Decoding frames…",
      processed / totalAcross,
      `${processed} / ${totalAcross}`
    );

    for (const time of segTimes) {
      if (state.cancelled) break;

      const { fullBlob, thumbBlob, width, height } = await captureAtTime(
        video,
        canvas,
        ctx,
        time
      );
      const index = state.frames.length + 1;
      const thumbUrl = URL.createObjectURL(thumbBlob);

      await putFullFrame(index, fullBlob);

      const meta = { index, time, thumbUrl, width, height };
      state.frames.push(meta);
      appendFrameCard(meta);

      processed++;
      if (processed % 3 === 0) {
        updateProgress(
          state.segments.length > 1
            ? `Segment ${s + 1} of ${state.segments.length} — decoding frames…`
            : "Decoding frames…",
          processed / totalAcross,
          `${processed} / ${totalAcross}`
        );
        await new Promise((r) => setTimeout(r, 0));
      }
    }

    canvas.width = 0;
    canvas.height = 0;
    await new Promise((r) => setTimeout(r, 0));
  }

  video.pause();
  video.removeAttribute("src");
  video.removeAttribute("width");
  video.removeAttribute("height");
  video.style.width = "";
  video.style.height = "";
  video.load();

  state.extracting = false;
  setBeforeUnload(false);
  el("start-btn").disabled = false;
  el("cancel-btn").disabled = true;

  if (state.cancelled) {
    showToast("Extraction cancelled.");
  } else {
    updateProgress("Complete", 1, `${processed} frames`);
    showToast("Extraction finished. Memory can be freed with “New video”.");
  }
}

async function downloadSingle(index) {
  const blob = await getFullFrame(index);
  if (!blob) {
    showToast("Frame not found in session storage.");
    return;
  }
  const meta = state.frames.find((f) => f.index === index);
  const name = frameFileName(index, meta?.time ?? 0);
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  a.click();
  URL.revokeObjectURL(url);
}

async function downloadZip() {
  if (typeof JSZip === "undefined") {
    showToast("ZIP library still loading. Try again in a moment.");
    return;
  }
  const indices = [...state.selected].sort((a, b) => a - b);
  if (!indices.length) return;

  const zip = new JSZip();
  for (const index of indices) {
    const blob = await getFullFrame(index);
    if (!blob) continue;
    const meta = state.frames.find((f) => f.index === index);
    zip.file(frameFileName(index, meta?.time ?? 0), blob);
  }

  showToast("Building ZIP…");
  const out = await zip.generateAsync({ type: "blob" });
  const url = URL.createObjectURL(out);
  const a = document.createElement("a");
  a.href = url;
  a.download = `frameflow_${Date.now()}.zip`;
  a.click();
  URL.revokeObjectURL(url);
}

async function releaseAllMemory(notify = true) {
  state.cancelled = true;
  state.extracting = false;
  setBeforeUnload(false);

  for (const f of state.frames) {
    URL.revokeObjectURL(f.thumbUrl);
  }
  state.frames = [];
  state.selected.clear();
  state.globalIndex = 0;

  await clearDb();
  try {
    indexedDB.deleteDatabase(DB_NAME);
  } catch {
    /* ignore */
  }
  db = null;

  if (decoderVideo) {
    decoderVideo.pause();
    decoderVideo.removeAttribute("src");
    decoderVideo.load();
  }

  if (state.videoUrl) {
    URL.revokeObjectURL(state.videoUrl);
    state.videoUrl = null;
  }
  state.file = null;
  state.segments = [];

  el("frame-grid").innerHTML = "";
  el("frame-total").textContent = "0";
  el("file-input").value = "";
  el("video-meta").classList.add("hidden");
  el("segment-notice").classList.add("hidden");
  el("settings-panel").classList.add("hidden");
  el("gallery-panel").classList.add("hidden");
  el("progress-wrap").classList.add("hidden");
  el("zip-btn").disabled = true;
  el("start-btn").disabled = false;
  el("cancel-btn").disabled = true;

  if (window.gc) window.gc();
  if (notify) {
    showToast("Session cleared — video and frames removed from memory.");
  }
}

async function clearFramesOnly() {
  for (const f of state.frames) {
    URL.revokeObjectURL(f.thumbUrl);
  }
  state.frames = [];
  state.selected.clear();
  state.globalIndex = 0;
  el("frame-grid").innerHTML = "";
  el("frame-total").textContent = "0";
  el("zip-btn").disabled = true;
  await clearDb();
}

function onFileSelected(file) {
  if (!file.type.startsWith("video/")) {
    showToast("Please choose a video file.");
    return;
  }

  releaseAllMemory(false).then(() => {
    state.file = file;
    state.videoUrl = URL.createObjectURL(file);

    const video = document.createElement("video");
    video.preload = "metadata";
    video.src = state.videoUrl;
    video.onloadedmetadata = () => {
      state.duration = video.duration;
      state.segments = computeSegments(file.size, state.duration);

      el("video-meta").classList.remove("hidden");
      el("video-meta").textContent = `${file.name} · ${formatBytes(file.size)} · ${formatTime(
        state.duration
      )} · ${video.videoWidth}×${video.videoHeight}`;

      const notice = el("segment-notice");
      if (state.segments.length > 1) {
        notice.classList.remove("hidden");
        notice.textContent = `This file is over 200 MB. FrameFlow will process it in ${state.segments.length} time segments (${formatTime(
          state.segments[0].end - state.segments[0].start
        )} each, approx.) and release each segment from active decoding before moving on. Your frame index stays continuous (#1, #2, …).`;
      } else {
        notice.classList.add("hidden");
      }

      el("settings-panel").classList.remove("hidden");
      video.removeAttribute("src");
      video.load();
    };
    video.onerror = () => showToast("Could not read video metadata.");
  });
}

function bindUi() {
  const dropzone = el("dropzone");
  const input = el("file-input");

  dropzone.addEventListener("click", () => input.click());
  dropzone.addEventListener("keydown", (e) => {
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      input.click();
    }
  });

  input.addEventListener("change", () => {
    const f = input.files?.[0];
    if (f) onFileSelected(f);
  });

  ["dragenter", "dragover"].forEach((ev) => {
    dropzone.addEventListener(ev, (e) => {
      e.preventDefault();
      dropzone.classList.add("drag-over");
    });
  });
  ["dragleave", "drop"].forEach((ev) => {
    dropzone.addEventListener(ev, (e) => {
      e.preventDefault();
      dropzone.classList.remove("drag-over");
      if (ev === "drop" && e.dataTransfer?.files?.[0]) {
        onFileSelected(e.dataTransfer.files[0]);
      }
    });
  });

  el("mode-select").addEventListener("change", () => {
    const mode = el("mode-select").value;
    el("interval-field").classList.toggle("hidden", mode !== "interval");
    el("fps-field").classList.toggle("hidden", mode !== "fps");
  });

  el("start-btn").addEventListener("click", () => {
    if (state.extracting) return;
    runExtraction().catch((err) => {
      console.error(err);
      state.extracting = false;
      setBeforeUnload(false);
      showToast(err.message || "Extraction failed.");
    });
  });

  el("cancel-btn").addEventListener("click", () => {
    if (state.extracting) {
      state.cancelled = true;
      showToast("Cancelling after current frame…");
    }
  });

  el("select-all-btn").addEventListener("click", () => {
    state.frames.forEach((f) => state.selected.add(f.index));
    syncSelectionUi();
  });

  el("clear-selection-btn").addEventListener("click", () => {
    state.selected.clear();
    syncSelectionUi();
  });

  el("zip-btn").addEventListener("click", () => {
    downloadZip().catch(() => showToast("ZIP export failed."));
  });

  el("reset-btn").addEventListener("click", () => {
    if (state.extracting) {
      if (!confirm("Extraction is running. Stop and clear all data?")) return;
    }
    releaseAllMemory();
  });
}

bindUi();