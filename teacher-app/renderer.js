const io = require('socket.io-client');
const axios = require('axios');
const fs = require('fs');
const path = require('path');
const { ipcRenderer, desktopCapturer, screen } = require('electron');
const nodeCrypto = require('crypto');
const Peer = require('simple-peer');
const ffmpeg = require('fluent-ffmpeg');
const ffmpegStatic = require('ffmpeg-static');

let screenshot = null;
try {
    screenshot = require('screenshot-desktop');
} catch (error) {
    console.warn('screenshot-desktop failed to load:', error.message);
}

// Set ffmpeg path for MediaConverter. When the app is packaged the path
// returned by `ffmpeg-static` lives inside `app.asar`, which cannot be
// executed. electron-builder mirrors `asarUnpack` entries to
// `app.asar.unpacked`, so swap the segment when needed.
const resolvedFfmpegPath = ffmpegStatic && typeof ffmpegStatic === 'string'
    ? ffmpegStatic.replace(`${path.sep}app.asar${path.sep}`, `${path.sep}app.asar.unpacked${path.sep}`)
    : ffmpegStatic;
ffmpeg.setFfmpegPath(resolvedFfmpegPath);

// ===== STATE =====
let socket = null;
let serverUrl = 'http://localhost:3001';
let teacherName = '';
let embeddedServerRunning = false;
let teacherSocketHadConnection = false;

// Helper: Get local network IP address
function getLocalIPAddress() {
    const interfaces = require('os').networkInterfaces();
    for (const name of Object.keys(interfaces)) {
        for (const iface of interfaces[name]) {
            // Skip internal and non-IPv4 addresses
            if (iface.family === 'IPv4' && !iface.internal) {
                return iface.address;
            }
        }
    }
    return 'localhost';
}

// Initialize default server URL
function initializeServerUrl() {
    const savedUrl = localStorage.getItem('serverUrl');
    const isLoopbackUrl = (value) => /^(https?:\/\/)?(localhost|127\.0\.0\.1|::1)(:\d+)?/i.test(String(value || '').trim());

    if (savedUrl && !isLoopbackUrl(savedUrl)) {
        serverUrl = savedUrl;
        serverAddressInput.value = savedUrl;
        return;
    }

    // The teacher app embeds its own ProDesk server, so the teacher UI itself
    // talks to localhost. Other PCs on the LAN connect to the teacher PC's
    // IP — that part is shown in `renderEmbeddedServerNotice` below.
    const port = 3001;
    const defaultUrl = `http://localhost:${port}`;
    serverUrl = defaultUrl;
    serverAddressInput.value = defaultUrl;
}

// The teacher app embeds the ProDesk server locally, so its OWN API/report
// requests must hit localhost — never the LAN IP. `serverUrl` can be a LAN IP
// (shared with the student app via the same localStorage key, and used so other
// PCs can connect), and the host's own firewall often blocks inbound to that IP
// on port 3001 — which makes a fetch to it hang forever ("Loading..." stuck).
function getEmbeddedApiBase() {
    let port = 3001;
    try {
        const raw = String(serverUrl || '').trim();
        const parsed = new URL(raw.includes('://') ? raw : `http://${raw}`);
        if (parsed.port) {
            port = parsed.port;
        }
    } catch (_) {
        // keep default port
    }
    return `http://localhost:${port}`;
}

async function renderEmbeddedServerNotice() {
    const notice = document.getElementById('embeddedServerNotice');
    const addressesEl = document.getElementById('embeddedServerAddresses');
    const portEl = document.getElementById('embeddedServerPort');
    if (!notice || !addressesEl || !portEl) {
        return;
    }
    try {
        const info = await ipcRenderer.invoke('embedded-server-info');
        embeddedServerRunning = Boolean(info && info.running);
        if (!info || !info.running) {
            notice.style.display = 'none';
            return;
        }

        const port = info.port || 3001;
        portEl.textContent = String(port);

        const addresses = Array.isArray(info.addresses) ? info.addresses : [];
        const fallback = addresses.length === 0 ? [{ name: 'local', address: 'localhost' }] : addresses;
        addressesEl.innerHTML = fallback.map((entry) => {
            const label = `http://${entry.address}:${port}`;
            return `
                <span style="display:inline-flex;align-items:center;gap:8px;padding:6px 12px;border-radius:999px;background:rgba(255,255,255,.08);border:1px solid rgba(255,255,255,.12);font-family:ui-monospace,Menlo,Consolas,monospace;font-size:12.5px;color:#f0fdf4;">
                    <i class="fa-solid fa-network-wired" style="color:#86efac;font-size:11px;"></i>
                    ${label}
                </span>
            `;
        }).join('');

        notice.style.display = 'block';
    } catch (_e) {
        embeddedServerRunning = false;
        notice.style.display = 'none';
    }
}

function closeTeacherSocket() {
    if (!socket) {
        return;
    }

    try {
        socket.removeAllListeners();
        if (socket.io) {
            socket.io.removeAllListeners();
            socket.io.opts.reconnection = false;
        }
        socket.close();
    } catch (_error) {
        try {
            socket.disconnect();
        } catch (_disconnectError) {
            // Ignore cleanup failures.
        }
    }

    socket = null;
}

async function resolveTeacherSocketUrl() {
    try {
        const info = await ipcRenderer.invoke('embedded-server-info');
        embeddedServerRunning = Boolean(info && info.running);
        if (embeddedServerRunning) {
            const port = info.port || 3001;
            return `http://127.0.0.1:${port}`;
        }
    } catch (_error) {
        embeddedServerRunning = false;
    }

    const entered = serverAddressInput
        ? serverAddressInput.value.trim()
        : serverUrl.trim();

    return entered || serverUrl.trim() || 'http://localhost:3001';
}
let connectedStudents = new Map();
let currentView = 'dashboard';
let activePreviewStudentId = null;
// ---- Enlarged-preview quality state ----
// A frame counts as "sharp" once its capture width reaches the detail tier (~1920);
// thumb frames are ~640 and look blurry when upscaled to full screen.
const PREVIEW_SHARP_MIN_WIDTH = 1000;
// If no sharp JPEG / WebRTC frame has arrived this long after opening, show whatever we
// have rather than an indefinite "connecting" state.
const PREVIEW_WARMUP_MAX_MS = 2000;
let previewAwaitingSharp = false;   // true from open until the first sharp/WebRTC frame
let previewOpenedAt = 0;
let previewVideoLive = false;       // true only once the WebRTC <video> has painted a frame
let previewRevealTimer = null;      // safety timer so the video is never stuck invisible
let controlModeEnabled = false;
let inputLockedStudentId = null;
let lastMouseMoveSentAt = 0;
let sharedMaterials = new Map();
let examPolicyActive = false;
let examSessionId = null;
let examFiveMinuteWarningTriggered = false;
let chatMessages = [];
let selectedChatRecipients = new Set();
// Chat target modes (WhatsApp-style): 'all' (broadcast), 'individual' (one student),
// 'multiple' (group with checkboxes).
let chatMode = 'all';
let activeChatStudentId = null;
let activeChatStudentName = null;
let teacherChatPendingAttachment = null;
let teacherChatAttachmentUploading = false;
let teacherChatVoiceRecorder = null;
let teacherChatVoiceStream = null;
let teacherChatVoiceChunks = [];
let teacherChatVoiceRecording = false;
let teacherChatVoiceRecordingStartedAt = 0;
let teacherChatVoiceRecordingTimer = null;
let teacherChatVoiceDiscardResult = false;
let activeMouseButton = null;
let mouseReleaseSafetyTimer = null;
const pressedKeys = new Set();
let mouseControlEnabled = true;
let keyboardControlEnabled = true;

// Recording State
const DEFAULT_RECORDING_EXPORT_FPS = 15;
const SETTINGS_RECORDING_FPS_KEY = 'prodeskRecordingFps';
const SETTINGS_RECORDING_DIR_KEY = 'prodeskRecordingDir';
const SETTINGS_ACTIVITY_POLL_KEY = 'prodeskActivityPollSec';
const SETTINGS_TOASTS_KEY = 'prodeskToastsEnabled';

function getRecordingExportFps() {
    try {
        const raw = localStorage.getItem(SETTINGS_RECORDING_FPS_KEY);
        const fps = parseInt(raw, 10);
        if (fps === 10 || fps === 15 || fps === 24) {
            return fps;
        }
    } catch (_error) {
        // Ignore.
    }
    return DEFAULT_RECORDING_EXPORT_FPS;
}

function getRecordingOutputDirectory() {
    try {
        const custom = String(localStorage.getItem(SETTINGS_RECORDING_DIR_KEY) || '').trim();
        if (custom && fs.existsSync(custom)) {
            return custom;
        }
    } catch (_error) {
        // Ignore.
    }
    return path.join(require('os').homedir(), 'Downloads');
}

function areToastNotificationsEnabled() {
    return readExamTogglePreference(SETTINGS_TOASTS_KEY, true);
}
let isRecording = false;
let recordingSession = null;
let recordingSamplerTimer = null;
let recordingStatusTimer = null;

// WebRTC State
let activePeer = null;
let teacherScreenShareActive = false;
let teacherScreenShareHasFrame = false;
let teacherScreenShareInterval = null;
let teacherScreenShareCaptureInProgress = false;
let teacherScreenShareFailureCount = 0;
let teacherScreenShareStartTimer = null;
let teacherScreenShareWidth = 1280;
let teacherScreenShareHeight = 720;
let teacherScreenShareDisplayId = null;
let previewFrameRequestTimer = null;
let teacherServerFallbackAttempted = false;

const teacherNotifyEntries = [];
let teacherNotifyUnread = 0;
let teacherNotifyPanelOpen = false;
const TEACHER_NOTIFY_MAX = 120;
const TEACHER_NOTIFY_DEDUPE_MS = 1600;
const teacherNotifyDedupe = new Map();

function showNotification(msg, variant = 'default') {
    if (!areToastNotificationsEnabled()) {
        return;
    }
    const notification = document.createElement('div');
    notification.style.position = 'fixed';
    notification.style.bottom = '20px';
    notification.style.right = '20px';
    notification.style.color = '#fff';
    notification.style.padding = '12px 18px';
    notification.style.borderRadius = '12px';
    notification.style.boxShadow = '0 8px 28px rgba(0,0,0,.35)';
    notification.style.zIndex = '9999';
    notification.style.fontSize = '13px';
    notification.style.fontWeight = '600';
    notification.style.maxWidth = 'min(420px, calc(100vw - 40px))';
    notification.style.lineHeight = '1.45';
    const gradients = {
        default: 'linear-gradient(135deg, #3b82f6, #6366f1)',
        success: 'linear-gradient(135deg, #15803d, #22c55e)',
        danger: 'linear-gradient(135deg, #b91c1c, #ef4444)',
        warning: 'linear-gradient(135deg, #a16207, #eab308)',
        neutral: 'linear-gradient(135deg, #374151, #4b5563)'
    };
    notification.style.background = gradients[variant] || gradients.default;
    notification.textContent = msg;
    document.body.appendChild(notification);
    setTimeout(() => {
        notification.style.opacity = '0';
        notification.style.transition = 'opacity 0.5s ease';
        setTimeout(() => notification.remove(), 500);
    }, 3200);
}

// Lightweight activity log for the teacher app. The teacher dashboard
// doesn't render a visible log panel today, so we route entries to the
// DevTools console. Defining this prevents ReferenceErrors throughout
// the renderer that previously aborted critical code paths (e.g. screen
// share startup, chat send, exam URL block updates).
function addLog(message) {
    try {
        const timestamp = new Date().toLocaleTimeString();
        console.log(`[LOG ${timestamp}] ${message}`);
    } catch (_error) {
        // Defensive: never let logging break callers.
    }
}

// "Name (Workstation)" — but collapse to just the name when the two are identical
// (e.g. a PC named DESKTOP-J3BSD4Q logging in as DESKTOP-J3BSD4Q) so it isn't shown twice.
function formatStudentLabel(ws) {
    if (!ws) return 'Student';
    const name = String(ws.student_name || ws.rosterName || 'Student').trim();
    const wsId = String(ws.workstation_id || '').trim();
    if (!wsId || wsId.toLowerCase() === name.toLowerCase()) {
        return name;
    }
    return `${name} (${wsId})`;
}

function getRecordingTargetStudentId() {
    const select = document.getElementById('recordStudentSelect');
    if (select && select.value) {
        return select.value;
    }
    return activePreviewStudentId || null;
}

function getRecordingFrameDataUrl(studentId) {
    if (!studentId) {
        return null;
    }

    const workstation = connectedStudents.get(studentId);
    if (workstation && workstation.latestFrame && workstation.latestFrame.startsWith('data:image')) {
        return workstation.latestFrame;
    }

    if (activePreviewStudentId === studentId && previewImage && previewImage.src && previewImage.src.startsWith('data:image')) {
        return previewImage.src;
    }

    return null;
}

function syncRecordStudentDropdown() {
    const select = document.getElementById('recordStudentSelect');
    const dashboardRecordBtn = document.getElementById('dashboardRecordBtn');
    if (!select) {
        return;
    }

    const previousValue = select.value;
    const students = Array.from(connectedStudents.values()).sort((a, b) =>
        (a.student_name || '').localeCompare(b.student_name || '')
    );

    select.innerHTML = '<option value="">Select student to record...</option>';
    students.forEach((workstation) => {
        const option = document.createElement('option');
        option.value = workstation.student_id;
        option.textContent = formatStudentLabel(workstation);
        if (!workstation.latestFrame) {
            option.textContent += ' — waiting for screen';
        }
        select.appendChild(option);
    });

    if (previousValue && connectedStudents.has(previousValue)) {
        select.value = previousValue;
    } else if (activePreviewStudentId && connectedStudents.has(activePreviewStudentId)) {
        select.value = activePreviewStudentId;
    }

    select.disabled = isRecording || students.length === 0;

    if (dashboardRecordBtn) {
        dashboardRecordBtn.disabled = students.length === 0 && !isRecording;
    }

    syncRecordingButtonLabels();
}

function syncRecordingButtonLabels() {
    const dashboardRecordBtn = document.getElementById('dashboardRecordBtn');
    const label = isRecording ? 'Stop Recording' : 'Start Recording';
    const icon = isRecording ? 'fa-stop' : 'fa-circle';

    if (dashboardRecordBtn) {
        dashboardRecordBtn.innerHTML = `<i class="fa-solid ${icon}"></i><span>${label}</span>`;
        dashboardRecordBtn.classList.toggle('is-recording', isRecording);
        dashboardRecordBtn.disabled = !isRecording && connectedStudents.size === 0;
    }

    if (recordBtn) {
        recordBtn.innerHTML = `<i class="fa-solid ${icon}"></i> ${label}`;
        recordBtn.style.background = isRecording ? 'var(--red)' : 'var(--s3)';
        recordBtn.style.color = isRecording ? '#fff' : 'var(--muted)';
    }

    if (typeof updateGridRecordButtonLabel === 'function') {
        updateGridRecordButtonLabel();
    }
}

function handleRecordingStudentDisconnected(studentId) {
    if (!isRecording || !recordingSession || recordingSession.studentId !== studentId) {
        return;
    }

    showNotification('Recorded student disconnected. Saving recording...');
    stopRecording();
}

function toggleRecording() {
    if (!isRecording) {
        startRecording();
    } else {
        stopRecording();
    }
}

function clearRecordingTimers() {
    if (recordingSamplerTimer) {
        clearInterval(recordingSamplerTimer);
        recordingSamplerTimer = null;
    }
    if (recordingStatusTimer) {
        clearInterval(recordingStatusTimer);
        recordingStatusTimer = null;
    }
}

function updateRecordingStatusUI() {
    if (!recordingSession) {
        return;
    }

    let studentLabel;
    if (recordingSession.mode === 'grid') {
        studentLabel = `GRID · ${(recordingSession.studentIds || []).length} students`;
    } else {
        const workstation = connectedStudents.get(recordingSession.studentId);
        studentLabel = workstation
            ? formatStudentLabel(workstation)
            : recordingSession.studentId;
    }
    const elapsedSec = Math.max(0, Math.floor((Date.now() - recordingSession.startTime) / 1000));
    const minutes = Math.floor(elapsedSec / 60);
    const seconds = elapsedSec % 60;
    const elapsedLabel = `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
    const statusText = `REC ${studentLabel} · ${elapsedLabel} · ${recordingSession.frameIndex} frames`;

    ['recordingStatus', 'dashboardRecordingStatus'].forEach((id) => {
        const statusEl = document.getElementById(id);
        if (!statusEl) {
            return;
        }
        statusEl.textContent = statusText;
        statusEl.style.display = 'inline-flex';
    });
}

function hideRecordingStatusUI() {
    ['recordingStatus', 'dashboardRecordingStatus'].forEach((id) => {
        const statusEl = document.getElementById(id);
        if (statusEl) {
            statusEl.style.display = 'none';
            statusEl.textContent = '';
        }
    });
}

function emitStudentRecordingMode(active, studentId) {
    const targetId = studentId || (recordingSession && recordingSession.studentId);
    if (!socket || !socket.connected || !targetId) {
        return;
    }

    socket.emit('student-recording-mode', {
        studentId: targetId,
        active: Boolean(active),
        fps: getRecordingExportFps()
    });
}

// Two-tier streaming: ask a student to switch capture profile.
//   thumb  = low-res grid default | detail = sharp single preview/control
//   record = full-res single recording | grid = medium-res grid recording cell
function setStudentCaptureProfile(studentId, profile) {
    if (!socket || !socket.connected || !studentId || !profile) {
        return;
    }
    socket.emit('set-capture-profile', { studentId, profile });
}

function captureRecordingFrameToDisk() {
    if (!isRecording || !recordingSession) {
        return false;
    }

    const src = getRecordingFrameDataUrl(recordingSession.studentId);
    if (!src || !src.startsWith('data:image')) {
        return false;
    }

    const base64Data = src.replace(/^data:image\/\w+;base64,/, '');
    const framePath = path.join(
        recordingSession.tempDir,
        `frame_${String(recordingSession.frameIndex).padStart(6, '0')}.jpg`
    );

    try {
        fs.writeFileSync(framePath, base64Data, 'base64');
        recordingSession.frameIndex += 1;
        updateRecordingStatusUI();
        return true;
    } catch (error) {
        console.error('[RECORDING] Failed to write frame:', error);
        return false;
    }
}

// ===================================================
// GRID RECORDING — record several students' screens
// composited into one grid-layout MP4.
// ===================================================
let gridRecordingSelected = new Set();   // studentIds checked on the cards
const gridFrameImages = new Map();        // studentId -> Image (latest frame)
let gridCanvas = null;

function getGridSelectedIds() {
    return Array.from(gridRecordingSelected).filter(id => connectedStudents.has(id));
}

function updateGridRecordButtonLabel() {
    const btn = document.getElementById('gridRecordBtn');
    if (!btn) return;
    const gridActive = isRecording && recordingSession && recordingSession.mode === 'grid';
    if (gridActive) {
        btn.innerHTML = '<i class="fa-solid fa-stop"></i><span>Stop Grid</span>';
        btn.classList.add('tw-btn-error');
        btn.classList.remove('tw-btn-outline');
        btn.disabled = false;
        return;
    }
    const n = getGridSelectedIds().length;
    btn.innerHTML = `<i class="fa-solid fa-table-cells-large"></i><span>Record Grid${n ? ` (${n})` : ''}</span>`;
    btn.classList.remove('tw-btn-error');
    btn.classList.add('tw-btn-outline');
    // Disabled while a single recording is running, or nothing selected.
    btn.disabled = isRecording || n === 0;

    // "Record All" button — records every connected student in a grid.
    const allBtn = document.getElementById('recordAllBtn');
    if (allBtn) {
        allBtn.innerHTML = '<i class="fa-solid fa-users-rectangle"></i><span>Record All</span>';
        allBtn.disabled = isRecording || connectedStudents.size === 0;
    }
}

function drawImageFit(ctx, img, x, y, w, h) {
    if (!img || !img.complete || !img.naturalWidth) return;
    const ar = img.naturalWidth / img.naturalHeight;
    let dw = w, dh = w / ar;
    if (dh > h) { dh = h; dw = h * ar; }
    ctx.drawImage(img, x + (w - dw) / 2, y + (h - dh) / 2, dw, dh);
}

function captureGridFrameToDisk() {
    if (!isRecording || !recordingSession || recordingSession.mode !== 'grid' || !gridCanvas) {
        return false;
    }
    const { studentIds, cols, cellW, cellH, labelH } = recordingSession;
    const ctx = gridCanvas.getContext('2d');
    ctx.fillStyle = '#0a0e17';
    ctx.fillRect(0, 0, gridCanvas.width, gridCanvas.height);

    studentIds.forEach((id, i) => {
        const col = i % cols;
        const row = Math.floor(i / cols);
        const x = col * cellW;
        const y = row * cellH;
        const imgH = cellH - labelH;

        // Cell border
        ctx.strokeStyle = 'rgba(255,255,255,.08)';
        ctx.strokeRect(x + 0.5, y + 0.5, cellW - 1, cellH - 1);

        const img = gridFrameImages.get(id);
        if (img && img.complete && img.naturalWidth) {
            drawImageFit(ctx, img, x + 2, y + 2, cellW - 4, imgH - 4);
        } else {
            ctx.fillStyle = '#6b7a99';
            ctx.font = '13px Inter, sans-serif';
            ctx.textAlign = 'center';
            ctx.fillText('Waiting for screen…', x + cellW / 2, y + imgH / 2);
            ctx.textAlign = 'left';
        }

        // Label bar
        const ws = connectedStudents.get(id);
        const name = ws ? `${ws.rosterName || ws.student_name || 'Student'} · ${ws.workstation_id || ''}` : id;
        ctx.fillStyle = 'rgba(0,0,0,.55)';
        ctx.fillRect(x, y + cellH - labelH, cellW, labelH);
        ctx.fillStyle = '#e8eeff';
        ctx.font = '600 13px Inter, sans-serif';
        ctx.fillText(name.slice(0, 60), x + 8, y + cellH - 8);
    });

    const dataUrl = gridCanvas.toDataURL('image/jpeg', 0.7);
    const base64Data = dataUrl.replace(/^data:image\/\w+;base64,/, '');
    const framePath = path.join(
        recordingSession.tempDir,
        `frame_${String(recordingSession.frameIndex).padStart(6, '0')}.jpg`
    );
    try {
        fs.writeFileSync(framePath, base64Data, 'base64');
        recordingSession.frameIndex += 1;
        updateRecordingStatusUI();
        return true;
    } catch (error) {
        console.error('[GRID RECORDING] Failed to write frame:', error);
        return false;
    }
}

function startGridRecording(idsOverride) {
    const ids = (Array.isArray(idsOverride) ? idsOverride : getGridSelectedIds())
        .filter(id => connectedStudents.has(id));
    if (ids.length === 0) {
        alert('Select one or more students first — tick the checkbox on each student card you want to record.');
        return;
    }

    // Grid geometry — square-ish layout, 16:9 cells.
    const cols = Math.ceil(Math.sqrt(ids.length));
    const rows = Math.ceil(ids.length / cols);
    const cellW = 480;
    const cellH = 270;
    const labelH = 24;

    gridCanvas = document.createElement('canvas');
    gridCanvas.width = cols * cellW;
    gridCanvas.height = rows * cellH;

    // Prime an Image per student with the latest frame.
    gridFrameImages.clear();
    ids.forEach((id) => {
        const img = new Image();
        const frame = getRecordingFrameDataUrl(id);
        if (frame) img.src = frame;
        gridFrameImages.set(id, img);
    });

    const tempDir = path.join(require('os').tmpdir(), `prodesk-grid-recording-${Date.now()}`);
    fs.mkdirSync(tempDir, { recursive: true });

    recordingSession = {
        mode: 'grid',
        tempDir,
        frameIndex: 0,
        fps: getRecordingExportFps(),
        startTime: Date.now(),
        studentIds: ids,
        cols, rows, cellW, cellH, labelH
    };

    isRecording = true;
    syncRecordingButtonLabels();
    syncRecordStudentDropdown();
    updateGridRecordButtonLabel();

    // Grid cells are small, so use the medium 'grid' profile (not full 1080p)
    // — keeps bandwidth sane even when recording many students at once.
    ids.forEach((id) => {
        setStudentCaptureProfile(id, 'grid');
        if (socket && socket.connected) {
            socket.emit('request-student-screen', { studentId: id });
        }
    });

    const sampleIntervalMs = Math.max(33, Math.round(1000 / recordingSession.fps));
    captureGridFrameToDisk();
    recordingSamplerTimer = setInterval(captureGridFrameToDisk, sampleIntervalMs);
    recordingStatusTimer = setInterval(updateRecordingStatusUI, 1000);

    updateRecordingStatusUI();
    showNotification(`Grid recording ${ids.length} student(s) at ${recordingSession.fps} FPS`);
    addLog(`Grid recording started for ${ids.length} student(s)`);
}

function toggleGridRecording() {
    if (isRecording && recordingSession && recordingSession.mode === 'grid') {
        stopRecording();
    } else if (!isRecording) {
        startGridRecording();
    } else {
        showNotification('Stop the current recording first.');
    }
}

// Record EVERY connected student in one grid video (no need to tick checkboxes).
function toggleGridRecordAll() {
    if (isRecording && recordingSession && recordingSession.mode === 'grid') {
        stopRecording();
    } else if (!isRecording) {
        const ids = Array.from(connectedStudents.keys());
        if (ids.length === 0) {
            alert('No students are connected to record.');
            return;
        }
        startGridRecording(ids);
    } else {
        showNotification('Stop the current recording first.');
    }
}

function startRecording() {
    const studentId = getRecordingTargetStudentId();
    if (!studentId) {
        alert('Select a student from the Record dropdown first.');
        return;
    }

    const workstation = connectedStudents.get(studentId);
    if (!workstation) {
        alert('Selected student is not connected.');
        return;
    }

    const src = getRecordingFrameDataUrl(studentId);
    if (!src) {
        alert('Wait for the selected student\'s live screen feed before recording.');
        return;
    }

    const select = document.getElementById('recordStudentSelect');
    if (select) {
        select.value = studentId;
    }

    const tempDir = path.join(require('os').tmpdir(), `prodesk-recording-${Date.now()}`);
    fs.mkdirSync(tempDir, { recursive: true });

    recordingSession = {
        tempDir,
        frameIndex: 0,
        fps: getRecordingExportFps(),
        startTime: Date.now(),
        studentId
    };

    isRecording = true;
    syncRecordingButtonLabels();
    syncRecordStudentDropdown();

    // Full-res 'record' profile for single full-screen recording.
    setStudentCaptureProfile(studentId, 'record');

    if (socket && socket.connected) {
        socket.emit('request-student-screen', { studentId });
    }

    const recordingFps = recordingSession.fps;
    const sampleIntervalMs = Math.max(33, Math.round(1000 / recordingFps));
    captureRecordingFrameToDisk();
    recordingSamplerTimer = setInterval(() => {
        captureRecordingFrameToDisk();
    }, sampleIntervalMs);

    recordingStatusTimer = setInterval(() => {
        updateRecordingStatusUI();
    }, 1000);

    updateRecordingStatusUI();
    const label = formatStudentLabel(workstation);
    showNotification(`Recording ${label} at ${recordingFps} FPS`);
    addLog(`Recording started for ${label} at ${recordingFps} FPS`);
}

function stopRecording() {
    if (!isRecording) {
        return;
    }

    const isGrid = recordingSession && recordingSession.mode === 'grid';
    isRecording = false;

    if (isGrid) {
        // Drop every recorded student back to the lightweight thumb tier.
        (recordingSession.studentIds || []).forEach((id) => setStudentCaptureProfile(id, 'thumb'));
        gridFrameImages.clear();
        gridCanvas = null;
    } else {
        const sid = recordingSession && recordingSession.studentId;
        // If we're still previewing this student, keep DETAIL; otherwise thumb.
        setStudentCaptureProfile(sid, activePreviewStudentId === sid ? 'detail' : 'thumb');
    }

    clearRecordingTimers();
    syncRecordingButtonLabels();
    syncRecordStudentDropdown();
    updateGridRecordButtonLabel();
    hideRecordingStatusUI();

    const session = recordingSession;
    recordingSession = null;

    if (!session || session.frameIndex === 0) {
        alert('No frames were captured. Keep the student feed live and try again.');
        if (session && fs.existsSync(session.tempDir)) {
            try {
                fs.rmSync(session.tempDir, { recursive: true, force: true });
            } catch (_error) {
                // Ignore cleanup failures.
            }
        }
        return;
    }

    const exportName = isGrid
        ? `grid_${(session.studentIds || []).length}students`
        : (connectedStudents.get(session.studentId)?.student_name || 'Student');
    exportRecordingAsMP4(session, exportName);
}

async function exportRecordingAsMP4(session, studentName) {
    const { tempDir, frameIndex, fps, startTime } = session;

    try {
        if (recordBtn) {
            recordBtn.disabled = true;
            recordBtn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Exporting...';
        }
        const dashboardRecordBtn = document.getElementById('dashboardRecordBtn');
        if (dashboardRecordBtn) {
            dashboardRecordBtn.disabled = true;
            dashboardRecordBtn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Exporting...';
        }

        const timestamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '_');
        const outputDir = getRecordingOutputDirectory();
        const outputPath = path.join(
            outputDir,
            `recording_${studentName}_${timestamp}.mp4`
        );

        if (!fs.existsSync(outputDir)) {
            fs.mkdirSync(outputDir, { recursive: true });
        }

        const wallDurationSec = Math.max(1, (Date.now() - startTime) / 1000);
        const encodedDurationSec = frameIndex / fps;

        await new Promise((resolve, reject) => {
            ffmpeg(path.join(tempDir, 'frame_%06d.jpg'))
                .inputFPS(fps)
                .videoCodec('libx264')
                .outputOptions([
                    '-pix_fmt yuv420p',
                    '-preset medium',
                    '-crf 20',
                    `-r ${fps}`,
                    '-movflags +faststart'
                ])
                .output(outputPath)
                .on('end', () => {
                    try {
                        fs.rmSync(tempDir, { recursive: true, force: true });
                    } catch (err) {
                        console.error('Error cleaning temp files:', err);
                    }
                    resolve();
                })
                .on('error', (err) => {
                    console.error('FFmpeg error:', err);
                    reject(err);
                })
                .run();
        });

        alert(
            `Recording saved successfully!\n\n` +
            `File: ${outputPath}\n\n` +
            `Frames: ${frameIndex}\n` +
            `Playback: ${fps} FPS (~${Math.round(encodedDurationSec)}s video)\n` +
            `Wall time: ~${Math.round(wallDurationSec)}s\n` +
            `Format: MP4 (H.264)`
        );
        showNotification(`Recording saved: ${path.basename(outputPath)} (${fps} FPS)`);
    } catch (error) {
        console.error('Export error:', error);
        alert(`Failed to export recording: ${error.message}`);
        showNotification('Error exporting recording');
    } finally {
        if (recordBtn) {
            recordBtn.disabled = false;
        }
        const dashboardRecordBtn = document.getElementById('dashboardRecordBtn');
        if (dashboardRecordBtn) {
            dashboardRecordBtn.disabled = connectedStudents.size === 0;
        }
        syncRecordingButtonLabels();
    }
}

function normalizeWorkstation(raw) {
    const studentId = raw.student_id || raw.id;
    return {
        student_id: studentId,
        student_name: raw.student_name || raw.name || 'Student',
        workstation_id: raw.workstation_id || raw.pcName || 'Unknown PC',
        status: raw.status || 'offline',
        current_app: raw.current_app || raw.currentActivity || null,
        connected_at: raw.connected_at || raw.connectedAt || new Date().toISOString(),
        mac_addresses: Array.isArray(raw.mac_addresses)
            ? raw.mac_addresses
            : (Array.isArray(raw.macAddresses) ? raw.macAddresses : [])
    };
}

function upsertConnectedStudent(raw) {
    const normalized = normalizeWorkstation(raw);
    const existing = connectedStudents.get(normalized.student_id);

    if (!existing) {
        return normalized;
    }

    return {
        ...existing,
        ...normalized,
        latestFrame: existing.latestFrame || null
    };
}

function syncConnectedStudents(records) {
    const nextStudentIds = new Set();

    (Array.isArray(records) ? records : []).forEach((record) => {
        const merged = upsertConnectedStudent(record);
        connectedStudents.set(merged.student_id, merged);
        nextStudentIds.add(merged.student_id);
    });

    Array.from(connectedStudents.keys()).forEach((studentId) => {
        if (!nextStudentIds.has(studentId)) {
            connectedStudents.delete(studentId);
        }
    });
}

function getScreenElement(studentId) {
    return document.querySelector(`[data-student-id="${studentId}"] .live-screen-image`);
}

function updateLiveFrame(studentId, frame, frameWidth = 0) {
    const isSharp = frameWidth >= PREVIEW_SHARP_MIN_WIDTH;
    const workstation = connectedStudents.get(studentId);
    if (workstation) {
        workstation.latestFrame = frame;
        // Remember the most recent SHARP frame so re-opening a preview shows a crisp image
        // immediately instead of an upscaled thumbnail.
        if (isSharp) {
            workstation.latestSharpFrame = frame;
        }
    }

    // Feed the grid recording's image cache with the freshest frame.
    if (isRecording && recordingSession && recordingSession.mode === 'grid') {
        const gridImg = gridFrameImages.get(studentId);
        if (gridImg && frame && frame.startsWith('data:image')) {
            gridImg.src = frame;
        }
    }

    if (activePreviewStudentId === studentId) {
        clearPreviewFrameRequestTimer();
    }

    const imageElement = getScreenElement(studentId);
    if (imageElement) {
        imageElement.src = frame;
        imageElement.style.display = 'block';
    }

    const placeholderElement = document.querySelector(`[data-student-id="${studentId}"] .screen-placeholder`);
    if (placeholderElement) {
        placeholderElement.style.display = 'none';
    }

    if (activePreviewStudentId === studentId) {
        // While the smooth WebRTC video is actually painting, the JPEG stays hidden — but
        // keep its src updated with fresh sharp frames so a transient stall can fall back to
        // a RECENT image (not a frozen one) instead of going black.
        if (previewVideoLive) {
            if (isSharp) previewImage.src = frame;
            previewImage.style.display = 'none';
            return;
        }

        // Warm-up gate: right after opening, do NOT paint an upscaled low-res thumb (that's
        // the "blurry for a few seconds" bug). Wait for the first sharp (detail-tier) frame,
        // or until the warm-up grace period elapses, before showing live frames.
        if (previewAwaitingSharp) {
            const graceElapsed = (Date.now() - previewOpenedAt) > PREVIEW_WARMUP_MAX_MS;
            if (!isSharp && !graceElapsed) {
                return; // keep the crisp last-frame / "connecting" state; skip the blurry thumb
            }
            previewAwaitingSharp = false;
        }

        previewImage.src = frame;
        previewImage.style.display = 'block';
        previewEmpty.style.display = 'none';
    }
}

function updateMaximizePreviewButton() {
    if (!maximizePreviewBtn) {
        return;
    }
    const isFs = document.fullscreenElement === previewModal;
    maximizePreviewBtn.innerHTML = isFs
        ? '<i class="fa-solid fa-compress"></i> Exit full screen'
        : '<i class="fa-solid fa-expand"></i> Full screen';
}

function openPreview(workstation) {
    activePreviewStudentId = workstation.student_id;
    // Bump this student to the sharp full-res DETAIL tier while it's on screen.
    setStudentCaptureProfile(workstation.student_id, 'detail');
    const recordSelect = document.getElementById('recordStudentSelect');
    if (recordSelect && !isRecording) {
        recordSelect.value = workstation.student_id;
    }
    mouseControlEnabled = true;
    keyboardControlEnabled = true;
    updateInputToggleButtons();
    previewTitle.textContent = formatStudentLabel(workstation);

    // Warm-up gate: from now until the first sharp (detail-tier) JPEG or the WebRTC video
    // arrives, we must NOT display an upscaled low-res thumb (the "blurry for a few seconds"
    // bug). Seed with the last SHARP frame if we have one (instant crisp view on re-open);
    // otherwise show a brief "connecting" state rather than a blurry thumbnail.
    previewAwaitingSharp = true;
    previewOpenedAt = Date.now();
    previewVideoLive = false;
    if (workstation.latestSharpFrame) {
        previewImage.src = workstation.latestSharpFrame;
        previewImage.style.display = 'block';
        previewEmpty.style.display = 'none';
    } else {
        previewImage.src = '';
        previewImage.style.display = 'none';
        previewEmpty.textContent = 'Connecting to live view…';
        previewEmpty.style.display = 'block';
    }

    previewImage.style.width = '100%';
    previewImage.style.height = '100%';
    previewImage.style.maxWidth = '100%';
    previewImage.style.maxHeight = '100%';
    previewImage.style.objectFit = 'contain';

    previewModal.classList.add('active');
    updateMaximizePreviewButton();
    try {
        const req = previewModal.requestFullscreen && previewModal.requestFullscreen();
        if (req && typeof req.then === 'function') {
            req.then(() => updateMaximizePreviewButton()).catch(() => updateMaximizePreviewButton());
        }
    } catch (_e) {
        updateMaximizePreviewButton();
    }
    previewImage.setAttribute('tabindex', '0');
    previewImage.focus();

    requestPreviewFrame(workstation.student_id);

    // Establish the WebRTC peer for this student — carries both the live screen
    // video (smooth ~30fps) and the low-latency control data channel. Until the
    // video arrives, the JPEG 'detail' frames above keep the preview live.
    initWebRTC();
}

async function closePreview() {
    if (isRecording) {
        const stopExport = confirm('Stop recording and export the video now?');
        if (stopExport) {
            stopRecording();
        } else {
            isRecording = false;
            emitStudentRecordingMode(false, recordingSession && recordingSession.studentId);
            clearRecordingTimers();
            recordingSession = null;
            hideRecordingStatusUI();
            syncRecordingButtonLabels();
            syncRecordStudentDropdown();
        }
    }
    releaseActiveMouseButton('close-preview');
    try {
        if (document.fullscreenElement === previewModal) {
            await document.exitFullscreen();
        }
    } catch (_err) {
        /* ignore */
    }
    previewModal.classList.remove('active');
    // Tear down the WebRTC peer + live video (student stops capturing on peer close).
    destroyPeer();
    // Reset the enlarged-preview quality state + reveal timer.
    previewAwaitingSharp = false;
    previewVideoLive = false;
    if (previewRevealTimer) { clearTimeout(previewRevealTimer); previewRevealTimer = null; }
    if (previewVideo) {
        previewVideo.onplaying = null;
        previewVideo.onloadeddata = null;
        previewVideo.onwaiting = null;
        try { previewVideo.srcObject = null; } catch (_) { /* ignore */ }
        previewVideo.style.display = 'none';
        previewVideo.style.opacity = '1';
    }
    // Drop this student back to the lightweight thumb tier (unless still recording it).
    if (activePreviewStudentId && !(isRecording && recordingSession && recordingSession.studentId === activePreviewStudentId)) {
        setStudentCaptureProfile(activePreviewStudentId, 'thumb');
    }
    activePreviewStudentId = null;
    activeMouseButton = null;
    pressedKeys.clear();
    setControlMode(false);
    clearPreviewFrameRequestTimer();
    updateMaximizePreviewButton();
}

function clearPreviewFrameRequestTimer() {
    if (previewFrameRequestTimer) {
        clearInterval(previewFrameRequestTimer);
        previewFrameRequestTimer = null;
    }
}

function requestPreviewFrame(studentId) {
    if (!socket || !socket.connected || !studentId) {
        return;
    }

    clearPreviewFrameRequestTimer();

    const sendRequest = () => {
        if (!socket || !socket.connected || activePreviewStudentId !== studentId) {
            clearPreviewFrameRequestTimer();
            return;
        }

        const currentStudent = connectedStudents.get(studentId);
        if (currentStudent && currentStudent.latestFrame) {
            clearPreviewFrameRequestTimer();
            return;
        }

        socket.emit('request-student-screen', { studentId });
    };

    sendRequest();
    previewFrameRequestTimer = setInterval(sendRequest, 1000);
}

async function togglePreviewFullscreen() {
    try {
        if (!document.fullscreenElement) {
            await previewModal.requestFullscreen();
        } else {
            await document.exitFullscreen();
        }
    } catch (_e) {
        /* ignore */
    }
    updateMaximizePreviewButton();
}

function setControlMode(enabled) {
    if (!enabled) {
        releaseActiveMouseButton('disable-control');
    }

    controlModeEnabled = enabled;

    // Pause/resume the student's own physical mouse & keyboard so their input
    // doesn't fight the teacher's control. Always unlock the student we locked,
    // even if the active preview has since changed.
    if (enabled) {
        if (activePreviewStudentId && socket && socket.connected) {
            inputLockedStudentId = activePreviewStudentId;
            socket.emit('set-input-lock', { studentId: activePreviewStudentId, locked: true });
        }
    } else {
        if (inputLockedStudentId && socket && socket.connected) {
            socket.emit('set-input-lock', { studentId: inputLockedStudentId, locked: false });
        }
        inputLockedStudentId = null;
    }

    controlToggleBtn.innerHTML = enabled ? '<i class="fa-solid fa-stop"></i> Stop Control' : '<i class="fa-solid fa-computer-mouse"></i> Enable Control';
    controlToggleBtn.classList.toggle('active', enabled);
    // While controlling, hide the teacher's OWN cursor over the preview so only the
    // student's real cursor (in the streamed frame) shows — otherwise TWO pointers
    // appear (teacher's local white one + the lagging remote one). A class with
    // !important covers the modal AND every child (img/video/fullscreen), which inline
    // styles on individual elements did not reliably do.
    if (previewModal) previewModal.classList.toggle('controlling', enabled);
    const previewCursor = enabled ? 'none' : 'default';
    if (previewBody) previewBody.style.cursor = previewCursor;
    previewImage.style.cursor = previewCursor;
    if (previewVideo) previewVideo.style.cursor = previewCursor;

    mouseControlBtn.disabled = !enabled;
    keyboardControlBtn.disabled = !enabled;
    if (!enabled) {
        activeMouseButton = null;
        clearMouseReleaseSafetyTimer();
        pressedKeys.clear();
        // NOTE: the WebRTC peer is now owned by the preview lifecycle (open/close),
        // not by control, so the live video keeps flowing whether or not control is
        // on. Commands go over the same peer's data channel (socket fallback if not).
    }

    if (enabled) {
        previewImage.focus();
    }

    updateInputToggleButtons();
}

function initWebRTC() {
    if (!activePreviewStudentId || !socket || !socket.connected) return;

    destroyPeer();

    activePeer = new Peer({
        initiator: true,
        trickle: false
    });

    activePeer.on('signal', data => {
        socket.emit('webrtc-signal', {
            targetId: activePreviewStudentId,
            signal: data
        });
    });

    activePeer.on('connect', () => {
        console.log('WebRTC Data Channel Connected');
    });

    // Live screen video from the student (added on the student side once the peer
    // connects). When it arrives we show smooth ~30fps WebRTC video instead of the
    // JPEG frames, and drop the student's JPEG tier to save bandwidth.
    activePeer.on('stream', (stream) => {
        attachPreviewVideo(stream);
    });

    activePeer.on('error', err => {
        console.error('WebRTC Peer Error:', err);
        detachPreviewVideo();
        destroyPeer();
    });

    activePeer.on('close', () => {
        console.log('WebRTC Peer Closed');
        detachPreviewVideo();
        destroyPeer();
    });
}

// Reveal the WebRTC <video> — but only AFTER it has actually painted a frame, so the
// element's black background never flashes over the JPEG (the "black screen for a moment"
// bug). Idempotent; also used to re-reveal after a transient stall.
function revealPreviewVideo() {
    if (!previewVideo || !previewVideo.srcObject) return;
    if (previewRevealTimer) { clearTimeout(previewRevealTimer); previewRevealTimer = null; }
    previewVideoLive = true;
    previewAwaitingSharp = false;      // WebRTC counts as the sharp source
    previewVideo.style.opacity = '1';
    if (previewImage) previewImage.style.display = 'none';
    if (previewEmpty) previewEmpty.style.display = 'none';
}

// Attach the live WebRTC stream. The video is composited but kept INVISIBLE (opacity:0)
// with the JPEG showing underneath until the first real frame is painted — that's what
// prevents the black flash. `previewVideoLive` stays false until then, so updateLiveFrame
// keeps feeding the JPEG in the meantime.
function attachPreviewVideo(stream) {
    if (!previewVideo) return;
    try {
        previewVideoLive = false;
        previewVideo.srcObject = stream;
        previewVideo.style.display = 'block';
        previewVideo.style.opacity = '0';           // invisible until first painted frame
        // Keep the JPEG visible underneath during the swap (no black gap).
        if (previewImage && previewImage.src && previewModal.classList.contains('active')) {
            previewImage.style.display = 'block';
        }

        // Reveal precisely when a frame is presented for compositing. rVFC is the exact
        // signal; 'playing'/'loadeddata' cover browsers without it and post-stall recovery.
        if (typeof previewVideo.requestVideoFrameCallback === 'function') {
            try { previewVideo.requestVideoFrameCallback(() => revealPreviewVideo()); } catch (_) {}
        }
        previewVideo.onplaying = () => revealPreviewVideo();
        previewVideo.onloadeddata = () => revealPreviewVideo();
        // Transient stall (network hiccup): the decoder can go black. Hide the (black) video
        // and show the last JPEG frame underneath instead; the next 'playing'/frame reveals
        // the video again. We do NOT tear the stream down here — only a real 'ended' does.
        previewVideo.onwaiting = () => {
            previewVideoLive = false;
            previewVideo.style.opacity = '0';
            if (previewImage && previewImage.src && previewModal.classList.contains('active')) {
                previewImage.style.display = 'block';
            }
        };
        // Safety: if no frame callback ever fires, reveal anyway so we're not stuck invisible.
        if (previewRevealTimer) clearTimeout(previewRevealTimer);
        previewRevealTimer = setTimeout(() => revealPreviewVideo(), 3000);

        const playPromise = previewVideo.play();
        if (playPromise && typeof playPromise.catch === 'function') {
            playPromise.catch(() => { /* autoplay muted should be fine */ });
        }

        // If the student STOPS the WebRTC stream (e.g. minimized the app), the track ends —
        // fall back to the live JPEG. We only act on 'ended' (a real stop), NOT 'mute'/
        // 'waiting' (brief hiccups), which are handled above without stranding on JPEG.
        const vtrack = stream.getVideoTracks ? stream.getVideoTracks()[0] : null;
        if (vtrack) {
            vtrack.onended = () => detachPreviewVideo();
        }
        // NOTE: the JPEG 'detail' stream keeps running underneath (hidden) as an instant
        // fallback and because screen recording records the JPEG frames, not this video.
    } catch (e) {
        console.warn('Could not attach preview video:', e);
    }
}

// Fall back to the JPEG image (e.g. WebRTC failed / closed while still previewing).
function detachPreviewVideo() {
    if (previewRevealTimer) { clearTimeout(previewRevealTimer); previewRevealTimer = null; }
    previewVideoLive = false;
    if (previewVideo) {
        previewVideo.onplaying = null;
        previewVideo.onloadeddata = null;
        previewVideo.onwaiting = null;
        try { previewVideo.srcObject = null; } catch (_) { /* ignore */ }
        previewVideo.style.display = 'none';
        previewVideo.style.opacity = '1';
    }
    if (activePreviewStudentId && previewModal.classList.contains('active') && previewImage && previewImage.src) {
        previewImage.style.display = 'block';
    }
}

function destroyPeer() {
    if (activePeer) {
        activePeer.destroy();
        activePeer = null;
    }
}

function emitRemoteControl(command, params) {
    if (!activePreviewStudentId) return;

    const data = {
        studentId: activePreviewStudentId,
        command,
        params
    };

    // Try sending via WebRTC data channel first if available and connected
    if (activePeer && activePeer.connected) {
        try {
            activePeer.send(JSON.stringify(data));
            return;
        } catch (e) {
            console.warn('Failed to send via WebRTC, falling back to Socket.io', e);
        }
    }

    // Fallback to Socket.io
    if (socket && socket.connected) {
        socket.emit('remote-control', data);
    }
}

function updateInputToggleButtons() {
    mouseControlBtn.textContent = `Mouse: ${mouseControlEnabled ? 'On' : 'Off'}`;
    mouseControlBtn.classList.toggle('active', mouseControlEnabled && controlModeEnabled);

    keyboardControlBtn.textContent = `Keyboard: ${keyboardControlEnabled ? 'On' : 'Off'}`;
    keyboardControlBtn.classList.toggle('active', keyboardControlEnabled && controlModeEnabled);
}

function toggleControlMode() {
    if (!activePreviewStudentId || !socket || !socket.connected) {
        return;
    }

    setControlMode(!controlModeEnabled);
}

function getNormalizedPreviewPoint(event) {
    // Map against whichever surface is actually showing — the WebRTC <video> when
    // live video is on, otherwise the JPEG <img>. (When video is active the img is
    // hidden, so its rect/dimensions are zero and must not be used.)
    const videoActive = previewVideo && previewVideo.style.display !== 'none' && previewVideo.srcObject;
    const surface = videoActive ? previewVideo : previewImage;
    const srcW = videoActive ? previewVideo.videoWidth : previewImage.naturalWidth;
    const srcH = videoActive ? previewVideo.videoHeight : previewImage.naturalHeight;

    if (!srcW || !srcH) {
        return null;
    }

    const rect = surface.getBoundingClientRect();
    const sourceAspect = srcW / srcH;
    const targetAspect = rect.width / rect.height;

    let renderWidth = rect.width;
    let renderHeight = rect.height;
    let offsetX = 0;
    let offsetY = 0;

    if (sourceAspect > targetAspect) {
        renderHeight = rect.width / sourceAspect;
        offsetY = (rect.height - renderHeight) / 2;
    } else {
        renderWidth = rect.height * sourceAspect;
        offsetX = (rect.width - renderWidth) / 2;
    }

    const x = event.clientX - rect.left - offsetX;
    const y = event.clientY - rect.top - offsetY;

    if (x < 0 || y < 0 || x > renderWidth || y > renderHeight) {
        return null;
    }

    return {
        x: Math.min(1, Math.max(0, x / renderWidth)),
        y: Math.min(1, Math.max(0, y / renderHeight))
    };
}

function mapKeyboardEventToRobot(event) {
    const keyMap = {
        Escape: 'escape',
        Enter: 'enter',
        Backspace: 'backspace',
        Tab: 'tab',
        Delete: 'delete',
        ArrowUp: 'up',
        ArrowDown: 'down',
        ArrowLeft: 'left',
        ArrowRight: 'right',
        Home: 'home',
        End: 'end',
        PageUp: 'pageup',
        PageDown: 'pagedown',
        ' ': 'space'
    };

    let key = keyMap[event.key] || null;
    if (!key && event.key.length === 1) {
        key = event.key.toLowerCase();
    }

    if (!key) {
        return null;
    }

    const modifier = [];
    if (event.ctrlKey) modifier.push('control');
    if (event.altKey) modifier.push('alt');
    if (event.shiftKey) modifier.push('shift');
    if (event.metaKey) modifier.push('command');

    return { key, code: event.code, modifier };
}

function getMouseButtonName(buttonIndex) {
    if (buttonIndex === 2) return 'right';
    if (buttonIndex === 1) return 'middle';
    return 'left';
}

function clearMouseReleaseSafetyTimer() {
    if (!mouseReleaseSafetyTimer) {
        return;
    }

    clearTimeout(mouseReleaseSafetyTimer);
    mouseReleaseSafetyTimer = null;
}

function releaseActiveMouseButton(reason) {
    if (!activeMouseButton || !activePreviewStudentId) {
        clearMouseReleaseSafetyTimer();
        activeMouseButton = null;
        return;
    }

    emitRemoteControl('mouse-toggle', { button: activeMouseButton, down: false, reason });
    activeMouseButton = null;
    clearMouseReleaseSafetyTimer();
}

function updateTeacherScreenShareButton() {
    if (!teacherScreenShareBtn) {
        return;
    }

    const connected = Boolean(socket && socket.connected);
    teacherScreenShareBtn.disabled = !connected;
    teacherScreenShareBtn.classList.toggle('active', teacherScreenShareActive);
    teacherScreenShareBtn.innerHTML = teacherScreenShareActive
        ? '<i class="fa-solid fa-stop"></i><span>Stop Share</span>'
        : '<i class="fa-solid fa-display"></i><span>Share Screen</span>';
}

async function resolveTeacherScreenShareDimensions() {
    try {
        const screenSize = await ipcRenderer.invoke('get-screen-size');
        if (screenSize && screenSize.width && screenSize.height) {
            const aspectRatio = screenSize.width / screenSize.height;
            // Ultimate quality: share at the teacher's native PHYSICAL resolution
            // (logical size x scaleFactor), capped at Full HD width so 4K displays
            // don't overwhelm the LAN. Gives crisp, readable text.
            const physicalWidth = Math.round(screenSize.width * (screenSize.scaleFactor || 1));
            teacherScreenShareWidth = Math.min(physicalWidth || screenSize.width, 1920);
            teacherScreenShareHeight = Math.max(360, Math.round(teacherScreenShareWidth / aspectRatio));
            teacherScreenShareDisplayId = screenSize.displayId || null;
            return;
        }

        if (!screen || typeof screen.getPrimaryDisplay !== 'function') {
            teacherScreenShareDisplayId = null;
            return;
        }

        const primaryDisplay = screen.getPrimaryDisplay();
        if (!primaryDisplay || !primaryDisplay.size || !primaryDisplay.size.width || !primaryDisplay.size.height) {
            teacherScreenShareDisplayId = null;
            return;
        }

        const aspectRatio = primaryDisplay.size.width / primaryDisplay.size.height;
        const physicalWidth = Math.round(primaryDisplay.size.width * (primaryDisplay.scaleFactor || 1));
        teacherScreenShareWidth = Math.min(physicalWidth || primaryDisplay.size.width, 1920);
        teacherScreenShareHeight = Math.max(360, Math.round(teacherScreenShareWidth / aspectRatio));
        teacherScreenShareDisplayId = String(primaryDisplay.id);
    } catch (error) {
        teacherScreenShareDisplayId = null;
        console.warn('[SCREEN SHARE] Could not resolve teacher display dimensions:', error.message);
    }
}

async function captureTeacherScreenFrameViaMain() {
    try {
        const result = await ipcRenderer.invoke('capture-teacher-screen-frame', {
            width: teacherScreenShareWidth,
            height: teacherScreenShareHeight,
            displayId: teacherScreenShareDisplayId,
            quality: 95
        });

        if (result && result.success && result.dataUrl) {
            return result.dataUrl;
        }

        if (result && result.error) {
            console.warn('[SCREEN SHARE] Main-process capture reported error:', result.error);
        }
    } catch (error) {
        console.warn('[SCREEN SHARE] Main-process capture invocation failed:', error.message);
    }

    return null;
}

async function captureTeacherScreenFrameAsBase64() {
    // Prefer main-process desktopCapturer (works on Electron 17+ where
    // renderer-side desktopCapturer is not available).
    const fromMain = await captureTeacherScreenFrameViaMain();
    if (fromMain) {
        return fromMain;
    }

    if (desktopCapturer && typeof desktopCapturer.getSources === 'function') {
        try {
            const sources = await desktopCapturer.getSources({
                types: ['screen'],
                thumbnailSize: {
                    width: teacherScreenShareWidth,
                    height: teacherScreenShareHeight
                }
            });

            let source = null;
            if (teacherScreenShareDisplayId) {
                source = sources.find((candidate) => String(candidate.display_id || '') === String(teacherScreenShareDisplayId));
            }

            if (!source && sources.length > 0) {
                source = sources[0];
            }

            if (source && source.thumbnail && !source.thumbnail.isEmpty()) {
                return `data:image/jpeg;base64,${source.thumbnail.toJPEG(95).toString('base64')}`;
            }
        } catch (error) {
            console.warn('[SCREEN SHARE] Renderer capture failed:', error.message);
        }
    }

    if (screenshot) {
        try {
            const img = await screenshot({
                format: 'jpg',
                quality: 95
            });

            return `data:image/jpeg;base64,${img.toString('base64')}`;
        } catch (error) {
            console.warn('[SCREEN SHARE] screenshot-desktop capture failed:', error.message);
        }
    }

    throw new Error('Unable to capture the teacher screen');
}

// desktopCapturer / screenshot frames don't include the OS mouse cursor, so we send
// the teacher's cursor position (normalized 0..1 on the shared display) and the student
// overlays a pointer on top of the frame.
function getTeacherCursorNormalized() {
    try {
        if (!screen || typeof screen.getCursorScreenPoint !== 'function') {
            return null;
        }
        const pt = screen.getCursorScreenPoint();
        let display = null;
        if (teacherScreenShareDisplayId && typeof screen.getAllDisplays === 'function') {
            display = screen.getAllDisplays().find((d) => String(d.id) === String(teacherScreenShareDisplayId));
        }
        if (!display && typeof screen.getDisplayNearestPoint === 'function') {
            display = screen.getDisplayNearestPoint(pt);
        }
        if (!display && typeof screen.getPrimaryDisplay === 'function') {
            display = screen.getPrimaryDisplay();
        }
        if (!display || !display.bounds || !display.bounds.width || !display.bounds.height) {
            return null;
        }
        const b = display.bounds;
        const x = (pt.x - b.x) / b.width;
        const y = (pt.y - b.y) / b.height;
        // Cursor is on a different monitor than the one being shared — don't draw it.
        if (x < 0 || x > 1 || y < 0 || y > 1) {
            return null;
        }
        return { x, y };
    } catch (_) {
        return null;
    }
}

async function captureAndSendTeacherScreenFrame() {
    if (!teacherScreenShareActive || teacherScreenShareCaptureInProgress) {
        return;
    }

    teacherScreenShareCaptureInProgress = true;

    try {
        const base64 = await Promise.race([
            captureTeacherScreenFrameAsBase64(),
            new Promise((_, reject) => setTimeout(() => reject(new Error('capture timeout')), 5000))
        ]);
        if (!teacherScreenShareActive || !socket || !socket.connected) {
            return;
        }

        if (!teacherScreenShareHasFrame) {
            console.log('[SCREEN SHARE] First frame captured successfully, size:',
                (base64.length / 1024).toFixed(1), 'KB');
            teacherScreenShareHasFrame = true;
        }

        teacherScreenShareFailureCount = 0;

        socket.emit('teacher-screen-share-frame', {
            frame: base64,
            timestamp: Date.now(),
            size: (base64.length / (1024 * 1024)).toFixed(2),
            cursor: getTeacherCursorNormalized()
        });
    } catch (error) {
        console.error('[SCREEN SHARE] Failed to capture teacher screen:', error);
        teacherScreenShareFailureCount += 1;

        if (teacherScreenShareFailureCount === 1 || teacherScreenShareFailureCount % 10 === 0) {
            addLog(`Screen capture failing (${teacherScreenShareFailureCount}): ${error.message || error}`);
        }
    } finally {
        teacherScreenShareCaptureInProgress = false;
    }
}

async function startTeacherScreenShare() {
    console.log('[SCREEN SHARE] startTeacherScreenShare invoked');

    if (teacherScreenShareActive) {
        console.log('[SCREEN SHARE] Already active, ignoring start request');
        return;
    }

    if (!socket || !socket.connected) {
        console.warn('[SCREEN SHARE] Cannot start: socket not connected');
        showNotification('Connect to the server before sharing your screen');
        return;
    }

    const hasMainCapture = Boolean(ipcRenderer && typeof ipcRenderer.invoke === 'function');
    const hasRendererCapture = Boolean(desktopCapturer && typeof desktopCapturer.getSources === 'function');
    const hasFallbackCapture = Boolean(screenshot);

    console.log('[SCREEN SHARE] Capture providers:', {
        hasMainCapture,
        hasRendererCapture,
        hasFallbackCapture
    });

    if (!hasMainCapture && !hasRendererCapture && !hasFallbackCapture) {
        showNotification('Teacher screen sharing is unavailable in this build');
        return;
    }

    resolveTeacherScreenShareDimensions().catch((error) => {
        console.warn('[SCREEN SHARE] Display size lookup failed:', error.message);
    });

    teacherScreenShareActive = true;
    teacherScreenShareHasFrame = false;
    teacherScreenShareFailureCount = 0;
    updateTeacherScreenShareButton();

    let captureMethod = 'screenshot-desktop fallback';
    if (hasMainCapture) {
        captureMethod = 'main-process desktopCapturer';
    } else if (hasRendererCapture) {
        captureMethod = 'renderer desktopCapturer';
    }
    console.log(`[SCREEN SHARE] Starting capture via ${captureMethod}`);
    addLog(`Teacher screen sharing started using ${captureMethod}`);
    showNotification('Teacher screen sharing started');

    socket.emit('teacher-screen-share-state', {
        active: true,
        startedAt: Date.now()
    });
    console.log('[SCREEN SHARE] Emitted teacher-screen-share-state { active: true }');

    teacherScreenShareInterval = setInterval(captureAndSendTeacherScreenFrame, 120);
    captureAndSendTeacherScreenFrame();
}

function stopTeacherScreenShare(reason = 'teacher-request', silent = false) {
    const wasActive = teacherScreenShareActive;
    teacherScreenShareActive = false;
    teacherScreenShareHasFrame = false;
    teacherScreenShareFailureCount = 0;

    if (teacherScreenShareStartTimer) {
        clearTimeout(teacherScreenShareStartTimer);
        teacherScreenShareStartTimer = null;
    }

    if (teacherScreenShareInterval) {
        clearInterval(teacherScreenShareInterval);
        teacherScreenShareInterval = null;
    }

    teacherScreenShareCaptureInProgress = false;

    if (socket && socket.connected && wasActive) {
        socket.emit('teacher-screen-share-state', {
            active: false,
            reason,
            stoppedAt: Date.now()
        });
    }

    updateTeacherScreenShareButton();

    if (wasActive && !silent) {
        addLog('Teacher screen sharing stopped');
        showNotification('Teacher screen sharing stopped');
    }
}

function toggleTeacherScreenShare() {
    if (teacherScreenShareActive) {
        stopTeacherScreenShare('teacher-toggle');
        return;
    }

    startTeacherScreenShare();
}

function resolveTeacherChatResourceUrl(resourceUrl) {
    const value = String(resourceUrl || '').trim();
    if (!value) {
        return '';
    }

    if (/^https?:\/\//i.test(value) || value.startsWith('blob:') || value.startsWith('data:')) {
        return value;
    }

    try {
        return new URL(value, serverUrl).toString();
    } catch (error) {
        return value;
    }
}

function formatTeacherChatFileSize(size) {
    const safeSize = Math.max(0, Number(size) || 0);
    if (safeSize === 0) {
        return '0 KB';
    }

    const units = ['B', 'KB', 'MB', 'GB'];
    let currentSize = safeSize;
    let unitIndex = 0;

    while (currentSize >= 1024 && unitIndex < units.length - 1) {
        currentSize /= 1024;
        unitIndex += 1;
    }

    return `${currentSize >= 10 || unitIndex === 0 ? Math.round(currentSize) : currentSize.toFixed(1)} ${units[unitIndex]}`;
}

function getTeacherChatAttachmentKind(file) {
    const mimeType = String(file?.type || '').toLowerCase();
    if (mimeType.startsWith('image/')) {
        return 'image';
    }
    if (mimeType.startsWith('video/')) {
        return 'video';
    }
    if (mimeType.startsWith('audio/')) {
        return 'audio';
    }

    const extension = String(file?.name || '').split('.').pop().toLowerCase();
    if (['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'svg'].includes(extension)) {
        return 'image';
    }
    if (['mp4', 'webm', 'mov', 'mkv', 'avi', 'm4v'].includes(extension)) {
        return 'video';
    }
    if (['mp3', 'wav', 'ogg', 'm4a', 'aac'].includes(extension)) {
        return 'audio';
    }

    return 'file';
}

function getTeacherChatAttachmentLabel(attachment) {
    const kind = String(attachment?.kind || '').toLowerCase();
    if (kind === 'image') {
        return 'Photo';
    }
    if (kind === 'video') {
        return 'Video';
    }
    if (kind === 'audio') {
        return 'Voice note';
    }

    return 'File';
}

function getTeacherChatAttachmentIconClass(attachment) {
    const kind = String(attachment?.kind || '').toLowerCase();
    if (kind === 'image') {
        return 'fa-image';
    }
    if (kind === 'video') {
        return 'fa-video';
    }
    if (kind === 'audio') {
        return 'fa-microphone';
    }

    return 'fa-file';
}

function getTeacherChatMessageSummary(message) {
    const text = String(message?.message || '').trim();
    const attachments = Array.isArray(message?.attachments) ? message.attachments : [];

    if (text) {
        if (attachments.length === 0) {
            return text;
        }

        return `${text} (+${attachments.length} attachment${attachments.length === 1 ? '' : 's'})`;
    }

    if (attachments.length === 1) {
        return `Sent a ${getTeacherChatAttachmentLabel(attachments[0]).toLowerCase()}`;
    }

    if (attachments.length > 1) {
        return `Sent ${attachments.length} attachments`;
    }

    return 'New chat message';
}

function createTeacherChatAttachment(file, source = 'file') {
    if (!file) {
        return null;
    }

    return {
        id: `teacher-chat-attachment-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        file,
        previewUrl: URL.createObjectURL(file),
        kind: getTeacherChatAttachmentKind(file),
        name: file.name || `${source === 'voice' ? 'voice-note' : 'attachment'}`,
        size: file.size || 0,
        mimeType: file.type || 'application/octet-stream',
        source
    };
}

function revokeTeacherChatAttachmentPreview(attachment) {
    if (attachment?.previewUrl && attachment.previewUrl.startsWith('blob:')) {
        URL.revokeObjectURL(attachment.previewUrl);
    }
}

function renderTeacherChatPendingAttachment() {
    if (!teacherChatAttachmentList) {
        return;
    }

    if (!teacherChatPendingAttachment) {
        teacherChatAttachmentList.innerHTML = '';
        return;
    }

    const attachment = teacherChatPendingAttachment;
    const label = getTeacherChatAttachmentLabel(attachment);
    const iconClass = getTeacherChatAttachmentIconClass(attachment);
    const previewMarkup = attachment.kind === 'image'
        ? `<img src="${escapeHtml(attachment.previewUrl)}" alt="${escapeHtml(attachment.name)}">`
        : `<i class="fa-solid ${iconClass}"></i>`;

    teacherChatAttachmentList.innerHTML = `
        <div class="chat-attachment-chip">
            <div class="chat-attachment-chip-thumb">${previewMarkup}</div>
            <div class="chat-attachment-chip-meta">
                <div class="chat-attachment-chip-name">${escapeHtml(attachment.name)}</div>
                <div class="chat-attachment-chip-info">${escapeHtml(label)} • ${escapeHtml(formatTeacherChatFileSize(attachment.size))}</div>
            </div>
            <button class="chat-attachment-chip-remove" type="button" data-remove-teacher-chat-attachment="${attachment.id}" aria-label="Remove attachment">
                <i class="fa-solid fa-xmark"></i>
            </button>
        </div>
    `;
}

function setTeacherChatPendingAttachment(attachment) {
    if (teacherChatPendingAttachment) {
        revokeTeacherChatAttachmentPreview(teacherChatPendingAttachment);
    }

    teacherChatPendingAttachment = attachment;
    renderTeacherChatPendingAttachment();
    updateChatControls();
}

function clearTeacherChatPendingAttachment() {
    if (teacherChatPendingAttachment) {
        revokeTeacherChatAttachmentPreview(teacherChatPendingAttachment);
    }

    teacherChatPendingAttachment = null;
    renderTeacherChatPendingAttachment();
    updateChatControls();
}

function openTeacherChatAttachmentPicker() {
    if (!teacherChatAttachmentInput || !socket || !socket.connected) {
        showNotification('Connect to the server before sending chat messages');
        return;
    }

    teacherChatAttachmentInput.value = '';
    teacherChatAttachmentInput.click();
}

function handleTeacherChatAttachmentInputChange(event) {
    const file = event.target.files && event.target.files[0];
    event.target.value = '';

    if (!file) {
        return;
    }

    if (file.size > 75 * 1024 * 1024) {
        showNotification('Please choose a smaller file for chat');
        return;
    }

    const attachment = createTeacherChatAttachment(file, 'file');
    if (!attachment) {
        showNotification('Could not prepare the attachment');
        return;
    }

    setTeacherChatPendingAttachment(attachment);
    showNotification(`${getTeacherChatAttachmentLabel(attachment)} added to chat`);
}

function handleTeacherChatAttachmentListClick(event) {
    const removeButton = event.target.closest('[data-remove-teacher-chat-attachment]');
    if (!removeButton) {
        return;
    }

    if (teacherChatPendingAttachment && removeButton.getAttribute('data-remove-teacher-chat-attachment') === teacherChatPendingAttachment.id) {
        clearTeacherChatPendingAttachment();
    }
}

function getTeacherChatAudioMimeType() {
    if (typeof MediaRecorder === 'undefined') {
        return '';
    }

    const mimeTypes = [
        'audio/webm;codecs=opus',
        'audio/webm',
        'audio/ogg;codecs=opus',
        'audio/ogg'
    ];

    return mimeTypes.find((mimeType) => MediaRecorder.isTypeSupported(mimeType)) || '';
}

function formatTeacherChatDuration(milliseconds) {
    const safeSeconds = Math.max(0, Math.floor((milliseconds || 0) / 1000));
    const minutes = Math.floor(safeSeconds / 60);
    const seconds = safeSeconds % 60;
    return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
}

function updateTeacherChatVoiceRecordingState() {
    if (teacherChatVoiceBtn) {
        teacherChatVoiceBtn.classList.toggle('recording', teacherChatVoiceRecording);
        teacherChatVoiceBtn.innerHTML = teacherChatVoiceRecording
            ? '<i class="fa-solid fa-stop"></i> Stop Voice Note'
            : '<i class="fa-solid fa-microphone"></i> Voice Note';
    }

    if (teacherChatRecordingState) {
        teacherChatRecordingState.classList.toggle('recording', teacherChatVoiceRecording);
        teacherChatRecordingState.textContent = teacherChatVoiceRecording
            ? `Recording voice note... ${formatTeacherChatDuration(Date.now() - teacherChatVoiceRecordingStartedAt)}`
            : 'Recording voice note...';
    }
}

function startTeacherChatVoiceRecordingTimer() {
    stopTeacherChatVoiceRecordingTimer();
    teacherChatVoiceRecordingTimer = setInterval(() => {
        updateTeacherChatVoiceRecordingState();
    }, 1000);
}

function stopTeacherChatVoiceRecordingTimer() {
    if (teacherChatVoiceRecordingTimer) {
        clearInterval(teacherChatVoiceRecordingTimer);
        teacherChatVoiceRecordingTimer = null;
    }
}

async function startTeacherChatVoiceRecording() {
    if (!socket || !socket.connected) {
        showNotification('Connect to the server before sending chat messages');
        return;
    }

    if (teacherChatAttachmentUploading) {
        showNotification('Please wait for the current chat upload to finish');
        return;
    }

    if (!navigator.mediaDevices || typeof navigator.mediaDevices.getUserMedia !== 'function' || typeof MediaRecorder === 'undefined') {
        showNotification('Voice notes are not supported in this build');
        return;
    }

    try {
        const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
        const mimeType = getTeacherChatAudioMimeType();
        const recorderOptions = mimeType ? { mimeType } : undefined;

        teacherChatVoiceStream = stream;
        teacherChatVoiceChunks = [];
        teacherChatVoiceDiscardResult = false;
        teacherChatVoiceRecorder = new MediaRecorder(stream, recorderOptions);
        teacherChatVoiceRecording = true;
        teacherChatVoiceRecordingStartedAt = Date.now();
        updateTeacherChatVoiceRecordingState();
        startTeacherChatVoiceRecordingTimer();
        updateChatControls();

        teacherChatVoiceRecorder.addEventListener('dataavailable', (event) => {
            if (event.data && event.data.size > 0) {
                teacherChatVoiceChunks.push(event.data);
            }
        });

        teacherChatVoiceRecorder.addEventListener('stop', () => {
            stopTeacherChatVoiceRecordingTimer();
            teacherChatVoiceRecording = false;
            updateTeacherChatVoiceRecordingState();

            if (teacherChatVoiceStream) {
                teacherChatVoiceStream.getTracks().forEach((track) => track.stop());
                teacherChatVoiceStream = null;
            }

            const shouldDiscard = teacherChatVoiceDiscardResult || !socket || !socket.connected;
            teacherChatVoiceDiscardResult = false;

            if (shouldDiscard) {
                teacherChatVoiceRecorder = null;
                teacherChatVoiceChunks = [];
                updateChatControls();
                return;
            }

            const chunks = teacherChatVoiceChunks.slice();
            teacherChatVoiceChunks = [];

            if (chunks.length === 0) {
                teacherChatVoiceRecorder = null;
                updateChatControls();
                showNotification('Voice note recording was empty');
                return;
            }

            const blobType = mimeType || 'audio/webm';
            const blob = new Blob(chunks, { type: blobType });
            const fileExtension = blobType.includes('ogg') ? 'ogg' : 'webm';
            const voiceFile = new File([blob], `voice-note-${Date.now()}.${fileExtension}`, { type: blobType });

            teacherChatVoiceRecorder = null;
            setTeacherChatPendingAttachment(createTeacherChatAttachment(voiceFile, 'voice'));
            showNotification('Voice note added to chat');
        });

        teacherChatVoiceRecorder.start();
        showNotification('Voice note recording started');
    } catch (error) {
        teacherChatVoiceRecorder = null;
        teacherChatVoiceStream = null;
        teacherChatVoiceChunks = [];
        teacherChatVoiceRecording = false;
        teacherChatVoiceDiscardResult = false;
        stopTeacherChatVoiceRecordingTimer();
        updateTeacherChatVoiceRecordingState();
        console.error('Failed to start voice note recording:', error);
        showNotification(`Voice note recording failed: ${error.message}`);
    }
}

function stopTeacherChatVoiceRecording() {
    if (!teacherChatVoiceRecorder || !teacherChatVoiceRecording) {
        return;
    }

    teacherChatVoiceRecording = false;
    updateTeacherChatVoiceRecordingState();

    try {
        teacherChatVoiceRecorder.stop();
    } catch (error) {
        console.error('Failed to stop voice note recording:', error);
    }
}

function toggleTeacherChatVoiceRecording() {
    if (teacherChatVoiceRecording) {
        stopTeacherChatVoiceRecording();
        return;
    }

    startTeacherChatVoiceRecording();
}

function renderTeacherChatAttachments(message) {
    const attachments = Array.isArray(message?.attachments) ? message.attachments : [];
    if (attachments.length === 0) {
        return '';
    }

    return `
        <div class="chat-message-attachments">
            ${attachments.map((attachment) => {
        const kind = String(attachment?.kind || 'file').toLowerCase();
        const name = escapeHtml(attachment?.originalname || attachment?.filename || 'Attachment');
        const mediaUrl = escapeHtml(resolveTeacherChatResourceUrl(attachment?.url || ''));
        const downloadName = escapeHtml(attachment?.originalname || attachment?.filename || 'attachment');

        if (kind === 'image') {
            return `
                        <div class="chat-message-attachment">
                            <img class="chat-message-attachment-media chat-message-attachment-image" src="${mediaUrl}" alt="${name}">
                            <div class="chat-message-attachment-footer">
                                <span class="chat-message-attachment-name">${name}</span>
                                <a class="chat-message-attachment-link" href="${mediaUrl}" download="${downloadName}">Download</a>
                            </div>
                        </div>
                    `;
        }

        if (kind === 'video') {
            return `
                        <div class="chat-message-attachment">
                            <video class="chat-message-attachment-media chat-message-attachment-video" controls playsinline src="${mediaUrl}"></video>
                            <div class="chat-message-attachment-footer">
                                <span class="chat-message-attachment-name">${name}</span>
                                <a class="chat-message-attachment-link" href="${mediaUrl}" download="${downloadName}">Download</a>
                            </div>
                        </div>
                    `;
        }

        if (kind === 'audio') {
            return `
                        <div class="chat-message-attachment">
                            <audio class="chat-message-attachment-media" controls src="${mediaUrl}"></audio>
                            <div class="chat-message-attachment-footer">
                                <span class="chat-message-attachment-name">${name}</span>
                                <a class="chat-message-attachment-link" href="${mediaUrl}" download="${downloadName}">Download</a>
                            </div>
                        </div>
                    `;
        }

        return `
                    <div class="chat-message-attachment">
                        <div class="chat-message-attachment-footer">
                            <span class="chat-message-attachment-name">${name}</span>
                            <a class="chat-message-attachment-link" href="${mediaUrl}" download="${downloadName}">Download</a>
                        </div>
                    </div>
                `;
    }).join('')}
        </div>
    `;
}

async function uploadTeacherChatAttachment(file) {
    const formData = new FormData();
    formData.append('file', file, file.name || 'attachment');

    const response = await axios.post(`${serverUrl}/chat-attachment`, formData, {
        maxBodyLength: Infinity,
        maxContentLength: Infinity
    });

    const payload = response.data || {};
    if (!payload.success || !payload.file) {
        throw new Error(payload.error || 'Failed to upload chat attachment');
    }

    return payload.file;
}

function formatChatTimestamp(timestamp) {
    return new Date(timestamp || Date.now()).toLocaleTimeString([], {
        hour: '2-digit',
        minute: '2-digit'
    });
}

function getChatInitials(name) {
    const raw = String(name || '?').trim();
    if (!raw) {
        return '?';
    }
    const parts = raw.split(/\s+/).filter(Boolean);
    if (parts.length >= 2) {
        const a = parts[0][0] || '';
        const b = parts[parts.length - 1][0] || '';
        return `${a}${b}`.toUpperCase().slice(0, 2);
    }
    return raw.slice(0, 2).toUpperCase();
}

function getChatAvatarGradient(name) {
    let hash = 0;
    const s = String(name || 'user');
    for (let i = 0; i < s.length; i += 1) {
        hash = s.charCodeAt(i) + ((hash << 5) - hash);
    }
    const hue = Math.abs(hash) % 360;
    const hue2 = (hue + 38) % 360;
    return `linear-gradient(145deg, hsl(${hue}, 52%, 44%), hsl(${hue2}, 56%, 34%))`;
}

function getSelectedChatRecipientIds() {
    return Array.from(selectedChatRecipients).filter((studentId) => connectedStudents.has(studentId));
}

// The actual recipients a message will go to, based on the current mode.
function getActiveChatRecipientIds() {
    if (chatMode === 'individual') {
        return (activeChatStudentId && connectedStudents.has(activeChatStudentId)) ? [activeChatStudentId] : [];
    }
    if (chatMode === 'multiple') {
        return getSelectedChatRecipientIds();
    }
    return Array.from(connectedStudents.keys()); // 'all'
}

function getChatRecipientSummary() {
    if (chatMode === 'individual') {
        return activeChatStudentName ? `Chat: ${activeChatStudentName}` : 'Select a student';
    }
    if (chatMode === 'multiple') {
        const n = getSelectedChatRecipientIds().length;
        return n === 0 ? 'Select students' : `Group: ${n} selected`;
    }
    return 'All students';
}

// Does a stored message belong to the open 1-to-1 conversation with a student?
function messageBelongsToStudent(m, sid, sname) {
    if (m.fromRole === 'student') {
        return m.fromId === sid || (sname && m.fromName === sname);
    }
    const rids = Array.isArray(m.recipientIds) ? m.recipientIds : [];
    return m.chatTarget === 'all-students' || rids.includes(sid);
}

// Switch chat target mode and refresh the panel.
function setChatMode(mode, student) {
    chatMode = mode;
    if (mode === 'individual' && student) {
        activeChatStudentId = student.student_id;
        activeChatStudentName = student.student_name || student.workstation_id || 'Student';
    } else if (mode !== 'individual') {
        activeChatStudentId = null;
        activeChatStudentName = null;
    }
    if (mode !== 'multiple') {
        selectedChatRecipients.clear();
    }
    updateChatConversationHeader();
    renderChatRecipients();
    renderTeacherChatMessages();
    updateChatControls();
}

function updateChatConversationHeader() {
    const title = document.getElementById('chatConvTitle');
    const sub = document.getElementById('chatConvSub');
    if (!title || !sub) return;
    if (chatMode === 'individual') {
        title.textContent = activeChatStudentName || 'Student';
        sub.textContent = 'Private conversation with this student.';
    } else if (chatMode === 'multiple') {
        const n = getSelectedChatRecipientIds().length;
        title.textContent = n > 0 ? `${n} student${n !== 1 ? 's' : ''} selected` : 'Select students';
        sub.textContent = 'Tick the students to message as a group.';
    } else {
        title.textContent = 'All students';
        sub.textContent = 'Broadcasting to everyone in the class.';
    }
}

function updateChatControls() {
    const connected = Boolean(socket && socket.connected);
    const recipientIds = getActiveChatRecipientIds();
    const hasDraft = Boolean(teacherChatInput && teacherChatInput.value.trim());
    const hasAttachment = Boolean(teacherChatPendingAttachment);
    const canSend = connected && !teacherChatAttachmentUploading && !teacherChatVoiceRecording && recipientIds.length > 0 && (hasDraft || hasAttachment);

    if (teacherChatSendBtn) {
        teacherChatSendBtn.disabled = !canSend;
        teacherChatSendBtn.innerHTML = teacherChatAttachmentUploading
            ? '<i class="fa-solid fa-spinner fa-spin"></i>'
            : '<i class="fa-solid fa-paper-plane"></i>';
        teacherChatSendBtn.title = teacherChatAttachmentUploading ? 'Uploading…' : 'Send message';
    }

    if (teacherChatInput) {
        teacherChatInput.disabled = !connected || teacherChatAttachmentUploading;
    }

    const chatAllBtn = document.getElementById('chatAllBtn');
    const chatMultiBtn = document.getElementById('chatMultiBtn');
    const chatMultiSendBar = document.getElementById('chatMultiSendBar');
    const chatMultiCount = document.getElementById('chatMultiCount');
    if (chatAllBtn) {
        chatAllBtn.disabled = !connected || connectedStudents.size === 0;
        chatAllBtn.classList.toggle('active', chatMode === 'all');
    }
    if (chatMultiBtn) {
        chatMultiBtn.disabled = !connected || connectedStudents.size === 0;
        chatMultiBtn.classList.toggle('active', chatMode === 'multiple');
    }
    if (chatMultiSendBar) {
        chatMultiSendBar.style.display = chatMode === 'multiple' ? '' : 'none';
        if (chatMultiCount) chatMultiCount.textContent = `${getSelectedChatRecipientIds().length} selected`;
    }

    if (chatRecipientSummary) {
        chatRecipientSummary.textContent = getChatRecipientSummary();
    }

    if (teacherChatAttachBtn) {
        teacherChatAttachBtn.disabled = !connected || teacherChatAttachmentUploading || teacherChatVoiceRecording;
        teacherChatAttachBtn.classList.toggle('active', hasAttachment);
    }

    if (teacherChatVoiceBtn) {
        teacherChatVoiceBtn.disabled = (!connected && !teacherChatVoiceRecording) || teacherChatAttachmentUploading;
    }

    renderTeacherChatPendingAttachment();
    updateTeacherChatVoiceRecordingState();
}

function renderChatRecipients() {
    if (!chatRecipientList) {
        return;
    }

    const connectedRecipientIds = new Set(connectedStudents.keys());
    let changed = false;
    Array.from(selectedChatRecipients).forEach((studentId) => {
        if (!connectedRecipientIds.has(studentId)) {
            selectedChatRecipients.delete(studentId);
            changed = true;
        }
    });

    const sortedStudents = Array.from(connectedStudents.values()).sort((a, b) => {
        return (a.student_name || '').localeCompare(b.student_name || '');
    });

    if (sortedStudents.length === 0) {
        chatRecipientList.innerHTML = `
            <div class="chat-empty">
                <div class="chat-empty-icon" aria-hidden="true"><i class="fa-solid fa-plug"></i></div>
                <strong>No students connected</strong>
                <p>When students join the lab session, they will appear here for chat.</p>
            </div>
        `;
        updateChatControls();
        return;
    }

    const multi = chatMode === 'multiple';
    chatRecipientList.innerHTML = sortedStudents.map((student) => {
        const isSelected = selectedChatRecipients.has(student.student_id);
        const isActive = chatMode === 'individual' && activeChatStudentId === student.student_id;
        const rawStatus = String(student.status || 'online').toLowerCase();
        const statusLabel = student.status ? student.status.charAt(0).toUpperCase() + student.status.slice(1) : 'Online';
        const onlineClass = (rawStatus === 'offline' || rawStatus === 'disconnected') ? '' : 'is-online';
        const initials = getChatInitials(student.student_name || '?');
        const gradient = getChatAvatarGradient(student.student_name || student.student_id);

        return `
            <div class="chat-recipient-item ${multi && isSelected ? 'selected' : ''} ${isActive ? 'active' : ''}" data-chat-student="${student.student_id}">
                ${multi ? `<input type="checkbox" data-chat-recipient="${student.student_id}" ${isSelected ? 'checked' : ''}>` : ''}
                <span class="chat-recipient-avatar" style="background:${gradient}">${escapeHtml(initials)}</span>
                <div class="chat-recipient-meta">
                    <div class="chat-recipient-name">${escapeHtml(student.student_name || 'Student')}</div>
                    <div class="chat-recipient-sub">${escapeHtml(student.workstation_id || student.student_id || '')}</div>
                </div>
                <span class="chat-recipient-status ${onlineClass}">${escapeHtml(statusLabel)}</span>
            </div>
        `;
    }).join('');

    updateChatControls();
}

function renderTeacherChatMessages() {
    if (!teacherChatMessages) {
        return;
    }

    // In an individual conversation, show only that student's thread.
    const visibleMessages = (chatMode === 'individual' && activeChatStudentId)
        ? chatMessages.filter((m) => messageBelongsToStudent(m, activeChatStudentId, activeChatStudentName))
        : chatMessages;

    if (visibleMessages.length === 0) {
        const hint = chatMode === 'individual'
            ? `Start a private conversation with ${escapeHtml(activeChatStudentName || 'this student')}.`
            : 'Type below and tap send. With no name picked it goes to all students.';
        teacherChatMessages.innerHTML = `
            <div class="chat-empty">
                <div class="chat-empty-icon" aria-hidden="true"><i class="fa-solid fa-paper-plane"></i></div>
                <strong>No messages yet</strong>
                <p>${hint}</p>
            </div>
        `;
        return;
    }

    teacherChatMessages.innerHTML = visibleMessages.map((message) => {
        // "Mine" = sent by the teacher. Keyed on role, NOT socket.id, because the
        // socket id changes on every reconnect/reload — which used to flip the
        // teacher's own past messages to the left (incoming) side.
        const mine = message.fromRole !== 'student';
        const recipientIds = Array.isArray(message.recipientIds) ? message.recipientIds : [];
        const messageText = String(message.message || '').trim();
        const attachmentsMarkup = renderTeacherChatAttachments(message);
        const recipientSummary = message.chatTarget === 'all-students'
            ? 'To · All students'
            : message.fromRole === 'student'
                ? 'To · Teacher'
                : recipientIds.length === 0
                    ? 'To · No recipients'
                    : connectedStudents.size > 0 && recipientIds.length === connectedStudents.size
                        ? 'To · All students'
                        : recipientIds.length === 1
                            ? `To · ${escapeHtml(connectedStudents.get(recipientIds[0])?.student_name || connectedStudents.get(recipientIds[0])?.workstation_id || 'Student')}`
                            : `To · ${recipientIds.length} students`;

        const displayName = mine ? (teacherName || 'You') : (message.fromName || 'Student');
        const teacherInitials = getChatInitials(teacherName || 'Teacher');
        const peerInitials = mine ? teacherInitials : getChatInitials(message.fromName || 'Student');
        const peerGradient = mine ? '' : ` style="background:${getChatAvatarGradient(message.fromName || message.fromId)}"`;
        const avatarClass = mine ? 'chat-message-avatar chat-message-avatar--teacher' : 'chat-message-avatar';

        return `
            <div class="chat-message-row ${mine ? 'mine' : 'incoming'}">
                <span class="${avatarClass}"${mine ? '' : peerGradient}>${escapeHtml(peerInitials)}</span>
                <div class="chat-message-stack">
                    <span class="chat-bubble-label">${escapeHtml(displayName)}</span>
                    <div class="chat-message ${mine ? 'mine' : 'incoming'}">
                        <div class="chat-message-head">
                            <span class="chat-message-target">${recipientSummary}</span>
                        </div>
                        ${messageText ? `<div class="chat-message-body">${escapeHtml(messageText)}</div>` : ''}
                        ${attachmentsMarkup}
                        <div class="chat-message-time">${formatChatTimestamp(message.timestamp)}</div>
                    </div>
                </div>
            </div>
        `;
    }).join('');

    teacherChatMessages.scrollTop = teacherChatMessages.scrollHeight;
}

function appendTeacherChatMessage(message) {
    const hasText = String(message?.message || '').trim().length > 0;
    const hasAttachments = Array.isArray(message?.attachments) && message.attachments.length > 0;

    if (!message || (!hasText && !hasAttachments)) {
        return;
    }

    chatMessages.push(message);
    if (chatMessages.length > 300) {
        chatMessages.shift();
    }

    renderTeacherChatMessages();

    if (message.fromRole === 'student') {
        const preview = getTeacherChatMessageSummary(message);
        const sender = message.fromName || 'Student';
        showNotification(`Chat from ${sender}: ${preview.slice(0, 90)}`);
        addLog(`Chat received from ${sender}`);
        // Native Windows toast (bottom-right) — shows even when window is minimized.
        try {
            ipcRenderer.invoke('show-chat-notification', {
                title: `${sender} (ProDesk)`,
                body: preview.slice(0, 200)
            });
        } catch (_) { /* ignore */ }
    }
}

function setTeacherChatRecipients(recipientIds) {
    selectedChatRecipients = new Set((recipientIds || []).filter((studentId) => connectedStudents.has(studentId)));
    renderChatRecipients();
}

function openChatForStudent(studentId) {
    if (!studentId) {
        return;
    }
    const student = connectedStudents.get(studentId);
    switchView('chat');
    if (student) {
        setChatMode('individual', student);
    }
    if (teacherChatInput) {
        teacherChatInput.focus();
    }
}

async function sendTeacherChatMessage() {
    if (!socket || !socket.connected) {
        showNotification('Connect to the server before sending chat messages');
        return;
    }

    // Recipients come from the current mode: all / the open individual chat / the
    // ticked group. ('all' with nobody picked still broadcasts to everyone.)
    const recipientIds = getActiveChatRecipientIds();
    if (recipientIds.length === 0) {
        showNotification(chatMode === 'multiple'
            ? 'Tick at least one student in the list'
            : chatMode === 'individual'
                ? 'That student is no longer connected'
                : 'No students are connected yet');
        return;
    }

    if (teacherChatVoiceRecording) {
        showNotification('Stop the voice note before sending');
        return;
    }

    const message = teacherChatInput?.value.trim() || '';
    const attachment = teacherChatPendingAttachment;

    if (!message && !attachment) {
        showNotification('Type a message or add media first');
        return;
    }

    const to = recipientIds.length === connectedStudents.size && connectedStudents.size > 0
        ? 'all-students'
        : recipientIds.length === 1
            ? recipientIds[0]
            : recipientIds;

    let uploadedAttachment = null;

    try {
        if (attachment) {
            teacherChatAttachmentUploading = true;
            updateChatControls();
            uploadedAttachment = await uploadTeacherChatAttachment(attachment.file);
        }

        teacherChatAttachmentUploading = false;

        socket.emit('send-message', {
            to,
            recipientIds,
            message,
            attachments: uploadedAttachment ? [uploadedAttachment] : [],
            type: uploadedAttachment ? (message ? 'mixed' : 'media') : 'chat'
        });

        if (teacherChatInput) {
            teacherChatInput.value = '';
            teacherChatInput.style.height = 'auto';
            teacherChatInput.focus();
        }

        clearTeacherChatPendingAttachment();
        addLog(uploadedAttachment ? 'Sent media chat message' : 'Sent chat message');
    } catch (error) {
        console.error('Failed to send chat message:', error);
        addLog(`Chat send failed: ${error.message}`);
        showNotification(`Failed to send chat message: ${error.message}`);
    } finally {
        teacherChatAttachmentUploading = false;
        updateChatControls();
    }
}

// ===== DOM ELEMENTS =====
// Sidebar
const navItems = document.querySelectorAll('.nav-item');
const logoutBtn = document.querySelector('.logout-btn');
const teacherDisplayName = document.getElementById('teacherDisplayName');

// Top bar
const pageTitle = document.getElementById('pageTitle');
const connectionDot = document.getElementById('connectionDot');
const connectionStatus = document.getElementById('connectionStatus');
const teacherNotifyBtn = document.getElementById('teacherNotifyBtn');
const teacherNotifyPanel = document.getElementById('teacherNotifyPanel');
const teacherNotifyBadge = document.getElementById('teacherNotifyBadge');
const teacherNotifyList = document.getElementById('teacherNotifyList');
const teacherNotifyClear = document.getElementById('teacherNotifyClear');
const teacherNotifyWrap = document.getElementById('teacherNotifyWrap');

// Content area
const contentArea = document.getElementById('contentArea');
const connectionSection = document.getElementById('connectionSection');
const serverAddressInput = document.getElementById('serverAddress');
const teacherNameInput = document.getElementById('teacherName');
const connectBtn = document.getElementById('connectBtn');
const teacherScreenShareBtn = document.getElementById('teacherScreenShareBtn');

// Dashboard view
const dashboardView = document.getElementById('dashboardView');
const totalStudentsCount = document.getElementById('totalStudentsCount');
const onlineCount = document.getElementById('onlineCount');
const lockedCount = document.getElementById('lockedCount');
const awayCount = document.getElementById('awayCount');
const workstationsGrid = document.getElementById('workstationsGrid');
const workstationCountText = document.getElementById('workstationCountText');

// File distribution view
const materialTitleInput = document.getElementById('materialTitle');
const materialFileInput = document.getElementById('materialFile');
const materialAnnotationInput = document.getElementById('materialAnnotation');
const shareMaterialBtn = document.getElementById('shareMaterialBtn');
const teacherMaterialsList = document.getElementById('teacherMaterialsList');

// Chat view
const chatView = document.getElementById('chatView');
const chatRecipientList = document.getElementById('chatRecipientList');
const chatRecipientSummary = document.getElementById('chatRecipientSummary');
const teacherChatMessages = document.getElementById('teacherChatMessages');
const teacherChatInput = document.getElementById('teacherChatInput');
const teacherChatSendBtn = document.getElementById('teacherChatSendBtn');
const teacherChatAttachmentList = document.getElementById('teacherChatAttachmentList');
const teacherChatAttachBtn = document.getElementById('teacherChatAttachBtn');
const teacherChatVoiceBtn = document.getElementById('teacherChatVoiceBtn');
const teacherChatRecordingState = document.getElementById('teacherChatRecordingState');
const teacherChatAttachmentInput = document.getElementById('teacherChatAttachmentInput');

// Live preview modal
const previewModal = document.getElementById('previewModal');
const previewTitle = document.getElementById('previewTitle');
const previewImage = document.getElementById('previewImage');
const previewVideo = document.getElementById('previewVideo');
const previewBody = document.getElementById('previewBody');
const previewControlCursor = document.getElementById('previewControlCursor');
const previewEmpty = document.getElementById('previewEmpty');
const closePreviewBtn = document.getElementById('closePreviewBtn');
const maximizePreviewBtn = document.getElementById('maximizePreviewBtn');
const recordBtn = document.getElementById('recordBtn');
const controlToggleBtn = document.getElementById('controlToggleBtn');
const mouseControlBtn = document.getElementById('mouseControlBtn');
const keyboardControlBtn = document.getElementById('keyboardControlBtn');
const freezeBtn = document.getElementById('freezeBtn');
const unfreezeBtn = document.getElementById('unfreezeBtn');

// PDF Viewer Elements
const pdfViewerModal = document.getElementById('pdfViewerModal');
const pdfViewerTitle = document.getElementById('pdfViewerTitle');
const pdfPagesContainer = document.getElementById('pdfPagesContainer');
const pdfScrollArea = document.getElementById('pdfScrollArea');
const pdfDocumentEl = document.getElementById('pdfDocument');
const pdfLoadErrorEl = document.getElementById('pdfLoadError');
const closePdfViewerBtn = document.getElementById('closePdfViewerBtn');
const pdfAnnotationInput = document.getElementById('pdfAnnotationInput');
const savePdfAnnotationBtn = document.getElementById('savePdfAnnotationBtn');

// Drawing Layer Elements
const pdfDrawingCanvas = document.getElementById('pdfDrawingCanvas');
const drawModeBtn = document.getElementById('drawModeBtn');
const highlightModeBtn = document.getElementById('highlightModeBtn');
const eraseModeBtn = document.getElementById('eraseModeBtn');
const clearDrawingBtn = document.getElementById('clearDrawingBtn');
const colorCircles = document.querySelectorAll('.color-circle');

// Drawing State
let isDrawing = false;
let drawingTool = null; // null | 'brush' | 'highlight' | 'eraser'
let drawingColor = '#ff0000';
let drawingLineWidth = 4;
let drawingStrokes = []; // Array of {tool, color, points: [{x, y}]}
let currentStroke = null;
let marksDirty = false;  // true when the teacher has drawn/cleared since last save/load

const PDF_MARKS_STORAGE_PREFIX = 'prodesk-pdf-marks-';

// ===== Persisting PDF/slide marks (into the app) =====
// Strokes are stored in localStorage keyed by filename, so the marks reappear
// next time this file is opened. Saving is explicit, via the Save button, which
// only lights up once the teacher has drawn/changed something. (A local copy of
// the original file is available via the Download button on the material card.)
function persistMarksToApp(filename) {
    if (!filename) return;
    try {
        if (drawingStrokes.length > 0) {
            localStorage.setItem(PDF_MARKS_STORAGE_PREFIX + filename, JSON.stringify(drawingStrokes));
        } else {
            localStorage.removeItem(PDF_MARKS_STORAGE_PREFIX + filename);
        }
        marksDirty = false;
        updateSaveMarksButton();
    } catch (e) {
        console.warn('Could not save marks into the app:', e);
    }
}

function loadMarksFromApp(filename) {
    if (!filename) return;
    try {
        const raw = localStorage.getItem(PDF_MARKS_STORAGE_PREFIX + filename);
        drawingStrokes = raw ? JSON.parse(raw) : [];
    } catch (e) {
        drawingStrokes = [];
    }
    marksDirty = false;
    updateSaveMarksButton();
    redrawCanvas();
}

// The Save button is dim/disabled until there are unsaved marks, then lights up.
function updateSaveMarksButton() {
    const btn = document.getElementById('savePdfMarksBtn');
    if (btn) {
        btn.disabled = !marksDirty;
    }
}

// Marks changed (drawn or cleared) — flag unsaved and light up the Save button.
function markMarksDirty() {
    marksDirty = true;
    updateSaveMarksButton();
}

// Update Canvas pointer events based on tool
function updateToolState() {
    pdfDrawingCanvas.classList.remove('hl-cursor', 'er-cursor');
    if (drawingTool) {
        pdfDrawingCanvas.classList.add('active');
        pdfDrawingCanvas.style.pointerEvents = 'auto';
        if (drawingTool === 'highlight') {
            pdfDrawingCanvas.classList.add('hl-cursor');
        } else if (drawingTool === 'eraser') {
            pdfDrawingCanvas.classList.add('er-cursor');
        }
    } else {
        pdfDrawingCanvas.classList.remove('active');
        pdfDrawingCanvas.style.pointerEvents = 'none';
    }
}

// Current file being viewed
let currentViewingFilename = null;

// Other views
const fileDistributionView = document.getElementById('fileDistributionView');
const examModeView = document.getElementById('examModeView');
const settingsView = document.getElementById('settingsView');

// Exam mode timer elements
const examHoursInput = document.getElementById('examHours');
const examMinutesInput = document.getElementById('examMinutes');
const examSecondsInput = document.getElementById('examSeconds');
const examBlockedSiteInput = document.getElementById('examBlockedSiteInput');
const examBlockedSiteAddBtn = document.getElementById('examBlockedSiteAddBtn');
const examBlockedSiteList = document.getElementById('examBlockedSiteList');
const examUsbLockToggle = document.getElementById('examUsbLockToggle');
const examBluetoothLockToggle = document.getElementById('examBluetoothLockToggle');
const examWifiTransferLockToggle = document.getElementById('examWifiTransferLockToggle');
const examNetModeAllowAll = document.getElementById('examNetModeAllowAll');
const examNetModeBlockAll = document.getElementById('examNetModeBlockAll');
const examNetModeBlockList = document.getElementById('examNetModeBlockList');
const examNetModeAllowList = document.getElementById('examNetModeAllowList');
const examDomainSection = document.getElementById('examDomainSection');
const examUrlModeNote = document.getElementById('examUrlModeNote');
const examPerStudentSelect = document.getElementById('examPerStudentSelect');
const examPerStudentUrlInput = document.getElementById('examPerStudentUrlInput');
const examPerStudentAddBtn = document.getElementById('examPerStudentAddBtn');
const examPerStudentList = document.getElementById('examPerStudentList');

// Profile DOM refs
const profileView = document.getElementById('profileView');
const startExamBtn = document.getElementById('startExamBtn');
const pauseExamBtn = document.getElementById('pauseExamBtn');
const resetExamBtn = document.getElementById('resetExamBtn');
const timerDigits = document.getElementById('timerDigits');
const timerState = document.getElementById('timerState');
const ringArc = document.getElementById('ringArc');
const examWarning = document.getElementById('examWarning');
const examWarningText = document.getElementById('examWarningText');
const examStatusBadge = document.getElementById('examStatusBadge');

function setExamStatusBadge(state) {
    if (!examStatusBadge) return;
    const labels = { ready: 'Ready', running: 'Running', paused: 'Paused', ended: 'Ended' };
    examStatusBadge.className = 'exam-status-badge' + (state !== 'ready' ? ' ' + state : '');
    examStatusBadge.innerHTML = '<span class="esb-dot"></span> ' + (labels[state] || 'Ready');
}
const examConnectedCount = document.getElementById('examConnectedCount');

// Exam timer state
let examTotalSeconds = 0;
let examRemainingSeconds = 0;
let examTimerInterval = null;
let examPaused = false;
const RING_CIRCUMFERENCE = 596.9; // 2π × 95

// ===== EVENT LISTENERS =====
connectBtn.addEventListener('click', connectToServer);
teacherScreenShareBtn?.addEventListener('click', toggleTeacherScreenShare);
document.getElementById('chatAllBtn')?.addEventListener('click', () => setChatMode('all'));
document.getElementById('chatMultiBtn')?.addEventListener('click', () => {
    setChatMode(chatMode === 'multiple' ? 'all' : 'multiple');
});
document.getElementById('chatMultiSendBar')?.addEventListener('click', () => teacherChatInput?.focus());
teacherChatAttachBtn?.addEventListener('click', openTeacherChatAttachmentPicker);
teacherChatVoiceBtn?.addEventListener('click', toggleTeacherChatVoiceRecording);
teacherChatSendBtn?.addEventListener('click', sendTeacherChatMessage);

chatRecipientList?.addEventListener('click', (event) => {
    const row = event.target.closest('[data-chat-student]');
    if (!row) return;
    const studentId = row.getAttribute('data-chat-student');
    if (!studentId || !connectedStudents.has(studentId)) return;

    if (chatMode === 'multiple') {
        // Toggle group selection.
        if (selectedChatRecipients.has(studentId)) selectedChatRecipients.delete(studentId);
        else selectedChatRecipients.add(studentId);
        updateChatConversationHeader();
        renderChatRecipients();
        renderTeacherChatMessages();
    } else {
        // Open a private 1-to-1 conversation with this student.
        setChatMode('individual', connectedStudents.get(studentId));
        teacherChatInput?.focus();
    }
});

teacherChatInput?.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && !event.shiftKey) {
        event.preventDefault();
        sendTeacherChatMessage();
    }
});

teacherChatInput?.addEventListener('input', () => {
    if (!teacherChatInput) {
        return;
    }
    teacherChatInput.style.height = 'auto';
    const max = 160;
    teacherChatInput.style.height = `${Math.min(teacherChatInput.scrollHeight, max)}px`;
    updateChatControls();
});

teacherChatAttachmentInput?.addEventListener('change', handleTeacherChatAttachmentInputChange);
teacherChatAttachmentList?.addEventListener('click', handleTeacherChatAttachmentListClick);

renderChatRecipients();
renderTeacherChatMessages();
updateChatControls();

navItems.forEach(item => {
    item.addEventListener('click', (e) => {
        const viewName = e.currentTarget.getAttribute('data-view');
        switchView(viewName);
    });
});

logoutBtn.addEventListener('click', () => {
    clearTeacherSessionNotifications();
    closeTeacherSocket();
    teacherSocketHadConnection = false;
    resetUI();
});

setupTeacherNotificationPanel();

closePreviewBtn.addEventListener('click', () => void closePreview());

previewModal.addEventListener('click', (event) => {
    if (event.target === previewModal) {
        void closePreview();
    }
});

maximizePreviewBtn.addEventListener('click', togglePreviewFullscreen);
recordBtn.addEventListener('click', toggleRecording);

const dashboardRecordBtn = document.getElementById('dashboardRecordBtn');
if (dashboardRecordBtn) {
    dashboardRecordBtn.addEventListener('click', toggleRecording);
}

const gridRecordBtn = document.getElementById('gridRecordBtn');
if (gridRecordBtn) {
    gridRecordBtn.addEventListener('click', toggleGridRecording);
}

const recordAllBtn = document.getElementById('recordAllBtn');
if (recordAllBtn) {
    recordAllBtn.addEventListener('click', toggleGridRecordAll);
}

// Grid-recording selection checkboxes live on the (re-rendered) workstation cards,
// so use event delegation on the grid container.
if (workstationsGrid) {
    workstationsGrid.addEventListener('change', (event) => {
        const cb = event.target;
        if (!cb || !cb.matches || !cb.matches('[data-grid-select]')) {
            return;
        }
        const id = cb.getAttribute('data-grid-select');
        if (cb.checked) {
            gridRecordingSelected.add(id);
        } else {
            gridRecordingSelected.delete(id);
        }
        updateGridRecordButtonLabel();
    });
}

const recordStudentSelect = document.getElementById('recordStudentSelect');
if (recordStudentSelect) {
    recordStudentSelect.addEventListener('change', () => {
        if (isRecording) {
            return;
        }
        const studentId = recordStudentSelect.value;
        if (studentId && socket && socket.connected) {
            socket.emit('request-student-screen', { studentId });
        }
    });
}
controlToggleBtn.addEventListener('click', toggleControlMode);
mouseControlBtn.addEventListener('click', () => {
    if (!controlModeEnabled) {
        return;
    }

    mouseControlEnabled = !mouseControlEnabled;
    if (!mouseControlEnabled) {
        activeMouseButton = null;
    }
    updateInputToggleButtons();
});

keyboardControlBtn.addEventListener('click', () => {
    if (!controlModeEnabled) {
        return;
    }

    keyboardControlEnabled = !keyboardControlEnabled;
    if (!keyboardControlEnabled) {
        pressedKeys.clear();
    }
    updateInputToggleButtons();
});
shareMaterialBtn.addEventListener('click', shareMaterialToStudents);

// Screen share + freeze at the same time makes the student's screen glitch/blink
// (two fullscreen overlays fight for the display). Block freeze while sharing and
// tell the teacher why.
function blockFreezeWhileSharing() {
    if (!teacherScreenShareActive) {
        return false;
    }
    showConflictPopup(
        'Stop screen sharing first',
        'You are sharing your screen with the class right now. Freezing a student at the same time makes their screen flicker/blink, because the shared view and the freeze lock overlap. Please stop screen sharing, then freeze.'
    );
    return true;
}

// Lightweight one-off modal popup (no extra HTML needed).
function showConflictPopup(title, message) {
    const existing = document.getElementById('ldConflictPopup');
    if (existing) existing.remove();

    const overlay = document.createElement('div');
    overlay.id = 'ldConflictPopup';
    overlay.style.cssText = 'position:fixed;inset:0;z-index:99999;display:flex;align-items:center;justify-content:center;background:rgba(0,0,0,.55);backdrop-filter:blur(3px);padding:24px;';
    // Fixed dark card + explicit light text so it's always readable regardless of the
    // teacher's light/dark theme (var(--text) is dark in light mode → was invisible).
    overlay.innerHTML = `
        <div style="max-width:430px;width:100%;background:#1a2236;border:1px solid rgba(255,255,255,.14);border-radius:16px;box-shadow:0 24px 60px rgba(0,0,0,.55);overflow:hidden;font-family:inherit;">
            <div style="display:flex;align-items:center;gap:12px;padding:18px 20px;background:linear-gradient(135deg,rgba(245,158,11,.28),rgba(239,68,68,.16));border-bottom:1px solid rgba(255,255,255,.1);">
                <div style="width:42px;height:42px;border-radius:12px;display:flex;align-items:center;justify-content:center;background:linear-gradient(135deg,#f59e0b,#ef4444);color:#fff;font-size:18px;flex-shrink:0;"><i class="fa-solid fa-triangle-exclamation"></i></div>
                <div style="font-size:15px;font-weight:800;color:#f8fafc;line-height:1.25;">${title}</div>
            </div>
            <div style="padding:16px 20px;font-size:13.5px;line-height:1.55;color:#e2e8f0;">${message}</div>
            <div style="padding:0 20px 18px;display:flex;justify-content:flex-end;">
                <button id="ldConflictPopupOk" style="background:linear-gradient(135deg,#6366f1,#8b5cf6);color:#fff;border:none;border-radius:9px;padding:8px 18px;font-size:13px;font-weight:700;font-family:inherit;cursor:pointer;">Got it</button>
            </div>
        </div>`;
    document.body.appendChild(overlay);
    const close = () => overlay.remove();
    overlay.addEventListener('click', (e) => { if (e.target === overlay) close(); });
    overlay.querySelector('#ldConflictPopupOk')?.addEventListener('click', close);
}

freezeBtn.addEventListener('click', () => {
    if (!socket || !socket.connected || !activePreviewStudentId) {
        return;
    }
    if (blockFreezeWhileSharing()) return;

    socket.emit('freeze-student', { studentId: activePreviewStudentId });
});

unfreezeBtn.addEventListener('click', () => {
    if (!socket || !socket.connected || !activePreviewStudentId) {
        return;
    }

    socket.emit('unfreeze-student', { studentId: activePreviewStudentId });
});

document.getElementById('pdfZoomOutBtn')?.addEventListener('click', () => setPdfZoom(pdfZoom - 0.25));
document.getElementById('pdfZoomInBtn')?.addEventListener('click', () => setPdfZoom(pdfZoom + 0.25));
document.getElementById('pdfZoomFitBtn')?.addEventListener('click', () => setPdfZoom(1));

// Ctrl + mouse wheel to zoom, like a normal PDF viewer.
pdfScrollArea?.addEventListener('wheel', (e) => {
    if (!e.ctrlKey) {
        return;
    }
    e.preventDefault();
    setPdfZoom(pdfZoom + (e.deltaY < 0 ? 0.1 : -0.1));
}, { passive: false });

function closePdfViewer() {
    pdfViewerModal.classList.remove('active');
    currentPdfDoc = null;
    if (pdfPagesContainer) {
        pdfPagesContainer.innerHTML = '';
    }
    if (pdfDocumentEl) {
        pdfDocumentEl.style.width = '';
        pdfDocumentEl.style.height = '';
    }
    if (pdfLoadErrorEl) {
        pdfLoadErrorEl.hidden = true;
    }
    currentViewingFilename = null;
    if (pdfAnnotationInput) pdfAnnotationInput.value = '';
    clearDrawing();
    marksDirty = false;
    updateSaveMarksButton();
}
closePdfViewerBtn.addEventListener('click', closePdfViewer);

// Save button: persist the current marks into the app (only enabled when dirty).
document.getElementById('savePdfMarksBtn')?.addEventListener('click', () => {
    if (!marksDirty || !currentViewingFilename) {
        return;
    }
    persistMarksToApp(currentViewingFilename);
    showNotification('Marks saved');
});

// Exam timer controls
startExamBtn.addEventListener('click', startExamTimer);
pauseExamBtn.addEventListener('click', pauseExamTimer);
resetExamBtn.addEventListener('click', resetExamTimer);

document.querySelectorAll('.preset-btn').forEach(btn => {
    btn.addEventListener('click', () => {
        const minutes = parseInt(btn.dataset.min);
        examHoursInput.value = String(Math.floor(minutes / 60)).padStart(2, '0');
        examMinutesInput.value = String(minutes % 60).padStart(2, '0');
        examSecondsInput.value = '00';
        document.querySelectorAll('.preset-btn').forEach(b => b.classList.remove('active-preset'));
        btn.classList.add('active-preset');
    });
});

// Spinner arrow buttons (up/down) for exam time inputs
let _spinInterval = null;
let _spinTimeout = null;

function _spinField(targetId, direction) {
    const input = document.getElementById(targetId);
    if (!input || input.disabled) return;
    const max = parseInt(input.max);
    const min = parseInt(input.min);
    let val = parseInt(input.value) || 0;
    val = direction === 'up' ? (val >= max ? min : val + 1) : (val <= min ? max : val - 1);
    input.value = String(val).padStart(2, '0');
    document.querySelectorAll('.preset-btn').forEach(b => b.classList.remove('active-preset'));
}

function _stopSpin() {
    clearTimeout(_spinTimeout);
    clearInterval(_spinInterval);
    _spinInterval = null;
    _spinTimeout = null;
}

document.querySelectorAll('.eti-arrow').forEach(btn => {
    const tid = btn.dataset.target;
    const dir = btn.dataset.spin;
    btn.addEventListener('click', () => _spinField(tid, dir));
    btn.addEventListener('mousedown', (e) => {
        e.preventDefault();
        _spinTimeout = setTimeout(() => {
            _spinInterval = setInterval(() => _spinField(tid, dir), 75);
        }, 450);
    });
    btn.addEventListener('mouseup', _stopSpin);
    btn.addEventListener('mouseleave', _stopSpin);
});

// Select-all on focus & clear active preset on manual input
[examHoursInput, examMinutesInput, examSecondsInput].forEach(inp => {
    inp.addEventListener('focus', () => inp.select());
    inp.addEventListener('blur', () => {
        const max = parseInt(inp.max);
        let v = parseInt(inp.value) || 0;
        if (v > max) v = max;
        if (v < 0) v = 0;
        inp.value = String(v).padStart(2, '0');
    });
    inp.addEventListener('input', () => {
        document.querySelectorAll('.preset-btn').forEach(b => b.classList.remove('active-preset'));
    });
});

// ===== DRAWING LAYER & PDF.JS VIEWER =====

const HIGHLIGHT_BAND_PX = 18;     // thickness of one highlighted line
const HIGHLIGHT_ROW_PITCH = 27;   // approx text line-to-line spacing (band + gap)

function hexToRgba(hex, alpha) {
    const h = String(hex || '#ffff00').replace('#', '');
    if (h.length !== 6) {
        return `rgba(255, 255, 0, ${alpha})`;
    }
    const r = parseInt(h.slice(0, 2), 16);
    const g = parseInt(h.slice(2, 4), 16);
    const b = parseInt(h.slice(4, 6), 16);
    return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

let pdfJsLibSingleton = null;
let pdfJsLoadError = null;

function getPdfJsLib() {
    if (pdfJsLibSingleton) {
        return pdfJsLibSingleton;
    }
    const path = require('path');
    const fs = require('fs');
    const libCandidates = [
        'pdfjs-dist/legacy/build/pdf.js',
        'pdfjs-dist/build/pdf.js',
        'pdfjs-dist'
    ];
    let pdfjsLib = null;
    let lastErr = null;
    for (const spec of libCandidates) {
        try {
            pdfjsLib = require(spec);
            if (pdfjsLib) break;
        } catch (err) {
            lastErr = err;
        }
    }
    if (!pdfjsLib) {
        pdfJsLoadError = lastErr;
        console.error('[pdfjs] Failed to load pdfjs-dist:', lastErr);
        return null;
    }
    try {
        const workerCandidates = [
            path.join(__dirname, '..', 'node_modules', 'pdfjs-dist', 'legacy', 'build', 'pdf.worker.min.js'),
            path.join(__dirname, '..', 'node_modules', 'pdfjs-dist', 'legacy', 'build', 'pdf.worker.js'),
            path.join(__dirname, 'node_modules', 'pdfjs-dist', 'legacy', 'build', 'pdf.worker.min.js'),
            path.join(__dirname, '..', 'node_modules', 'pdfjs-dist', 'build', 'pdf.worker.min.js'),
            path.join(__dirname, '..', 'node_modules', 'pdfjs-dist', 'build', 'pdf.worker.js'),
            path.join(__dirname, 'node_modules', 'pdfjs-dist', 'build', 'pdf.worker.min.js')
        ];
        let workerPath = workerCandidates.find((p) => fs.existsSync(p));
        if (!workerPath) {
            try { workerPath = require.resolve('pdfjs-dist/legacy/build/pdf.worker.min.js'); } catch (_e) { /* ignore */ }
        }
        if (!workerPath) {
            try { workerPath = require.resolve('pdfjs-dist/build/pdf.worker.min.js'); } catch (_e) { /* ignore */ }
        }
        if (workerPath && pdfjsLib.GlobalWorkerOptions) {
            pdfjsLib.GlobalWorkerOptions.workerSrc = workerPath;
        }
    } catch (err) {
        console.warn('[pdfjs] Could not configure worker:', err);
    }
    pdfJsLibSingleton = pdfjsLib;
    return pdfJsLibSingleton;
}

function syncPdfDrawingCanvasSize() {
    const doc = pdfDocumentEl || document.getElementById('pdfDocument');
    if (!doc || !pdfDrawingCanvas) {
        return;
    }
    const w = Math.floor(doc.clientWidth);
    const h = Math.floor(doc.clientHeight);
    if (w < 2 || h < 2) {
        return;
    }
    pdfDrawingCanvas.width = w;
    pdfDrawingCanvas.height = h;
    pdfDrawingCanvas.style.width = `${w}px`;
    pdfDrawingCanvas.style.height = `${h}px`;
}

// Loaded document + current zoom kept so the zoom controls can re-render pages
// without re-fetching. Default shows pages at a comfortable centered width (like
// a normal desktop PDF viewer), not stretched edge-to-edge.
let currentPdfDoc = null;
let pdfZoom = 1;
const PDF_BASE_MAX_WIDTH = 850;   // page width at 100% on wide screens (centered)
const PDF_ZOOM_MIN = 0.5;
const PDF_ZOOM_MAX = 3;

async function renderPdfIntoViewer(pdfUrl) {
    const container = pdfPagesContainer || document.getElementById('pdfPagesContainer');
    const docEl = pdfDocumentEl || document.getElementById('pdfDocument');
    const errEl = pdfLoadErrorEl || document.getElementById('pdfLoadError');

    if (errEl) {
        errEl.hidden = true;
        errEl.textContent = '';
    }
    if (container) {
        container.innerHTML = '';
    }

    const pdfjsLib = getPdfJsLib();
    if (!pdfjsLib || !container || !docEl) {
        if (errEl) {
            errEl.hidden = false;
            const detail = pdfJsLoadError ? ` (${pdfJsLoadError.message || pdfJsLoadError})` : '';
            errEl.textContent = `PDF engine not available${detail}. In the teacher-app folder run "npm install pdfjs-dist@3.11.174" and restart ProDesk Teacher.`;
        }
        return;
    }

    try {
        const loadingTask = pdfjsLib.getDocument({ url: pdfUrl, withCredentials: false });
        currentPdfDoc = await loadingTask.promise;
        pdfZoom = 1;
        updatePdfZoomLabel();
        await renderPdfPages();
    } catch (err) {
        console.error('PDF load failed:', err);
        if (errEl) {
            errEl.hidden = false;
            errEl.textContent = `Could not load PDF: ${err.message || String(err)}`;
        }
    }
}

// Render every page of the currently-loaded document at the current zoom.
async function renderPdfPages() {
    const container = pdfPagesContainer || document.getElementById('pdfPagesContainer');
    const docEl = pdfDocumentEl || document.getElementById('pdfDocument');
    const errEl = pdfLoadErrorEl || document.getElementById('pdfLoadError');
    const scrollArea = pdfScrollArea || document.getElementById('pdfScrollArea');
    if (!currentPdfDoc || !container || !docEl) {
        return;
    }

    container.innerHTML = '';
    const pdf = currentPdfDoc;
    const pad = 24;
    const gap = 14;
    const dpr = window.devicePixelRatio || 1;
    // Fit to the available width but cap it so pages are centered with margins
    // on wide screens (the usual PDF-viewer look), then apply the zoom factor.
    const availWidth = Math.max(220, (scrollArea ? scrollArea.clientWidth : 900) - pad * 2);
    const baseWidth = Math.min(availWidth, PDF_BASE_MAX_WIDTH);
    const targetCssWidth = Math.max(160, Math.round(baseWidth * pdfZoom));

    try {
        for (let num = 1; num <= pdf.numPages; num++) {
            const page = await pdf.getPage(num);
            const base = page.getViewport({ scale: 1 });
            const cssScale = targetCssWidth / base.width;
            // Render at device-pixel resolution for crisp text, display at CSS size.
            const viewport = page.getViewport({ scale: cssScale * dpr });
            const canvas = document.createElement('canvas');
            canvas.className = 'pdf-page-canvas';
            const ctx = canvas.getContext('2d', { alpha: false });
            canvas.width = Math.floor(viewport.width);
            canvas.height = Math.floor(viewport.height);
            canvas.style.width = `${targetCssWidth}px`;
            canvas.style.height = `${Math.round(targetCssWidth * base.height / base.width)}px`;
            if (num > 1) {
                canvas.style.marginTop = `${gap}px`;
            }
            await page.render({ canvasContext: ctx, viewport }).promise;
            container.appendChild(canvas);
        }

        docEl.style.width = `${targetCssWidth}px`;
        docEl.style.height = `${container.scrollHeight}px`;

        syncPdfDrawingCanvasSize();
        redrawCanvas();
    } catch (err) {
        console.error('PDF render failed:', err);
        if (errEl) {
            errEl.hidden = false;
            errEl.textContent = `Could not render PDF: ${err.message || String(err)}`;
        }
    }
}

function updatePdfZoomLabel() {
    const el = document.getElementById('pdfZoomLabel');
    if (el) {
        el.textContent = `${Math.round(pdfZoom * 100)}%`;
    }
}

async function setPdfZoom(value) {
    const next = Math.min(PDF_ZOOM_MAX, Math.max(PDF_ZOOM_MIN, Math.round(value * 100) / 100));
    if (next === pdfZoom) {
        return;
    }
    pdfZoom = next;
    updatePdfZoomLabel();
    if (currentPdfDoc) {
        await renderPdfPages();
    }
}

function initDrawingCanvas() {
    const resizeCanvas = () => {
        syncPdfDrawingCanvasSize();
        redrawCanvas();
    };

    window.addEventListener('resize', resizeCanvas);
    const observer = new MutationObserver(() => {
        if (pdfViewerModal.classList.contains('active')) {
            setTimeout(resizeCanvas, 80);
        }
    });
    observer.observe(pdfViewerModal, { attributes: true, attributeFilter: ['class'] });

    resizeCanvas();

    pdfDrawingCanvas.addEventListener('mousedown', (e) => {
        if (!drawingTool) {
            return;
        }

        isDrawing = true;
        markMarksDirty();
        const rect = pdfDrawingCanvas.getBoundingClientRect();
        let x = (e.clientX - rect.left) / rect.width;
        let y = (e.clientY - rect.top) / rect.height;

        if (drawingTool === 'highlight') {
            // Free highlight that follows the cursor across multiple lines
            // (like the Edge/Chrome PDF highlighter), not locked to one row.
            currentStroke = {
                tool: 'highlight',
                color: drawingColor,
                width: HIGHLIGHT_BAND_PX,
                points: [{ x, y }]
            };
            drawingStrokes.push(currentStroke);
            redrawCanvas();
            return;
        }

        currentStroke = {
            tool: drawingTool,
            color: drawingColor,
            width: drawingTool === 'eraser' ? 30 : 4,
            points: [{ x, y }]
        };

        drawingStrokes.push(currentStroke);
        startStroke(x * pdfDrawingCanvas.width, y * pdfDrawingCanvas.height);
    });

    pdfDrawingCanvas.addEventListener('mousemove', (e) => {
        if (!isDrawing || !drawingTool) {
            return;
        }

        const rect = pdfDrawingCanvas.getBoundingClientRect();
        let x = (e.clientX - rect.left) / rect.width;
        let y = (e.clientY - rect.top) / rect.height;

        currentStroke.points.push({ x, y });
        if (drawingTool === 'highlight') {
            // Redraw the whole stroke each move so the translucent marker stays a
            // single, evenly-shaded band even when it overlaps itself.
            redrawCanvas();
        } else {
            addPointToStroke(x * pdfDrawingCanvas.width, y * pdfDrawingCanvas.height);
        }

        if (socket && socket.connected && currentViewingFilename) {
            socket.emit('pdf-draw-point', {
                filename: currentViewingFilename,
                tool: drawingTool,
                color: drawingColor,
                width: currentStroke.width,
                point: { x, y }
            });
        }
    });

    pdfDrawingCanvas.addEventListener('mouseup', () => {
        if (!isDrawing) {
            return;
        }
        isDrawing = false;

        if (socket && socket.connected && currentViewingFilename) {
            socket.emit('pdf-draw-end', {
                filename: currentViewingFilename
            });
        }
    });

    pdfDrawingCanvas.addEventListener('mouseleave', () => {
        if (isDrawing) {
            isDrawing = false;
            if (socket && socket.connected && currentViewingFilename) {
                socket.emit('pdf-draw-end', { filename: currentViewingFilename });
            }
        }
    });
}

function startStroke(px, py) {
    const ctx = pdfDrawingCanvas.getContext('2d', { alpha: true });
    ctx.beginPath();
    ctx.moveTo(px, py);
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';

    if (drawingTool === 'eraser') {
        ctx.globalCompositeOperation = 'destination-out';
        ctx.lineWidth = 30;
    } else {
        ctx.globalCompositeOperation = 'source-over';
        ctx.strokeStyle = drawingColor;
        ctx.lineWidth = 4;
    }
}

function addPointToStroke(px, py) {
    // Highlight is rendered via redrawCanvas (single translucent stroke); this
    // incremental path is only for the brush and eraser.
    const ctx = pdfDrawingCanvas.getContext('2d');
    ctx.lineTo(px, py);
    ctx.stroke();
}

function redrawCanvas() {
    const ctx = pdfDrawingCanvas.getContext('2d');
    const cw = pdfDrawingCanvas.width;
    const ch = pdfDrawingCanvas.height;
    ctx.clearRect(0, 0, cw, ch);

    drawingStrokes.forEach((stroke) => {
        if (stroke.tool === 'highlight') {
            if (stroke.points.length === 0) {
                return;
            }
            // Text-selection style: every row is a STRAIGHT horizontal band. Use the
            // anchor (first point) and the cursor (last point). First line runs from
            // the start to the right edge, the lines between are a full-width block,
            // and the last line runs from the left edge to the cursor.
            const band = stroke.width || HIGHLIGHT_BAND_PX;
            const half = band / 2;
            const a = stroke.points[0];
            const c = stroke.points[stroke.points.length - 1];
            const ax = a.x * cw, ay = a.y * ch;
            const cx = c.x * cw, cy = c.y * ch;
            let topX, topY, botX, botY;
            if (cy >= ay) { topX = ax; topY = ay; botX = cx; botY = cy; }
            else { topX = cx; topY = cy; botX = ax; botY = ay; }

            ctx.globalCompositeOperation = 'source-over';
            ctx.fillStyle = hexToRgba(stroke.color, 0.38);
            const left = 0;
            const right = cw;

            const span = botY - topY;
            if (span <= HIGHLIGHT_ROW_PITCH * 0.6) {
                // Same line — a single straight band between the two x positions.
                const x1 = Math.min(ax, cx);
                const x2 = Math.max(ax, cx);
                const yMid = (topY + botY) / 2;
                ctx.fillRect(x1, yMid - half, Math.max(x2 - x1, 1), band);
            } else {
                // Multiple lines: one straight band PER ROW with a gap between rows
                // (so the blank space between text lines is NOT filled). Rows are
                // spread evenly so the first and last land on the start/end lines.
                const rows = Math.max(1, Math.round(span / HIGHLIGHT_ROW_PITCH));
                for (let k = 0; k <= rows; k++) {
                    const ry = topY + (span * k) / rows;
                    let x1, x2;
                    if (k === 0) { x1 = topX; x2 = right; }       // first line: start -> right edge
                    else if (k === rows) { x1 = left; x2 = botX; } // last line: left edge -> cursor
                    else { x1 = left; x2 = right; }                // middle lines: full width
                    ctx.fillRect(x1, ry - half, Math.max(x2 - x1, 1), band);
                }
            }
            return;
        }

        ctx.beginPath();
        if (stroke.tool === 'eraser') {
            ctx.globalCompositeOperation = 'destination-out';
        } else {
            ctx.globalCompositeOperation = 'source-over';
            ctx.strokeStyle = stroke.color;
        }
        ctx.lineWidth = stroke.width;
        ctx.lineCap = 'round';
        ctx.lineJoin = 'round';

        stroke.points.forEach((p, index) => {
            const px = p.x * cw;
            const py = p.y * ch;
            if (index === 0) {
                ctx.moveTo(px, py);
            } else {
                ctx.lineTo(px, py);
            }
        });
        ctx.stroke();
    });

    ctx.globalCompositeOperation = 'source-over';
}

function clearDrawing() {
    drawingStrokes = [];
    markMarksDirty();
    const ctx = pdfDrawingCanvas.getContext('2d');
    ctx.clearRect(0, 0, pdfDrawingCanvas.width, pdfDrawingCanvas.height);

    if (socket && socket.connected && currentViewingFilename) {
        socket.emit('pdf-draw-clear', { filename: currentViewingFilename });
    }
}

function deactivatePdfDrawingModes() {
    drawingTool = null;
    drawModeBtn?.classList.remove('active');
    highlightModeBtn?.classList.remove('active');
    eraseModeBtn?.classList.remove('active');
}

// Toolbar Handlers
drawModeBtn.addEventListener('click', () => {
    if (drawingTool === 'brush') {
        drawingTool = null;
        drawModeBtn.classList.remove('active');
    } else {
        drawingTool = 'brush';
        drawModeBtn.classList.add('active');
        eraseModeBtn?.classList.remove('active');
        highlightModeBtn?.classList.remove('active');
    }
    updateToolState();
});

highlightModeBtn?.addEventListener('click', () => {
    if (drawingTool === 'highlight') {
        drawingTool = null;
        highlightModeBtn.classList.remove('active');
    } else {
        drawingTool = 'highlight';
        highlightModeBtn.classList.add('active');
        drawModeBtn?.classList.remove('active');
        eraseModeBtn?.classList.remove('active');
    }
    updateToolState();
});

eraseModeBtn.addEventListener('click', () => {
    if (drawingTool === 'eraser') {
        drawingTool = null;
        eraseModeBtn.classList.remove('active');
    } else {
        drawingTool = 'eraser';
        eraseModeBtn.classList.add('active');
        drawModeBtn.classList.remove('active');
        highlightModeBtn?.classList.remove('active');
    }
    updateToolState();
});

clearDrawingBtn.addEventListener('click', () => {
    if (confirm('Clear all drawings on this PDF?')) {
        clearDrawing();
    }
});

colorCircles.forEach(circle => {
    circle.addEventListener('click', () => {
        drawingColor = circle.dataset.color;
        colorCircles.forEach(c => c.classList.remove('active'));
        circle.classList.add('active');
        if (drawingTool !== 'brush' && drawingTool !== 'highlight') {
            drawingTool = 'brush';
            drawModeBtn.classList.add('active');
            eraseModeBtn.classList.remove('active');
            highlightModeBtn?.classList.remove('active');
            updateToolState();
        }
    });
});

// Initialize canvas
initDrawingCanvas();

savePdfAnnotationBtn?.addEventListener('click', () => {
    if (!currentViewingFilename || !socket || !socket.connected) {
        return;
    }

    const annotation = (pdfAnnotationInput?.value || '').trim();
    if (!annotation) {
        alert('Please enter some marks or annotations.');
        return;
    }

    socket.emit('pdf-annotation', {
        filename: currentViewingFilename,
        annotation: annotation
    });

    alert('Annotations sent to all students viewing this PDF!');
});

document.addEventListener('keydown', (event) => {
    // Escape always closes the preview — never forwarded to student
    if (event.key === 'Escape') {
        if (previewModal.classList.contains('active')) {
            event.preventDefault();
            void closePreview();
        }
        return;
    }

    if (previewModal.classList.contains('active') && controlModeEnabled && keyboardControlEnabled) {
        const keyPayload = mapKeyboardEventToRobot(event);
        if (keyPayload) {
            event.preventDefault();
            const keySignature = `${keyPayload.key}|${(keyPayload.modifier || []).join('+')}`;
            if (!pressedKeys.has(keySignature)) {
                pressedKeys.add(keySignature);
                emitRemoteControl('key-down', keyPayload);
            }
        }
    }

});

document.addEventListener('keyup', (event) => {
    if (event.key === 'Escape') return; // reserved for closing preview
    if (!previewModal.classList.contains('active') || !controlModeEnabled || !keyboardControlEnabled) {
        return;
    }

    const keyPayload = mapKeyboardEventToRobot(event);
    if (!keyPayload) {
        return;
    }

    event.preventDefault();
    const keySignature = `${keyPayload.key}|${(keyPayload.modifier || []).join('+')}`;
    pressedKeys.delete(keySignature);
    emitRemoteControl('key-up', keyPayload);
});

document.addEventListener('fullscreenchange', () => {
    updateMaximizePreviewButton();
});

previewBody.addEventListener('mousemove', (event) => {
    if (!controlModeEnabled || !mouseControlEnabled) {
        return;
    }

    // Move the instant local pointer with EVERY event (unthrottled) so control feels
    // immediate — the streamed video (with the student's real cursor) lags behind.
    if (previewControlCursor) {
        const rect = previewBody.getBoundingClientRect();
        previewControlCursor.style.left = `${event.clientX - rect.left}px`;
        previewControlCursor.style.top = `${event.clientY - rect.top}px`;
    }

    const now = Date.now();
    if (now - lastMouseMoveSentAt < 16) {
        return;
    }
    lastMouseMoveSentAt = now;

    const point = getNormalizedPreviewPoint(event);
    if (!point) {
        return;
    }

    emitRemoteControl('mouse-move', {
        x: point.x,
        y: point.y,
        normalized: true
    });
});

previewBody.addEventListener('mousedown', (event) => {
    if (!controlModeEnabled || !mouseControlEnabled) {
        return;
    }

    event.preventDefault();
    releaseActiveMouseButton('pre-mousedown-reset');

    // Snap the remote cursor to the EXACT click point first. The mousemove
    // handler is throttled (30ms), so the last sent position can be a few px
    // stale — enough to miss tiny targets like the window minimize/maximize/
    // close buttons. Sending an unthrottled move right before the press fixes it.
    const point = getNormalizedPreviewPoint(event);
    if (point) {
        lastMouseMoveSentAt = Date.now();
        emitRemoteControl('mouse-move', { x: point.x, y: point.y, normalized: true });
    }

    const button = getMouseButtonName(event.button);
    activeMouseButton = button;
    emitRemoteControl('mouse-toggle', { button, down: true });

    clearMouseReleaseSafetyTimer();
    mouseReleaseSafetyTimer = setTimeout(() => {
        releaseActiveMouseButton('safety-timeout');
    }, 450);
});

document.addEventListener('mouseup', (event) => {
    if (!controlModeEnabled || !mouseControlEnabled || !activePreviewStudentId || !activeMouseButton) {
        return;
    }

    event.preventDefault();
    releaseActiveMouseButton('mouseup');
});

window.addEventListener('blur', () => {
    releaseActiveMouseButton('window-blur');
});

document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible') {
        releaseActiveMouseButton('visibility-hidden');
    }
});

previewBody.addEventListener('wheel', (event) => {
    if (!controlModeEnabled || !mouseControlEnabled) {
        return;
    }

    event.preventDefault();
    const amount = Math.max(-20, Math.min(20, Math.round(-event.deltaY / 12)));
    if (amount !== 0) {
        emitRemoteControl('mouse-scroll', { x: 0, y: amount });
    }
}, { passive: false });

previewBody.addEventListener('contextmenu', (event) => {
    if (controlModeEnabled) {
        event.preventDefault();
    }
});

// ===== MAIN FUNCTIONS =====

/**
 * Connect to server and register as teacher
 */
async function connectToServer() {
    teacherName = teacherNameInput.value.trim();
    serverUrl = serverAddressInput.value.trim();

    if (!serverUrl) {
        alert('Please enter the teacher/server PC IP address first.');
        return;
    }

    localStorage.setItem('serverUrl', serverUrl); // Save for next time

    if (!teacherName) {
        alert('Please enter your name');
        return;
    }

    closeTeacherSocket();
    teacherSocketHadConnection = false;

    const socketUrl = await resolveTeacherSocketUrl();
    if (embeddedServerRunning && socketUrl !== serverUrl) {
        console.log(`[CONNECT] Embedded server on this PC — connecting via ${socketUrl}`);
    }

    updateConnectionStatus('Connecting...', false);
    connectBtn.disabled = true;
    connectBtn.textContent = 'Connecting...';

    try {
        socket = io(socketUrl, {
            transports: ['websocket', 'polling'],
            reconnection: true,
            reconnectionDelay: 1000,
            reconnectionDelayMax: 10000,
            reconnectionAttempts: Infinity,
            timeout: 20000
        });

        socket.on('connect', async () => {
            console.log('Connected to server');
            teacherSocketHadConnection = true;
            updateConnectionStatus('Connected', true);

            // Register as teacher with the shared auth token (only this app knows it),
            // so no other device on the LAN can pose as the teacher. Must complete
            // before the teacher-only get-students/get-materials below.
            let token = '';
            try { token = await ipcRenderer.invoke('get-teacher-token'); } catch (_) { /* none */ }
            socket.emit('register-teacher', {
                name: teacherName,
                role: 'teacher',
                token
            });

            // Request currently connected students only
            socket.emit('get-students');
            socket.emit('get-materials');
            socket.emit('get-announcements');

            // Hide connection section and show dashboard
            connectionSection.style.display = 'none';
            dashboardView.style.display = 'block';
            currentView = 'dashboard';

            chatMessages = [];
            selectedChatRecipients = new Set();
            renderChatRecipients();
            renderTeacherChatMessages();
            updateChatControls();
            updateTeacherScreenShareButton();

            pushTeacherSessionNotify('system', 'Connected to server', serverUrl, {
                toast: true,
                toastVariant: 'default',
                dedupeKey: 'connect-ok'
            });

            // Update teacher name display
            teacherDisplayName.textContent = teacherName;

            // Switch to dashboard view
            switchView('dashboard');
            updateBulkFreezeButtons();
            syncRecordStudentDropdown();
        });

        socket.on('teacher-auth-failed', () => {
            updateConnectionStatus('Auth failed', false);
            showNotification('Teacher authentication failed — restart the Teacher app (token mismatch).');
        });

        socket.on('disconnect', (reason) => {
            console.log('Disconnected from server:', reason);

            if (socket && socket.active) {
                updateConnectionStatus('Reconnecting...', false);
                return;
            }

            pushTeacherSessionNotify('system', 'Disconnected from server', 'Session ended or network lost', {
                toast: true,
                toastVariant: 'warning',
                dedupeKey: 'socket-disconnect'
            });
            updateConnectionStatus('Disconnected', false);
            resetUI();
            updateBulkFreezeButtons();
        });

        socket.io.on('reconnect_failed', () => {
            console.error('Socket reconnection exhausted');
            updateConnectionStatus('Connection Failed', false);
            connectBtn.disabled = false;
            connectBtn.textContent = 'Connect to Server';
            updateTeacherScreenShareButton();
            updateChatControls();
            resetUI();
            showNotification('Lost connection to server. Click Connect to Server to retry.');
        });

        socket.on('connect_error', (error) => {
            console.error('Connection error:', error);

            if (socket && (socket.active || teacherSocketHadConnection)) {
                updateConnectionStatus('Reconnecting...', false);
                return;
            }

            updateConnectionStatus('Connection Failed', false);
            connectBtn.disabled = false;
            connectBtn.textContent = 'Connect to Server';
            updateTeacherScreenShareButton();
            updateChatControls();

            if (!teacherServerFallbackAttempted && !embeddedServerRunning) {
                const fallbackUrl = `http://${getLocalIPAddress()}:3001`;
                if (fallbackUrl !== serverUrl) {
                    teacherServerFallbackAttempted = true;
                    serverUrl = fallbackUrl;
                    serverAddressInput.value = fallbackUrl;
                    localStorage.setItem('serverUrl', fallbackUrl);
                    showNotification(`Retrying with ${fallbackUrl}`);
                    setTimeout(() => connectToServer(), 250);
                    return;
                }
            }

            const hint = embeddedServerRunning
                ? 'Could not reach the embedded server on this PC. Restart the teacher app.'
                : 'Failed to connect. Use http://localhost:3001 on the teacher PC, or the LAN IP shown in Settings.';
            showNotification(hint);
        });

        // Receive all workstations
        socket.on('all-workstations', (workstations) => {
            console.log('Received workstations:', workstations);
            syncConnectedStudents(workstations);
            updateDashboard();
        });

        socket.on('students-list', (students) => {
            console.log('Received students list:', students);
            syncConnectedStudents(students);
            updateDashboard();
            renderChatRecipients();
            renderTeacherChatMessages();
            updatePerStudentStudentDropdown();
        });

        socket.on('student-roster', (data) => {
            if (data && Array.isArray(data.roster)) {
                studentRosterData = data.roster;
                saveStudentRoster();
                renderStudentRoster();
            }
        });

        socket.on('student-roster-updated', (data) => {
            if (data && Array.isArray(data.roster)) {
                studentRosterData = data.roster;
                saveStudentRoster();
                renderStudentRoster();
                updateDashboard();
            }
        });

        // New student connected
        socket.on('student-connected', (workstation) => {
            console.log('Student connected:', workstation);
            const normalized = upsertConnectedStudent(workstation);
            connectedStudents.set(normalized.student_id, normalized);
            updateDashboard();
            syncRecordStudentDropdown();
            updatePerStudentStudentDropdown();
            renderChatRecipients();
            renderTeacherChatMessages();
            const pcLabel = normalized.workstation_id || 'Unknown PC';
            pushTeacherSessionNotify('join', `${normalized.student_name} joined`, pcLabel, {
                toast: true,
                toastVariant: 'success',
                dedupeKey: `join:${normalized.student_id}`
            });
        });

        socket.on('student-joined', (student) => {
            console.log('Student joined:', student);
            const normalized = upsertConnectedStudent(student);
            connectedStudents.set(normalized.student_id, normalized);
            updateDashboard();
            syncRecordStudentDropdown();
            renderChatRecipients();
            renderTeacherChatMessages();
            const pcLabel = normalized.workstation_id || 'Unknown PC';
            pushTeacherSessionNotify('join', `${normalized.student_name} joined`, pcLabel, {
                toast: true,
                toastVariant: 'success',
                dedupeKey: `join:${normalized.student_id}`
            });
        });

        // Student status updated
        socket.on('student-status-changed', (data) => {
            console.log('Student status changed:', data);
            const ws = connectedStudents.get(data.student_id);
            if (ws) {
                ws.status = data.status;
                updateDashboard();
                renderChatRecipients();
                renderTeacherChatMessages();
            }
        });

        // Student app updated
        socket.on('student-app-changed', (data) => {
            console.log('Student app changed:', data);
            const ws = connectedStudents.get(data.student_id);
            if (ws) {
                ws.current_app = data.app;
                updateDashboard();
            }
        });

        // Activity update - includes activity history
        socket.on('student-activity', (data) => {
            console.log('Student activity:', data);

            if (currentView !== 'activity-report') {
                return;
            }

            const selectedStudentId = document.getElementById('studentSelectReport')?.value || '';

            // Refresh the report when:
            //   - "All Students" is selected (we always show every transition), or
            //   - the changed student matches the currently selected one.
            if (!selectedStudentId || selectedStudentId === data.studentId) {
                displayActivityReport(selectedStudentId);
            }
        });

        // Student disconnected
        socket.on('student-disconnected', (data) => {
            console.log('Student disconnected:', data);
            const sid = data.student_id;
            const ws = connectedStudents.get(sid);
            const name = ws?.student_name || data.name || data.student_name || 'Student';
            const pcLabel = ws?.workstation_id || data.workstation_id || '';
            handleRecordingStudentDisconnected(sid);
            connectedStudents.delete(sid);
            updateDashboard();
            syncRecordStudentDropdown();
            updatePerStudentStudentDropdown();
            renderChatRecipients();
            renderTeacherChatMessages();
            // `silent` = the server evicted a stale duplicate of a PC that just reconnected;
            // it's a replacement, not a real departure, so don't show a "left" toast.
            if (!data.silent) {
                pushTeacherSessionNotify('leave', `${name} left`, pcLabel || 'Left the session', {
                    toast: true,
                    toastVariant: 'danger',
                    dedupeKey: `leave:${sid}`
                });
            }
        });

        socket.on('student-left', (data) => {
            console.log('Student left:', data);
            const studentId = data.student_id || data.id;
            const ws = connectedStudents.get(studentId);
            const name = ws?.student_name || data.name || 'Student';
            const pcLabel = ws?.workstation_id || '';
            handleRecordingStudentDisconnected(studentId);
            connectedStudents.delete(studentId);
            updateDashboard();
            syncRecordStudentDropdown();
            renderChatRecipients();
            renderTeacherChatMessages();
            pushTeacherSessionNotify('leave', `${name} left`, pcLabel || 'Left the session', {
                toast: true,
                toastVariant: 'danger',
                dedupeKey: `leave:${studentId}`
            });
        });

        socket.on('teacher-joined', (teacherInfo) => {
            if (!teacherInfo || !socket || teacherInfo.id === socket.id) {
                return;
            }
            pushTeacherSessionNotify(
                'teacher',
                `${teacherInfo.name || 'Teacher'} joined`,
                'Another teacher is in this session',
                {
                    toast: true,
                    toastVariant: 'neutral',
                    dedupeKey: `tjoin:${teacherInfo.id}`
                }
            );
        });

        socket.on('teacher-left', (payload) => {
            if (!payload || !socket || payload.id === socket.id) {
                return;
            }
            pushTeacherSessionNotify(
                'teacher',
                `${payload.name || 'Teacher'} left`,
                'Left the teaching session',
                {
                    toast: true,
                    toastVariant: 'neutral',
                    dedupeKey: `tleave:${payload.id}`
                }
            );
        });

        socket.on('student-screen', (data) => {
            if (!data || !data.studentId || !data.frame) {
                return;
            }

            if (!connectedStudents.has(data.studentId)) {
                connectedStudents.set(data.studentId, normalizeWorkstation({
                    student_id: data.studentId,
                    student_name: 'Student',
                    workstation_id: data.studentId,
                    status: 'online'
                }));
                updateDashboard();
            }

            updateLiveFrame(data.studentId, data.frame, Number(data.w) || 0);
        });

        socket.on('chat-history', (history) => {
            chatMessages = Array.isArray(history) ? history.slice(-300) : [];
            renderTeacherChatMessages();
        });

        socket.on('chat-message', (message) => {
            appendTeacherChatMessage(message);
        });

        socket.on('assignment-submission', (data) => {
            showNotification(`${(data && data.studentName) || 'A student'} submitted "${(data && data.assignmentTitle) || 'an assignment'}"`);
            if (currentView === 'assignment' && typeof loadAssignments === 'function') {
                loadAssignments();
                if (asgCurrentSubmissionsId === (data && data.assignmentId)) {
                    openAssignmentSubmissions(asgCurrentSubmissionsId);
                }
            }
        });

        socket.on('exam-policy-ack', (data) => {
            if (!data) {
                return;
            }

            const studentLabel = data.studentName || data.studentId || 'a student';

            if (data.success) {
                const parts = [];
                if (data.blockedTargets > 0) {
                    parts.push(`${data.blockedTargets} site(s) blocked`);
                }
                if (data.internetLock) {
                    parts.push('internet locked');
                }
                if (data.usbLock) {
                    parts.push('USB locked');
                }
                if (data.bluetoothLock) {
                    parts.push('Bluetooth locked');
                }
                if (data.wifiTransferLock) {
                    parts.push('Wi-Fi transfer locked');
                }
                if (!data.active) {
                    parts.push('policy cleared');
                }
                addLog(`Exam policy ${data.active ? 'applied' : 'cleared'} for ${studentLabel}${parts.length ? ` (${parts.join(', ')})` : ''}`);
                return;
            }

            const message = data.error || 'unknown error';
            addLog(`Exam policy failed for ${studentLabel}: ${message}`);
            showNotification(`Exam policy failed on ${studentLabel}: ${message}`);
        });

        socket.on('webrtc-signal', (data) => {
            if (activePeer && data.fromId === activePreviewStudentId) {
                activePeer.signal(data.signal);
            }
        });

        socket.on('materials-list', (materials) => {
            sharedMaterials.clear();
            (materials || []).forEach((material) => {
                sharedMaterials.set(material.id, material);
            });
            renderTeacherMaterials();
        });

        socket.on('material-shared-teacher', (material) => {
            if (!material || !material.id) {
                return;
            }

            sharedMaterials.set(material.id, material);
            renderTeacherMaterials();
        });

        socket.on('material-ack-update', (payload) => {
            if (!payload || !payload.materialId) {
                return;
            }

            const existing = sharedMaterials.get(payload.materialId);
            if (!existing) {
                return;
            }

            const acknowledgements = existing.acknowledgements || {};
            acknowledgements[payload.studentId] = payload.status;
            existing.acknowledgements = acknowledgements;
            sharedMaterials.set(payload.materialId, existing);
            renderTeacherMaterials();
        });

        socket.on('shared-folder-updated', (payload) => {
            if (typeof window.ldOnSharedFolderUpdated === 'function') window.ldOnSharedFolderUpdated(payload);
        });

        socket.on('shared-file-send-result', (payload) => {
            if (typeof window.ldOnSharedFileSendResult === 'function') window.ldOnSharedFileSendResult(payload);
        });

        socket.on('announcements-list', (list) => {
            if (typeof window.ldOnAnnouncementsList === 'function') window.ldOnAnnouncementsList(list);
        });

        socket.on('announcement-sent', (payload) => {
            if (typeof window.ldOnAnnouncementSent === 'function') window.ldOnAnnouncementSent(payload);
        });

        socket.on('announcement-updated', (payload) => {
            if (typeof window.ldOnAnnouncementUpdated === 'function') window.ldOnAnnouncementUpdated(payload);
        });

        socket.on('announcement-ack', (payload) => {
            if (typeof window.ldOnAnnouncementAck === 'function') window.ldOnAnnouncementAck(payload);
        });

        socket.on('announcement-error', (payload) => {
            if (typeof window.ldOnAnnouncementError === 'function') window.ldOnAnnouncementError(payload);
        });

        socket.on('power-action-result', (payload) => {
            if (typeof window.ldOnPowerResult === 'function') window.ldOnPowerResult(payload);
        });

        socket.on('power-action-sent', (payload) => {
            if (typeof window.ldOnPowerSent === 'function') window.ldOnPowerSent(payload);
        });

        socket.on('power-action-ack', (payload) => {
            if (typeof window.ldOnPowerAck === 'function') window.ldOnPowerAck(payload);
        });

        socket.on('wake-on-lan-result', (payload) => {
            if (typeof window.ldOnWakeResult === 'function') window.ldOnWakeResult(payload);
        });

    } catch (error) {
        console.error('Error connecting:', error);
        updateConnectionStatus('Error', false);
        connectBtn.disabled = false;
        connectBtn.textContent = 'Connect to Server';
    }
}

/**
 * Update connection status indicator
 */
function updateConnectionStatus(status, isOnline) {
    connectionStatus.textContent = status;
    connectionDot.className = `status-dot ${isOnline ? 'online' : 'offline'}`;
}

/**
 * Switch between views
 */
function switchView(viewName) {
    currentView = viewName;

    // Update active nav item
    navItems.forEach(item => {
        item.classList.remove('active');
        if (item.getAttribute('data-view') === viewName) {
            item.classList.add('active');
        }
    });

    // Hide all views
    document.querySelectorAll('[id$="View"]').forEach(view => {
        view.style.display = 'none';
    });

    // Show selected view and update title
    switch (viewName) {
        case 'dashboard':
            dashboardView.style.display = 'block';
            pageTitle.textContent = 'Dashboard';
            updateDashboard();
            break;
        case 'file-distribution':
            fileDistributionView.style.display = 'block';
            pageTitle.textContent = 'File Distribution';
            renderTeacherMaterials();
            break;
        case 'chat':
            chatView.style.display = 'block';
            pageTitle.textContent = 'Chat';
            updateChatConversationHeader();
            renderChatRecipients();
            renderTeacherChatMessages();
            updateChatControls();
            break;
        case 'exam-mode':
            examModeView.style.display = 'block';
            pageTitle.textContent = 'Exam Mode';
            if (examConnectedCount) {
                const cnt = connectedStudents.size;
                examConnectedCount.textContent = `${cnt} student${cnt !== 1 ? 's' : ''} connected`;
            }
            break;
        case 'activity-report':
            document.getElementById('activityReportView').style.display = 'block';
            pageTitle.textContent = 'Activity Reports';
            populateStudentSelectForReport();
            {
                const selectedStudentId = document.getElementById('studentSelectReport')?.value || '';
                displayActivityReport(selectedStudentId);
            }
            if (typeof startActivityReportAutoRefresh === 'function') {
                startActivityReportAutoRefresh();
            } else if (typeof window.startActivityReportAutoRefresh === 'function') {
                window.startActivityReportAutoRefresh();
            }
            break;
        case 'assignment':
            document.getElementById('assignmentView').style.display = 'block';
            pageTitle.textContent = 'Assignments';
            if (typeof initAssignmentsView === 'function') initAssignmentsView();
            break;
        case 'shared-folder':
            document.getElementById('sharedFolderView').style.display = 'block';
            pageTitle.textContent = 'Shared Folder';
            if (typeof window.ldRefreshSharedFolder === 'function') window.ldRefreshSharedFolder();
            if (typeof window.ldLoadSharedFiles === 'function') window.ldLoadSharedFiles();
            break;
        case 'announcements':
            document.getElementById('announcementsView').style.display = 'block';
            pageTitle.textContent = 'Announcements';
            if (typeof window.ldInitAnnouncementTargets === 'function') window.ldInitAnnouncementTargets();
            if (typeof window.ldRefreshAnnouncements === 'function') window.ldRefreshAnnouncements();
            break;
        case 'power':
            document.getElementById('powerView').style.display = 'block';
            pageTitle.textContent = 'Power Management';
            if (typeof window.ldRefreshPower === 'function') window.ldRefreshPower();
            break;
        case 'settings':
            settingsView.style.display = 'block';
            pageTitle.textContent = 'Settings';
            if (typeof refreshSettingsForm === 'function') {
                refreshSettingsForm();
            }
            break;
        case 'profile':
            if (profileView) profileView.style.display = 'block';
            pageTitle.textContent = 'Profile & Roster';
            loadTeacherProfiles();
            mpActiveTab = 'courses';
            mpShowGrid();
            break;
        case 'userGuide': {
            const ug = document.getElementById('userGuideView');
            if (ug) ug.style.display = 'block';
            pageTitle.textContent = 'User Guide';
            break;
        }
    }
}

/**
 * Update dashboard with latest student data
 */
function updateDashboard() {
    if (currentView !== 'dashboard') return;

    // Calculate stats
    const stats = {
        total: connectedStudents.size,
        online: 0,
        locked: 0,
        away: 0,
        offline: 0
    };

    connectedStudents.forEach(ws => {
        if (ws.status === 'online') stats.online++;
        else if (ws.status === 'locked') stats.locked++;
        else if (ws.status === 'away') stats.away++;
        else if (ws.status === 'offline') stats.offline++;
    });

    // Update stats
    totalStudentsCount.textContent = stats.total;
    onlineCount.textContent = stats.online;
    lockedCount.textContent = stats.locked;
    awayCount.textContent = stats.away;
    workstationCountText.textContent = `${stats.total} of ${stats.total} workstations`;

    // Render workstations
    renderWorkstations();
}

/**
 * Render student workstations grid
 */
function renderWorkstations() {
    workstationsGrid.innerHTML = '';
    updateBulkFreezeButtons();
    syncRecordStudentDropdown();

    if (connectedStudents.size === 0) {
        workstationsGrid.innerHTML = `
            <div class="tw-col-span-full tw-flex tw-flex-col tw-items-center tw-justify-center tw-text-center tw-py-16 tw-text-base-content/50">
                <i class="fa-solid fa-desktop tw-text-4xl tw-mb-3 tw-opacity-30"></i>
                <div class="tw-text-base tw-font-bold tw-text-base-content tw-mb-1">No students connected</div>
                <div class="tw-text-sm">Waiting for students to join...</div>
            </div>
        `;
        return;
    }

    // Sort students by name
    const sortedStudents = Array.from(connectedStudents.values()).sort((a, b) => {
        return (a.student_name || '').localeCompare(b.student_name || '');
    });

    sortedStudents.forEach(ws => {
        const card = createWorkstationCard(ws);
        workstationsGrid.appendChild(card);
    });
}

/**
 * Create a single workstation card
 */
function createWorkstationCard(workstation) {
    const card = document.createElement('div');
    // DaisyUI card. Functional classes (.ws-screen / .live-screen-image /
    // .screen-placeholder) are kept because renderer.js queries them to push
    // live frames; they only handle the screen-image layout, not the chrome.
    card.className = 'tw-card tw-bg-base-200 tw-border tw-border-base-300 tw-shadow-lg tw-overflow-hidden tw-cursor-pointer tw-transition-all hover:tw--translate-y-1 hover:tw-border-primary/40 hover:tw-shadow-xl';

    // Determine placeholder icon/label based on status
    let placeholderIcon = '🖥️';
    let placeholderLabel = workstation.status === 'online' ? 'Online' : workstation.status === 'away' ? 'Away' : 'Idle';
    if (workstation.status === 'locked') { placeholderIcon = '🔒'; placeholderLabel = 'Screen Locked'; }
    else if (workstation.status === 'offline') { placeholderIcon = '⚫'; placeholderLabel = 'Offline'; }

    // Status badge — full literal class names so Tailwind's scanner keeps them.
    const badgeClass = {
        online: 'tw-badge-success',
        locked: 'tw-badge-error',
        away: 'tw-badge-warning',
        offline: 'tw-badge-ghost'
    }[workstation.status] || 'tw-badge-ghost';
    const statusText = workstation.status ? workstation.status.charAt(0).toUpperCase() + workstation.status.slice(1) : 'Offline';

    card.innerHTML = `
        <div class="tw-flex tw-items-center tw-gap-2 tw-px-3 tw-py-2 tw-bg-base-300">
            <input type="checkbox" data-grid-select="${workstation.student_id}" title="Select for grid recording"
                class="tw-checkbox tw-checkbox-xs tw-checkbox-primary" ${gridRecordingSelected.has(workstation.student_id) ? 'checked' : ''}
                onclick="event.stopPropagation()">
            <div class="tw-flex tw-gap-1.5">
                <span class="tw-w-2 tw-h-2 tw-rounded-full tw-bg-[#ff5f57]"></span>
                <span class="tw-w-2 tw-h-2 tw-rounded-full tw-bg-[#ffbd2e]"></span>
                <span class="tw-w-2 tw-h-2 tw-rounded-full tw-bg-[#28c940]"></span>
            </div>
            <div class="tw-ml-auto tw-flex tw-gap-1">
                <button data-control-student="${workstation.student_id}" title="Remote Control" class="tw-btn tw-btn-xs tw-btn-ghost tw-text-primary tw-px-2"><i class="fa-solid fa-computer-mouse"></i></button>
                <button data-chat-student="${workstation.student_id}" title="Chat" class="tw-btn tw-btn-xs tw-btn-ghost tw-text-primary tw-px-2"><i class="fa-solid fa-comments"></i></button>
                <button data-unfreeze-student="${workstation.student_id}" class="tw-btn tw-btn-xs tw-btn-ghost">Unfreeze</button>
            </div>
        </div>
        <div class="ws-screen" data-student-id="${workstation.student_id}">
            <img class="live-screen-image" src="${workstation.latestFrame || ''}" alt="Live screen" style="display: ${workstation.latestFrame ? 'block' : 'none'};">
            <div class="screen-placeholder" style="display: ${workstation.latestFrame ? 'none' : 'flex'};">
                <div class="screen-locked-icon">${placeholderIcon}</div>
                <div>${placeholderLabel}</div>
            </div>
        </div>
        <div class="tw-card-body tw-p-3.5 tw-gap-0">
            <div class="tw-font-bold tw-text-sm tw-text-base-content">${workstation.rosterName || workstation.student_name || 'Unknown'}</div>
            <div class="tw-text-xs tw-text-base-content/80 tw-mb-2.5">${workstation.rosterId ? `ID: ${workstation.rosterId}` : workstation.workstation_id || workstation.student_id}</div>
            <div class="tw-flex tw-flex-wrap tw-gap-1.5 tw-items-center">
                <span class="tw-badge ${badgeClass} tw-badge-sm tw-gap-1.5">${statusText}</span>
                ${workstation.current_app ? `<span class="tw-badge tw-badge-ghost tw-badge-sm">${workstation.current_app}</span>` : ''}
            </div>
        </div>
    `;

    card.addEventListener('click', () => {
        openPreview(workstation);
    });

    const controlQuickBtn = card.querySelector('[data-control-student]');
    const chatQuickBtn = card.querySelector('[data-chat-student]');
    const freezeQuickBtn = card.querySelector('[data-freeze-student]');
    const unfreezeQuickBtn = card.querySelector('[data-unfreeze-student]');

    chatQuickBtn?.addEventListener('click', (event) => {
        event.preventDefault();
        event.stopPropagation();
        openChatForStudent(workstation.student_id);
    });

    controlQuickBtn?.addEventListener('click', (event) => {
        event.preventDefault();
        event.stopPropagation();
        openPreview(workstation);
        setControlMode(true);
    });

    freezeQuickBtn?.addEventListener('click', (event) => {
        event.preventDefault();
        event.stopPropagation();

        if (!socket || !socket.connected) {
            return;
        }
        if (blockFreezeWhileSharing()) return;

        socket.emit('freeze-student', { studentId: workstation.student_id });
    });

    unfreezeQuickBtn?.addEventListener('click', (event) => {
        event.preventDefault();
        event.stopPropagation();

        if (!socket || !socket.connected) {
            return;
        }

        socket.emit('unfreeze-student', { studentId: workstation.student_id });
    });

    return card;
}

/**
 * Reset UI after disconnection
 */
function resetUI() {
    connectionSection.style.display = 'block';
    dashboardView.style.display = 'none';
    connectedStudents.clear();
    sharedMaterials.clear();
    stopTeacherChatVoiceRecordingTimer();
    if (teacherChatVoiceRecorder) {
        try {
            teacherChatVoiceDiscardResult = true;
            teacherChatVoiceRecorder.stop();
        } catch (error) {
            console.warn('Failed to stop pending teacher voice note recording:', error);
        }
    }
    teacherChatVoiceRecorder = null;
    teacherChatVoiceStream = null;
    teacherChatVoiceChunks = [];
    teacherChatVoiceRecording = false;
    teacherChatVoiceRecordingStartedAt = 0;
    teacherChatAttachmentUploading = false;
    if (teacherScreenShareStartTimer) {
        clearTimeout(teacherScreenShareStartTimer);
        teacherScreenShareStartTimer = null;
    }
    stopTeacherScreenShare('reset', true);
    clearPreviewFrameRequestTimer();
    clearTeacherChatPendingAttachment();
    void closePreview();
    teacherDisplayName.textContent = 'Not Connected';
    connectBtn.disabled = false;
    connectBtn.textContent = 'Connect to Server';
    updateTeacherScreenShareButton();
    updateChatControls();
}

// ===== EXAM TIMER =====
function formatExamTime(s) {
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const sec = s % 60;
    return [h, m, sec].map(v => String(v).padStart(2, '0')).join(':');
}

function updateRingProgress(remaining, total) {
    if (!ringArc) return;
    const progress = total > 0 ? remaining / total : 1;
    ringArc.style.strokeDashoffset = String(RING_CIRCUMFERENCE * (1 - progress));
}

function buildExamTimerState(status) {
    return {
        active: status !== 'inactive',
        status,
        sessionId: examSessionId,
        totalSeconds: examTotalSeconds,
        remainingSeconds: Math.max(0, examRemainingSeconds),
        warningSent: examFiveMinuteWarningTriggered,
        startedAt: Date.now()
    };
}

function broadcastExamTimerState(status) {
    if (!socket || !socket.connected) {
        return;
    }

    socket.emit('exam-timer-state', buildExamTimerState(status));
}

function clearExamTimerBroadcast() {
    if (!socket || !socket.connected) {
        return;
    }

    socket.emit('exam-timer-clear', {
        active: false,
        sessionId: examSessionId,
        timestamp: Date.now()
    });
}

// ===== EXAM BLOCKED SITES (Add / Drop) =====
const EXAM_BLOCK_LIST_STORAGE_KEY = 'examBlockedSites';
const EXAM_INTERNET_LOCK_STORAGE_KEY = 'examInternetLock';
const EXAM_USB_LOCK_STORAGE_KEY = 'examUsbLock';
const EXAM_BLUETOOTH_LOCK_STORAGE_KEY = 'examBluetoothLock';
const EXAM_WIFI_TRANSFER_LOCK_STORAGE_KEY = 'examWifiTransferLock';
const EXAM_NET_MODE_STORAGE_KEY = 'examNetMode';
// Deliberately SEPARATE lists + storage keys so the two modes can never
// contaminate each other (switching modes must not silently reuse the other list).
const EXAM_ALLOW_LIST_STORAGE_KEY = 'examAllowedSites';
let examBlockedSitesList = [];   // domains for "Block Listed Sites Only" mode
let examAllowedSitesList = [];   // domains for "Allow Only Listed Sites" mode
let examUsbLockEnabled = true;
let examBluetoothLockEnabled = true;
let examWifiTransferLockEnabled = true;
let examNetMode = 'block-all'; // 'allow-all' | 'block-all' | 'block-list' | 'allow-list'

// Per-student URL exceptions: studentId → [url, ...]
const perStudentUrlExceptions = new Map();

function readExamTogglePreference(storageKey, defaultValue) {
    try {
        const raw = localStorage.getItem(storageKey);
        if (raw === null) {
            return defaultValue;
        }
        return raw === '1' || raw === 'true';
    } catch (_error) {
        return defaultValue;
    }
}

function persistExamTogglePreference(storageKey, enabled) {
    try {
        localStorage.setItem(storageKey, enabled ? '1' : '0');
    } catch (_error) {
        // Ignore storage failures.
    }
}

function isExamInternetLockEnabled() {
    return examNetMode === 'block-all';
}

function getActiveExamSiteList() {
    return examNetMode === 'allow-list' ? examAllowedSitesList : examBlockedSitesList;
}

// True when the current mode uses the domain box at all.
function examNetModeUsesSiteList() {
    return examNetMode === 'block-list' || examNetMode === 'allow-list';
}

function getExamSiteListLabel() {
    return examNetMode === 'allow-list' ? 'allow list' : 'block list';
}

function isExamUsbLockEnabled() {
    return Boolean(examUsbLockToggle && examUsbLockToggle.checked);
}

function isExamBluetoothLockEnabled() {
    return Boolean(examBluetoothLockToggle && examBluetoothLockToggle.checked);
}

function isExamWifiTransferLockEnabled() {
    return Boolean(examWifiTransferLockToggle && examWifiTransferLockToggle.checked);
}

function hasAnyExamPolicyFeatureEnabled() {
    return examNetMode !== '' /* any mode counts */
        || isExamUsbLockEnabled()
        || isExamBluetoothLockEnabled()
        || isExamWifiTransferLockEnabled()
        || examBlockedSitesList.length > 0
        || examAllowedSitesList.length > 0;
}

function loadExamLockPreferencesFromStorage() {
    examUsbLockEnabled = readExamTogglePreference(EXAM_USB_LOCK_STORAGE_KEY, true);
    examBluetoothLockEnabled = readExamTogglePreference(EXAM_BLUETOOTH_LOCK_STORAGE_KEY, true);
    examWifiTransferLockEnabled = readExamTogglePreference(EXAM_WIFI_TRANSFER_LOCK_STORAGE_KEY, true);

    if (examUsbLockToggle) {
        examUsbLockToggle.checked = examUsbLockEnabled;
    }
    if (examBluetoothLockToggle) {
        examBluetoothLockToggle.checked = examBluetoothLockEnabled;
    }
    if (examWifiTransferLockToggle) {
        examWifiTransferLockToggle.checked = examWifiTransferLockEnabled;
    }
}

function persistExamLockPreferences() {
    examUsbLockEnabled = isExamUsbLockEnabled();
    examBluetoothLockEnabled = isExamBluetoothLockEnabled();
    examWifiTransferLockEnabled = isExamWifiTransferLockEnabled();

    persistExamTogglePreference(EXAM_USB_LOCK_STORAGE_KEY, examUsbLockEnabled);
    persistExamTogglePreference(EXAM_BLUETOOTH_LOCK_STORAGE_KEY, examBluetoothLockEnabled);
    persistExamTogglePreference(EXAM_WIFI_TRANSFER_LOCK_STORAGE_KEY, examWifiTransferLockEnabled);
}

function buildExamPolicyPayload(extra = {}) {
    return {
        blockedTargets: examNetMode === 'block-list' ? examBlockedSitesList.slice() : [],
        internetLock: examNetMode === 'block-all',
        // Browser-policy allowlist ("Allow Only Listed Sites"). Enforced with Chrome/Edge/
        // Firefox enterprise policy on the student PC — never a system proxy.
        browserAllowlist: examNetMode === 'allow-list' && examAllowedSitesList.length > 0,
        allowedSites: examNetMode === 'allow-list' ? examAllowedSitesList.slice() : [],
        usbLock: isExamUsbLockEnabled(),
        bluetoothLock: isExamBluetoothLockEnabled(),
        wifiTransferLock: isExamWifiTransferLockEnabled(),
        appLockdown: examAppLockdownEnabled && examAllowedAppsList.length > 0,
        allowedApps: examAllowedAppsList.slice(),
        ...extra
    };
}

// ===================================================
// EXAM APP LOCKDOWN — only permitted apps may be used
// ===================================================
const EXAM_APP_LOCKDOWN_STORAGE_KEY = 'examAppLockdownEnabled';
const EXAM_ALLOWED_APPS_STORAGE_KEY = 'examAllowedApps';
let examAppLockdownEnabled = false;
let examAllowedAppsList = []; // exe names, e.g. 'winword.exe'

const examAppLockdownToggle = document.getElementById('examAppLockdownToggle');
const examAppLockdownSection = document.getElementById('examAppLockdownSection');
const examAllowedAppsListEl = document.getElementById('examAllowedAppsList');
const examAllowedAppInput = document.getElementById('examAllowedAppInput');
const examAllowedAppAddBtn = document.getElementById('examAllowedAppAddBtn');
const examAppPresetsRow = document.getElementById('examAppPresets');

const EXAM_APP_PRESETS = {
    word: { label: 'Word', apps: ['winword.exe'] },
    excel: { label: 'Excel', apps: ['excel.exe'] },
    powerpoint: { label: 'PowerPoint', apps: ['powerpnt.exe'] },
    chrome: { label: 'Chrome', apps: ['chrome.exe'] },
    edge: { label: 'Edge', apps: ['msedge.exe'] },
    notepad: { label: 'Notepad', apps: ['notepad.exe'] },
    pdf: { label: 'PDF Reader', apps: ['acrobat.exe', 'acrord32.exe'] },
    vscode: { label: 'VS Code', apps: ['code.exe'] }
};

function normalizeAppEntry(raw) {
    let s = String(raw || '').trim().toLowerCase();
    if (!s) return null;
    s = s.replace(/^.*[\\/]/, '');      // strip any path
    if (!s.endsWith('.exe')) s += '.exe';
    return s;
}

function loadAppLockdownFromStorage() {
    try { examAppLockdownEnabled = localStorage.getItem(EXAM_APP_LOCKDOWN_STORAGE_KEY) === '1'; } catch (_) {}
    try {
        const raw = localStorage.getItem(EXAM_ALLOWED_APPS_STORAGE_KEY);
        examAllowedAppsList = raw ? JSON.parse(raw) : [];
        if (!Array.isArray(examAllowedAppsList)) examAllowedAppsList = [];
    } catch (_) { examAllowedAppsList = []; }
    syncAppLockdownUI();
    renderAllowedAppsList();
}

function persistAppLockdown() {
    try {
        localStorage.setItem(EXAM_APP_LOCKDOWN_STORAGE_KEY, examAppLockdownEnabled ? '1' : '0');
        localStorage.setItem(EXAM_ALLOWED_APPS_STORAGE_KEY, JSON.stringify(examAllowedAppsList));
    } catch (_) {}
}

function syncAppLockdownUI() {
    if (examAppLockdownToggle) examAppLockdownToggle.checked = examAppLockdownEnabled;
    if (examAppLockdownSection) examAppLockdownSection.style.display = examAppLockdownEnabled ? '' : 'none';
}

function setAppLockdownEnabled(enabled) {
    examAppLockdownEnabled = Boolean(enabled);
    persistAppLockdown();
    syncAppLockdownUI();
    syncExamPolicyIfActive('app-lockdown-toggle');
}

function addAllowedApp(raw) {
    const app = normalizeAppEntry(raw);
    if (!app) { showNotification('Enter an app, e.g. winword.exe'); return false; }
    if (examAllowedAppsList.includes(app)) { showNotification(`${app} is already permitted`); return false; }
    examAllowedAppsList.push(app);
    persistAppLockdown();
    renderAllowedAppsList();
    syncExamPolicyIfActive('app-add');
    showNotification(`Permitted app: ${app}`);
    return true;
}

function dropAllowedApp(index) {
    if (index < 0 || index >= examAllowedAppsList.length) return;
    const [removed] = examAllowedAppsList.splice(index, 1);
    persistAppLockdown();
    renderAllowedAppsList();
    syncExamPolicyIfActive('app-drop');
    if (removed) showNotification(`Removed: ${removed}`);
}

function applyExamAppPreset(key) {
    const preset = EXAM_APP_PRESETS[key];
    if (!preset) return;
    let added = 0;
    preset.apps.forEach((a) => {
        const app = normalizeAppEntry(a);
        if (app && !examAllowedAppsList.includes(app)) { examAllowedAppsList.push(app); added += 1; }
    });
    if (added > 0) {
        persistAppLockdown();
        renderAllowedAppsList();
        syncExamPolicyIfActive('app-preset');
        showNotification(`${preset.label}: added ${added} app(s)`);
    } else {
        showNotification(`${preset.label} already permitted`);
    }
}

function renderAllowedAppsList() {
    if (!examAllowedAppsListEl) return;
    if (examAllowedAppsList.length === 0) {
        examAllowedAppsListEl.innerHTML = '<div class="exam-block-empty">No apps permitted yet. Add the apps students may use (everything else is blocked).</div>';
        return;
    }
    examAllowedAppsListEl.innerHTML = '';
    examAllowedAppsList.forEach((app, index) => {
        const item = document.createElement('div');
        item.className = 'exam-block-item';
        const host = document.createElement('span');
        host.className = 'exam-block-item-host';
        host.textContent = app;
        item.appendChild(host);
        const drop = document.createElement('button');
        drop.type = 'button';
        drop.className = 'exam-block-drop-btn';
        drop.innerHTML = '<i class="fa-solid fa-xmark"></i>';
        drop.addEventListener('click', () => dropAllowedApp(index));
        item.appendChild(drop);
        examAllowedAppsListEl.appendChild(item);
    });
}

function readExamSiteListFromStorage(storageKey) {
    try {
        const raw = localStorage.getItem(storageKey);
        if (!raw) return [];
        const parsed = JSON.parse(raw);
        return Array.isArray(parsed)
            ? parsed.map((entry) => String(entry || '').trim()).filter(Boolean)
            : [];
    } catch (_error) {
        return [];
    }
}

function loadExamBlockedSitesFromStorage() {
    examBlockedSitesList = readExamSiteListFromStorage(EXAM_BLOCK_LIST_STORAGE_KEY);
    examAllowedSitesList = readExamSiteListFromStorage(EXAM_ALLOW_LIST_STORAGE_KEY);
}

// Writes whichever list the current mode is editing back to ITS OWN key, so the
// block list and the allow list stay independent.
function persistActiveExamSiteList() {
    const isAllow = examNetMode === 'allow-list';
    const key = isAllow ? EXAM_ALLOW_LIST_STORAGE_KEY : EXAM_BLOCK_LIST_STORAGE_KEY;
    const list = isAllow ? examAllowedSitesList : examBlockedSitesList;
    try {
        localStorage.setItem(key, JSON.stringify(list));
    } catch (_error) {
        // Ignore storage failures (e.g., quota exceeded).
    }
}

// Reduce a free-form entry like "https://www.ChatGPT.com/foo" or "ChatGPT.com"
// to a clean lowercase hostname suitable for hosts-file blocking. Returns
// null when the input doesn't represent a valid host.
function normalizeExamBlockedSiteEntry(rawValue) {
    const value = String(rawValue || '').trim();
    if (!value) {
        return null;
    }

    let candidate = value;
    if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(candidate)) {
        candidate = `http://${candidate}`;
    }

    let host = '';
    try {
        host = new URL(candidate).hostname;
    } catch (_error) {
        host = value
            .replace(/^[a-z][a-z0-9+.-]*:\/\//i, '')
            .split('/')[0]
            .split('?')[0]
            .split('#')[0]
            .split(':')[0];
    }

    host = String(host || '').trim().toLowerCase().replace(/\.+$/, '');
    if (!host || host === 'localhost' || host === '127.0.0.1' || host === '::1') {
        return null;
    }

    return host;
}

function renderExamBlockedSitesList() {
    const isAllowMode = examNetMode === 'allow-list';
    if (examDomainSection) {
        examDomainSection.style.display = examNetModeUsesSiteList() ? '' : 'none';
    }

    if (!examBlockedSiteList) return;

    if (examUrlModeNote) {
        examUrlModeNote.innerHTML = isAllowMode
            ? 'Only these domains open in <strong>Chrome, Edge and Firefox</strong> — everything else is blocked. Subdomains and all paths are included automatically (<strong>chatgpt.com</strong> also covers <strong>www.chatgpt.com/anything</strong>). Enforced with browser policy, so it cannot restrict other browsers or non-browser apps — pair it with <strong>App Lockdown</strong> for full coverage. Changes apply live during an active exam.'
            : 'Listed domains are blocked in <strong>every browser</strong> via the system hosts file. Changes apply live during an active exam.';
    }
    if (examBlockedSiteInput) {
        examBlockedSiteInput.placeholder = 'e.g. chatgpt.com';
    }

    const activeList = getActiveExamSiteList();
    if (activeList.length === 0) {
        examBlockedSiteList.innerHTML = isAllowMode
            ? '<div class="exam-block-empty">No sites allowed yet — <strong>all browsing stays unrestricted</strong> until you add at least one domain. Add one (e.g. <strong>chatgpt.com</strong>) and click Add.</div>'
            : '<div class="exam-block-empty">No sites blocked yet. Add a domain (e.g. <strong>chatgpt.com</strong>) and click Add.</div>';
        return;
    }

    examBlockedSiteList.innerHTML = '';
    activeList.forEach((host, index) => {
        const item = document.createElement('div');
        item.className = 'exam-block-item';

        const hostSpan = document.createElement('span');
        hostSpan.className = 'exam-block-item-host';
        hostSpan.textContent = host;
        item.appendChild(hostSpan);

        const dropBtn = document.createElement('button');
        dropBtn.type = 'button';
        dropBtn.className = 'exam-block-drop-btn';
        dropBtn.innerHTML = '<i class="fa-solid fa-xmark"></i> Drop';
        dropBtn.title = `Drop ${host} from the ${getExamSiteListLabel()}`;
        dropBtn.addEventListener('click', () => dropExamBlockedSite(index));
        item.appendChild(dropBtn);

        examBlockedSiteList.appendChild(item);
    });
}

function syncExamPolicyIfActive(reason) {
    if (!examPolicyActive || !socket || !socket.connected) {
        return;
    }

    if (getActiveExamSiteList().length === 0 && !hasAnyExamPolicyFeatureEnabled()) {
        socket.emit('exam-policy-stop', {
            stoppedAt: Date.now(),
            reason: reason || 'all-dropped'
        });
        return;
    }

    socket.emit('exam-policy-start', buildExamPolicyPayload({
        startedAt: Date.now(),
        reason: reason || 'live-update'
    }));

    // Confirmation so the teacher KNOWS the change went live — no Reset needed. Skip
    // for site/app add-drop-preset actions, which already show their own toast.
    const selfNotifiedReasons = new Set(['add', 'drop', 'preset', 'app-add', 'app-drop', 'app-preset']);
    if (!selfNotifiedReasons.has(reason)) {
        showNotification('Exam settings applied to all students live', 'success');
    }
}

function addExamBlockedSite(rawValue) {
    const host = normalizeExamBlockedSiteEntry(rawValue);
    if (!host) {
        showNotification('Enter a valid domain (e.g. chatgpt.com)');
        return false;
    }

    const list = getActiveExamSiteList();
    const listLabel = getExamSiteListLabel();
    if (list.includes(host)) {
        showNotification(`${host} is already in the ${listLabel}`);
        return false;
    }

    list.push(host);
    persistActiveExamSiteList();
    renderExamBlockedSitesList();

    syncExamPolicyIfActive('add');
    showNotification(`Added ${host} to ${listLabel}`);
    addLog(`Exam ${listLabel}: added ${host}`);
    return true;
}

function dropExamBlockedSite(index) {
    const list = getActiveExamSiteList();
    if (index < 0 || index >= list.length) {
        return;
    }

    const [removed] = list.splice(index, 1);
    persistActiveExamSiteList();
    renderExamBlockedSitesList();

    syncExamPolicyIfActive('drop');
    const listLabel = getExamSiteListLabel();
    if (removed) {
        showNotification(`Dropped ${removed} from ${listLabel}`);
        addLog(`Exam ${listLabel}: dropped ${removed}`);
    }
}

function collectExamBlockedSites() {
    return getActiveExamSiteList().slice();
}

// ---- Net Mode (3 mutually exclusive options) ----
const EXAM_NET_MODES = ['allow-all', 'block-all', 'block-list', 'allow-list'];

function setExamNetMode(mode) {
    if (!EXAM_NET_MODES.includes(mode)) return;
    examNetMode = mode;
    try { localStorage.setItem(EXAM_NET_MODE_STORAGE_KEY, examNetMode); } catch (_) {}

    // Sync radio buttons to match
    if (examNetModeAllowAll) examNetModeAllowAll.checked = mode === 'allow-all';
    if (examNetModeBlockAll) examNetModeBlockAll.checked = mode === 'block-all';
    if (examNetModeBlockList) examNetModeBlockList.checked = mode === 'block-list';
    if (examNetModeAllowList) examNetModeAllowList.checked = mode === 'allow-list';

    renderExamBlockedSitesList();
    syncExamPolicyIfActive('net-mode-change');
}

function loadExamNetModeFromStorage() {
    try {
        const stored = localStorage.getItem(EXAM_NET_MODE_STORAGE_KEY);
        if (EXAM_NET_MODES.includes(stored)) {
            examNetMode = stored;
        }
    } catch (_) {}

    if (examNetModeAllowAll) examNetModeAllowAll.checked = examNetMode === 'allow-all';
    if (examNetModeBlockAll) examNetModeBlockAll.checked = examNetMode === 'block-all';
    if (examNetModeBlockList) examNetModeBlockList.checked = examNetMode === 'block-list';
    if (examNetModeAllowList) examNetModeAllowList.checked = examNetMode === 'allow-list';
}

// ---- Per-student URL exceptions ----
function renderPerStudentExceptions() {
    if (!examPerStudentList || !examPerStudentSelect) return;

    const studentId = examPerStudentSelect.value;
    if (!studentId) {
        examPerStudentList.innerHTML = '<div class="exam-block-empty" style="font-size:11px">Select a student above to manage their URL exceptions.</div>';
        return;
    }

    const urls = perStudentUrlExceptions.get(studentId) || [];
    if (urls.length === 0) {
        examPerStudentList.innerHTML = '<div class="exam-block-empty" style="font-size:11px">No exception URLs for this student.</div>';
        return;
    }

    examPerStudentList.innerHTML = '';
    urls.forEach((url, idx) => {
        const item = document.createElement('div');
        item.className = 'exam-per-student-item';
        item.innerHTML = `<span style="font-family:monospace">${url}</span>`;
        const del = document.createElement('button');
        del.className = 'exam-block-drop-btn';
        del.innerHTML = '<i class="fa-solid fa-xmark"></i>';
        del.addEventListener('click', () => {
            urls.splice(idx, 1);
            perStudentUrlExceptions.set(studentId, urls);
            sendPerStudentPolicy(studentId);
            renderPerStudentExceptions();
        });
        item.appendChild(del);
        examPerStudentList.appendChild(item);
    });
}

function addPerStudentUrlException(studentId, rawUrl) {
    if (!studentId || !rawUrl) return false;
    const host = normalizeExamBlockedSiteEntry(rawUrl);
    if (!host) { showNotification('Enter a valid domain'); return false; }

    const urls = perStudentUrlExceptions.get(studentId) || [];
    if (urls.includes(host)) { showNotification(`${host} already added for this student`); return false; }
    urls.push(host);
    perStudentUrlExceptions.set(studentId, urls);
    sendPerStudentPolicy(studentId);
    renderPerStudentExceptions();
    showNotification(`Added ${host} as per-student exception`);
    return true;
}

function sendPerStudentPolicy(studentId) {
    if (!socket || !socket.connected || !studentId) return;
    const allowedUrls = perStudentUrlExceptions.get(studentId) || [];
    socket.emit('exam-policy-per-student', { studentId, allowedUrls });
}

function updatePerStudentStudentDropdown() {
    if (!examPerStudentSelect) return;
    const current = examPerStudentSelect.value;
    const options = ['<option value="">— Select a student —</option>'];
    connectedStudents.forEach((ws, id) => {
        const label = ws.rosterName ? `${ws.rosterName} (${ws.workstation_id})` : (ws.student_name || ws.workstation_id);
        const sel = current === id ? ' selected' : '';
        options.push(`<option value="${id}"${sel}>${label}</option>`);
    });
    examPerStudentSelect.innerHTML = options.join('');
}

// ===================================================
// MULTI-TEACHER PROFILE SYSTEM
// ===================================================

let teacherProfiles = [];
let mpActiveProfileId = null;
let mpActiveTab = 'courses';
const mpSessionUnlocked = new Set();
let studentRosterData = []; // always mirrors active profile's roster

// Helper utilities
function mpGenId() { return 'tp_' + Date.now() + '_' + Math.random().toString(36).slice(2, 7); }
function mpGetProfile(id) { return teacherProfiles.find(p => p.id === id) || null; }
function mpGetActive() { return mpGetProfile(mpActiveProfileId); }

function mpAvatarInitials(name) {
    return (name || '?').trim().split(/\s+/).slice(0, 2).map(w => w[0].toUpperCase()).join('');
}
function mpAvatarColor(name) {
    const colors = ['#3b82f6','#8b5cf6','#ec4899','#14b8a6','#f59e0b','#ef4444','#22c55e','#0ea5e9'];
    let h = 0;
    for (let i = 0; i < (name || '').length; i++) h = (h * 31 + name.charCodeAt(i)) >>> 0;
    return colors[h % colors.length];
}

// ---- Password hashing (PBKDF2 + per-profile salt) ----
// Passwords are never stored in plaintext. We keep only { salt, hash } and
// verify by re-hashing the entered password with the stored salt.
const MP_PBKDF2_ITERATIONS = 100000;
const MP_PBKDF2_KEYLEN = 32;
const MP_PBKDF2_DIGEST = 'sha256';

function mpHashPassword(password, salt) {
    const useSalt = salt || nodeCrypto.randomBytes(16).toString('hex');
    const hash = nodeCrypto
        .pbkdf2Sync(String(password), useSalt, MP_PBKDF2_ITERATIONS, MP_PBKDF2_KEYLEN, MP_PBKDF2_DIGEST)
        .toString('hex');
    return { salt: useSalt, hash };
}

function mpVerifyPassword(password, stored) {
    if (!stored || !stored.salt || !stored.hash) return false;
    const computed = mpHashPassword(password, stored.salt).hash;
    try {
        return nodeCrypto.timingSafeEqual(
            Buffer.from(computed, 'hex'),
            Buffer.from(stored.hash, 'hex')
        );
    } catch (_) {
        return false;
    }
}

function mpHasPassword(profile) {
    return Boolean(profile && profile.pwd && profile.pwd.salt && profile.pwd.hash);
}

// Normalize a course entry to { name, files: [] }.
// Older data stored courses as plain strings; convert them in place.
function mpNormalizeCourse(course) {
    if (typeof course === 'string') return { name: course, files: [] };
    if (course && typeof course === 'object') {
        return { name: course.name || '', files: Array.isArray(course.files) ? course.files : [] };
    }
    return { name: '', files: [] };
}

function mpNormalizeProfiles() {
    teacherProfiles.forEach(p => {
        p.courses = (Array.isArray(p.courses) ? p.courses : []).map(mpNormalizeCourse);
        p.roster = Array.isArray(p.roster) ? p.roster : [];

        // Migrate legacy plaintext `password` (string) → hashed `pwd` ({salt,hash}).
        if (typeof p.password === 'string') {
            if (p.password.trim()) {
                p.pwd = mpHashPassword(p.password.trim());
            }
            delete p.password;
        }
        if (p.pwd && !(p.pwd.salt && p.pwd.hash)) {
            p.pwd = null;
        }
    });
}

// ---- Storage ----
function loadTeacherProfiles() {
    try {
        const raw = localStorage.getItem('mpTeacherProfiles');
        if (raw) {
            teacherProfiles = JSON.parse(raw);
            if (!Array.isArray(teacherProfiles)) teacherProfiles = [];
        }
    } catch (_) { teacherProfiles = []; }

    // Migrate old single-teacher data
    if (teacherProfiles.length === 0) {
        try {
            const oldP = localStorage.getItem('teacherProfile');
            const oldC = localStorage.getItem('teacherCourses');
            const oldR = localStorage.getItem('studentRoster');
            if (oldP) {
                const p = JSON.parse(oldP);
                teacherProfiles = [{
                    id: mpGenId(),
                    name: p.name || 'Teacher',
                    institution: p.institution || '',
                    pwd: null,
                    courses: oldC ? (JSON.parse(oldC) || []) : [],
                    roster: oldR ? (JSON.parse(oldR) || []) : []
                }];
            }
        } catch (_) {}
    }

    mpNormalizeProfiles();
    saveTeacherProfiles();
}

function saveTeacherProfiles() {
    try { localStorage.setItem('mpTeacherProfiles', JSON.stringify(teacherProfiles)); } catch (_) {}
    const ap = mpGetActive();
    studentRosterData = ap ? (ap.roster || []) : [];
}

// ---- Grid view ----
function mpShowGrid() {
    mpActiveProfileId = null;
    studentRosterData = [];
    const gv = document.getElementById('mpGridView');
    const dv = document.getElementById('mpDetailView');
    if (gv) gv.style.display = '';
    if (dv) dv.style.display = 'none';
    renderMpGrid();
}

function renderMpGrid() {
    const container = document.getElementById('mpTeacherGrid');
    if (!container) return;
    container.innerHTML = '';

    teacherProfiles.forEach(profile => {
        const card = document.createElement('div');
        card.className = 'mp-card';
        const initials = mpAvatarInitials(profile.name);
        const color = mpAvatarColor(profile.name);
        const hasLock = mpHasPassword(profile);
        const unlocked = mpSessionUnlocked.has(profile.id);
        const rosterLen = (profile.roster || []).length;
        const courseLen = (profile.courses || []).length;

        card.innerHTML = `
            <div class="mp-card-top">
                <div class="mp-card-avatar" style="background:${color}">${escapeHtml(initials)}</div>
                ${hasLock ? '<div class="mp-card-lock"><i class="fa-solid fa-lock"></i></div>' : ''}
            </div>
            <div class="mp-card-name">${escapeHtml(profile.name)}</div>
            <div class="mp-card-inst">${escapeHtml(profile.institution) || '<span style="color:var(--dim)">No institution</span>'}</div>
            <div class="mp-card-stats">
                <div class="mp-card-stat"><i class="fa-solid fa-book"></i> ${courseLen} course${courseLen !== 1 ? 's' : ''}</div>
                <div class="mp-card-stat"><i class="fa-solid fa-users"></i> ${rosterLen} student${rosterLen !== 1 ? 's' : ''}</div>
            </div>
            <div class="mp-card-footer">
                <button class="mp-open-btn">
                    ${hasLock && !unlocked
                        ? '<i class="fa-solid fa-lock-open"></i> Unlock Profile'
                        : '<i class="fa-solid fa-arrow-right"></i> Open Profile'}
                </button>
            </div>`;

        card.querySelector('.mp-open-btn').addEventListener('click', () => mpOpenProfile(profile.id));
        container.appendChild(card);
    });

    // "Add teacher" card
    const addCard = document.createElement('div');
    addCard.className = 'mp-card mp-card-add';
    addCard.innerHTML = `
        <div class="mp-add-icon"><i class="fa-solid fa-plus"></i></div>
        <div class="mp-add-label">Add New Teacher</div>
        <div class="mp-add-sub">Create a profile with optional password protection</div>`;
    addCard.addEventListener('click', mpShowCreateModal);
    container.appendChild(addCard);
}

function mpOpenProfile(profileId) {
    const profile = mpGetProfile(profileId);
    if (!profile) return;
    if (mpHasPassword(profile) && !mpSessionUnlocked.has(profileId)) {
        mpShowPasswordModal(profileId, () => {
            mpSessionUnlocked.add(profileId);
            mpShowDetail(profileId);
        });
        return;
    }
    mpShowDetail(profileId);
}

// ---- Detail view ----
function mpShowDetail(profileId) {
    mpActiveProfileId = profileId;
    const profile = mpGetProfile(profileId);
    if (!profile) return;
    studentRosterData = profile.roster || [];

    const gv = document.getElementById('mpGridView');
    const dv = document.getElementById('mpDetailView');
    if (gv) gv.style.display = 'none';
    if (dv) dv.style.display = '';

    const color = mpAvatarColor(profile.name);
    const initials = mpAvatarInitials(profile.name);
    const avatarEl = document.getElementById('mpDetailAvatar');
    const nameEl = document.getElementById('mpDetailName');
    const instEl = document.getElementById('mpDetailInst');
    if (avatarEl) { avatarEl.textContent = initials; avatarEl.style.background = color; }
    if (nameEl) nameEl.textContent = profile.name;
    if (instEl) instEl.textContent = profile.institution || 'No institution set';

    mpSwitchTab(mpActiveTab === 'courses' ? 'courses' : mpActiveTab);
}

function mpSwitchTab(tab) {
    mpActiveTab = tab;
    ['courses', 'roster', 'settings'].forEach(t => {
        const btn = document.getElementById(`mpTabBtn_${t}`);
        const pane = document.getElementById(`mpTabPane_${t}`);
        if (btn) btn.classList.toggle('active', t === tab);
        if (pane) pane.style.display = t === tab ? '' : 'none';
    });
    if (tab === 'courses') renderMpCourses();
    if (tab === 'roster') renderMpRoster();
    if (tab === 'settings') renderMpSettings();
}

// ---- Courses ----
function mpFormatBytes(bytes) {
    const b = Number(bytes) || 0;
    if (b < 1024) return b + ' B';
    if (b < 1024 * 1024) return (b / 1024).toFixed(1) + ' KB';
    return (b / (1024 * 1024)).toFixed(1) + ' MB';
}

function mpFileIcon(name) {
    const ext = (String(name || '').split('.').pop() || '').toLowerCase();
    if (ext === 'pdf') return 'fa-file-pdf';
    if (['doc', 'docx'].includes(ext)) return 'fa-file-word';
    if (['ppt', 'pptx'].includes(ext)) return 'fa-file-powerpoint';
    if (['xls', 'xlsx', 'csv'].includes(ext)) return 'fa-file-excel';
    if (['png', 'jpg', 'jpeg', 'gif', 'bmp', 'webp'].includes(ext)) return 'fa-file-image';
    if (['zip', 'rar', '7z'].includes(ext)) return 'fa-file-zipper';
    if (['txt', 'md'].includes(ext)) return 'fa-file-lines';
    return 'fa-file';
}

function renderMpCourses() {
    const profile = mpGetActive();
    const grid = document.getElementById('mpCourseGrid');
    if (!grid) return;
    grid.innerHTML = '';
    const courses = profile ? (profile.courses || []) : [];

    if (courses.length === 0) {
        grid.innerHTML = '<div class="mp-empty"><i class="fa-solid fa-book-open" style="font-size:20px;opacity:.4;margin-bottom:8px;display:block"></i>No courses yet. Add one below.</div>';
        return;
    }

    courses.forEach((course, idx) => {
        const files = Array.isArray(course.files) ? course.files : [];
        const card = document.createElement('div');
        card.className = 'mp-course-card';

        const filesHtml = files.length
            ? files.map((f, fi) => `
                <div class="mp-file-row" data-fi="${fi}">
                    <i class="fa-solid ${mpFileIcon(f.name)} mp-file-icon"></i>
                    <span class="mp-file-name" title="${escapeHtml(f.name)}">${escapeHtml(f.name)}</span>
                    <span class="mp-file-size">${mpFormatBytes(f.size)}</span>
                    <button class="mp-file-open" data-fi="${fi}" title="Open file"><i class="fa-solid fa-up-right-from-square"></i></button>
                    <button class="mp-file-del" data-fi="${fi}" title="Remove file"><i class="fa-solid fa-xmark"></i></button>
                </div>`).join('')
            : '<div class="mp-file-empty">No files yet — add your important course files.</div>';

        card.innerHTML = `
            <div class="mp-course-icon"><i class="fa-solid fa-book-open"></i></div>
            <div class="mp-course-name">${escapeHtml(course.name)}</div>
            <div class="mp-course-count">${files.length} file${files.length !== 1 ? 's' : ''}</div>
            <div class="mp-file-list">${filesHtml}</div>
            <div class="mp-course-actions">
                <button class="mp-course-add-file" title="Add files to this course"><i class="fa-solid fa-plus"></i> Add Files</button>
                <button class="mp-course-zip" title="Download all files as ZIP"${files.length ? '' : ' disabled'}><i class="fa-solid fa-file-zipper"></i> ZIP</button>
                <button class="mp-course-del" title="Delete course"><i class="fa-solid fa-trash"></i></button>
            </div>`;

        card.querySelector('.mp-course-add-file').addEventListener('click', () => mpAddCourseFiles(idx));
        card.querySelector('.mp-course-zip').addEventListener('click', () => mpDownloadCourseZip(idx));
        card.querySelector('.mp-course-del').addEventListener('click', () => mpDeleteCourse(idx));
        card.querySelectorAll('.mp-file-open').forEach(btn =>
            btn.addEventListener('click', () => mpOpenCourseFile(idx, parseInt(btn.dataset.fi, 10))));
        card.querySelectorAll('.mp-file-del').forEach(btn =>
            btn.addEventListener('click', () => mpDeleteCourseFile(idx, parseInt(btn.dataset.fi, 10))));

        grid.appendChild(card);
    });
}

function mpAddCourse(name) {
    const profile = mpGetActive();
    if (!profile) return;
    const trimmed = name.trim();
    if (!trimmed) return;
    if (!profile.courses) profile.courses = [];
    if (profile.courses.some(c => c.name.toLowerCase() === trimmed.toLowerCase())) {
        showNotification('Course already exists');
        return;
    }
    profile.courses.push({ name: trimmed, files: [] });
    saveTeacherProfiles();
    renderMpCourses();
    showNotification(`Added: ${trimmed}`);
}

function mpDeleteCourse(idx) {
    const profile = mpGetActive();
    if (!profile || !profile.courses) return;
    const course = profile.courses[idx];
    if (!course) return;
    const fileCount = (course.files || []).length;
    const doDelete = () => {
        // Remove the stored files from disk too, so nothing is orphaned.
        (course.files || []).forEach(f => {
            try { ipcRenderer.invoke('course-files-delete', f.storedName); } catch (_) {}
        });
        profile.courses.splice(idx, 1);
        saveTeacherProfiles();
        renderMpCourses();
        showNotification('Course deleted');
    };
    if (fileCount > 0) {
        mpShowConfirmModal(`Delete "${escapeHtml(course.name)}" and its ${fileCount} file${fileCount !== 1 ? 's' : ''}? This cannot be undone.`, doDelete);
    } else {
        doDelete();
    }
}

// Pick files via native dialog and store them in this course (local disk).
async function mpAddCourseFiles(idx) {
    const profile = mpGetActive();
    if (!profile || !profile.courses[idx]) return;
    try {
        const result = await ipcRenderer.invoke('course-files-add');
        if (!result || !result.ok) {
            if (result && result.error) showNotification(result.error);
            return;
        }
        const course = profile.courses[idx];
        if (!Array.isArray(course.files)) course.files = [];
        result.files.forEach(f => course.files.push(f));
        saveTeacherProfiles();
        renderMpCourses();
        showNotification(`Added ${result.files.length} file${result.files.length !== 1 ? 's' : ''} to ${course.name}`);
    } catch (err) {
        showNotification('Could not add files: ' + err.message);
    }
}

async function mpOpenCourseFile(courseIdx, fileIdx) {
    const profile = mpGetActive();
    const file = profile && profile.courses[courseIdx] && profile.courses[courseIdx].files[fileIdx];
    if (!file) return;
    try {
        const res = await ipcRenderer.invoke('course-files-open', file.storedName);
        if (!res || !res.ok) showNotification(res && res.error ? res.error : 'Could not open file');
    } catch (err) {
        showNotification('Could not open file: ' + err.message);
    }
}

async function mpDeleteCourseFile(courseIdx, fileIdx) {
    const profile = mpGetActive();
    const course = profile && profile.courses[courseIdx];
    const file = course && course.files[fileIdx];
    if (!file) return;
    try { await ipcRenderer.invoke('course-files-delete', file.storedName); } catch (_) {}
    course.files.splice(fileIdx, 1);
    saveTeacherProfiles();
    renderMpCourses();
}

async function mpDownloadCourseZip(idx) {
    const profile = mpGetActive();
    const course = profile && profile.courses[idx];
    if (!course) return;
    const files = course.files || [];
    if (files.length === 0) { showNotification('No files in this course'); return; }
    try {
        const res = await ipcRenderer.invoke('course-files-zip', { courseName: course.name, files });
        if (res && res.ok) {
            showNotification(`Saved ${res.count} file${res.count !== 1 ? 's' : ''} to ZIP`);
        } else if (res && !res.canceled) {
            showNotification(res.error || 'ZIP failed');
        }
    } catch (err) {
        showNotification('ZIP error: ' + err.message);
    }
}

// ---- Roster ----
function renderMpRoster() {
    const profile = mpGetActive();
    const tbody = document.getElementById('mpRosterBody');
    if (!tbody) return;
    const roster = profile ? (profile.roster || []) : [];
    if (roster.length === 0) {
        tbody.innerHTML = '<tr><td colspan="4" class="mp-roster-empty-td">No entries yet. Add one below.</td></tr>';
        return;
    }
    tbody.innerHTML = '';
    roster.forEach((entry, idx) => {
        const tr = document.createElement('tr');
        tr.innerHTML = `<td class="mp-pc-cell">${escapeHtml(entry.pcName)}</td><td>${escapeHtml(entry.studentName || '—')}</td><td>${escapeHtml(entry.studentId || '—')}</td>`;
        const td = document.createElement('td');
        const del = document.createElement('button');
        del.className = 'roster-del-btn';
        del.innerHTML = '<i class="fa-solid fa-xmark"></i>';
        del.addEventListener('click', () => mpRemoveRosterEntry(idx));
        td.appendChild(del);
        tr.appendChild(td);
        tbody.appendChild(tr);
    });
}

function mpAddRosterEntry(pcName, studentName, studentId) {
    const profile = mpGetActive();
    if (!profile) return;
    const trimPc = pcName.trim();
    if (!trimPc) { showNotification('PC name is required'); return; }
    if (!profile.roster) profile.roster = [];
    const existing = profile.roster.findIndex(e => e.pcName.toLowerCase() === trimPc.toLowerCase());
    if (existing >= 0) {
        profile.roster[existing] = { pcName: trimPc, studentName: studentName.trim(), studentId: studentId.trim() };
    } else {
        profile.roster.push({ pcName: trimPc, studentName: studentName.trim(), studentId: studentId.trim() });
    }
    studentRosterData = profile.roster;
    saveTeacherProfiles();
    renderMpRoster();
}

function mpRemoveRosterEntry(idx) {
    const profile = mpGetActive();
    if (!profile || !profile.roster) return;
    profile.roster.splice(idx, 1);
    studentRosterData = profile.roster;
    saveTeacherProfiles();
    renderMpRoster();
}

// Called by socket handlers when server sends back updated roster
function saveStudentRoster() {
    const profile = mpGetActive();
    if (profile) {
        profile.roster = studentRosterData;
        saveTeacherProfiles();
    }
}

function renderStudentRoster() {
    renderMpRoster();
}

function pushRosterToServer() {
    if (!socket || !socket.connected) { showNotification('Not connected to server'); return; }
    socket.emit('set-student-roster', { roster: studentRosterData });
    showNotification('Roster pushed to server — student labels updated live');
    connectedStudents.forEach((ws) => {
        const match = studentRosterData.find(r => r.pcName.toLowerCase().trim() === (ws.workstation_id || '').toLowerCase().trim());
        if (match) { ws.rosterName = match.studentName; ws.rosterId = match.studentId; }
    });
    updateDashboard();
}

// ---- Settings tab ----
function renderMpSettings() {
    const profile = mpGetActive();
    if (!profile) return;
    const nameInput = document.getElementById('mpSettingsName');
    const instInput = document.getElementById('mpSettingsInst');
    if (nameInput) nameInput.value = profile.name;
    if (instInput) instInput.value = profile.institution || '';
    const pwdStatus = document.getElementById('mpPwdStatus');
    if (pwdStatus) {
        pwdStatus.textContent = mpHasPassword(profile)
            ? 'Password is set — profile is locked to others.'
            : 'No password — anyone can open this profile.';
    }
    const newPwd = document.getElementById('mpNewPwd');
    const confirmPwd = document.getElementById('mpConfirmPwd');
    if (newPwd) newPwd.value = '';
    if (confirmPwd) confirmPwd.value = '';
}

function mpSaveSettings() {
    const profile = mpGetActive();
    if (!profile) return;
    const nameInput = document.getElementById('mpSettingsName');
    const instInput = document.getElementById('mpSettingsInst');
    const newName = nameInput ? nameInput.value.trim() : '';
    if (!newName) { showNotification('Name is required'); if (nameInput) nameInput.focus(); return; }
    profile.name = newName;
    profile.institution = instInput ? instInput.value.trim() : '';
    saveTeacherProfiles();
    mpShowDetail(mpActiveProfileId);
    showNotification('Profile updated');
}

function mpSavePassword() {
    const profile = mpGetActive();
    if (!profile) return;
    const np = document.getElementById('mpNewPwd');
    const cp = document.getElementById('mpConfirmPwd');
    const newPwd = np ? np.value : '';
    const confirmPwd = cp ? cp.value : '';
    if (newPwd !== confirmPwd) { showNotification('Passwords do not match'); if (np) np.focus(); return; }
    const trimmed = newPwd.trim();
    if (trimmed) {
        profile.pwd = mpHashPassword(trimmed);
        mpSessionUnlocked.add(profile.id);
    } else {
        profile.pwd = null;
    }
    saveTeacherProfiles();
    renderMpSettings();
    showNotification(trimmed ? 'Password set' : 'Password removed');
}

function mpDeleteProfile() {
    const profile = mpGetActive();
    if (!profile) return;
    mpShowConfirmModal(`Delete "${escapeHtml(profile.name)}"? This cannot be undone.`, () => {
        teacherProfiles = teacherProfiles.filter(p => p.id !== mpActiveProfileId);
        mpSessionUnlocked.delete(mpActiveProfileId);
        saveTeacherProfiles();
        mpActiveTab = 'courses';
        mpShowGrid();
        showNotification('Profile deleted');
    });
}

function mpLockProfile() {
    mpSessionUnlocked.delete(mpActiveProfileId);
    mpActiveTab = 'courses';
    mpActiveProfileId = null;
    studentRosterData = [];
    mpShowGrid();
}

// ---- Modals ----
function mpShowModal(html, onShow) {
    const overlay = document.getElementById('mpOverlay');
    const box = document.getElementById('mpModalBox');
    if (!overlay || !box) return;
    box.innerHTML = html;
    overlay.style.display = 'flex';
    if (typeof onShow === 'function') onShow(box);
}

function mpHideModal() {
    const overlay = document.getElementById('mpOverlay');
    if (overlay) overlay.style.display = 'none';
}

function mpShowCreateModal() {
    mpShowModal(`
        <div class="mp-modal-title"><i class="fa-solid fa-user-plus" style="color:var(--accent)"></i> New Teacher Profile</div>
        <div class="mp-modal-sub">Fill in the details for the new teacher.</div>
        <div class="mp-modal-field" style="margin-top:16px">
            <label>Full Name</label>
            <input id="mpCreateName" type="text" placeholder="e.g. Mr. Rahman" />
        </div>
        <div class="mp-modal-field">
            <label>Institution / Department</label>
            <input id="mpCreateInst" type="text" placeholder="e.g. CSE Dept, BUET" />
        </div>
        <div class="mp-modal-field">
            <label>Password <span style="color:var(--dim);font-weight:400">(optional — leave empty for no lock)</span></label>
            <input id="mpCreatePwd" type="password" placeholder="Leave empty for no password" />
        </div>
        <div class="mp-modal-actions">
            <button class="mp-modal-btn mp-modal-btn-primary" id="mpCreateSubmit"><i class="fa-solid fa-plus"></i> Create</button>
            <button class="mp-modal-btn mp-modal-btn-secondary" id="mpCreateCancel">Cancel</button>
        </div>`, box => {
        box.querySelector('#mpCreateSubmit').addEventListener('click', () => {
            const name = box.querySelector('#mpCreateName').value.trim();
            const inst = box.querySelector('#mpCreateInst').value.trim();
            const pwd  = box.querySelector('#mpCreatePwd').value;
            if (!name) { box.querySelector('#mpCreateName').focus(); return; }
            const p = { id: mpGenId(), name, institution: inst, pwd: pwd ? mpHashPassword(pwd) : null, courses: [], roster: [] };
            if (pwd) mpSessionUnlocked.add(p.id);
            teacherProfiles.push(p);
            saveTeacherProfiles();
            mpHideModal();
            renderMpGrid();
            showNotification(`Profile "${name}" created`);
        });
        box.querySelector('#mpCreateCancel').addEventListener('click', mpHideModal);
        box.querySelector('#mpCreateName').focus();
    });
}

function mpShowPasswordModal(profileId, onSuccess) {
    const profile = mpGetProfile(profileId);
    if (!profile) return;
    mpShowModal(`
        <div class="mp-modal-title"><i class="fa-solid fa-lock" style="color:#fbbf24"></i> ${escapeHtml(profile.name)}</div>
        <div class="mp-modal-sub">Enter the password to open this profile.</div>
        <div class="mp-modal-field" style="margin-top:16px">
            <label>Password</label>
            <input id="mpLoginPwd" type="password" placeholder="Enter password" />
        </div>
        <div class="mp-modal-error" id="mpLoginError" style="display:none"></div>
        <div class="mp-modal-actions">
            <button class="mp-modal-btn mp-modal-btn-primary" id="mpLoginSubmit"><i class="fa-solid fa-lock-open"></i> Unlock</button>
            <button class="mp-modal-btn mp-modal-btn-secondary" id="mpLoginCancel">Cancel</button>
        </div>`, box => {
        const submit = () => {
            if (mpVerifyPassword(box.querySelector('#mpLoginPwd').value, profile.pwd)) {
                mpHideModal();
                onSuccess();
            } else {
                const err = box.querySelector('#mpLoginError');
                err.textContent = 'Incorrect password. Try again.';
                err.style.display = 'block';
                box.querySelector('#mpLoginPwd').value = '';
                box.querySelector('#mpLoginPwd').focus();
            }
        };
        box.querySelector('#mpLoginSubmit').addEventListener('click', submit);
        box.querySelector('#mpLoginCancel').addEventListener('click', mpHideModal);
        box.querySelector('#mpLoginPwd').addEventListener('keydown', e => { if (e.key === 'Enter') submit(); });
        box.querySelector('#mpLoginPwd').focus();
    });
}

function mpShowConfirmModal(message, onConfirm) {
    mpShowModal(`
        <div class="mp-modal-title"><i class="fa-solid fa-triangle-exclamation" style="color:var(--red)"></i> Confirm Delete</div>
        <div class="mp-modal-sub">${message}</div>
        <div class="mp-modal-actions" style="margin-top:20px">
            <button class="mp-modal-btn mp-modal-btn-danger" id="mpConfirmYes"><i class="fa-solid fa-trash"></i> Delete</button>
            <button class="mp-modal-btn mp-modal-btn-secondary" id="mpConfirmNo">Cancel</button>
        </div>`, box => {
        box.querySelector('#mpConfirmYes').addEventListener('click', () => { mpHideModal(); onConfirm(); });
        box.querySelector('#mpConfirmNo').addEventListener('click', mpHideModal);
    });
}

function sendExamPolicyStart() {
    examPolicyActive = true;

    if (!socket || !socket.connected) {
        return;
    }

    socket.emit('exam-policy-start', buildExamPolicyPayload({
        startedAt: Date.now()
    }));
}

function sendExamPolicyStop() {
    examPolicyActive = false;

    if (!socket || !socket.connected) {
        return;
    }

    socket.emit('exam-policy-stop', {
        stoppedAt: Date.now()
    });
}

function startExamTimer() {
    if (examTimerInterval) return;

    const isFreshStart = !examPaused;

    if (isFreshStart) {
        // Fresh start — read inputs
        const h = Math.max(0, parseInt(examHoursInput.value) || 0);
        const m = Math.max(0, parseInt(examMinutesInput.value) || 0);
        const s = Math.max(0, parseInt(examSecondsInput.value) || 0);
        examTotalSeconds = h * 3600 + m * 60 + s;
        if (examTotalSeconds <= 0) return;
        examRemainingSeconds = examTotalSeconds;
        examSessionId = `exam-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
        examFiveMinuteWarningTriggered = examTotalSeconds === 300;
        ringArc.classList.remove('arc-ended');
        timerDigits.classList.remove('digits-ended');
        examWarning.style.display = 'none';
    }

    examPaused = false;
    // Tell the main process an exam is in progress, so closing the app window prompts
    // "an exam is running — close or stay?" instead of silently ending the exam.
    try { ipcRenderer.send('set-exam-running', true); } catch (_) {}
    timerDigits.textContent = formatExamTime(examRemainingSeconds);
    updateRingProgress(examRemainingSeconds, examTotalSeconds);
    timerState.textContent = 'RUNNING';
    setExamStatusBadge('running');
    ringArc.classList.remove('arc-running');
    void ringArc.offsetWidth; // force reflow to restart animation
    ringArc.classList.add('arc-running');

    startExamBtn.disabled = true;
    startExamBtn.innerHTML = '<i class="fa-solid fa-play"></i> Start Exam';
    pauseExamBtn.disabled = false;
    pauseExamBtn.innerHTML = '<i class="fa-solid fa-pause"></i> Pause';
    examHoursInput.disabled = true;
    examMinutesInput.disabled = true;
    examSecondsInput.disabled = true;
    document.querySelectorAll('.preset-btn').forEach(b => b.disabled = true);
    document.querySelectorAll('.eti-arrow').forEach(b => b.disabled = true);

    if (isFreshStart) {
        sendExamPolicyStart();
    }
    broadcastExamTimerState('running');

    examTimerInterval = setInterval(() => {
        examRemainingSeconds--;
        if (examRemainingSeconds === 300) {
            examFiveMinuteWarningTriggered = true;
        }

        if (examRemainingSeconds <= 0) {
            examRemainingSeconds = 0;
            timerDigits.textContent = '00:00:00';
            updateRingProgress(examRemainingSeconds, examTotalSeconds);
            timerState.textContent = 'ENDED';
            setExamStatusBadge('ended');
            timerDigits.classList.add('digits-ended');
            ringArc.classList.remove('arc-running');
            ringArc.classList.add('arc-ended');
            ringArc.style.strokeDashoffset = String(RING_CIRCUMFERENCE);
            examWarning.style.display = 'flex';
            examWarningText.textContent = 'Exam ended — all student screens have been frozen!';
            startExamBtn.disabled = false;
            pauseExamBtn.disabled = true;
            broadcastExamTimerState('ended');
            freezeAllStudents();
            clearInterval(examTimerInterval);
            examTimerInterval = null;
            return;
        }

        timerDigits.textContent = formatExamTime(examRemainingSeconds);
        updateRingProgress(examRemainingSeconds, examTotalSeconds);

        if (examRemainingSeconds === 300) {
            examWarning.style.display = 'flex';
            examWarningText.textContent = '5 minutes remaining — prepare to wrap up!';
        } else if (examRemainingSeconds === 60) {
            examWarningText.textContent = '1 minute remaining!';
        }

        broadcastExamTimerState('running');
    }, 1000);
}

function pauseExamTimer() {
    if (!examTimerInterval) return;
    clearInterval(examTimerInterval);
    examTimerInterval = null;
    examPaused = true;
    timerState.textContent = 'PAUSED';
    setExamStatusBadge('paused');
    ringArc.classList.remove('arc-running');
    startExamBtn.disabled = false;
    startExamBtn.innerHTML = '<i class="fa-solid fa-play"></i> Resume';
    pauseExamBtn.disabled = true;
    broadcastExamTimerState('paused');
}

function resetExamTimer() {
    if (examTimerInterval) {
        clearInterval(examTimerInterval);
        examTimerInterval = null;
    }
    // Exam is over — allow the app window to close without the "exam running" prompt.
    try { ipcRenderer.send('set-exam-running', false); } catch (_) {}

    // When the exam ends we freeze every student (blue lock screen). Reset must
    // lift that freeze so students return to their normal screen.
    unfreezeAllStudents();

    sendExamPolicyStop();
    clearExamTimerBroadcast();
    examPaused = false;
    examTotalSeconds = 0;
    examRemainingSeconds = 0;
    examSessionId = null;
    examFiveMinuteWarningTriggered = false;
    timerDigits.textContent = '00:00:00';
    timerDigits.classList.remove('digits-ended');
    timerState.textContent = 'READY';
    setExamStatusBadge('ready');
    ringArc.style.strokeDashoffset = '0';
    ringArc.classList.remove('arc-running', 'arc-ended');
    examWarning.style.display = 'none';
    startExamBtn.disabled = false;
    startExamBtn.innerHTML = '<i class="fa-solid fa-play"></i> Start Exam';
    pauseExamBtn.disabled = true;
    pauseExamBtn.innerHTML = '<i class="fa-solid fa-pause"></i> Pause';
    examHoursInput.disabled = false;
    examMinutesInput.disabled = false;
    examSecondsInput.disabled = false;
    document.querySelectorAll('.preset-btn').forEach(b => b.disabled = false);
    document.querySelectorAll('.eti-arrow').forEach(b => b.disabled = false);
}

// ===== ACTIVITY REPORT FUNCTIONS =====
function populateStudentSelectForReport() {
    const select = document.getElementById('studentSelectReport');
    if (!select) return;

    // Clear and rebuild options
    select.innerHTML = '<option value="">-- All Students --</option>';

    connectedStudents.forEach((student) => {
        const option = document.createElement('option');
        option.value = student.student_id;
        option.textContent = formatStudentLabel(student);
        select.appendChild(option);
    });
}

function escapeReportHtml(value) {
    return String(value == null ? '' : value).replace(/[&<>"']/g, (c) => ({
        '&': '&amp;',
        '<': '&lt;',
        '>': '&gt;',
        '"': '&quot;',
        "'": '&#39;'
    }[c]));
}

function formatActivityReportTime(value) {
    if (!value) return '';
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return String(value);
    return date.toLocaleString();
}

function formatDisplayUrl(url) {
    const value = String(url || '').trim();
    if (!value) {
        return '';
    }

    try {
        const parsed = new URL(value.includes('://') ? value : `https://${value}`);
        const path = parsed.pathname && parsed.pathname !== '/' ? parsed.pathname : '';
        return `${parsed.hostname}${path}`;
    } catch (_error) {
        return value.length > 80 ? `${value.slice(0, 77)}...` : value;
    }
}

function getUrlColor(url) {
    const label = formatDisplayUrl(url) || 'site';
    let hash = 0;
    for (let i = 0; i < label.length; i += 1) {
        hash = label.charCodeAt(i) + ((hash << 5) - hash);
    }
    return AR_APP_PALETTE[Math.abs(hash) % AR_APP_PALETTE.length];
}

function renderBrowserSiteUsage(sites, totalMs) {
    if (!Array.isArray(sites) || sites.length === 0) {
        return '';
    }

    const rows = sites.slice(0, 25).map((entry) => {
        const sharePct = totalMs > 0 ? (entry.totalMs / totalMs) * 100 : 0;
        return `
            <div class="ar-url-row">
                <div>
                    <div class="ar-url-link" title="${escapeReportHtml(entry.url || '')}">${escapeReportHtml(entry.url || '')}</div>
                    <div class="ar-url-meta">${escapeReportHtml(entry.app || '')}${entry.host ? ` · ${escapeReportHtml(entry.host)}` : ''} · ${entry.sessions || 0} visit${entry.sessions === 1 ? '' : 's'} · ${sharePct.toFixed(0)}%</div>
                </div>
                <div class="ar-url-duration">${formatActivityDuration(entry.totalMs)}</div>
            </div>
        `;
    }).join('');

    return `<div class="ar-url-list">${rows}</div>`;
}

function formatActivityDuration(ms) {
    const totalSeconds = Math.max(0, Math.floor(Number(ms) || 0) / 1000);
    if (totalSeconds < 60) {
        return `${Math.round(totalSeconds)}s`;
    }
    const minutes = Math.floor(totalSeconds / 60);
    const seconds = Math.round(totalSeconds % 60);
    if (minutes < 60) {
        return `${minutes}m ${seconds}s`;
    }
    const hours = Math.floor(minutes / 60);
    return `${hours}h ${minutes % 60}m`;
}

// Stable palette: same app -> same colour every refresh so the timeline
// stays visually anchored as new activity arrives.
const AR_APP_PALETTE = [
    '#4f8ef7', '#22c55e', '#f59e0b', '#a855f7', '#ef4444',
    '#06b6d4', '#84cc16', '#ec4899', '#eab308', '#14b8a6',
    '#6366f1', '#f97316', '#10b981', '#f43f5e', '#0ea5e9'
];

function getAppColor(appName) {
    const key = String(appName || 'Unknown');
    let hash = 0;
    for (let i = 0; i < key.length; i++) {
        hash = ((hash << 5) - hash) + key.charCodeAt(i);
        hash |= 0;
    }
    return AR_APP_PALETTE[Math.abs(hash) % AR_APP_PALETTE.length];
}

function formatTimeShort(value) {
    if (!value) return '—';
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return String(value);
    return date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

function formatRelativeAgo(value) {
    if (!value) return '—';
    const ts = new Date(value).getTime();
    if (Number.isNaN(ts)) return String(value);
    const diff = Math.max(0, Date.now() - ts);
    if (diff < 60000) return `${Math.floor(diff / 1000)}s ago`;
    if (diff < 3600000) return `${Math.floor(diff / 60000)}m ago`;
    return `${Math.floor(diff / 3600000)}h ${Math.floor((diff % 3600000) / 60000)}m ago`;
}

function renderUsageBars(apps, totalMs) {
    if (!Array.isArray(apps) || apps.length === 0) {
        return '<div class="ar-empty" style="padding:18px;">No app usage recorded yet.</div>';
    }

    const maxMs = apps[0].totalMs || 1;
    const rows = apps.map((entry) => {
        const widthPct = Math.max(2, (entry.totalMs / maxMs) * 100);
        const sharePct = totalMs > 0 ? (entry.totalMs / totalMs) * 100 : 0;
        const color = getAppColor(entry.app);
        return `
            <div class="ar-bar-row">
                <div class="ar-bar-name" title="${escapeReportHtml(entry.app)}">
                    <span class="ar-bar-dot" style="background:${color}"></span>
                    <span>${escapeReportHtml(entry.app)}</span>
                </div>
                <div class="ar-bar-track">
                    <div class="ar-bar-fill" style="width:${widthPct}%; background:${color}"></div>
                </div>
                <div class="ar-bar-time">
                    <strong>${formatActivityDuration(entry.totalMs)}</strong>
                    <div>${sharePct.toFixed(0)}%</div>
                </div>
            </div>
        `;
    }).join('');

    return `<div class="ar-bars">${rows}</div>`;
}

// SVG pie slice path. Angles in radians, 0 = top, sweeping clockwise.
function describeArcSlice(cx, cy, r, startAngle, endAngle) {
    const toXY = (ang) => [cx + r * Math.sin(ang), cy - r * Math.cos(ang)];
    const [x1, y1] = toXY(startAngle);
    const [x2, y2] = toXY(endAngle);
    const largeArc = (endAngle - startAngle) > Math.PI ? 1 : 0;
    return `M ${cx} ${cy} L ${x1.toFixed(2)} ${y1.toFixed(2)} A ${r} ${r} 0 ${largeArc} 1 ${x2.toFixed(2)} ${y2.toFixed(2)} Z`;
}

function renderUsagePie(apps, totalMs) {
    if (!Array.isArray(apps) || apps.length === 0) {
        return '<div class="ar-empty" style="padding:18px;">No app usage recorded yet.</div>';
    }

    const total = totalMs > 0 ? totalMs : apps.reduce((acc, e) => acc + (e.totalMs || 0), 0) || 1;
    // Show the top apps individually; roll the long tail into a single "Other" slice.
    const top = apps.slice(0, 8);
    const restMs = apps.slice(8).reduce((acc, e) => acc + (e.totalMs || 0), 0);
    const slices = top.map((e) => ({ label: e.app, ms: e.totalMs || 0, color: getAppColor(e.app) }));
    if (restMs > 0) {
        slices.push({ label: `Other (${apps.length - 8})`, ms: restMs, color: '#94a3b8' });
    }

    const cx = 90, cy = 90, r = 86;
    let angle = 0;
    let paths;
    if (slices.length === 1) {
        // A single full circle — an SVG arc can't draw a 360° slice.
        paths = `<circle cx="${cx}" cy="${cy}" r="${r}" fill="${slices[0].color}"></circle>`;
    } else {
        paths = slices.map((s) => {
            const start = angle;
            const end = angle + (s.ms / total) * Math.PI * 2;
            angle = end;
            return `<path d="${describeArcSlice(cx, cy, r, start, end)}" fill="${s.color}" stroke="#0b1220" stroke-width="1.5"></path>`;
        }).join('');
    }

    const legend = slices.map((s) => {
        const pct = total > 0 ? (s.ms / total) * 100 : 0;
        return `
            <div class="ar-pie-legend-item">
                <span class="ar-legend-swatch" style="background:${s.color}"></span>
                <span class="ar-pie-legend-name" title="${escapeReportHtml(s.label)}">${escapeReportHtml(s.label)}</span>
                <span class="ar-pie-legend-val"><strong>${formatActivityDuration(s.ms)}</strong> · ${pct.toFixed(0)}%</span>
            </div>`;
    }).join('');

    return `
        <div class="ar-pie-wrap">
            <svg class="ar-pie" viewBox="0 0 180 180" role="img" aria-label="Time spent per app">${paths}</svg>
            <div class="ar-pie-legend">${legend}</div>
        </div>`;
}

function renderTimelineBar(segments, totalMs) {
    if (!Array.isArray(segments) || segments.length === 0 || totalMs <= 0) {
        return '';
    }

    const blocks = segments.map((seg) => {
        const widthPct = Math.max(0.5, (seg.durationMs / totalMs) * 100);
        const color = getAppColor(seg.app);
        const startedAt = formatTimeShort(seg.startedAt);
        const endedAt = seg.ongoing ? 'now' : formatTimeShort(seg.endedAt);
        const urlPart = seg.url ? ` · ${formatDisplayUrl(seg.url)}` : '';
        const tooltip = `${seg.app}${urlPart} · ${startedAt}–${endedAt} · ${formatActivityDuration(seg.durationMs)}`;
        return `<div class="ar-timeline-block" style="width:${widthPct}%; background:${color}" title="${escapeReportHtml(tooltip)}"></div>`;
    }).join('');

    return `<div class="ar-timeline">${blocks}</div>`;
}

function renderTimelineLegend(apps) {
    if (!Array.isArray(apps) || apps.length === 0) return '';
    const top = apps.slice(0, 8);
    const items = top.map((entry) => `
        <span class="ar-legend-item">
            <span class="ar-legend-swatch" style="background:${getAppColor(entry.app)}"></span>
            ${escapeReportHtml(entry.app)}
        </span>
    `).join('');
    return `<div class="ar-timeline-legend">${items}</div>`;
}

function renderSingleStudentTransitions(content, data) {
    const summary = data.summary || { apps: [], totalMs: 0, currentApp: null, currentAppSince: null, segments: [] };
    const browserSummary = data.browserSummary || { sites: [], totalMs: 0, currentUrl: null, currentUrlSince: null };
    const transitions = Array.isArray(data.transitions) ? data.transitions : [];
    const apps = Array.isArray(summary.apps) ? summary.apps : [];
    const segments = Array.isArray(summary.segments) ? summary.segments : (data.segments || []);
    const browserSites = Array.isArray(browserSummary.sites) ? browserSummary.sites : [];

    const currentApp = summary.currentApp;
    const currentSince = summary.currentAppSince;
    const currentUrl = browserSummary.currentUrl;
    const currentUrlSince = browserSummary.currentUrlSince;
    const topApp = apps[0];
    const topSite = browserSites[0];

    const statsHtml = `
        <div class="ar-grid">
            <div class="ar-stat">
                <div class="ar-stat-label">Student</div>
                <div class="ar-stat-value">${escapeReportHtml(data.studentName || 'Unknown')}</div>
                <div class="ar-stat-sub">${escapeReportHtml(data.pcName || '')} · joined ${formatTimeShort(data.connectedAt)}</div>
            </div>
            <div class="ar-stat">
                <div class="ar-stat-label">Currently active</div>
                <div class="ar-stat-value">
                    ${currentApp ? `<span class="ar-live-dot"></span><span style="color:${getAppColor(currentApp)}">${escapeReportHtml(currentApp)}</span>` : '<span style="color:var(--muted)">No activity yet</span>'}
                </div>
                <div class="ar-stat-sub">${currentSince ? `since ${formatTimeShort(currentSince)} (${formatRelativeAgo(currentSince)})` : ''}</div>
            </div>
            <div class="ar-stat">
                <div class="ar-stat-label">Total tracked time</div>
                <div class="ar-stat-value">${formatActivityDuration(summary.totalMs || 0)}</div>
                <div class="ar-stat-sub">${apps.length} app${apps.length === 1 ? '' : 's'} used · ${transitions.length} switch${transitions.length === 1 ? '' : 'es'}</div>
            </div>
            <div class="ar-stat">
                <div class="ar-stat-label">Most used app</div>
                <div class="ar-stat-value">
                    ${topApp ? `<span class="ar-bar-dot" style="background:${getAppColor(topApp.app)}"></span><span>${escapeReportHtml(topApp.app)}</span>` : '<span style="color:var(--muted)">—</span>'}
                </div>
                <div class="ar-stat-sub">${topApp ? `${formatActivityDuration(topApp.totalMs)} · ${topApp.sharePct.toFixed(0)}%` : ''}</div>
            </div>
        </div>
        ${currentUrl ? `
        <div class="ar-grid" style="margin-top:12px">
            <div class="ar-stat" style="grid-column: 1 / -1">
                <div class="ar-stat-label">Current browser page (address bar)</div>
                <div class="ar-stat-value" style="font-size:14px;word-break:break-all">${escapeReportHtml(currentUrl)}</div>
                <div class="ar-stat-sub">${currentUrlSince ? `since ${formatTimeShort(currentUrlSince)} (${formatRelativeAgo(currentUrlSince)})` : ''}</div>
            </div>
        </div>
        ` : ''}
    `;

    const timelineHtml = segments.length > 0 ? `
        <div class="ar-section">
            <div class="ar-section-title">
                <h3><i class="fa-solid fa-clock-rotate-left"></i> Session timeline</h3>
                <div class="ar-section-meta">${segments.length} session${segments.length === 1 ? '' : 's'}</div>
            </div>
            ${renderTimelineBar(segments, summary.totalMs)}
            ${renderTimelineLegend(apps)}
        </div>
    ` : '';

    const usageHtml = apps.length > 0 ? `
        <div class="ar-section">
            <div class="ar-section-title">
                <h3><i class="fa-solid fa-chart-pie"></i> Time spent per app</h3>
            </div>
            ${renderUsagePie(apps, summary.totalMs)}
        </div>
    ` : '';

    const browserHtml = browserSites.length > 0 ? `
        <div class="ar-section">
            <div class="ar-section-title">
                <h3><i class="fa-solid fa-globe"></i> Time spent per website</h3>
                <div class="ar-section-meta">${topSite ? `Top: ${escapeReportHtml(formatDisplayUrl(topSite.url))}` : ''}</div>
            </div>
            ${renderBrowserSiteUsage(browserSites, browserSummary.totalMs || 0)}
        </div>
    ` : '';

    let transitionsHtml = '';
    if (transitions.length > 0) {
        const sorted = transitions.slice().sort((a, b) =>
            new Date(b.transitionAt).getTime() - new Date(a.transitionAt).getTime()
        );
        const rows = sorted.slice(0, 50).map((t) => {
            const fromLabel = t.fromUrl
                ? `${t.fromApp} — ${formatDisplayUrl(t.fromUrl)}`
                : t.fromApp;
            const toLabel = t.toUrl
                ? `${t.toApp} — ${formatDisplayUrl(t.toUrl)}`
                : t.toApp;
            return `
            <tr>
                <td style="white-space:nowrap;color:var(--muted)">${formatActivityReportTime(t.transitionAt)}</td>
                <td><span class="ar-app-pill"><span class="ar-bar-dot" style="background:${getAppColor(t.fromApp)}"></span>${escapeReportHtml(fromLabel)}</span></td>
                <td><i class="fa-solid fa-arrow-right ar-arrow"></i><span class="ar-app-pill" style="margin-left:6px"><span class="ar-bar-dot" style="background:${getAppColor(t.toApp)}"></span>${escapeReportHtml(toLabel)}</span></td>
                <td style="color:var(--muted); white-space:nowrap">${formatActivityDuration(t.durationMs)}</td>
            </tr>
        `;
        }).join('');
        transitionsHtml = `
            <div class="ar-section">
                <div class="ar-section-title">
                    <h3><i class="fa-solid fa-list"></i> App switches</h3>
                    <div class="ar-section-meta">Last ${Math.min(50, transitions.length)} of ${transitions.length}</div>
                </div>
                <div style="overflow-x:auto">
                    <table class="ar-table">
                        <thead><tr><th>Time</th><th>From</th><th>To</th><th>Stayed</th></tr></thead>
                        <tbody>${rows}</tbody>
                    </table>
                </div>
            </div>
        `;
    }

    if (apps.length === 0 && transitions.length === 0) {
        content.innerHTML = `${statsHtml}
            <div class="ar-empty">No activity events recorded yet. The student client emits an update every 5 seconds — wait a moment and refresh.</div>`;
        return;
    }

    content.innerHTML = statsHtml + timelineHtml + usageHtml + browserHtml + transitionsHtml;
}

function renderAllStudentsTransitions(content, data) {
    const summaries = Array.isArray(data.students) ? data.students : [];
    const transitions = Array.isArray(data.transitions) ? data.transitions : [];

    if (summaries.length === 0) {
        content.innerHTML = `<div class="ar-empty">No students are connected right now.</div>`;
        return;
    }

    const totalTracked = summaries.reduce((acc, s) => acc + (s.summary?.totalMs || 0), 0);
    const activeApps = new Set();
    summaries.forEach((s) => {
        (s.summary?.apps || []).forEach((a) => activeApps.add(a.app));
    });

    const headerHtml = `
        <div class="ar-grid">
            <div class="ar-stat">
                <div class="ar-stat-label">Students</div>
                <div class="ar-stat-value">${summaries.length}</div>
                <div class="ar-stat-sub">connected and tracked</div>
            </div>
            <div class="ar-stat">
                <div class="ar-stat-label">Apps in use</div>
                <div class="ar-stat-value">${activeApps.size}</div>
                <div class="ar-stat-sub">unique apps across the class</div>
            </div>
            <div class="ar-stat">
                <div class="ar-stat-label">Total tracked time</div>
                <div class="ar-stat-value">${formatActivityDuration(totalTracked)}</div>
                <div class="ar-stat-sub">summed across every student</div>
            </div>
            <div class="ar-stat">
                <div class="ar-stat-label">Recent switches</div>
                <div class="ar-stat-value">${transitions.length}</div>
                <div class="ar-stat-sub">total app changes captured</div>
            </div>
        </div>
    `;

    const cards = summaries.map((s) => {
        const sum = s.summary || {};
        const apps = Array.isArray(sum.apps) ? sum.apps : [];
        const segments = Array.isArray(sum.segments) ? sum.segments : [];
        const top = apps[0];
        return `
            <div class="ar-student-card" data-student-id="${escapeReportHtml(s.studentId)}">
                <div class="ar-student-head">
                    <div>
                        <div class="ar-student-name">${escapeReportHtml(s.studentName || 'Unknown')}</div>
                        <div class="ar-student-pc">${escapeReportHtml(s.pcName || '')}</div>
                    </div>
                    <div style="font-size:11.5px; color:var(--muted); text-align:right">
                        ${formatActivityDuration(sum.totalMs || 0)}<br>
                        <span style="font-size:10px">${s.totalTransitions || 0} switches</span>
                    </div>
                </div>
                <div class="ar-student-now">
                    ${sum.currentApp ? `<span class="ar-live-dot"></span> <span>Now on</span> <strong style="color:${getAppColor(sum.currentApp)}">${escapeReportHtml(sum.currentApp)}</strong> <span style="color:var(--muted)">· ${formatRelativeAgo(sum.currentAppSince)}</span>` : '<span style="color:var(--muted)">No activity yet</span>'}
                </div>
                ${segments.length > 0 ? renderTimelineBar(segments, sum.totalMs || 0) : ''}
                ${top ? `<div style="font-size:11.5px; color:var(--muted)">Top: <span style="color:${getAppColor(top.app)}; font-weight:600">${escapeReportHtml(top.app)}</span> · ${formatActivityDuration(top.totalMs)} (${top.sharePct.toFixed(0)}%)</div>` : ''}
            </div>
        `;
    }).join('');

    let transitionsHtml = '';
    if (transitions.length > 0) {
        const rows = transitions.slice(0, 30).map((t) => `
            <tr>
                <td style="white-space:nowrap;color:var(--muted)">${formatActivityReportTime(t.transitionAt)}</td>
                <td style="font-weight:500">${escapeReportHtml(t.studentName)}</td>
                <td style="color:var(--muted)">${escapeReportHtml(t.pcName)}</td>
                <td><span class="ar-app-pill"><span class="ar-bar-dot" style="background:${getAppColor(t.fromApp)}"></span>${escapeReportHtml(t.fromApp)}</span></td>
                <td><i class="fa-solid fa-arrow-right ar-arrow"></i><span class="ar-app-pill" style="margin-left:6px"><span class="ar-bar-dot" style="background:${getAppColor(t.toApp)}"></span>${escapeReportHtml(t.toApp)}</span></td>
                <td style="color:var(--muted); white-space:nowrap">${formatActivityDuration(t.durationMs)}</td>
            </tr>
        `).join('');
        transitionsHtml = `
            <div class="ar-section">
                <div class="ar-section-title">
                    <h3><i class="fa-solid fa-list"></i> Recent app switches (all students)</h3>
                    <div class="ar-section-meta">Last ${Math.min(30, transitions.length)} of ${transitions.length}</div>
                </div>
                <div style="overflow-x:auto">
                    <table class="ar-table">
                        <thead><tr><th>Time</th><th>Student</th><th>PC</th><th>From</th><th>To</th><th>Stayed</th></tr></thead>
                        <tbody>${rows}</tbody>
                    </table>
                </div>
            </div>
        `;
    }

    content.innerHTML = `
        ${headerHtml}
        <div class="ar-section">
            <div class="ar-section-title">
                <h3><i class="fa-solid fa-users"></i> Per-student snapshot</h3>
                <div class="ar-section-meta">Click a card to drill down</div>
            </div>
            <div class="ar-students">${cards || '<div class="ar-empty">No activity captured yet.</div>'}</div>
        </div>
        ${transitionsHtml}
    `;

    content.querySelectorAll('.ar-student-card[data-student-id]').forEach((card) => {
        card.addEventListener('click', () => {
            const studentId = card.dataset.studentId;
            if (!studentId) return;
            const select = document.getElementById('studentSelectReport');
            if (select) select.value = studentId;
            displayActivityReport(studentId);
        });
    });

}

async function displayActivityReport(studentId) {
    const content = document.getElementById('activityReportContent');
    if (!content) return;

    // Only show the loading placeholder if the view is still empty —
    // when auto-refresh polls every few seconds we don't want a flicker.
    const isFirstLoad = !content.querySelector('.ar-grid')
        && !content.querySelector('.ar-section')
        && !content.querySelector('.ar-students');
    if (isFirstLoad) {
        content.innerHTML = '<div class="ar-empty">Loading activity data...</div>';
    }

    try {
        const apiBase = getEmbeddedApiBase();
        if (!studentId) {
            const response = await fetch(`${apiBase}/api/activity-report`);
            if (!response.ok) {
                throw new Error(`HTTP ${response.status}`);
            }
            const data = await response.json();
            renderAllStudentsTransitions(content, data);
            return;
        }

        const response = await fetch(`${apiBase}/api/activity-report/${studentId}`);
        if (!response.ok) {
            throw new Error(`HTTP ${response.status}`);
        }
        const data = await response.json();
        renderSingleStudentTransitions(content, data);
    } catch (err) {
        console.error('Error fetching activity report:', err);
        if (isFirstLoad) {
            content.innerHTML = `<div class="ar-empty" style="color:#f39c12">Error loading activity report: ${escapeReportHtml(err.message || err)}</div>`;
        }
    }
}

function freezeAllStudents() {
    if (!socket || !socket.connected) return 0;
    let count = 0;
    connectedStudents.forEach((_ws, studentId) => {
        socket.emit('freeze-student', { studentId });
        count += 1;
    });
    return count;
}

function unfreezeAllStudents() {
    if (!socket || !socket.connected) return 0;
    let count = 0;
    connectedStudents.forEach((_ws, studentId) => {
        socket.emit('unfreeze-student', { studentId });
        count += 1;
    });
    return count;
}

function updateBulkFreezeButtons() {
    const freezeAllBtn = document.getElementById('freezeAllBtn');
    const unfreezeAllBtn = document.getElementById('unfreezeAllBtn');
    if (!freezeAllBtn || !unfreezeAllBtn) return;
    const hasStudents = connectedStudents && connectedStudents.size > 0;
    const connected = !!(socket && socket.connected);
    const enabled = hasStudents && connected;
    freezeAllBtn.disabled = !enabled;
    unfreezeAllBtn.disabled = !enabled;
}

(function setupBulkFreezeButtons() {
    const freezeAllBtn = document.getElementById('freezeAllBtn');
    const unfreezeAllBtn = document.getElementById('unfreezeAllBtn');
    if (freezeAllBtn) {
        freezeAllBtn.addEventListener('click', () => {
            if (freezeAllBtn.disabled) return;
            const total = connectedStudents ? connectedStudents.size : 0;
            if (total === 0) {
                showNotification('No students are connected right now.', 'warning');
                return;
            }
            if (blockFreezeWhileSharing()) return;
            const sent = freezeAllStudents();
            if (sent > 0) {
                showNotification(`Freeze command sent to ${sent} student${sent === 1 ? '' : 's'}.`, 'success');
                if (typeof pushTeacherSessionNotify === 'function') {
                    pushTeacherSessionNotify(
                        'system',
                        'All students frozen',
                        `Freeze sent to ${sent} student${sent === 1 ? '' : 's'}.`,
                        { toast: false, dedupeKey: 'bulk-freeze' }
                    );
                }
            }
        });
    }
    if (unfreezeAllBtn) {
        unfreezeAllBtn.addEventListener('click', () => {
            if (unfreezeAllBtn.disabled) return;
            const sent = unfreezeAllStudents();
            if (sent > 0) {
                showNotification(`Unfreeze command sent to ${sent} student${sent === 1 ? '' : 's'}.`, 'success');
                if (typeof pushTeacherSessionNotify === 'function') {
                    pushTeacherSessionNotify(
                        'system',
                        'All students unfrozen',
                        `Unfreeze sent to ${sent} student${sent === 1 ? '' : 's'}.`,
                        { toast: false, dedupeKey: 'bulk-unfreeze' }
                    );
                }
            } else {
                showNotification('No students are connected right now.', 'warning');
            }
        });
    }
    updateBulkFreezeButtons();
})();

// ===== INITIALIZE =====
console.log('Teacher dashboard renderer loaded');

// Set default server URL from environment or config
initializeServerUrl();
renderEmbeddedServerNotice();
updateInputToggleButtons();

// Restore exam blocked sites + URL mode from localStorage
loadExamBlockedSitesFromStorage();
loadExamLockPreferencesFromStorage();
loadExamNetModeFromStorage();
loadAppLockdownFromStorage();
renderExamBlockedSitesList();

// App Lockdown wiring
if (examAppLockdownToggle) {
    examAppLockdownToggle.addEventListener('change', () => setAppLockdownEnabled(examAppLockdownToggle.checked));
}
if (examAllowedAppAddBtn && examAllowedAppInput) {
    const submitApp = () => {
        if (addAllowedApp(examAllowedAppInput.value)) examAllowedAppInput.value = '';
        examAllowedAppInput.focus();
    };
    examAllowedAppAddBtn.addEventListener('click', submitApp);
    examAllowedAppInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); submitApp(); } });
}
if (examAppPresetsRow) {
    examAppPresetsRow.addEventListener('click', (event) => {
        const btn = event.target.closest('[data-app-preset]');
        if (btn) applyExamAppPreset(btn.getAttribute('data-app-preset'));
    });
}

function bindExamLockToggle(toggle, reason) {
    if (!toggle) {
        return;
    }

    toggle.addEventListener('change', () => {
        persistExamLockPreferences();
        syncExamPolicyIfActive(reason);
    });
}

bindExamLockToggle(examUsbLockToggle, 'usb-lock-toggle');
bindExamLockToggle(examBluetoothLockToggle, 'bluetooth-lock-toggle');
bindExamLockToggle(examWifiTransferLockToggle, 'wifi-transfer-lock-toggle');

// Net mode radio buttons
if (examNetModeAllowAll) {
    examNetModeAllowAll.addEventListener('change', () => { if (examNetModeAllowAll.checked) setExamNetMode('allow-all'); });
}
if (examNetModeBlockAll) {
    examNetModeBlockAll.addEventListener('change', () => { if (examNetModeBlockAll.checked) setExamNetMode('block-all'); });
}
if (examNetModeAllowList) {
    examNetModeAllowList.addEventListener('change', () => { if (examNetModeAllowList.checked) setExamNetMode('allow-list'); });
}
if (examNetModeBlockList) {
    examNetModeBlockList.addEventListener('change', () => { if (examNetModeBlockList.checked) setExamNetMode('block-list'); });
}

// Per-student exception
if (examPerStudentSelect) {
    examPerStudentSelect.addEventListener('change', () => renderPerStudentExceptions());
}
if (examPerStudentAddBtn && examPerStudentUrlInput) {
    const submitPerStudent = () => {
        const studentId = examPerStudentSelect ? examPerStudentSelect.value : '';
        const url = examPerStudentUrlInput.value;
        if (addPerStudentUrlException(studentId, url)) {
            examPerStudentUrlInput.value = '';
        }
    };
    examPerStudentAddBtn.addEventListener('click', submitPerStudent);
    examPerStudentUrlInput.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') { e.preventDefault(); submitPerStudent(); }
    });
}

// ---- Multi-profile event listeners ----
// Grid "Add Teacher" header button
const mpAddTeacherBtn = document.getElementById('mpAddTeacherBtn');
if (mpAddTeacherBtn) mpAddTeacherBtn.addEventListener('click', mpShowCreateModal);

// Close modal when clicking overlay backdrop
const mpOverlay = document.getElementById('mpOverlay');
if (mpOverlay) {
    mpOverlay.addEventListener('click', (e) => { if (e.target === mpOverlay) mpHideModal(); });
}

// Back button
const mpBackBtn = document.getElementById('mpBackBtn');
if (mpBackBtn) mpBackBtn.addEventListener('click', () => { mpActiveTab = 'courses'; mpShowGrid(); });

// Lock / Delete
const mpLockBtn = document.getElementById('mpLockBtn');
if (mpLockBtn) mpLockBtn.addEventListener('click', mpLockProfile);
const mpDeleteBtn = document.getElementById('mpDeleteBtn');
if (mpDeleteBtn) mpDeleteBtn.addEventListener('click', mpDeleteProfile);

// Tab buttons
['courses', 'roster', 'settings'].forEach(t => {
    const btn = document.getElementById(`mpTabBtn_${t}`);
    if (btn) btn.addEventListener('click', () => mpSwitchTab(t));
});

// Add course
const mpNewCourseBtn = document.getElementById('mpNewCourseBtn');
const mpNewCourseInput = document.getElementById('mpNewCourseInput');
if (mpNewCourseBtn && mpNewCourseInput) {
    const submitCourse = () => { mpAddCourse(mpNewCourseInput.value); mpNewCourseInput.value = ''; };
    mpNewCourseBtn.addEventListener('click', submitCourse);
    mpNewCourseInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); submitCourse(); } });
}

// Add roster entry
const mpRosterAddBtn = document.getElementById('mpRosterAddBtn');
if (mpRosterAddBtn) {
    mpRosterAddBtn.addEventListener('click', () => {
        const pc   = (document.getElementById('mpRosterPcInput')   || {}).value || '';
        const name = (document.getElementById('mpRosterNameInput') || {}).value || '';
        const id   = (document.getElementById('mpRosterIdInput')   || {}).value || '';
        mpAddRosterEntry(pc, name, id);
        ['mpRosterPcInput','mpRosterNameInput','mpRosterIdInput'].forEach(iid => {
            const el = document.getElementById(iid); if (el) el.value = '';
        });
    });
}

// Push roster
const mpRosterPushBtn = document.getElementById('mpRosterPushBtn');
if (mpRosterPushBtn) mpRosterPushBtn.addEventListener('click', pushRosterToServer);

// Settings: save profile info
const mpSettingsSaveBtn = document.getElementById('mpSettingsSaveBtn');
if (mpSettingsSaveBtn) mpSettingsSaveBtn.addEventListener('click', mpSaveSettings);

// Settings: update password
const mpPwdSaveBtn = document.getElementById('mpPwdSaveBtn');
if (mpPwdSaveBtn) mpPwdSaveBtn.addEventListener('click', mpSavePassword);

if (examBlockedSiteAddBtn && examBlockedSiteInput) {
    const submitAdd = () => {
        const value = examBlockedSiteInput.value;
        if (addExamBlockedSite(value)) {
            examBlockedSiteInput.value = '';
        }
        examBlockedSiteInput.focus();
    };

    examBlockedSiteAddBtn.addEventListener('click', submitAdd);
    examBlockedSiteInput.addEventListener('keydown', (event) => {
        if (event.key === 'Enter') {
            event.preventDefault();
            submitAdd();
        }
    });
}

if (teacherNameInput) {
    const savedTeacherName = localStorage.getItem('teacherName');
    teacherNameInput.value = savedTeacherName || teacherNameInput.value || 'Teacher';
    teacherNameInput.addEventListener('change', (e) => {
        localStorage.setItem('teacherName', e.target.value.trim());
    });
}

if (serverAddressInput) {
    const savedServerUrl = localStorage.getItem('serverUrl');
    if (savedServerUrl) {
        serverAddressInput.value = savedServerUrl;
    }
}

setupMaterialDropzone();

setTimeout(async () => {
    await renderEmbeddedServerNotice();
    if (!socket || !socket.connected) {
        await connectToServer();
    }
}, 1200);

function setupMaterialDropzone() {
    const dropzone = document.getElementById('materialDropzone');
    const fileInput = document.getElementById('materialFile');
    const titleEl = document.getElementById('materialDropzoneTitle');
    const subEl = document.getElementById('materialDropzoneSub');
    const iconEl = document.getElementById('materialDropzoneIcon');

    if (!dropzone || !fileInput || !titleEl || !subEl || !iconEl) {
        return;
    }

    const defaultTitle = 'Drop a file or click to browse';
    const defaultSub = 'PDF, PPT, DOC, TXT — up to 500 MB';
    const defaultIcon = '<i class="fa-solid fa-cloud-arrow-up"></i>';

    function reflectFile(file) {
        try {
            if (!file) {
                dropzone.classList.remove('is-filled');
                titleEl.textContent = defaultTitle;
                subEl.textContent = defaultSub;
                iconEl.innerHTML = defaultIcon;
                const existingClear = dropzone.querySelector('.mat-dropzone-clear');
                if (existingClear) existingClear.remove();
                return;
            }

            dropzone.classList.add('is-filled');
            titleEl.textContent = file.name;
            const sizeBytes = typeof file.size === 'number' ? file.size : 0;
            try {
                subEl.textContent = (typeof formatFileSize === 'function')
                    ? formatFileSize(sizeBytes)
                    : `${sizeBytes} bytes`;
            } catch (_e) {
                subEl.textContent = `${sizeBytes} bytes`;
            }

            const ext = (file.name && file.name.includes('.'))
                ? file.name.split('.').pop().toLowerCase()
                : '';
            const iconMap = {
                pdf: 'fa-file-pdf',
                doc: 'fa-file-word',
                docx: 'fa-file-word',
                ppt: 'fa-file-powerpoint',
                pptx: 'fa-file-powerpoint',
                txt: 'fa-file-lines'
            };
            iconEl.innerHTML = `<i class="fa-solid ${iconMap[ext] || 'fa-file'}"></i>`;

            let clearBtn = dropzone.querySelector('.mat-dropzone-clear');
            if (!clearBtn) {
                clearBtn = document.createElement('button');
                clearBtn.type = 'button';
                clearBtn.className = 'mat-dropzone-clear';
                clearBtn.innerHTML = '<i class="fa-solid fa-xmark"></i> Remove';
                clearBtn.addEventListener('click', (event) => {
                    event.preventDefault();
                    event.stopPropagation();
                    fileInput.value = '';
                    reflectFile(null);
                });
                dropzone.appendChild(clearBtn);
            }
        } catch (err) {
            console.error('[materialDropzone] reflectFile failed:', err);
        }
    }

    function handleFileInputChange(source) {
        const file = fileInput.files && fileInput.files[0];
        console.log('[materialDropzone]', source, 'file=', file && file.name, 'size=', file && file.size);
        reflectFile(file);
    }

    fileInput.addEventListener('change', () => handleFileInputChange('change'));
    fileInput.addEventListener('input', () => handleFileInputChange('input'));

    ['dragenter', 'dragover'].forEach((eventName) => {
        dropzone.addEventListener(eventName, (event) => {
            event.preventDefault();
            event.stopPropagation();
            dropzone.classList.add('is-drag');
        });
    });

    ['dragleave', 'drop'].forEach((eventName) => {
        dropzone.addEventListener(eventName, (event) => {
            event.preventDefault();
            event.stopPropagation();
            dropzone.classList.remove('is-drag');
        });
    });

    dropzone.addEventListener('drop', (event) => {
        const files = event.dataTransfer?.files;
        if (!files || files.length === 0) return;
        try {
            const dt = new DataTransfer();
            dt.items.add(files[0]);
            fileInput.files = dt.files;
        } catch (_e) {
            // Older Electron may not support DataTransfer constructor; fallback to direct assignment.
            try { fileInput.files = files; } catch (_err) { /* ignore */ }
        }
        reflectFile(fileInput.files && fileInput.files[0]);
    });
}

// Save server URL to localStorage when changed
serverAddressInput.addEventListener('change', (e) => {
    serverUrl = e.target.value.trim();
    localStorage.setItem('serverUrl', serverUrl);
});

// Activity Report event listeners
const studentSelectReport = document.getElementById('studentSelectReport');
const exportReportBtn = document.getElementById('exportReportBtn');
const refreshReportBtn = document.getElementById('refreshReportBtn');

// Poll the report every few seconds while the view is visible, so the
// "currently active" pill and timeline grow live without the user clicking
// anything. The poll auto-stops when the user leaves the view.
let activityReportPoll = null;

function getActivityReportPollIntervalMs() {
    try {
        const sec = parseInt(localStorage.getItem(SETTINGS_ACTIVITY_POLL_KEY) || '5', 10);
        if (!Number.isFinite(sec) || sec <= 0) {
            return 0;
        }
        return sec * 1000;
    } catch (_error) {
        return 5000;
    }
}

function startActivityReportAutoRefresh() {
    stopActivityReportAutoRefresh();
    const intervalMs = getActivityReportPollIntervalMs();
    if (!intervalMs) {
        return;
    }
    activityReportPoll = setInterval(() => {
        if (currentView !== 'activity-report') {
            stopActivityReportAutoRefresh();
            return;
        }
        const studentId = studentSelectReport?.value || '';
        displayActivityReport(studentId);
    }, intervalMs);
}
function stopActivityReportAutoRefresh() {
    if (activityReportPoll) {
        clearInterval(activityReportPoll);
        activityReportPoll = null;
    }
}
window.startActivityReportAutoRefresh = startActivityReportAutoRefresh;
window.stopActivityReportAutoRefresh = stopActivityReportAutoRefresh;

if (studentSelectReport) {
    studentSelectReport.addEventListener('change', (e) => {
        const studentId = e.target.value;
        if (studentId) {
            console.log('Fetching activity report for student:', studentId);
        }
        displayActivityReport(studentId);
    });
}

// In Activity Reports, pressing Esc while viewing one student returns to the
// all-students overview (the dropdown's "back" action).
document.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape') return;
    if (currentView !== 'activity-report') return;
    if (!studentSelectReport || !studentSelectReport.value) return;
    event.preventDefault();
    event.stopPropagation();
    studentSelectReport.value = '';
    displayActivityReport('');
});

if (refreshReportBtn) {
    refreshReportBtn.addEventListener('click', () => {
        const studentId = studentSelectReport?.value || '';
        refreshReportBtn.disabled = true;
        const original = refreshReportBtn.innerHTML;
        refreshReportBtn.innerHTML = '<i class="fa-solid fa-rotate fa-spin"></i> Refreshing';
        Promise.resolve(displayActivityReport(studentId)).finally(() => {
            setTimeout(() => {
                refreshReportBtn.disabled = false;
                refreshReportBtn.innerHTML = original;
            }, 300);
        });
    });
}

// Add debug button (will help diagnose issues)
window.testActivityTracking = () => {
    console.log('Testing activity tracking...');
    const studentId = studentSelectReport?.value;
    if (!studentId) {
        alert('Please select a student first');
        return;
    }

    // Create fake activity event for testing
    const testEvent = {
        studentId: studentId,
        studentName: 'Test Student',
        activity: 'Test App - ' + new Date().toLocaleTimeString(),
        timestamp: Date.now(),
        activityType: 'test'
    };

    console.log('Emitting test activity:', testEvent);
    socket?.emit('student-activity', testEvent);

    addLog('Test activity sent - check server logs');
};

if (exportReportBtn) {
    const exportOriginalHtml = exportReportBtn.innerHTML;
    exportReportBtn.addEventListener('click', async () => {
        const studentId = studentSelectReport?.value || '';

        try {
            exportReportBtn.disabled = true;
            exportReportBtn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Exporting…';

            const apiBase = getEmbeddedApiBase();
            const url = studentId
                ? `${apiBase}/api/activity-report/${studentId}/export/csv`
                : `${apiBase}/api/activity-report/export/csv`;

            const response = await fetch(url);
            if (!response.ok) {
                throw new Error(`HTTP ${response.status}`);
            }
            const blob = await response.blob();

            const link = document.createElement('a');
            link.href = URL.createObjectURL(blob);
            const today = new Date().toISOString().slice(0, 10);
            link.download = studentId
                ? `activity_report_${today}.csv`
                : `activity_all_students_${today}.csv`;
            document.body.appendChild(link);
            link.click();
            document.body.removeChild(link);
            URL.revokeObjectURL(link.href);

            showNotification('Activity report exported.', 'success');
        } catch (err) {
            showNotification(`Failed to export report: ${err.message}`, 'danger');
        } finally {
            exportReportBtn.disabled = false;
            exportReportBtn.innerHTML = exportOriginalHtml;
        }
    });
}

// Threshold (bytes) above which we use direct teacher-host transfer.
// Below this, the legacy upload-to-server flow is fine and lets PDFs render
// inline in the student's PDF viewer (which currently fetches from the
// central server). 80 MB keeps PDFs/slides on the server, sends huge
// archives/videos peer-to-peer.
const DIRECT_SHARE_SIZE_THRESHOLD = 80 * 1024 * 1024;

async function shareMaterialToStudents() {
    if (!socket || !socket.connected) {
        alert('Connect to server first');
        return;
    }

    const materialFile = materialFileInput.files[0];
    if (!materialFile) {
        alert('Please choose a file (PDF, PPTX, DOCX, etc).');
        return;
    }

    const title = materialTitleInput.value.trim() || materialFile.name;
    const annotation = materialAnnotationInput.value.trim();

    // For large files we host the file directly on the teacher PC and let
    // students stream it over LAN — avoids the multer/server bottleneck.
    const useDirectShare = materialFile.size > DIRECT_SHARE_SIZE_THRESHOLD && materialFile.path;

    try {
        shareMaterialBtn.disabled = true;
        shareMaterialBtn.textContent = useDirectShare ? 'Preparing direct share…' : 'Uploading…';

        if (useDirectShare) {
            const teacherIp = getLocalIPAddress();
            if (!teacherIp || teacherIp === 'localhost') {
                throw new Error('Could not detect teacher LAN IP address');
            }

            const result = await ipcRenderer.invoke('register-shared-file', {
                path: materialFile.path,
                name: materialFile.name,
                mimeType: materialFile.type || 'application/octet-stream'
            });

            if (!result || !result.success) {
                throw new Error((result && result.error) || 'Could not register file with the local file server');
            }

            const directUrl = `http://${teacherIp}:${result.port}/files/${result.id}`;

            socket.emit('create-material', {
                title,
                annotation,
                filename: result.id,
                originalname: result.name,
                fileSize: result.size,
                mimeType: materialFile.type || 'application/octet-stream',
                uploadedAt: new Date().toISOString(),
                directUrl,
                transferMode: 'direct'
            });

            showNotification(`Sharing ${result.name} (${formatTeacherChatFileSize(result.size)}) directly with all students`);
            addLog(`Material shared (direct): ${result.name} via ${directUrl}`);
        } else {
            const formData = new FormData();
            formData.append('file', materialFile);

            const response = await fetch(`${getEmbeddedApiBase()}/upload`, {
                method: 'POST',
                body: formData
            });

            const result = await response.json();
            if (!response.ok || !result.success) {
                throw new Error(result.error || 'Upload failed');
            }

            socket.emit('create-material', {
                title,
                annotation,
                filename: result.file.filename,
                originalname: result.file.originalname,
                fileSize: result.file.size,
                mimeType: materialFile.type || 'application/octet-stream',
                uploadedAt: result.file.uploadedAt,
                transferMode: 'server'
            });

            addLog(`Material shared (server): ${result.file.originalname}`);
        }

        materialTitleInput.value = '';
        materialAnnotationInput.value = '';
        materialFileInput.value = '';
        materialFileInput.dispatchEvent(new Event('change'));
    } catch (error) {
        console.error('Share material error:', error);
        alert(`Failed to share material: ${error.message}`);
    } finally {
        shareMaterialBtn.disabled = false;
        shareMaterialBtn.innerHTML = '<i class="fa-solid fa-share-from-square"></i> <span>Share to All Students</span>';
    }
}

function getMaterialIconForExt(ext) {
    const e = String(ext || '').toLowerCase();
    if (e === 'pdf') return { cls: 'is-pdf', icon: 'fa-file-pdf' };
    if (e === 'doc' || e === 'docx') return { cls: 'is-doc', icon: 'fa-file-word' };
    if (e === 'ppt' || e === 'pptx') return { cls: 'is-ppt', icon: 'fa-file-powerpoint' };
    if (e === 'txt') return { cls: '', icon: 'fa-file-lines' };
    return { cls: '', icon: 'fa-file' };
}

function formatRelativeTime(value) {
    if (!value) return '';
    const ts = new Date(value).getTime();
    if (!ts || Number.isNaN(ts)) return '';
    const diff = Date.now() - ts;
    if (diff < 60_000) return 'Just now';
    if (diff < 3_600_000) return `${Math.floor(diff / 60_000)}m ago`;
    if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)}h ago`;
    return new Date(value).toLocaleDateString([], { month: 'short', day: 'numeric' });
}

function renderTeacherMaterials() {
    if (!teacherMaterialsList) {
        return;
    }

    const materials = Array.from(sharedMaterials.values()).sort((a, b) => {
        return new Date(b.uploadedAt || b.created_at || 0) - new Date(a.uploadedAt || a.created_at || 0);
    });

    const countBadge = document.getElementById('materialCountBadge');
    const countText = document.getElementById('materialCountText');
    if (countBadge && countText) {
        if (materials.length > 0) {
            countBadge.hidden = false;
            countText.textContent = `${materials.length} shared`;
        } else {
            countBadge.hidden = true;
        }
    }

    if (materials.length === 0) {
        teacherMaterialsList.innerHTML = `
            <div class="empty" style="padding:42px 20px">
                <div class="em-icon"><i class="fa-solid fa-book-open"></i></div>
                <div class="em-title">No materials shared yet</div>
                <div class="em-text">Upload and annotate a file to send it to your students.</div>
            </div>
        `;
        return;
    }

    teacherMaterialsList.innerHTML = materials.map((material) => {
        const totalStudents = Math.max(connectedStudents.size, 1);
        const acknowledgements = material.acknowledgements || {};
        const understood = Object.values(acknowledgements).filter(v => v === 'understood').length;
        const needHelp = Object.values(acknowledgements).filter(v => v === 'need_help').length;
        const pending = Math.max(connectedStudents.size - understood - needHelp, 0);
        const filename = material.filename || '';
        const ext = filename.includes('.') ? filename.split('.').pop() : '';
        const { cls: iconCls, icon } = getMaterialIconForExt(ext);
        const isPdf = filename.toLowerCase().endsWith('.pdf');
        const safeTitleAttr = escapeHtml(material.title || material.originalname || '');
        const titleText = escapeHtml(material.title || material.originalname || 'Material');
        const sizeText = formatFileSize(material.fileSize || 0);
        const timeText = formatRelativeTime(material.uploadedAt || material.created_at);
        const understoodPct = (understood / totalStudents) * 100;
        const helpPct = (needHelp / totalStudents) * 100;
        const transferLabel = material.transferMode === 'direct'
            ? '<span class="material-meta-item"><i class="fa-solid fa-bolt"></i> Direct LAN</span>'
            : '<span class="material-meta-item"><i class="fa-solid fa-server"></i> Via server</span>';

        const isPptx = /\.(pptx|ppt)$/i.test(filename);
        const viewBtn = isPdf
            ? `<a class="material-link" href="#" onclick="event.preventDefault();openPdfViewer('${escapeHtml(filename)}','${safeTitleAttr}')"><i class="fa-solid fa-eye"></i> View PDF</a>`
            : isPptx
                ? `<a class="material-link" href="#" onclick="event.preventDefault();openPptxViewer('${escapeHtml(filename)}','${safeTitleAttr}')"><i class="fa-solid fa-eye"></i> View Slides</a>`
                : '';

        return `
            <div class="material-card">
                <div class="material-card-head">
                    <div class="material-icon ${iconCls}"><i class="fa-solid ${icon}"></i></div>
                    <div class="material-head-text">
                        <div class="material-title">${titleText}</div>
                        <div class="material-meta">
                            <span class="material-meta-item"><i class="fa-regular fa-file"></i> ${escapeHtml(material.originalname || filename)}</span>
                            <span class="material-meta-item"><i class="fa-solid fa-database"></i> ${sizeText}</span>
                            ${timeText ? `<span class="material-meta-item"><i class="fa-regular fa-clock"></i> ${timeText}</span>` : ''}
                            ${transferLabel}
                        </div>
                    </div>
                </div>
                ${material.annotation ? `<div class="material-annotation">${escapeHtml(material.annotation)}</div>` : ''}
                <div class="material-progress" title="Understood vs Need help vs Pending">
                    <div class="material-progress-seg understood" style="width:${understoodPct}%"></div>
                    <div class="material-progress-seg help" style="width:${helpPct}%"></div>
                </div>
                <div class="material-stats">
                    <span class="material-stat understood"><i class="fa-solid fa-circle-check"></i> Understood: ${understood}</span>
                    <span class="material-stat help"><i class="fa-solid fa-circle-question"></i> Need help: ${needHelp}</span>
                    <span class="material-stat pending"><i class="fa-regular fa-clock"></i> Pending: ${pending}</span>
                </div>
                <div class="material-actions">
                    ${viewBtn}
                    <a class="material-link secondary" href="${getEmbeddedApiBase()}/download/${encodeURIComponent(filename)}?name=${encodeURIComponent(material.originalname || filename)}" download="${escapeHtml(material.originalname || filename)}"><i class="fa-solid fa-download"></i> Download</a>
                </div>
            </div>
        `;
    }).join('');
}

async function openPdfViewer(filename, title) {
    pdfViewerTitle.textContent = `PDF Viewer: ${title}`;
    pdfViewerModal.classList.add('active');
    currentViewingFilename = filename;

    drawingStrokes = [];
    deactivatePdfDrawingModes();
    updateToolState();

    if (pdfAnnotationInput) pdfAnnotationInput.value = '';

    const pdfUrl = `${getEmbeddedApiBase()}/download/${encodeURIComponent(filename)}`;
    await renderPdfIntoViewer(pdfUrl);
    loadMarksFromApp(filename); // restore any marks saved earlier for this file
}
window.openPdfViewer = openPdfViewer;

// PowerPoint slide viewer — converts the .pptx/.ppt to PDF on the embedded
// server (PowerPoint COM / LibreOffice) and renders it in the same page-based
// viewer, so the teacher gets a clean slide-by-slide view with annotations.
async function openPptxViewer(filename, title) {
    pdfViewerTitle.innerHTML = `<i class="fa-solid fa-file-powerpoint" style="color:#f97316"></i> Slides: ${escapeHtml(title || filename)}`;
    pdfViewerModal.classList.add('active');
    currentViewingFilename = filename;

    drawingStrokes = [];
    deactivatePdfDrawingModes();
    updateToolState();
    if (pdfAnnotationInput) pdfAnnotationInput.value = '';

    const container = document.getElementById('pdfPagesContainer');
    const errEl = document.getElementById('pdfLoadError');
    if (errEl) {
        errEl.hidden = true;
        errEl.textContent = '';
    }
    if (container) {
        container.innerHTML = `
            <div style="padding:48px 24px;text-align:center;color:var(--muted);font-size:14px">
                <i class="fa-solid fa-spinner fa-spin" style="font-size:26px;color:#f97316"></i>
                <div style="margin-top:16px;font-weight:600;color:var(--text)">Converting PowerPoint to slides…</div>
                <div style="margin-top:6px;font-size:12.5px">This takes a few seconds the first time. Cached afterwards.</div>
            </div>`;
    }

    try {
        const response = await fetch(`${getEmbeddedApiBase()}/api/material-slides/${encodeURIComponent(filename)}`);
        if (!response.ok) {
            let message = `HTTP ${response.status}`;
            try {
                const data = await response.json();
                if (data && data.error) message = data.error;
            } catch (_) { /* keep status */ }
            throw new Error(message);
        }

        const blob = await response.blob();
        const objectUrl = URL.createObjectURL(blob);
        await renderPdfIntoViewer(objectUrl);
        loadMarksFromApp(filename); // restore any marks saved earlier for this deck
        setTimeout(() => URL.revokeObjectURL(objectUrl), 120000);
    } catch (err) {
        console.error('PPTX view failed:', err);
        if (container) container.innerHTML = '';
        if (errEl) {
            errEl.hidden = false;
            errEl.textContent = `Could not open slides: ${err.message}. Make sure Microsoft PowerPoint (or LibreOffice) is installed on the teacher PC.`;
        }
    }
}
window.openPptxViewer = openPptxViewer;

// ============================================================
//  ASSIGNMENTS (teacher side)
// ============================================================
const ASG_FILE_TYPES = [
    { ext: 'pdf', label: 'PDF', icon: 'fa-file-pdf' },
    { ext: 'doc', label: 'DOC', icon: 'fa-file-word' },
    { ext: 'docx', label: 'DOCX', icon: 'fa-file-word' },
    { ext: 'ppt', label: 'PPT', icon: 'fa-file-powerpoint' },
    { ext: 'pptx', label: 'PPTX', icon: 'fa-file-powerpoint' },
    { ext: 'xls', label: 'XLS', icon: 'fa-file-excel' },
    { ext: 'xlsx', label: 'XLSX', icon: 'fa-file-excel' },
    { ext: 'txt', label: 'TXT', icon: 'fa-file-lines' },
    { ext: 'zip', label: 'ZIP', icon: 'fa-file-zipper' },
    { ext: 'png', label: 'PNG', icon: 'fa-file-image' },
    { ext: 'jpg', label: 'JPG', icon: 'fa-file-image' }
];
let asgInitialized = false;
let asgCurrentSubmissionsId = null;
let teacherAssignmentsCache = [];
let asgEditingId = null;          // null = create mode
let asgSearchTerm = '';

function initAssignmentsView() {
    if (!asgInitialized) {
        asgInitialized = true;
        renderAsgTypeChips();
        document.getElementById('asgNewBtn')?.addEventListener('click', () => openAsgForm(null));
        document.getElementById('asgFormCloseBtn')?.addEventListener('click', closeAsgForm);
        document.getElementById('asgSaveBtn')?.addEventListener('click', saveAssignmentForm);
        document.getElementById('asgAddTypeBtn')?.addEventListener('click', addCustomAsgType);
        document.getElementById('asgCustomType')?.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') { e.preventDefault(); addCustomAsgType(); }
        });
        document.getElementById('asgRefreshBtn')?.addEventListener('click', loadAssignments);
        document.getElementById('asgSearch')?.addEventListener('input', (e) => {
            asgSearchTerm = e.target.value.toLowerCase().trim();
            renderAsgList();
        });
        document.getElementById('asgFormModal')?.addEventListener('click', (e) => {
            if (e.target.id === 'asgFormModal') closeAsgForm();
        });
        document.getElementById('asgSubCloseBtn')?.addEventListener('click', () => {
            document.getElementById('asgSubmissionsModal').classList.remove('active');
            asgCurrentSubmissionsId = null;
        });
        document.getElementById('asgZipBtn')?.addEventListener('click', downloadAssignmentZip);
    }
    loadAssignments();
}

function renderAsgTypeChips() {
    const wrap = document.getElementById('asgTypeChips');
    if (!wrap) return;
    wrap.innerHTML = ASG_FILE_TYPES.map((t) =>
        `<span class="asg-type-chip" data-ext="${t.ext}"><i class="fa-solid ${t.icon}"></i> ${t.label}</span>`
    ).join('');
    wrap.querySelectorAll('.asg-type-chip').forEach((chip) => {
        chip.addEventListener('click', () => chip.classList.toggle('on'));
    });
}

// Add/select a custom file-type chip (e.g. cpp, java). Reuses an existing chip if present.
function addAsgTypeChip(ext, { selected = true } = {}) {
    const clean = String(ext || '').toLowerCase().replace(/[^a-z0-9]/g, '');
    if (!clean) return null;
    const wrap = document.getElementById('asgTypeChips');
    if (!wrap) return null;
    let chip = wrap.querySelector(`.asg-type-chip[data-ext="${clean}"]`);
    if (!chip) {
        chip = document.createElement('span');
        chip.className = 'asg-type-chip';
        chip.dataset.ext = clean;
        chip.innerHTML = `<i class="fa-solid fa-file-code"></i> ${clean.toUpperCase()}`;
        chip.addEventListener('click', () => chip.classList.toggle('on'));
        wrap.appendChild(chip);
    }
    chip.classList.toggle('on', selected);
    return chip;
}

function addCustomAsgType() {
    const input = document.getElementById('asgCustomType');
    if (!input) return;
    input.value.split(/[\s,]+/).forEach((t) => addAsgTypeChip(t, { selected: true }));
    input.value = '';
    input.focus();
}

function getSelectedAsgTypes() {
    return Array.from(document.querySelectorAll('#asgTypeChips .asg-type-chip.on')).map((c) => c.dataset.ext);
}

function formatAsgDeadline(iso) {
    if (!iso) return 'No deadline';
    return new Date(iso).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' });
}

function attemptsLabel(maxAttempts) {
    return (maxAttempts === 0 || maxAttempts == null) ? 'Unlimited attempts' : `${maxAttempts} attempt${maxAttempts !== 1 ? 's' : ''}`;
}

// ----- Create / Edit form (modal) -----
function openAsgForm(assignment) {
    asgEditingId = assignment ? assignment.id : null;
    const modal = document.getElementById('asgFormModal');
    const msg = document.getElementById('asgCreateMsg');
    if (msg) msg.textContent = '';

    document.getElementById('asgFormTitle').textContent = assignment ? 'Edit Assignment' : 'New Assignment';
    document.getElementById('asgSaveBtn').innerHTML = assignment
        ? '<i class="fa-solid fa-floppy-disk"></i> Save Changes'
        : '<i class="fa-solid fa-paper-plane"></i> Post Assignment';

    document.getElementById('asgTitle').value = assignment ? assignment.title : '';
    document.getElementById('asgDesc').value = assignment ? (assignment.description || '') : '';

    const now = new Date();
    // Don't let the date picker offer past days.
    document.getElementById('asgDate').min = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
    const d = assignment && assignment.deadline ? new Date(assignment.deadline) : new Date(Date.now() + 24 * 3600 * 1000);
    document.getElementById('asgDate').value = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    document.getElementById('asgTime').value = assignment && assignment.deadline
        ? `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}` : '23:59';

    // file types — rebuild the base chip list, then add any custom extensions this assignment uses
    renderAsgTypeChips();
    const selected = new Set(assignment ? (assignment.allowedExtensions || []) : ['pdf', 'docx']);
    document.querySelectorAll('#asgTypeChips .asg-type-chip').forEach((c) => c.classList.toggle('on', selected.has(c.dataset.ext)));
    selected.forEach((ext) => addAsgTypeChip(ext, { selected: true })); // custom (.cpp/.java/etc.) chips

    // question paper (PDF)
    const qf = document.getElementById('asgQuestionFile');
    if (qf) qf.value = '';
    const qcur = document.getElementById('asgQuestionCurrent');
    if (qcur) {
        qcur.textContent = (assignment && assignment.questionFile)
            ? `Current: ${assignment.questionFile.originalName} — choose a file to replace it.` : '';
    }
    // type chips + multiple are only editable when creating (changing them mid-way could
    // invalidate existing submissions); when editing we still let deadline + attempts change.
    document.getElementById('asgAllowMultiple').checked = assignment ? Boolean(assignment.allowMultiple) : false;
    // Late submissions on by default for new assignments; respect saved value when editing.
    document.getElementById('asgAllowLate').checked = assignment ? (assignment.allowLate !== false) : true;
    document.getElementById('asgMaxAttempts').value = String(assignment ? (assignment.maxAttempts ?? 1) : 1);

    modal.classList.add('active');
}

function closeAsgForm() {
    document.getElementById('asgFormModal')?.classList.remove('active');
    asgEditingId = null;
}

async function saveAssignmentForm() {
    const title = document.getElementById('asgTitle').value.trim();
    const description = document.getElementById('asgDesc').value.trim();
    const date = document.getElementById('asgDate').value;
    const time = document.getElementById('asgTime').value || '23:59';
    const allowedExtensions = getSelectedAsgTypes();
    const allowMultiple = document.getElementById('asgAllowMultiple').checked;
    const allowLate = document.getElementById('asgAllowLate').checked;
    const maxAttempts = parseInt(document.getElementById('asgMaxAttempts').value, 10);
    const msg = document.getElementById('asgCreateMsg');
    if (!title) { msg.textContent = 'Enter a title'; msg.style.color = '#f87171'; return; }
    if (allowedExtensions.length === 0) { msg.textContent = 'Pick at least one allowed file type'; msg.style.color = '#f87171'; return; }
    const deadline = date ? new Date(`${date}T${time}`).toISOString() : null;
    // Deadline can't be in the past (allow a 1-min grace for clock skew).
    if (deadline && new Date(deadline).getTime() < Date.now() - 60000) {
        msg.textContent = 'Deadline cannot be earlier than the current date & time'; msg.style.color = '#f87171'; return;
    }

    const questionInput = document.getElementById('asgQuestionFile');
    const questionFile = questionInput && questionInput.files && questionInput.files[0] ? questionInput.files[0] : null;
    if (questionFile && !/\.pdf$/i.test(questionFile.name)) {
        msg.textContent = 'The question paper must be a PDF'; msg.style.color = '#f87171'; return;
    }

    try {
        let res;
        if (asgEditingId) {
            res = await fetch(`${getEmbeddedApiBase()}/api/assignments/${asgEditingId}`, {
                method: 'PATCH',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ title, deadline, maxAttempts, allowLate })
            });
        } else {
            res = await fetch(`${getEmbeddedApiBase()}/api/assignments`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ title, description, deadline, allowedExtensions, allowMultiple, allowLate, maxAttempts, createdBy: teacherName || 'Teacher' })
            });
        }
        // Parse defensively — a missing route returns a 404 HTML page, not JSON.
        const raw = await res.text();
        let data = {};
        try { data = raw ? JSON.parse(raw) : {}; } catch (_) { data = {}; }
        if (!res.ok) {
            throw new Error(data.error || (res.status === 404
                ? 'This action needs the latest server — please fully restart (close & reopen) the Teacher app.'
                : `Request failed (HTTP ${res.status})`));
        }
        // Upload the question PDF (if chosen) to the new/edited assignment.
        const targetId = asgEditingId || (data.assignment && data.assignment.id);
        if (questionFile && targetId) {
            const fd = new FormData();
            fd.append('question', questionFile, questionFile.name);
            const qres = await fetch(`${getEmbeddedApiBase()}/api/assignments/${targetId}/question`, { method: 'POST', body: fd });
            if (!qres.ok) {
                const qraw = await qres.text();
                let qerr = ''; try { qerr = JSON.parse(qraw).error; } catch (_) {}
                showNotification('Assignment saved, but the question PDF failed: ' + (qerr || `HTTP ${qres.status}`));
            }
        }
        showNotification(asgEditingId ? 'Assignment updated' : 'Assignment posted to all students');
        closeAsgForm();
        loadAssignments();
    } catch (e) {
        msg.textContent = e.message; msg.style.color = '#f87171';
    }
}

// ----- List (Canvas-style, grouped Upcoming / Past) -----
async function loadAssignments() {
    const list = document.getElementById('asgList');
    if (!list) return;
    try {
        const res = await fetch(`${getEmbeddedApiBase()}/api/assignments`);
        const data = await res.json();
        teacherAssignmentsCache = data.assignments || [];
        renderAsgList();
    } catch (e) {
        list.innerHTML = `<div class="asg-empty" style="color:#f87171">Could not load: ${escapeHtml(e.message)}</div>`;
    }
}

function renderAsgList() {
    const list = document.getElementById('asgList');
    if (!list) return;
    let items = teacherAssignmentsCache;
    if (asgSearchTerm) items = items.filter((a) => (a.title || '').toLowerCase().includes(asgSearchTerm));

    if (items.length === 0) {
        list.innerHTML = `<div class="asg-empty">${asgSearchTerm ? 'No assignments match your search.' : 'No assignments yet — click <b>New Assignment</b> to create one.'}</div>`;
        return;
    }

    const upcoming = items.filter((a) => !a.isPastDue);
    const past = items.filter((a) => a.isPastDue);
    const group = (label, arr) => arr.length === 0 ? '' : `
        <div class="asg-group">
            <div class="asg-group-header" data-group-toggle>
                <i class="fa-solid fa-chevron-down asg-caret"></i> ${label}
                <span class="asg-group-count">${arr.length}</span>
            </div>
            <div class="asg-group-body">${arr.map(renderAsgRow).join('')}</div>
        </div>`;

    list.innerHTML = group('Upcoming Assignments', upcoming) + group('Past Assignments', past);

    list.querySelectorAll('[data-group-toggle]').forEach((h) =>
        h.addEventListener('click', () => h.parentElement.classList.toggle('collapsed')));
    list.querySelectorAll('[data-asg-open]').forEach((el) => el.addEventListener('click', () => openAssignmentSubmissions(el.dataset.asgOpen)));
    list.querySelectorAll('[data-asg-edit]').forEach((b) => b.addEventListener('click', (e) => {
        e.stopPropagation();
        const a = teacherAssignmentsCache.find((x) => x.id === b.dataset.asgEdit);
        if (a) openAsgForm(a);
    }));
    list.querySelectorAll('[data-asg-zip]').forEach((b) => b.addEventListener('click', (e) => { e.stopPropagation(); asgCurrentSubmissionsId = b.dataset.asgZip; downloadAssignmentZip(); }));
    list.querySelectorAll('[data-asg-del]').forEach((b) => b.addEventListener('click', (e) => { e.stopPropagation(); deleteAssignment(b.dataset.asgDel); }));
    list.querySelectorAll('[data-asg-question]').forEach((b) => b.addEventListener('click', (e) => {
        e.stopPropagation();
        const a = teacherAssignmentsCache.find((x) => x.id === b.dataset.asgQuestion);
        if (a && a.questionFile) openAssignmentFileViewer(a.questionFile.storedName, a.questionFile.originalName, 'pdf');
    }));
}

function renderAsgRow(a) {
    const due = a.isPastDue;
    const types = (a.allowedExtensions || []).map((e) => '.' + e).join(' ');
    const sub = `${a.submissionCount} submission${a.submissionCount !== 1 ? 's' : ''}`;
    return `
        <div class="asg-row ${due ? 'closed' : ''}">
            <div class="asg-row-icon"><i class="fa-solid fa-file-pen"></i></div>
            <div class="asg-row-main" data-asg-open="${a.id}">
                <div class="asg-row-title">${escapeHtml(a.title)}</div>
                <div class="asg-row-meta">
                    <span><i class="fa-regular fa-calendar"></i> Due ${formatAsgDeadline(a.deadline)}</span>
                    <span class="dot">•</span>
                    <span>${escapeHtml(types || 'any type')}</span>
                    <span class="dot">•</span>
                    <span><i class="fa-solid fa-rotate-right"></i> ${attemptsLabel(Number(a.maxAttempts))}</span>
                    ${a.allowMultiple ? '<span class="dot">•</span><span>multi-file</span>' : ''}
                    ${a.questionFile ? '<span class="dot">•</span><span><i class="fa-solid fa-file-pdf"></i> question attached</span>' : ''}
                </div>
            </div>
            <span class="asg-row-sub"><i class="fa-solid fa-inbox"></i> ${sub}</span>
            <div class="asg-row-actions">
                ${a.questionFile ? `<button class="asg-act-btn" data-asg-question="${a.id}" title="View question paper (PDF)"><i class="fa-solid fa-file-pdf"></i></button>` : ''}
                <button class="asg-act-btn" data-asg-edit="${a.id}" title="Edit deadline / attempts"><i class="fa-solid fa-pen"></i></button>
                <button class="asg-act-btn" data-asg-zip="${a.id}" title="Download all submissions (.zip)"><i class="fa-solid fa-file-zipper"></i></button>
                <button class="asg-act-btn danger" data-asg-del="${a.id}" title="Delete"><i class="fa-solid fa-trash"></i></button>
            </div>
        </div>`;
}

async function deleteAssignment(id) {
    if (!confirm('Delete this assignment and all its submissions?')) return;
    try {
        await fetch(`${getEmbeddedApiBase()}/api/assignments/${id}`, { method: 'DELETE' });
        loadAssignments();
    } catch (e) { showNotification('Could not delete: ' + e.message); }
}

async function openAssignmentSubmissions(id) {
    asgCurrentSubmissionsId = id;
    const modal = document.getElementById('asgSubmissionsModal');
    const listEl = document.getElementById('asgSubmissionsList');
    modal.classList.add('active');
    listEl.innerHTML = '<div class="tw-text-sm tw-text-base-content/60 tw-py-6 tw-text-center">Loading…</div>';
    try {
        const res = await fetch(`${getEmbeddedApiBase()}/api/assignments/${id}/submissions`);
        const data = await res.json();
        document.getElementById('asgSubTitle').textContent = data.assignment.title;
        document.getElementById('asgSubMeta').textContent =
            `${data.submissions.length} of ${data.totalConnected} submitted • Deadline ${formatAsgDeadline(data.assignment.deadline)}`;
        if (data.submissions.length === 0) {
            listEl.innerHTML = '<div class="tw-text-sm tw-text-base-content/60 tw-py-6 tw-text-center">No submissions yet.</div>';
            return;
        }
        listEl.innerHTML = data.submissions.map(renderSubmissionRow).join('');
        listEl.querySelectorAll('[data-view-file]').forEach((b) =>
            b.addEventListener('click', () => openAssignmentFileViewer(b.dataset.viewFile, b.dataset.fileName, b.dataset.fileExt)));
    } catch (e) {
        listEl.innerHTML = `<div class="tw-text-error tw-py-6 tw-text-center">${escapeHtml(e.message)}</div>`;
    }
}

function renderSubmissionRow(s) {
    const files = (s.files || []).map((f) => {
        const viewable = /^(pdf|doc|docx|ppt|pptx|xls|xlsx|txt|csv)$/i.test(f.ext);
        return `<div class="tw-flex tw-items-center tw-gap-2 tw-text-xs tw-mt-1">
            <i class="fa-solid fa-file tw-text-base-content/50"></i>
            <span class="tw-flex-1 tw-truncate">${escapeHtml(f.originalName)}</span>
            ${viewable ? `<button data-view-file="${f.storedName}" data-file-name="${escapeHtml(f.originalName)}" data-file-ext="${f.ext}" class="tw-btn tw-btn-xs tw-btn-ghost"><i class="fa-solid fa-eye"></i> View</button>` : ''}
            <a href="${getEmbeddedApiBase()}/api/assignment-file/${f.storedName}" class="tw-btn tw-btn-xs tw-btn-ghost" download="${escapeHtml(f.originalName)}"><i class="fa-solid fa-download"></i></a>
        </div>`;
    }).join('');
    return `<div class="tw-border tw-border-base-300 tw-rounded-lg tw-p-3 tw-mb-2">
        <div class="tw-flex tw-items-center tw-justify-between">
            <div class="tw-font-semibold tw-text-sm"><i class="fa-solid fa-user tw-text-primary"></i> ${escapeHtml(s.studentName)} <span class="tw-text-xs tw-text-base-content/50">(${escapeHtml(s.pcName)})</span>${s.attempts ? ` <span class="tw-badge tw-badge-xs tw-ml-1">attempt ${s.attempts}</span>` : ''}</div>
            <span class="asg-badge ${s.onTime ? 'open' : 'late'}">${s.onTime ? 'On time' : '<i class="fa-solid fa-triangle-exclamation"></i> LATE'}</span>
        </div>
        <div class="tw-text-xs tw-text-base-content/50 tw-mt-0.5">Submitted ${formatAsgDeadline(s.submittedAt)}</div>
        ${files}
    </div>`;
}

function downloadAssignmentZip() {
    if (!asgCurrentSubmissionsId) return;
    const a = document.createElement('a');
    a.href = `${getEmbeddedApiBase()}/api/assignments/${asgCurrentSubmissionsId}/zip`;
    a.download = '';
    document.body.appendChild(a);
    a.click();
    a.remove();
    showNotification('Preparing ZIP of all submissions…');
}

// Reuses the PDF viewer; Office files are converted to PDF server-side, text shown inline.
async function openAssignmentFileViewer(storedName, title, ext) {
    const viewUrl = `${getEmbeddedApiBase()}/api/assignment-file-view/${storedName}`;
    pdfViewerTitle.innerHTML = `<i class="fa-solid fa-file-lines" style="color:#60a5fa"></i> ${escapeHtml(title || 'Submission')}`;
    pdfViewerModal.classList.add('active');
    currentViewingFilename = null;
    drawingStrokes = [];
    deactivatePdfDrawingModes();
    updateToolState();
    const container = document.getElementById('pdfPagesContainer');
    const errEl = document.getElementById('pdfLoadError');
    if (errEl) { errEl.hidden = true; errEl.textContent = ''; }
    if (container) {
        container.innerHTML = '<div style="padding:40px;text-align:center;color:var(--muted)"><i class="fa-solid fa-spinner fa-spin" style="font-size:22px"></i><br><br>Loading preview…</div>';
    }
    try {
        if (/^(txt|csv|md|log)$/i.test(ext)) {
            const res = await fetch(viewUrl);
            if (!res.ok) throw new Error('HTTP ' + res.status);
            const text = await res.text();
            container.innerHTML = `<pre style="white-space:pre-wrap;word-break:break-word;padding:24px;color:var(--text);font-size:13px;line-height:1.6;background:#fff;color:#111;border-radius:8px;max-width:900px;margin:0 auto">${escapeHtml(text)}</pre>`;
            return;
        }
        const res = await fetch(viewUrl);
        if (!res.ok) {
            let m = 'HTTP ' + res.status;
            try { const j = await res.json(); if (j && j.error) m = j.error; } catch (_) {}
            throw new Error(m);
        }
        const blob = await res.blob();
        const objUrl = URL.createObjectURL(blob);
        await renderPdfIntoViewer(objUrl);
        setTimeout(() => URL.revokeObjectURL(objUrl), 120000);
    } catch (e) {
        if (container) container.innerHTML = '';
        if (errEl) { errEl.hidden = false; errEl.textContent = 'Could not preview: ' + e.message; }
    }
}

function formatFileSize(bytes) {
    if (!bytes || Number.isNaN(bytes)) {
        return '0 B';
    }
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function escapeHtml(value) {
    return String(value)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#039;');
}

function formatNotifyTime(ts) {
    const diff = Date.now() - ts;
    if (diff < 8000) {
        return 'Just now';
    }
    if (diff < 60000) {
        return `${Math.max(1, Math.floor(diff / 1000))}s ago`;
    }
    if (diff < 3600000) {
        return `${Math.floor(diff / 60000)}m ago`;
    }
    return new Date(ts).toLocaleString([], {
        month: 'short',
        day: 'numeric',
        hour: '2-digit',
        minute: '2-digit'
    });
}

function updateTeacherNotifyBadge() {
    if (!teacherNotifyBadge) {
        return;
    }
    if (teacherNotifyUnread > 0) {
        teacherNotifyBadge.hidden = false;
        teacherNotifyBadge.textContent = teacherNotifyUnread > 99 ? '99+' : String(teacherNotifyUnread);
    } else {
        teacherNotifyBadge.hidden = true;
    }
}

function renderTeacherNotifyList() {
    if (!teacherNotifyList) {
        return;
    }
    if (teacherNotifyEntries.length === 0) {
        teacherNotifyList.innerHTML = `
            <div class="notify-empty">No activity yet. Student joins and leaves appear here.</div>`;
        return;
    }

    const iconMap = {
        join: 'fa-user-plus',
        leave: 'fa-user-minus',
        teacher: 'fa-chalkboard-user',
        status: 'fa-sliders',
        system: 'fa-plug'
    };

    const html = teacherNotifyEntries.slice().reverse().map((entry) => {
        const ic = iconMap[entry.kind] || 'fa-circle-info';
        const unread = entry.read ? '' : ' unread';
        const sub = entry.subtitle
            ? `<div class="notify-sub">${escapeHtml(entry.subtitle)}</div>`
            : '';
        return `
            <div class="notify-item${unread}" data-notify-id="${escapeHtml(entry.id)}">
                <div class="notify-ico ${entry.kind}"><i class="fa-solid ${ic}"></i></div>
                <div class="notify-body">
                    <div class="notify-title">${escapeHtml(entry.title)}</div>
                    ${sub}
                    <div class="notify-time">${formatNotifyTime(entry.ts)}</div>
                </div>
            </div>`;
    }).join('');

    teacherNotifyList.innerHTML = html;
}

function pushTeacherSessionNotify(kind, title, subtitle, options = {}) {
    const {
        toast = true,
        toastVariant = 'default',
        dedupeKey = null
    } = options;

    if (dedupeKey) {
        const last = teacherNotifyDedupe.get(dedupeKey);
        const now = Date.now();
        if (last && now - last < TEACHER_NOTIFY_DEDUPE_MS) {
            return;
        }
        teacherNotifyDedupe.set(dedupeKey, now);
    }

    const entry = {
        id: `n_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`,
        kind,
        title,
        subtitle: subtitle || '',
        ts: Date.now(),
        read: teacherNotifyPanelOpen
    };

    teacherNotifyEntries.push(entry);
    if (teacherNotifyEntries.length > TEACHER_NOTIFY_MAX) {
        teacherNotifyEntries.splice(0, teacherNotifyEntries.length - TEACHER_NOTIFY_MAX);
    }

    if (!teacherNotifyPanelOpen) {
        teacherNotifyUnread++;
    }

    updateTeacherNotifyBadge();
    renderTeacherNotifyList();

    if (toast) {
        const toastText = subtitle ? `${title} · ${subtitle}` : title;
        showNotification(toastText.slice(0, 240), toastVariant);
    }
}

function clearTeacherSessionNotifications() {
    teacherNotifyEntries.length = 0;
    teacherNotifyUnread = 0;
    teacherNotifyDedupe.clear();
    teacherNotifyPanelOpen = false;
    if (teacherNotifyPanel) {
        teacherNotifyPanel.hidden = true;
    }
    if (teacherNotifyBtn) {
        teacherNotifyBtn.classList.remove('active');
    }
    updateTeacherNotifyBadge();
    renderTeacherNotifyList();
}

function setupTeacherNotificationPanel() {
    if (!teacherNotifyBtn || !teacherNotifyPanel || !teacherNotifyClear || !teacherNotifyWrap) {
        return;
    }

    teacherNotifyBtn.addEventListener('click', (event) => {
        event.stopPropagation();
        teacherNotifyPanelOpen = !teacherNotifyPanelOpen;
        teacherNotifyPanel.hidden = !teacherNotifyPanelOpen;
        teacherNotifyBtn.classList.toggle('active', teacherNotifyPanelOpen);
        if (teacherNotifyPanelOpen) {
            teacherNotifyUnread = 0;
            teacherNotifyEntries.forEach((e) => {
                e.read = true;
            });
            updateTeacherNotifyBadge();
            renderTeacherNotifyList();
        }
    });

    teacherNotifyClear.addEventListener('click', (event) => {
        event.stopPropagation();
        clearTeacherSessionNotifications();
    });

    document.addEventListener('click', (event) => {
        if (!teacherNotifyPanelOpen) {
            return;
        }
        if (!teacherNotifyWrap.contains(event.target)) {
            teacherNotifyPanelOpen = false;
            teacherNotifyPanel.hidden = true;
            teacherNotifyBtn.classList.remove('active');
        }
    });

    document.addEventListener('keydown', (event) => {
        if (event.key !== 'Escape' || !teacherNotifyPanelOpen) {
            return;
        }
        teacherNotifyPanelOpen = false;
        teacherNotifyPanel.hidden = true;
        teacherNotifyBtn.classList.remove('active');
    });

    renderTeacherNotifyList();
}

// ===== Settings page =====
const settingsSaveBtn = document.getElementById('settingsSaveBtn');
const settingsResetBtn = document.getElementById('settingsResetBtn');
const settingsServerAddressInput = document.getElementById('settingsServerAddress');
const settingsTeacherNameInput = document.getElementById('settingsTeacherName');
const settingsThemeSelect = document.getElementById('settingsTheme');
const settingsRecordingFpsSelect = document.getElementById('settingsRecordingFps');
const settingsRecordingPresetSelect = document.getElementById('settingsRecordingPreset');
const settingsRecordingDirGroup = document.getElementById('settingsRecordingDirGroup');
const settingsRecordingDirInput = document.getElementById('settingsRecordingDir');
const settingsRecordingBrowseBtn = document.getElementById('settingsRecordingBrowseBtn');
const settingsActivityPollSelect = document.getElementById('settingsActivityPoll');
const settingsToastsCheckbox = document.getElementById('settingsToastsEnabled');
const settingsExamInternetLockCheckbox = document.getElementById('settingsExamInternetLock');
const settingsExamUsbLockCheckbox = document.getElementById('settingsExamUsbLock');
const settingsExamBluetoothLockCheckbox = document.getElementById('settingsExamBluetoothLock');
const settingsExamWifiTransferLockCheckbox = document.getElementById('settingsExamWifiTransferLock');
const settingsEmbeddedServerStatusEl = document.getElementById('settingsEmbeddedServerStatus');

function applyThemeSetting(theme) {
    const light = theme === 'light';
    document.body.classList.toggle('lm', light);
    // Switch the DaisyUI theme too, otherwise the converted components keep their
    // dark palette (dark cards / invisible text) on the light page.
    document.documentElement.setAttribute('data-theme', light ? 'prodesk-light' : 'prodesk');
    try {
        localStorage.setItem('ld-theme', light ? 'light' : 'dark');
    } catch (_error) {
        // Ignore.
    }
    const icon = document.getElementById('themeIcon');
    const lbl = document.getElementById('themeLabel');
    if (icon) {
        icon.innerHTML = light
            ? '<i class="fa-solid fa-sun"></i>'
            : '<i class="fa-solid fa-moon"></i>';
    }
    if (lbl) {
        lbl.textContent = light ? 'Light' : 'Dark';
    }
    if (settingsThemeSelect) {
        settingsThemeSelect.value = light ? 'light' : 'dark';
    }
}

function syncSettingsRecordingDirVisibility() {
    if (!settingsRecordingDirGroup || !settingsRecordingPresetSelect) {
        return;
    }
    const custom = settingsRecordingPresetSelect.value === 'custom';
    settingsRecordingDirGroup.style.display = custom ? 'block' : 'none';
}

async function refreshSettingsEmbeddedServerStatus() {
    if (!settingsEmbeddedServerStatusEl) {
        return;
    }
    try {
        const info = await ipcRenderer.invoke('embedded-server-info');
        if (info && info.running) {
            const port = info.port || 3001;
            settingsEmbeddedServerStatusEl.textContent = `Running on port ${port}`;
        } else {
            settingsEmbeddedServerStatusEl.textContent = 'Not running (client-only mode)';
        }
    } catch (_error) {
        settingsEmbeddedServerStatusEl.textContent = 'Unknown';
    }
}

function refreshSettingsForm() {
    const savedUrl = localStorage.getItem('serverUrl') || serverUrl || 'http://localhost:3001';
    const savedName = localStorage.getItem('teacherName') || 'Teacher';

    if (settingsServerAddressInput) {
        settingsServerAddressInput.value = savedUrl;
    }
    if (settingsTeacherNameInput) {
        settingsTeacherNameInput.value = savedName;
    }
    if (settingsThemeSelect) {
        settingsThemeSelect.value = localStorage.getItem('ld-theme') === 'light' ? 'light' : 'dark';
    }
    if (settingsRecordingFpsSelect) {
        const fps = String(getRecordingExportFps());
        if ([...settingsRecordingFpsSelect.options].some((opt) => opt.value === fps)) {
            settingsRecordingFpsSelect.value = fps;
        }
    }
    if (settingsRecordingPresetSelect && settingsRecordingDirInput) {
        const customDir = String(localStorage.getItem(SETTINGS_RECORDING_DIR_KEY) || '').trim();
        if (customDir) {
            settingsRecordingPresetSelect.value = 'custom';
            settingsRecordingDirInput.value = customDir;
        } else {
            settingsRecordingPresetSelect.value = 'downloads';
            settingsRecordingDirInput.value = '';
        }
    }
    syncSettingsRecordingDirVisibility();

    if (settingsActivityPollSelect) {
        const pollSec = localStorage.getItem(SETTINGS_ACTIVITY_POLL_KEY);
        const value = pollSec === null || pollSec === '' ? '5' : String(pollSec);
        if ([...settingsActivityPollSelect.options].some((opt) => opt.value === value)) {
            settingsActivityPollSelect.value = value;
        }
    }
    if (settingsToastsCheckbox) {
        settingsToastsCheckbox.checked = areToastNotificationsEnabled();
    }
    if (settingsExamInternetLockCheckbox) {
        settingsExamInternetLockCheckbox.checked = readExamTogglePreference(EXAM_INTERNET_LOCK_STORAGE_KEY, true);
    }
    if (settingsExamUsbLockCheckbox) {
        settingsExamUsbLockCheckbox.checked = readExamTogglePreference(EXAM_USB_LOCK_STORAGE_KEY, true);
    }
    if (settingsExamBluetoothLockCheckbox) {
        settingsExamBluetoothLockCheckbox.checked = readExamTogglePreference(EXAM_BLUETOOTH_LOCK_STORAGE_KEY, true);
    }
    if (settingsExamWifiTransferLockCheckbox) {
        settingsExamWifiTransferLockCheckbox.checked = readExamTogglePreference(EXAM_WIFI_TRANSFER_LOCK_STORAGE_KEY, true);
    }

    refreshSettingsEmbeddedServerStatus();
}

function applySettingsExamDefaultsToExamPanel() {
    const pairs = [
        [settingsExamUsbLockCheckbox, examUsbLockToggle],
        [settingsExamBluetoothLockCheckbox, examBluetoothLockToggle],
        [settingsExamWifiTransferLockCheckbox, examWifiTransferLockToggle]
    ];
    pairs.forEach(([settingsEl, examEl]) => {
        if (settingsEl && examEl) {
            examEl.checked = settingsEl.checked;
        }
    });
    persistExamLockPreferences();
    loadExamLockPreferencesFromStorage();
}

function saveSettingsFromForm() {
    const nextUrl = settingsServerAddressInput
        ? settingsServerAddressInput.value.trim()
        : serverUrl;
    const nextName = settingsTeacherNameInput
        ? settingsTeacherNameInput.value.trim()
        : 'Teacher';

    if (!nextUrl) {
        alert('Server address cannot be empty.');
        return;
    }

    serverUrl = nextUrl;
    try {
        localStorage.setItem('serverUrl', nextUrl);
        localStorage.setItem('teacherName', nextName || 'Teacher');
    } catch (_error) {
        // Ignore.
    }

    if (serverAddressInput) {
        serverAddressInput.value = nextUrl;
    }
    if (teacherNameInput) {
        teacherNameInput.value = nextName || 'Teacher';
    }

    if (settingsThemeSelect) {
        applyThemeSetting(settingsThemeSelect.value === 'light' ? 'light' : 'dark');
    }

    if (settingsRecordingFpsSelect) {
        localStorage.setItem(SETTINGS_RECORDING_FPS_KEY, settingsRecordingFpsSelect.value);
    }

    if (settingsRecordingPresetSelect) {
        if (settingsRecordingPresetSelect.value === 'custom') {
            const dir = settingsRecordingDirInput ? settingsRecordingDirInput.value.trim() : '';
            if (!dir) {
                alert('Choose a custom recording folder or switch back to Downloads.');
                return;
            }
            localStorage.setItem(SETTINGS_RECORDING_DIR_KEY, dir);
        } else {
            localStorage.removeItem(SETTINGS_RECORDING_DIR_KEY);
        }
    }

    if (settingsActivityPollSelect) {
        localStorage.setItem(SETTINGS_ACTIVITY_POLL_KEY, settingsActivityPollSelect.value);
        if (currentView === 'activity-report') {
            startActivityReportAutoRefresh();
        }
    }

    if (settingsToastsCheckbox) {
        persistExamTogglePreference(SETTINGS_TOASTS_KEY, settingsToastsCheckbox.checked);
    }

    if (settingsExamInternetLockCheckbox) {
        persistExamTogglePreference(
            EXAM_INTERNET_LOCK_STORAGE_KEY,
            settingsExamInternetLockCheckbox.checked
        );
    }
    if (settingsExamUsbLockCheckbox) {
        persistExamTogglePreference(EXAM_USB_LOCK_STORAGE_KEY, settingsExamUsbLockCheckbox.checked);
    }
    if (settingsExamBluetoothLockCheckbox) {
        persistExamTogglePreference(
            EXAM_BLUETOOTH_LOCK_STORAGE_KEY,
            settingsExamBluetoothLockCheckbox.checked
        );
    }
    if (settingsExamWifiTransferLockCheckbox) {
        persistExamTogglePreference(
            EXAM_WIFI_TRANSFER_LOCK_STORAGE_KEY,
            settingsExamWifiTransferLockCheckbox.checked
        );
    }
    applySettingsExamDefaultsToExamPanel();

    showNotification('Settings saved', 'success');
}

function resetSettingsToDefaults() {
    if (!confirm('Reset ProDesk preferences on this PC to defaults? Connection URL and teacher name will also reset.')) {
        return;
    }

    const defaults = {
        serverUrl: 'http://localhost:3001',
        teacherName: 'Teacher',
        recordingFps: String(DEFAULT_RECORDING_EXPORT_FPS),
        activityPoll: '5',
        toasts: true,
        examLocks: true
    };

    try {
        localStorage.setItem('serverUrl', defaults.serverUrl);
        localStorage.setItem('teacherName', defaults.teacherName);
        localStorage.setItem(SETTINGS_RECORDING_FPS_KEY, defaults.recordingFps);
        localStorage.setItem(SETTINGS_ACTIVITY_POLL_KEY, defaults.activityPoll);
        localStorage.removeItem(SETTINGS_RECORDING_DIR_KEY);
        persistExamTogglePreference(SETTINGS_TOASTS_KEY, defaults.toasts);
        persistExamTogglePreference(EXAM_INTERNET_LOCK_STORAGE_KEY, defaults.examLocks);
        persistExamTogglePreference(EXAM_USB_LOCK_STORAGE_KEY, defaults.examLocks);
        persistExamTogglePreference(EXAM_BLUETOOTH_LOCK_STORAGE_KEY, defaults.examLocks);
        persistExamTogglePreference(EXAM_WIFI_TRANSFER_LOCK_STORAGE_KEY, defaults.examLocks);
    } catch (_error) {
        // Ignore.
    }

    serverUrl = defaults.serverUrl;
    if (serverAddressInput) {
        serverAddressInput.value = defaults.serverUrl;
    }
    if (teacherNameInput) {
        teacherNameInput.value = defaults.teacherName;
    }

    applyThemeSetting('dark');
    applySettingsExamDefaultsToExamPanel();
    refreshSettingsForm();

    if (currentView === 'activity-report') {
        startActivityReportAutoRefresh();
    }

    showNotification('Settings reset to defaults', 'neutral');
}

if (settingsRecordingPresetSelect) {
    settingsRecordingPresetSelect.addEventListener('change', syncSettingsRecordingDirVisibility);
}

if (settingsRecordingBrowseBtn) {
    settingsRecordingBrowseBtn.addEventListener('click', async () => {
        try {
            const result = await ipcRenderer.invoke('pick-directory');
            if (!result || !result.ok || !result.path) {
                return;
            }
            if (settingsRecordingDirInput) {
                settingsRecordingDirInput.value = result.path;
            }
            if (settingsRecordingPresetSelect) {
                settingsRecordingPresetSelect.value = 'custom';
            }
            syncSettingsRecordingDirVisibility();
        } catch (error) {
            console.error('[SETTINGS] Folder picker failed:', error);
            alert('Could not open folder picker.');
        }
    });
}

if (settingsSaveBtn) {
    settingsSaveBtn.addEventListener('click', saveSettingsFromForm);
}

if (settingsResetBtn) {
    settingsResetBtn.addEventListener('click', resetSettingsToDefaults);
}
