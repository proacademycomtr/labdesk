const io = require('socket.io-client');
const axios = require('axios');
const os = require('os');
const { ipcRenderer, shell, desktopCapturer } = require('electron');
const fs = require('fs');
const path = require('path');
const Peer = require('simple-peer');
const { normalizeServerUrl: normalizeSetupServerUrl } = require('./setup-link');

let screenshot = null;
let activePeer = null;
let webrtcScreenStream = null; // live screen MediaStream sent to the teacher over WebRTC

try {
    screenshot = require('screenshot-desktop');
} catch (error) {
    console.warn('screenshot-desktop failed to load:', error.message);
}


let socket = null;
let serverUrl = 'http://localhost:3001';
let isConnected = false;
let screenCaptureInterval = null;
let remoteControlEnabled = false;
let isScreenFrozen = false;
let studyMaterials = new Map();
let captureInProgress = false;
let manualDisconnect = false;
let hasEverConnected = false;      // true once we've had a successful connection this session
let connectErrorNotified = false;  // throttles the "Failed to connect" toast on first connect
let examUrlBlockActive = false;
let examInternetLockActive = false;
let examDeviceLockActive = false;
let examBrowserPolicyActive = false;
let perStudentAllowedUrls = [];
// Signature of the exam policy currently applied to the firewall/locks. Used to
// skip re-applying an identical policy — re-applying the internet lock briefly
// drops the teacher connection, and the server re-sends the policy on every
// reconnect, which would otherwise create an endless disconnect loop.
let appliedExamPolicySig = null;

// ===== Exam failsafe =====
// If the teacher app/server becomes permanently unreachable (e.g. the instructor
// closes the Teacher app) while locks are applied, the student PC must NOT stay
// locked forever. After this grace period with no connection, we clear everything
// and restore the PC to normal. Kept short (near-instant) but NOT zero: a tiny
// window still lets a real LAN reconnect (~1-2s) abort it, so a momentary blip
// doesn't unlock mid-exam (and a student can't pull the cable for an instant to
// bypass the locks). Teacher closing the app → restores in ~4s.
const EXAM_FAILSAFE_MS = 4000;
let examFailsafeTimer = null;

async function clearAllExamPolicies() {
    // ORDER + ISOLATION MATTER HERE.
    // • The browser allow-list is undone FIRST: it is the cheapest operation and the most
    //   visible one to the student (a leftover allow-list blocks ALL browsing).
    // • Every step gets its OWN try/catch. Previously one shared try meant a slow or
    //   throwing device-lock clear could abort the whole chain and leave the student
    //   permanently unable to browse even after the teacher pressed Reset.
    const steps = [
        ['exam-browser-policy', { active: false }],
        ['exam-url-block-policy', { active: false }],
        ['exam-internet-lock-policy', { active: false }],
        ['exam-device-lock-policy', { active: false }]
    ];
    for (const [channel, payload] of steps) {
        try {
            await ipcRenderer.invoke(channel, payload);
        } catch (error) {
            console.error(`clearAllExamPolicies: ${channel} failed:`, error);
        }
    }
    stopAppLockdownMonitor();
    examUrlBlockActive = false;
    examInternetLockActive = false;
    examDeviceLockActive = false;
    examBrowserPolicyActive = false;
    appliedExamPolicySig = null;
}

// ===== Exam App Lockdown =====
// When active, only the teacher-permitted apps may be used. A foreground-window
// monitor closes any non-permitted app the student brings to the front. System
// shell processes and this client are never touched (only the focused app is acted on).
const APP_LOCKDOWN_ESSENTIALS = new Set([
    'explorer', 'searchhost', 'searchapp', 'startmenuexperiencehost',
    'shellexperiencehost', 'textinputhost', 'dwm', 'applicationframehost',
    'lockapp', 'labdeskstudent', 'electron'
]);
// HARD safety net: these critical Windows shell/system processes must NEVER be
// killed by App Lockdown — killing explorer/dwm/etc. blanks the whole screen.
// Matched against the real EXECUTABLE basename (see getLockdownExeName), because
// active-win's owner.name can be a friendly label like "Windows Explorer" that
// would slip past the basename guards above.
const APP_LOCKDOWN_NEVER_KILL = new Set([
    'explorer', 'dwm', 'sihost', 'taskhostw', 'csrss', 'winlogon', 'wininit',
    'services', 'lsass', 'svchost', 'fontdrvhost', 'ctfmon', 'searchhost',
    'searchapp', 'searchui', 'startmenuexperiencehost', 'shellexperiencehost',
    'textinputhost', 'applicationframehost', 'lockapp', 'systemsettings',
    'runtimebroker', 'dllhost', 'smartscreen', 'labdeskstudent', 'electron'
]);
const examAppLockdown = { active: false, allowed: new Set() };
let appLockdownTimer = null;

function normalizeAppName(value) {
    return String(value || '').toLowerCase().replace(/\.exe$/, '').trim();
}

// Real executable basename of the foreground app — preferred over owner.name,
// which active-win may report as a friendly display name.
function getLockdownExeName(info) {
    const owner = (info && info.owner) || {};
    const fromPath = owner.path ? String(owner.path).split(/[\\/]/).pop() : '';
    return normalizeAppName(fromPath || owner.name || owner.processName || '');
}

let appLockdownChecking = false; // prevents overlapping checks from piling up

function startAppLockdownMonitor(allowedApps) {
    examAppLockdown.active = true;
    examAppLockdown.allowed = new Set((allowedApps || []).map(normalizeAppName).filter(Boolean));
    if (appLockdownTimer) return;
    appLockdownTimer = setInterval(checkAppLockdown, 1000); // ~1s so a blocked app closes within ~1-2s
    checkAppLockdown();
}

function stopAppLockdownMonitor() {
    examAppLockdown.active = false;
    examAppLockdown.allowed = new Set();
    if (appLockdownTimer) {
        clearInterval(appLockdownTimer);
        appLockdownTimer = null;
    }
}

async function checkAppLockdown() {
    if (!examAppLockdown.active) return;
    if (appLockdownChecking) return; // a previous (slow) check is still running — don't stack up
    appLockdownChecking = true;
    try {
        await runAppLockdownCheck();
    } finally {
        appLockdownChecking = false;
    }
}

async function runAppLockdownCheck() {
    let info = null;
    try { info = await getActiveWindowInfo(); } catch (_) { return; }
    if (!info || !info.owner) return;

    const exe = getLockdownExeName(info);                 // real .exe basename
    const friendly = normalizeAppName(info.owner.name);   // friendly label (fallback match)
    const pid = info.owner.processId || info.owner.pid;
    if (!exe || !pid) return;

    // Hard safety: never touch core shell/system processes (would blank the screen).
    if (APP_LOCKDOWN_NEVER_KILL.has(exe) || APP_LOCKDOWN_NEVER_KILL.has(friendly)) return;
    if (APP_LOCKDOWN_ESSENTIALS.has(exe) || APP_LOCKDOWN_ESSENTIALS.has(friendly)) return;
    if (isInternalStudentClientWindow(info)) return;

    // Permitted if the teacher's list matches either the exe name or the friendly name.
    if (examAppLockdown.allowed.has(exe) || examAppLockdown.allowed.has(friendly)) return;

    const label = info.owner.name || exe;
    try {
        // taskkill targets this app + its own child processes only (never the parent
        // shell), so just the offending app closes — the screen no longer blanks.
        await ipcRenderer.invoke('kill-process', { pid, name: label });
        addLog(`App Lockdown: closed "${label}" (not permitted during the exam)`);
        showNotification(`"${label}" is not allowed during the exam`);
    } catch (_) { /* ignore */ }
}

function scheduleExamFailsafe() {
    if (examFailsafeTimer) return;
    examFailsafeTimer = setTimeout(async () => {
        examFailsafeTimer = null;
        if (socket && socket.connected) return; // reconnected meanwhile — abort
        addLog('Teacher app/server unreachable — restoring this PC to normal (failsafe).');
        await clearAllExamPolicies();
        // Teacher is gone for good — also lift any freeze / screen-share / input
        // lock so the student is never stuck on the blue screen or locked out.
        applyLocalInputLock(false);
        if (isScreenFrozen) {
            setScreenFrozen(false);
        }
        if (teacherScreenShareActive) {
            setTeacherScreenShareState(false, { silent: true });
        }
        // Also clear the exam timer display, so if the teacher closed the app (even by
        // accident) the student isn't left with a stale countdown — the PC is fully normal.
        resetExamTimerDisplay();
    }, EXAM_FAILSAFE_MS);
}

function cancelExamFailsafe() {
    if (examFailsafeTimer) {
        clearTimeout(examFailsafeTimer);
        examFailsafeTimer = null;
    }
}

let examTimerState = {
    active: false,
    status: 'inactive',
    sessionId: null,
    totalSeconds: 0,
    remainingSeconds: 0,
    warningSent: false
};
let examTimerWarningShownSessionId = null;
let teacherScreenShareActive = false;
let teacherScreenShareHasFrame = false;
let studentChatMessagesLog = [];
let studentChatPendingAttachment = null;
let studentChatAttachmentUploading = false;
let studentChatVoiceRecorder = null;
let studentChatVoiceStream = null;
let studentChatVoiceChunks = [];
let studentChatVoiceRecording = false;
let studentChatVoiceRecordingStartedAt = 0;
let studentChatVoiceRecordingTimer = null;
let studentChatVoiceDiscardResult = false;

console.log('[INIT] Remote control bridge ready');

// Helper: Get local network IP address
function getLocalIPAddress() {
    const interfaces = os.networkInterfaces();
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
    if (savedUrl) {
        serverUrl = savedUrl;
        serverAddressInput.value = savedUrl;
        return;
    }

    serverUrl = '';
    serverAddressInput.value = '';
    serverAddressInput.placeholder = 'http://TEACHER_SERVER_IP:3001';
}

// ===================================================
// TWO-TIER STREAMING
// Default = lightweight THUMB tier (small, low-fps) so 30-40 students stay
// smooth even on WiFi. The teacher bumps a student to DETAIL/RECORD only when
// it's actually being previewed, controlled or recorded.
// ===================================================
const CAPTURE_PROFILES = {
    thumb:  { interval: 250, quality: 55, width: 640 },   // grid dashboard (~4 FPS, tiny)
    detail: { interval: 120, quality: 90, width: 1920 },  // single preview / control (~8 FPS, sharp)
    record: { interval: 67,  quality: 82, width: 1920 },  // single full-screen recording (~15 FPS)
    grid:   { interval: 100, quality: 70, width: 960 }     // grid recording cells (~10 FPS, medium)
};

// Legacy aliases (kept so older references still resolve)
const SCREEN_CAPTURE_INTERVAL_MS = CAPTURE_PROFILES.thumb.interval;
const SCREEN_CAPTURE_RECORDING_INTERVAL_MS = CAPTURE_PROFILES.record.interval;
const SCREEN_CAPTURE_WIDTH_CAP = CAPTURE_PROFILES.detail.width;
const SCREEN_CAPTURE_QUALITY = CAPTURE_PROFILES.thumb.quality;
const SCREEN_CAPTURE_RECORDING_QUALITY = CAPTURE_PROFILES.record.quality;

let activeCaptureProfile = 'thumb';
let screenCaptureWidthCap = CAPTURE_PROFILES.thumb.width;
let screenCaptureIntervalMs = CAPTURE_PROFILES.thumb.interval;
let screenCaptureQuality = CAPTURE_PROFILES.thumb.quality;
let teacherRecordingCaptureActive = false;
let screenCaptureWidth = 1280;
let screenCaptureHeight = 720;
let primaryDisplayId = null;

async function resolveScreenCaptureDimensions() {
    try {
        const screenSize = await ipcRenderer.invoke('get-screen-size');
        if (!screenSize || !screenSize.width || !screenSize.height) {
            return;
        }

        const aspectRatio = screenSize.width / screenSize.height;
        const logicalW = Math.max(320, Math.min(screenCaptureWidthCap, screenSize.width || 1280));
        screenCaptureWidth = logicalW;
        screenCaptureHeight = Math.max(360, Math.round(screenCaptureWidth / aspectRatio));
        primaryDisplayId = screenSize.displayId || null;
    } catch (error) {
        console.warn('[SCREEN CAPTURE] Could not resolve display size, using fallback:', error.message);
    }
}

async function capturePrimaryScreenFrameAsBase64() {
    // Prefer MAIN-process capture: efficient GPU thumbnail (no per-frame process spawn)
    // and immune to this window being minimized. Renderer-side desktopCapturer.getSources
    // doesn't exist on Electron 28, so without this we'd hammer screenshot-desktop.
    try {
        const res = await ipcRenderer.invoke('capture-primary-screen-jpeg', {
            width: screenCaptureWidth,
            height: screenCaptureHeight,
            quality: screenCaptureQuality,
            displayId: primaryDisplayId
        });
        if (res && res.ok && res.dataUrl) {
            return res.dataUrl;
        }
    } catch (_) { /* fall through to renderer methods below */ }

    if (desktopCapturer && typeof desktopCapturer.getSources === 'function') {
        const sources = await desktopCapturer.getSources({
            types: ['screen'],
            thumbnailSize: {
                width: screenCaptureWidth,
                height: screenCaptureHeight
            }
        });

        let source = null;
        if (primaryDisplayId) {
            source = sources.find((candidate) => String(candidate.display_id || '') === String(primaryDisplayId));
        }

        if (!source && sources.length > 0) {
            source = sources[0];
        }

        if (source && source.thumbnail && !source.thumbnail.isEmpty()) {
            return `data:image/jpeg;base64,${source.thumbnail.toJPEG(screenCaptureQuality).toString('base64')}`;
        }
    }

    if (!screenshot) {
        throw new Error('No available screen capture provider');
    }

    const img = await screenshot({
        format: 'jpg',
        quality: screenCaptureQuality
    });

    return `data:image/jpeg;base64,${img.toString('base64')}`;
}

// ===== WebRTC live screen video (active preview) =====
// While the teacher is previewing/controlling this PC, we send a silent, smooth
// screen MediaStream over the existing peer (no "share your screen" picker — we
// pass the desktopCapturer source id straight into getUserMedia). Falls back to
// JPEG frames automatically if anything here fails.
async function startWebRtcScreenStream() {
    if (webrtcScreenStream || !activePeer) {
        return;
    }
    try {
        const res = await ipcRenderer.invoke('get-screen-capture-source-id');
        if (!res || !res.ok || !res.id) {
            console.warn('[WEBRTC] No screen source for preview video:', res && res.error);
            return;
        }

        const stream = await navigator.mediaDevices.getUserMedia({
            audio: false,
            video: {
                mandatory: {
                    chromeMediaSource: 'desktop',
                    chromeMediaSourceId: res.id,
                    maxWidth: 1920,
                    maxHeight: 1080,
                    maxFrameRate: 30
                }
            }
        });

        // The peer may have closed while we were acquiring the stream.
        if (!activePeer) {
            stream.getTracks().forEach((t) => t.stop());
            return;
        }

        webrtcScreenStream = stream;
        activePeer.addStream(stream); // triggers simple-peer renegotiation -> teacher gets 'stream'
        addLog('Live screen video started (WebRTC)');
    } catch (error) {
        console.warn('[WEBRTC] Could not start screen video:', error.message);
    }
}

function stopWebRtcScreenStream() {
    if (webrtcScreenStream) {
        try {
            // Remove from the peer first so the teacher gets a clean renegotiation
            // (track mute/end) and falls back to the JPEG feed.
            if (activePeer) { try { activePeer.removeStream(webrtcScreenStream); } catch (_) {} }
            webrtcScreenStream.getTracks().forEach((t) => t.stop());
        } catch (_) { /* ignore */ }
        webrtcScreenStream = null;
    }
}

// When our own window is minimized/hidden, Chromium throttles the WebRTC desktop
// capture (laggy video). Stop it so the teacher falls back to the live JPEG feed;
// resume smooth WebRTC video when the window is restored.
let webrtcPausedForMinimize = false;
ipcRenderer.on('window-visibility', (_event, data) => {
    const minimized = Boolean(data && data.minimized);
    if (minimized) {
        if (webrtcScreenStream) {
            webrtcPausedForMinimize = true;
            stopWebRtcScreenStream();
            addLog('Window minimized — switched teacher to JPEG feed (smoother while minimized)');
        }
    } else if (webrtcPausedForMinimize) {
        webrtcPausedForMinimize = false;
        if (activePeer && activePeer.connected) {
            startWebRtcScreenStream();
            addLog('Window restored — resumed live WebRTC video');
        }
    }
});

// DOM Elements
const connectBtn = document.getElementById('connectBtn');
const disconnectBtn = document.getElementById('disconnectBtn');
const studentNameInput = document.getElementById('studentName');
// The login form now has a SINGLE name field (the PC name set by the admin during
// setup). pcNameInput is an alias to it so existing references keep working — the
// same value is sent as both the display name and the PC identifier.
const pcNameInput = studentNameInput;
const serverAddressInput = document.getElementById('serverAddress');
const statusIndicator = document.getElementById('statusIndicator');
const connectionStatus = document.getElementById('connectionStatus');
const screenSharingStatus = document.getElementById('screenSharingStatus');
const remoteControlStatus = document.getElementById('remoteControlStatus');
const monitoringBadge = document.getElementById('monitoringBadge');
const activityLog = document.getElementById('activityLog');
const logEntries = document.getElementById('logEntries');
const notification = document.getElementById('notification');
const freezeOverlay = document.getElementById('freezeOverlay');
const teacherShareOverlay = document.getElementById('teacherShareOverlay');
const teacherShareFrame = document.getElementById('teacherShareFrame');
const teacherShareCursor = document.getElementById('teacherShareCursor');
const teacherShareEmpty = document.getElementById('teacherShareEmpty');
let teacherShareLastCursor = null; // normalized {x,y} of the teacher's mouse
// Keep the overlaid cursor aligned when the window/stage resizes or a frame loads.
window.addEventListener('resize', () => { try { positionTeacherShareCursor(); } catch (_) {} });
if (teacherShareFrame) {
    teacherShareFrame.addEventListener('load', () => { try { positionTeacherShareCursor(); } catch (_) {} });
}
const teacherShareStatus = document.getElementById('teacherShareStatus');
const teacherStreamCard = document.getElementById('teacherStreamCard');
const teacherStreamPreview = document.getElementById('teacherStreamPreview');
const teacherStreamPreviewEmpty = document.getElementById('teacherStreamPreviewEmpty');
const teacherStreamHint = document.getElementById('teacherStreamHint');
const teacherStreamStatus = document.getElementById('teacherStreamStatus');
const teacherStreamWatchBtn = document.getElementById('teacherStreamWatchBtn');
const studentChatCard = document.getElementById('studentChatCard');
const studentChatMessagesList = document.getElementById('studentChatMessages');
const studentChatStatus = document.getElementById('studentChatStatus');
const studentChatInput = document.getElementById('studentChatInput');
const studentChatSendBtn = document.getElementById('studentChatSendBtn');
const studentChatAttachmentList = document.getElementById('studentChatAttachmentList');
const studentChatAttachBtn = document.getElementById('studentChatAttachBtn');
const studentChatVoiceBtn = document.getElementById('studentChatVoiceBtn');
const studentChatRecordingState = document.getElementById('studentChatRecordingState');
const studentChatAttachmentInput = document.getElementById('studentChatAttachmentInput');
const materialsSection = document.getElementById('materialsSection');
const studentMaterialsList = document.getElementById('studentMaterialsList');

// PDF Viewer Elements
const pdfViewerModal = document.getElementById('pdfViewerModal');
const pdfViewerTitle = document.getElementById('pdfViewerTitle');
const pdfPagesContainer = document.getElementById('pdfPagesContainer');
const pdfScrollArea = document.getElementById('pdfScrollArea');
const pdfDocumentEl = document.getElementById('pdfDocument');
const pdfLoadErrorEl = document.getElementById('pdfLoadError');
const closePdfViewerBtn = document.getElementById('closePdfViewerBtn');
const teacherAnnotationBar = document.getElementById('teacherAnnotationBar');
const teacherAnnotationText = document.getElementById('teacherAnnotationText');
const examTimerCard = document.getElementById('examTimerCard');
const examTimerValue = document.getElementById('examTimerValue');
const examTimerStatus = document.getElementById('examTimerStatus');
const examTimerHint = document.getElementById('examTimerHint');

// Drawing Layer Elements
const pdfDrawingCanvas = document.getElementById('pdfDrawingCanvas');

// App shell + navigation
const loginScreen = document.getElementById('loginScreen');
const mainApp = document.getElementById('mainApp');
const sidebarDisconnectBtn = document.getElementById('sidebarDisconnectBtn');
const sbStudentName = document.getElementById('sbStudentName');
const topbarTitle = document.getElementById('topbarTitle');
const topbarSub = document.getElementById('topbarSub');
const topbarStudentName = document.getElementById('topbarStudentName');
const topbarStatusPill = document.getElementById('topbarStatusPill');

const PAGE_META = {
    'dashboard': { title: 'Dashboard', sub: 'Overview of your classroom session' },
    'chat': { title: 'Classroom Chat', sub: 'Talk to your teacher during class' },
    'materials': { title: 'Session Materials', sub: 'Files shared by your teacher' },
    'shared-folder': { title: 'Shared Folder', sub: 'Share files with your teacher and classmates' },
    'assignment': { title: 'Assignments', sub: 'View and submit your assignments' },
    'guide': { title: 'User Guide', sub: 'How to use the LabDesk Student app' }
};

function switchStudentPage(pageId) {
    if (!PAGE_META[pageId]) {
        pageId = 'dashboard';
    }

    document.querySelectorAll('#mainApp .page').forEach((page) => {
        page.classList.toggle('active', page.dataset.page === pageId);
    });

    document.querySelectorAll('#mainApp .sb-btn').forEach((btn) => {
        btn.classList.toggle('active', btn.dataset.page === pageId);
    });

    const meta = PAGE_META[pageId];
    if (topbarTitle) {
        topbarTitle.textContent = meta.title;
    }
    if (topbarSub) {
        topbarSub.textContent = meta.sub;
    }

    if (pageId === 'assignment' && typeof loadStudentAssignments === 'function') {
        loadStudentAssignments();
    }
    if (pageId === 'shared-folder' && typeof loadStudentSharedFiles === 'function') {
        loadStudentSharedFiles();
    }
}

function showLoginScreen() {
    if (loginScreen) {
        loginScreen.style.display = 'flex';
    }
    if (mainApp) {
        mainApp.style.display = 'none';
    }
}

function showMainApp() {
    if (loginScreen) {
        loginScreen.style.display = 'none';
    }
    if (mainApp) {
        mainApp.style.display = 'grid';
    }
}

function updateTopbarStatus(label, online) {
    if (!topbarStatusPill) {
        return;
    }
    topbarStatusPill.classList.toggle('online', Boolean(online));
    topbarStatusPill.classList.toggle('offline', !online);
    topbarStatusPill.textContent = label;
}

document.querySelectorAll('#mainApp .sb-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
        const pageId = btn.dataset.page;
        if (pageId) {
            switchStudentPage(pageId);
        }
    });
});

// Leave Session removed — students can't drop out of monitoring. The administrator
// manages the session (incl. emergency IP change) from the system tray.

// Current file viewed
let currentViewingFilename = null;

// Drawing State
let studentDrawingStrokes = [];
let studentCurrentRemoteStroke = null;

// Event Listeners
connectBtn.addEventListener('click', connectToServer);
teacherStreamWatchBtn?.addEventListener('click', openTeacherLiveStream);
studentChatAttachBtn?.addEventListener('click', openStudentChatAttachmentPicker);
studentChatVoiceBtn?.addEventListener('click', toggleStudentChatVoiceRecording);
studentChatSendBtn?.addEventListener('click', sendStudentChatMessage);
studentChatInput?.addEventListener('input', updateStudentChatControls);
studentChatInput?.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && !event.shiftKey) {
        event.preventDefault();
        sendStudentChatMessage();
    }
});
studentChatAttachmentInput?.addEventListener('change', handleStudentChatAttachmentInputChange);
studentChatAttachmentList?.addEventListener('click', handleStudentChatAttachmentListClick);

updateTeacherStreamControls();
renderStudentChatMessages();
updateStudentChatControls();

closePdfViewerBtn.addEventListener('click', () => {
    pdfViewerModal.classList.remove('active');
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
    teacherAnnotationBar.style.display = 'none';
    clearStudentCanvas();
    currentStudentPdfDoc = null;
});

// Zoom controls — mirror the teacher PDF viewer.
document.getElementById('pdfZoomOutBtn')?.addEventListener('click', () => setStudentPdfZoom(studentPdfZoom - 0.25));
document.getElementById('pdfZoomInBtn')?.addEventListener('click', () => setStudentPdfZoom(studentPdfZoom + 0.25));
document.getElementById('pdfZoomFitBtn')?.addEventListener('click', () => setStudentPdfZoom(1));

// ===== DRAWING LAYER & PDF.JS (STUDENT SIDE) =====

const STUDENT_HIGHLIGHT_BAND_PX = 22;

function studentHexToRgba(hex, alpha) {
    const h = String(hex || '#ffff00').replace('#', '');
    if (h.length !== 6) {
        return `rgba(255, 255, 0, ${alpha})`;
    }
    const r = parseInt(h.slice(0, 2), 16);
    const g = parseInt(h.slice(2, 4), 16);
    const b = parseInt(h.slice(4, 6), 16);
    return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

let studentPdfJsSingleton = null;
let studentPdfJsLoadError = null;
// Zoomable PDF viewer (mirrors the teacher viewer).
let currentStudentPdfDoc = null;
let studentPdfZoom = 1;
const STUDENT_PDF_BASE_MAX_WIDTH = 850;   // page width at 100% on wide screens
const STUDENT_PDF_ZOOM_MIN = 0.5;
const STUDENT_PDF_ZOOM_MAX = 3;

function getStudentPdfJsLib() {
    if (studentPdfJsSingleton) {
        return studentPdfJsSingleton;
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
        studentPdfJsLoadError = lastErr;
        console.error('[pdfjs] student: failed to load pdfjs-dist:', lastErr);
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
        console.warn('[pdfjs] student: could not configure worker:', err);
    }
    studentPdfJsSingleton = pdfjsLib;
    return studentPdfJsSingleton;
}

function syncStudentPdfDrawingCanvasSize() {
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

async function renderStudentPdfIntoViewer(pdfUrl) {
    const container = pdfPagesContainer || document.getElementById('pdfPagesContainer');
    const docEl = pdfDocumentEl || document.getElementById('pdfDocument');
    const errEl = pdfLoadErrorEl || document.getElementById('pdfLoadError');
    const scrollArea = pdfScrollArea || document.getElementById('pdfScrollArea');

    if (errEl) {
        errEl.hidden = true;
        errEl.textContent = '';
    }
    if (container) {
        container.innerHTML = '';
    }

    const pdfjsLib = getStudentPdfJsLib();
    if (!pdfjsLib || !container || !docEl) {
        if (errEl) {
            errEl.hidden = false;
            const detail = studentPdfJsLoadError ? ` (${studentPdfJsLoadError.message || studentPdfJsLoadError})` : '';
            errEl.textContent = `PDF engine not available${detail}. In the student-app folder run "npm install pdfjs-dist@3.11.174" and restart.`;
        }
        return;
    }

    try {
        const loadingTask = pdfjsLib.getDocument({ url: pdfUrl, withCredentials: false });
        currentStudentPdfDoc = await loadingTask.promise;
        studentPdfZoom = 1;
        updateStudentPdfZoomLabel();
        await renderStudentPdfPages();
    } catch (err) {
        console.error('Student PDF load failed:', err);
        if (errEl) {
            errEl.hidden = false;
            errEl.textContent = `Could not load PDF: ${err.message || String(err)}`;
        }
    }
}

// Render every page of the loaded document at the current zoom.
async function renderStudentPdfPages() {
    const container = pdfPagesContainer || document.getElementById('pdfPagesContainer');
    const docEl = pdfDocumentEl || document.getElementById('pdfDocument');
    const errEl = pdfLoadErrorEl || document.getElementById('pdfLoadError');
    const scrollArea = pdfScrollArea || document.getElementById('pdfScrollArea');
    if (!currentStudentPdfDoc || !container || !docEl) {
        return;
    }

    container.innerHTML = '';
    const pdf = currentStudentPdfDoc;
    const pad = 24;
    const gap = 14;
    const dpr = window.devicePixelRatio || 1;
    const availWidth = Math.max(220, (scrollArea ? scrollArea.clientWidth : 900) - pad * 2);
    const baseWidth = Math.min(availWidth, STUDENT_PDF_BASE_MAX_WIDTH);
    const targetCssWidth = Math.max(160, Math.round(baseWidth * studentPdfZoom));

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

        syncStudentPdfDrawingCanvasSize();
        redrawStudentCanvas();
    } catch (err) {
        console.error('Student PDF render failed:', err);
        if (errEl) {
            errEl.hidden = false;
            errEl.textContent = `Could not render PDF: ${err.message || String(err)}`;
        }
    }
}

function updateStudentPdfZoomLabel() {
    const el = document.getElementById('pdfZoomLabel');
    if (el) {
        el.textContent = `${Math.round(studentPdfZoom * 100)}%`;
    }
}

async function setStudentPdfZoom(value) {
    const next = Math.min(STUDENT_PDF_ZOOM_MAX, Math.max(STUDENT_PDF_ZOOM_MIN, Math.round(value * 100) / 100));
    if (next === studentPdfZoom) {
        return;
    }
    studentPdfZoom = next;
    updateStudentPdfZoomLabel();
    if (currentStudentPdfDoc) {
        await renderStudentPdfPages();
    }
}

function initStudentDrawingCanvas() {
    const resizeCanvas = () => {
        syncStudentPdfDrawingCanvasSize();
        redrawStudentCanvas();
    };

    window.addEventListener('resize', resizeCanvas);
    const observer = new MutationObserver(() => {
        if (pdfViewerModal.classList.contains('active')) {
            setTimeout(resizeCanvas, 80);
        }
    });
    observer.observe(pdfViewerModal, { attributes: true, attributeFilter: ['class'] });

    resizeCanvas();
}

function redrawStudentCanvas() {
    const ctx = pdfDrawingCanvas.getContext('2d');
    const cw = pdfDrawingCanvas.width;
    const ch = pdfDrawingCanvas.height;
    ctx.clearRect(0, 0, cw, ch);

    studentDrawingStrokes.forEach((stroke) => {
        if (stroke.tool === 'highlight') {
            const band = stroke.width || STUDENT_HIGHLIGHT_BAND_PX;
            const half = band / 2;
            ctx.globalCompositeOperation = 'source-over';
            for (let i = 1; i < stroke.points.length; i++) {
                const p0 = stroke.points[i - 1];
                const p1 = stroke.points[i];
                const x1 = Math.min(p0.x, p1.x) * cw;
                const x2 = Math.max(p0.x, p1.x) * cw;
                const yLine = p0.y * ch;
                ctx.fillStyle = studentHexToRgba(stroke.color, 0.38);
                ctx.fillRect(x1, yLine - half, Math.max(x2 - x1, 1), band);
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

function clearStudentCanvas() {
    studentDrawingStrokes = [];
    studentCurrentRemoteStroke = null;
    const ctx = pdfDrawingCanvas.getContext('2d');
    ctx.clearRect(0, 0, pdfDrawingCanvas.width, pdfDrawingCanvas.height);
}

function resolveStudentChatResourceUrl(resourceUrl) {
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

function formatStudentChatFileSize(size) {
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

function getStudentChatAttachmentKind(file) {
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

function getStudentChatAttachmentLabel(attachment) {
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

function getStudentChatAttachmentIconClass(attachment) {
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

function getStudentChatMessageSummary(message) {
    const text = String(message?.message || '').trim();
    const attachments = Array.isArray(message?.attachments) ? message.attachments : [];

    if (text) {
        if (attachments.length === 0) {
            return text;
        }

        return `${text} (+${attachments.length} attachment${attachments.length === 1 ? '' : 's'})`;
    }

    if (attachments.length === 1) {
        return `Sent a ${getStudentChatAttachmentLabel(attachments[0]).toLowerCase()}`;
    }

    if (attachments.length > 1) {
        return `Sent ${attachments.length} attachments`;
    }

    return 'New chat message';
}

function createStudentChatAttachment(file, source = 'file') {
    if (!file) {
        return null;
    }

    return {
        id: `student-chat-attachment-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        file,
        previewUrl: URL.createObjectURL(file),
        kind: getStudentChatAttachmentKind(file),
        name: file.name || `${source === 'voice' ? 'voice-note' : 'attachment'}`,
        size: file.size || 0,
        mimeType: file.type || 'application/octet-stream',
        source
    };
}

function revokeStudentChatAttachmentPreview(attachment) {
    if (attachment?.previewUrl && attachment.previewUrl.startsWith('blob:')) {
        URL.revokeObjectURL(attachment.previewUrl);
    }
}

function renderStudentChatPendingAttachment() {
    if (!studentChatAttachmentList) {
        return;
    }

    if (!studentChatPendingAttachment) {
        studentChatAttachmentList.innerHTML = '';
        return;
    }

    const attachment = studentChatPendingAttachment;
    const label = getStudentChatAttachmentLabel(attachment);
    const iconClass = getStudentChatAttachmentIconClass(attachment);
    const previewMarkup = attachment.kind === 'image'
        ? `<img src="${escapeHtml(attachment.previewUrl)}" alt="${escapeHtml(attachment.name)}">`
        : `<i class="fa-solid ${iconClass}"></i>`;

    studentChatAttachmentList.innerHTML = `
        <div class="chat-attachment-chip">
            <div class="chat-attachment-chip-thumb">${previewMarkup}</div>
            <div class="chat-attachment-chip-meta">
                <div class="chat-attachment-chip-name">${escapeHtml(attachment.name)}</div>
                <div class="chat-attachment-chip-info">${escapeHtml(label)} • ${escapeHtml(formatStudentChatFileSize(attachment.size))}</div>
            </div>
            <button class="chat-attachment-chip-remove" type="button" data-remove-student-chat-attachment="${attachment.id}" aria-label="Remove attachment">
                <i class="fa-solid fa-xmark"></i>
            </button>
        </div>
    `;
}

function setStudentChatPendingAttachment(attachment) {
    if (studentChatPendingAttachment) {
        revokeStudentChatAttachmentPreview(studentChatPendingAttachment);
    }

    studentChatPendingAttachment = attachment;
    renderStudentChatPendingAttachment();
    updateStudentChatControls();
}

function clearStudentChatPendingAttachment() {
    if (studentChatPendingAttachment) {
        revokeStudentChatAttachmentPreview(studentChatPendingAttachment);
    }

    studentChatPendingAttachment = null;
    renderStudentChatPendingAttachment();
    updateStudentChatControls();
}

function openStudentChatAttachmentPicker() {
    if (!studentChatAttachmentInput || !socket || !socket.connected) {
        showNotification('Connect to the server first');
        return;
    }

    studentChatAttachmentInput.value = '';
    studentChatAttachmentInput.click();
}

function handleStudentChatAttachmentInputChange(event) {
    const file = event.target.files && event.target.files[0];
    event.target.value = '';

    if (!file) {
        return;
    }

    if (file.size > 75 * 1024 * 1024) {
        showNotification('Please choose a smaller file for chat');
        return;
    }

    const attachment = createStudentChatAttachment(file, 'file');
    if (!attachment) {
        showNotification('Could not prepare the attachment');
        return;
    }

    setStudentChatPendingAttachment(attachment);
    showNotification(`${getStudentChatAttachmentLabel(attachment)} added to chat`);
}

function handleStudentChatAttachmentListClick(event) {
    const removeButton = event.target.closest('[data-remove-student-chat-attachment]');
    if (!removeButton) {
        return;
    }

    if (studentChatPendingAttachment && removeButton.getAttribute('data-remove-student-chat-attachment') === studentChatPendingAttachment.id) {
        clearStudentChatPendingAttachment();
    }
}

function getStudentChatAudioMimeType() {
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

function formatStudentChatDuration(milliseconds) {
    const safeSeconds = Math.max(0, Math.floor((milliseconds || 0) / 1000));
    const minutes = Math.floor(safeSeconds / 60);
    const seconds = safeSeconds % 60;
    return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
}

function updateStudentChatVoiceRecordingState() {
    if (studentChatVoiceBtn) {
        studentChatVoiceBtn.classList.toggle('recording', studentChatVoiceRecording);
        studentChatVoiceBtn.innerHTML = studentChatVoiceRecording
            ? '<i class="fa-solid fa-stop"></i> Stop Voice Note'
            : '<i class="fa-solid fa-microphone"></i> Voice Note';
    }

    if (studentChatRecordingState) {
        studentChatRecordingState.classList.toggle('recording', studentChatVoiceRecording);
        studentChatRecordingState.textContent = studentChatVoiceRecording
            ? `Recording voice note... ${formatStudentChatDuration(Date.now() - studentChatVoiceRecordingStartedAt)}`
            : 'Recording voice note...';
    }
}

function startStudentChatVoiceRecordingTimer() {
    stopStudentChatVoiceRecordingTimer();
    studentChatVoiceRecordingTimer = setInterval(() => {
        updateStudentChatVoiceRecordingState();
    }, 1000);
}

function stopStudentChatVoiceRecordingTimer() {
    if (studentChatVoiceRecordingTimer) {
        clearInterval(studentChatVoiceRecordingTimer);
        studentChatVoiceRecordingTimer = null;
    }
}

async function startStudentChatVoiceRecording() {
    if (!socket || !socket.connected) {
        showNotification('Connect to the server first');
        return;
    }

    if (studentChatAttachmentUploading) {
        showNotification('Please wait for the current chat upload to finish');
        return;
    }

    if (!navigator.mediaDevices || typeof navigator.mediaDevices.getUserMedia !== 'function' || typeof MediaRecorder === 'undefined') {
        showNotification('Voice notes are not supported in this build');
        return;
    }

    try {
        const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
        const mimeType = getStudentChatAudioMimeType();
        const recorderOptions = mimeType ? { mimeType } : undefined;

        studentChatVoiceStream = stream;
        studentChatVoiceChunks = [];
        studentChatVoiceDiscardResult = false;
        studentChatVoiceRecorder = new MediaRecorder(stream, recorderOptions);
        studentChatVoiceRecording = true;
        studentChatVoiceRecordingStartedAt = Date.now();
        updateStudentChatVoiceRecordingState();
        startStudentChatVoiceRecordingTimer();
        updateStudentChatControls();

        studentChatVoiceRecorder.addEventListener('dataavailable', (event) => {
            if (event.data && event.data.size > 0) {
                studentChatVoiceChunks.push(event.data);
            }
        });

        studentChatVoiceRecorder.addEventListener('stop', () => {
            stopStudentChatVoiceRecordingTimer();
            studentChatVoiceRecording = false;
            updateStudentChatVoiceRecordingState();

            if (studentChatVoiceStream) {
                studentChatVoiceStream.getTracks().forEach((track) => track.stop());
                studentChatVoiceStream = null;
            }

            const shouldDiscard = studentChatVoiceDiscardResult || !socket || !socket.connected;
            studentChatVoiceDiscardResult = false;

            if (shouldDiscard) {
                studentChatVoiceRecorder = null;
                studentChatVoiceChunks = [];
                updateStudentChatControls();
                return;
            }

            const chunks = studentChatVoiceChunks.slice();
            studentChatVoiceChunks = [];

            if (chunks.length === 0) {
                studentChatVoiceRecorder = null;
                updateStudentChatControls();
                showNotification('Voice note recording was empty');
                return;
            }

            const blobType = mimeType || 'audio/webm';
            const blob = new Blob(chunks, { type: blobType });
            const fileExtension = blobType.includes('ogg') ? 'ogg' : 'webm';
            const voiceFile = new File([blob], `voice-note-${Date.now()}.${fileExtension}`, { type: blobType });

            studentChatVoiceRecorder = null;
            setStudentChatPendingAttachment(createStudentChatAttachment(voiceFile, 'voice'));
            showNotification('Voice note added to chat');
        });

        studentChatVoiceRecorder.start();
        showNotification('Voice note recording started');
    } catch (error) {
        studentChatVoiceRecorder = null;
        studentChatVoiceStream = null;
        studentChatVoiceChunks = [];
        studentChatVoiceRecording = false;
        studentChatVoiceDiscardResult = false;
        stopStudentChatVoiceRecordingTimer();
        updateStudentChatVoiceRecordingState();
        console.error('Failed to start voice note recording:', error);
        showNotification(`Voice note recording failed: ${error.message}`);
    }
}

function stopStudentChatVoiceRecording() {
    if (!studentChatVoiceRecorder || !studentChatVoiceRecording) {
        return;
    }

    studentChatVoiceRecording = false;
    updateStudentChatVoiceRecordingState();

    try {
        studentChatVoiceRecorder.stop();
    } catch (error) {
        console.error('Failed to stop voice note recording:', error);
    }
}

function toggleStudentChatVoiceRecording() {
    if (studentChatVoiceRecording) {
        stopStudentChatVoiceRecording();
        return;
    }

    startStudentChatVoiceRecording();
}

function renderStudentChatAttachments(message) {
    const attachments = Array.isArray(message?.attachments) ? message.attachments : [];
    if (attachments.length === 0) {
        return '';
    }

    return `
        <div class="chat-message-attachments">
            ${attachments.map((attachment) => {
        const kind = String(attachment?.kind || 'file').toLowerCase();
        const name = escapeHtml(attachment?.originalname || attachment?.filename || 'Attachment');
        const mediaUrl = escapeHtml(resolveStudentChatResourceUrl(attachment?.url || ''));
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

async function uploadStudentChatAttachment(file) {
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

function formatExamTimerTime(seconds) {
    const safeSeconds = Math.max(0, Math.floor(seconds || 0));
    const hours = Math.floor(safeSeconds / 3600);
    const minutes = Math.floor((safeSeconds % 3600) / 60);
    const remainingSeconds = safeSeconds % 60;
    return [hours, minutes, remainingSeconds].map((value) => String(value).padStart(2, '0')).join(':');
}

function resetExamTimerDisplay() {
    examTimerState = {
        active: false,
        status: 'inactive',
        sessionId: null,
        totalSeconds: 0,
        remainingSeconds: 0,
        warningSent: false
    };
    examTimerWarningShownSessionId = null;

    if (!examTimerCard || !examTimerValue || !examTimerStatus || !examTimerHint) {
        return;
    }

    examTimerCard.classList.remove('running', 'paused', 'warning', 'ended');
    examTimerValue.classList.remove('running', 'paused', 'warning', 'ended');
    examTimerValue.textContent = '--:--:--';
    examTimerStatus.className = 'status-pill pill-inactive';
    examTimerStatus.textContent = 'No active exam';
    examTimerHint.textContent = 'Waiting for your teacher to start the exam.';
}

function updateExamTimerDisplay(state) {
    if (!examTimerCard || !examTimerValue || !examTimerStatus || !examTimerHint) {
        return;
    }

    const nextState = state || {};
    const sessionId = nextState.sessionId ? String(nextState.sessionId) : null;
    const status = nextState.status || (nextState.active ? 'running' : 'inactive');
    const active = Boolean(nextState.active);
    const remainingSeconds = Math.max(0, Number(nextState.remainingSeconds) || 0);
    const totalSeconds = Math.max(0, Number(nextState.totalSeconds) || 0);
    const warningSent = Boolean(nextState.warningSent);

    if (sessionId && sessionId !== examTimerState.sessionId) {
        examTimerWarningShownSessionId = null;
    }

    examTimerState = {
        active,
        status,
        sessionId,
        totalSeconds,
        remainingSeconds,
        warningSent
    };

    examTimerCard.classList.toggle('running', active && status === 'running');
    examTimerCard.classList.toggle('paused', active && status === 'paused');
    examTimerCard.classList.toggle('warning', active && warningSent && status !== 'ended' && remainingSeconds > 0 && remainingSeconds <= 300);
    examTimerCard.classList.toggle('ended', status === 'ended');

    examTimerValue.className = 'exam-timer-value';
    if (status === 'running') {
        examTimerValue.classList.add('running');
    } else if (status === 'paused') {
        examTimerValue.classList.add('paused');
    } else if (status === 'ended') {
        examTimerValue.classList.add('ended');
    } else if (warningSent && active) {
        examTimerValue.classList.add('warning');
    }

    examTimerValue.textContent = active ? formatExamTimerTime(remainingSeconds) : '--:--:--';

    if (!active) {
        examTimerStatus.className = 'status-pill pill-inactive';
        examTimerStatus.textContent = 'No active exam';
        examTimerHint.textContent = 'Waiting for your teacher to start the exam.';
        return;
    }

    if (status === 'paused') {
        examTimerStatus.className = 'status-pill pill-controlled';
        examTimerStatus.textContent = 'Paused';
        examTimerHint.textContent = 'The exam timer is paused.';
    } else if (status === 'ended') {
        examTimerStatus.className = 'status-pill pill-frozen';
        examTimerStatus.textContent = 'Ended';
        examTimerHint.textContent = 'The exam has ended.';
    } else if (warningSent && remainingSeconds <= 300) {
        examTimerStatus.className = 'status-pill pill-controlled';
        examTimerStatus.textContent = '5 Minutes Left';
        examTimerHint.textContent = 'Please finish your work and prepare to submit.';
    } else {
        examTimerStatus.className = 'status-pill pill-active';
        examTimerStatus.textContent = 'Running';
        examTimerHint.textContent = 'Exam timer is running.';
    }

    if (warningSent && status !== 'ended' && sessionId && examTimerWarningShownSessionId !== sessionId) {
        showNotification('5 minutes remaining in the exam.');
        addLog('Exam warning: 5 minutes remaining');
        examTimerWarningShownSessionId = sessionId;
    }
}

const startAtLoginCheckbox = document.getElementById('startAtLoginCheckbox');
const startInBackgroundCheckbox = document.getElementById('startInBackgroundCheckbox');
const autoConnectCheckbox = document.getElementById('autoConnectCheckbox');
const startupPrefsHint = document.getElementById('startupPrefsHint');

function syncStartupCheckboxStates() {
    if (startInBackgroundCheckbox && startAtLoginCheckbox) {
        startInBackgroundCheckbox.disabled = !startAtLoginCheckbox.checked;
    }
}

async function persistStartupPrefsFromUI() {
    if (!startAtLoginCheckbox) {
        return null;
    }
    const prefs = {
        startAtLogin: startAtLoginCheckbox.checked,
        startInBackground: startInBackgroundCheckbox ? startInBackgroundCheckbox.checked : true,
        autoConnect: autoConnectCheckbox ? autoConnectCheckbox.checked : true
    };
    try {
        const result = await ipcRenderer.invoke('set-student-startup-prefs', prefs);
        return result && result.prefs ? result.prefs : prefs;
    } catch (error) {
        console.warn('[STARTUP] Could not save prefs:', error.message);
        return prefs;
    }
}

async function loadStartupPrefsIntoUI() {
    if (!startAtLoginCheckbox) {
        return { prefs: null, launch: null };
    }

    let payload = null;
    try {
        payload = await ipcRenderer.invoke('get-student-startup-prefs');
    } catch (error) {
        console.warn('[STARTUP] Could not load prefs:', error.message);
    }

    const prefs = payload && payload.prefs ? payload.prefs : {
        startAtLogin: false,
        startInBackground: true,
        autoConnect: true
    };

    startAtLoginCheckbox.checked = Boolean(prefs.startAtLogin);
    if (startInBackgroundCheckbox) {
        startInBackgroundCheckbox.checked = prefs.startInBackground !== false;
    }
    if (autoConnectCheckbox) {
        autoConnectCheckbox.checked = prefs.autoConnect !== false;
    }
    syncStartupCheckboxStates();

    if (startupPrefsHint && payload && payload.launch && !payload.launch.packaged) {
        startupPrefsHint.textContent =
            '“Start with Windows” works best with the installed LabDesk Student .exe (not `npm start` dev mode).';
    }

    return payload || { prefs, launch: null };
}

function restoreSavedStudentIdentity() {
    const savedName = localStorage.getItem('studentName');
    if (savedName && studentNameInput) {
        studentNameInput.value = savedName;
    }
}

function canAutoConnectNow(prefs) {
    if (!prefs || prefs.autoConnect === false) {
        return false;
    }
    const hasUrl = Boolean((serverUrl || serverAddressInput.value || '').trim());
    const hasName = Boolean((studentNameInput.value || '').trim());
    const hasPc = Boolean((pcNameInput.value || '').trim());
    return hasUrl && hasName && hasPc && !socket;
}

function tryAutoConnectOnLaunch(launchPayload) {
    const prefs = launchPayload && launchPayload.prefs ? launchPayload.prefs : null;
    if (!canAutoConnectNow(prefs)) {
        return;
    }

    const delayMs = launchPayload && launchPayload.launch && launchPayload.launch.background ? 2200 : 900;
    setTimeout(() => {
        if (!canAutoConnectNow(prefs)) {
            return;
        }
        addLog('Auto-connecting to saved server...');
        connectToServer();
    }, delayMs);
}

function setupStartupPreferenceHandlers() {
    if (!startAtLoginCheckbox) {
        return;
    }

    const onChange = async () => {
        syncStartupCheckboxStates();
        await persistStartupPrefsFromUI();
    };

    startAtLoginCheckbox.addEventListener('change', onChange);
    if (startInBackgroundCheckbox) {
        startInBackgroundCheckbox.addEventListener('change', onChange);
    }
    if (autoConnectCheckbox) {
        autoConnectCheckbox.addEventListener('change', onChange);
    }
}

// ===================================================
// SETUP LINK (labdesk://setup?server=...)
// The teacher's web page builds this link. Apply the server address and keep it
// saved so the student never types an IP.
// ===================================================
let setupLinkConnectTimer = null;

function applySetupServerUrl(rawUrl, options = {}) {
    const normalized = normalizeSetupServerUrl(rawUrl);
    if (!normalized) {
        return false;
    }

    serverUrl = normalized;
    if (serverAddressInput) {
        serverAddressInput.value = normalized;
    }
    try { localStorage.setItem('serverUrl', normalized); } catch (_) { /* ignore */ }
    try { ipcRenderer.send('report-server-url', normalized); } catch (_) { /* ignore */ }
    addLog(`Teacher server set by setup link: ${normalized}`);

    if (options.connect) {
        clearTimeout(setupLinkConnectTimer);
        setupLinkConnectTimer = setTimeout(() => {
            if ((serverAddressInput.value || '').trim()) {
                connectToServer();
            }
        }, 350);
    }
    return true;
}

async function consumePendingSetupServerUrl() {
    try {
        const pending = await ipcRenderer.invoke('consume-setup-server-url');
        if (pending) {
            applySetupServerUrl(pending, { connect: false });
        }
    } catch (_) { /* main process has no setup-link support */ }
}

ipcRenderer.on('setup-server-url', (_event, rawUrl) => {
    applySetupServerUrl(rawUrl, { connect: true });
});

// Initialize
initStudentDrawingCanvas();
initializeServerUrl();
restoreSavedStudentIdentity();

serverAddressInput.addEventListener('change', (e) => {
    serverUrl = e.target.value.trim();
    localStorage.setItem('serverUrl', serverUrl); // Remember for next time
});

// Persist the name during first-time setup too (not only on connect), so an admin
// can configure IP + Name once and every future boot auto-connects without retyping.
studentNameInput.addEventListener('change', (e) => {
    const name = e.target.value.trim();
    if (name) localStorage.setItem('studentName', name);
});

// Default the PC name to the computer's hostname ONLY if the admin hasn't already
// set one (don't overwrite a saved/restored name on later launches).
if (!studentNameInput.value.trim()) {
    studentNameInput.value = os.hostname() || 'Unknown-PC';
}

setupStartupPreferenceHandlers();
consumePendingSetupServerUrl()
    .then(() => loadStartupPrefsIntoUI())
    .then((payload) => {
        tryAutoConnectOnLaunch(payload);
    });

// Startup failsafe: if this launch never reaches a server within the grace period
// (e.g. the app was relaunched by the watchdog after the teacher app was closed,
// leaving stale firewall/device locks from a previous exam), clear them so the PC
// returns to normal. Cancelled the moment we connect.
scheduleExamFailsafe();

// Connect to server
function connectToServer() {
    const studentName = studentNameInput.value.trim();
    const pcName = pcNameInput.value.trim();
    serverUrl = serverAddressInput.value.trim();

    if (!serverUrl) {
        showNotification('Enter the teacher/server PC IP first, for example http://192.168.10.10:3001');
        return;
    }

    localStorage.setItem('serverUrl', serverUrl); // Save for next time
    localStorage.setItem('studentName', studentName);
    try { ipcRenderer.send('report-server-url', serverUrl); } catch (_) {} // for the tray IP-change prompt

    if (!studentName) {
        showNotification('Please enter a PC name (e.g. LAB-PC-01)');
        return;
    }

    updateConnectionStatus('Connecting...', false);

    // Discard any leftover socket from a previous session before making a new one.
    if (socket) {
        try { socket.removeAllListeners(); } catch (_) {}
        try { socket.disconnect(); } catch (_) {}
        socket = null;
    }
    connectErrorNotified = false;

    try {
        socket = io(serverUrl, {
            transports: ['websocket', 'polling'],
            reconnection: true,
            reconnectionAttempts: Infinity,
            reconnectionDelay: 1000,
            reconnectionDelayMax: 5000,
            timeout: 20000
        });

        socket.on('connect', () => {
            console.log('Connected to server');
            manualDisconnect = false;
            isConnected = true;
            hasEverConnected = true;
            connectErrorNotified = false;
            // Teacher/server reachable again — cancel any pending lock-restore failsafe.
            // (If an exam is still active, the server re-sends the policy right after.)
            cancelExamFailsafe();
            updateConnectionStatus('Connected', true);

            socket.off('teacher-screen-share-state');
            socket.off('teacher-screen-share-frame');

            socket.on('teacher-screen-share-state', (state) => {
                setTeacherScreenShareState(Boolean(state && state.active), state || {});
            });

            socket.on('teacher-screen-share-frame', (payload) => {
                if (!payload || !payload.frame) {
                    return;
                }

                applyTeacherScreenShareFrame(payload.frame, payload || {});
            });

            socket.on('capture-recording-mode', (payload) => {
                const active = Boolean(payload && payload.active);
                applyCaptureProfile(active ? 'record' : 'thumb');
                addLog(active
                    ? 'Teacher recording: boosted screen capture'
                    : 'Teacher recording ended: normal screen capture restored');
                restartScreenCaptureIfConnected();
                if (active) {
                    void sendImmediateScreenFrame('recording-start');
                }
            });

            // Two-tier streaming: teacher tells us which capture profile to use.
            socket.on('set-capture-profile', async (payload) => {
                const name = payload && payload.profile;
                if (!CAPTURE_PROFILES[name] || name === activeCaptureProfile) {
                    return;
                }
                applyCaptureProfile(name);
                await resolveScreenCaptureDimensions();
                restartScreenCaptureIfConnected();
                void sendImmediateScreenFrame('profile-change');
                addLog(`Screen capture profile → ${name} (${CAPTURE_PROFILES[name].width}px @ ~${Math.round(1000 / CAPTURE_PROFILES[name].interval)} FPS)`);
            });

            socket.emit('register-student', {
                name: studentName,
                pcName: pcName,
                macAddresses: getLocalMacAddresses()
            });

            connectBtn.style.display = 'none';
            if (disconnectBtn) disconnectBtn.style.display = 'block';

            studentNameInput.disabled = true;
            pcNameInput.disabled = true;
            serverAddressInput.disabled = true;

            // Switch from login screen to the main app shell with sidebar nav.
            showMainApp();
            switchStudentPage('dashboard');
            updateTopbarStatus('Connected', true);
            if (sbStudentName) {
                sbStudentName.textContent = pcName || studentName;
            }
            if (topbarStudentName) {
                topbarStudentName.textContent = studentName;
            }

            startScreenCapture();
            sendImmediateScreenFrame('connect');
            enableRemoteControl();
            updateTeacherStreamControls();
            updateStudentChatControls();
            if (typeof loadStudentSharedFiles === 'function') {
                loadStudentSharedFiles();
            }

            showNotification('Connected to server successfully!');
            addLog('Connected to server');

            monitoringBadge.textContent = '● Monitoring: Active';
            monitoringBadge.classList.add('active');
        });

        socket.on('disconnect', (reason = 'unknown') => {
            console.log('Disconnected from server:', reason);

            // NOTE: do NOT clear freeze / teacher-share / input-lock here. This
            // handler fires on EVERY disconnect, including brief transient blips
            // (ping timeout, transport upgrade). Clearing freeze here made the
            // blue freeze screen vanish on a momentary blip and never return.
            // Instead we restore on a *permanent* disconnect via the failsafe
            // below, and on a *manual* leave via handleDisconnect().

            // Failsafe: if the teacher app/server is gone for good (e.g. instructor
            // closed it) and we never reconnect, restore this PC to normal so it's
            // not left internet-/device-locked or frozen forever.
            scheduleExamFailsafe();

            if (manualDisconnect || reason === 'io server disconnect') {
                handleDisconnect();
                return;
            }

            isConnected = false;
            updateConnectionStatus('Reconnecting...', false);
            updateStudentChatControls();
            showNotification('Connection lost. Reconnecting...');
            addLog(`Connection lost (${reason}). Reconnecting...`);
        });

        socket.io.on('reconnect_attempt', (attempt) => {
            updateConnectionStatus('Reconnecting...', false);
            addLog(`Reconnect attempt ${attempt}`);
        });

        socket.io.on('reconnect', () => {
            addLog('Reconnected to server');
        });

        socket.on('connect_error', (error) => {
            console.error('Connection error:', error);

            // Once we've connected successfully, connect_error events are just
            // transient blips from the background auto-reconnection. The socket
            // keeps retrying on its own, so show "Reconnecting..." instead of
            // spamming "Failed to connect" toasts.
            if (hasEverConnected || isConnected) {
                updateConnectionStatus('Reconnecting...', false);
                return;
            }

            updateConnectionStatus('Connection Failed', false);
            updateTeacherStreamControls();
            updateStudentChatControls();

            // Only toast once per fresh connection attempt, not on every retry.
            if (!connectErrorNotified) {
                connectErrorNotified = true;
                const usingLocalhost = /^(https?:\/\/)?(localhost|127\.0\.0\.1|::1)(:\d+)?/i.test(serverUrl);
                showNotification(usingLocalhost
                    ? 'Failed to connect. On different PCs, use the teacher/server IP instead of localhost.'
                    : 'Failed to connect to server');
            }
        });

        socket.on('input-lock', (data) => {
            applyLocalInputLock(Boolean(data && data.locked));
        });

        socket.on('execute-command', (data) => {
            console.log('[SOCKET] Received execute-command:', data);
            console.log('[SOCKET] Remote control enabled?', remoteControlEnabled);
            if (remoteControlEnabled) {
                console.log('[SOCKET] Executing command via remote control');
                executeRemoteCommand(data.command, data.params);
            } else {
                console.log('[SOCKET] Remote control disabled, ignoring command');
            }
        });

        socket.on('webrtc-signal', (data) => {
            if (!activePeer) {
                console.log('Receiving WebRTC connection...');
                activePeer = new Peer({
                    initiator: false,
                    trickle: false
                });

                activePeer.on('signal', (signalData) => {
                    socket.emit('webrtc-signal', {
                        targetId: data.fromId,
                        signal: signalData
                    });
                });

                activePeer.on('connect', () => {
                    console.log('WebRTC Data Channel connected!');
                    addLog('WebRTC Low-latency control connected');
                    // Teacher is actively previewing this PC — start sending a live
                    // screen video over the same peer (smooth, low-latency).
                    startWebRtcScreenStream();
                });

                activePeer.on('data', (data) => {
                    try {
                        const message = JSON.parse(data.toString());
                        if (remoteControlEnabled) {
                            executeRemoteCommand(message.command, message.params);
                        }
                    } catch (err) {
                        console.error('Error processing WebRTC data:', err);
                    }
                });

                activePeer.on('close', () => {
                    console.log('WebRTC connection closed');
                    stopWebRtcScreenStream();
                    activePeer = null;
                });

                activePeer.on('error', (err) => {
                    console.error('WebRTC error:', err);
                    stopWebRtcScreenStream();
                    activePeer = null;
                });
            }
            activePeer.signal(data.signal);
        });

        socket.on('request-student-screen', () => {
            sendImmediateScreenFrame('teacher-request');
        });

        socket.on('freeze-screen', () => {
            setScreenFrozen(true);
        });

        socket.on('power-action', (payload) => {
            handleTeacherPowerAction(payload);
        });

        socket.on('unfreeze-screen', () => {
            setScreenFrozen(false);
        });

        socket.on('exam-policy-update', async (policy) => {
            const blockedTargets = Array.isArray(policy?.blockedTargets) ? policy.blockedTargets : [];
            const internetLock = Boolean(policy?.internetLock);
            const usbLock = Boolean(policy?.usbLock);
            const bluetoothLock = Boolean(policy?.bluetoothLock);
            const wifiTransferLock = Boolean(policy?.wifiTransferLock);
            const appLockdown = Boolean(policy?.appLockdown);
            const allowedApps = Array.isArray(policy?.allowedApps) ? policy.allowedApps : [];
            // "Allow Only Listed Sites" — browser-policy allowlist (no proxy, no firewall).
            const browserAllowlist = Boolean(policy?.browserAllowlist);
            const allowedSites = Array.isArray(policy?.allowedSites) ? policy.allowedSites : [];
            const errors = [];

            // If this is the exact same policy we already applied, do nothing.
            // The server re-sends the policy on every (re)connect; re-running the
            // firewall lock would briefly cut the teacher connection and trigger
            // another reconnect — an endless disconnect loop. Skipping identical
            // re-applies keeps the connection stable.
            const policySig = JSON.stringify({
                blockedTargets, internetLock,
                usbLock, bluetoothLock, wifiTransferLock,
                appLockdown, allowedApps,
                browserAllowlist, allowedSites,
                perStudent: perStudentAllowedUrls
            });
            if (policySig === appliedExamPolicySig) {
                if (socket && socket.connected) {
                    socket.emit('exam-policy-ack', {
                        success: true,
                        active: examUrlBlockActive || examInternetLockActive || examDeviceLockActive,
                        blockedTargets: blockedTargets.length,
                        internetLock: examInternetLockActive,
                        usbLock: examDeviceLockActive && usbLock,
                        bluetoothLock: examDeviceLockActive && bluetoothLock,
                        wifiTransferLock: examDeviceLockActive && wifiTransferLock,
                        unchanged: true,
                        timestamp: Date.now()
                    });
                }
                addLog('Exam policy unchanged — keeping existing locks (no re-apply).');
                return;
            }

            // Which browser-policy mode does this exam use? (mutually exclusive)
            //   allow -> block everything, allow only allowedSites
            //   block -> block only the listed domains (effectiveBlocked)
            // Per-student allowed URLs are always excluded from the block set.
            const effectiveBlocked = blockedTargets.filter(t => !perStudentAllowedUrls.includes(t));
            let browserPolicyMode = null;
            let browserPolicySites = [];
            if (browserAllowlist && allowedSites.length > 0) {
                browserPolicyMode = 'allow';
                browserPolicySites = allowedSites;
            } else if (effectiveBlocked.length > 0) {
                browserPolicyMode = 'block';
                browserPolicySites = effectiveBlocked;
            }
            const browserPolicyRequested = browserPolicyMode !== null;

            // Browser policy applied FIRST, before the hosts-file write, firewall and
            // (especially) the slow device-lock script. Chrome/Edge/Firefox enterprise
            // policy only; never a proxy or firewall. It is the RELIABLE block for browsers
            // (the hosts file below is bypassed by the browsers' DNS-over-HTTPS, which is why
            // block-list alone did not work). Isolated try/catch so a later failure cannot
            // leave it unapplied.
            let browserPolicyResult = { success: true, active: false };
            try {
                browserPolicyResult = await ipcRenderer.invoke('exam-browser-policy',
                    browserPolicyRequested
                        ? { active: true, mode: browserPolicyMode, sites: browserPolicySites }
                        : { active: false });
            } catch (error) {
                browserPolicyResult = { success: false, active: false, error: error.message };
            }
            examBrowserPolicyActive = Boolean(browserPolicyResult && browserPolicyResult.success && browserPolicyResult.active);

            try {
                let urlBlockResult = { success: true, active: false, blockedTargets: [] };

                // Block Specific Sites (hosts file — extra, best-effort layer for non-browser
                // apps). effectiveBlocked was computed above.
                if (effectiveBlocked.length > 0) {
                    urlBlockResult = await ipcRenderer.invoke('exam-url-block-policy', {
                        active: true,
                        blockedTargets: effectiveBlocked
                    });
                } else {
                    await ipcRenderer.invoke('exam-url-block-policy', { active: false });
                }

                examUrlBlockActive = Boolean(urlBlockResult && urlBlockResult.success && urlBlockResult.active);

                let lockResult = { success: true, active: false };
                if (internetLock) {
                    lockResult = await ipcRenderer.invoke('exam-internet-lock-policy', {
                        active: true,
                        internetLock: true,
                        serverUrl
                    });
                } else {
                    lockResult = await ipcRenderer.invoke('exam-internet-lock-policy', {
                        active: false
                    });
                }

                examInternetLockActive = Boolean(lockResult && lockResult.success && lockResult.active);

                const deviceLockRequested = usbLock || bluetoothLock || wifiTransferLock;
                let deviceLockResult = { success: true, active: false };
                if (deviceLockRequested) {
                    deviceLockResult = await ipcRenderer.invoke('exam-device-lock-policy', {
                        active: true,
                        usbLock,
                        bluetoothLock,
                        wifiTransferLock
                    });
                } else {
                    deviceLockResult = await ipcRenderer.invoke('exam-device-lock-policy', {
                        active: false
                    });
                }

                examDeviceLockActive = Boolean(deviceLockResult && deviceLockResult.success && deviceLockResult.active);

                // App Lockdown — only permitted apps may be used.
                if (appLockdown && allowedApps.length > 0) {
                    startAppLockdownMonitor(allowedApps);
                    addLog(`App Lockdown active — only ${allowedApps.length} app(s) permitted`);
                } else {
                    stopAppLockdownMonitor();
                }

                const success = (!blockedTargets.length || examUrlBlockActive)
                    && (!internetLock || examInternetLockActive)
                    && (!deviceLockRequested || examDeviceLockActive)
                    && (!browserPolicyRequested || examBrowserPolicyActive);

                // Remember this policy so identical re-sends (e.g. on reconnect)
                // are skipped and don't drop the connection. Only mark it applied
                // when everything we attempted actually succeeded.
                appliedExamPolicySig = success ? policySig : null;

                if (!examUrlBlockActive && blockedTargets.length > 0) {
                    errors.push(urlBlockResult?.error || 'URL block failed');
                }
                if (!examInternetLockActive && internetLock) {
                    errors.push(lockResult?.error || 'Internet lock failed');
                }
                if (!examDeviceLockActive && deviceLockRequested) {
                    errors.push(deviceLockResult?.error || 'Device lock failed');
                }
                if (!examBrowserPolicyActive && browserPolicyRequested) {
                    errors.push(browserPolicyResult?.error || 'Browser policy failed');
                }

                if (socket && socket.connected) {
                    socket.emit('exam-policy-ack', {
                        success,
                        active: examUrlBlockActive || examInternetLockActive || examDeviceLockActive || examBrowserPolicyActive,
                        browserAllowlist: examBrowserPolicyActive,
                        blockedTargets: Array.isArray(urlBlockResult?.blockedTargets)
                            ? urlBlockResult.blockedTargets.length
                            : 0,
                        internetLock: examInternetLockActive,
                        usbLock: examDeviceLockActive && usbLock,
                        bluetoothLock: examDeviceLockActive && bluetoothLock,
                        wifiTransferLock: examDeviceLockActive && wifiTransferLock,
                        error: errors.length ? errors.join('; ') : null,
                        timestamp: Date.now()
                    });
                }

                if (examUrlBlockActive) {
                    addLog(`Exam URL blocking enabled for ${urlBlockResult.blockedTargets.length} target(s)`);
                } else if (blockedTargets.length > 0) {
                    addLog(`Exam URL blocking could not be enabled: ${urlBlockResult?.error || 'unknown error'}`);
                }

                if (examInternetLockActive) {
                    addLog('Exam Internet Lock enabled — outbound internet blocked (teacher server allowed).');
                } else if (internetLock) {
                    addLog(`Exam Internet Lock failed: ${lockResult?.error || 'unknown error'}`);
                }

                if (examBrowserPolicyActive) {
                    addLog(browserPolicyMode === 'allow'
                        ? `Allow Only Listed Sites active — ${browserPolicySites.length} domain(s) permitted in Chrome/Edge/Firefox.`
                        : `Block Listed Sites active — ${browserPolicySites.length} domain(s) blocked in Chrome/Edge/Firefox.`);
                } else if (browserPolicyRequested) {
                    addLog(`Browser policy (${browserPolicyMode}) failed: ${browserPolicyResult?.error || 'unknown error'}`);
                }

                if (examDeviceLockActive) {
                    const enabledLocks = [];
                    if (usbLock) {
                        enabledLocks.push('USB');
                    }
                    if (bluetoothLock) {
                        enabledLocks.push('Bluetooth');
                    }
                    if (wifiTransferLock) {
                        enabledLocks.push('Wi-Fi transfer');
                    }
                    addLog(`Exam device locks enabled: ${enabledLocks.join(', ')}`);
                } else if (deviceLockRequested) {
                    addLog(`Exam device locks failed: ${deviceLockResult?.error || 'unknown error'}`);
                }
            } catch (error) {
                examUrlBlockActive = false;
                examInternetLockActive = false;
                examDeviceLockActive = false;
                console.error('Failed to apply exam policy:', error);
                addLog(`Exam policy failed: ${error.message}`);

                if (socket && socket.connected) {
                    socket.emit('exam-policy-ack', {
                        success: false,
                        active: false,
                        blockedTargets: 0,
                        internetLock: false,
                        usbLock: false,
                        bluetoothLock: false,
                        wifiTransferLock: false,
                        error: error.message,
                        timestamp: Date.now()
                    });
                }
            }
        });

        socket.on('exam-policy-clear', async () => {
            cancelExamFailsafe();
            try {
                await clearAllExamPolicies();

                if (socket && socket.connected) {
                    socket.emit('exam-policy-ack', {
                        success: true,
                        active: false,
                        blockedTargets: 0,
                        internetLock: false,
                        usbLock: false,
                        bluetoothLock: false,
                        wifiTransferLock: false,
                        error: null,
                        timestamp: Date.now()
                    });
                }
                addLog('Exam policy cleared — internet & device locks removed.');
            } catch (error) {
                console.error('Failed to clear exam policy:', error);
                addLog(`Exam policy clear failed: ${error.message}`);
            }
        });

        // Per-student URL exception from teacher
        socket.on('exam-policy-per-student', async (data) => {
            perStudentAllowedUrls = Array.isArray(data && data.allowedUrls) ? data.allowedUrls : [];
            addLog(`Per-student URL exceptions updated: ${perStudentAllowedUrls.length} URL(s)`);
            // Per-student exceptions change the effective firewall policy, so the
            // next exam-policy-update must be allowed to re-apply.
            appliedExamPolicySig = null;

            // If URL blocking is currently active, re-apply with the updated exclusions.
            if (examUrlBlockActive) {
                try {
                    await ipcRenderer.invoke('exam-url-block-policy', { active: false });
                    examUrlBlockActive = false;
                    addLog('Re-applying URL block policy with per-student exceptions...');
                } catch (_) {}
            }
        });

        socket.on('exam-timer-state', (state) => {
            updateExamTimerDisplay(state);
        });

        socket.on('exam-timer-clear', () => {
            resetExamTimerDisplay();
        });

        socket.on('chat-history', (history) => {
            studentChatMessagesLog = Array.isArray(history) ? history.slice(-300) : [];
            renderStudentChatMessages();
            updateStudentChatControls();
        });

        socket.on('chat-message', (message) => {
            appendStudentChatMessage(message);
        });

        socket.on('receive-file', async (fileInfo) => {
            await downloadFile(fileInfo);
        });

        socket.on('materials-list', (materials) => {
            studyMaterials.clear();
            (materials || []).forEach((material) => {
                studyMaterials.set(material.id, material);
                if (material.transferMode === 'direct' && material.directUrl) {
                    startDirectMaterialDownload(material);
                }
            });
            renderStudyMaterials();
        });

        socket.on('material-shared', (material) => {
            if (!material || !material.id) {
                return;
            }
            studyMaterials.set(material.id, material);
            renderStudyMaterials();
            showNotification(`New material: ${material.title || material.originalname}`);
            addLog(`Received study material: ${material.title || material.originalname}`);

            if (material.transferMode === 'direct' && material.directUrl) {
                startDirectMaterialDownload(material);
            }
        });

        socket.on('shared-folder-updated', (payload) => {
            studentSharedFiles = Array.isArray(payload && payload.files) ? payload.files : [];
            renderStudentSharedFiles();
        });

        socket.on('announcement', (announcement) => {
            enqueueStudentAnnouncement(announcement);
        });

        socket.on('announcements-active', (list) => {
            if (Array.isArray(list)) {
                list.forEach((item) => enqueueStudentAnnouncement(item));
            }
        });

        socket.on('assignment-created', (assignment) => {
            showNotification(`New assignment: ${(assignment && assignment.title) || 'assignment'}`);
            addLog(`New assignment posted: ${(assignment && assignment.title) || ''}`);
            if (typeof loadStudentAssignments === 'function') {
                loadStudentAssignments();
            }
        });

        socket.on('assignment-removed', () => {
            if (typeof loadStudentAssignments === 'function') loadStudentAssignments();
        });

        socket.on('assignment-updated', (assignment) => {
            if (assignment && assignment.title) {
                showNotification(`Assignment updated: ${assignment.title}`);
            }
            if (typeof loadStudentAssignments === 'function') loadStudentAssignments();
        });

        socket.on('material-ack-saved', ({ materialId, status }) => {
            const material = studyMaterials.get(materialId);
            if (!material) {
                return;
            }
            material.myStatus = status;
            studyMaterials.set(materialId, material);
            renderStudyMaterials();
        });

        // Handle live PDF drawings from teacher
        socket.on('pdf-draw-point', (data) => {
            const { filename, tool, color, width, point } = data;
            if (currentViewingFilename !== filename) return;

            if (!studentCurrentRemoteStroke) {
                studentCurrentRemoteStroke = {
                    tool,
                    color,
                    width,
                    points: [point]
                };
                studentDrawingStrokes.push(studentCurrentRemoteStroke);
            } else {
                studentCurrentRemoteStroke.points.push(point);
            }

            const ctx = pdfDrawingCanvas.getContext('2d');

            if (tool === 'highlight') {
                const band = width || STUDENT_HIGHLIGHT_BAND_PX;
                const half = band / 2;
                ctx.globalCompositeOperation = 'source-over';
                const pts = studentCurrentRemoteStroke.points;
                if (pts.length >= 2) {
                    const p0 = pts[pts.length - 2];
                    const p1 = pts[pts.length - 1];
                    const cw = pdfDrawingCanvas.width;
                    const ch = pdfDrawingCanvas.height;
                    const x1 = Math.min(p0.x, p1.x) * cw;
                    const x2 = Math.max(p0.x, p1.x) * cw;
                    const yLine = p0.y * ch;
                    ctx.fillStyle = studentHexToRgba(color, 0.38);
                    ctx.fillRect(x1, yLine - half, Math.max(x2 - x1, 1), band);
                }
                return;
            }

            ctx.lineCap = 'round';
            ctx.lineJoin = 'round';
            if (tool === 'eraser') {
                ctx.globalCompositeOperation = 'destination-out';
                ctx.lineWidth = width;
            } else {
                ctx.globalCompositeOperation = 'source-over';
                ctx.strokeStyle = color;
                ctx.lineWidth = width;
            }

            const p = point;
            const px = p.x * pdfDrawingCanvas.width;
            const py = p.y * pdfDrawingCanvas.height;

            if (studentCurrentRemoteStroke.points.length === 1) {
                ctx.beginPath();
                ctx.moveTo(px, py);
            } else {
                const prevP = studentCurrentRemoteStroke.points[studentCurrentRemoteStroke.points.length - 2];
                ctx.beginPath();
                ctx.moveTo(prevP.x * pdfDrawingCanvas.width, prevP.y * pdfDrawingCanvas.height);
                ctx.lineTo(px, py);
                ctx.stroke();
            }
        });

        socket.on('pdf-draw-end', (data) => {
            studentCurrentRemoteStroke = null;
        });

        socket.on('pdf-draw-clear', (data) => {
            const { filename } = data;
            if (currentViewingFilename === filename) {
                clearStudentCanvas();
            }
        });

        // Handle live PDF annotations from teacher
        socket.on('update-pdf-annotation', (data) => {
            const { filename, annotation } = data;
            if (currentViewingFilename === filename && annotation) {
                teacherAnnotationText.textContent = annotation;
                teacherAnnotationBar.style.display = 'block';
            }
        });

    } catch (error) {
        console.error('Error connecting:', error);
        updateConnectionStatus('Error', false);
        showNotification('Connection error');
    }
}

function disconnectFromServer() {
    manualDisconnect = true;
    hasEverConnected = false;
    connectErrorNotified = false;
    if (socket) {
        // Fully tear down the socket so the background auto-reconnection
        // (reconnectionAttempts: Infinity) can't fire 'connect' again and
        // bounce the student straight back into the session/dashboard.
        try { socket.removeAllListeners(); } catch (_) {}
        try { socket.disconnect(); } catch (_) {}
        socket = null;
    }
    handleDisconnect();
    showNotification('You left the session');
}

function handleDisconnect() {
    isConnected = false;
    resetExamTimerDisplay();
    // Manual leave / server kicked us out — restore the machine immediately.
    applyLocalInputLock(false);
    if (isScreenFrozen) {
        setScreenFrozen(false);
    }
    setTeacherScreenShareState(false, { silent: true });
    updateTeacherStreamControls();
    stopStudentChatVoiceRecordingTimer();
    if (studentChatVoiceRecorder) {
        try {
            studentChatVoiceDiscardResult = true;
            studentChatVoiceRecorder.stop();
        } catch (error) {
            console.warn('Failed to stop pending voice note recording:', error);
        }
    }
    studentChatVoiceRecorder = null;
    studentChatVoiceStream = null;
    studentChatVoiceChunks = [];
    studentChatVoiceRecording = false;
    studentChatVoiceRecordingStartedAt = 0;
    studentChatAttachmentUploading = false;
    studentChatMessagesLog = [];
    clearStudentChatPendingAttachment();
    renderStudentChatMessages();
    updateStudentChatControls();
    if (activePeer) {
        activePeer.destroy();
        activePeer = null;
    }
    updateConnectionStatus('Disconnected', false);
    stopScreenCapture();
    disableRemoteControl();

    connectBtn.style.display = 'block';
    if (disconnectBtn) disconnectBtn.style.display = 'none';

    studentNameInput.disabled = false;
    pcNameInput.disabled = false;
    serverAddressInput.disabled = false;

    monitoringBadge.textContent = '● Monitoring: Inactive';
    monitoringBadge.classList.remove('active');
    studyMaterials.clear();
    studentMaterialsList.innerHTML = '';

    // Return to the login screen so the user can re-enter IP/name to rejoin.
    showLoginScreen();
    updateTopbarStatus('Disconnected', false);

    addLog('Disconnected from server');
}

function updateConnectionStatus(status, isOnline) {
    connectionStatus.textContent = status;
    statusIndicator.className = 'status-indicator ' + (isOnline ? 'online' : 'offline');
    updateTopbarStatus(status, isOnline);
}

// Screen Capture
// Apply a named capture profile (thumb / detail / record / grid).
function applyCaptureProfile(name) {
    const profile = CAPTURE_PROFILES[name] ? name : 'thumb';
    const p = CAPTURE_PROFILES[profile];
    activeCaptureProfile = profile;
    screenCaptureIntervalMs = p.interval;
    screenCaptureQuality = p.quality;
    screenCaptureWidthCap = p.width;
    teacherRecordingCaptureActive = (profile === 'record' || profile === 'grid');
}

// Backward-compat shim for the old recording-mode toggle.
function applyScreenCaptureProfile(recordingMode) {
    applyCaptureProfile(recordingMode ? 'record' : 'thumb');
}

function restartScreenCaptureIfConnected() {
    if (!socket || !socket.connected) {
        return;
    }

    stopScreenCapture();
    startScreenCapture();
}

function startScreenCapture() {
    if (screenCaptureInterval) {
        return;
    }

    const hasDesktopCapturer = Boolean(desktopCapturer && typeof desktopCapturer.getSources === 'function');
    if (!hasDesktopCapturer && !screenshot) {
        screenSharingStatus.textContent = 'Unavailable';
        screenSharingStatus.style.color = '#f39c12';
        addLog('Screen sharing unavailable: no capture provider is available');
        return;
    }

    screenSharingStatus.textContent = teacherRecordingCaptureActive ? 'Enabled (recording)' : 'Enabled';
    screenSharingStatus.style.color = '#2ecc71';

    addLog(teacherRecordingCaptureActive
        ? `Screen sharing started (${Math.round(1000 / screenCaptureIntervalMs)} FPS recording profile)`
        : 'Screen sharing started');

    resolveScreenCaptureDimensions();

    screenCaptureInterval = setInterval(async () => {
        if (captureInProgress) {
            return;
        }

        captureInProgress = true;
        try {
            const base64 = await capturePrimaryScreenFrameAsBase64();
            const sizeMB = (base64.length / (1024 * 1024)).toFixed(2);

            if (socket && socket.connected) {
                socket.emit('screen-frame', {
                    frame: base64,
                    timestamp: Date.now(),
                    size: sizeMB,
                    w: screenCaptureWidth, // capture width — lets the teacher tell a sharp
                    // 'detail' frame (~1920) from a soft 'thumb' frame (~640) during warm-up.
                    recording: teacherRecordingCaptureActive
                });
            }
        } catch (error) {
            console.error('Screen capture error:', error);
        } finally {
            captureInProgress = false;
        }
    }, screenCaptureIntervalMs);
}

function stopScreenCapture() {
    if (screenCaptureInterval) {
        clearInterval(screenCaptureInterval);
        screenCaptureInterval = null;
    }
    captureInProgress = false;

    screenSharingStatus.textContent = 'Disabled';
    screenSharingStatus.style.color = '#e74c3c';

    addLog('Screen sharing stopped');
}

async function sendImmediateScreenFrame(reason = 'manual-request') {
    if (!socket || !socket.connected) {
        return;
    }

    try {
        const base64 = await capturePrimaryScreenFrameAsBase64();
        socket.emit('screen-frame', {
            frame: base64,
            timestamp: Date.now(),
            size: (base64.length / (1024 * 1024)).toFixed(2),
            w: screenCaptureWidth,
            reason
        });
    } catch (error) {
        console.error('[SCREEN CAPTURE] Immediate frame request failed:', error);
    }
}

// Remote Control
function enableRemoteControl() {
    console.log('[REMOTE CONTROL] Checking Windows input bridge...');
    remoteControlEnabled = true;
    remoteControlStatus.textContent = 'Checking...';
    remoteControlStatus.style.color = '#f39c12';

    ipcRenderer.invoke('remote-control-status')
        .then((status) => {
            if (status && status.ready) {
                remoteControlEnabled = true;
                remoteControlStatus.textContent = 'Enabled';
                remoteControlStatus.style.color = '#2ecc71';
                console.log('[REMOTE CONTROL] Windows input bridge ready');
                addLog('Remote control enabled');
                return;
            }

            remoteControlEnabled = false;
            remoteControlStatus.textContent = 'Unavailable';
            remoteControlStatus.style.color = '#f39c12';
            const reason = (status && status.error) ? status.error : 'remote input bridge is not ready';
            console.error('[REMOTE CONTROL] Windows input bridge unavailable:', reason);
            addLog(`Remote control unavailable: ${reason}`);
        })
        .catch((error) => {
            remoteControlEnabled = false;
            remoteControlStatus.textContent = 'Unavailable';
            remoteControlStatus.style.color = '#f39c12';
            console.error('[REMOTE CONTROL] Failed to query bridge status:', error);
            addLog(`Remote control unavailable: ${error.message}`);
        });
}

// Pause/resume this PC's own physical mouse & keyboard while the teacher is in
// control. Driven by the server 'input-lock' event; also force-released on
// disconnect so a student is never left locked out.
let localInputLocked = false;
function applyLocalInputLock(locked) {
    if (locked === localInputLocked) {
        return;
    }
    localInputLocked = locked;

    ipcRenderer.invoke('set-local-input-block', { block: locked })
        .then(() => {
            if (locked) {
                addLog('Teacher took control — your mouse & keyboard are paused');
                showNotification('Teacher is controlling this PC — your input is paused');
            } else {
                addLog('Teacher released control — your mouse & keyboard are active');
                showNotification('Control released — your mouse & keyboard work again');
            }
        })
        .catch((error) => {
            console.error('[INPUT LOCK] Failed to toggle local input block:', error);
        });
}

function executeRemoteCommand(command, params) {
    const safeParams = params || {};
    console.log('[REMOTE CONTROL] Command received:', command, safeParams);

    try {
        if (isScreenFrozen && command !== 'freeze-screen' && command !== 'unfreeze-screen') {
            console.log('[REMOTE CONTROL] Screen is frozen, ignoring command');
            return;
        }

        if (!remoteControlEnabled) {
            console.log('[REMOTE CONTROL] Remote control disabled, ignoring command');
            return;
        }

        ipcRenderer.send('remote-control-command', {
            command,
            params: safeParams
        });

        console.log('[REMOTE CONTROL] Forwarded command to helper:', command);
        addLog(`Executed: ${command}`);
    } catch (error) {
        console.error('[REMOTE CONTROL] Error executing command:', error);
        console.error('[REMOTE CONTROL] Error stack:', error.stack);
        addLog(`ERROR: ${command} - ${error.message}`);
    }
}

function setScreenFrozen(frozen) {
    isScreenFrozen = frozen;
    freezeOverlay.classList.toggle('active', frozen);
    ipcRenderer.send('set-freeze-state', { frozen });

    if (frozen) {
        addLog('Screen frozen by teacher');
        showNotification('Screen frozen by teacher');
    } else {
        addLog('Screen unfrozen by teacher');
        showNotification('Screen unfrozen by teacher');
    }
}

function updateTeacherStreamControls() {
    const active = Boolean(teacherScreenShareActive);

    if (teacherStreamStatus) {
        teacherStreamStatus.className = active ? 'status-pill pill-active teacher-stream-status' : 'status-pill pill-inactive teacher-stream-status';
        teacherStreamStatus.textContent = active ? 'Live' : 'Waiting';
    }

    if (teacherStreamHint) {
        teacherStreamHint.textContent = active
            ? 'Your teacher is sharing live now. Open the stream to focus it here.'
            : 'Your teacher\'s screen appears here automatically when a live stream starts. Use this card to reopen it.';
    }

    if (teacherStreamPreviewEmpty) {
        teacherStreamPreviewEmpty.style.display = active ? 'flex' : 'flex';
    }

    if (teacherStreamPreview && !active) {
        teacherStreamPreview.src = '';
        teacherStreamPreview.style.display = 'none';
    }

    if (teacherStreamWatchBtn) {
        teacherStreamWatchBtn.disabled = !active;
        teacherStreamWatchBtn.innerHTML = active
            ? '<i class="fa-solid fa-play"></i><span>Watch Live Stream</span>'
            : '<i class="fa-solid fa-circle-notch"></i><span>Waiting for Teacher</span>';
    }

    if (teacherStreamCard) {
        teacherStreamCard.style.opacity = active ? '1' : '.92';
    }
}

function openTeacherLiveStream() {
    if (!teacherScreenShareActive) {
        showNotification('Your teacher has not started live streaming yet');
        return;
    }

    setTeacherScreenShareState(true, { silent: true });
    showNotification('Teacher live stream opened');
    addLog('Teacher live stream opened');
}

function setTeacherScreenShareState(active, meta = {}) {
    const nextActive = Boolean(active);
    const wasActive = teacherScreenShareActive;
    const silent = Boolean(meta.silent);

    teacherScreenShareActive = nextActive;
    document.body.classList.toggle('teacher-share-active', nextActive);
    updateTeacherStreamControls();

    if (teacherShareOverlay) {
        teacherShareOverlay.classList.toggle('active', nextActive);
    }

    if (teacherShareStatus) {
        if (nextActive) {
            teacherShareStatus.textContent = meta.sourceTeacherName
                ? `Presented by ${meta.sourceTeacherName}`
                : 'Live classroom view';
        } else {
            teacherShareStatus.textContent = 'Teacher screen share ended';
        }
    }

    if (!nextActive) {
        teacherScreenShareHasFrame = false;
        teacherShareLastCursor = null;
        if (teacherShareCursor) {
            teacherShareCursor.classList.remove('active');
        }

        if (teacherShareFrame) {
            teacherShareFrame.src = '';
            teacherShareFrame.style.display = 'none';
        }

        if (teacherShareEmpty) {
            teacherShareEmpty.style.display = 'flex';
        }

        ipcRenderer.send('teacher-screen-share-window-state', { active: false });

        // Teacher stopped sharing: resume sending student screen frames back.
        if (wasActive && socket && socket.connected) {
            startScreenCapture();
            addLog('Resumed sending screen to teacher');
        }

        if (wasActive && !silent) {
            addLog('Teacher screen sharing ended');
            showNotification('Teacher screen sharing ended');
        }

        return;
    }

    ipcRenderer.send('teacher-screen-share-window-state', { active: true });

    if (teacherShareEmpty) {
        teacherShareEmpty.style.display = teacherScreenShareHasFrame ? 'none' : 'flex';
    }

    // Teacher is sharing: pause our own screen capture so both sides
    // are not streaming simultaneously.
    if (screenCaptureInterval) {
        stopScreenCapture();
        addLog('Paused sending screen while teacher is sharing');
    }

    if (!wasActive && !silent) {
        addLog('Teacher screen sharing started');
        showNotification('Teacher screen sharing started');
    }
}

// Place the overlaid teacher cursor over the letterboxed (object-fit: contain) frame.
function positionTeacherShareCursor() {
    if (!teacherShareCursor || !teacherShareFrame) {
        return;
    }
    const cursor = teacherShareLastCursor;
    const natW = teacherShareFrame.naturalWidth;
    const natH = teacherShareFrame.naturalHeight;
    if (!cursor || !natW || !natH || teacherShareFrame.style.display === 'none') {
        teacherShareCursor.classList.remove('active');
        return;
    }
    const boxW = teacherShareFrame.clientWidth;
    const boxH = teacherShareFrame.clientHeight;
    if (!boxW || !boxH) {
        teacherShareCursor.classList.remove('active');
        return;
    }
    // Compute the actual rendered image rect inside the element (object-fit: contain).
    const scale = Math.min(boxW / natW, boxH / natH);
    const renderW = natW * scale;
    const renderH = natH * scale;
    const offsetX = teacherShareFrame.offsetLeft + (boxW - renderW) / 2;
    const offsetY = teacherShareFrame.offsetTop + (boxH - renderH) / 2;
    teacherShareCursor.style.left = `${offsetX + cursor.x * renderW}px`;
    teacherShareCursor.style.top = `${offsetY + cursor.y * renderH}px`;
    teacherShareCursor.classList.add('active');
}

function applyTeacherScreenShareFrame(frame, meta = {}) {
    if (!frame) {
        return;
    }

    teacherScreenShareHasFrame = true;
    teacherShareLastCursor = (meta && meta.cursor && typeof meta.cursor.x === 'number') ? meta.cursor : null;

    if (teacherShareFrame) {
        teacherShareFrame.src = frame;
        teacherShareFrame.style.display = 'block';
    }
    positionTeacherShareCursor();

    if (teacherStreamPreview) {
        teacherStreamPreview.src = frame;
        teacherStreamPreview.style.display = 'block';
    }

    if (teacherStreamPreviewEmpty) {
        teacherStreamPreviewEmpty.style.display = 'none';
    }

    if (teacherShareEmpty) {
        teacherShareEmpty.style.display = 'none';
    }

    if (!teacherScreenShareActive) {
        setTeacherScreenShareState(true, meta);
        return;
    }
}

function formatStudentChatTimestamp(timestamp) {
    return new Date(timestamp || Date.now()).toLocaleTimeString([], {
        hour: '2-digit',
        minute: '2-digit'
    });
}

function updateStudentChatControls() {
    const connected = Boolean(socket && socket.connected);
    const hasDraft = Boolean(studentChatInput && studentChatInput.value.trim());
    const hasAttachment = Boolean(studentChatPendingAttachment);
    const canSend = connected && !studentChatAttachmentUploading && !studentChatVoiceRecording && (hasDraft || hasAttachment);

    if (studentChatStatus) {
        studentChatStatus.textContent = connected ? 'Connected' : 'Waiting for connection';
        studentChatStatus.className = connected ? 'status-pill pill-active' : 'status-pill pill-inactive';
    }

    if (studentChatInput) {
        studentChatInput.disabled = !connected || studentChatAttachmentUploading;
    }

    if (studentChatSendBtn) {
        studentChatSendBtn.disabled = !canSend;
        studentChatSendBtn.innerHTML = studentChatAttachmentUploading
            ? '<i class="fa-solid fa-spinner fa-spin"></i> Uploading...'
            : '<i class="fa-solid fa-paper-plane"></i> Send';
    }

    if (studentChatCard) {
        studentChatCard.style.opacity = connected ? '1' : '.88';
    }

    if (studentChatAttachBtn) {
        studentChatAttachBtn.disabled = !connected || studentChatAttachmentUploading || studentChatVoiceRecording;
        studentChatAttachBtn.classList.toggle('active', hasAttachment);
    }

    if (studentChatVoiceBtn) {
        studentChatVoiceBtn.disabled = (!connected && !studentChatVoiceRecording) || studentChatAttachmentUploading;
    }

    renderStudentChatPendingAttachment();
    updateStudentChatVoiceRecordingState();
}

function getStudentChatRecipientLabel(message) {
    const recipientIds = Array.isArray(message?.recipientIds) ? message.recipientIds : [];

    if (message?.chatTarget === 'all-students') {
        return 'Class broadcast';
    }

    if (message?.fromRole === 'student') {
        return 'To Teacher';
    }

    if (recipientIds.length === 0) {
        return 'Broadcast';
    }

    if (recipientIds.length === 1) {
        if (recipientIds[0] === socket?.id) {
            return 'Private message';
        }

        return 'Direct message';
    }

    if (recipientIds.includes(socket?.id)) {
        return 'Group message';
    }

    return 'Class broadcast';
}

function renderStudentChatMessages() {
    if (!studentChatMessagesList) {
        return;
    }

    if (studentChatMessagesLog.length === 0) {
        studentChatMessagesList.innerHTML = `
            <div class="chat-empty">
                <strong>No messages yet</strong>
                Your teacher’s messages will appear here once the session is active.
            </div>
        `;
        return;
    }

    studentChatMessagesList.innerHTML = studentChatMessagesLog.map((message) => {
        // Keyed on role (not socket.id, which changes on reconnect) — the student
        // only ever chats with the teacher, so student-role messages are "mine".
        const mine = message.fromRole === 'student';
        const senderLabel = mine ? 'You' : escapeHtml(message.fromName || 'Teacher');
        const recipientLabel = getStudentChatRecipientLabel(message);
        const messageText = String(message.message || '').trim();
        const attachmentsMarkup = renderStudentChatAttachments(message);

        return `
            <div class="chat-message ${mine ? 'mine' : 'incoming'}">
                <div class="chat-message-head">
                    <span class="chat-message-sender">${senderLabel}</span>
                    <span class="chat-message-target">${escapeHtml(recipientLabel)}</span>
                </div>
                ${messageText ? `<div class="chat-message-body">${escapeHtml(messageText)}</div>` : ''}
                ${attachmentsMarkup}
                <div class="chat-message-time">${formatStudentChatTimestamp(message.timestamp)}</div>
            </div>
        `;
    }).join('');

    studentChatMessagesList.scrollTop = studentChatMessagesList.scrollHeight;
}

function appendStudentChatMessage(message, options = {}) {
    const hasText = String(message?.message || '').trim().length > 0;
    const hasAttachments = Array.isArray(message?.attachments) && message.attachments.length > 0;

    if (!message || (!hasText && !hasAttachments)) {
        return;
    }

    studentChatMessagesLog.push(message);
    if (studentChatMessagesLog.length > 300) {
        studentChatMessagesLog.shift();
    }

    renderStudentChatMessages();
    updateStudentChatControls();

    if (message.fromRole !== 'student' && !options.silent) {
        const preview = getStudentChatMessageSummary(message);
        const sender = message.fromName || 'Teacher';
        showNotification(`Chat from ${sender}: ${preview.slice(0, 90)}`);
        addLog(`Chat received from ${sender}`);
        // Native Windows toast (bottom-right) — shows even when app is in tray.
        try {
            ipcRenderer.invoke('show-chat-notification', {
                title: `${sender} (LabDesk)`,
                body: preview.slice(0, 200)
            });
        } catch (_) { /* ignore */ }
    }
}

async function sendStudentChatMessage() {
    if (!socket || !socket.connected) {
        showNotification('Connect to the server first');
        return;
    }

    if (studentChatVoiceRecording) {
        showNotification('Stop the voice note before sending');
        return;
    }

    const message = studentChatInput?.value.trim() || '';
    const attachment = studentChatPendingAttachment;

    if (!message && !attachment) {
        showNotification('Type a message or add media first');
        return;
    }

    let uploadedAttachment = null;

    try {
        if (attachment) {
            studentChatAttachmentUploading = true;
            updateStudentChatControls();
            uploadedAttachment = await uploadStudentChatAttachment(attachment.file);
        }

        studentChatAttachmentUploading = false;

        socket.emit('send-message', {
            to: 'all-teachers',
            message,
            attachments: uploadedAttachment ? [uploadedAttachment] : [],
            type: uploadedAttachment ? (message ? 'mixed' : 'media') : 'chat'
        });

        if (studentChatInput) {
            studentChatInput.value = '';
        }

        clearStudentChatPendingAttachment();
        addLog(uploadedAttachment ? 'Sent media chat message' : 'Sent chat message');
    } catch (error) {
        console.error('Failed to send chat message:', error);
        addLog(`Chat send failed: ${error.message}`);
        showNotification(`Failed to send chat message: ${error.message}`);
    } finally {
        studentChatAttachmentUploading = false;
        updateStudentChatControls();
    }

    if (studentChatInput) {
        studentChatInput.focus();
    }
}

// ===== Direct (peer-to-peer over LAN) material download =====
const directMaterialDownloads = new Map(); // materialId -> { state, progress, received, total, error, savedPath }

function formatDownloadBytes(bytes) {
    const value = Number(bytes) || 0;
    if (value < 1024) return `${value} B`;
    if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`;
    if (value < 1024 * 1024 * 1024) return `${(value / 1024 / 1024).toFixed(1)} MB`;
    return `${(value / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

function startDirectMaterialDownload(material) {
    if (!material || !material.id || !material.directUrl) {
        return;
    }

    const existing = directMaterialDownloads.get(material.id);
    if (existing && (existing.state === 'downloading' || existing.state === 'completed')) {
        return; // already running or done
    }

    directMaterialDownloads.set(material.id, {
        state: 'starting',
        progress: 0,
        received: 0,
        total: Number(material.fileSize) || 0,
        error: null,
        savedPath: null
    });
    renderStudyMaterials();

    ipcRenderer.invoke('download-shared-file-direct', {
        materialId: material.id,
        url: material.directUrl,
        name: material.originalname || material.title || 'shared-file',
        expectedSize: Number(material.fileSize) || 0
    }).then((result) => {
        if (result && result.success) {
            directMaterialDownloads.set(material.id, {
                state: 'completed',
                progress: 100,
                received: result.size || 0,
                total: result.size || 0,
                error: null,
                savedPath: result.savedPath || null
            });
            showNotification(`Saved: ${material.originalname || material.title}`);
            addLog(`Downloaded ${material.originalname} (${formatDownloadBytes(result.size || 0)})`);

            if (socket && socket.connected) {
                socket.emit('material-download-complete', {
                    materialId: material.id,
                    success: true
                });
            }
        } else {
            const errorMessage = (result && result.error) ? result.error : 'Unknown error';
            directMaterialDownloads.set(material.id, {
                state: 'error',
                progress: 0,
                received: 0,
                total: Number(material.fileSize) || 0,
                error: errorMessage,
                savedPath: null
            });
            showNotification(`Download failed: ${errorMessage}`);
            addLog(`Download failed for ${material.originalname}: ${errorMessage}`);

            if (socket && socket.connected) {
                socket.emit('material-download-complete', {
                    materialId: material.id,
                    success: false,
                    error: errorMessage
                });
            }
        }
        renderStudyMaterials();
    });
}

// Admin changed the server IP from the tray (password-gated in main) — apply it
// to the address field and reconnect.
function normalizeServerUrl(input) {
    let s = String(input || '').trim().replace(/\/+$/, '');
    if (!s) return '';
    if (!/^https?:\/\//i.test(s)) s = 'http://' + s;
    try {
        const u = new URL(s);
        if (!u.port) u.port = '3001';
        return u.toString().replace(/\/+$/, '');
    } catch (_) {
        return s;
    }
}

ipcRenderer.on('apply-server-ip', (_event, rawIp) => {
    const url = normalizeServerUrl(rawIp);
    if (!url) return;
    if (serverAddressInput) serverAddressInput.value = url;
    localStorage.setItem('serverUrl', url);
    showNotification(`Server changed to ${url} — reconnecting…`);
    addLog(`Admin changed server IP to ${url}`);
    connectToServer();
});

ipcRenderer.on('shared-file-progress', (_event, payload) => {
    if (!payload || !payload.materialId) {
        return;
    }

    const current = directMaterialDownloads.get(payload.materialId);
    const next = {
        state: payload.phase === 'completed' ? 'completed' : 'downloading',
        progress: Number(payload.progress) || 0,
        received: Number(payload.received) || 0,
        total: Number(payload.total) || (current ? current.total : 0),
        error: null,
        savedPath: current ? current.savedPath : null
    };

    directMaterialDownloads.set(payload.materialId, next);
    renderStudyMaterials();

    // Throttle teacher-side updates: only every full percent.
    if (socket && socket.connected) {
        if (!current || current.progress !== next.progress) {
            socket.emit('material-download-progress', {
                materialId: payload.materialId,
                progress: next.progress,
                received: next.received,
                total: next.total
            });
        }
    }
});

function renderStudyMaterials() {
    if (!studentMaterialsList) {
        return;
    }

    const materials = Array.from(studyMaterials.values()).sort((a, b) => {
        return new Date(b.uploadedAt || 0) - new Date(a.uploadedAt || 0);
    });

    materialsSection.style.display = isConnected ? 'block' : 'none';

    if (!materials.length) {
        studentMaterialsList.innerHTML = '<div class="log-entry">No study materials shared yet.</div>';
        return;
    }

    studentMaterialsList.innerHTML = materials.map((material) => {
        const isPdf = String(material.filename || '').toLowerCase().endsWith('.pdf')
            || String(material.originalname || '').toLowerCase().endsWith('.pdf');
        const isDirect = material.transferMode === 'direct' && Boolean(material.directUrl);

        const status = material.myStatus || 'pending';
        const statusLabel = status === 'understood' ? '✅ Understood' : status === 'need_help' ? '❓ Need Help' : '⏳ Pending';

        // Direct downloads render a progress bar / saved-state instead of the
        // legacy Download button; PDF preview is disabled because the PDF
        // viewer expects the relay-server URL.
        let downloadSection = '';
        if (isDirect) {
            const dl = directMaterialDownloads.get(material.id);
            const sizeLabel = formatDownloadBytes(material.fileSize || 0);

            if (!dl || dl.state === 'starting') {
                downloadSection = `
                    <div class="student-material-progress">
                        <div class="student-material-progress-label">Preparing… (${sizeLabel})</div>
                    </div>`;
            } else if (dl.state === 'downloading') {
                const pct = Math.max(0, Math.min(99, Number(dl.progress) || 0));
                downloadSection = `
                    <div class="student-material-progress">
                        <div class="student-material-progress-bar"><span style="width:${pct}%"></span></div>
                        <div class="student-material-progress-label">
                            Downloading ${pct}% · ${formatDownloadBytes(dl.received)} / ${formatDownloadBytes(dl.total || material.fileSize || 0)}
                        </div>
                    </div>`;
            } else if (dl.state === 'completed') {
                const path = dl.savedPath ? escapeHtml(dl.savedPath) : '';
                downloadSection = `
                    <div class="student-material-progress completed">
                        <div class="student-material-progress-label">✅ Saved (${formatDownloadBytes(dl.total || material.fileSize || 0)})</div>
                        ${path ? `<div class="student-material-progress-path" title="${path}">${path}</div>` : ''}
                        <div class="student-material-actions">
                            <button class="tiny-btn open" data-reveal-saved="${material.id}">Open Folder</button>
                        </div>
                    </div>`;
            } else if (dl.state === 'error') {
                downloadSection = `
                    <div class="student-material-progress error">
                        <div class="student-material-progress-label">❌ Failed: ${escapeHtml(dl.error || 'Unknown error')}</div>
                        <div class="student-material-actions">
                            <button class="tiny-btn open" data-retry-direct="${material.id}">Retry</button>
                        </div>
                    </div>`;
            }
        } else {
            const viewBtn = isPdf
                ? `<button class="tiny-btn open" style="background:#8b5cf6;" data-view-pdf="${material.id}">View PDF</button>`
                : '';
            downloadSection = `
                <div class="student-material-actions">
                    ${viewBtn}
                    <button class="tiny-btn open" data-open-material="${material.id}">Download</button>
                </div>`;
        }

        return `
            <div class="student-material-card">
                <div class="student-material-title">${escapeHtml(material.title || material.originalname)}</div>
                <div class="student-material-meta">${escapeHtml(material.originalname || '')} · ${formatDownloadBytes(material.fileSize || 0)}${isDirect ? ' · Direct LAN' : ''}</div>
                ${material.annotation ? `<div class="student-material-note">${escapeHtml(material.annotation)}</div>` : ''}
                ${downloadSection}
                <div class="student-material-actions">
                    <button class="tiny-btn ok" data-mark-understood="${material.id}">Understood</button>
                    <button class="tiny-btn help" data-mark-help="${material.id}">Need Help</button>
                </div>
                <span class="student-status-pill">${statusLabel}</span>
            </div>
        `;
    }).join('');
}

studentMaterialsList.addEventListener('click', (event) => {
    const viewPdfId = event.target.getAttribute('data-view-pdf');
    const openId = event.target.getAttribute('data-open-material');
    const understoodId = event.target.getAttribute('data-mark-understood');
    const helpId = event.target.getAttribute('data-mark-help');
    const revealSavedId = event.target.getAttribute('data-reveal-saved');
    const retryDirectId = event.target.getAttribute('data-retry-direct');

    if (revealSavedId) {
        const dl = directMaterialDownloads.get(revealSavedId);
        if (dl && dl.savedPath) {
            ipcRenderer.invoke('reveal-saved-file', dl.savedPath).then((result) => {
                if (!result || !result.success) {
                    showNotification(`Could not open folder: ${(result && result.error) || 'unknown error'}`);
                }
            });
        }
        return;
    }

    if (retryDirectId) {
        const material = studyMaterials.get(retryDirectId);
        if (material && material.transferMode === 'direct' && material.directUrl) {
            directMaterialDownloads.delete(material.id);
            startDirectMaterialDownload(material);
        }
        return;
    }

    if (viewPdfId) {
        const material = studyMaterials.get(viewPdfId);
        if (!material) {
            return;
        }
        pdfViewerTitle.textContent = `PDF Viewer: ${material.title || material.originalname}`;
        pdfViewerModal.classList.add('active');
        currentViewingFilename = material.filename;
        clearStudentCanvas();

        void renderStudentPdfIntoViewer(`${serverUrl}/download/${encodeURIComponent(material.filename)}`);

        if (socket && socket.connected) {
            socket.emit('get-pdf-annotation', { filename: currentViewingFilename });
        }
        return;
    }

    if (openId) {
        const material = studyMaterials.get(openId);
        if (!material) {
            return;
        }
        shell.openExternal(`${serverUrl}/download/${encodeURIComponent(material.filename)}?name=${encodeURIComponent(material.originalname || material.filename)}`);
        return;
    }

    if (understoodId) {
        markMaterialStatus(understoodId, 'understood');
        return;
    }

    if (helpId) {
        markMaterialStatus(helpId, 'need_help');
    }
});

function markMaterialStatus(materialId, status) {
    if (!socket || !socket.connected) {
        return;
    }

    socket.emit('material-understanding', { materialId, status });
}

function escapeHtml(value) {
    return String(value)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#039;');
}

['keydown', 'keyup', 'mousedown', 'mouseup', 'click', 'contextmenu', 'wheel', 'touchstart', 'touchmove'].forEach((eventName) => {
    document.addEventListener(eventName, (event) => {
        const target = event.target instanceof Element ? event.target : null;
        const blockedByFreeze = isScreenFrozen && !(target && target.closest('#freezeOverlay'));
        const blockedByShare = teacherScreenShareActive && !(target && target.closest('#teacherShareOverlay'));

        if (blockedByFreeze || blockedByShare) {
            event.preventDefault();
            event.stopPropagation();
        }
    }, true);
});

// File Download
async function getDownloadsDirectory() {
    try {
        const dir = await ipcRenderer.invoke('get-downloads-dir');
        if (typeof dir === 'string' && dir) return dir;
    } catch (_error) { /* fall back */ }
    return path.join(os.homedir(), 'Downloads');
}

async function downloadFile(fileInfo) {
    try {
        showNotification(`Downloading file: ${fileInfo.originalname}`);
        addLog(`Downloading: ${fileInfo.originalname}`);

        const response = await axios.get(`${serverUrl}/download/${fileInfo.filename}`, {
            responseType: 'arraybuffer'
        });

        // Save to Downloads folder
        const downloadsPath = await getDownloadsDirectory();
        try { fs.mkdirSync(downloadsPath, { recursive: true }); } catch (_error) { /* ignore */ }
        const filePath = path.join(downloadsPath, fileInfo.originalname);

        fs.writeFileSync(filePath, response.data);

        showNotification(`File saved: ${fileInfo.originalname}`);
        addLog(`File saved: ${fileInfo.originalname}`);
    } catch (error) {
        console.error('Error downloading file:', error);
        showNotification('Failed to download file');
    }
}

// ===== ENHANCED ACTIVITY TRACKING SYSTEM =====
let activityHistory = [];  // Store all activity events
let lastDetectedApp = null; // Track when app changes
let lastDetectedUrl = null;
let lastDetectedAppAt = 0;
let lastActivityTime = Date.now();
let lastKeyboardActivity = Date.now();
let lastMouseActivity = Date.now();
let activeWindowReadinessLogged = false;
let activeWindowIpc = null;
try {
    const electronBridge = require('electron');
    activeWindowIpc = electronBridge && electronBridge.ipcRenderer;
} catch (err) {
    console.warn('[Activity Track] electron.ipcRenderer not available:', err.message);
}

function normalizeApplicationName(name) {
    const value = String(name || '').trim();
    if (!value) {
        return '';
    }

    const cleaned = value.replace(/\.exe$/i, '');
    const aliases = {
        chrome: 'Google Chrome',
        msedge: 'Microsoft Edge',
        firefox: 'Mozilla Firefox',
        winword: 'Microsoft Word',
        excel: 'Microsoft Excel',
        powerpnt: 'Microsoft PowerPoint',
        explorer: 'File Explorer',
        code: 'Visual Studio Code',
        teams: 'Microsoft Teams',
        outlook: 'Microsoft Outlook',
        notepad: 'Notepad',
        calc: 'Calculator',
        labdesk: 'LabDesk',
        powershell: 'PowerShell',
        pwsh: 'PowerShell'
    };

    return aliases[cleaned.toLowerCase()] || cleaned;
}

const BROWSER_PROCESS_NAMES = new Set([
    'chrome',
    'msedge',
    'firefox',
    'brave',
    'opera',
    'vivaldi',
    'chromium'
]);

function getBrowserProcessName(activeWindowInfo) {
    const raw = activeWindowInfo?.owner?.name || activeWindowInfo?.owner?.processName || '';
    return String(raw).replace(/\.exe$/i, '').trim().toLowerCase();
}

function isBrowserForeground(activeWindowInfo) {
    return BROWSER_PROCESS_NAMES.has(getBrowserProcessName(activeWindowInfo));
}

function normalizeTrackedBrowserUrl(rawUrl) {
    const value = String(rawUrl || '').trim();
    if (!value) {
        return null;
    }

    if (/^https?:\/\//i.test(value)) {
        return value;
    }

    if (/^[a-z]+:\/\//i.test(value)) {
        return value;
    }

    if (/\s/.test(value)) {
        return null;
    }

    if (value.includes('.') || value.includes('localhost')) {
        return `https://${value}`;
    }

    return null;
}

async function getActiveWindowInfo() {
    if (!activeWindowIpc) {
        return null;
    }
    try {
        const result = await activeWindowIpc.invoke('get-active-window-info');
        if (!activeWindowReadinessLogged) {
            activeWindowReadinessLogged = true;
            console.log('[Activity Track] active-win bridge ready:', {
                available: result?.available,
                error: result?.error
            });
        }
        if (!result || !result.ok) {
            return null;
        }
        return result.info || null;
    } catch (error) {
        console.warn('[Activity Track] IPC failed:', error.message);
        return null;
    }
}

function resolveActiveWindowLabel(activeWindowInfo) {
    const candidates = [
        activeWindowInfo?.owner?.name,
        activeWindowInfo?.owner?.processName,
        activeWindowInfo?.title,
        document.title
    ];

    for (const candidate of candidates) {
        const normalized = normalizeApplicationName(candidate);
        if (normalized) {
            return normalized;
        }
    }

    return 'Unknown';
}

function isInternalStudentClientWindow(activeWindowInfo) {
    const candidateText = [
        activeWindowInfo?.owner?.name,
        activeWindowInfo?.owner?.processName,
        activeWindowInfo?.title
    ]
        .filter(Boolean)
        .join(' ')
        .toLowerCase();

    return candidateText.includes('labdesk') || candidateText.includes('student client');
}

// Listen for keyboard activity
document.addEventListener('keydown', () => {
    lastKeyboardActivity = Date.now();
    lastActivityTime = Date.now();
}, true);

// Listen for mouse activity
document.addEventListener('click', () => {
    lastMouseActivity = Date.now();
    lastActivityTime = Date.now();
}, true);

document.addEventListener('mousemove', () => {
    // Only track significant mouse movements (not every pixel)
    if (Date.now() - lastMouseActivity > 1000) {
        lastMouseActivity = Date.now();
        lastActivityTime = Date.now();
    }
}, true);

// ===== Away detection =====
// Mark the student "Away" after 5 minutes with NO system-wide input (mouse/keyboard
// across ANY app, via powerMonitor), and back to "Online" as soon as activity
// resumes. Skipped while the screen is frozen so it never overrides "Locked".
const AWAY_IDLE_SECONDS = 5 * 60; // change this to adjust the away threshold
let studentMarkedAway = false;

setInterval(async () => {
    if (!socket || !socket.connected) return;
    if (isScreenFrozen) { studentMarkedAway = false; return; }

    let idleSeconds = 0;
    try {
        idleSeconds = await ipcRenderer.invoke('get-system-idle-time');
    } catch (_) {
        return;
    }

    if (idleSeconds >= AWAY_IDLE_SECONDS && !studentMarkedAway) {
        studentMarkedAway = true;
        socket.emit('update-status', { status: 'away' });
        addLog(`Marked Away — no activity for ${Math.round(AWAY_IDLE_SECONDS / 60)} min`);
    } else if (idleSeconds < AWAY_IDLE_SECONDS && studentMarkedAway) {
        studentMarkedAway = false;
        socket.emit('update-status', { status: 'online' });
        addLog('Activity resumed — back to Online');
    }
}, 15000);

async function getActiveActivitySnapshot() {
    try {
        const activeWindowInfo = await getActiveWindowInfo();
        if (!activeWindowInfo || isInternalStudentClientWindow(activeWindowInfo)) {
            return null;
        }

        const app = resolveActiveWindowLabel(activeWindowInfo);
        let url = null;
        let windowTitle = activeWindowInfo?.title || null;

        if (isBrowserForeground(activeWindowInfo) && activeWindowIpc) {
            try {
                const urlResult = await activeWindowIpc.invoke('get-browser-address-url');
                if (urlResult && urlResult.ok) {
                    url = normalizeTrackedBrowserUrl(urlResult.url);
                    if (!windowTitle && urlResult.windowTitle) {
                        windowTitle = urlResult.windowTitle;
                    }
                }
            } catch (error) {
                console.warn('[Activity Track] Browser URL read failed:', error.message);
            }
        }

        return {
            app,
            url,
            windowTitle
        };
    } catch (error) {
        console.warn('[Activity Track] Snapshot failed:', error.message);
        return null;
    }
}

function buildActivityReadableLine(app, url, timestamp) {
    const timeLabel = timestamp.toLocaleTimeString();
    if (url) {
        return `${timeLabel} - ${app} - ${url}`;
    }
    return `${timeLabel} - ${app}`;
}

async function trackActivity() {
    if (socket && socket.connected) {
        const snapshot = await getActiveActivitySnapshot();
        if (!snapshot || !snapshot.app) {
            return;
        }

        const { app: currentApp, url: currentUrl, windowTitle } = snapshot;
        const timestamp = new Date();

        // Log change if application/URL changed or after every 30 seconds
        const timeSinceLastTrack = timestamp.getTime() - lastDetectedAppAt;
        const appChanged = currentApp !== lastDetectedApp;
        const urlChanged = (currentUrl || null) !== (lastDetectedUrl || null);

        if (appChanged || urlChanged || timeSinceLastTrack > 30000) {
            lastDetectedApp = currentApp;
            lastDetectedUrl = currentUrl || null;
            lastDetectedAppAt = timestamp.getTime();

            const activityEvent = {
                type: 'activity_change',
                app: currentApp,
                url: currentUrl || null,
                windowTitle: windowTitle || null,
                timestamp: timestamp.toISOString(),
                readable: buildActivityReadableLine(currentApp, currentUrl, timestamp)
            };

            activityHistory.push(activityEvent);

            socket.emit('activity-update', {
                activity: currentApp,
                url: currentUrl || null,
                windowTitle: windowTitle || null,
                activityType: 'activity_change',
                timestamp: timestamp.getTime(),
                history: activityHistory.slice(-20)
            });

            console.log('Activity tracked:', currentApp, currentUrl || '');
            addLog(currentUrl ? `Activity: ${currentApp} - ${currentUrl}` : `Activity: ${currentApp}`);
        }
    }
}

// Enhanced tracking every 5 seconds (faster detection)
let activityTickCount = 0;
setInterval(() => {
    activityTickCount += 1;
    // Log a status line every ~30s instead of every 5s to keep DevTools quiet.
    if (activityTickCount % 6 === 1) {
        console.log('[Activity Track] tick', {
            connected: socket?.connected,
            lastDetectedApp,
            lastDetectedUrl,
            ipcReady: !!activeWindowIpc
        });
    }
    trackActivity().catch((error) => {
        console.warn('[Activity Track] Failed:', error.message);
    });
}, 5000);

// Listen for page visibility changes (minimize/maximize detection)
document.addEventListener('visibilitychange', () => {
    if (!document.hidden) {
        trackActivity().catch((error) => {
            console.warn('[Activity Track] Failed after visibility change:', error.message);
        });
    }
});

function showNotification(message) {
    notification.textContent = message;
    notification.classList.add('show');

    setTimeout(() => {
        notification.classList.remove('show');
    }, 3000);
}

function addLog(message) {
    const timestamp = new Date().toLocaleTimeString();
    const logEntry = document.createElement('div');
    logEntry.className = 'log-entry';
    logEntry.textContent = `[${timestamp}] ${message}`;

    logEntries.insertBefore(logEntry, logEntries.firstChild);

    // Keep only last 20 entries
    while (logEntries.children.length > 20) {
        logEntries.removeChild(logEntries.lastChild);
    }
}

// ============================================================
//  ASSIGNMENTS (student side)
// ============================================================
let studentAssignmentsCache = [];
let studentAsgCurrentId = null;

function getStudentIdentity() {
    const name = ((studentNameInput && studentNameInput.value) || '').trim() || 'Student';
    return { pcName: name, studentName: name };
}

function asgDeadlineText(iso) {
    if (!iso) return 'No deadline';
    return new Date(iso).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' });
}

async function loadStudentAssignments() {
    const list = document.getElementById('studentAsgList');
    if (!list) return;
    const id = getStudentIdentity();
    try {
        const res = await fetch(`${serverUrl}/api/assignments?pcName=${encodeURIComponent(id.pcName)}`);
        const data = await res.json();
        studentAssignmentsCache = data.assignments || [];
        if (studentAssignmentsCache.length === 0) {
            list.innerHTML = '<div style="color:var(--muted);font-size:13px;text-align:center;padding:30px 0">No assignments yet.</div>';
            return;
        }
        list.innerHTML = studentAssignmentsCache.map(renderStudentAsgCard).join('');
        list.querySelectorAll('[data-submit]').forEach((b) => b.addEventListener('click', () => triggerStudentSubmit(b.dataset.submit)));
        list.querySelectorAll('[data-view-file]').forEach((b) => b.addEventListener('click', () => openStudentAsgFile(b.dataset.viewFile, b.dataset.fileName, b.dataset.fileExt)));
        list.querySelectorAll('[data-view-question]').forEach((b) => b.addEventListener('click', () => {
            const a = studentAssignmentsCache.find((x) => x.id === b.dataset.viewQuestion);
            if (a && a.questionFile) openStudentAsgFile(a.questionFile.storedName, a.questionFile.originalName, 'pdf');
        }));
    } catch (e) {
        list.innerHTML = `<div style="color:#f87171;font-size:13px;text-align:center;padding:30px 0">Could not load assignments: ${e.message}</div>`;
    }
}

function renderStudentAsgCard(a) {
    const due = a.isPastDue;
    const mine = a.mySubmission;
    const chips = (a.allowedExtensions || []).map((e) => `<span class="sasg-chip">.${e}</span>`).join(' ');

    const unlimited = (a.maxAttempts === 0 || a.maxAttempts == null);
    const noAttemptsLeft = !unlimited && a.attemptsLeft === 0;
    const attemptsInfo = unlimited
        ? 'Unlimited attempts'
        : `${a.attemptsUsed || 0}/${a.maxAttempts} attempts used${a.attemptsLeft > 0 ? ` · ${a.attemptsLeft} left` : ''}`;

    const submittedLate = mine && (mine.late || (a.deadline && mine.submittedAt
        && new Date(mine.submittedAt).getTime() > new Date(a.deadline).getTime()));
    let statusBadge;
    if (mine) statusBadge = `<span class="sasg-badge done"><i class="fa-solid fa-check"></i> Submitted${submittedLate ? ' (late)' : ''}</span>`;
    else if (due) statusBadge = '<span class="sasg-badge due"><i class="fa-solid fa-triangle-exclamation"></i> Overdue</span>';
    else statusBadge = '<span class="sasg-badge open"><i class="fa-solid fa-clock"></i> Open</span>';

    // Late submissions are allowed only if the teacher enabled it (then flagged late).
    const lateAllowed = a.allowLate !== false;
    let action;
    if (noAttemptsLeft) {
        action = '<button class="sasg-btn" disabled><i class="fa-solid fa-ban"></i> No attempts left</button>';
    } else if (due && lateAllowed) {
        action = `<button class="sasg-btn warn" data-submit="${a.id}"><i class="fa-solid fa-clock-rotate-left"></i> ${mine ? 'Resubmit late' : 'Submit late'}</button>`;
    } else if (due) {
        action = '<button class="sasg-btn" disabled><i class="fa-solid fa-lock"></i> Deadline passed</button>';
    } else {
        action = `<button class="sasg-btn" data-submit="${a.id}"><i class="fa-solid fa-upload"></i> ${mine ? 'Resubmit' : 'Submit'}</button>`;
    }
    if (a.questionFile) {
        action = `<button class="sasg-ghost-btn" data-view-question="${a.id}"><i class="fa-solid fa-file-pdf"></i> View question</button> ` + action;
    }

    let myFiles = '';
    if (mine) {
        myFiles = '<div style="margin-top:12px;border-top:1px solid rgba(255,255,255,.08);padding-top:10px">'
            + `<div style="font-size:11px;color:var(--muted);margin-bottom:4px">Your submission · ${asgDeadlineText(mine.submittedAt)}</div>`
            + (mine.files || []).map((f) => {
                const viewable = /^(pdf|doc|docx|ppt|pptx|xls|xlsx|txt|csv)$/i.test(f.ext);
                return `<div class="sasg-file-row"><i class="fa-solid fa-file" style="color:var(--muted)"></i> <span style="flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${f.originalName}</span>${viewable ? `<button class="sasg-ghost-btn" data-view-file="${f.storedName}" data-file-name="${f.originalName}" data-file-ext="${f.ext}"><i class="fa-solid fa-eye"></i> View</button>` : ''}</div>`;
            }).join('')
            + '</div>';
    }

    return `<div class="sasg-card">
        <div class="sasg-head">
            <div><div class="sasg-title">${a.title}</div>${a.description ? `<div class="sasg-desc">${a.description}</div>` : ''}</div>
            ${statusBadge}
        </div>
        <div class="sasg-meta">
            <span><i class="fa-regular fa-calendar"></i> Due: ${asgDeadlineText(a.deadline)}</span>
            <span>${chips}</span>
            ${a.allowMultiple ? '<span style="opacity:.8">multiple files allowed</span>' : ''}
            <span><i class="fa-solid fa-rotate-right"></i> ${attemptsInfo}</span>
        </div>
        <div class="sasg-actions">${action}</div>
        ${myFiles}
    </div>`;
}

function triggerStudentSubmit(assignmentId) {
    const assignment = studentAssignmentsCache.find((a) => a.id === assignmentId);
    if (!assignment) return;
    studentAsgCurrentId = assignmentId;
    const input = document.getElementById('studentAsgFileInput');
    if (!input) return;
    input.value = '';
    input.accept = (assignment.allowedExtensions || []).map((e) => '.' + e).join(',');
    input.multiple = Boolean(assignment.allowMultiple);
    input.click();
}

async function submitStudentAssignment(files) {
    const assignment = studentAssignmentsCache.find((a) => a.id === studentAsgCurrentId);
    if (!assignment || !files || files.length === 0) return;

    if (!assignment.allowMultiple && files.length > 1) {
        showNotification('Only one file is allowed for this assignment');
        return;
    }
    const allowed = assignment.allowedExtensions || [];
    for (const f of files) {
        const ext = (f.name.split('.').pop() || '').toLowerCase();
        if (!allowed.includes(ext)) {
            showNotification(`"${f.name}" is not an allowed type (${allowed.map((e) => '.' + e).join(', ')})`);
            return;
        }
    }

    const id = getStudentIdentity();
    const form = new FormData();
    Array.from(files).forEach((f) => form.append('files', f));
    form.append('pcName', id.pcName);
    form.append('studentName', id.studentName);

    showNotification('Uploading your submission…');
    try {
        const res = await fetch(`${serverUrl}/api/assignments/${studentAsgCurrentId}/submit`, { method: 'POST', body: form });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Upload failed');
        showNotification('Assignment submitted ✓');
        addLog(`Submitted assignment: ${assignment.title}`);
        loadStudentAssignments();
    } catch (e) {
        showNotification('Submit failed: ' + e.message);
    }
}

// View a submitted file in-app (reuses the student PDF viewer; Office -> PDF on server)
async function openStudentAsgFile(storedName, title, ext) {
    const viewUrl = `${serverUrl}/api/assignment-file-view/${storedName}`;
    pdfViewerTitle.textContent = `Viewer: ${title || 'Submission'}`;
    pdfViewerModal.classList.add('active');
    currentViewingFilename = null;
    clearStudentCanvas();

    const container = document.getElementById('pdfPagesContainer');
    const errEl = document.getElementById('pdfLoadError');
    if (errEl) { errEl.hidden = true; errEl.textContent = ''; }
    if (container) {
        container.innerHTML = '<div style="padding:40px;text-align:center;color:#94a3b8"><i class="fa-solid fa-spinner fa-spin" style="font-size:22px"></i><br><br>Loading preview…</div>';
    }
    try {
        if (/^(txt|csv|md|log)$/i.test(ext)) {
            const r = await fetch(viewUrl);
            if (!r.ok) throw new Error('HTTP ' + r.status);
            const text = await r.text();
            const safe = text.replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
            container.innerHTML = `<pre style="white-space:pre-wrap;word-break:break-word;padding:24px;background:#fff;color:#111;border-radius:8px;font-size:13px;line-height:1.6;max-width:900px;margin:0 auto">${safe}</pre>`;
            return;
        }
        const r = await fetch(viewUrl);
        if (!r.ok) {
            let m = 'HTTP ' + r.status;
            try { const j = await r.json(); if (j && j.error) m = j.error; } catch (_) {}
            throw new Error(m);
        }
        const blob = await r.blob();
        const objUrl = URL.createObjectURL(blob);
        await renderStudentPdfIntoViewer(objUrl);
        setTimeout(() => URL.revokeObjectURL(objUrl), 120000);
    } catch (e) {
        if (container) container.innerHTML = '';
        if (errEl) { errEl.hidden = false; errEl.textContent = 'Could not preview: ' + e.message; }
    }
}

(function wireStudentAssignments() {
    const input = document.getElementById('studentAsgFileInput');
    if (input) {
        input.addEventListener('change', (e) => {
            const files = e.target.files;
            if (files && files.length) submitStudentAssignment(files);
        });
    }
    const refreshBtn = document.getElementById('studentAsgRefreshBtn');
    if (refreshBtn) refreshBtn.addEventListener('click', loadStudentAssignments);
})();



// ============================================================
//  SHARED FOLDER (student side)
// ============================================================
let studentSharedFiles = [];

function sfpFormatSize(bytes) {
    const n = Number(bytes) || 0;
    if (n < 1024) return `${n} B`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
    if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
    return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function sfpFormatTime(value) {
    if (!value) return '';
    try {
        return new Date(value).toLocaleString([], { dateStyle: 'short', timeStyle: 'short' });
    } catch (_error) {
        return '';
    }
}

function sfpFileIcon(name) {
    const ext = (String(name || '').split('.').pop() || '').toLowerCase();
    if (ext === 'pdf') return 'fa-file-pdf';
    if (['doc', 'docx'].includes(ext)) return 'fa-file-word';
    if (['ppt', 'pptx'].includes(ext)) return 'fa-file-powerpoint';
    if (['xls', 'xlsx', 'csv'].includes(ext)) return 'fa-file-excel';
    if (['zip', 'rar', '7z', 'tar', 'gz'].includes(ext)) return 'fa-file-zipper';
    if (['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'bmp'].includes(ext)) return 'fa-file-image';
    if (['mp4', 'mov', 'avi', 'mkv', 'webm'].includes(ext)) return 'fa-file-video';
    if (['mp3', 'wav', 'ogg', 'm4a', 'flac'].includes(ext)) return 'fa-file-audio';
    if (['txt', 'md', 'rtf'].includes(ext)) return 'fa-file-lines';
    if (['cs', 'js', 'py', 'java', 'c', 'cpp', 'h', 'html', 'css', 'json'].includes(ext)) return 'fa-file-code';
    return 'fa-file';
}

async function loadStudentSharedFiles() {
    const listEl = document.getElementById('studentSharedFilesList');
    if (!listEl || !serverUrl) return;
    try {
        const response = await fetch(`${serverUrl}/api/shared-files`);
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const data = await response.json();
        studentSharedFiles = Array.isArray(data.files) ? data.files : [];
        renderStudentSharedFiles();
    } catch (error) {
        listEl.innerHTML = `<div class="sfp-empty">Could not load shared folder: ${escapeHtml(error.message)}</div>`;
    }
}

function renderStudentSharedFiles() {
    const listEl = document.getElementById('studentSharedFilesList');
    if (!listEl) return;
    if (!studentSharedFiles.length) {
        listEl.innerHTML = '<div class="sfp-empty">No files in the shared folder yet.</div>';
        return;
    }
    listEl.innerHTML = studentSharedFiles.map((file) => {
        const isStudent = file.uploadedByRole === 'student';
        const uploader = isStudent ? `Student: ${file.uploadedByName || 'Student'}` : 'Teacher';
        const originalName = file.originalName || file.storedName || 'file';
        return `
            <div class="sfp-card">
                <div class="sfp-title"><i class="fa-solid ${sfpFileIcon(originalName)}" style="margin-right:6px;color:var(--accent)"></i>${escapeHtml(file.title || originalName)}
                    <span class="sfp-badge ${isStudent ? 'student' : ''}">${escapeHtml(uploader)}</span>
                </div>
                <div class="sfp-meta">${escapeHtml(originalName)} · ${escapeHtml(sfpFormatSize(file.size))}${file.uploadedAt ? ' · ' + escapeHtml(sfpFormatTime(file.uploadedAt)) : ''}</div>
                ${file.description ? `<div class="sfp-desc">${escapeHtml(file.description)}</div>` : ''}
                <div class="student-material-actions">
                    <button class="tiny-btn open" type="button" data-shared-download="${escapeHtml(file.id)}"><i class="fa-solid fa-download"></i> Download</button>
                </div>
            </div>`;
    }).join('');
}

async function downloadStudentSharedFile(fileId) {
    const file = studentSharedFiles.find((f) => f.id === fileId);
    if (!file) return;
    try {
        showNotification(`Downloading: ${file.originalName || file.title || 'file'}`);
        const response = await axios.get(`${serverUrl}/download/${encodeURIComponent(file.storedName)}`, {
            responseType: 'arraybuffer',
            params: { name: file.originalName || file.storedName }
        });
        const downloadsPath = await getDownloadsDirectory();
        try { fs.mkdirSync(downloadsPath, { recursive: true }); } catch (_error) { /* ignore */ }
        const originalName = file.originalName || file.storedName || 'shared-file';
        let filePath = path.join(downloadsPath, originalName);
        if (fs.existsSync(filePath)) {
            const ext = path.extname(originalName);
            const stem = path.basename(originalName, ext);
            filePath = path.join(downloadsPath, `${stem}-${Date.now()}${ext}`);
        }
        fs.writeFileSync(filePath, response.data);
        showNotification(`File saved: ${path.basename(filePath)}`);
        addLog(`Shared file saved: ${filePath}`);
    } catch (error) {
        console.error('Shared file download error:', error);
        showNotification('Failed to download shared file');
    }
}

async function uploadStudentSharedFile() {
    const fileInput = document.getElementById('studentSharedFileInput');
    const titleInput = document.getElementById('studentSharedTitleInput');
    const uploadBtn = document.getElementById('studentSharedUploadBtn');
    const statusEl = document.getElementById('studentSharedUploadStatus');
    const file = fileInput && fileInput.files && fileInput.files[0];
    if (!file) {
        showNotification('Please choose a file first');
        return;
    }
    if (!serverUrl) {
        showNotification('Connect to the server first');
        return;
    }

    const formData = new FormData();
    formData.append('file', file);
    formData.append('title', ((titleInput && titleInput.value) || '').trim() || file.name);
    formData.append('uploaderRole', 'student');
    formData.append('uploaderName', ((studentNameInput && studentNameInput.value) || '').trim() || 'Student');
    formData.append('uploaderPc', ((pcNameInput && pcNameInput.value) || '').trim() || '');

    try {
        if (uploadBtn) uploadBtn.disabled = true;
        if (statusEl) statusEl.textContent = 'Uploading…';
        const response = await fetch(`${serverUrl}/api/shared-files`, { method: 'POST', body: formData });
        const result = await response.json().catch(() => ({}));
        if (!response.ok || !result.ok) throw new Error(result.error || `HTTP ${response.status}`);
        if (fileInput) fileInput.value = '';
        if (titleInput) titleInput.value = '';
        if (statusEl) statusEl.textContent = '';
        showNotification('File uploaded to the shared folder');
        addLog(`Uploaded shared file: ${file.name}`);
        await loadStudentSharedFiles();
    } catch (error) {
        if (statusEl) statusEl.textContent = '';
        showNotification(`Upload failed: ${error.message}`);
    } finally {
        if (uploadBtn) uploadBtn.disabled = false;
    }
}

(function wireStudentSharedFolder() {
    const listEl = document.getElementById('studentSharedFilesList');
    if (listEl) {
        listEl.addEventListener('click', (event) => {
            const button = event.target.closest('[data-shared-download]');
            if (button) downloadStudentSharedFile(button.getAttribute('data-shared-download'));
        });
    }
    const uploadBtn = document.getElementById('studentSharedUploadBtn');
    if (uploadBtn) uploadBtn.addEventListener('click', uploadStudentSharedFile);
    const refreshBtn = document.getElementById('studentSharedRefreshBtn');
    if (refreshBtn) refreshBtn.addEventListener('click', loadStudentSharedFiles);
})();

// ============================================================
//  TEACHER ANNOUNCEMENT POPUP (student side)
// ============================================================
const studentAnnouncementQueue = [];
const seenStudentAnnouncementIds = new Set();
let activeStudentAnnouncement = null;
let studentAnnouncementTimer = null;
let studentAnnouncementTick = null;

function clearStudentAnnouncementTimers() {
    if (studentAnnouncementTimer) {
        clearTimeout(studentAnnouncementTimer);
        studentAnnouncementTimer = null;
    }
    if (studentAnnouncementTick) {
        clearInterval(studentAnnouncementTick);
        studentAnnouncementTick = null;
    }
}

function enqueueStudentAnnouncement(announcement) {
    if (!announcement || !announcement.id) return;
    if (seenStudentAnnouncementIds.has(announcement.id)) return;
    if (announcement.expiresAt && Date.now() > Number(announcement.expiresAt)) return;
    seenStudentAnnouncementIds.add(announcement.id);
    studentAnnouncementQueue.push(announcement);
    if (!activeStudentAnnouncement) {
        showNextStudentAnnouncement();
    }
}

function showNextStudentAnnouncement() {
    clearStudentAnnouncementTimers();
    activeStudentAnnouncement = null;
    const overlay = document.getElementById('announcementOverlay');
    if (!overlay) return;

    if (studentAnnouncementQueue.length === 0) {
        overlay.classList.remove('active');
        return;
    }

    const announcement = studentAnnouncementQueue.shift();
    activeStudentAnnouncement = announcement;

    const titleEl = document.getElementById('announcementTitle');
    const messageEl = document.getElementById('announcementMessage');
    const fromEl = document.getElementById('announcementFrom');
    const countdownEl = document.getElementById('announcementCountdown');
    if (titleEl) titleEl.textContent = announcement.title || 'Announcement';
    if (messageEl) messageEl.textContent = announcement.message || '';
    if (fromEl) {
        fromEl.textContent = announcement.senderName
            ? `From ${announcement.senderName}`
            : 'From your teacher';
    }
    overlay.classList.add('active');

    const expiresAt = announcement.expiresAt ? Number(announcement.expiresAt) : 0;
    if (countdownEl) countdownEl.textContent = '';
    if (expiresAt) {
        const updateCountdown = () => {
            const left = Math.max(0, Math.ceil((expiresAt - Date.now()) / 1000));
            if (countdownEl) countdownEl.textContent = `Closes in ${left}s`;
            if (left <= 0) dismissCurrentStudentAnnouncement(false);
        };
        updateCountdown();
        studentAnnouncementTick = setInterval(updateCountdown, 500);
        studentAnnouncementTimer = setTimeout(() => {
            if (activeStudentAnnouncement && activeStudentAnnouncement.id === announcement.id) {
                dismissCurrentStudentAnnouncement(false);
            }
        }, Math.max(500, expiresAt - Date.now()) + 150);
    }
}

function dismissCurrentStudentAnnouncement(notifyServer) {
    const announcement = activeStudentAnnouncement;
    if (!announcement) return;
    clearStudentAnnouncementTimers();
    activeStudentAnnouncement = null;
    if (notifyServer && socket && socket.connected) {
        socket.emit('announcement-dismiss', { id: announcement.id });
    }
    showNextStudentAnnouncement();
}

(function wireStudentAnnouncementPopup() {
    const okBtn = document.getElementById('announcementOkBtn');
    if (okBtn) {
        okBtn.addEventListener('click', () => dismissCurrentStudentAnnouncement(true));
    }
})();


// ============================================================
//  REMOTE POWER ACTIONS (student side)
// ============================================================
let activePowerAction = null;
let powerActionTimer = null;

function getLocalMacAddresses() {
    const result = [];
    try {
        const interfaces = os.networkInterfaces();
        Object.values(interfaces).forEach((list) => {
            (list || []).forEach((entry) => {
                if (!entry || entry.internal) return;
                const mac = String(entry.mac || '').toUpperCase();
                if (!/^([0-9A-F]{2}:){5}[0-9A-F]{2}$/.test(mac) || mac === '00:00:00:00:00:00') return;
                if (!result.includes(mac)) result.push(mac);
            });
        });
    } catch (_error) { /* ignore */ }
    return result;
}

function getPowerActionTitle(action) {
    const labels = {
        shutdown: 'Shut Down',
        restart: 'Restart',
        logoff: 'Log Off'
    };
    const label = labels[action] || action;
    return window.LABDESK_t ? window.LABDESK_t(label) : label;
}

function hidePowerOverlay() {
    const overlay = document.getElementById('powerOverlay');
    if (overlay) overlay.classList.remove('active');
    if (powerActionTimer) {
        clearInterval(powerActionTimer);
        powerActionTimer = null;
    }
}

function runActivePowerAction() {
    if (!activePowerAction || activePowerAction.running) return;
    activePowerAction.running = true;
    if (powerActionTimer) {
        clearInterval(powerActionTimer);
        powerActionTimer = null;
    }
    const action = activePowerAction.action;
    if (typeof ipcRenderer.invoke === 'function') {
        ipcRenderer.invoke('execute-power-action', { action }).then((result) => {
            if (!result || !result.success) {
                const errorText = (result && result.error) || 'unknown error';
                showNotification(`Power action failed: ${errorText}`);
                addLog(`Power action failed: ${errorText}`);
                activePowerAction = null;
                hidePowerOverlay();
            } else {
                addLog(`Power action started: ${action}`);
            }
        }).catch((error) => {
            showNotification(`Power action failed: ${error.message}`);
            addLog(`Power action failed: ${error.message}`);
            activePowerAction = null;
            hidePowerOverlay();
        });
    }
}

function handleTeacherPowerAction(payload) {
    if (!payload || !['shutdown', 'restart', 'logoff'].includes(payload.action)) return;
    if (activePowerAction) return; // already counting down

    const action = payload.action;
    const delaySec = Math.max(0, Math.min(300, Number(payload.delaySec) || 0));
    activePowerAction = {
        action,
        commandId: payload.commandId || null,
        deadline: Date.now() + delaySec * 1000,
        running: false
    };

    if (socket && socket.connected) {
        socket.emit('power-action-ack', {
            commandId: payload.commandId || null,
            action,
            success: true
        });
    }

    const overlay = document.getElementById('powerOverlay');
    const titleEl = document.getElementById('powerOverlayTitle');
    const countEl = document.getElementById('powerOverlayCountdown');
    if (titleEl) titleEl.textContent = getPowerActionTitle(action);
    if (overlay) overlay.classList.add('active');

    const update = () => {
        if (!activePowerAction) return;
        const left = Math.max(0, Math.ceil((activePowerAction.deadline - Date.now()) / 1000));
        if (countEl) countEl.textContent = delaySec > 0 ? String(left) : '';
        if (left <= 0) runActivePowerAction();
    };
    update();

    if (delaySec > 0) {
        powerActionTimer = setInterval(update, 250);
    }
}

// Initialize
console.log('Student app loaded');
addLog('Application started');
