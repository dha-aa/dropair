const fileInput = document.getElementById("fileInput");
const galleryContainer = document.getElementById("galleryContainer");
const galleryHeading = document.querySelector(".section-heading");
const galleryMeta = document.getElementById("galleryMeta");
const dropOverlay = document.getElementById("dropOverlay");

const lightbox = document.getElementById("lightbox");
const lightboxMedia = document.getElementById("lightboxMedia");
const lightboxName = document.getElementById("lightboxName");
const lightboxDownload = document.getElementById("lightboxDownload");
const lightboxClose = document.getElementById("lightboxClose");

const dock = document.getElementById("dock");
const dockStatus = dock.querySelector(".dock-status");

const optionsButton = document.getElementById("optionsButton");
const optionsMenu = document.getElementById("optionsMenu");

const IMAGE_EXTS = new Set(["jpg", "jpeg", "png", "gif", "webp", "bmp", "svg", "avif"]);
const VIDEO_EXTS = new Set(["mp4", "webm", "ogg", "ogv", "mov", "mkv", "m4v", "avi"]);

const LONG_PRESS_MS = 500;
const DOUBLE_TAP_MS = 430;

// Browsers allow ~6 connections per host. Three uploads leave room for the
// live-update stream, the file list and a download.
const MAX_UPLOADS = 3;
const MAX_THUMB_LOADS = 3;

// Small files share a request (fewer round trips); big files get their own.
const BATCH_BYTES = 16e6;
const BATCH_FILES = 50;

const SORT_HEADINGS = { modified: "Recent uploads", size: "Largest files", name: "All files, A–Z" };

const selectedFiles = new Set();
let activeSort = "modified";
let eventSource = null;


// --------------------------------------------------
// File helpers
// --------------------------------------------------

function getExt(filename) {
    const dot = filename.lastIndexOf(".");
    return dot > 0 ? filename.slice(dot + 1).toLowerCase() : "";
}

function getFileType(filename) {
    const ext = getExt(filename);
    if (IMAGE_EXTS.has(ext)) return "image";
    if (VIDEO_EXTS.has(ext)) return "video";
    return "file";
}

function fileUrl(filename) {
    return `/download/${encodeURIComponent(filename)}`;
}

const HTML_ESCAPES = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };

function escapeHtml(str) {
    return str.replace(/[&<>"']/g, (c) => HTML_ESCAPES[c]);
}

// Decimal units, matching what macOS, iOS and Android show.
function formatSize(bytes) {
    const units = ["B", "KB", "MB", "GB", "TB"];
    let unit = 0;
    while (bytes >= 999.5 && unit < units.length - 1) {
        bytes /= 1000;
        unit++;
    }
    return `${bytes.toFixed(unit > 1 && bytes < 10 ? 1 : 0)} ${units[unit]}`;
}

function formatDuration(seconds) {
    if (seconds < 60) return `${Math.max(1, Math.round(seconds))}s`;
    const minutes = Math.round(seconds / 60);
    return minutes < 60 ? `${minutes}m` : `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

function sortFiles(files) {
    return files.sort((a, b) => {
        if (activeSort === "size") return (b.size || 0) - (a.size || 0);
        if (activeSort === "name") return a.filename.localeCompare(b.filename);
        return (b.modified || 0) - (a.modified || 0);
    });
}


// --------------------------------------------------
// Get files
// --------------------------------------------------
//
// Coalesces bursts of refresh requests (SSE events, tab focus, sort
// changes) into at most one request in flight plus one queued.

let filesRequest = null;
let filesRefreshQueued = false;

function getFiles() {
    if (filesRequest) {
        filesRefreshQueued = true;
        return filesRequest;
    }

    filesRequest = fetch("/api/files")
        .then((response) => response.json())
        .then((files) => renderGallery(sortFiles(files)))
        .catch((err) => console.warn("Could not load files", err))
        .finally(() => {
            filesRequest = null;
            if (filesRefreshQueued) {
                filesRefreshQueued = false;
                getFiles();
            }
        });

    return filesRequest;
}

// A burst of uploads sends one event each; refresh at most every 400ms.
let refreshTimer = null;

function scheduleRefresh() {
    refreshTimer ||= setTimeout(() => {
        refreshTimer = null;
        getFiles();
    }, 400);
}


// --------------------------------------------------
// Thumbnails
// --------------------------------------------------
//
// Thumbnails are the original files, so loading them competes with transfers
// for the same Wi-Fi. They load only near the viewport, a few at a time, and
// wait while an upload is running. Files uploaded from this page are previewed
// from the local copy, without downloading them again.

const localFiles = new Map(); // filename -> File uploaded from this page
const thumbQueue = new Set(); // on-screen tiles waiting for a slot
let thumbLoads = 0;

function getLocalFile(item) {
    const file = localFiles.get(item.dataset.filename);
    return file && item.dataset.version.startsWith(`${file.size}:`) ? file : null;
}

function loadThumb(item, src, onSettled) {
    const media = item.querySelector("img, video");
    const isVideo = media.tagName === "VIDEO";
    let settled = false;

    const settle = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        onSettled?.();
    };
    // Never let one stalled file hold a slot forever.
    const timer = setTimeout(settle, 15000);

    const show = () => {
        media.classList.add("loaded");
        settle();
    };

    media.addEventListener(isVideo ? "loadeddata" : "load", show, { once: true });
    if (isVideo) media.addEventListener("suspend", show, { once: true });
    media.addEventListener("error", () => {
        settle();
        // The local copy can become unreadable (moved, or released by the phone).
        if (src.startsWith("blob:")) {
            localFiles.delete(item.dataset.filename);
            queueThumb(item);
        }
    }, { once: true });

    if (isVideo) media.preload = "metadata";
    media.src = isVideo ? `${src}#t=0.1` : src;
}

function queueThumb(item) {
    const local = getLocalFile(item);
    if (local) {
        const src = URL.createObjectURL(local);
        // Videos keep reading from the URL after their first frame.
        loadThumb(item, src, item.dataset.type === "image" ? () => URL.revokeObjectURL(src) : null);
        return;
    }
    thumbQueue.add(item);
    pumpThumbs();
}

function pumpThumbs() {
    for (const item of thumbQueue) {
        if (upload || thumbLoads >= MAX_THUMB_LOADS) return;
        thumbQueue.delete(item);
        if (!item.isConnected) continue;

        thumbObserver?.unobserve(item);
        thumbLoads++;
        loadThumb(item, fileUrl(item.dataset.filename), () => {
            thumbLoads--;
            pumpThumbs();
        });
    }
}

const thumbObserver = "IntersectionObserver" in window
    ? new IntersectionObserver((entries) => {
        for (const { target, isIntersecting } of entries) {
            if (!isIntersecting) {
                thumbQueue.delete(target); // scrolled past before its turn
            } else {
                if (getLocalFile(target)) thumbObserver.unobserve(target);
                queueThumb(target);
            }
        }
    }, { rootMargin: "300px" })
    : null;



// --------------------------------------------------
// Render gallery
// --------------------------------------------------

function createGalleryItem(file) {
    const type = getFileType(file.filename);

    const item = document.createElement("div");
    item.className = "gallery-item";
    item.dataset.filename = file.filename;
    item.dataset.type = type;
    item.dataset.version = `${file.size}:${file.modified}`;
    item.title = `${file.filename} (${formatSize(file.size)})`;

    let thumbHtml;

    if (type === "image") {
        thumbHtml = `<img alt="" decoding="async" fetchpriority="low" draggable="false">`;
    } else if (type === "video") {
        thumbHtml = `<video preload="none" muted playsinline></video>`;
    } else {
        thumbHtml = `<div class="file-card"><span class="file-ext">${escapeHtml((getExt(file.filename) || "file").slice(0, 5).toUpperCase())}</span><div class="file-info"><span class="file-name">${escapeHtml(file.filename)}</span><span class="file-size">${formatSize(file.size)}</span></div></div>`;
    }

    const badge = type === "video" ? `<div class="play-badge"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 4l14 8-14 8z"/></svg></div>` : "";
    item.innerHTML = `<div class="thumb">${thumbHtml}</div>${badge}<div class="select-toggle" role="checkbox" aria-checked="false" aria-label="Select ${escapeHtml(file.filename)}"></div>`;

    if (type !== "file") {
        if (thumbObserver) thumbObserver.observe(item);
        else queueMicrotask(() => queueThumb(item)); // once it is in the page
    }

    return item;
}

// Reuses existing tiles (and their already-loaded thumbnails) instead of
// rebuilding the whole gallery, so a refresh only fetches new files.
function renderGallery(files) {
    const currentNames = new Set(files.map((f) => f.filename));

    serverSizes.clear();
    for (const f of files) serverSizes.set(f.filename.toLowerCase(), f.size);

    // Drop selections for files that no longer exist.
    for (const name of selectedFiles) {
        if (!currentNames.has(name)) selectedFiles.delete(name);
    }

    const totalSize = files.reduce((sum, f) => sum + (f.size || 0), 0);
    galleryMeta.textContent = files.length ? `${files.length} ${files.length === 1 ? "file" : "files"} · ${formatSize(totalSize)}` : "";

    if (files.length === 0) {
        const hint = matchMedia("(hover: hover)").matches ? "Press + to upload, or drop files anywhere on this page." : "Tap + to upload.";
        galleryContainer.innerHTML = `<p class="empty-msg"><svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="5" width="18" height="14" rx="3.5"/><circle cx="8.5" cy="10" r="1.6"/><path d="M4 17l5-4.5 3.5 3 3.5-4 4.5 4.5"/></svg><strong>No files yet</strong>${hint}</p>`;
        syncDock();
        return;
    }

    galleryContainer.querySelector(".empty-msg")?.remove();

    const existing = new Map();
    for (const el of galleryContainer.querySelectorAll(".gallery-item")) {
        existing.set(el.dataset.filename, el);
    }

    files.forEach((file, i) => {
        let item = existing.get(file.filename);
        existing.delete(file.filename);

        // A re-upload with the same name changes size/mtime: rebuild that tile.
        if (!item || item.dataset.version !== `${file.size}:${file.modified}`) {
            const fresh = createGalleryItem(file);
            if (item) item.replaceWith(fresh);
            item = fresh;
        }

        setItemSelected(item, selectedFiles.has(file.filename));

        // Only move nodes that are out of order.
        if (galleryContainer.children[i] !== item) {
            galleryContainer.insertBefore(item, galleryContainer.children[i] || null);
        }
    });

    for (const el of existing.values()) el.remove();

    syncDock();
}


// --------------------------------------------------
// Upload
// --------------------------------------------------
//
// Files go out in several parallel requests instead of one big one: a failure
// only affects its own batch, and finished files show up right away. More files
// can be added while an upload is running.

const serverSizes = new Map(); // lower-case filename -> size, from the last file list
let upload = null; // current upload session, null when idle
let progressTimer = null; // redraw a few times a second, however many uploads report
let failedFiles = []; // [{ file, name }] left over from the last session

// Phones often call every photo "image.jpg", and the server overwrites files
// with the same name. So a name already used in this session, or by a different
// file on the server, gets a number. The same file sent again just replaces itself.
function uniqueName({ name, size }, taken) {
    const dot = name.lastIndexOf(".");
    const stem = dot > 0 ? name.slice(0, dot) : name;
    const ext = dot > 0 ? name.slice(dot) : "";

    const isTaken = (key) => taken.has(key) || (serverSizes.has(key) && serverSizes.get(key) !== size);

    let candidate = name;
    for (let i = 1; isTaken(candidate.toLowerCase()); i++) candidate = `${stem} (${i})${ext}`;
    taken.add(candidate.toLowerCase());
    return candidate;
}

function uploadFiles(files) {
    if (files.length === 0) return;

    failedFiles = [];
    dockNotice = null;
    upload ||= { queue: [], names: new Set(), active: new Set(), failed: [], total: 0, finished: 0, samples: [] };

    for (const file of files) {
        upload.queue.push({ file, name: uniqueName(file, upload.names) });
        upload.total += file.size;
    }

    pumpUploads();
    syncDock();
}

function nextBatch(queue) {
    const batch = { items: [queue.shift()], loaded: 0 };
    batch.size = batch.items[0].file.size;

    while (queue.length && batch.items.length < BATCH_FILES && batch.size + queue[0].file.size <= BATCH_BYTES) {
        batch.size += queue[0].file.size;
        batch.items.push(queue.shift());
    }
    return batch;
}

function pumpUploads() {
    while (upload.queue.length && upload.active.size < MAX_UPLOADS) sendBatch(nextBatch(upload.queue));
    if (upload.active.size === 0) finishUpload();
}

function sendBatch(batch) {
    upload.active.add(batch);

    const formData = new FormData();
    for (const { file, name } of batch.items) formData.append("file", file, name);

    const xhr = new XMLHttpRequest();
    xhr.open("POST", "/upload", true);

    xhr.upload.onprogress = (e) => {
        batch.loaded = Math.min(e.loaded, batch.size); // e.loaded includes form overhead
        progressTimer ||= setTimeout(() => {
            progressTimer = null;
            syncDock();
        }, 200);
    };

    // Fires exactly once, after success, an error or an abort.
    xhr.onloadend = () => {
        upload.active.delete(batch);
        upload.finished += batch.size;

        if (xhr.status === 200) {
            for (const { file, name } of batch.items) {
                if (getFileType(name) !== "file") localFiles.set(name, file);
            }
        } else {
            upload.failed.push(...batch.items);
        }

        pumpUploads();
        syncDock();
    };

    xhr.send(formData);
}

function finishUpload() {
    failedFiles = upload.failed;
    upload = null;

    if (failedFiles.length) {
        dockNotice = "failed";
        actionFeedback("reset");
    } else {
        showDockDone();
    }

    // The server broadcasts an SSE event after every upload; only refresh
    // ourselves when that channel isn't open.
    if (!eventSource || eventSource.readyState !== EventSource.OPEN) scheduleRefresh();
    pumpThumbs();
}

// Overall progress, with speed averaged over the last few seconds.
function uploadProgress() {
    let sent = upload.finished;
    for (const batch of upload.active) sent += batch.loaded;

    const now = performance.now();
    const { samples, total } = upload;
    if (!samples.length || now - samples.at(-1).time >= 250) samples.push({ time: now, sent });
    while (samples.length > 2 && now - samples[0].time > 4000) samples.shift();

    const seconds = (now - samples[0].time) / 1000;
    const speed = seconds >= 0.8 ? (sent - samples[0].sent) / seconds : 0;
    return { percent: total ? Math.floor((sent / total) * 100) : 0, speed, left: total - sent };
}

fileInput.addEventListener("change", () => {
    const files = Array.from(fileInput.files);
    fileInput.value = ""; // lets the same file be picked again
    uploadFiles(files);
});

// Leaving the page would cut the upload off.
window.addEventListener("beforeunload", (e) => {
    if (upload) e.preventDefault();
});


// --------------------------------------------------
// Drag and drop
// --------------------------------------------------

let dragDepth = 0;
let draggingFromPage = false; // e.g. the open preview image, which also counts as a file

const isFileDrag = (e) => !draggingFromPage && e.dataTransfer?.types.includes("Files");

function setDropOverlay(open) {
    if (!open) dragDepth = 0;
    dropOverlay.classList.toggle("open", open);
}

document.addEventListener("dragstart", () => { draggingFromPage = true; });
document.addEventListener("dragend", () => { draggingFromPage = false; });

document.addEventListener("dragenter", (e) => {
    if (!isFileDrag(e)) return;
    dragDepth++;
    setDropOverlay(true);
});

document.addEventListener("dragleave", (e) => {
    if (isFileDrag(e) && --dragDepth <= 0) setDropOverlay(false);
});

document.addEventListener("dragover", (e) => {
    if (isFileDrag(e)) e.preventDefault();
});

document.addEventListener("drop", (e) => {
    if (!isFileDrag(e)) return;
    e.preventDefault();
    setDropOverlay(false);

    // Folders can't be sent as a file, so leave them out.
    const files = Array.from(e.dataTransfer.items)
        .filter((item) => item.kind === "file" && !item.webkitGetAsEntry?.()?.isDirectory)
        .map((item) => item.getAsFile())
        .filter(Boolean);
    uploadFiles(files);
});



// --------------------------------------------------
// Download
// --------------------------------------------------

function triggerDownload(filename) {
    const a = document.createElement("a");
    a.href = fileUrl(filename);
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
}

function downloadSelected() {
    // Staggered so browsers don't drop or block back-to-back downloads.
    Array.from(selectedFiles).forEach((filename, i) => {
        setTimeout(() => triggerDownload(filename), i * 350);
    });
    clearSelection();
}


// --------------------------------------------------
// Lightbox
// --------------------------------------------------

// Lets a second tap on the just-opened preview act as a double-click download.
let previewTap = null;

function openLightbox(filename, type) {
    const url = fileUrl(filename);
    lightboxMedia.replaceChildren();
    lightboxMedia.dataset.type = type;

    if (type === "image") {
        const img = document.createElement("img");
        img.src = url;
        img.alt = filename;
        lightboxMedia.appendChild(img);
    } else if (type === "video") {
        const video = document.createElement("video");
        video.src = url;
        video.controls = true;
        video.playsInline = true;
        video.autoplay = true;
        lightboxMedia.appendChild(video);
    } else {
        // Generic file: no inline render.
        const badge = document.createElement("div");
        badge.className = "lightbox-file-badge";
        badge.innerHTML = `<div class="lightbox-file-ext">${escapeHtml((getExt(filename) || "file").slice(0, 6).toUpperCase())}</div><div class="lightbox-file-name">${escapeHtml(filename)}</div>`;
        lightboxMedia.appendChild(badge);
    }

    lightboxName.textContent = filename;
    lightboxDownload.href = url;
    lightboxDownload.download = filename;

    previewTap = { filename, time: Date.now() };
    lightbox.classList.remove("hidden");
}

function closeLightbox() {
    lightbox.classList.add("hidden");
    // Clearing the media stops any playing video and frees its connection.
    lightboxMedia.replaceChildren();
}

lightboxClose.addEventListener("click", closeLightbox);

lightbox.addEventListener("click", (e) => {
    if (previewTap && selectedFiles.size === 0 && Date.now() - previewTap.time <= DOUBLE_TAP_MS) {
        e.preventDefault();
        e.stopPropagation();
        const { filename } = previewTap;
        previewTap = null;
        closeLightbox();
        actionFeedback("download");
        triggerDownload(filename);
        return;
    }

    if (e.target === lightbox) closeLightbox();
}, true);

document.addEventListener("keydown", (e) => {
    if (e.key !== "Escape") return;
    setOptionsMenuOpen(false);
    if (!lightbox.classList.contains("hidden")) closeLightbox();
});


// --------------------------------------------------
// Selection
// --------------------------------------------------

function setItemSelected(item, selected) {
    if (selected) selectedFiles.add(item.dataset.filename);
    else selectedFiles.delete(item.dataset.filename);

    item.classList.toggle("selected", selected);
    item.lastElementChild.setAttribute("aria-checked", String(selected));
}

function toggleSelect(item) {
    setItemSelected(item, !selectedFiles.has(item.dataset.filename));
    syncDock();
}

function clearSelection() {
    for (const item of galleryContainer.querySelectorAll(".gallery-item.selected")) {
        setItemSelected(item, false);
    }
    selectedFiles.clear();
    syncDock();
}


// --------------------------------------------------
// Long press + drag selection
// --------------------------------------------------

let dragSelectActive = false;
let dragPaintValue = true;
let dragVisited = new Set();
let longPressTimer = null;
let longPressTriggered = false;

galleryContainer.addEventListener("pointerdown", (e) => {
    if (e.pointerType === "mouse" && e.button !== 0) return;

    const item = e.target.closest(".gallery-item");
    if (!item) return;

    longPressTriggered = false;
    clearTimeout(longPressTimer);

    longPressTimer = setTimeout(() => {
        longPressTriggered = true;
        dragSelectActive = true;

        const filename = item.dataset.filename;
        dragVisited = new Set([filename]);

        // If selected -> start unselecting. If not selected -> start selecting.
        dragPaintValue = !selectedFiles.has(filename);
        setItemSelected(item, dragPaintValue);
        syncDock();
    }, LONG_PRESS_MS);
});

document.addEventListener("pointermove", (e) => {
    if (!dragSelectActive) return;

    const item = document.elementFromPoint(e.clientX, e.clientY)?.closest(".gallery-item");
    if (!item || !galleryContainer.contains(item) || dragVisited.has(item.dataset.filename)) return;

    dragVisited.add(item.dataset.filename);
    setItemSelected(item, dragPaintValue);
    syncDock();
});

function endDragSelect() {
    clearTimeout(longPressTimer);
    longPressTimer = null;

    if (!dragSelectActive) return;

    dragSelectActive = false;
    dragVisited.clear();
    syncDock();
}

document.addEventListener("pointerup", endDragSelect);
document.addEventListener("pointercancel", endDragSelect);


// --------------------------------------------------
// Gallery click / double click
// --------------------------------------------------
//
// NO selection:      click -> preview, double click -> download
// SELECTION active:  click -> select / deselect
// Long press (+ move): start selection / select multiple

galleryContainer.addEventListener("click", (e) => {
    if (longPressTriggered) {
        longPressTriggered = false;
        return;
    }

    const toggle = e.target.closest(".select-toggle");
    if (toggle) {
        e.stopPropagation();
        actionFeedback("select");
        toggleSelect(toggle.parentElement);
        return;
    }

    const item = e.target.closest(".gallery-item");
    if (!item) return;

    if (selectedFiles.size > 0) {
        toggleSelect(item);
        return;
    }

    openLightbox(item.dataset.filename, item.dataset.type);
});

galleryContainer.addEventListener("dblclick", (e) => {
    const item = e.target.closest(".gallery-item");
    if (!item || e.target.closest(".select-toggle") || selectedFiles.size > 0) return;

    e.preventDefault();
    if (!lightbox.classList.contains("hidden")) closeLightbox();
    actionFeedback("download");
    triggerDownload(item.dataset.filename);
});


// --------------------------------------------------
// Bottom dock
// --------------------------------------------------
//
// One dock that is navigation, upload progress, selection actions or the
// result of the last upload. syncDock() draws it from the current state.

let dockNotice = null; // null | "done" | "failed"
let dockResetTimer = null;

function setDock(state, status) {
    dock.className = `bottom-dock is-${state}`;
    if (dockStatus.textContent !== status) dockStatus.textContent = status;
}

function syncDock() {
    if (selectedFiles.size > 0) return setDock("selecting", `${selectedFiles.size} selected`);

    if (upload) {
        const { percent, speed, left } = uploadProgress();
        dock.style.setProperty("--upload-progress", percent / 100);
        if (left <= 0) return setDock("uploading", "Saving…");
        return setDock("uploading", speed > 0
            ? `${percent}% · ${formatSize(speed)}/s · ${formatDuration(left / speed)} left`
            : `${percent}%`);
    }

    if (dockNotice === "failed") return setDock("failed", `${failedFiles.length} ${failedFiles.length === 1 ? "file" : "files"} not sent`);
    if (dockNotice === "done") return setDock("done", "Uploaded");
    setDock("nav", "");
}

function showDockDone() {
    dockNotice = "done";
    actionFeedback("done");

    clearTimeout(dockResetTimer);
    dockResetTimer = setTimeout(() => {
        if (dockNotice !== "done") return;
        dockNotice = null;
        syncDock();
    }, 1400);
}

dock.addEventListener("click", (e) => {
    const action = e.target.closest("[data-dock-action]")?.dataset.dockAction;

    if (action === "home") {
        window.scrollTo({ top: 0, behavior: "smooth" });
    } else if (action === "gallery") {
        galleryHeading.parentElement.scrollIntoView({ behavior: "smooth", block: "start" });
    } else if (action === "upload") {
        fileInput.click();
    } else if (action === "cancel") {
        clearSelection();
    } else if (action === "download") {
        actionFeedback("download");
        downloadSelected();
    } else if (action === "retry") {
        // Keep the names from the first attempt, so nothing is saved twice.
        uploadFiles(failedFiles.map(({ file, name }) => file.name === name ? file : new File([file], name, { type: file.type })));
    } else if (action === "dismiss") {
        failedFiles = [];
        dockNotice = null;
        syncDock();
    }
});



// --------------------------------------------------
// Tactile / audio feedback
// --------------------------------------------------

const FEEDBACK_TONES = { download: 620, done: 760, reset: 350, select: 460 };
let audioContext = null;

function actionFeedback(type) {
    if (navigator.vibrate) navigator.vibrate(type === "download" ? [8, 24, 10] : type === "done" ? [10, 28, 12] : 6);

    try {
        audioContext ||= new (window.AudioContext || window.webkitAudioContext)();
        const now = audioContext.currentTime;
        const oscillator = audioContext.createOscillator();
        const gain = audioContext.createGain();

        oscillator.type = "sine";
        oscillator.frequency.value = FEEDBACK_TONES[type] || 460;
        gain.gain.setValueAtTime(0.0001, now);
        gain.gain.exponentialRampToValueAtTime(0.035, now + 0.008);
        gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.075);
        oscillator.connect(gain).connect(audioContext.destination);
        oscillator.start();
        oscillator.stop(now + 0.08);
    } catch (_) { /* Audio is a progressive enhancement. */ }
}


// --------------------------------------------------
// Gallery options: sort and tile density
// --------------------------------------------------

function setOptionsMenuOpen(open) {
    optionsMenu.classList.toggle("open", open);
    optionsMenu.setAttribute("aria-hidden", String(!open));
    optionsButton.setAttribute("aria-expanded", String(open));
}

optionsButton.addEventListener("click", (e) => {
    e.stopPropagation();
    setOptionsMenuOpen(!optionsMenu.classList.contains("open"));
});

optionsMenu.addEventListener("click", (e) => {
    const sortButton = e.target.closest("[data-sort]");
    const layoutButton = e.target.closest("[data-layout]");

    if (sortButton) {
        activeSort = sortButton.dataset.sort;
        galleryHeading.textContent = SORT_HEADINGS[activeSort];
        optionsMenu.querySelectorAll("[data-sort]").forEach((b) => b.classList.toggle("active", b === sortButton));
        getFiles();
    }

    if (layoutButton) {
        galleryContainer.classList.toggle("compact", layoutButton.dataset.layout === "compact");
        optionsMenu.querySelectorAll("[data-layout]").forEach((b) => b.classList.toggle("active", b === layoutButton));
    }
});

document.addEventListener("click", (e) => {
    if (!e.target.closest(".options-menu") && !e.target.closest("#optionsButton")) setOptionsMenuOpen(false);
});


// --------------------------------------------------
// Liquid Glass
// --------------------------------------------------

// Light follows the finger on glass controls.
document.addEventListener("pointerdown", (e) => {
    const glass = e.target.closest?.("a.glass, button.glass, .dock-bar");
    if (!glass) return;
    const box = glass.getBoundingClientRect();
    glass.style.setProperty("--glow-x", `${e.clientX - box.left}px`);
    glass.style.setProperty("--glow-y", `${e.clientY - box.top}px`);
    glass.classList.add("pressed");
});

for (const type of ["pointerup", "pointercancel"]) {
    document.addEventListener(type, () => document.querySelector(".glass.pressed")?.classList.remove("pressed"));
}

// Edge refraction. Each glass element gets a displacement map of its own shape
// that bends what is behind it near the rim, like a thick lens. Only Chromium
// can run an SVG filter on a backdrop; other browsers keep the CSS glass.
const LENS_EDGE = 22; // px of rim that bends light
const LENS_POWER = 90; // strongest shift, in px

const canRefract = /\bChrome\/\d/.test(navigator.userAgent)
    && !matchMedia("(prefers-reduced-transparency: reduce), (prefers-contrast: more)").matches;

function lensMap(width, height, radius) {
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext("2d");
    const image = context.createImageData(width, height);

    for (let y = 0, i = 0; y < height; y++) {
        for (let x = 0; x < width; x++, i += 4) {
            // Offset from the centre, and from the nearest corner's centre.
            const px = x + .5 - width / 2, py = y + .5 - height / 2;
            const cx = Math.abs(px) - (width / 2 - radius), cy = Math.abs(py) - (height / 2 - radius);
            const corner = cx > 0 && cy > 0;
            const reach = corner ? Math.hypot(cx, cy) : Math.max(cx, cy);
            const depth = Math.min(1, Math.max(0, (radius - reach) / LENS_EDGE)); // 0 at the rim

            // A rounded rim: bends hardest at the edge and is flat inside.
            const bend = 1 - Math.sqrt(1 - (1 - depth) ** 2);
            const nx = corner ? cx / reach : cx > cy ? 1 : 0;
            const ny = corner ? cy / reach : cx > cy ? 0 : 1;

            image.data[i] = 128 - Math.sign(px) * nx * bend * 127;
            image.data[i + 1] = 128 - Math.sign(py) * ny * bend * 127;
            image.data[i + 2] = 128;
            image.data[i + 3] = 255;
        }
    }
    context.putImageData(image, 0, 0);
    return canvas.toDataURL();
}

function setUpRefraction() {
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.setAttribute("aria-hidden", "true");
    svg.style.cssText = "position:absolute;width:0;height:0";
    document.body.append(svg);

    const elements = [...document.querySelectorAll(".glass")];
    const timers = new Map();
    let builds = 0;
    let active = true;

    async function build(element, width, height) {
        const radius = Math.min(parseFloat(getComputedStyle(element).borderTopLeftRadius) || 0, width / 2, height / 2);
        const map = lensMap(width, height, radius);

        // Decode first: a filter with a half-loaded map would flash.
        const image = new Image();
        image.src = map;
        await image.decode();
        if (!active || element.offsetWidth !== width || element.offsetHeight !== height) return;

        const id = `lens-${++builds}`; // a new id makes the browser pick up the new filter
        const size = `x="0" y="0" width="${width}" height="${height}"`;
        const holder = document.createElementNS("http://www.w3.org/2000/svg", "g");
        holder.innerHTML = `<filter id="${id}" filterUnits="userSpaceOnUse" color-interpolation-filters="sRGB" ${size}><feImage href="${map}" ${size} preserveAspectRatio="none" result="map"/><feDisplacementMap in="SourceGraphic" in2="map" scale="${LENS_POWER}" xChannelSelector="R" yChannelSelector="G"/></filter>`;
        svg.append(holder);
        element.style.backdropFilter = `url(#${id}) blur(4px) var(--glass-tone)`;
        element.lens?.remove();
        element.lens = holder;
    }

    // While an element is changing size it uses the plain CSS glass.
    const observer = new ResizeObserver((entries) => {
        for (const { target } of entries) {
            const { offsetWidth: width, offsetHeight: height } = target;
            target.style.backdropFilter = "";
            clearTimeout(timers.get(target));
            if (width && height) timers.set(target, setTimeout(() => build(target, width, height).catch(() => {}), 120));
        }
    });
    elements.forEach((element) => observer.observe(element));

    // Bending light costs GPU time. If scrolling drops frames on this phone,
    // go back to the plain glass.
    let frames = 0, slow = 0, last = 0;
    function measure(now) {
        if (last && now - last < 250) {
            frames++;
            if (now - last > 34) slow++;
        }
        last = now;
        if (frames < 60) return void (measuring = requestAnimationFrame(measure));
        if (slow > 15) {
            active = false;
            observer.disconnect();
            timers.forEach(clearTimeout);
            elements.forEach((element) => { element.style.backdropFilter = ""; });
            svg.remove();
        }
    }
    let measuring = null;
    window.addEventListener("scroll", () => { measuring ??= requestAnimationFrame(measure); }, { passive: true, once: true });
}

if (canRefract) setUpRefraction();


// --------------------------------------------------
// SSE
// --------------------------------------------------

function connectSSE() {
    disconnectSSE();

    eventSource = new EventSource("/events");

    eventSource.onmessage = (event) => {
        if (JSON.parse(event.data).type === "file-uploaded") scheduleRefresh();
    };

    eventSource.onerror = () => {
        disconnectSSE();
        setTimeout(() => { if (!document.hidden && !eventSource) connectSSE(); }, 3000);
    };
}

function disconnectSSE() {
    if (!eventSource) return;
    eventSource.close();
    eventSource = null;
}

// Drop the connection while the tab is hidden; catch up when it returns.
document.addEventListener("visibilitychange", () => {
    if (document.hidden) {
        disconnectSSE();
    } else {
        getFiles();
        connectSSE();
    }
});


// --------------------------------------------------
// Initial load
// --------------------------------------------------

getFiles();
connectSSE();
