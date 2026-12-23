const express = require('express');
const http = require('http');
const socketIO = require('socket.io');
const cors = require('cors');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const Database = require('./database');
const dgram = require('dgram');

const app = express();
const server = http.createServer(app);
const io = socketIO(server, {
    cors: {
        origin: "*",
        methods: ["GET", "POST"]
    },
    pingInterval: 25000,
    pingTimeout: 90000,
    maxHttpBufferSize: 1e8 // 100 MB for large files
});

const PORT = Number(process.env.PORT) || 3001;
// Shared secret only the real Teacher app knows (set by teacher-app/main.js via env,
// persisted in the data dir). Stops any other device on the LAN from registering as a
// teacher and seizing control of student PCs.
const TEACHER_TOKEN = String(process.env.PRODESK_TEACHER_TOKEN || '');
const DATA_DIR = process.env.PRODESK_DATA_DIR || __dirname;
try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
} catch (_e) { /* ignore */ }

// Middleware
app.use(cors());
app.use(express.json());
app.use(express.static('public'));

// Create uploads directory if it doesn't exist
const uploadsDir = path.join(DATA_DIR, 'uploads');
if (!fs.existsSync(uploadsDir)) {
    fs.mkdirSync(uploadsDir, { recursive: true });
}

// Multer configuration for file uploads
const storage = multer.diskStorage({
    destination: (req, file, cb) => {
        cb(null, uploadsDir);
    },
    filename: (req, file, cb) => {
        const uniqueName = Date.now() + '-' + Math.round(Math.random() * 1E9) + path.extname(file.originalname);
        cb(null, uniqueName);
    }
});

const upload = multer({ storage: storage });

const chatAttachmentsDir = path.join(DATA_DIR, 'chat-uploads');
if (!fs.existsSync(chatAttachmentsDir)) {
    fs.mkdirSync(chatAttachmentsDir, { recursive: true });
}

const chatAttachmentStorage = multer.diskStorage({
    destination: (_req, _file, cb) => {
        cb(null, chatAttachmentsDir);
    },
    filename: (_req, file, cb) => {
        const originalExt = path.extname(file.originalname || '').toLowerCase();
        const baseName = path
            .basename(file.originalname || 'attachment', originalExt)
            .replace(/[^a-z0-9-_]+/gi, '_')
            .replace(/_+/g, '_')
            .replace(/^_+|_+$/g, '')
            .slice(0, 64) || 'attachment';

        cb(null, `${Date.now()}-${Math.round(Math.random() * 1e9)}-${baseName}${originalExt}`);
    }
});

const chatAttachmentUpload = multer({
    storage: chatAttachmentStorage,
    fileFilter: (_req, file, cb) => {
        const mimeType = String(file.mimetype || '').toLowerCase();
        if (mimeType.startsWith('image/') || mimeType.startsWith('video/') || mimeType.startsWith('audio/')) {
            cb(null, true);
            return;
        }

        cb(new Error('Only image, video, and audio files are allowed for chat attachments'));
    },
    limits: {
        fileSize: 75 * 1024 * 1024
    }
});

// Initialize database
const db = new Database();

// Store connected users
const connectedUsers = {
    teachers: new Map(),
    students: new Map()
};

// Active sessions
const activeSessions = new Map();

// Shared study materials
const sharedMaterials = new Map();

// Latest live student screen frames keyed by socket id
const studentFrameCache = new Map();

// In-memory annotation storage (linked to filename)
const materialAnnotations = new Map();
let activeExamPolicy = {
    active: false,
    blockedTargets: [],
    internetLock: false,
    usbLock: false,
    bluetoothLock: false,
    wifiTransferLock: false,
    browserAllowlist: false,
    allowedSites: [],
    startedAt: null,
    sourceTeacherId: null
};

// Per-student exam URL exceptions (socketId → {allowedUrls: []})
const perStudentExamPolicies = new Map();

// Student roster: PC name → {studentName, studentId}
let studentRoster = [];
let activeExamTimerState = {
    active: false,
    status: 'inactive',
    sessionId: null,
    totalSeconds: 0,
    remainingSeconds: 0,
    warningSent: false,
    startedAt: null,
    sourceTeacherId: null
};
let activeTeacherScreenShare = {
    active: false,
    startedAt: null,
    sourceTeacherId: null,
    sourceTeacherName: null,
    reason: null,
    lastFrame: null,
    lastFrameAt: null
};
const CHAT_HISTORY_LIMIT = 200;
let chatMessages = [];

function normalizeExamBlockedTargets(blockedTargets) {
    if (!Array.isArray(blockedTargets)) {
        return [];
    }

    const seen = new Set();
    const normalizedTargets = [];

    blockedTargets.forEach((target) => {
        const value = String(target || '').trim();
        if (!value) {
            return;
        }

        const key = value.toLowerCase();
        if (seen.has(key)) {
            return;
        }

        seen.add(key);
        normalizedTargets.push(value);
    });

    return normalizedTargets;
}

// NOTE: this is a WHITELIST — broadcastExamPolicyUpdate spreads the object returned
// here, not the raw input. Any new policy field MUST be added below or it is silently
// dropped and never reaches the students (this exact omission broke the feature once).
function normalizeExamPolicyFlags(data) {
    const allowedApps = Array.isArray(data && data.allowedApps)
        ? data.allowedApps.map(a => String(a || '').trim()).filter(Boolean)
        : [];
    // "Allow Only Listed Sites" — browser-policy allowlist. Reuses the same host
    // normalisation as the block list, but is kept in its own field so the two
    // lists never contaminate each other.
    const allowedSites = normalizeExamBlockedTargets(data && data.allowedSites);
    return {
        internetLock: Boolean(data && data.internetLock),
        usbLock: Boolean(data && data.usbLock),
        bluetoothLock: Boolean(data && data.bluetoothLock),
        wifiTransferLock: Boolean(data && data.wifiTransferLock),
        appLockdown: Boolean(data && data.appLockdown) && allowedApps.length > 0,
        allowedApps,
        // An empty allow list must NOT mean "block everything" — gate on length,
        // mirroring appLockdown.
        browserAllowlist: Boolean(data && data.browserAllowlist) && allowedSites.length > 0,
        allowedSites
    };
}

function examPolicyHasActiveFeatures(blockedTargets, flags) {
    return blockedTargets.length > 0
        || flags.internetLock
        || flags.usbLock
        || flags.bluetoothLock
        || flags.wifiTransferLock
        || flags.appLockdown
        || flags.browserAllowlist;
}

function broadcastExamPolicyClear(reason) {
    activeExamPolicy = {
        active: false,
        blockedTargets: [],
        internetLock: false,
        usbLock: false,
        bluetoothLock: false,
        wifiTransferLock: false,
        browserAllowlist: false,
        allowedSites: [],
        startedAt: null,
        sourceTeacherId: null
    };

    io.to('students').emit('exam-policy-clear', {
        active: false,
        reason: reason || 'cleared',
        timestamp: Date.now()
    });
}

function broadcastExamPolicyUpdate(blockedTargets, sourceTeacherId, flags) {
    const normalizedFlags = normalizeExamPolicyFlags(flags);

    activeExamPolicy = {
        active: true,
        blockedTargets: blockedTargets,
        ...normalizedFlags,
        startedAt: Date.now(),
        sourceTeacherId: sourceTeacherId
    };

    io.to('students').emit('exam-policy-update', activeExamPolicy);
}

// Remove any previously-registered student entries for the SAME PC (matched by pcName /
// hostname), so a reconnect — which arrives on a NEW socket.id — never leaves the same
// machine showing as 2/3/4 duplicate students on the dashboard. Reconnects happen on
// network blips, student-app restarts, and even when applying an exam policy briefly cuts
// the socket. The generic 'Unknown PC' fallback is skipped so two genuinely-unnamed
// machines are never merged into one.
function evictStalePcDuplicates(pcName, keepSocketId) {
    const key = String(pcName || '').trim().toLowerCase();
    if (!key || key === 'unknown pc') {
        return;
    }

    for (const [oldId, student] of connectedUsers.students) {
        if (oldId === keepSocketId) {
            continue;
        }
        if (String(student.pcName || '').trim().toLowerCase() !== key) {
            continue;
        }

        // Drop server-side state for the stale socket FIRST, so if we close its (possibly
        // ghost) socket below, the 'disconnect' handler finds nothing and fires no toast.
        connectedUsers.students.delete(oldId);
        studentFrameCache.delete(oldId);
        perStudentExamPolicies.delete(oldId);
        try { db.updateWorkstationStatus(oldId, 'offline', () => {}); } catch (_) {}

        // Close the stale socket if it somehow still lingers.
        try {
            const ghost = io.sockets.sockets.get(oldId);
            if (ghost) { ghost.disconnect(true); }
        } catch (_) {}

        // Silently remove the old card from every teacher dashboard. `silent` suppresses the
        // "X left" toast — this is a replacement, not a real departure.
        io.to('teachers').emit('student-disconnected', { student_id: oldId, silent: true });
    }
}

function normalizeExamTimerState(timerState, sourceTeacherId) {
    if (!timerState || typeof timerState !== 'object') {
        return null;
    }

    const remainingSeconds = Math.max(0, Number(timerState.remainingSeconds) || 0);
    const totalSeconds = Math.max(0, Number(timerState.totalSeconds) || 0);
    const status = ['running', 'paused', 'ended', 'inactive'].includes(timerState.status)
        ? timerState.status
        : 'running';

    return {
        active: Boolean(timerState.active),
        status,
        sessionId: timerState.sessionId ? String(timerState.sessionId) : null,
        totalSeconds,
        remainingSeconds,
        warningSent: Boolean(timerState.warningSent),
        startedAt: timerState.startedAt || Date.now(),
        sourceTeacherId: sourceTeacherId
    };
}

function broadcastExamTimerState(timerState, sourceTeacherId) {
    const normalizedState = normalizeExamTimerState(timerState, sourceTeacherId);
    if (!normalizedState) {
        return;
    }

    activeExamTimerState = normalizedState;
    io.to('students').emit('exam-timer-state', activeExamTimerState);
}

function broadcastExamTimerClear(reason) {
    activeExamTimerState = {
        active: false,
        status: 'inactive',
        sessionId: null,
        totalSeconds: 0,
        remainingSeconds: 0,
        warningSent: false,
        startedAt: null,
        sourceTeacherId: null
    };

    io.to('students').emit('exam-timer-clear', {
        active: false,
        reason: reason || 'cleared',
        timestamp: Date.now()
    });
}

function broadcastTeacherScreenShareState(payload, sourceTeacherId) {
    const active = Boolean(payload && payload.active);
    const teacher = sourceTeacherId ? connectedUsers.teachers.get(sourceTeacherId) : null;

    if (active) {
        console.log('Teacher screen share started:', teacher?.name || sourceTeacherId || 'unknown teacher');

        activeTeacherScreenShare = {
            active: true,
            startedAt: payload && payload.startedAt ? Number(payload.startedAt) || Date.now() : Date.now(),
            sourceTeacherId: sourceTeacherId || null,
            sourceTeacherName: teacher?.name || (payload && payload.sourceTeacherName) || null,
            reason: null,
            lastFrame: payload && payload.initialFrame ? String(payload.initialFrame) : activeTeacherScreenShare.lastFrame,
            lastFrameAt: payload && payload.initialFrame ? Date.now() : activeTeacherScreenShare.lastFrameAt
        };

        if (payload && payload.initialFrame) {
            console.log('Teacher screen share initial frame replayed to students');

            const frameMessage = {
                frame: String(payload.initialFrame),
                timestamp: activeTeacherScreenShare.lastFrameAt,
                size: payload.size || null,
                sourceTeacherId: activeTeacherScreenShare.sourceTeacherId,
                sourceTeacherName: activeTeacherScreenShare.sourceTeacherName
            };

            io.to('students').emit('teacher-screen-share-frame', frameMessage);
        }

        io.to('students').emit('teacher-screen-share-state', {
            active: true,
            startedAt: activeTeacherScreenShare.startedAt,
            sourceTeacherId: activeTeacherScreenShare.sourceTeacherId,
            sourceTeacherName: activeTeacherScreenShare.sourceTeacherName
        });
        return;
    }

    activeTeacherScreenShare = {
        active: false,
        startedAt: null,
        sourceTeacherId: null,
        sourceTeacherName: null,
        reason: payload && payload.reason ? String(payload.reason) : null,
        lastFrame: null,
        lastFrameAt: null
    };

    io.to('students').emit('teacher-screen-share-state', {
        active: false,
        reason: activeTeacherScreenShare.reason,
        stoppedAt: Date.now(),
        sourceTeacherId: sourceTeacherId || null,
        sourceTeacherName: teacher?.name || null
    });
}

function broadcastTeacherScreenShareFrame(payload, sourceTeacherId) {
    if (!payload || !payload.frame || !activeTeacherScreenShare.active) {
        return;
    }

    if (!activeTeacherScreenShare.lastFrameAt) {
        console.log('Teacher screen share frame stream started');
    }

    const teacher = sourceTeacherId ? connectedUsers.teachers.get(sourceTeacherId) : null;
    const frameMessage = {
        frame: payload.frame,
        timestamp: Date.now(),
        size: payload.size || null,
        cursor: payload.cursor || null, // normalized {x,y} of the teacher's mouse on the shared display
        sourceTeacherId: sourceTeacherId || activeTeacherScreenShare.sourceTeacherId,
        sourceTeacherName: teacher?.name || activeTeacherScreenShare.sourceTeacherName || null
    };

    activeTeacherScreenShare.lastFrame = frameMessage.frame;
    activeTeacherScreenShare.lastFrameAt = frameMessage.timestamp;

    io.to('students').emit('teacher-screen-share-frame', frameMessage);
}

function normalizeChatRecipientIds(data, senderRole) {
    if (!data || typeof data !== 'object') {
        return [];
    }

    const explicitRecipients = Array.isArray(data.recipientIds)
        ? data.recipientIds
        : [];

    if (explicitRecipients.length > 0) {
        return Array.from(new Set(explicitRecipients.map((recipientId) => String(recipientId || '').trim()).filter(Boolean)));
    }

    const target = String(data.to || '').trim();
    if (!target) {
        return [];
    }

    if (senderRole === 'teacher') {
        if (target === 'all-students' || target === 'students') {
            return Array.from(connectedUsers.students.keys());
        }
        if (target === 'all-teachers' || target === 'teachers') {
            return Array.from(connectedUsers.teachers.keys());
        }
    }

    if (senderRole === 'student') {
        if (target === 'all-teachers' || target === 'teachers' || target === 'teacher') {
            return Array.from(connectedUsers.teachers.keys());
        }
        if (target === 'all-students' || target === 'students') {
            return Array.from(connectedUsers.students.keys());
        }
    }

    return [target];
}

function getChatAttachmentKind(mimeType, originalname) {
    const safeMimeType = String(mimeType || '').toLowerCase();
    if (safeMimeType.startsWith('image/')) {
        return 'image';
    }
    if (safeMimeType.startsWith('video/')) {
        return 'video';
    }
    if (safeMimeType.startsWith('audio/')) {
        return 'audio';
    }

    const extension = path.extname(String(originalname || '')).toLowerCase();
    if (['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.svg'].includes(extension)) {
        return 'image';
    }
    if (['.mp4', '.webm', '.mov', '.mkv', '.avi', '.m4v'].includes(extension)) {
        return 'video';
    }
    if (['.mp3', '.wav', '.ogg', '.m4a', '.aac', '.webm'].includes(extension)) {
        return 'audio';
    }

    return 'file';
}

function resolveChatAttachmentPath(filename) {
    const safeFilename = path.basename(String(filename || '').trim());
    if (!safeFilename) {
        return null;
    }

    const resolvedPath = path.resolve(chatAttachmentsDir, safeFilename);
    const safeRoot = path.resolve(chatAttachmentsDir) + path.sep;

    if (resolvedPath !== path.resolve(chatAttachmentsDir) && !resolvedPath.startsWith(safeRoot)) {
        return null;
    }

    return resolvedPath;
}

function normalizeChatAttachment(rawAttachment) {
    if (!rawAttachment || typeof rawAttachment !== 'object') {
        return null;
    }

    const filename = String(rawAttachment.filename || '').trim();
    if (!filename) {
        return null;
    }

    const filePath = resolveChatAttachmentPath(filename);
    if (!filePath || !fs.existsSync(filePath)) {
        return null;
    }

    const originalname = String(rawAttachment.originalname || filename).trim() || filename;
    const mimeType = String(rawAttachment.mimeType || rawAttachment.mimetype || rawAttachment.contentType || '').trim()
        || 'application/octet-stream';

    return {
        filename,
        originalname,
        size: Math.max(0, Number(rawAttachment.size) || 0) || fs.statSync(filePath).size,
        mimeType,
        kind: String(rawAttachment.kind || getChatAttachmentKind(mimeType, originalname)),
        url: `/chat-media/${encodeURIComponent(filename)}`,
        uploadedAt: rawAttachment.uploadedAt || new Date().toISOString()
    };
}

function normalizeChatAttachments(rawAttachments) {
    if (!Array.isArray(rawAttachments)) {
        return [];
    }

    const seen = new Set();
    const normalizedAttachments = [];

    rawAttachments.forEach((rawAttachment) => {
        const normalizedAttachment = normalizeChatAttachment(rawAttachment);
        if (!normalizedAttachment) {
            return;
        }

        if (seen.has(normalizedAttachment.filename)) {
            return;
        }

        seen.add(normalizedAttachment.filename);
        normalizedAttachments.push(normalizedAttachment);
    });

    return normalizedAttachments;
}

function getChatHistoryForSocket(role, socketId) {
    if (role === 'teacher') {
        return chatMessages.slice(-CHAT_HISTORY_LIMIT);
    }

    return chatMessages.filter((message) => {
        if (message.fromId === socketId) {
            return true;
        }

        if (message.fromRole === 'teacher') {
            if (message.recipientScope === 'broadcast') {
                return true;
            }

            if (Array.isArray(message.recipientIds) && message.recipientIds.includes(socketId)) {
                return true;
            }

            return false;
        }

        return false;
    }).slice(-CHAT_HISTORY_LIMIT);
}

function emitChatMessage(chatMessage, senderSocketId) {
    const recipientIds = Array.isArray(chatMessage.recipientIds)
        ? chatMessage.recipientIds.filter((recipientId) => recipientId && recipientId !== senderSocketId)
        : [];

    recipientIds.forEach((recipientId) => {
        io.to(recipientId).emit('chat-message', {
            ...chatMessage,
            isOwnMessage: false
        });
    });

    io.to(senderSocketId).emit('chat-message', {
        ...chatMessage,
        isOwnMessage: true
    });
}

function storeChatMessage(chatMessage) {
    chatMessages.push(chatMessage);

    if (chatMessages.length > CHAT_HISTORY_LIMIT) {
        chatMessages = chatMessages.slice(-CHAT_HISTORY_LIMIT);
    }
}

function createChatMessage(socket, data) {
    const senderIsTeacher = connectedUsers.teachers.has(socket.id);
    const senderIsStudent = connectedUsers.students.has(socket.id);

    if (!senderIsTeacher && !senderIsStudent) {
        return null;
    }

    const sender = senderIsTeacher
        ? connectedUsers.teachers.get(socket.id)
        : connectedUsers.students.get(socket.id);

    const message = String(data && data.message ? data.message : '').trim();
    const attachments = normalizeChatAttachments(data && data.attachments);

    if (!message && attachments.length === 0) {
        return null;
    }

    const senderRole = senderIsTeacher ? 'teacher' : 'student';
    const chatTarget = Array.isArray(data && data.to)
        ? 'group'
        : String(data && data.to ? data.to : '').trim();
    const recipientIds = normalizeChatRecipientIds(data, senderRole);
    const recipientScope = recipientIds.length === 0
        ? 'unknown'
        : recipientIds.length === Array.from(new Set(recipientIds)).length && recipientIds.length > 1
            ? 'group'
            : recipientIds.length === 1
                ? 'direct'
                : 'group';

    return {
        id: `chat_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
        fromId: socket.id,
        fromName: sender?.name || (senderIsTeacher ? 'Teacher' : 'Student'),
        fromRole: senderRole,
        chatTarget,
        recipientIds,
        recipientScope,
        message,
        attachments,
        contentType: attachments.length > 0 ? (message ? 'mixed' : 'media') : 'text',
        type: String(data && data.type ? data.type : 'chat'),
        timestamp: Date.now()
    };
}

function getMaterialsForTeacher() {
    return Array.from(sharedMaterials.values()).map((material) => ({
        ...material,
        acknowledgements: { ...material.acknowledgements }
    }));
}

function getMaterialsForStudent(studentId) {
    return Array.from(sharedMaterials.values()).map((material) => ({
        id: material.id,
        title: material.title,
        filename: material.filename,
        originalname: material.originalname,
        fileSize: material.fileSize,
        annotation: material.annotation,
        uploadedAt: material.uploadedAt,
        uploadedBy: material.uploadedBy,
        myStatus: material.acknowledgements[studentId] || 'pending'
    }));
}

// ===== POWER HELPERS =====
const POWER_ACTIONS = new Set(['shutdown', 'restart', 'logoff']);

function normalizeMacAddress(value) {
    const hex = String(value == null ? '' : value).replace(/[^0-9a-fA-F]/g, '').toUpperCase();
    if (!/^[0-9A-F]{12}$/.test(hex)) {
        return null;
    }
    return hex.match(/.{2}/g).join(':');
}

function normalizeMacList(values) {
    const list = Array.isArray(values) ? values : (values ? [values] : []);
    const seen = new Set();
    const result = [];
    list.forEach((value) => {
        const mac = normalizeMacAddress(value);
        if (mac && !seen.has(mac)) {
            seen.add(mac);
            result.push(mac);
        }
    });
    return result;
}

function buildWakeOnLanPacket(mac) {
    const normalized = normalizeMacAddress(mac);
    if (!normalized) {
        return null;
    }
    const macBytes = Buffer.from(normalized.replace(/:/g, ''), 'hex');
    const packet = Buffer.alloc(102);
    packet.fill(0xFF, 0, 6);
    for (let i = 0; i < 16; i++) {
        macBytes.copy(packet, 6 + i * 6);
    }
    return packet;
}

function sendWakePacket(packet, port) {
    return new Promise((resolve, reject) => {
        const sock = dgram.createSocket('udp4');
        let settled = false;
        const done = (error) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            try { sock.close(); } catch (_) { /* ignore */ }
            if (error) reject(error); else resolve();
        };
        const timer = setTimeout(() => done(new Error('timeout')), 1500);
        sock.once('error', done);
        sock.bind(() => {
            try { sock.setBroadcast(true); } catch (_) { /* ignore */ }
            try {
                sock.send(packet, 0, packet.length, port, '255.255.255.255', (error) => done(error || null));
            } catch (error) {
                done(error);
            }
        });
    });
}

async function sendWakeOnLan(macs) {
    const result = { sent: [], failed: [] };
    for (const rawMac of macs) {
        const mac = normalizeMacAddress(rawMac);
        const packet = mac ? buildWakeOnLanPacket(mac) : null;
        if (!packet) {
            result.failed.push({ mac: String(rawMac || ''), error: 'Invalid MAC address' });
            continue;
        }
        try {
            await sendWakePacket(packet, 9);
            result.sent.push(mac);
            // Also send to the older port 7 for boards that only listen there.
            sendWakePacket(packet, 7).catch(() => { /* optional */ });
        } catch (error) {
            result.failed.push({ mac, error: error.message || 'send failed' });
        }
    }
    return result;
}

// ===== SHARED FOLDER (teacher + student files) =====
const sharedFolderDbPath = path.join(DATA_DIR, 'shared-folder.json');
let sharedFolderState = { files: [] };

function loadSharedFolderState() {
    try {
        if (fs.existsSync(sharedFolderDbPath)) {
            const parsed = JSON.parse(fs.readFileSync(sharedFolderDbPath, 'utf8'));
            if (parsed && Array.isArray(parsed.files)) {
                sharedFolderState = { files: parsed.files };
            }
        }
    } catch (error) {
        console.warn('[SHARED FOLDER] Could not load state:', error.message);
    }
}

function saveSharedFolderState() {
    try {
        fs.writeFileSync(sharedFolderDbPath, JSON.stringify(sharedFolderState, null, 2));
    } catch (error) {
        console.warn('[SHARED FOLDER] Could not save state:', error.message);
    }
}

function getSharedFolderList() {
    return sharedFolderState.files
        .slice()
        .sort((a, b) => new Date(b.uploadedAt || 0) - new Date(a.uploadedAt || 0));
}

function emitSharedFolderUpdate() {
    const payload = { files: getSharedFolderList() };
    io.to('students').emit('shared-folder-updated', payload);
    io.to('teachers').emit('shared-folder-updated', payload);
}

loadSharedFolderState();

// ===== ANNOUNCEMENTS (popup messages) =====
const announcementsDbPath = path.join(DATA_DIR, 'announcements.json');
const ANNOUNCEMENT_HISTORY_LIMIT = 100;
let announcementsState = { items: [] };

function loadAnnouncementsState() {
    try {
        if (fs.existsSync(announcementsDbPath)) {
            const parsed = JSON.parse(fs.readFileSync(announcementsDbPath, 'utf8'));
            if (parsed && Array.isArray(parsed.items)) {
                announcementsState = { items: parsed.items };
            }
        }
    } catch (error) {
        console.warn('[ANNOUNCEMENTS] Could not load state:', error.message);
    }
}

function saveAnnouncementsState() {
    try {
        fs.writeFileSync(announcementsDbPath, JSON.stringify(announcementsState, null, 2));
    } catch (error) {
        console.warn('[ANNOUNCEMENTS] Could not save state:', error.message);
    }
}

function isAnnouncementExpired(item) {
    return Boolean(item && item.expiresAt && Date.now() > Number(item.expiresAt));
}

function toPublicAnnouncement(item) {
    return {
        id: item.id,
        title: item.title,
        message: item.message,
        durationSec: item.durationSec,
        senderName: item.senderName,
        createdAt: item.createdAt,
        expiresAt: item.expiresAt
    };
}

function toTeacherAnnouncement(item) {
    const dismissed = item.dismissedByPc && typeof item.dismissedByPc === 'object' ? item.dismissedByPc : {};
    return {
        ...toPublicAnnouncement(item),
        scope: item.scope,
        targetIds: Array.isArray(item.targetIds) ? item.targetIds : [],
        targetCount: Array.isArray(item.targetIds) ? item.targetIds.length : null,
        readCount: Object.keys(dismissed).length,
        expired: isAnnouncementExpired(item)
    };
}

loadAnnouncementsState();

// ===== TEACHER ACTION HELPERS (shared by Socket.IO handlers and REST API) =====
function getConnectedStudentList() {
    return Array.from(connectedUsers.students.values()).map((student) => ({
        id: student.id,
        name: student.name || 'Student',
        pcName: student.pcName || 'Unknown PC',
        status: student.status || 'online',
        connectedAt: student.connectedAt || null,
        currentActivity: student.currentActivity || 'Idle',
        macAddresses: Array.isArray(student.macAddresses) ? student.macAddresses.slice() : [],
        rosterName: student.rosterName || null,
        rosterId: student.rosterId || null
    }));
}

function resolveTargetStudentIds(rawTargets) {
    if (rawTargets === 'all') {
        return Array.from(connectedUsers.students.keys());
    }
    if (Array.isArray(rawTargets)) {
        return rawTargets.filter((id) => connectedUsers.students.has(id));
    }
    return [];
}

function dispatchPowerAction(options) {
    const action = String((options && options.action) || '').toLowerCase();
    if (!POWER_ACTIONS.has(action)) {
        return { ok: false, status: 400, error: 'Invalid power action' };
    }

    const delaySec = Math.max(0, Math.min(300, Math.round(Number(options && options.delaySec) || 0)));
    const targetIds = resolveTargetStudentIds(options && options.targets);
    if (targetIds.length === 0) {
        return { ok: false, status: 400, action, error: 'No target students' };
    }

    const commandId = `pwr_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const requesterName = String((options && options.requesterName) || 'Teacher').trim().slice(0, 80) || 'Teacher';
    const payload = {
        commandId,
        action,
        delaySec,
        requesterName,
        requestedAt: Date.now()
    };
    targetIds.forEach((studentId) => {
        io.to(studentId).emit('power-action', payload);
    });

    const summary = { ...payload, count: targetIds.length };
    io.to('teachers').emit('power-action-sent', {
        ...summary,
        sourceTeacherId: (options && options.sourceId) || null,
        sourceTeacherName: requesterName
    });
    return { ok: true, ...summary, targetIds };
}

async function dispatchWakeOnLan(options) {
    const macs = new Set(normalizeMacList(options && options.macs));
    const rawTargets = options && options.targets;
    if (rawTargets === 'all') {
        connectedUsers.students.forEach((student) => {
            normalizeMacList(student.macAddresses || []).forEach((mac) => macs.add(mac));
        });
    } else if (Array.isArray(rawTargets)) {
        rawTargets.forEach((studentId) => {
            const student = connectedUsers.students.get(studentId);
            if (student) {
                normalizeMacList(student.macAddresses || []).forEach((mac) => macs.add(mac));
            }
        });
    }

    if (macs.size === 0) {
        return { ok: false, status: 400, error: 'No MAC address found', sent: [], failed: [] };
    }

    const result = await sendWakeOnLan(Array.from(macs));
    const ok = result.sent.length > 0;
    return {
        ok,
        status: ok ? 200 : 502,
        sent: result.sent,
        failed: result.failed,
        error: ok ? null : ((result.failed[0] && result.failed[0].error) || 'Could not send Wake-on-LAN packet')
    };
}

function createAnnouncement(options) {
    const opts = options || {};
    const title = String(opts.title || '').trim().slice(0, 140) || 'Announcement';
    const message = String(opts.message || '').trim().slice(0, 5000);
    if (!message) {
        return { ok: false, status: 400, error: 'Message is required' };
    }

    const durationSec = Math.max(0, Math.min(3600, Math.round(Number(opts.durationSec) || 0)));
    const rawTargets = opts.targets;
    const scope = rawTargets === 'all' ? 'all' : 'selected';
    const targetIds = scope === 'selected' ? resolveTargetStudentIds(rawTargets) : [];
    if (scope === 'selected' && targetIds.length === 0) {
        return { ok: false, status: 400, error: 'Pick at least one student' };
    }

    const now = Date.now();
    const item = {
        id: `ann_${now}_${Math.random().toString(36).slice(2, 8)}`,
        title,
        message,
        durationSec,
        scope,
        targetIds,
        senderName: String(opts.senderName || 'Teacher').trim().slice(0, 80) || 'Teacher',
        createdAt: now,
        expiresAt: durationSec > 0 ? now + durationSec * 1000 : null,
        dismissedByPc: {}
    };

    announcementsState.items.push(item);
    if (announcementsState.items.length > ANNOUNCEMENT_HISTORY_LIMIT) {
        announcementsState.items = announcementsState.items.slice(-ANNOUNCEMENT_HISTORY_LIMIT);
    }
    saveAnnouncementsState();

    const publicPayload = toPublicAnnouncement(item);
    if (scope === 'all') {
        io.to('students').emit('announcement', publicPayload);
    } else {
        targetIds.forEach((studentId) => io.to(studentId).emit('announcement', publicPayload));
    }

    const teacherPayload = toTeacherAnnouncement(item);
    io.to('teachers').emit('announcement-updated', { announcement: teacherPayload });
    return {
        ok: true,
        announcement: teacherPayload,
        recipients: scope === 'all' ? connectedUsers.students.size : targetIds.length
    };
}

// Routes
app.get('/', (req, res) => {
    res.json({
        message: 'Lab Management Server Running',
        connectedTeachers: connectedUsers.teachers.size,
        connectedStudents: connectedUsers.students.size
    });
});

// File upload endpoint
app.post('/upload', upload.single('file'), (req, res) => {
    if (!req.file) {
        return res.status(400).json({ error: 'No file uploaded' });
    }

    const fileInfo = {
        filename: req.file.filename,
        originalname: req.file.originalname,
        size: req.file.size,
        path: req.file.path,
        uploadedAt: new Date().toISOString()
    };

    res.json({ success: true, file: fileInfo });
});

app.post('/chat-attachment', (req, res) => {
    chatAttachmentUpload.single('file')(req, res, (error) => {
        if (error) {
            const message = error.code === 'LIMIT_FILE_SIZE'
                ? 'Chat attachment is too large'
                : error.message || 'Failed to upload chat attachment';

            return res.status(400).json({
                success: false,
                error: message
            });
        }

        if (!req.file) {
            return res.status(400).json({
                success: false,
                error: 'No file uploaded'
            });
        }

        const fileInfo = {
            filename: req.file.filename,
            originalname: req.file.originalname,
            size: req.file.size,
            mimeType: req.file.mimetype,
            kind: getChatAttachmentKind(req.file.mimetype, req.file.originalname),
            url: `/chat-media/${encodeURIComponent(req.file.filename)}`,
            uploadedAt: new Date().toISOString()
        };

        return res.json({
            success: true,
            file: fileInfo
        });
    });
});

app.get('/chat-media/:filename', (req, res) => {
    const filePath = resolveChatAttachmentPath(req.params.filename);

    if (!filePath || !fs.existsSync(filePath)) {
        return res.status(404).json({ error: 'File not found' });
    }

    const filename = path.basename(filePath);
    res.setHeader('Content-Disposition', `inline; filename="${filename}"`);
    return res.sendFile(filePath);
});

// Keep a download's filename clean and free of path/quote/control characters.
function sanitizeDownloadName(name) {
    const s = String(name || '').trim();
    if (!s) return '';
    return path.basename(s).replace(/[\r\n"]/g, '').replace(/[\\/:*?<>|]/g, '_');
}

// Download endpoint — distributed materials. ?name=<original> keeps the real
// filename (the stored name on disk is a unique hash).
app.get('/download/:filename', (req, res) => {
    const filename = req.params.filename;
    const filePath = path.join(uploadsDir, filename);
    const downloadName = sanitizeDownloadName(req.query.name) || filename;

    if (fs.existsSync(filePath)) {
        // If it's a PDF, we want to serve it inline so the viewer can display it
        if (filename.toLowerCase().endsWith('.pdf')) {
            res.setHeader('Content-Type', 'application/pdf');
            res.setHeader('Content-Disposition', 'inline; filename="' + downloadName + '"');
            return res.sendFile(filePath);
        }
        res.download(filePath, downloadName);
    } else {
        res.status(404).json({ error: 'File not found' });
    }
});

// ===== SHARED FOLDER REST API =====
app.get('/api/shared-files', (_req, res) => {
    res.json({ files: getSharedFolderList() });
});

app.post('/api/shared-files', upload.single('file'), (req, res) => {
    if (!req.file) {
        return res.status(400).json({ ok: false, error: 'No file uploaded' });
    }

    const role = String((req.body && req.body.uploaderRole) || 'teacher').toLowerCase() === 'student' ? 'student' : 'teacher';
    const cleanText = (value, max) => String(value == null ? '' : value).trim().slice(0, max);
    const file = {
        id: `sf_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
        title: cleanText(req.body && req.body.title, 160) || req.file.originalname,
        description: cleanText(req.body && req.body.description, 2000),
        storedName: req.file.filename,
        originalName: req.file.originalname,
        size: req.file.size,
        mimeType: req.file.mimetype || 'application/octet-stream',
        uploadedByRole: role,
        uploadedByName: cleanText(req.body && req.body.uploaderName, 80) || (role === 'teacher' ? 'Teacher' : 'Student'),
        uploadedByPc: cleanText(req.body && req.body.uploaderPc, 80),
        uploadedAt: new Date().toISOString()
    };

    sharedFolderState.files.push(file);
    saveSharedFolderState();
    emitSharedFolderUpdate();

    res.json({ ok: true, file });
});

app.get('/api/shared-files/:id/download', (req, res) => {
    const file = sharedFolderState.files.find((f) => f.id === req.params.id);
    if (!file) {
        return res.status(404).json({ error: 'File not found' });
    }
    const filePath = path.join(uploadsDir, file.storedName);
    if (!fs.existsSync(filePath)) {
        return res.status(404).json({ error: 'File not found on disk' });
    }
    return res.download(filePath, sanitizeDownloadName(file.originalName || file.storedName));
});

app.delete('/api/shared-files/:id', (req, res) => {
    const index = sharedFolderState.files.findIndex((f) => f.id === req.params.id);
    if (index === -1) {
        return res.status(404).json({ ok: false, error: 'File not found' });
    }

    const [removed] = sharedFolderState.files.splice(index, 1);
    try {
        fs.unlinkSync(path.join(uploadsDir, removed.storedName));
    } catch (_error) { /* file may already be gone */ }
    saveSharedFolderState();
    emitSharedFolderUpdate();

    res.json({ ok: true });
});

// ===== ANNOUNCEMENTS REST API =====
app.get('/api/announcements', (_req, res) => {
    const list = announcementsState.items
        .slice(-50)
        .reverse()
        .map(toTeacherAnnouncement);
    res.json({ announcements: list });
});

// ===== REST API v1 (token-protected) =====
function requireApiToken(req, res, next) {
    if (!TEACHER_TOKEN) {
        return next();
    }
    const headerToken = String(req.headers['x-prodesk-token'] || '').trim();
    const authHeader = String(req.headers.authorization || '');
    const bearer = authHeader.toLowerCase().startsWith('bearer ') ? authHeader.slice(7).trim() : '';
    if (headerToken === TEACHER_TOKEN || bearer === TEACHER_TOKEN) {
        return next();
    }
    return res.status(401).json({
        ok: false,
        error: 'Unauthorized. Send the teacher token in X-ProDesk-Token or Authorization: Bearer <token>.'
    });
}

app.get('/api/v1/health', (_req, res) => {
    res.json({ ok: true, name: 'ProDesk', apiVersion: 'v1', time: new Date().toISOString() });
});

app.get('/api/v1/status', requireApiToken, (_req, res) => {
    res.json({
        ok: true,
        connectedTeachers: connectedUsers.teachers.size,
        connectedStudents: connectedUsers.students.size,
        port: PORT,
        platform: process.platform,
        uptimeSec: Math.round(process.uptime()),
        time: new Date().toISOString()
    });
});

app.get('/api/v1/students', requireApiToken, (_req, res) => {
    res.json({ ok: true, students: getConnectedStudentList() });
});

app.get('/api/v1/announcements', requireApiToken, (_req, res) => {
    const list = announcementsState.items
        .slice(-50)
        .reverse()
        .map(toTeacherAnnouncement);
    res.json({ ok: true, announcements: list });
});

app.post('/api/v1/announcements', requireApiToken, (req, res) => {
    const body = req.body || {};
    const result = createAnnouncement({
        title: body.title,
        message: body.message,
        durationSec: body.durationSec,
        targets: body.targets != null ? body.targets : body.targetStudents,
        senderName: body.senderName || 'API'
    });
    if (!result.ok) {
        return res.status(result.status || 400).json({ ok: false, error: result.error });
    }
    return res.status(201).json({ ok: true, announcement: result.announcement, recipients: result.recipients });
});

app.post('/api/v1/power', requireApiToken, (req, res) => {
    const body = req.body || {};
    const result = dispatchPowerAction({
        action: body.action,
        delaySec: body.delaySec,
        targets: body.targets != null ? body.targets : body.targetStudents,
        requesterName: body.senderName || 'API',
        sourceId: 'api'
    });
    if (!result.ok) {
        const payload = { ok: false, error: result.error };
        if (result.action) payload.action = result.action;
        return res.status(result.status || 400).json(payload);
    }
    const { status, targetIds, ...payload } = result;
    return res.json(payload);
});

app.post('/api/v1/wake-on-lan', requireApiToken, async (req, res) => {
    const body = req.body || {};
    const result = await dispatchWakeOnLan({
        targets: body.targets != null ? body.targets : body.targetStudents,
        macs: body.macs
    });
    const { status, ...payload } = result;
    return res.status(result.ok ? 200 : (result.status || 400)).json(payload);
});

// ===== PowerPoint (.pptx/.ppt) -> PDF for the in-app slide viewer =====
// We render slides by converting to PDF (cached) and reusing the existing
// pdf.js viewer. Conversion uses Microsoft PowerPoint via COM automation
// (the teacher PC that creates the decks almost always has it), falling back
// to LibreOffice headless. Done async so the event loop / screen monitoring
// isn't blocked during the few seconds a conversion takes.
const slidesCacheDir = path.join(DATA_DIR, 'slides-cache');
const slidesConversionInFlight = new Map();

function runExecFile(file, args, options) {
    return new Promise((resolve, reject) => {
        const { execFile } = require('child_process');
        execFile(file, args, options, (error, stdout, stderr) => {
            if (error) {
                reject(error);
                return;
            }
            resolve({ stdout, stderr });
        });
    });
}

function getSofficeCandidates() {
    if (process.platform === 'win32') {
        return [
            'soffice',
            'C:\\Program Files\\LibreOffice\\program\\soffice.exe',
            'C:\\Program Files (x86)\\LibreOffice\\program\\soffice.exe'
        ];
    }
    if (process.platform === 'darwin') {
        return ['/Applications/LibreOffice.app/Contents/MacOS/soffice', 'soffice'];
    }
    return ['soffice', '/usr/bin/soffice', '/usr/lib/libreoffice/program/soffice', 'libreoffice'];
}

function createZipFromDir(srcDir, zipPath) {
    const { execFileSync } = require('child_process');
    if (process.platform === 'win32') {
        const safeZip = zipPath.replace(/'/g, "''");
        const safeSrc = path.join(srcDir, '*').replace(/'/g, "''");
        execFileSync('powershell', [
            '-NoProfile', '-Command',
            `Compress-Archive -Path '${safeSrc}' -DestinationPath '${safeZip}' -Force`
        ], { windowsHide: true });
        return;
    }
    const resolvedZip = path.resolve(zipPath);
    const entries = fs.readdirSync(srcDir).filter((name) => path.resolve(srcDir, name) !== resolvedZip);
    execFileSync('zip', ['-q', '-r', resolvedZip, ...entries], { cwd: srcDir });
}

async function convertPptxToPdf(srcPath) {
    if (!fs.existsSync(slidesCacheDir)) {
        fs.mkdirSync(slidesCacheDir, { recursive: true });
    }

    const base = path.basename(srcPath).replace(/\.(pptx|ppt)$/i, '');
    const outPdf = path.join(slidesCacheDir, `${base}.pdf`);

    // Cache: reuse if the PDF is at least as new as the source file.
    try {
        if (fs.existsSync(outPdf) && fs.statSync(outPdf).mtimeMs >= fs.statSync(srcPath).mtimeMs) {
            return outPdf;
        }
    } catch (_) { /* fall through and (re)convert */ }

    // Collapse concurrent requests for the same deck into one conversion.
    if (slidesConversionInFlight.has(outPdf)) {
        return slidesConversionInFlight.get(outPdf);
    }

    const task = (async () => {
        // Attempt 1 — Microsoft PowerPoint via COM automation (Windows only).
        if (process.platform === 'win32') {
            try {
                const psScript = [
                    "$ErrorActionPreference='Stop'",
                    `$src='${srcPath.replace(/'/g, "''")}'`,
                    `$out='${outPdf.replace(/'/g, "''")}'`,
                    '$ppt = New-Object -ComObject PowerPoint.Application',
                    'try {',
                    '  $ppt.DisplayAlerts = 1',
                    '  $pres = $ppt.Presentations.Open($src, $true, $false, $false)',
                    '  $pres.SaveAs($out, 32)',
                    '  $pres.Close()',
                    '} finally {',
                    '  $ppt.Quit()',
                    '}'
                ].join('\n');

                await runExecFile('powershell.exe', [
                    '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', psScript
                ], { windowsHide: true, timeout: 120000, maxBuffer: 4 * 1024 * 1024 });

                if (fs.existsSync(outPdf)) {
                    return outPdf;
                }
            } catch (error) {
                console.warn('[SLIDES] PowerPoint COM conversion failed:', error.message);
            }
        }

        // Attempt 2 — LibreOffice headless (Windows, macOS, Linux).
        for (const exe of getSofficeCandidates()) {
            try {
                await runExecFile(exe, [
                    '--headless', '--norestore', '--convert-to', 'pdf', '--outdir', slidesCacheDir, srcPath
                ], { windowsHide: true, timeout: 120000, maxBuffer: 4 * 1024 * 1024 });
                if (fs.existsSync(outPdf)) {
                    return outPdf;
                }
            } catch (_) { /* try next candidate */ }
        }

        throw new Error('Could not convert PowerPoint to slides. Install Microsoft PowerPoint or LibreOffice on the teacher PC.');
    })();

    slidesConversionInFlight.set(outPdf, task);
    try {
        return await task;
    } finally {
        slidesConversionInFlight.delete(outPdf);
    }
}

app.get('/api/material-slides/:filename', async (req, res) => {
    const filename = path.basename(req.params.filename || ''); // block path traversal
    if (!/\.(pptx|ppt)$/i.test(filename)) {
        return res.status(400).json({ error: 'Not a PowerPoint file' });
    }

    const srcPath = path.join(uploadsDir, filename);
    if (!fs.existsSync(srcPath)) {
        return res.status(404).json({ error: 'Slide file not found' });
    }

    try {
        const pdfPath = await convertPptxToPdf(srcPath);
        res.setHeader('Content-Type', 'application/pdf');
        res.setHeader('Content-Disposition', 'inline; filename="slides.pdf"');
        return res.sendFile(pdfPath);
    } catch (error) {
        console.error('[SLIDES] conversion error:', error.message);
        return res.status(500).json({ error: error.message });
    }
});

// ============================================================
//  ASSIGNMENTS — teacher posts assignments with a deadline,
//  students submit files (restricted types), teacher downloads
//  everything as one ZIP, and any side can preview submissions.
// ============================================================
const assignmentsDir = path.join(DATA_DIR, 'assignment-uploads');
const assignmentsDbPath = path.join(DATA_DIR, 'assignments.json');
const officePdfCacheDir = path.join(DATA_DIR, 'office-pdf-cache');
if (!fs.existsSync(assignmentsDir)) fs.mkdirSync(assignmentsDir, { recursive: true });

let assignmentsState = { assignments: [], submissions: [] };
function loadAssignments() {
    try {
        if (fs.existsSync(assignmentsDbPath)) {
            assignmentsState = JSON.parse(fs.readFileSync(assignmentsDbPath, 'utf8'));
        }
    } catch (e) { console.error('[ASSIGN] load failed:', e.message); }
    if (!assignmentsState || typeof assignmentsState !== 'object') assignmentsState = {};
    if (!Array.isArray(assignmentsState.assignments)) assignmentsState.assignments = [];
    if (!Array.isArray(assignmentsState.submissions)) assignmentsState.submissions = [];
}
function saveAssignments() {
    try { fs.writeFileSync(assignmentsDbPath, JSON.stringify(assignmentsState, null, 2)); }
    catch (e) { console.error('[ASSIGN] save failed:', e.message); }
}
loadAssignments();

function genAssignId(prefix) {
    return prefix + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
}
function normalizeExt(value) {
    return String(value || '').toLowerCase().replace(/^\./, '').trim();
}
// 0 = unlimited attempts, otherwise 1..20
function normalizeMaxAttempts(value) {
    const n = Math.floor(Number(value));
    if (!Number.isFinite(n) || n <= 0) return n === 0 ? 0 : 1;
    return Math.min(20, n);
}
function submissionsForAssignment(assignmentId) {
    return assignmentsState.submissions.filter((s) => s.assignmentId === assignmentId);
}
function decorateAssignment(a, pcName) {
    const subs = submissionsForAssignment(a.id);
    const mine = pcName ? subs.find((s) => (s.pcName || '').toLowerCase() === String(pcName).toLowerCase()) : null;
    const maxAttempts = normalizeMaxAttempts(a.maxAttempts);
    const attemptsUsed = mine ? (mine.attempts || 1) : 0;
    return {
        ...a,
        maxAttempts,
        submissionCount: subs.length,
        mySubmission: mine || null,
        attemptsUsed,
        attemptsLeft: maxAttempts === 0 ? null : Math.max(0, maxAttempts - attemptsUsed),
        isPastDue: a.deadline ? Date.now() > new Date(a.deadline).getTime() : false
    };
}

const assignmentStorage = multer.diskStorage({
    destination: (_req, _file, cb) => cb(null, assignmentsDir),
    filename: (_req, file, cb) => {
        const ext = path.extname(file.originalname || '').toLowerCase();
        const stem = path.basename(file.originalname || 'file', ext)
            .replace(/[^a-z0-9-_]+/gi, '_').replace(/_+/g, '_').slice(0, 50) || 'file';
        cb(null, `${Date.now()}-${Math.round(Math.random() * 1e9)}-${stem}${ext}`);
    }
});
const assignmentUpload = multer({ storage: assignmentStorage, limits: { fileSize: 100 * 1024 * 1024 } });

// List assignments (optionally tailored to a student via ?pcName=)
app.get('/api/assignments', (req, res) => {
    const pcName = req.query.pcName ? String(req.query.pcName) : '';
    const list = assignmentsState.assignments
        .slice()
        .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt))
        .map((a) => decorateAssignment(a, pcName));
    res.json({ assignments: list });
});

// Create an assignment (teacher)
app.post('/api/assignments', express.json(), (req, res) => {
    const body = req.body || {};
    const title = String(body.title || '').trim();
    if (!title) return res.status(400).json({ error: 'Title is required' });

    const allowedExtensions = Array.isArray(body.allowedExtensions)
        ? [...new Set(body.allowedExtensions.map(normalizeExt).filter(Boolean))]
        : [];
    if (allowedExtensions.length === 0) return res.status(400).json({ error: 'Pick at least one allowed file type' });

    const deadline = body.deadline ? new Date(body.deadline).toISOString() : null;
    // Don't allow a deadline in the past at creation (60s grace for clock skew).
    if (deadline && new Date(deadline).getTime() < Date.now() - 60000) {
        return res.status(400).json({ error: 'Deadline cannot be earlier than the current date & time' });
    }

    const assignment = {
        id: genAssignId('as_'),
        title,
        description: String(body.description || '').trim(),
        deadline,
        allowedExtensions,
        allowMultiple: Boolean(body.allowMultiple),
        allowLate: body.allowLate !== false, // default: allow late submissions
        maxAttempts: normalizeMaxAttempts(body.maxAttempts),
        questionFile: null,
        createdAt: new Date().toISOString(),
        createdBy: String(body.createdBy || 'Teacher')
    };
    assignmentsState.assignments.push(assignment);
    saveAssignments();

    io.to('students').emit('assignment-created', assignment);
    io.to('teachers').emit('assignments-changed');
    res.json({ ok: true, assignment });
});

// Attach (or replace) the question paper PDF for an assignment (teacher)
app.post('/api/assignments/:id/question', assignmentUpload.single('question'), (req, res) => {
    const assignment = assignmentsState.assignments.find((a) => a.id === req.params.id);
    const cleanup = () => { try { if (req.file) fs.unlinkSync(req.file.path); } catch (_) {} };
    if (!assignment) { cleanup(); return res.status(404).json({ error: 'Assignment not found' }); }
    if (!req.file) return res.status(400).json({ error: 'No question file' });
    if (normalizeExt(path.extname(req.file.originalname)) !== 'pdf') {
        cleanup();
        return res.status(400).json({ error: 'The question file must be a PDF' });
    }
    // Replace any previous question file.
    if (assignment.questionFile && assignment.questionFile.storedName) {
        try { fs.unlinkSync(path.join(assignmentsDir, assignment.questionFile.storedName)); } catch (_) {}
    }
    assignment.questionFile = { storedName: req.file.filename, originalName: req.file.originalname };
    saveAssignments();

    io.to('students').emit('assignment-updated', assignment);
    io.to('teachers').emit('assignments-changed');
    res.json({ ok: true, assignment });
});

// Edit an assignment — deadline (extend/shorten) and/or attempts (teacher)
app.patch('/api/assignments/:id', express.json(), (req, res) => {
    const assignment = assignmentsState.assignments.find((a) => a.id === req.params.id);
    if (!assignment) return res.status(404).json({ error: 'Assignment not found' });
    const body = req.body || {};

    if (Object.prototype.hasOwnProperty.call(body, 'deadline')) {
        const dl = body.deadline ? new Date(body.deadline).toISOString() : null;
        if (dl && new Date(dl).getTime() < Date.now() - 60000) {
            return res.status(400).json({ error: 'Deadline cannot be earlier than the current date & time' });
        }
        assignment.deadline = dl;
    }
    if (Object.prototype.hasOwnProperty.call(body, 'maxAttempts')) {
        assignment.maxAttempts = normalizeMaxAttempts(body.maxAttempts);
    }
    if (Object.prototype.hasOwnProperty.call(body, 'allowLate')) {
        assignment.allowLate = body.allowLate !== false;
    }
    if (typeof body.title === 'string' && body.title.trim()) {
        assignment.title = body.title.trim();
    }
    saveAssignments();

    io.to('students').emit('assignment-updated', assignment);
    io.to('teachers').emit('assignments-changed');
    res.json({ ok: true, assignment });
});

// Delete an assignment + its submissions/files (teacher)
app.delete('/api/assignments/:id', (req, res) => {
    const id = req.params.id;
    const idx = assignmentsState.assignments.findIndex((a) => a.id === id);
    if (idx === -1) return res.status(404).json({ error: 'Assignment not found' });

    submissionsForAssignment(id).forEach((sub) => {
        (sub.files || []).forEach((f) => {
            try { fs.unlinkSync(path.join(assignmentsDir, f.storedName)); } catch (_) { /* ignore */ }
        });
    });
    const removed = assignmentsState.assignments[idx];
    if (removed && removed.questionFile && removed.questionFile.storedName) {
        try { fs.unlinkSync(path.join(assignmentsDir, removed.questionFile.storedName)); } catch (_) { /* ignore */ }
    }
    assignmentsState.submissions = assignmentsState.submissions.filter((s) => s.assignmentId !== id);
    assignmentsState.assignments.splice(idx, 1);
    saveAssignments();

    io.to('students').emit('assignment-removed', { id });
    io.to('teachers').emit('assignments-changed');
    res.json({ ok: true });
});

// Student submits files for an assignment
app.post('/api/assignments/:id/submit', assignmentUpload.array('files', 12), (req, res) => {
    const assignment = assignmentsState.assignments.find((a) => a.id === req.params.id);
    const cleanup = () => (req.files || []).forEach((f) => { try { fs.unlinkSync(f.path); } catch (_) {} });

    if (!assignment) { cleanup(); return res.status(404).json({ error: 'Assignment not found' }); }
    // Past deadline? Allowed only when the teacher enabled late submission (then flagged late).
    const isLate = assignment.deadline ? Date.now() > new Date(assignment.deadline).getTime() : false;
    if (isLate && assignment.allowLate === false) {
        cleanup();
        return res.status(403).json({ error: 'The deadline has passed and late submissions are not allowed' });
    }

    const files = req.files || [];
    if (files.length === 0) { return res.status(400).json({ error: 'No file selected' }); }
    if (!assignment.allowMultiple && files.length > 1) {
        cleanup();
        return res.status(400).json({ error: 'Only a single file is allowed for this assignment' });
    }
    const badFile = files.find((f) => !assignment.allowedExtensions.includes(normalizeExt(path.extname(f.originalname))));
    if (badFile) {
        cleanup();
        return res.status(400).json({ error: `"${badFile.originalname}" is not an allowed file type` });
    }

    const pcName = String((req.body && req.body.pcName) || '').trim() || 'Unknown PC';
    const studentName = String((req.body && req.body.studentName) || '').trim() || pcName;

    // Enforce the attempt limit (0 = unlimited). The latest submission keeps a
    // running attempt counter; older files are replaced (latest wins).
    const priorSub = assignmentsState.submissions.find(
        (s) => s.assignmentId === assignment.id && (s.pcName || '').toLowerCase() === pcName.toLowerCase()
    );
    const priorAttempts = priorSub ? (priorSub.attempts || 1) : 0;
    const maxAttempts = normalizeMaxAttempts(assignment.maxAttempts);
    if (maxAttempts !== 0 && priorAttempts >= maxAttempts) {
        cleanup();
        return res.status(403).json({ error: `You have used all ${maxAttempts} attempt(s) for this assignment` });
    }

    if (priorSub) {
        (priorSub.files || []).forEach((f) => {
            try { fs.unlinkSync(path.join(assignmentsDir, f.storedName)); } catch (_) {}
        });
        assignmentsState.submissions = assignmentsState.submissions.filter((s) => s !== priorSub);
    }

    const submission = {
        id: genAssignId('sub_'),
        assignmentId: assignment.id,
        pcName,
        studentName,
        submittedAt: new Date().toISOString(),
        attempts: priorAttempts + 1,
        late: isLate,
        files: files.map((f) => ({
            storedName: f.filename,
            originalName: f.originalname,
            ext: normalizeExt(path.extname(f.originalname)),
            size: f.size
        }))
    };
    assignmentsState.submissions.push(submission);
    saveAssignments();

    io.to('teachers').emit('assignment-submission', {
        assignmentId: assignment.id, assignmentTitle: assignment.title, studentName, pcName
    });
    res.json({ ok: true, submission });
});

// Teacher: list submissions for an assignment
app.get('/api/assignments/:id/submissions', (req, res) => {
    const assignment = assignmentsState.assignments.find((a) => a.id === req.params.id);
    if (!assignment) return res.status(404).json({ error: 'Assignment not found' });
    const subs = submissionsForAssignment(assignment.id)
        .slice()
        .sort((a, b) => new Date(b.submittedAt) - new Date(a.submittedAt))
        .map((s) => ({
            ...s,
            onTime: assignment.deadline ? new Date(s.submittedAt).getTime() <= new Date(assignment.deadline).getTime() : true
        }));
    res.json({ assignment, submissions: subs, totalConnected: connectedUsers.students.size });
});

// Teacher: one-click ZIP of every submission (one folder per student)
app.get('/api/assignments/:id/zip', (req, res) => {
    const assignment = assignmentsState.assignments.find((a) => a.id === req.params.id);
    if (!assignment) return res.status(404).json({ error: 'Assignment not found' });

    const subs = submissionsForAssignment(assignment.id);
    if (subs.length === 0) return res.status(404).json({ error: 'No submissions yet' });

    const os = require('os');
    const { execFileSync } = require('child_process');
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'prodesk-assign-'));
    try {
        const usedFolders = new Set();
        subs.forEach((sub) => {
            // Flag late submissions right in the folder name so they stand out in the ZIP.
            const isLate = sub.late || (assignment.deadline
                && new Date(sub.submittedAt).getTime() > new Date(assignment.deadline).getTime());
            let folder = String(sub.studentName || sub.pcName || 'student').replace(/[\\/:*?"<>|]/g, '_');
            if (isLate) folder += ' (LATE)';
            let unique = folder, n = 2;
            while (usedFolders.has(unique.toLowerCase())) { unique = `${folder} (${n++})`; }
            usedFolders.add(unique.toLowerCase());
            const studentDir = path.join(tmpDir, unique);
            fs.mkdirSync(studentDir, { recursive: true });
            (sub.files || []).forEach((f) => {
                const src = path.join(assignmentsDir, f.storedName);
                if (fs.existsSync(src)) {
                    fs.copyFileSync(src, path.join(studentDir, path.basename(f.originalName).replace(/[\\/:*?"<>|]/g, '_')));
                }
            });
        });

        const safeTitle = String(assignment.title || 'assignment').replace(/[\\/:*?"<>|]/g, '_').slice(0, 60);
        const zipName = `${safeTitle}-submissions.zip`;
        const zipPath = path.join(tmpDir, zipName);
        createZipFromDir(tmpDir, zipPath);

        res.download(zipPath, zipName, () => {
            try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) {}
        });
    } catch (error) {
        try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) {}
        res.status(500).json({ error: error.message });
    }
});

// Generic Office -> PDF (doc/docx, ppt/pptx, xls/xlsx) for in-app preview.
const officeConvInFlight = new Map();
async function convertOfficeToPdf(srcPath) {
    if (!fs.existsSync(officePdfCacheDir)) fs.mkdirSync(officePdfCacheDir, { recursive: true });
    const ext = path.extname(srcPath).toLowerCase();
    const base = path.basename(srcPath, path.extname(srcPath));
    const outPdf = path.join(officePdfCacheDir, `${base}.pdf`);
    try {
        if (fs.existsSync(outPdf) && fs.statSync(outPdf).mtimeMs >= fs.statSync(srcPath).mtimeMs) return outPdf;
    } catch (_) {}
    if (officeConvInFlight.has(outPdf)) return officeConvInFlight.get(outPdf);

    const s = srcPath.replace(/'/g, "''");
    const o = outPdf.replace(/'/g, "''");
    const task = (async () => {
        let psScript = null;
        if (/\.(ppt|pptx)$/i.test(ext)) {
            psScript = `$ErrorActionPreference='Stop'\n$ppt=New-Object -ComObject PowerPoint.Application\ntry{$ppt.DisplayAlerts=1\n$p=$ppt.Presentations.Open('${s}',$true,$false,$false)\n$p.SaveAs('${o}',32)\n$p.Close()}finally{$ppt.Quit()}`;
        } else if (/\.(doc|docx|rtf|odt|txt)$/i.test(ext)) {
            psScript = `$ErrorActionPreference='Stop'\n$w=New-Object -ComObject Word.Application\ntry{$w.Visible=$false\n$d=$w.Documents.Open('${s}',$false,$true)\n$d.SaveAs2('${o}',17)\n$d.Close($false)}finally{$w.Quit()}`;
        } else if (/\.(xls|xlsx|csv)$/i.test(ext)) {
            psScript = `$ErrorActionPreference='Stop'\n$x=New-Object -ComObject Excel.Application\ntry{$x.DisplayAlerts=$false\n$wb=$x.Workbooks.Open('${s}')\n$wb.ExportAsFixedFormat(0,'${o}')\n$wb.Close($false)}finally{$x.Quit()}`;
        }
        if (psScript && process.platform === 'win32') {
            try {
                await runExecFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', psScript],
                    { windowsHide: true, timeout: 120000, maxBuffer: 4 * 1024 * 1024 });
                if (fs.existsSync(outPdf)) return outPdf;
            } catch (e) { console.warn('[OFFICE] COM convert failed:', e.message); }
        }
        for (const exe of getSofficeCandidates()) {
            try {
                await runExecFile(exe, ['--headless', '--norestore', '--convert-to', 'pdf', '--outdir', officePdfCacheDir, srcPath],
                    { windowsHide: true, timeout: 120000, maxBuffer: 4 * 1024 * 1024 });
                if (fs.existsSync(outPdf)) return outPdf;
            } catch (_) {}
        }
        throw new Error('Could not preview this file. Install Microsoft Office or LibreOffice on the teacher PC.');
    })();
    officeConvInFlight.set(outPdf, task);
    try { return await task; } finally { officeConvInFlight.delete(outPdf); }
}

// Find the human-readable original name for a stored assignment file (submission
// files OR an assignment's question PDF), so downloads keep their real names.
function findAssignmentOriginalName(storedName) {
    for (const sub of assignmentsState.submissions) {
        const f = (sub.files || []).find((x) => x.storedName === storedName);
        if (f && f.originalName) return f.originalName;
    }
    for (const a of assignmentsState.assignments) {
        if (a.questionFile && a.questionFile.storedName === storedName && a.questionFile.originalName) {
            return a.questionFile.originalName;
        }
    }
    return null;
}

// Raw download of a submitted file — serve it under its ORIGINAL name, not the stored hash.
app.get('/api/assignment-file/:storedName', (req, res) => {
    const storedName = path.basename(req.params.storedName || '');
    const filePath = path.join(assignmentsDir, storedName);
    if (!fs.existsSync(filePath)) return res.status(404).json({ error: 'File not found' });
    const originalName = findAssignmentOriginalName(storedName);
    res.download(filePath, originalName || storedName);
});

// In-app preview of a submitted file (PDF as-is; Office converted; text inline)
app.get('/api/assignment-file-view/:storedName', async (req, res) => {
    const storedName = path.basename(req.params.storedName || '');
    const filePath = path.join(assignmentsDir, storedName);
    if (!fs.existsSync(filePath)) return res.status(404).json({ error: 'File not found' });

    const ext = path.extname(storedName).toLowerCase();
    try {
        if (ext === '.pdf') {
            res.setHeader('Content-Type', 'application/pdf');
            res.setHeader('Content-Disposition', 'inline');
            return res.sendFile(filePath);
        }
        if (/\.(doc|docx|ppt|pptx|xls|xlsx|rtf|odt|csv)$/i.test(ext)) {
            const pdfPath = await convertOfficeToPdf(filePath);
            res.setHeader('Content-Type', 'application/pdf');
            res.setHeader('Content-Disposition', 'inline');
            return res.sendFile(pdfPath);
        }
        if (/\.(txt|md|log|json|js|csv)$/i.test(ext)) {
            res.setHeader('Content-Type', 'text/plain; charset=utf-8');
            return res.sendFile(filePath);
        }
        return res.status(415).json({ error: 'No in-app preview for this file type' });
    } catch (error) {
        return res.status(500).json({ error: error.message });
    }
});

// Course ZIP download — zips all materials tagged with the given course name
app.post('/api/course-zip', express.json(), (req, res) => {
    const courseName = String(req.body && req.body.courseName ? req.body.courseName : '').trim();
    const filenames = Array.isArray(req.body && req.body.filenames) ? req.body.filenames : [];

    if (!courseName && filenames.length === 0) {
        return res.status(400).json({ error: 'No course name or filenames provided' });
    }

    const { execSync } = require('child_process');
    const os = require('os');
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'prodesk-zip-'));
    const zipPath = path.join(tmpDir, `${courseName || 'course'}-files.zip`);

    try {
        // Copy requested files to tmpDir
        const copied = [];
        filenames.forEach(fname => {
            const safe = path.basename(String(fname || '').trim());
            if (!safe) return;
            const src = path.resolve(uploadsDir, safe);
            const safeRoot = path.resolve(uploadsDir) + path.sep;
            if (!src.startsWith(safeRoot)) return;
            if (!fs.existsSync(src)) return;
            fs.copyFileSync(src, path.join(tmpDir, safe));
            copied.push(safe);
        });

        if (copied.length === 0) {
            fs.rmSync(tmpDir, { recursive: true, force: true });
            return res.status(404).json({ error: 'No matching files found' });
        }

        createZipFromDir(tmpDir, zipPath);

        const safeCourse = (courseName || 'course').replace(/[^a-z0-9_-]/gi, '_');
        res.setHeader('Content-Disposition', `attachment; filename="${safeCourse}-files.zip"`);
        res.setHeader('Content-Type', 'application/zip');
        const stream = fs.createReadStream(zipPath);
        stream.pipe(res);
        stream.on('end', () => {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        });
        stream.on('error', () => {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        });
    } catch (err) {
        try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) {}
        return res.status(500).json({ error: err.message || 'Failed to create ZIP' });
    }
});

function getActivitySegmentKey(event) {
    if (!event || !event.app) {
        return null;
    }

    if (event.url) {
        return `${event.app}::${event.url}`;
    }

    return event.app;
}

function extractUrlHostname(url) {
    const value = String(url || '').trim();
    if (!value) {
        return null;
    }

    try {
        const parsed = new URL(value.includes('://') ? value : `https://${value}`);
        return parsed.hostname || null;
    } catch (_error) {
        return null;
    }
}

// Compute "from app -> to app" transitions from a student's activity history.
// Each consecutive pair of events represents one transition because the
// student client only emits an activity-update when the active window
// changes (or every 30s as a heartbeat).
function computeAppTransitions(activityHistory) {
    if (!Array.isArray(activityHistory) || activityHistory.length < 2) {
        return [];
    }

    const transitions = [];
    for (let i = 1; i < activityHistory.length; i++) {
        const prev = activityHistory[i - 1];
        const curr = activityHistory[i];

        const prevKey = getActivitySegmentKey(prev);
        const currKey = getActivitySegmentKey(curr);
        if (!prev || !curr || prevKey === currKey) {
            continue;
        }

        const prevTime = new Date(prev.timestamp).getTime();
        const currTime = new Date(curr.timestamp).getTime();

        transitions.push({
            fromApp: prev.app,
            toApp: curr.app,
            fromUrl: prev.url || null,
            toUrl: curr.url || null,
            transitionAt: curr.timestamp,
            durationMs: Math.max(0, currTime - prevTime)
        });
    }

    return transitions;
}

// Collapse repeated activity heartbeats for the same app into one continuous
// session segment. Returns ordered [{app, startedAt, endedAt, durationMs}].
// The final (still-active) segment ends at "now" so its duration grows live.
function computeAppSegments(activityHistory, nowMs = Date.now()) {
    if (!Array.isArray(activityHistory) || activityHistory.length === 0) {
        return [];
    }

    const segments = [];
    let currentKey = null;
    let currentApp = null;
    let currentUrl = null;
    let segmentStart = null;

    for (const event of activityHistory) {
        if (!event || !event.app) continue;
        const eventTime = new Date(event.timestamp).getTime();
        if (Number.isNaN(eventTime)) continue;

        const eventKey = getActivitySegmentKey(event);
        if (eventKey !== currentKey) {
            if (currentKey !== null && segmentStart !== null) {
                segments.push({
                    app: currentApp,
                    url: currentUrl,
                    startedAt: new Date(segmentStart).toISOString(),
                    endedAt: new Date(eventTime).toISOString(),
                    durationMs: Math.max(0, eventTime - segmentStart)
                });
            }
            currentKey = eventKey;
            currentApp = event.app;
            currentUrl = event.url || null;
            segmentStart = eventTime;
        }
    }

    if (currentKey !== null && segmentStart !== null) {
        segments.push({
            app: currentApp,
            url: currentUrl,
            startedAt: new Date(segmentStart).toISOString(),
            endedAt: new Date(nowMs).toISOString(),
            durationMs: Math.max(0, nowMs - segmentStart),
            ongoing: true
        });
    }

    return segments;
}

function computeBrowserSiteSummary(activityHistory, nowMs = Date.now()) {
    const urlEvents = (activityHistory || []).filter((event) => event && event.app && event.url);
    if (urlEvents.length === 0) {
        return {
            sites: [],
            totalMs: 0,
            currentUrl: null,
            currentUrlSince: null
        };
    }

    const segments = [];
    let currentUrl = null;
    let currentApp = null;
    let segmentStart = null;

    for (const event of urlEvents) {
        const eventTime = new Date(event.timestamp).getTime();
        if (Number.isNaN(eventTime)) {
            continue;
        }

        if (event.url !== currentUrl || event.app !== currentApp) {
            if (currentUrl !== null && segmentStart !== null) {
                segments.push({
                    app: currentApp,
                    url: currentUrl,
                    host: extractUrlHostname(currentUrl),
                    startedAt: new Date(segmentStart).toISOString(),
                    endedAt: new Date(eventTime).toISOString(),
                    durationMs: Math.max(0, eventTime - segmentStart)
                });
            }
            currentUrl = event.url;
            currentApp = event.app;
            segmentStart = eventTime;
        }
    }

    if (currentUrl !== null && segmentStart !== null) {
        segments.push({
            app: currentApp,
            url: currentUrl,
            host: extractUrlHostname(currentUrl),
            startedAt: new Date(segmentStart).toISOString(),
            endedAt: new Date(nowMs).toISOString(),
            durationMs: Math.max(0, nowMs - segmentStart),
            ongoing: true
        });
    }

    const usage = new Map();
    let totalMs = 0;

    for (const seg of segments) {
        const key = `${seg.app}::${seg.url}`;
        const existing = usage.get(key) || {
            app: seg.app,
            url: seg.url,
            host: seg.host,
            totalMs: 0,
            sessions: 0
        };
        existing.totalMs += seg.durationMs;
        existing.sessions += 1;
        usage.set(key, existing);
        totalMs += seg.durationMs;
    }

    const sites = Array.from(usage.values())
        .map((entry) => ({
            ...entry,
            sharePct: totalMs > 0 ? (entry.totalMs / totalMs) * 100 : 0
        }))
        .sort((a, b) => b.totalMs - a.totalMs);

    const lastSegment = segments[segments.length - 1];

    return {
        sites,
        totalMs,
        currentUrl: lastSegment ? lastSegment.url : null,
        currentUrlSince: lastSegment ? lastSegment.startedAt : null,
        currentApp: lastSegment ? lastSegment.app : null,
        segments
    };
}

// Roll a student's activity history into per-app usage totals.
// Returns { apps: [{app, totalMs, sessions}], totalMs, currentApp, currentAppSince, firstSeenAt }.
function computeAppUsageSummary(activityHistory, nowMs = Date.now()) {
    const segments = computeAppSegments(activityHistory, nowMs);

    if (segments.length === 0) {
        return {
            apps: [],
            totalMs: 0,
            currentApp: null,
            currentAppSince: null,
            firstSeenAt: null,
            segments: []
        };
    }

    const usage = new Map();
    const sessions = new Map();
    let totalMs = 0;

    for (const seg of segments) {
        usage.set(seg.app, (usage.get(seg.app) || 0) + seg.durationMs);
        sessions.set(seg.app, (sessions.get(seg.app) || 0) + 1);
        totalMs += seg.durationMs;
    }

    const apps = Array.from(usage.entries())
        .map(([app, totalAppMs]) => ({
            app,
            totalMs: totalAppMs,
            sessions: sessions.get(app) || 0,
            sharePct: totalMs > 0 ? (totalAppMs / totalMs) * 100 : 0
        }))
        .sort((a, b) => b.totalMs - a.totalMs);

    const lastSegment = segments[segments.length - 1];

    return {
        apps,
        totalMs,
        currentApp: lastSegment.app,
        currentAppSince: lastSegment.startedAt,
        firstSeenAt: segments[0].startedAt,
        segments
    };
}

function escapeCsvCell(value) {
    const text = String(value == null ? '' : value);
    return `"${text.replace(/"/g, '""')}"`;
}

// Activity Report endpoint - single student
app.get('/api/activity-report/:studentId', (req, res) => {
    const studentId = req.params.studentId;
    const student = connectedUsers.students.get(studentId);

    if (!student) {
        return res.status(404).json({ error: 'Student not found' });
    }

    const activityHistory = student.activityHistory || [];
    const now = Date.now();
    const transitions = computeAppTransitions(activityHistory);
    const summary = computeAppUsageSummary(activityHistory, now);
    const browserSummary = computeBrowserSiteSummary(activityHistory, now);

    res.json({
        studentId: studentId,
        studentName: student.name,
        pcName: student.pcName,
        connectedAt: student.connectedAt,
        activityHistory,
        transitions,
        summary,
        browserSummary,
        segments: summary.segments,
        totalActivities: activityHistory.length,
        totalTransitions: transitions.length,
        serverTime: new Date(now).toISOString()
    });
});

// Aggregated activity report across all connected students
app.get('/api/activity-report', (_req, res) => {
    const summaries = [];
    const allTransitions = [];
    const now = Date.now();

    connectedUsers.students.forEach((student) => {
        const history = student.activityHistory || [];
        const transitions = computeAppTransitions(history);
        const summary = computeAppUsageSummary(history, now);
        const browserSummary = computeBrowserSiteSummary(history, now);

        summaries.push({
            studentId: student.id,
            studentName: student.name,
            pcName: student.pcName,
            connectedAt: student.connectedAt,
            totalActivities: history.length,
            totalTransitions: transitions.length,
            summary,
            browserSummary
        });

        transitions.forEach((transition) => {
            allTransitions.push({
                studentId: student.id,
                studentName: student.name,
                pcName: student.pcName,
                ...transition
            });
        });
    });

    allTransitions.sort((a, b) =>
        new Date(b.transitionAt).getTime() - new Date(a.transitionAt).getTime()
    );

    res.json({
        students: summaries,
        transitions: allTransitions,
        totalStudents: summaries.length,
        totalTransitions: allTransitions.length,
        serverTime: new Date(now).toISOString()
    });
});

// Export Activity Report as CSV - single student transitions
app.get('/api/activity-report/:studentId/export/csv', (req, res) => {
    const studentId = req.params.studentId;
    const student = connectedUsers.students.get(studentId);

    if (!student) {
        return res.status(404).json({ error: 'Student not found' });
    }

    const transitions = computeAppTransitions(student.activityHistory || []);

    let csv = 'Time,From App,To App,Duration In From App (s)\n';
    transitions.forEach((t) => {
        const time = new Date(t.transitionAt).toLocaleString();
        const seconds = Math.round(t.durationMs / 1000);
        csv += [
            escapeCsvCell(time),
            escapeCsvCell(t.fromApp),
            escapeCsvCell(t.toApp),
            seconds
        ].join(',') + '\n';
    });

    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition',
        `attachment; filename="activity_${student.name}_${new Date().toISOString().slice(0, 10)}.csv"`);
    res.send(csv);
});

// Export aggregated activity report (all students) as CSV
app.get('/api/activity-report/export/csv', (_req, res) => {
    const allTransitions = [];

    connectedUsers.students.forEach((student) => {
        const transitions = computeAppTransitions(student.activityHistory || []);
        transitions.forEach((transition) => {
            allTransitions.push({
                studentName: student.name,
                pcName: student.pcName,
                ...transition
            });
        });
    });

    allTransitions.sort((a, b) =>
        new Date(b.transitionAt).getTime() - new Date(a.transitionAt).getTime()
    );

    let csv = 'Student,PC,Time,From App,To App,Duration In From App (s)\n';
    allTransitions.forEach((t) => {
        const time = new Date(t.transitionAt).toLocaleString();
        const seconds = Math.round(t.durationMs / 1000);
        csv += [
            escapeCsvCell(t.studentName),
            escapeCsvCell(t.pcName),
            escapeCsvCell(time),
            escapeCsvCell(t.fromApp),
            escapeCsvCell(t.toApp),
            seconds
        ].join(',') + '\n';
    });

    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition',
        `attachment; filename="activity_all_students_${new Date().toISOString().slice(0, 10)}.csv"`);
    res.send(csv);
});

// Socket.IO connection handling
// ===== AUTH =====
// TEACHER_TOKEN is defined near the top of this file.

// Teacher-only events. A socket that hasn't authenticated as a teacher cannot invoke
// them — so an attacker can't skip register-teacher and emit remote-control directly.
const TEACHER_ONLY_EVENTS = new Set([
    'remote-control', 'set-input-lock', 'freeze-student', 'unfreeze-student',
    'teacher-screen-share-state', 'teacher-screen-share-frame',
    'distribute-file', 'create-material', 'get-materials',
    'set-student-roster', 'request-student-screen', 'set-capture-profile',
    'student-recording-mode', 'exam-policy-start', 'exam-policy-stop',
    'exam-policy-per-student', 'exam-timer-state', 'exam-timer-clear',
    'get-all-workstations', 'get-students',
    'pdf-annotation', 'pdf-draw-point', 'pdf-draw-end', 'pdf-draw-clear',
    'send-shared-file', 'announcement-send', 'get-announcements',
    'power-action', 'wake-on-lan'
]);

io.on('connection', (socket) => {
    console.log('New client connected:', socket.id);

    // Gate every teacher-only event behind a registered-teacher check (single place,
    // so we can't forget one handler). Non-teachers' attempts are silently dropped.
    socket.use((packet, next) => {
        const event = packet && packet[0];
        if (TEACHER_ONLY_EVENTS.has(event) && !connectedUsers.teachers.has(socket.id)) {
            return; // unauthorized — drop
        }
        next();
    });

    // Register as teacher (requires the shared token when one is configured).
    socket.on('register-teacher', (data) => {
        if (TEACHER_TOKEN && String(data && data.token) !== TEACHER_TOKEN) {
            console.warn('[AUTH] register-teacher rejected (bad/missing token) from', socket.id);
            socket.emit('teacher-auth-failed', { reason: 'invalid-token' });
            return;
        }

        const teacherInfo = {
            id: socket.id,
            name: data.name || 'Teacher',
            role: 'teacher',
            connectedAt: new Date().toISOString()
        };

        connectedUsers.teachers.set(socket.id, teacherInfo);
        socket.join('teachers');

        console.log('Teacher registered:', teacherInfo.name);

        // Send current students list
        const studentsList = Array.from(connectedUsers.students.values());
        socket.emit('students-list', studentsList);
        socket.emit('materials-list', getMaterialsForTeacher());
        socket.emit('student-roster', { roster: studentRoster });

        studentFrameCache.forEach((frameState, studentId) => {
            if (!frameState || !frameState.frame) {
                return;
            }

            socket.emit('student-screen', {
                studentId,
                frame: frameState.frame,
                timestamp: frameState.timestamp,
                size: frameState.size || null
            });
        });

        if (activeExamPolicy.active) {
            socket.emit('exam-policy-update', activeExamPolicy);
        }
        if (activeExamTimerState.active) {
            socket.emit('exam-timer-state', activeExamTimerState);
        }

        // Notify all teachers
        io.to('teachers').emit('teacher-joined', teacherInfo);
        socket.emit('teacher-register-ack', teacherInfo);
        socket.emit('chat-history', getChatHistoryForSocket('teacher', socket.id));
        socket.emit('shared-folder-updated', { files: getSharedFolderList() });
        socket.emit('announcements-list', announcementsState.items.slice(-50).reverse().map(toTeacherAnnouncement));
    });

    // Register as student and create workstation record
    socket.on('register-student', (data) => {
        const rosterEntry = studentRoster.find(r =>
            r.pcName && (data.pcName || '').toLowerCase().trim() === r.pcName.toLowerCase().trim()
        );

        const studentInfo = {
            id: socket.id,
            name: data.name || 'Student',
            pcName: data.pcName || 'Unknown PC',
            connectedAt: new Date().toISOString(),
            currentActivity: 'Idle',
            status: 'online',
            macAddresses: normalizeMacList(data && (data.macAddresses || data.macs)),
            rosterName: rosterEntry ? rosterEntry.studentName : null,
            rosterId: rosterEntry ? rosterEntry.studentId : null
        };

        // Evict any stale duplicate of THIS PC (old socket from a previous connection)
        // before adding the fresh entry, so the same machine never appears more than once.
        evictStalePcDuplicates(studentInfo.pcName, socket.id);

        connectedUsers.students.set(socket.id, studentInfo);
        socket.join('students');

        console.log('Student registered:', studentInfo.name);

        // Create or update workstation record in database
        db.updateOrCreateWorkstation(
            socket.id,
            data.name || 'Student',
            data.pcName || 'Unknown PC',
            (err) => {
                if (err) console.error('Error creating workstation:', err);
            }
        );

        socket.emit('chat-history', getChatHistoryForSocket('student', socket.id));
        // Notify all teachers about new student
        io.to('teachers').emit('student-connected', {
            student_id: socket.id,
            student_name: data.name || 'Student',
            workstation_id: data.pcName || 'Unknown PC',
            status: 'online',
            current_app: null,
            connected_at: new Date().toISOString(),
            rosterName: studentInfo.rosterName || null,
            rosterId: studentInfo.rosterId || null,
            mac_addresses: studentInfo.macAddresses || []
        });

        socket.emit('materials-list', getMaterialsForStudent(socket.id));
        socket.emit('shared-folder-updated', { files: getSharedFolderList() });

        const studentPcKey = String(studentInfo.pcName || studentInfo.name || '').trim().toLowerCase();
        const activeAnnouncements = announcementsState.items
            .filter((item) => !isAnnouncementExpired(item)
                && (item.scope === 'all' || (Array.isArray(item.targetIds) && item.targetIds.includes(socket.id)))
                && !(item.dismissedByPc && item.dismissedByPc[studentPcKey]))
            .map(toPublicAnnouncement);
        if (activeAnnouncements.length > 0) {
            socket.emit('announcements-active', activeAnnouncements);
        }

        if (activeExamPolicy.active) {
            socket.emit('exam-policy-update', activeExamPolicy);
        }
        if (activeExamTimerState.active) {
            socket.emit('exam-timer-state', activeExamTimerState);
        }
        if (perStudentExamPolicies.has(socket.id)) {
            socket.emit('exam-policy-per-student', {
                ...perStudentExamPolicies.get(socket.id),
                timestamp: Date.now()
            });
        }
        if (activeTeacherScreenShare.active) {
            socket.emit('teacher-screen-share-state', {
                active: true,
                startedAt: activeTeacherScreenShare.startedAt,
                sourceTeacherId: activeTeacherScreenShare.sourceTeacherId,
                sourceTeacherName: activeTeacherScreenShare.sourceTeacherName
            });

            if (activeTeacherScreenShare.lastFrame) {
                socket.emit('teacher-screen-share-frame', {
                    frame: activeTeacherScreenShare.lastFrame,
                    timestamp: activeTeacherScreenShare.lastFrameAt || Date.now(),
                    sourceTeacherId: activeTeacherScreenShare.sourceTeacherId,
                    sourceTeacherName: activeTeacherScreenShare.sourceTeacherName
                });
            }
        }
    });

    // Get all workstations
    socket.on('get-all-workstations', () => {
        const liveWorkstations = Array.from(connectedUsers.students.values()).map((student) => ({
            student_id: student.id,
            student_name: student.name,
            workstation_id: student.pcName,
            status: student.status || 'online',
            current_app: student.currentActivity || null,
            connected_at: student.connectedAt
        }));

        socket.emit('all-workstations', liveWorkstations);
    });

    // Update student status
    socket.on('update-status', (data) => {
        const { status } = data;
        const studentId = socket.id;

        // Update database
        db.updateWorkstationStatus(studentId, status, (err) => {
            if (err) console.error('Error updating status:', err);
        });

        // Update in-memory data
        const student = connectedUsers.students.get(studentId);
        if (student) {
            student.status = status;
        }

        // Notify all teachers
        io.to('teachers').emit('student-status-changed', {
            student_id: studentId,
            status: status,
            timestamp: Date.now()
        });
    });

    // Update student current app
    socket.on('update-app', (data) => {
        const { app } = data;
        const studentId = socket.id;

        // Update database
        db.updateWorkstationApp(studentId, app, (err) => {
            if (err) console.error('Error updating app:', err);
        });

        // Update in-memory data
        const student = connectedUsers.students.get(studentId);
        if (student) {
            student.currentActivity = app;
        }

        // Notify all teachers
        io.to('teachers').emit('student-app-changed', {
            student_id: studentId,
            app: app,
            timestamp: Date.now()
        });
    });

    // Screen sharing
    socket.on('screen-frame', (data) => {
        if (!data || !data.frame) {
            return;
        }

        console.log('Student frame received:', socket.id, data.size || 'unknown size');

        studentFrameCache.set(socket.id, {
            frame: data.frame,
            timestamp: Date.now(),
            size: data.size || null,
            w: Number(data.w) || null
        });

        // Forward screen frame to all teachers. `w` (capture width) lets the teacher
        // distinguish a sharp 'detail' frame from a soft 'thumb' frame during preview warm-up.
        io.to('teachers').emit('student-screen', {
            studentId: socket.id,
            frame: data.frame,
            timestamp: Date.now(),
            size: data.size || null,
            w: Number(data.w) || null
        });
    });

    socket.on('request-student-screen', (data) => {
        if (!connectedUsers.teachers.has(socket.id)) {
            return;
        }

        const studentId = String(data && data.studentId ? data.studentId : '').trim();
        if (!studentId || !connectedUsers.students.has(studentId)) {
            return;
        }

        console.log('Teacher requested student frame:', socket.id, '->', studentId);

        io.to(studentId).emit('request-student-screen', {
            teacherId: socket.id,
            timestamp: Date.now()
        });
    });

    // Two-tier streaming: relay a capture-profile change to a specific student.
    socket.on('set-capture-profile', (data) => {
        if (!connectedUsers.teachers.has(socket.id)) {
            return;
        }
        const studentId = String(data && data.studentId ? data.studentId : '').trim();
        const profile = String(data && data.profile ? data.profile : '').trim();
        if (!studentId || !connectedUsers.students.has(studentId) || !profile) {
            return;
        }
        io.to(studentId).emit('set-capture-profile', {
            profile,
            requestedBy: socket.id,
            timestamp: Date.now()
        });
    });

    socket.on('student-recording-mode', (data) => {
        if (!connectedUsers.teachers.has(socket.id)) {
            return;
        }

        const studentId = String(data && data.studentId ? data.studentId : '').trim();
        if (!studentId || !connectedUsers.students.has(studentId)) {
            return;
        }

        const fps = Math.min(30, Math.max(5, Number(data && data.fps) || 15));

        io.to(studentId).emit('capture-recording-mode', {
            active: Boolean(data && data.active),
            fps,
            requestedBy: socket.id,
            timestamp: Date.now()
        });
    });

    // WebRTC Signaling
    socket.on('webrtc-signal', (data) => {
        const { targetId, signal } = data;
        io.to(targetId).emit('webrtc-signal', {
            fromId: socket.id,
            signal: signal
        });
    });

    // Activity tracking
    socket.on('activity-update', (data) => {
        const student = connectedUsers.students.get(socket.id);
        if (student) {
            student.currentActivity = data.activity;
            student.url = data.url;

            // Initialize activity history if not exists
            if (!student.activityHistory) {
                student.activityHistory = [];
            }

            const readableUrl = data.url ? ` - ${data.url}` : '';
            const activityEvent = {
                type: data.activityType || 'activity',
                app: data.activity,
                url: data.url || null,
                windowTitle: data.windowTitle || null,
                timestamp: new Date(data.timestamp).toISOString(),
                readable: new Date(data.timestamp).toLocaleTimeString() + ' - ' + data.activity + readableUrl
            };

            student.activityHistory.push(activityEvent);

            // Keep only last 1000 events to avoid memory issues
            // (5s heartbeat × 1000 ≈ 80 minutes of class activity)
            if (student.activityHistory.length > 1000) {
                student.activityHistory.shift();
            }

            // Notify teachers with activity update
            io.to('teachers').emit('student-activity', {
                studentId: socket.id,
                studentName: student.name,
                activity: data.activity,
                url: data.url,
                timestamp: Date.now(),
                activityType: data.activityType,
                activityHistory: student.activityHistory
            });
        }
    });

    // Remote control commands from teacher
    socket.on('remote-control', (data) => {
        const { studentId, command, params } = data;

        // Forward control command to specific student
        io.to(studentId).emit('execute-command', {
            command: command,
            params: params,
            fromTeacher: socket.id
        });
    });

    // Teacher took / released control of a student — tell that student to
    // pause/resume its own physical mouse & keyboard.
    socket.on('set-input-lock', (data) => {
        const { studentId, locked } = data || {};
        if (!studentId) {
            return;
        }
        io.to(studentId).emit('input-lock', {
            locked: Boolean(locked),
            fromTeacher: socket.id
        });
    });

    socket.on('exam-policy-start', (data) => {
        if (!connectedUsers.teachers.has(socket.id)) {
            return;
        }

        const blockedTargets = normalizeExamBlockedTargets(data && data.blockedTargets);
        const flags = normalizeExamPolicyFlags(data);

        if (!examPolicyHasActiveFeatures(blockedTargets, flags)) {
            broadcastExamPolicyClear('empty-policy');
            return;
        }

        broadcastExamPolicyUpdate(blockedTargets, socket.id, flags);
    });

    socket.on('exam-policy-stop', () => {
        if (!connectedUsers.teachers.has(socket.id)) {
            return;
        }

        broadcastExamPolicyClear('teacher-request');
    });

    // Per-student exam URL exception
    socket.on('exam-policy-per-student', (data) => {
        if (!connectedUsers.teachers.has(socket.id)) {
            return;
        }

        const studentId = String(data && data.studentId ? data.studentId : '').trim();
        if (!studentId || !connectedUsers.students.has(studentId)) {
            return;
        }

        const allowedUrls = Array.isArray(data && data.allowedUrls)
            ? data.allowedUrls.map(u => String(u || '').trim()).filter(Boolean)
            : [];

        perStudentExamPolicies.set(studentId, { allowedUrls });
        io.to(studentId).emit('exam-policy-per-student', {
            allowedUrls,
            timestamp: Date.now()
        });
    });

    // Student roster management
    socket.on('set-student-roster', (data) => {
        if (!connectedUsers.teachers.has(socket.id)) {
            return;
        }

        const roster = Array.isArray(data && data.roster) ? data.roster : [];
        studentRoster = roster.map(entry => ({
            pcName: String(entry && entry.pcName ? entry.pcName : '').trim(),
            studentName: String(entry && entry.studentName ? entry.studentName : '').trim(),
            studentId: String(entry && entry.studentId ? entry.studentId : '').trim()
        })).filter(e => e.pcName);

        // Re-label already connected students from the updated roster
        connectedUsers.students.forEach((student, socketId) => {
            const match = studentRoster.find(r =>
                r.pcName && student.pcName.toLowerCase().trim() === r.pcName.toLowerCase().trim()
            );
            student.rosterName = match ? match.studentName : null;
            student.rosterId = match ? match.studentId : null;
        });

        io.to('teachers').emit('student-roster-updated', { roster: studentRoster });
    });

    socket.on('exam-policy-ack', (data) => {
        if (!connectedUsers.students.has(socket.id)) {
            return;
        }

        const student = connectedUsers.students.get(socket.id);
        io.to('teachers').emit('exam-policy-ack', {
            studentId: socket.id,
            studentName: student?.name || 'Student',
            ...data
        });
    });

    socket.on('exam-timer-state', (data) => {
        if (!connectedUsers.teachers.has(socket.id)) {
            return;
        }

        broadcastExamTimerState(data, socket.id);
    });

    socket.on('exam-timer-clear', () => {
        if (!connectedUsers.teachers.has(socket.id)) {
            return;
        }

        broadcastExamTimerClear('teacher-request');
    });

    socket.on('teacher-screen-share-state', (data) => {
        const isRegisteredTeacher = connectedUsers.teachers.has(socket.id);
        console.log(
            `[SCREEN SHARE] teacher-screen-share-state from ${socket.id} ` +
            `(registeredTeacher=${isRegisteredTeacher}, active=${Boolean(data && data.active)})`
        );

        if (!isRegisteredTeacher) {
            return;
        }

        broadcastTeacherScreenShareState(data, socket.id);
    });

    socket.on('teacher-screen-share-frame', (data) => {
        if (!connectedUsers.teachers.has(socket.id)) {
            return;
        }

        broadcastTeacherScreenShareFrame(data, socket.id);
    });

    socket.on('freeze-student', (data) => {
        const { studentId } = data;
        if (!studentId) {
            return;
        }

        io.to(studentId).emit('freeze-screen', {
            byTeacher: socket.id,
            timestamp: Date.now()
        });

        db.updateWorkstationStatus(studentId, 'locked', (err) => {
            if (err) {
                console.error('Error updating freeze status:', err);
            }
        });

        const student = connectedUsers.students.get(studentId);
        if (student) {
            student.status = 'locked';
        }

        io.to('teachers').emit('student-status-changed', {
            student_id: studentId,
            status: 'locked',
            timestamp: Date.now()
        });
    });

    socket.on('unfreeze-student', (data) => {
        const { studentId } = data;
        if (!studentId) {
            return;
        }

        io.to(studentId).emit('unfreeze-screen', {
            byTeacher: socket.id,
            timestamp: Date.now()
        });

        db.updateWorkstationStatus(studentId, 'online', (err) => {
            if (err) {
                console.error('Error updating unfreeze status:', err);
            }
        });

        const student = connectedUsers.students.get(studentId);
        if (student) {
            student.status = 'online';
        }

        io.to('teachers').emit('student-status-changed', {
            student_id: studentId,
            status: 'online',
            timestamp: Date.now()
        });
    });

    socket.on('create-material', (data) => {
        const materialId = `mat_${Date.now()}_${Math.floor(Math.random() * 100000)}`;
        const material = {
            id: materialId,
            title: data.title || data.originalname || 'Study Material',
            filename: data.filename,
            originalname: data.originalname || data.filename,
            fileSize: data.fileSize || 0,
            mimeType: data.mimeType || null,
            annotation: data.annotation || '',
            uploadedAt: data.uploadedAt || new Date().toISOString(),
            uploadedBy: socket.id,
            acknowledgements: {},
            transferMode: data.transferMode === 'direct' ? 'direct' : 'server',
            directUrl: data.transferMode === 'direct' && typeof data.directUrl === 'string'
                ? data.directUrl
                : null
        };

        if (!material.filename) {
            return;
        }

        sharedMaterials.set(materialId, material);

        io.to('students').emit('material-shared', {
            ...material,
            myStatus: 'pending'
        });

        io.to('teachers').emit('material-shared-teacher', {
            ...material,
            acknowledgements: { ...material.acknowledgements }
        });
    });

    // Relay direct-download progress from each student back to the teacher
    // who hosted the file, so the teacher UI can show per-student progress.
    socket.on('material-download-progress', (data) => {
        if (!data || !data.materialId) {
            return;
        }
        const student = connectedUsers.students.get(socket.id);
        if (!student) {
            return;
        }
        const material = sharedMaterials.get(data.materialId);
        const teacherId = material && material.uploadedBy ? material.uploadedBy : null;
        if (!teacherId) {
            return;
        }
        io.to(teacherId).emit('material-download-progress', {
            materialId: data.materialId,
            studentId: socket.id,
            studentName: student.name,
            progress: Number(data.progress) || 0,
            received: Number(data.received) || 0,
            total: Number(data.total) || 0,
            timestamp: Date.now()
        });
    });

    socket.on('material-download-complete', (data) => {
        if (!data || !data.materialId) {
            return;
        }
        const student = connectedUsers.students.get(socket.id);
        if (!student) {
            return;
        }
        const material = sharedMaterials.get(data.materialId);
        const teacherId = material && material.uploadedBy ? material.uploadedBy : null;
        if (!teacherId) {
            return;
        }
        io.to(teacherId).emit('material-download-complete', {
            materialId: data.materialId,
            studentId: socket.id,
            studentName: student.name,
            success: Boolean(data.success),
            error: data.error || null,
            timestamp: Date.now()
        });
    });

    socket.on('get-materials', () => {
        if (connectedUsers.teachers.has(socket.id)) {
            socket.emit('materials-list', getMaterialsForTeacher());
            return;
        }

        if (connectedUsers.students.has(socket.id)) {
            socket.emit('materials-list', getMaterialsForStudent(socket.id));
        }
    });

    socket.on('material-understanding', (data) => {
        const materialId = data.materialId;
        const status = data.status;
        if (!materialId || !['understood', 'need_help'].includes(status)) {
            return;
        }

        const material = sharedMaterials.get(materialId);
        if (!material) {
            return;
        }

        material.acknowledgements[socket.id] = status;
        sharedMaterials.set(materialId, material);

        const student = connectedUsers.students.get(socket.id);
        io.to('teachers').emit('material-ack-update', {
            materialId,
            studentId: socket.id,
            studentName: student?.name || 'Student',
            status,
            timestamp: Date.now()
        });

        socket.emit('material-ack-saved', {
            materialId,
            status
        });
    });

    // File distribution
    socket.on('distribute-file', (data) => {
        const { filename, originalname, targetStudents } = data;

        const fileInfo = {
            filename: filename,
            originalname: originalname,
            fromTeacher: socket.id,
            timestamp: Date.now()
        };

        if (targetStudents === 'all') {
            // Send to all students
            io.to('students').emit('receive-file', fileInfo);
        } else if (Array.isArray(targetStudents)) {
            // Send to specific students
            targetStudents.forEach(studentId => {
                io.to(studentId).emit('receive-file', fileInfo);
            });
        }

        console.log('File distributed:', originalname);
    });

    // Send an existing shared-folder file to all / selected students
    socket.on('send-shared-file', (data) => {
        if (!connectedUsers.teachers.has(socket.id)) {
            return;
        }

        const fileId = data && data.fileId;
        const file = sharedFolderState.files.find((f) => f.id === fileId);
        if (!file) {
            socket.emit('shared-file-send-result', { ok: false, fileId, error: 'File not found' });
            return;
        }

        const fileInfo = {
            filename: file.storedName,
            originalname: file.originalName,
            fromTeacher: socket.id,
            timestamp: Date.now()
        };

        const targets = data && data.targetStudents;
        let count = 0;
        if (targets === 'all') {
            io.to('students').emit('receive-file', fileInfo);
            count = connectedUsers.students.size;
        } else if (Array.isArray(targets)) {
            targets.forEach((studentId) => {
                if (connectedUsers.students.has(studentId)) {
                    io.to(studentId).emit('receive-file', fileInfo);
                    count += 1;
                }
            });
        }

        socket.emit('shared-file-send-result', {
            ok: true,
            fileId: file.id,
            fileTitle: file.title || file.originalName,
            count
        });
    });

    // Announcements (popup messages)
    socket.on('announcement-send', (data) => {
        const teacher = connectedUsers.teachers.get(socket.id);
        if (!teacher) {
            return;
        }

        const result = createAnnouncement({
            title: data && data.title,
            message: data && data.message,
            durationSec: data && data.durationSec,
            targets: data && data.targetStudents,
            senderName: teacher.name || 'Teacher'
        });
        if (!result.ok) {
            socket.emit('announcement-error', { error: result.error });
            return;
        }

        socket.emit('announcement-sent', {
            announcement: result.announcement,
            recipients: result.recipients
        });
    });

    socket.on('announcement-dismiss', (data) => {
        const student = connectedUsers.students.get(socket.id);
        const id = data && data.id;
        if (!student || !id) {
            return;
        }

        const item = announcementsState.items.find((a) => a.id === id);
        if (!item) {
            return;
        }

        const pcKey = String(student.pcName || student.name || socket.id).trim().toLowerCase();
        item.dismissedByPc = item.dismissedByPc && typeof item.dismissedByPc === 'object' ? item.dismissedByPc : {};
        item.dismissedByPc[pcKey] = Date.now();
        saveAnnouncementsState();

        io.to('teachers').emit('announcement-ack', {
            id,
            studentId: socket.id,
            studentName: student.name || student.pcName || 'Student',
            timestamp: Date.now()
        });
        io.to('teachers').emit('announcement-updated', { announcement: toTeacherAnnouncement(item) });
    });

    socket.on('get-announcements', () => {
        if (!connectedUsers.teachers.has(socket.id)) {
            return;
        }
        socket.emit('announcements-list', announcementsState.items.slice(-50).reverse().map(toTeacherAnnouncement));
    });

    // Remote power actions (shutdown / restart / logoff)
    socket.on('power-action', (data) => {
        const teacher = connectedUsers.teachers.get(socket.id);
        if (!teacher) {
            return;
        }

        const result = dispatchPowerAction({
            action: data && data.action,
            delaySec: data && data.delaySec,
            targets: data && data.targetStudents,
            requesterName: teacher.name || 'Teacher',
            sourceId: socket.id
        });
        if (!result.ok) {
            const payload = { ok: false, error: result.error };
            if (result.action) payload.action = result.action;
            socket.emit('power-action-result', payload);
            return;
        }

        const { status, targetIds, ...summary } = result;
        socket.emit('power-action-result', { ok: true, ...summary });
    });

    socket.on('power-action-ack', (data) => {
        const student = connectedUsers.students.get(socket.id);
        if (!student || !data) {
            return;
        }
        io.to('teachers').emit('power-action-ack', {
            commandId: data.commandId || null,
            action: data.action || null,
            success: data.success !== false,
            error: data.error || null,
            studentId: socket.id,
            studentName: student.name || student.pcName || 'Student',
            timestamp: Date.now()
        });
    });

    // Wake-on-LAN (magic packet broadcast from the teacher PC)
    socket.on('wake-on-lan', (data) => {
        if (!connectedUsers.teachers.has(socket.id)) {
            return;
        }

        dispatchWakeOnLan({
            targets: data && data.targetStudents,
            macs: data && data.macs
        }).then((result) => {
            const { status, ...payload } = result;
            socket.emit('wake-on-lan-result', payload);
        });
    });

    // Chat messaging
    socket.on('send-message', (data) => {
        const chatMessage = createChatMessage(socket, data);
        if (!chatMessage) {
            return;
        }

        storeChatMessage(chatMessage);
        emitChatMessage(chatMessage, socket.id);
    });

    // Request student list (for teachers)
    socket.on('get-students', () => {
        const studentsList = Array.from(connectedUsers.students.values());
        socket.emit('students-list', studentsList);
    });

    // Real-time PDF Annotations
    socket.on('pdf-annotation', (data) => {
        const { filename, annotation } = data;
        if (!filename || !annotation) {
            return;
        }

        // Store annotation
        materialAnnotations.set(filename, annotation);

        // Notify students about the new annotation for this specific file
        io.to('students').emit('update-pdf-annotation', {
            filename,
            annotation
        });

        console.log(`Annotation updated for ${filename}`);
    });

    // Real-time PDF Drawing Points
    socket.on('pdf-draw-point', (data) => {
        // Broadcast to all students
        socket.to('students').emit('pdf-draw-point', data);
    });

    socket.on('pdf-draw-end', (data) => {
        socket.to('students').emit('pdf-draw-end', data);
    });

    socket.on('pdf-draw-clear', (data) => {
        socket.to('students').emit('pdf-draw-clear', data);
    });

    socket.on('get-pdf-annotation', (data) => {
        const { filename } = data;
        if (!filename) {
            return;
        }

        const annotation = materialAnnotations.get(filename);
        if (annotation) {
            socket.emit('update-pdf-annotation', {
                filename,
                annotation
            });
        }
    });

    // Disconnect handling
    socket.on('disconnect', () => {
        console.log('Client disconnected:', socket.id);

        // Check if it was a teacher
        if (connectedUsers.teachers.has(socket.id)) {
            const teacher = connectedUsers.teachers.get(socket.id);
            connectedUsers.teachers.delete(socket.id);
            io.to('teachers').emit('teacher-left', { id: socket.id, name: teacher.name });

            if (activeTeacherScreenShare.active && activeTeacherScreenShare.sourceTeacherId === socket.id) {
                broadcastTeacherScreenShareState({ active: false, reason: 'source-teacher-disconnected' }, socket.id);
            }

            if (connectedUsers.teachers.size === 0 && activeExamPolicy.active) {
                broadcastExamPolicyClear('last-teacher-disconnected');
            }

            if (connectedUsers.teachers.size === 0 && activeExamTimerState.active) {
                broadcastExamTimerClear('last-teacher-disconnected');
            }

            if (connectedUsers.teachers.size === 0 && activeTeacherScreenShare.active) {
                broadcastTeacherScreenShareState({ active: false, reason: 'last-teacher-disconnected' }, socket.id);
            }
        }

        // Check if it was a student
        if (connectedUsers.students.has(socket.id)) {
            const student = connectedUsers.students.get(socket.id);
            connectedUsers.students.delete(socket.id);
            studentFrameCache.delete(socket.id);
            perStudentExamPolicies.delete(socket.id);

            // Update database to mark as offline
            db.updateWorkstationStatus(socket.id, 'offline', (err) => {
                if (err) console.error('Error updating status:', err);
            });

            // Notify all teachers
            io.to('teachers').emit('student-disconnected', {
                student_id: socket.id,
                name: student.name
            });
        }
    });
});

// If a ProDesk service is already listening on this port, keep this process alive
// in client-only mode instead of crashing the Teacher app.
server.on('error', (error) => {
    if (error && error.code === 'EADDRINUSE') {
        console.warn(`[SERVER] Port ${PORT} is already in use. Assuming a ProDesk server (service) is already running on this port.`);
        return;
    }
    throw error;
});

// Start server
server.listen(PORT, () => {
    console.log('===========================================');
    console.log('  Lab Management Server Started');
    console.log('===========================================');
    console.log(`  Server running on port ${PORT}`);
    console.log(`  http://localhost:${PORT}`);
    console.log('===========================================');
});

// Graceful shutdown
process.on('SIGTERM', () => {
    console.log('SIGTERM received, shutting down gracefully...');
    server.close(() => {
        console.log('Server closed');
        db.close();
        process.exit(0);
    });
});
