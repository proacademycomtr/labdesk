const { app, BrowserWindow, ipcMain, screen, shell, Tray, Menu, nativeImage, powerMonitor, Notification, desktopCapturer, powerSaveBlocker } = require('electron');
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const https = require('https');
const url = require('url');
const { normalizeServerUrl, parseSetupProtocolUrl } = require('./setup-link');

// Keep the student client fully alive while minimized / hidden in the tray. Chromium
// otherwise lowers a background/occluded/minimized window's priority and throttles it,
// which stalls the screen-capture and remote-control loops (app looks "hanged" on
// minimize). Must be set before app 'ready'.
app.commandLine.appendSwitch('disable-background-timer-throttling');
app.commandLine.appendSwitch('disable-renderer-backgrounding');
app.commandLine.appendSwitch('disable-backgrounding-occluded-windows');
// THE key one for Windows: Chromium's native occlusion detection suspends the
// renderer when the window is minimized/occluded. Disabling it keeps the renderer
// (screen capture + remote control) fully alive when the LabDesk window is minimized.
app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion');

let mainWindow;
let pendingSetupServerUrl = null;
let powerSaveBlockerId = null;
let freezeWindows = [];
let freezeEnforceInterval = null;
let remoteControlHelperProcess = null;
let remoteControlHelperReady = false;
let remoteControlHelperError = null;
let remoteControlHelperBuffer = '';
let inputBlockProcess = null;
let remoteControlCommandQueue = [];
let teacherScreenShareWindowActive = false;
let examUrlBlockState = {
    active: false,
    blockedTargets: []
};
let examInternetLockState = {
    active: false,
    teacherHost: null
};
let examDeviceLockState = {
    active: false,
    usbLock: false,
    bluetoothLock: false,
    wifiTransferLock: false
};

const browserPolicy = require('./browser-policy');

const EXAM_INTERNET_LOCK_RULE_PREFIX = 'LabDesk Exam Lock';
const EXAM_DEVICE_LOCK_STATE_FILE = path.join(os.tmpdir(), 'labdesk-exam-device-lock-state.json');
// Persisted marker: written whenever we make a machine-wide change (system proxy,
// firewall outbound block). Its presence tells us the PC may be left locked, so the
// next launch (and the watchdog / uninstaller) can restore it. Kept in a stable,
// machine-wide location (not per-user temp) so it survives reboots and user switches.
const EXAM_SYSTEM_LOCK_MARKER = path.join(
    process.env.ProgramData || process.env.ALLUSERSPROFILE || os.tmpdir(),
    'LabDesk',
    'exam-system-lock.json'
);

function writeSystemLockMarker(info) {
    try {
        fs.mkdirSync(path.dirname(EXAM_SYSTEM_LOCK_MARKER), { recursive: true });
        fs.writeFileSync(EXAM_SYSTEM_LOCK_MARKER, JSON.stringify({
            at: Date.now(),
            pid: process.pid,
            ...info
        }), 'utf8');
    } catch (_) { /* best-effort */ }
}

function clearSystemLockMarker() {
    try { fs.unlinkSync(EXAM_SYSTEM_LOCK_MARKER); } catch (_) { /* already gone */ }
}

let tray = null;
let isQuitting = false;
let quitPromptWindow = null;
let changeIpWindow = null;
let currentServerUrl = ''; // last server URL the renderer connected to (for the IP-change prompt)

// Password required to quit the student app from the tray. Keeps students from
// closing the client and dropping out of the teacher's control (Insight-style).
// Change this to your own teacher/admin password before deploying to the lab.
const QUIT_PASSWORD = 'labadmin';

// ===== Tamper-resistant watchdog =====
// A small detached helper process relaunches the student app if it is killed
// (e.g. via Task Manager). The app, in turn, respawns the watchdog if that is
// killed (buddy system). Files live in temp so both sides can find them.
const WATCHDOG_HEARTBEAT_FILE = path.join(os.tmpdir(), 'labdesk-student-heartbeat.json');
const WATCHDOG_LOCK_FILE = path.join(os.tmpdir(), 'labdesk-student-watchdog.lock');
const WATCHDOG_SCRIPT_FILE = path.join(os.tmpdir(), 'labdesk-student-watchdog.js');
let watchdogHeartbeatInterval = null;
let watchdogStarted = false;

const DEFAULT_STUDENT_PREFS = {
    // Lab deployment: auto-start on boot, hidden in tray, auto-connect to the saved
    // server — so a powered-on lab PC connects to the teacher with zero interaction.
    startAtLogin: true,
    startInBackground: true,
    autoConnect: true
};

let studentPrefs = { ...DEFAULT_STUDENT_PREFS };
let launchInBackground = false;

function getStudentPrefsPath() {
    return path.join(app.getPath('userData'), 'student-prefs.json');
}

function loadStudentPrefs() {
    try {
        const raw = fs.readFileSync(getStudentPrefsPath(), 'utf8');
        const parsed = JSON.parse(raw);
        studentPrefs = {
            ...DEFAULT_STUDENT_PREFS,
            // Default to TRUE when the field is missing (older/partial prefs files)
            // so lab auto-start isn't silently disabled.
            startAtLogin: parsed.startAtLogin !== false,
            startInBackground: parsed.startInBackground !== false,
            autoConnect: parsed.autoConnect !== false
        };
    } catch (_error) {
        studentPrefs = { ...DEFAULT_STUDENT_PREFS };
    }
    return studentPrefs;
}

function saveStudentPrefs(nextPrefs) {
    studentPrefs = {
        ...DEFAULT_STUDENT_PREFS,
        startAtLogin: Boolean(nextPrefs && nextPrefs.startAtLogin),
        startInBackground: nextPrefs ? nextPrefs.startInBackground !== false : true,
        autoConnect: nextPrefs ? nextPrefs.autoConnect !== false : true
    };
    try {
        fs.mkdirSync(path.dirname(getStudentPrefsPath()), { recursive: true });
        fs.writeFileSync(getStudentPrefsPath(), JSON.stringify(studentPrefs, null, 2), 'utf8');
    } catch (error) {
        console.warn('[STARTUP] Could not save student prefs:', error.message);
    }
    applyLoginItemSettingsFromPrefs(studentPrefs);
    return studentPrefs;
}

// Windows auto-start via a Scheduled Task with /RL HIGHEST + /SC ONLOGON. Unlike a
// registry Run entry, this launches the app ELEVATED at logon WITHOUT a UAC prompt
// (the app needs admin for exam locks) — so a lab PC connects hands-free on boot.
function logAutoStart(msg) {
    try {
        const os = require('os');
        fs.appendFileSync(path.join(os.tmpdir(), 'labdesk-autostart.log'), `[${new Date().toISOString()}] ${msg}\n`);
    } catch (_) { /* ignore */ }
}

function setWindowsAutoStartTask(enable, startHidden) {
    const { execFileSync } = require('child_process');
    const taskName = 'LabDeskStudentAutoStart';
    const exe = process.execPath;

    // In dev (electron.exe) the original app-path argument (e.g. ".") MUST be kept,
    // or the task would launch a bare Electron with no app loaded. The packaged exe
    // needs no extra path argument.
    const baseArgs = app.isPackaged ? [] : process.argv.slice(1);
    const runArgs = [...baseArgs, ...(startHidden ? ['--background'] : [])];

    try {
        if (!enable) {
            execFileSync('schtasks', ['/Delete', '/TN', taskName, '/F'], { windowsHide: true, timeout: 15000 });
            logAutoStart('Auto-start task deleted (disabled in prefs).');
            return { applied: true, enabled: false };
        }

        // Register-ScheduledTask handles paths-with-spaces and elevation cleanly.
        // RunLevel Highest + AtLogon = launches elevated at logon with NO UAC prompt.
        const argLiteral = runArgs.map((a) => String(a).replace(/'/g, "''")).join(' ');
        const ps = [
            "$ErrorActionPreference='Stop'",
            `$exe='${exe.replace(/'/g, "''")}'`,
            `$action = New-ScheduledTaskAction -Execute $exe${argLiteral ? ` -Argument '${argLiteral}'` : ''}`,
            "$trigger = New-ScheduledTaskTrigger -AtLogOn",
            "$me = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name",
            "$principal = New-ScheduledTaskPrincipal -UserId $me -LogonType Interactive -RunLevel Highest",
            "$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -ExecutionTimeLimit ([TimeSpan]::Zero)",
            `Register-ScheduledTask -TaskName '${taskName}' -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Force | Out-Null`,
            "Write-Output 'REGISTERED'"
        ].join('\n');

        const out = execFileSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', ps], {
            windowsHide: true, timeout: 25000
        }).toString().trim();
        logAutoStart(`Auto-start task registered (${out}). admin=${isWindowsAdmin()} packaged=${app.isPackaged} exe="${exe}" args="${argLiteral}"`);
        return { applied: true, enabled: true };
    } catch (error) {
        const detail = (error && error.stderr ? error.stderr.toString() : (error && error.message)) || String(error);
        logAutoStart(`Auto-start task FAILED: ${detail.trim()} | admin=${isWindowsAdmin()} packaged=${app.isPackaged}`);
        // Fallback to an HKCU Run entry (will show a UAC prompt at boot if the app
        // needs admin — not silent, but better than no auto-start at all).
        try {
            if (enable) {
                app.setLoginItemSettings({ openAtLogin: true, path: process.execPath, args: startHidden ? ['--background'] : [] });
            } else {
                app.setLoginItemSettings({ openAtLogin: false });
            }
        } catch (_) { /* ignore */ }
        return { applied: false, reason: detail };
    }
}

// Resolve the unpacked safety-reset.ps1 (PowerShell can't run from inside app.asar).
function getSafetyResetScriptPath() {
    const candidate = path.join(__dirname, 'safety-reset.ps1');
    if (candidate.includes(`${path.sep}app.asar${path.sep}`)) {
        return candidate.replace(`${path.sep}app.asar${path.sep}`, `${path.sep}app.asar.unpacked${path.sep}`);
    }
    return candidate;
}

// Register a dedicated Scheduled Task that resets proxy + firewall at EVERY startup and
// logon, running as SYSTEM, completely independent of this Electron app. This guarantees
// a PC can never stay bricked after an exam lock — even if the app is old, crashed, or
// uninstalled, Windows itself runs the reset before the user can open anything.
function registerSafetyResetTask() {
    if (process.platform !== 'win32') {
        return { applied: false, reason: 'not-windows' };
    }
    const script = getSafetyResetScriptPath();
    if (!fs.existsSync(script)) {
        logAutoStart(`Safety-reset task SKIPPED: script not found at ${script}`);
        return { applied: false, reason: 'script-missing' };
    }
    try {
        const { execFileSync } = require('child_process');
        const taskName = 'LabDeskStudentSafetyReset';  // SYSTEM: re-allows outbound + clears exam rules/hosts
        const psArgs = `-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "${script}"`;
        const argLiteral = psArgs.replace(/'/g, "''");
        const ps = [
            "$ErrorActionPreference='Stop'",
            `$action = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument '${argLiteral}'`,
            "$tStart = New-ScheduledTaskTrigger -AtStartup",
            "$tLogon = New-ScheduledTaskTrigger -AtLogOn",
            "$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -ExecutionTimeLimit ([TimeSpan]::FromMinutes(2))",
            // SYSTEM task — runs before login (AtStartup) AND at logon so a leftover exam
            // firewall outbound block is undone before the user can hit the wall.
            "$principal = New-ScheduledTaskPrincipal -UserId 'SYSTEM' -LogonType ServiceAccount -RunLevel Highest",
            `Register-ScheduledTask -TaskName '${taskName}' -Action $action -Trigger $tStart,$tLogon -Principal $principal -Settings $settings -Force | Out-Null`,
            // Verify it exists so the log tells us the truth, not just that Register didn't throw.
            `$ok = [bool](Get-ScheduledTask -TaskName '${taskName}' -ErrorAction SilentlyContinue)`,
            "Write-Output $(if ($ok) { 'REGISTERED' } else { 'MISSING' })"
        ].join('\n');
        const out = execFileSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', ps], {
            windowsHide: true, timeout: 30000
        }).toString().trim();
        logAutoStart(`Safety-reset task registered (${out}).`);
        return { applied: out.includes('REGISTERED'), verified: out };
    } catch (error) {
        const detail = (error && error.stderr ? error.stderr.toString() : (error && error.message)) || String(error);
        logAutoStart(`Safety-reset task FAILED: ${detail.trim()}`);
        return { applied: false, reason: detail };
    }
}

function applyLoginItemSettingsFromPrefs(prefs) {
    if (process.platform !== 'win32' && process.platform !== 'darwin' && process.platform !== 'linux') {
        return { applied: false, reason: 'unsupported-platform' };
    }

    const enabled = Boolean(prefs && prefs.startAtLogin);
    const startHidden = Boolean(prefs && prefs.startInBackground);

    // Windows: use an elevated Scheduled Task (no boot-time UAC prompt).
    if (process.platform === 'win32') {
        return setWindowsAutoStartTask(enabled, startHidden);
    }

    // Linux: XDG autostart entry. Electron's setLoginItemSettings is a no-op on Linux.
    if (process.platform === 'linux') {
        return setLinuxAutoStartEntry(enabled, startHidden);
    }

    // macOS: standard login item.
    const args = enabled && startHidden ? ['--background'] : [];
    try {
        if (!enabled) {
            app.setLoginItemSettings({ openAtLogin: false });
            return { applied: true, enabled: false, startHidden: false };
        }
        app.setLoginItemSettings({ openAtLogin: true, path: process.execPath, args });
        return { applied: true, enabled, startHidden };
    } catch (error) {
        console.warn('[STARTUP] setLoginItemSettings failed:', error.message);
        return { applied: false, reason: error.message };
    }
}

function setLinuxAutoStartEntry(enabled, startHidden) {
    const autostartDir = path.join(os.homedir(), '.config', 'autostart');
    const desktopFile = path.join(autostartDir, 'labdesk-student.desktop');
    try {
        if (!enabled) {
            if (fs.existsSync(desktopFile)) fs.rmSync(desktopFile, { force: true });
            return { applied: true, enabled: false, startHidden: false };
        }
        fs.mkdirSync(autostartDir, { recursive: true });
        const quoted = process.execPath.replace(/'/g, "'\\''");
        const execLine = `'${quoted}'${startHidden ? ' --background' : ''}`;
        const content = [
            '[Desktop Entry]',
            'Type=Application',
            'Name=LabDesk Student',
            `Exec=${execLine}`,
            'Terminal=false',
            'X-GNOME-Autostart-enabled=true',
            ''
        ].join('\n');
        fs.writeFileSync(desktopFile, content, 'utf8');
        return { applied: true, enabled, startHidden };
    } catch (error) {
        console.warn('[STARTUP] Linux autostart failed:', error.message);
        return { applied: false, reason: error.message };
    }
}

function resolveLaunchInBackground() {
    if (process.argv.includes('--background') || process.argv.includes('--tray-only')) {
        return true;
    }

    let openedAtLogin = false;
    try {
        openedAtLogin = Boolean(app.getLoginItemSettings().wasOpenedAtLogin);
    } catch (_error) {
        openedAtLogin = false;
    }

    if (openedAtLogin && studentPrefs.startInBackground) {
        return true;
    }

    return Boolean(studentPrefs.startAtLogin && studentPrefs.startInBackground);
}

const LABDESK_PROTOCOL = 'labdesk';

function getPendingSetupFilePath() {
    return path.join(app.getPath('userData'), 'pending-setup.json');
}

function clearPendingSetupFile() {
    try { fs.rmSync(getPendingSetupFilePath(), { force: true }); } catch (_) { /* ignore */ }
}

function deliverSetupServerUrl(serverUrl) {
    if (!serverUrl) {
        return;
    }
    pendingSetupServerUrl = serverUrl;
    const winReady = mainWindow && !mainWindow.isDestroyed() && !mainWindow.webContents.isLoading();
    if (winReady) {
        mainWindow.webContents.send('setup-server-url', serverUrl);
        pendingSetupServerUrl = null;
        clearPendingSetupFile();
    } else {
        try {
            fs.mkdirSync(path.dirname(getPendingSetupFilePath()), { recursive: true });
            fs.writeFileSync(getPendingSetupFilePath(), JSON.stringify({ serverUrl }), 'utf8');
        } catch (error) {
            console.warn('[PROTOCOL] Could not persist setup link:', error.message);
        }
    }
    if (app.isReady()) {
        try { showMainWindow(); } catch (_) { /* ignore */ }
    }
}

function handleSetupProtocolUrl(rawUrl) {
    const serverUrl = parseSetupProtocolUrl(rawUrl);
    if (!serverUrl) {
        return false;
    }
    deliverSetupServerUrl(serverUrl);
    return true;
}

function registerLabDeskProtocol() {
    try {
        if (process.defaultApp && process.argv.length >= 2) {
            app.setAsDefaultProtocolClient(LABDESK_PROTOCOL, process.execPath, [path.resolve(process.argv[1])]);
        } else {
            app.setAsDefaultProtocolClient(LABDESK_PROTOCOL);
        }
    } catch (error) {
        console.warn('[PROTOCOL] Registration failed:', error.message);
    }
}

// macOS delivers protocol links through 'open-url' (also before the app is ready).
app.on('open-url', (event, rawUrl) => {
    event.preventDefault();
    handleSetupProtocolUrl(rawUrl);
});

// Windows / Linux deliver the link as a command-line argument on first launch.
const initialSetupArg = process.argv.find((arg) => /^labdesk:\/\//i.test(String(arg || '')));
if (initialSetupArg) {
    handleSetupProtocolUrl(initialSetupArg);
}

const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
    app.quit();
}

function getAppIconImage() {
    const iconPath = path.join(__dirname, 'assets', 'icon.png');
    if (fs.existsSync(iconPath)) {
        const image = nativeImage.createFromPath(iconPath);
        if (!image.isEmpty()) {
            return image;
        }
    }
    // Valid 1×1 PNG so `Tray` works when no `assets/icon.png` is packaged.
    return nativeImage.createFromBuffer(
        Buffer.from(
            'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
            'base64'
        )
    );
}

function showMainWindow() {
    if (!mainWindow || mainWindow.isDestroyed()) {
        createWindow();
    }
    if (mainWindow && !mainWindow.isDestroyed()) {
        if (mainWindow.isMinimized()) {
            mainWindow.restore();
        }
        mainWindow.show();
        mainWindow.focus();
    }
}

function buildTrayContextMenu() {
    return Menu.buildFromTemplate([
        {
            label: 'Open LabDesk',
            click: () => showMainWindow()
        },
        { type: 'separator' },
        {
            label: 'Start when Windows starts',
            type: 'checkbox',
            checked: Boolean(studentPrefs.startAtLogin),
            click: (menuItem) => {
                saveStudentPrefs({
                    ...studentPrefs,
                    startAtLogin: menuItem.checked
                });
                updateTrayContextMenu();
            }
        },
        {
            label: 'Run in background (tray only)',
            type: 'checkbox',
            checked: Boolean(studentPrefs.startInBackground),
            enabled: Boolean(studentPrefs.startAtLogin),
            click: (menuItem) => {
                saveStudentPrefs({
                    ...studentPrefs,
                    startInBackground: menuItem.checked
                });
                updateTrayContextMenu();
            }
        },
        { type: 'separator' },
        {
            label: 'Change server IP (admin)…',
            click: () => {
                requestChangeServerIp();
            }
        },
        {
            label: 'Quit (teacher password)',
            click: () => {
                requestQuitWithPassword();
            }
        }
    ]);
}

function updateTrayContextMenu() {
    if (!tray) {
        return;
    }
    tray.setContextMenu(buildTrayContextMenu());
}

function createTray() {
    if (tray) {
        updateTrayContextMenu();
        return;
    }

    const icon = getAppIconImage();
    tray = new Tray(icon);
    tray.setToolTip('LabDesk Student — running in background');
    updateTrayContextMenu();
    tray.on('double-click', () => showMainWindow());
}

// Ask for the teacher/admin password before actually quitting. A student can't
// exit the client (and drop out of monitoring) without it.
function requestQuitWithPassword() {
    if (quitPromptWindow && !quitPromptWindow.isDestroyed()) {
        quitPromptWindow.focus();
        return;
    }

    quitPromptWindow = new BrowserWindow({
        width: 380,
        height: 220,
        resizable: false,
        minimizable: false,
        maximizable: false,
        fullscreenable: false,
        alwaysOnTop: true,
        skipTaskbar: true,
        title: 'Exit LabDesk Student',
        webPreferences: { nodeIntegration: true, contextIsolation: false }
    });
    quitPromptWindow.setMenuBarVisibility(false);

    const html = `<!DOCTYPE html><html><head><meta charset="utf-8">
<style>
  body{margin:0;font-family:'Segoe UI',sans-serif;background:#0d1322;color:#e8eeff;
       display:flex;flex-direction:column;gap:12px;padding:20px}
  h3{margin:0;font-size:15px;display:flex;align-items:center;gap:8px}
  p{margin:0;font-size:12px;color:#8696b8}
  input{padding:9px 12px;border-radius:8px;border:1px solid #2a3550;background:#131a2b;
        color:#e8eeff;font-size:14px;outline:none}
  input:focus{border-color:#5b9ef6}
  .err{color:#ef4444;font-size:12px;min-height:14px}
  .row{display:flex;gap:8px;margin-top:auto}
  button{flex:1;padding:9px;border:none;border-radius:8px;font-size:13px;font-weight:600;cursor:pointer}
  .ok{background:#ef4444;color:#fff}.cancel{background:#1c2538;color:#cdd6e6}
</style></head><body>
  <h3>🔒 Exit LabDesk Student</h3>
  <p>This app is monitored by your teacher. Enter the teacher/admin password to exit.</p>
  <input id="pw" type="password" placeholder="Password" autofocus>
  <div class="err" id="err"></div>
  <div class="row">
    <button class="cancel" id="cancel">Cancel</button>
    <button class="ok" id="ok">Exit</button>
  </div>
<script>
  const { ipcRenderer } = require('electron');
  const pw = document.getElementById('pw');
  const err = document.getElementById('err');
  function submit(){ ipcRenderer.send('quit-password-attempt', pw.value); }
  document.getElementById('ok').onclick = submit;
  document.getElementById('cancel').onclick = () => ipcRenderer.send('quit-password-cancel');
  pw.addEventListener('keydown', e => { if(e.key==='Enter') submit(); });
  ipcRenderer.on('quit-password-wrong', () => { err.textContent='Incorrect password.'; pw.value=''; pw.focus(); });
</script></body></html>`;

    quitPromptWindow.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html));
    quitPromptWindow.on('closed', () => { quitPromptWindow = null; });
}

ipcMain.on('quit-password-attempt', (_event, value) => {
    if (String(value) === QUIT_PASSWORD) {
        isQuitting = true;
        if (quitPromptWindow && !quitPromptWindow.isDestroyed()) {
            quitPromptWindow.destroy();
            quitPromptWindow = null;
        }
        app.quit();
    } else if (quitPromptWindow && !quitPromptWindow.isDestroyed()) {
        quitPromptWindow.webContents.send('quit-password-wrong');
    }
});

ipcMain.on('quit-password-cancel', () => {
    if (quitPromptWindow && !quitPromptWindow.isDestroyed()) {
        quitPromptWindow.destroy();
        quitPromptWindow = null;
    }
});

// Renderer reports the server URL it connected to, so the IP-change prompt can
// pre-fill the current value.
ipcMain.on('report-server-url', (_event, url) => {
    if (url) currentServerUrl = String(url);
});

// Setup link: the renderer reads a pending labdesk://setup?server=... address on load.
ipcMain.handle('consume-setup-server-url', () => {
    let serverUrl = pendingSetupServerUrl;
    pendingSetupServerUrl = null;
    if (!serverUrl) {
        try {
            const parsed = JSON.parse(fs.readFileSync(getPendingSetupFilePath(), 'utf8'));
            serverUrl = normalizeServerUrl(parsed && parsed.serverUrl);
        } catch (_) { /* no pending link */ }
    }
    clearPendingSetupFile();
    return serverUrl || null;
});

// Emergency: change the teacher/server IP from the tray, gated by the admin
// password. Opens a small prompt to edit the IP, then reconnects the renderer.
function requestChangeServerIp() {
    if (changeIpWindow && !changeIpWindow.isDestroyed()) {
        changeIpWindow.focus();
        return;
    }
    changeIpWindow = new BrowserWindow({
        width: 400,
        height: 300,
        resizable: false,
        minimizable: false,
        maximizable: false,
        fullscreenable: false,
        alwaysOnTop: true,
        skipTaskbar: true,
        title: 'Change Server IP',
        webPreferences: { nodeIntegration: true, contextIsolation: false }
    });
    changeIpWindow.setMenuBarVisibility(false);

    const prefill = String(currentServerUrl || '').replace(/'/g, '&#39;').replace(/"/g, '&quot;');
    const html = `<!DOCTYPE html><html><head><meta charset="utf-8">
<style>
  body{margin:0;font-family:'Segoe UI',sans-serif;background:#0d1322;color:#e8eeff;
       display:flex;flex-direction:column;gap:11px;padding:20px}
  h3{margin:0;font-size:15px;display:flex;align-items:center;gap:8px}
  p{margin:0;font-size:12px;color:#8696b8;line-height:1.5}
  label{font-size:11px;color:#8696b8;margin-bottom:-4px}
  input{padding:9px 12px;border-radius:8px;border:1px solid #2a3550;background:#131a2b;
        color:#e8eeff;font-size:14px;outline:none}
  input:focus{border-color:#5b9ef6}
  .err{color:#ef4444;font-size:12px;min-height:14px}
  .row{display:flex;gap:8px;margin-top:auto}
  button{flex:1;padding:9px;border:none;border-radius:8px;font-size:13px;font-weight:600;cursor:pointer}
  .ok{background:#3b82f6;color:#fff}.cancel{background:#1c2538;color:#cdd6e6}
</style></head><body>
  <h3>🔧 Change Server IP</h3>
  <p>Admin only. Enter the password, then the teacher PC's IP (or full address) to reconnect.</p>
  <label>Admin password</label>
  <input id="pw" type="password" placeholder="Password" autofocus>
  <label>Server IP / address</label>
  <input id="ip" type="text" placeholder="e.g. 192.168.10.10 or http://192.168.10.10:3001" value="${prefill}">
  <div class="err" id="err"></div>
  <div class="row">
    <button class="cancel" id="cancel">Cancel</button>
    <button class="ok" id="ok">Save &amp; Reconnect</button>
  </div>
<script>
  const { ipcRenderer } = require('electron');
  const pw = document.getElementById('pw'), ip = document.getElementById('ip'), err = document.getElementById('err');
  function submit(){
    if(!ip.value.trim()){ err.textContent='Enter an IP or address.'; return; }
    ipcRenderer.send('change-ip-attempt', { password: pw.value, ip: ip.value.trim() });
  }
  document.getElementById('ok').onclick = submit;
  document.getElementById('cancel').onclick = () => ipcRenderer.send('change-ip-cancel');
  pw.addEventListener('keydown', e => { if(e.key==='Enter') ip.focus(); });
  ip.addEventListener('keydown', e => { if(e.key==='Enter') submit(); });
  ipcRenderer.on('change-ip-wrong', () => { err.textContent='Incorrect password.'; pw.value=''; pw.focus(); });
</script></body></html>`;

    changeIpWindow.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html));
    changeIpWindow.on('closed', () => { changeIpWindow = null; });
}

ipcMain.on('change-ip-attempt', (_event, payload) => {
    const password = payload && payload.password;
    const ip = payload && payload.ip;
    if (String(password) !== QUIT_PASSWORD) {
        if (changeIpWindow && !changeIpWindow.isDestroyed()) {
            changeIpWindow.webContents.send('change-ip-wrong');
        }
        return;
    }
    // Correct password — apply the new IP in the main window and reconnect.
    if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('apply-server-ip', String(ip || ''));
        showMainWindow();
    }
    if (changeIpWindow && !changeIpWindow.isDestroyed()) {
        changeIpWindow.destroy();
        changeIpWindow = null;
    }
});

ipcMain.on('change-ip-cancel', () => {
    if (changeIpWindow && !changeIpWindow.isDestroyed()) {
        changeIpWindow.destroy();
        changeIpWindow = null;
    }
});

// ----- Watchdog implementation -----

// Write/refresh the heartbeat the watchdog reads. `stop:true` tells the watchdog
// this was a legitimate exit, so it must NOT relaunch the app.
function writeWatchdogHeartbeat(stop) {
    try {
        fs.writeFileSync(WATCHDOG_HEARTBEAT_FILE, JSON.stringify({
            pid: process.pid,
            ts: Date.now(),
            stop: Boolean(stop),
            execPath: process.execPath,
            args: process.argv.slice(1),
            cwd: process.cwd()
        }));
    } catch (_) { /* ignore */ }
}

function isWatchdogAlive() {
    try {
        const lock = JSON.parse(fs.readFileSync(WATCHDOG_LOCK_FILE, 'utf8'));
        return lock && lock.ts && (Date.now() - lock.ts) < 12000;
    } catch (_) {
        return false;
    }
}

// The watchdog runs as plain Node via the Electron binary (ELECTRON_RUN_AS_NODE).
function spawnWatchdogProcess() {
    try {
        const env = Object.assign({}, process.env, { ELECTRON_RUN_AS_NODE: '1' });
        const child = spawn(process.execPath, [WATCHDOG_SCRIPT_FILE], {
            detached: true,
            stdio: 'ignore',
            env,
            windowsHide: true
        });
        child.unref();
    } catch (_) { /* ignore */ }
}

// The watchdog script body. Paths are embedded so it is fully self-contained.
function buildWatchdogScript() {
    return [
        "const fs = require('fs');",
        "const { spawn } = require('child_process');",
        `const HEARTBEAT = ${JSON.stringify(WATCHDOG_HEARTBEAT_FILE)};`,
        `const LOCK = ${JSON.stringify(WATCHDOG_LOCK_FILE)};`,
        'const STALE_MS = 12000;',
        'const TICK_MS = 4000;',
        'function readJSON(p){ try { return JSON.parse(fs.readFileSync(p, "utf8")); } catch (_) { return null; } }',
        'function sh(f,a){ try { const c = spawn(f,a,{windowsHide:true}); c.on("error",function(){}); } catch(_){} }',
        '// If the app died WITHOUT cleaning up (hard kill / crash), re-allow outbound',
        '// directly so the PC is never left offline by a leftover firewall outbound block',
        '// (from an exam "Block All Internet") — even if the relaunch below fails.',
        'function restoreSystem(){',
        '    sh("netsh",["advfirewall","set","allprofiles","firewallpolicy","blockinbound,allowoutbound"]);',
        '}',
        '// If another watchdog already holds a fresh lock, exit (only one runs).',
        'const existing = readJSON(LOCK);',
        'if (existing && existing.pid && existing.pid !== process.pid && existing.ts && (Date.now() - existing.ts) < STALE_MS) {',
        '    process.exit(0);',
        '}',
        'function claim(){ try { fs.writeFileSync(LOCK, JSON.stringify({ pid: process.pid, ts: Date.now() })); } catch (_) {} }',
        'claim();',
        'let lastRelaunch = 0;',
        'function relaunch(hb){',
        '    try {',
        '        const env = Object.assign({}, process.env);',
        '        delete env.ELECTRON_RUN_AS_NODE; // relaunch as the GUI app, not node',
        '        const child = spawn(hb.execPath, hb.args || [], { cwd: hb.cwd || undefined, detached: true, stdio: "ignore", env, windowsHide: true });',
        '        child.unref();',
        '    } catch (_) {}',
        '}',
        'setInterval(() => {',
        '    claim();',
        '    const hb = readJSON(HEARTBEAT);',
        '    if (!hb) return;',
        '    if (hb.stop) { try { fs.unlinkSync(LOCK); } catch (_) {} process.exit(0); }',
        '    const age = Date.now() - (hb.ts || 0);',
        '    if (age > STALE_MS && (Date.now() - lastRelaunch) > 15000) {',
        '        lastRelaunch = Date.now();',
        '        restoreSystem();  // un-brick BEFORE relaunching, in case the app never comes back',
        '        relaunch(hb);',
        '    }',
        '}, TICK_MS);'
    ].join('\n');
}

function startWatchdog() {
    if (process.platform !== 'win32') return;
    if (process.argv.includes('--dev')) return; // don't fight the dev reload loop
    if (watchdogStarted) return;
    watchdogStarted = true;

    try { fs.writeFileSync(WATCHDOG_SCRIPT_FILE, buildWatchdogScript()); } catch (_) { /* ignore */ }
    writeWatchdogHeartbeat(false);
    spawnWatchdogProcess();

    watchdogHeartbeatInterval = setInterval(() => {
        writeWatchdogHeartbeat(false);
        // Buddy system: if the watchdog was killed, bring it back.
        if (!isWatchdogAlive()) {
            spawnWatchdogProcess();
        }
    }, 4000);
}

// Tell the watchdog this is a clean shutdown so it doesn't relaunch the app.
function stopWatchdog() {
    if (!watchdogStarted) return;
    if (watchdogHeartbeatInterval) {
        clearInterval(watchdogHeartbeatInterval);
        watchdogHeartbeatInterval = null;
    }
    writeWatchdogHeartbeat(true);
}

app.on('second-instance', (_event, commandLine) => {
    const setupArg = (commandLine || []).find((arg) => /^labdesk:\/\//i.test(String(arg || '')));
    if (setupArg) {
        handleSetupProtocolUrl(setupArg);
    }
    showMainWindow();
});

const EXAM_URL_BLOCK_START = '# LabDesk Exam URL Block Start';
const EXAM_URL_BLOCK_END = '# LabDesk Exam URL Block End';

function normalizeRemoteControlCommandName(command) {
    if (!command) {
        return null;
    }

    return String(command)
        .trim()
        .toLowerCase()
        .replace(/_/g, '-');
}

function normalizeRemoteControlPayload(payload) {
    if (!payload || typeof payload !== 'object') {
        return null;
    }

    const command = normalizeRemoteControlCommandName(payload.command);
    if (!command) {
        return null;
    }

    return {
        command,
        params: (payload.params && typeof payload.params === 'object') ? payload.params : {}
    };
}

function getHostsFilePath() {
    return path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'drivers', 'etc', 'hosts');
}

function normalizeExamBlockedTarget(rawTarget) {
    const value = String(rawTarget || '').trim();
    if (!value) {
        return null;
    }

    let candidate = value;
    if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(candidate)) {
        candidate = `http://${candidate}`;
    }

    try {
        const parsed = new URL(candidate);
        const hostname = parsed.hostname.toLowerCase().replace(/\.+$/, '');
        if (!hostname || hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '::1') {
            return null;
        }

        return hostname;
    } catch (error) {
        const fallback = value
            .replace(/^[a-z][a-z0-9+.-]*:\/\//i, '')
            .split('/')[0]
            .split('?')[0]
            .split('#')[0]
            .split(':')[0]
            .trim()
            .toLowerCase();

        if (!fallback || fallback === 'localhost' || fallback === '127.0.0.1' || fallback === '::1') {
            return null;
        }

        return fallback;
    }
}

function expandBlockedHostVariants(hostname) {
    const variants = new Set([hostname]);

    if (hostname.startsWith('www.')) {
        const rootHost = hostname.slice(4);
        if (rootHost) {
            variants.add(rootHost);
        }
    } else {
        variants.add(`www.${hostname}`);
    }

    return Array.from(variants);
}

function normalizeExamBlockedTargets(blockedTargets) {
    if (!Array.isArray(blockedTargets)) {
        return [];
    }

    const normalizedTargets = new Set();

    blockedTargets.forEach((target) => {
        const hostname = normalizeExamBlockedTarget(target);
        if (!hostname) {
            return;
        }

        expandBlockedHostVariants(hostname).forEach((variant) => normalizedTargets.add(variant));
    });

    return Array.from(normalizedTargets);
}

function removeExamBlockSection(hostsContent) {
    return hostsContent.replace(/\r?\n?# LabDesk Exam URL Block Start[\s\S]*?# LabDesk Exam URL Block End\r?\n?/g, '\r\n');
}

function buildExamBlockSection(blockedTargets) {
    const lines = [
        EXAM_URL_BLOCK_START,
        '# Managed by LabDesk Exam Mode'
    ];

    blockedTargets.forEach((target) => {
        lines.push(`127.0.0.1 ${target}`);
        lines.push(`::1 ${target}`);
    });

    lines.push(EXAM_URL_BLOCK_END);
    return lines.join('\r\n');
}

function flushDnsCache() {
    if (process.platform !== 'win32') {
        return Promise.resolve();
    }

    return new Promise((resolve) => {
        const flushProcess = spawn('cmd.exe', ['/c', 'ipconfig', '/flushdns'], {
            windowsHide: true
        });

        flushProcess.on('error', () => resolve());
        flushProcess.on('exit', () => resolve());
    });
}

async function writeHostsFileElevated(hostsPath, hostsContent) {
    const tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'labdesk-hosts-'));
    const contentPath = path.join(tempDir, 'hosts-content.txt');
    const scriptPath = path.join(tempDir, 'apply-hosts.ps1');

    const scriptContent = [
        "param(",
        "    [string]$HostsPath,",
        "    [string]$ContentPath",
        ")",
        "$ErrorActionPreference = 'Stop'",
        "$content = Get-Content -LiteralPath $ContentPath -Raw",
        "[System.IO.File]::WriteAllText($HostsPath, $content, [System.Text.Encoding]::ASCII)",
        "try {",
        "    ipconfig /flushdns | Out-Null",
        "} catch {",
        "    # Ignore DNS flush failures and continue.",
        "}",
        "exit 0"
    ].join('\r\n');

    await fs.promises.writeFile(contentPath, hostsContent, 'utf8');
    await fs.promises.writeFile(scriptPath, scriptContent, 'utf8');

    const encodedCommand = Buffer.from([
        "$ErrorActionPreference = 'Stop'",
        "$scriptPath = $env:LABDESK_SCRIPT_PATH",
        "$hostsPath = $env:LABDESK_HOSTS_PATH",
        "$contentPath = $env:LABDESK_CONTENT_PATH",
        "$innerArgs = @(",
        "    '-NoProfile',",
        "    '-ExecutionPolicy', 'Bypass',",
        "    '-File', $scriptPath,",
        "    '-HostsPath', $hostsPath,",
        "    '-ContentPath', $contentPath",
        ")",
        "$process = Start-Process -FilePath powershell.exe -Verb RunAs -WindowStyle Hidden -Wait -PassThru -ArgumentList $innerArgs",
        "if ($null -eq $process) {",
        "    exit 1",
        "}",
        "exit $process.ExitCode"
    ].join('\r\n'), 'utf16le').toString('base64');

    try {
        const exitCode = await new Promise((resolve, reject) => {
            const child = spawn('powershell.exe', [
                '-NoProfile',
                '-ExecutionPolicy', 'Bypass',
                '-EncodedCommand', encodedCommand
            ], {
                windowsHide: true,
                env: {
                    ...process.env,
                    LABDESK_SCRIPT_PATH: scriptPath,
                    LABDESK_HOSTS_PATH: hostsPath,
                    LABDESK_CONTENT_PATH: contentPath
                }
            });

            let stderr = '';

            child.stderr.on('data', (chunk) => {
                stderr += chunk.toString();
            });

            child.on('error', reject);
            child.on('exit', (code) => {
                if (code === 0) {
                    resolve(0);
                    return;
                }

                reject(new Error(stderr.trim() || `Elevated hosts update failed with code ${code}`));
            });
        });

        return exitCode === 0;
    } finally {
        await fs.promises.rm(tempDir, { recursive: true, force: true }).catch(() => { });
    }
}

async function applyExamUrlBlocks(blockedTargets) {
    const normalizedTargets = normalizeExamBlockedTargets(blockedTargets);
    if (normalizedTargets.length === 0) {
        return clearExamUrlBlocks();
    }

    const hostsPath = getHostsFilePath();
    const currentHosts = await fs.promises.readFile(hostsPath, 'utf8');
    const cleanedHosts = removeExamBlockSection(currentHosts).trimEnd();
    const prefix = cleanedHosts ? `${cleanedHosts}\r\n\r\n` : '';
    const nextHosts = `${prefix}${buildExamBlockSection(normalizedTargets)}\r\n`;

    try {
        await fs.promises.writeFile(hostsPath, nextHosts, 'utf8');
    } catch (error) {
        if (error.code === 'EACCES' || error.code === 'EPERM') {
            const elevatedOk = await writeHostsFileElevated(hostsPath, nextHosts);
            if (!elevatedOk) {
                throw error;
            }
        } else {
            throw error;
        }
    }
    await flushDnsCache();

    examUrlBlockState = {
        active: true,
        blockedTargets: normalizedTargets
    };

    return {
        success: true,
        active: true,
        blockedTargets: normalizedTargets
    };
}

async function clearExamUrlBlocks() {
    const hostsPath = getHostsFilePath();

    try {
        const currentHosts = await fs.promises.readFile(hostsPath, 'utf8');
        const cleanedHosts = removeExamBlockSection(currentHosts);

        if (cleanedHosts !== currentHosts) {
            try {
                await fs.promises.writeFile(hostsPath, cleanedHosts, 'utf8');
            } catch (error) {
                if (error.code === 'EACCES' || error.code === 'EPERM') {
                    const elevatedOk = await writeHostsFileElevated(hostsPath, cleanedHosts);
                    if (!elevatedOk) {
                        throw error;
                    }
                } else {
                    throw error;
                }
            }
        }

        await flushDnsCache();
    } catch (error) {
        if (error.code !== 'ENOENT') {
            throw error;
        }
    }

    examUrlBlockState = {
        active: false,
        blockedTargets: []
    };

    return {
        success: true,
        active: false,
        blockedTargets: []
    };
}

function isWindowsAdmin() {
    if (process.platform !== 'win32') {
        return false;
    }

    try {
        const { execSync } = require('child_process');
        execSync('net session', { stdio: 'ignore', windowsHide: true });
        return true;
    } catch (_error) {
        return false;
    }
}

function parseTeacherServerHost(serverUrl) {
    const value = String(serverUrl || '').trim();
    if (!value) {
        return null;
    }

    try {
        const parsed = new URL(value.includes('://') ? value : `http://${value}`);
        const host = parsed.hostname;
        if (!host) {
            return null;
        }

        if (host === 'localhost') {
            return '127.0.0.1';
        }

        return host;
    } catch (_error) {
        return null;
    }
}

function buildExamInternetLockScript(teacherHost, enable) {
    const safeHost = String(teacherHost || '').replace(/'/g, "''");

    if (!enable) {
        return [
            "$ErrorActionPreference = 'Stop'",
            `Get-NetFirewallRule -DisplayName '${EXAM_INTERNET_LOCK_RULE_PREFIX}*' -ErrorAction SilentlyContinue | Remove-NetFirewallRule`,
            'Set-NetFirewallProfile -Profile Private,Public,Domain -DefaultOutboundAction Allow -NotifyOnListen False -ErrorAction SilentlyContinue',
            'exit 0'
        ].join('\r\n');
    }

    return [
        "$ErrorActionPreference = 'Stop'",
        `$teacherHost = '${safeHost}'`,
        `Get-NetFirewallRule -DisplayName '${EXAM_INTERNET_LOCK_RULE_PREFIX}*' -ErrorAction SilentlyContinue | Remove-NetFirewallRule`,
        '$addresses = New-Object System.Collections.Generic.List[string]',
        "if ($teacherHost -match '^[0-9.:]+$') {",
        '    [void]$addresses.Add($teacherHost)',
        '} else {',
        '    try {',
        '        [System.Net.Dns]::GetHostAddresses($teacherHost) | Where-Object {',
        '            $_.AddressFamily -eq [System.Net.Sockets.AddressFamily]::InterNetwork',
        '        } | ForEach-Object { [void]$addresses.Add($_.ToString()) }',
        '    } catch { }',
        '}',
        'if ($addresses.Count -eq 0) {',
        '    [void]$addresses.Add($teacherHost)',
        '}',
        '$idx = 0',
        'foreach ($addr in ($addresses | Select-Object -Unique)) {',
        '    $idx++',
        `    New-NetFirewallRule -DisplayName "${EXAM_INTERNET_LOCK_RULE_PREFIX} Allow Teacher $idx" -Direction Outbound -Action Allow -RemoteAddress $addr -Enabled True -Profile Any | Out-Null`,
        '}',
        `New-NetFirewallRule -DisplayName "${EXAM_INTERNET_LOCK_RULE_PREFIX} Allow LAN" -Direction Outbound -Action Allow -RemoteAddress LocalSubnet -Enabled True -Profile Any | Out-Null`,
        `New-NetFirewallRule -DisplayName "${EXAM_INTERNET_LOCK_RULE_PREFIX} Allow Loopback" -Direction Outbound -Action Allow -RemoteAddress 127.0.0.0/8 -Enabled True -Profile Any | Out-Null`,
        // --- CRITICAL: keep Windows' own app-authentication path open ---
        // When outbound is blocked, Windows can't reach certificate-revocation (OCSP/CRL),
        // Authenticode and SmartScreen servers, so it refuses to LAUNCH ANY app with
        // "Your Internet security settings prevented one or more files from being opened"
        // (the bug that bricked lab PCs). We allow ONLY the specific Windows security
        // services/processes that do those checks — students still can't browse (their
        // browser process stays blocked), but the OS can verify apps and they open fine.
        `New-NetFirewallRule -DisplayName "${EXAM_INTERNET_LOCK_RULE_PREFIX} Allow DNS UDP" -Direction Outbound -Action Allow -Protocol UDP -RemotePort 53 -Enabled True -Profile Any | Out-Null`,
        `New-NetFirewallRule -DisplayName "${EXAM_INTERNET_LOCK_RULE_PREFIX} Allow DNS TCP" -Direction Outbound -Action Allow -Protocol TCP -RemotePort 53 -Enabled True -Profile Any | Out-Null`,
        // These run inside svchost — scoping by -Service lets exactly these services out,
        // NOT all of svchost (so it isn't a hole for data exfiltration).
        `New-NetFirewallRule -DisplayName "${EXAM_INTERNET_LOCK_RULE_PREFIX} Allow CryptSvc" -Direction Outbound -Action Allow -Service CryptSvc -Enabled True -Profile Any | Out-Null`,
        `New-NetFirewallRule -DisplayName "${EXAM_INTERNET_LOCK_RULE_PREFIX} Allow NlaSvc" -Direction Outbound -Action Allow -Service NlaSvc -Enabled True -Profile Any | Out-Null`,
        `New-NetFirewallRule -DisplayName "${EXAM_INTERNET_LOCK_RULE_PREFIX} Allow Dnscache" -Direction Outbound -Action Allow -Service Dnscache -Enabled True -Profile Any | Out-Null`,
        `New-NetFirewallRule -DisplayName "${EXAM_INTERNET_LOCK_RULE_PREFIX} Allow SmartScreen" -Direction Outbound -Action Allow -Program "$env:SystemRoot\\System32\\smartscreen.exe" -Enabled True -Profile Any | Out-Null`,
        'Set-NetFirewallProfile -Profile Private,Public,Domain -DefaultOutboundAction Block -Enabled True -NotifyOnListen False',
        'exit 0'
    ].join('\r\n');
}

async function runPowerShellScriptFile(scriptPath, requireElevation) {
    const useElevation = requireElevation && !isWindowsAdmin();

    if (!useElevation) {
        return new Promise((resolve, reject) => {
            const child = spawn('powershell.exe', [
                '-NoProfile',
                '-ExecutionPolicy', 'Bypass',
                '-File', scriptPath
            ], { windowsHide: true });

            let stderr = '';
            child.stderr.on('data', (chunk) => {
                stderr += chunk.toString();
            });
            child.on('error', reject);
            child.on('exit', (code) => {
                if (code === 0) {
                    resolve(0);
                    return;
                }

                reject(new Error(stderr.trim() || `PowerShell failed with code ${code}`));
            });
        });
    }

    const encodedCommand = Buffer.from([
        "$ErrorActionPreference = 'Stop'",
        "$scriptPath = $env:LABDESK_SCRIPT_PATH",
        "$process = Start-Process -FilePath powershell.exe -Verb RunAs -WindowStyle Hidden -Wait -PassThru -ArgumentList @(",
        "    '-NoProfile',",
        "    '-ExecutionPolicy', 'Bypass',",
        "    '-File', $scriptPath",
        ")",
        "if ($null -eq $process) { exit 1 }",
        "exit $process.ExitCode"
    ].join('\r\n'), 'utf16le').toString('base64');

    return new Promise((resolve, reject) => {
        const child = spawn('powershell.exe', [
            '-NoProfile',
            '-ExecutionPolicy', 'Bypass',
            '-EncodedCommand', encodedCommand
        ], {
            windowsHide: true,
            env: {
                ...process.env,
                LABDESK_SCRIPT_PATH: scriptPath
            }
        });

        let stderr = '';
        child.stderr.on('data', (chunk) => {
            stderr += chunk.toString();
        });
        child.on('error', reject);
        child.on('exit', (code) => {
            if (code === 0) {
                resolve(0);
                return;
            }

            reject(new Error(stderr.trim() || `Elevated PowerShell failed with code ${code}`));
        });
    });
}

async function executeExamInternetLockScript(scriptContent) {
    const tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'labdesk-internet-lock-'));
    const scriptPath = path.join(tempDir, 'internet-lock.ps1');

    try {
        await fs.promises.writeFile(scriptPath, scriptContent, 'utf8');
        await runPowerShellScriptFile(scriptPath, true);
        return true;
    } finally {
        await fs.promises.rm(tempDir, { recursive: true, force: true }).catch(() => { });
    }
}

async function applyExamInternetLock(serverUrl) {
    if (process.platform !== 'win32') {
        throw new Error('Internet Lock is only supported on Windows.');
    }

    const teacherHost = parseTeacherServerHost(serverUrl);
    if (!teacherHost) {
        throw new Error('Invalid teacher server address.');
    }

    const scriptContent = buildExamInternetLockScript(teacherHost, true);
    // Mark BEFORE we change the firewall, so even a crash mid-apply leaves a trail to restore.
    writeSystemLockMarker({ firewall: true, teacherHost });
    await executeExamInternetLockScript(scriptContent);

    examInternetLockState = {
        active: true,
        teacherHost
    };

    return {
        success: true,
        active: true,
        teacherHost
    };
}

async function clearExamInternetLock() {
    if (process.platform !== 'win32') {
        examInternetLockState = { active: false, teacherHost: null };
        return { success: true, active: false };
    }

    const scriptContent = buildExamInternetLockScript(null, false);
    await executeExamInternetLockScript(scriptContent);

    examInternetLockState = {
        active: false,
        teacherHost: null
    };

    return {
        success: true,
        active: false
    };
}

function buildExamDeviceLockApplyScript(options) {
    const usbLock = Boolean(options && options.usbLock);
    const bluetoothLock = Boolean(options && options.bluetoothLock);
    const wifiTransferLock = Boolean(options && options.wifiTransferLock);
    const statePath = EXAM_DEVICE_LOCK_STATE_FILE.replace(/'/g, "''");

    return [
        "$ErrorActionPreference = 'Continue'",
        `$statePath = '${statePath}'`,
        `$usbLock = ${usbLock ? '$true' : '$false'}`,
        `$bluetoothLock = ${bluetoothLock ? '$true' : '$false'}`,
        `$wifiTransferLock = ${wifiTransferLock ? '$true' : '$false'}`,
        '$state = @{',
        "    usb = $null",
        "    wpd = $null",
        '    bluetooth = @()',
        '    services = @()',
        '    wifiDirectAdapters = @()',
        '    nearShare = $false',
        '}',
        'if (Test-Path -LiteralPath $statePath) {',
        '    Remove-Item -LiteralPath $statePath -Force -ErrorAction SilentlyContinue',
        '}',
        '# Save initial state file so clear can restore even if later steps fail',
        '$state | ConvertTo-Json -Depth 6 | Set-Content -LiteralPath $statePath -Encoding UTF8 -ErrorAction SilentlyContinue',
        'function Save-ServiceState([string]$Name) {',
        '    $svc = Get-Service -Name $Name -ErrorAction SilentlyContinue',
        '    if ($null -eq $svc) { return }',
        '    $state.services += @{ name = $Name; startType = [string]$svc.StartType; wasRunning = ($svc.Status -eq "Running") }',
        '    if ($svc.Status -eq "Running") {',
        '        Stop-Service -Name $Name -Force -ErrorAction SilentlyContinue',
        '    }',
        '    Set-Service -Name $Name -StartupType Disabled -ErrorAction SilentlyContinue',
        '}',
        'if ($usbLock) {',
        "    $usbReg = 'HKLM:\\SYSTEM\\CurrentControlSet\\Services\\USBSTOR'",
        '    $curUsb = (Get-ItemProperty -Path $usbReg -Name Start -ErrorAction SilentlyContinue).Start',
        '    # NEVER record the locked value (4) as the "original" — if USB is already',
        '    # locked (a re-apply / leftover state), the true default is 3, otherwise',
        '    # clearing would leave the pendrive disabled forever.',
        '    if ($null -eq $curUsb -or $curUsb -eq 4) { $state.usb = 3 } else { $state.usb = $curUsb }',
        '    Set-ItemProperty -Path $usbReg -Name Start -Value 4 -Type DWord -ErrorAction SilentlyContinue',
        "    $wpdReg = 'HKLM:\\SYSTEM\\CurrentControlSet\\Services\\WPDBusEnum'",
        '    if (Test-Path -LiteralPath $wpdReg) {',
        '        $curWpd = (Get-ItemProperty -Path $wpdReg -Name Start -ErrorAction SilentlyContinue).Start',
        '        if ($null -eq $curWpd -or $curWpd -eq 4) { $state.wpd = 3 } else { $state.wpd = $curWpd }',
        '        Set-ItemProperty -Path $wpdReg -Name Start -Value 4 -Type DWord -ErrorAction SilentlyContinue',
        '    }',
        '    # Save state after USB lock so it can be restored if later steps fail',
        '    $state | ConvertTo-Json -Depth 6 | Set-Content -LiteralPath $statePath -Encoding UTF8 -ErrorAction SilentlyContinue',
        '}',
        'if ($bluetoothLock) {',
        '    Get-PnpDevice -Class Bluetooth -ErrorAction SilentlyContinue | Where-Object {',
        '        $_.Status -eq "OK"',
        '    } | ForEach-Object {',
        '        if ($_.InstanceId) {',
        '            $state.bluetooth += $_.InstanceId',
        '            Disable-PnpDevice -InstanceId $_.InstanceId -Confirm:$false -ErrorAction SilentlyContinue',
        '        }',
        '    }',
        "    Save-ServiceState 'bthserv'",
        '    $state | ConvertTo-Json -Depth 6 | Set-Content -LiteralPath $statePath -Encoding UTF8 -ErrorAction SilentlyContinue',
        '}',
        'if ($wifiTransferLock) {',
        "    Save-ServiceState 'icssvc'",
        "    $nearSharePolicy = 'HKLM:\\SOFTWARE\\Policies\\Microsoft\\Windows\\NearShare'",
        '    if (-not (Test-Path -LiteralPath $nearSharePolicy)) {',
        '        New-Item -Path $nearSharePolicy -Force -ErrorAction SilentlyContinue | Out-Null',
        '    }',
        '    $state.nearShare = $true',
        '    Set-ItemProperty -Path $nearSharePolicy -Name AllowNearbySharing -Value 0 -Type DWord -ErrorAction SilentlyContinue',
        '    Get-NetAdapter -ErrorAction SilentlyContinue | Where-Object {',
        '        $_.InterfaceDescription -match "Wi-Fi Direct|WiFi Direct|Microsoft Wi-Fi Direct"',
        '    } | ForEach-Object {',
        '        if ($_.Name) {',
        '            $state.wifiDirectAdapters += $_.Name',
        '            Disable-NetAdapter -Name $_.Name -Confirm:$false -ErrorAction SilentlyContinue',
        '        }',
        '    }',
        '}',
        '# Final state save with all collected data',
        '$state | ConvertTo-Json -Depth 6 | Set-Content -LiteralPath $statePath -Encoding UTF8 -ErrorAction SilentlyContinue',
        'exit 0'
    ].join('\r\n');
}

function buildExamDeviceLockClearScript() {
    const statePath = EXAM_DEVICE_LOCK_STATE_FILE.replace(/'/g, "''");

    return [
        "$ErrorActionPreference = 'Continue'",
        `$statePath = '${statePath}'`,
        "$usbReg = 'HKLM:\\SYSTEM\\CurrentControlSet\\Services\\USBSTOR'",
        "$wpdReg = 'HKLM:\\SYSTEM\\CurrentControlSet\\Services\\WPDBusEnum'",
        '$state = $null',
        'if (Test-Path -LiteralPath $statePath) {',
        '    try { $state = Get-Content -LiteralPath $statePath -Raw | ConvertFrom-Json } catch { $state = $null }',
        '}',
        '# ALWAYS bring USB storage back to a working value. If we have no saved state',
        '# (lost/crash) or it somehow recorded the locked value, fall back to the',
        '# Windows default (3) so a pendrive is never left permanently disabled.',
        '$usbRestore = 3',
        'if ($null -ne $state -and $null -ne $state.usb -and [int]$state.usb -ne 4) { $usbRestore = [int]$state.usb }',
        'Set-ItemProperty -Path $usbReg -Name Start -Value $usbRestore -Type DWord -ErrorAction SilentlyContinue',
        '$wpdRestore = 3',
        'if ($null -ne $state -and $null -ne $state.wpd -and [int]$state.wpd -ne 4) { $wpdRestore = [int]$state.wpd }',
        'if (Test-Path -LiteralPath $wpdReg) {',
        '    Set-ItemProperty -Path $wpdReg -Name Start -Value $wpdRestore -Type DWord -ErrorAction SilentlyContinue',
        '}',
        '# Rescan hardware so an already-inserted pendrive mounts without a re-plug.',
        'try { & pnputil /scan-devices | Out-Null } catch { }',
        '# --- Bluetooth recovery — ALWAYS runs, even if the saved state was lost, so the',
        '#     Bluetooth radio/toggle is never left disabled after an exam. ---',
        '# 1) Re-enable the exact devices we disabled (when we still have the saved list).',
        'if ($null -ne $state -and $state.bluetooth) {',
        '    foreach ($instanceId in $state.bluetooth) {',
        '        Enable-PnpDevice -InstanceId $instanceId -Confirm:$false -ErrorAction SilentlyContinue',
        '    }',
        '}',
        '# 2) Belt-and-suspenders: enable ANY Bluetooth-class device still not OK, so the',
        '#    radio reappears even if the state file was lost or an instance id changed.',
        'Get-PnpDevice -Class Bluetooth -ErrorAction SilentlyContinue | Where-Object { $_.Status -ne "OK" } | ForEach-Object {',
        '    if ($_.InstanceId) { Enable-PnpDevice -InstanceId $_.InstanceId -Confirm:$false -ErrorAction SilentlyContinue }',
        '}',
        '# 3) Ensure the Bluetooth Support Service can run so the radio/toggle returns.',
        '$bthsvc = Get-Service -Name "bthserv" -ErrorAction SilentlyContinue',
        'if ($null -ne $bthsvc) {',
        '    if ($bthsvc.StartType -eq "Disabled") { Set-Service -Name "bthserv" -StartupType Manual -ErrorAction SilentlyContinue }',
        '    Start-Service -Name "bthserv" -ErrorAction SilentlyContinue',
        '}',
        '# 4) Rescan so the re-enabled radio comes back without a reboot.',
        'try { & pnputil /scan-devices | Out-Null } catch { }',
        '# The rest restores recorded services / Near Share / Wi-Fi Direct (needs saved state).',
        'if ($null -eq $state) { Remove-Item -LiteralPath $statePath -Force -ErrorAction SilentlyContinue; exit 0 }',
        'if ($state.services) {',
        '    foreach ($svcState in $state.services) {',
        '        if (-not $svcState.name) { continue }',
        '        Set-Service -Name $svcState.name -StartupType $svcState.startType -ErrorAction SilentlyContinue',
        '        if ($svcState.wasRunning) {',
        '            Start-Service -Name $svcState.name -ErrorAction SilentlyContinue',
        '        }',
        '    }',
        '}',
        'if ($state.nearShare) {',
        "    $nearSharePolicy = 'HKLM:\\SOFTWARE\\Policies\\Microsoft\\Windows\\NearShare'",
        '    Remove-ItemProperty -Path $nearSharePolicy -Name AllowNearbySharing -ErrorAction SilentlyContinue',
        '}',
        'if ($state.wifiDirectAdapters) {',
        '    foreach ($adapterName in $state.wifiDirectAdapters) {',
        '        Enable-NetAdapter -Name $adapterName -Confirm:$false -ErrorAction SilentlyContinue',
        '    }',
        '}',
        'Remove-Item -LiteralPath $statePath -Force -ErrorAction SilentlyContinue',
        'exit 0'
    ].join('\r\n');
}

async function executePowerShellScriptContent(scriptContent) {
    const tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'labdesk-ps-'));
    const scriptPath = path.join(tempDir, 'run.ps1');

    try {
        await fs.promises.writeFile(scriptPath, scriptContent, 'utf8');
        await runPowerShellScriptFile(scriptPath, true);
        return true;
    } finally {
        await fs.promises.rm(tempDir, { recursive: true, force: true }).catch(() => { });
    }
}

async function applyExamDeviceLocks(options) {
    if (process.platform !== 'win32') {
        throw new Error('Device locks are only supported on Windows.');
    }

    const usbLock = Boolean(options && options.usbLock);
    const bluetoothLock = Boolean(options && options.bluetoothLock);
    const wifiTransferLock = Boolean(options && options.wifiTransferLock);

    if (!usbLock && !bluetoothLock && !wifiTransferLock) {
        return clearExamDeviceLocks();
    }

    const scriptContent = buildExamDeviceLockApplyScript({ usbLock, bluetoothLock, wifiTransferLock });
    writeSystemLockMarker({ devices: true, usbLock, bluetoothLock, wifiTransferLock });
    await executePowerShellScriptContent(scriptContent);

    examDeviceLockState = {
        active: true,
        usbLock,
        bluetoothLock,
        wifiTransferLock
    };

    return {
        success: true,
        active: true,
        usbLock,
        bluetoothLock,
        wifiTransferLock
    };
}

async function clearExamDeviceLocks() {
    if (process.platform !== 'win32') {
        examDeviceLockState = {
            active: false,
            usbLock: false,
            bluetoothLock: false,
            wifiTransferLock: false
        };
        return { success: true, active: false };
    }

    const scriptContent = buildExamDeviceLockClearScript();
    await executePowerShellScriptContent(scriptContent);

    examDeviceLockState = {
        active: false,
        usbLock: false,
        bluetoothLock: false,
        wifiTransferLock: false
    };

    return {
        success: true,
        active: false
    };
}

function getRemoteControlHelperPath() {
    const candidate = path.join(__dirname, 'control-helper.ps1');
    // When the app is packaged, `__dirname` is inside `app.asar`, which
    // PowerShell cannot read. electron-builder mirrors files listed in
    // `asarUnpack` to `app.asar.unpacked`, so swap the segment when needed.
    if (candidate.includes(`${path.sep}app.asar${path.sep}`)) {
        return candidate.replace(
            `${path.sep}app.asar${path.sep}`,
            `${path.sep}app.asar.unpacked${path.sep}`
        );
    }
    return candidate;
}

function getRemoteControlStatus() {
    return {
        ready: remoteControlHelperReady,
        running: Boolean(remoteControlHelperProcess && !remoteControlHelperProcess.killed),
        error: remoteControlHelperError,
        queuedCommands: remoteControlCommandQueue.length,
        platform: process.platform
    };
}

function flushRemoteControlCommandQueue() {
    if (!remoteControlHelperProcess || !remoteControlHelperReady) {
        return;
    }

    if (!remoteControlHelperProcess.stdin || !remoteControlHelperProcess.stdin.writable) {
        return;
    }

    while (remoteControlCommandQueue.length > 0) {
        const payload = normalizeRemoteControlPayload(remoteControlCommandQueue.shift());
        if (!payload) {
            continue;
        }

        remoteControlHelperProcess.stdin.write(`${JSON.stringify(payload)}\n`);
    }
}

function handleRemoteControlHelperOutput(chunk) {
    remoteControlHelperBuffer += chunk.toString();

    const lines = remoteControlHelperBuffer.split(/\r?\n/);
    remoteControlHelperBuffer = lines.pop() || '';

    lines.forEach((rawLine) => {
        const line = rawLine.trim();
        if (!line) {
            return;
        }

        if (line === 'READY') {
            remoteControlHelperReady = true;
            remoteControlHelperError = null;
            console.log('[REMOTE CONTROL] Windows input helper ready');
            flushRemoteControlCommandQueue();
            return;
        }

        console.log(`[REMOTE CONTROL HELPER] ${line}`);
    });
}

function startRemoteControlHelper() {
    if (process.platform !== 'win32') {
        remoteControlHelperError = 'Remote control helper is only supported on Windows';
        console.warn('[REMOTE CONTROL] ' + remoteControlHelperError);
        return false;
    }

    if (remoteControlHelperProcess) {
        return true;
    }

    const helperPath = getRemoteControlHelperPath();
    remoteControlHelperBuffer = '';
    remoteControlHelperReady = false;
    remoteControlHelperError = null;

    if (!fs.existsSync(helperPath)) {
        remoteControlHelperError = `Remote control helper script not found at ${helperPath}`;
        console.error('[REMOTE CONTROL] ' + remoteControlHelperError);
        return false;
    }

    console.log('[REMOTE CONTROL] Starting input helper:', helperPath);

    remoteControlHelperProcess = spawn('powershell.exe', [
        '-NoLogo',
        '-NoProfile',
        '-ExecutionPolicy', 'Bypass',
        '-STA',
        '-File', helperPath
    ], {
        windowsHide: true
    });

    if (remoteControlHelperProcess.stdin) {
        remoteControlHelperProcess.stdin.setDefaultEncoding('utf8');
    }

    remoteControlHelperProcess.stdout.on('data', handleRemoteControlHelperOutput);

    remoteControlHelperProcess.stderr.on('data', (chunk) => {
        const message = chunk.toString().trim();
        if (message) {
            remoteControlHelperError = message;
            console.error(`[REMOTE CONTROL HELPER] ${message}`);
        }
    });

    remoteControlHelperProcess.on('error', (error) => {
        remoteControlHelperError = error.message;
        remoteControlHelperReady = false;
        remoteControlHelperProcess = null;
        console.error('[REMOTE CONTROL] Failed to start input helper:', error);
    });

    remoteControlHelperProcess.on('exit', (code, signal) => {
        console.warn(`[REMOTE CONTROL] Input helper exited with code ${code} signal ${signal}`);
        remoteControlHelperReady = false;
        remoteControlHelperProcess = null;
        remoteControlHelperBuffer = '';

        if (code !== 0) {
            remoteControlHelperError = `Input helper exited with code ${code}`;
        }
    });

    return true;
}

function stopRemoteControlHelper() {
    if (!remoteControlHelperProcess) {
        return;
    }

    try {
        remoteControlHelperProcess.stdin.end();
    } catch (error) {
        // Ignore shutdown errors.
    }

    try {
        remoteControlHelperProcess.kill();
    } catch (error) {
        // Ignore shutdown errors.
    }

    remoteControlHelperProcess = null;
    remoteControlHelperReady = false;
    remoteControlHelperBuffer = '';
}

// ===== Local input block (while teacher is remotely controlling) =====
// Spawns input-block-helper.ps1 which installs low-level hooks that swallow the
// student's own physical mouse/keyboard while letting the teacher's injected
// input through. Killing the process (or the helper detecting our death)
// instantly restores input — so the student can never be permanently locked.
function getInputBlockHelperPath() {
    const candidate = path.join(__dirname, 'input-block-helper.ps1');
    if (candidate.includes(`${path.sep}app.asar${path.sep}`)) {
        return candidate.replace(
            `${path.sep}app.asar${path.sep}`,
            `${path.sep}app.asar.unpacked${path.sep}`
        );
    }
    return candidate;
}

function startLocalInputBlock() {
    if (process.platform !== 'win32') {
        return false;
    }
    if (inputBlockProcess) {
        return true; // already blocking
    }

    const helperPath = getInputBlockHelperPath();
    if (!fs.existsSync(helperPath)) {
        console.error('[INPUT BLOCK] helper script not found at', helperPath);
        return false;
    }

    try {
        inputBlockProcess = spawn('powershell.exe', [
            '-NoLogo', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-STA',
            '-File', helperPath, '-ParentPid', String(process.pid)
        ], { windowsHide: true });

        inputBlockProcess.on('exit', () => { inputBlockProcess = null; });
        inputBlockProcess.on('error', (error) => {
            console.error('[INPUT BLOCK] failed to start helper:', error);
            inputBlockProcess = null;
        });

        console.log('[INPUT BLOCK] Local mouse/keyboard blocked (teacher control active)');
        return true;
    } catch (error) {
        console.error('[INPUT BLOCK] spawn error:', error);
        inputBlockProcess = null;
        return false;
    }
}

function stopLocalInputBlock() {
    if (!inputBlockProcess) {
        return;
    }
    try {
        inputBlockProcess.kill();
    } catch (_) {
        // ignore
    }
    inputBlockProcess = null;
    console.log('[INPUT BLOCK] Local mouse/keyboard restored');
}

// Several situations want the student's physical input paused at once —
// remote control, a frozen screen, and teacher screen share. Reference-count
// them so releasing one never unblocks while another still needs it.
const inputBlockReasons = new Set();

function requestInputBlock(reason) {
    inputBlockReasons.add(reason);
    return startLocalInputBlock();
}

function releaseInputBlock(reason) {
    inputBlockReasons.delete(reason);
    if (inputBlockReasons.size === 0) {
        stopLocalInputBlock();
    }
}

ipcMain.handle('set-local-input-block', (_event, payload) => {
    const block = Boolean(payload && payload.block);
    if (block) {
        requestInputBlock('remote-control');
        return { ok: true, blocking: Boolean(inputBlockProcess) };
    }
    releaseInputBlock('remote-control');
    return { ok: true, blocking: Boolean(inputBlockProcess) };
});

function queueRemoteControlCommand(payload) {
    const normalizedPayload = normalizeRemoteControlPayload(payload);
    if (!normalizedPayload) {
        return;
    }

    if (!remoteControlHelperProcess) {
        startRemoteControlHelper();
    }

    if (!remoteControlHelperProcess || !remoteControlHelperReady || !remoteControlHelperProcess.stdin || !remoteControlHelperProcess.stdin.writable) {
        remoteControlCommandQueue.push(normalizedPayload);
        return;
    }

    remoteControlHelperProcess.stdin.write(`${JSON.stringify(normalizedPayload)}\n`);
}

function createWindow() {
    const startInTrayOnly = launchInBackground;

    mainWindow = new BrowserWindow({
        width: 500,
        height: 600,
        webPreferences: {
            nodeIntegration: true,
            contextIsolation: false,
            enableRemoteModule: true,
            plugins: true,
            // Keep the renderer running at full speed when minimized / hidden in the tray.
            // Otherwise Electron throttles background timers to ~1/sec, which stalls the
            // screen-capture and remote-control loops — the app looks "hanged" on minimize.
            backgroundThrottling: false
        },
        icon: getAppIconImage(),
        show: !startInTrayOnly,
        alwaysOnTop: false,
        frame: true
    });

    mainWindow.loadFile('index.html');
    // Belt-and-suspenders: also disable throttling on the live webContents.
    try { mainWindow.webContents.setBackgroundThrottling(false); } catch (_) { /* older Electron */ }

    mainWindow.once('ready-to-show', () => {
        if (startInTrayOnly && !mainWindow.isDestroyed()) {
            mainWindow.hide();
        } else if (process.argv.includes('--minimized')) {
            mainWindow.minimize();
        }
    });

    mainWindow.on('close', (event) => {
        if (isQuitting) {
            return;
        }
        event.preventDefault();
        if (!mainWindow.isDestroyed()) {
            mainWindow.hide();
        }
    });

    // Open DevTools in development
    if (process.argv.includes('--dev')) {
        mainWindow.webContents.openDevTools();
    }

    // Enable F12 to open DevTools
    mainWindow.webContents.on('before-input-event', (event, input) => {
        if (input.control && input.shift && input.key.toLowerCase() === 'i') {
            mainWindow.webContents.toggleDevTools();
        }
        if (input.key === 'F12') {
            mainWindow.webContents.toggleDevTools();
        }
    });

    mainWindow.on('blur', () => {
        if (teacherScreenShareWindowActive && mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.focus();
        }
    });

    // Tell the renderer when the window is minimized/restored. A minimized window has
    // its WebRTC desktop-capture stream throttled by Chromium (laggy video), so the
    // renderer stops WebRTC while minimized and the teacher falls back to the live JPEG
    // feed (screenshot-desktop, immune to minimize). Restoring resumes smooth video.
    const notifyVisibility = (minimized) => {
        if (mainWindow && !mainWindow.isDestroyed()) {
            try { mainWindow.webContents.send('window-visibility', { minimized }); } catch (_) { /* ignore */ }
        }
    };
    mainWindow.on('minimize', () => notifyVisibility(true));
    mainWindow.on('restore', () => notifyVisibility(false));
    mainWindow.on('hide', () => notifyVisibility(true));
    mainWindow.on('show', () => notifyVisibility(false));

    mainWindow.on('closed', () => {
        mainWindow = null;
    });
}

function createFreezeWindowForDisplay(display) {
    const win = new BrowserWindow({
        x: display.bounds.x,
        y: display.bounds.y,
        width: display.bounds.width,
        height: display.bounds.height,
        show: false,
        frame: false,
        kiosk: true,
        resizable: false,
        movable: false,
        minimizable: false,
        maximizable: false,
        closable: false,
        skipTaskbar: true,
        alwaysOnTop: true,
        focusable: true,
        backgroundColor: '#1f4db8',
        webPreferences: {
            nodeIntegration: false,
            contextIsolation: true,
            sandbox: true
        }
    });

    win.setMenuBarVisibility(false);
    win.setSkipTaskbar(true);
    win.setAlwaysOnTop(true, 'screen-saver');
    win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });

    win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(`
        <!doctype html>
        <html>
            <head>
                <meta charset="utf-8" />
                <meta name="viewport" content="width=device-width, initial-scale=1" />
                <title>Screen Frozen</title>
                <style>
                    html, body {
                        margin: 0;
                        width: 100%;
                        height: 100%;
                        overflow: hidden;
                        font-family: "Segoe UI", Arial, sans-serif;
                        background: #1f4db8;
                        color: #ffffff;
                    }
                    .wrap {
                        width: 100%;
                        height: 100%;
                        display: flex;
                        align-items: center;
                        justify-content: center;
                        flex-direction: column;
                        text-align: center;
                    }
                    h1 {
                        font-size: 48px;
                        margin: 0 0 12px;
                        letter-spacing: 0.5px;
                    }
                    p {
                        margin: 0;
                        font-size: 22px;
                        opacity: 0.95;
                    }
                </style>
            </head>
            <body>
                <div class="wrap">
                    <h1>Screen Frozen</h1>
                    <p>Your teacher has temporarily locked this device.</p>
                </div>
            </body>
        </html>
    `));

    win.on('blur', () => {
        if (!win.isDestroyed()) {
            win.focus();
        }
    });

    // Show the blue lock window reliably. We do NOT toggle setFullScreen + setKiosk
    // after showing (on Windows that combo can leave the window hidden) — kiosk is
    // already set at construction. ready-to-show is the normal trigger; the timeout
    // is a fallback because under sandbox + a data: URL it sometimes never fires.
    let revealed = false;
    const reveal = () => {
        if (revealed || win.isDestroyed()) {
            return;
        }
        revealed = true;
        try {
            win.setBounds(display.bounds);
            win.setAlwaysOnTop(true, 'screen-saver');
            win.showInactive();
            win.setAlwaysOnTop(true, 'screen-saver');
            win.show();
            win.focus();
        } catch (err) {
            console.error('[FREEZE] reveal failed:', err);
        }
    };
    win.once('ready-to-show', reveal);
    setTimeout(reveal, 400);

    return win;
}

function showFreezeOverlay() {
    if (freezeWindows.length) {
        return;
    }

    // Block the student's physical input so the Windows key / Ctrl+Esc / Alt+Tab
    // can't pop the Start menu or taskbar over the kiosk freeze window.
    requestInputBlock('freeze');

    const displays = screen.getAllDisplays();
    // Build each lock window defensively — if one display fails, the others still cover.
    freezeWindows = [];
    displays.forEach((display) => {
        try {
            freezeWindows.push(createFreezeWindowForDisplay(display));
        } catch (err) {
            console.error('[FREEZE] could not create lock window for a display:', err);
        }
    });
    console.log(`[FREEZE] lock overlay shown across ${freezeWindows.length}/${displays.length} display(s)`);

    // Keep the lock windows on top and visible. Re-assert alwaysOnTop + show only —
    // NOT setFullScreen/setKiosk (re-toggling those on Windows can hide the window).
    freezeEnforceInterval = setInterval(() => {
        freezeWindows = freezeWindows.filter((win) => !win.isDestroyed());
        freezeWindows.forEach((win) => {
            try {
                win.setAlwaysOnTop(true, 'screen-saver');
                if (!win.isVisible()) {
                    win.show();
                }
                win.focus();
            } catch (_) { /* ignore transient window errors */ }
        });
    }, 500);
}

function hideFreezeOverlay() {
    releaseInputBlock('freeze');

    if (freezeEnforceInterval) {
        clearInterval(freezeEnforceInterval);
        freezeEnforceInterval = null;
    }

    freezeWindows.forEach((win) => {
        if (!win.isDestroyed()) {
            try { win.destroy(); } catch (_) { /* ignore */ }
        }
    });
    freezeWindows = [];
}

function ensureMacScreenPermission() {
    if (process.platform !== 'darwin') return;
    try {
        const { systemPreferences, dialog } = require('electron');
        if (systemPreferences.getMediaAccessStatus('screen') === 'granted') return;
        dialog.showMessageBox({
            type: 'warning',
            title: 'Screen Recording Permission',
            message: 'LabDesk needs Screen Recording permission on macOS.',
            detail: 'Open System Settings > Privacy & Security > Screen Recording and enable LabDesk, then restart the app.',
            buttons: ['Open System Settings', 'Later'],
            defaultId: 0,
            cancelId: 1
        }).then((result) => {
            if (result.response === 0) {
                shell.openExternal('x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture');
            }
        }).catch(() => {});
    } catch (_error) { /* ignore */ }
}

app.on('ready', () => {
    registerLabDeskProtocol();

    // Installer hook: the NSIS installer runs `LabDeskStudent.exe --setup-autostart`
    // (already elevated during install) so the elevated auto-start Scheduled Task is
    // created at install time — no per-PC manual "run as administrator" step needed.
    if (process.argv.includes('--setup-autostart')) {
        try { setWindowsAutoStartTask(true, true); } catch (_) { /* logged inside */ }
        // Also register the app-independent SYSTEM safety-reset task (boot + logon).
        try { registerSafetyResetTask(); } catch (_) { /* logged inside */ }
        app.quit();
        return;
    }

    // Required on Windows so chat toast notifications show the app name
    // (instead of "electron.app.Electron") and appear in the Action Center.
    if (process.platform === 'win32') {
        app.setAppUserModelId('com.labdesk.student');
    }
    // Request admin elevation once at startup so firewall/device-lock operations
    // never show per-operation UAC prompts.
    if (process.platform === 'win32' && !isWindowsAdmin()) {
        const { execFileSync } = require('child_process');
        try {
            // IMPORTANT: only pass -ArgumentList when there ARE args. On a normal
            // double-click there are none, and `Start-Process -ArgumentList @()`
            // THROWS (empty array not allowed) — which previously aborted the
            // auto-elevation, leaving the app to run un-elevated / fail to open.
            const argv = process.argv.slice(1);
            const argListPart = argv.length
                ? `-ArgumentList @(${argv.map(a => `'${a.replace(/'/g, "''")}'`).join(',')}) `
                : '';
            execFileSync('powershell.exe', [
                '-NoProfile', '-ExecutionPolicy', 'Bypass',
                '-Command',
                `Start-Process -FilePath '${process.execPath.replace(/'/g, "''")}' ${argListPart}-Verb RunAs -WindowStyle Normal`
            ], { windowsHide: true });
        } catch (_) { /* ignore — user declined UAC, continue without admin */ }
        app.quit();
        return;
    }

    loadStudentPrefs();
    ensureMacScreenPermission();
    applyLoginItemSettingsFromPrefs(studentPrefs);
    launchInBackground = resolveLaunchInBackground();
    startRemoteControlHelper();

    // Make sure the app-independent SYSTEM safety-reset task exists (re-register in case
    // the install-time setup missed it). This task un-bricks the PC at every boot/logon
    // even if this app never launches again.
    try { registerSafetyResetTask(); } catch (_) { /* logged inside */ }

    // Keep the app process fully alive while its window is minimized / hidden in the
    // tray, so screen capture + remote control never stall when the LabDesk Student
    // window itself is minimized. This is the strongest "run in background" guarantee,
    // on top of the disable-*-backgrounding command-line switches.
    try {
        if (!powerSaveBlockerId || !powerSaveBlocker.isStarted(powerSaveBlockerId)) {
            powerSaveBlockerId = powerSaveBlocker.start('prevent-app-suspension');
        }
    } catch (_) { /* not fatal */ }

    // SAFETY NET: undo any leftover exam system locks (proxy / firewall / devices)
    // BEFORE the renderer can connect and re-receive an exam policy — so a crashed or
    // hard-killed session can never leave this PC unable to open apps. Capped at 15s so
    // a hung PowerShell never blocks startup; if an exam is active the teacher re-applies.
    Promise.race([
        selfHealSystemStateOnStartup(),
        new Promise((resolve) => setTimeout(resolve, 15000))
    ]).catch(() => { }).finally(() => {
        createTray();
        createWindow();
        startWatchdog();
    });
});

ipcMain.handle('get-student-startup-prefs', () => {
    return {
        prefs: { ...studentPrefs },
        launch: {
            background: Boolean(launchInBackground),
            packaged: app.isPackaged
        }
    };
});

ipcMain.handle('set-student-startup-prefs', (_event, nextPrefs) => {
    const saved = saveStudentPrefs(nextPrefs || {});
    updateTrayContextMenu();
    return { ok: true, prefs: saved };
});

app.on('window-all-closed', () => {
    if (process.platform === 'darwin') {
        return;
    }
    if (tray && !isQuitting) {
        return;
    }
    app.quit();
});

app.on('activate', () => {
    if (mainWindow === null || mainWindow.isDestroyed()) {
        createWindow();
    } else {
        showMainWindow();
    }
});

// Get screen size
ipcMain.handle('get-screen-size', () => {
    const primaryDisplay = screen.getPrimaryDisplay();
    return {
        width: primaryDisplay.size.width,
        height: primaryDisplay.size.height,
        scaleFactor: primaryDisplay.scaleFactor,
        displayId: String(primaryDisplay.id)
    };
});

ipcMain.handle('remote-control-status', () => getRemoteControlStatus());

// System-wide idle time in seconds (mouse/keyboard inactivity across ALL apps,
// not just this window) — used to mark the student "Away" after 5 min idle.
ipcMain.handle('get-system-idle-time', () => {
    try {
        return powerMonitor.getSystemIdleTime();
    } catch (_) {
        return 0;
    }
});

// Return the desktopCapturer source id for the primary screen so the renderer can
// open a silent (no picker) MediaStream for WebRTC preview video. desktopCapturer
// is main-process only on modern Electron.
ipcMain.handle('get-screen-capture-source-id', async () => {
    try {
        const sources = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: 1, height: 1 } });
        if (!sources || sources.length === 0) {
            return { ok: false, error: 'no-screen-sources' };
        }
        let chosen = sources[0];
        try {
            const primaryId = String(screen.getPrimaryDisplay().id);
            const match = sources.find((s) => String(s.display_id || '') === primaryId);
            if (match) chosen = match;
        } catch (_) { /* use first */ }
        return { ok: true, id: chosen.id };
    } catch (error) {
        return { ok: false, error: error.message };
    }
});

// Capture the primary screen as a JPEG in the MAIN process. desktopCapturer.getSources
// only exists in the main process on Electron 28 — doing it here (instead of the
// renderer's screenshot-desktop, which spawns a native process every frame) is far
// cheaper AND keeps working at full rate when the student window is minimized.
ipcMain.handle('capture-primary-screen-jpeg', async (_event, opts) => {
    try {
        const width = Math.max(160, Math.min(1920, Math.round((opts && opts.width) || 1280)));
        const height = Math.max(120, Math.round((opts && opts.height) || (width * 9 / 16)));
        const quality = Math.max(20, Math.min(100, Math.round((opts && opts.quality) || 60)));
        const displayId = opts && opts.displayId ? String(opts.displayId) : null;

        const sources = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width, height } });
        if (!sources || sources.length === 0) {
            return { ok: false, error: 'no-screen-sources' };
        }
        let chosen = sources[0];
        if (displayId) {
            const match = sources.find((s) => String(s.display_id || '') === displayId);
            if (match) chosen = match;
        }
        if (!chosen.thumbnail || chosen.thumbnail.isEmpty()) {
            return { ok: false, error: 'empty-thumbnail' };
        }
        return { ok: true, dataUrl: `data:image/jpeg;base64,${chosen.thumbnail.toJPEG(quality).toString('base64')}` };
    } catch (error) {
        return { ok: false, error: error.message };
    }
});

// Native desktop toast (bottom-right of screen) for incoming chat messages.
// Fires even when the student window is hidden in the tray; clicking the
// toast brings the window back to the front.
ipcMain.handle('show-chat-notification', (_event, payload) => {
    try {
        if (!Notification.isSupported()) {
            return { ok: false, reason: 'unsupported' };
        }
        const title = String((payload && payload.title) || 'New chat message').slice(0, 120);
        const body = String((payload && payload.body) || '').slice(0, 240);
        const notif = new Notification({ title, body, silent: false });
        notif.on('click', () => {
            try { showMainWindow(); } catch (_) { /* ignore */ }
        });
        notif.show();
        return { ok: true };
    } catch (error) {
        return { ok: false, error: error.message };
    }
});

// Kill a process by PID — used by Exam Mode "App Lockdown" to close a
// non-permitted app the student tried to use. Refuses to kill self.
ipcMain.handle('get-downloads-dir', () => {
    try {
        return app.getPath('downloads');
    } catch (_error) {
        return path.join(os.homedir(), 'Downloads');
    }
});

ipcMain.handle('kill-process', (_event, payload) => {
    const pid = parseInt(payload && payload.pid, 10);
    if (!pid || pid <= 0 || pid === process.pid) {
        return Promise.resolve({ ok: false, reason: 'invalid-or-self' });
    }
    if (process.platform === 'win32') {
        // Async (execFile, not execFileSync) so taskkill never blocks the main process
        // event loop — keeps App Lockdown's foreground polling fast and responsive.
        return new Promise((resolve) => {
            const { execFile } = require('child_process');
            execFile('taskkill', ['/PID', String(pid), '/F', '/T'], { windowsHide: true, timeout: 5000 }, (error) => {
                resolve(error ? { ok: false, error: error.message } : { ok: true });
            });
        });
    }
    // macOS / Linux: send SIGTERM, then SIGKILL if the process is still alive.
    return new Promise((resolve) => {
        try {
            process.kill(pid, 'SIGTERM');
        } catch (error) {
            resolve({ ok: false, error: error.message });
            return;
        }
        setTimeout(() => {
            try { process.kill(pid, 0); process.kill(pid, 'SIGKILL'); } catch (_error) { /* already gone */ }
            resolve({ ok: true });
        }, 2000);
    });
});

ipcMain.handle('exam-url-block-policy', async (_event, payload) => {
    try {
        if (payload && payload.active === false) {
            return await clearExamUrlBlocks();
        }

        return await applyExamUrlBlocks(payload && payload.blockedTargets ? payload.blockedTargets : []);
    } catch (error) {
        examUrlBlockState = {
            active: false,
            blockedTargets: []
        };

        return {
            success: false,
            active: false,
            error: error.message,
            blockedTargets: []
        };
    }
});

ipcMain.handle('exam-internet-lock-policy', async (_event, payload) => {
    try {
        if (!payload || payload.active === false) {
            return await clearExamInternetLock();
        }

        if (!payload.internetLock) {
            return { success: true, active: false };
        }

        return await applyExamInternetLock(payload.serverUrl);
    } catch (error) {
        examInternetLockState = {
            active: false,
            teacherHost: null
        };

        return {
            success: false,
            active: false,
            error: error.message
        };
    }
});

// ⚠️ HISTORY — DO NOT REINTRODUCE A SYSTEM PROXY.
// "Allow Only Listed Sites" was once implemented as a local whitelist proxy on
// 127.0.0.1:8717 that the WinINET SYSTEM PROXY (ProxyEnable/ProxyServer in HKCU+HKLM)
// was pointed at, combined with firewall DefaultOutboundAction=Block. When the app
// crashed or the PC was powered off, the machine was left pointing at a dead proxy with
// outbound blocked — Windows could then no longer do its Authenticode / SmartScreen /
// security-zone lookups, so NOTHING would launch ("Your Internet security settings
// prevented one or more files from being opened"). Lab PCs had to be re-imaged.
//
// The mode now lives in browser-policy.js and is enforced with Chrome/Edge/Firefox
// enterprise policy instead. Worst case if it is ever left applied: browsing is
// restricted. Windows still boots and every application still launches.
// NEVER touch ProxyEnable / ProxyServer / ProxySettingsPerUser here.

// One state for BOTH browser-policy modes (they are mutually exclusive at the teacher UI
// and share the same registry keys). mode: 'allow' (allow only listed) | 'block' (block
// listed) | null.
let examBrowserPolicyState = { active: false, mode: null, sites: [] };

// Browsers only read enterprise policy at launch (see BROWSER_EXE_NAMES in
// browser-policy.js), so a policy change is not actually in force until they restart.
// Immediate, no grace period: while the exam is running a student must be able to reach
// the allowed sites and nothing else.
function closeBrowsersNow() {
    if (process.platform !== 'win32') {
        return;
    }
    try {
        const { execFileSync } = require('child_process');
        browserPolicy.getCloseBrowserCommands().forEach((args) => {
            try {
                execFileSync('taskkill.exe', args, { windowsHide: true, timeout: 4000, stdio: 'ignore' });
            } catch (_) { /* not running — idempotent */ }
        });
    } catch (_) { /* ignore */ }
}

// NOTE: LabDesk deliberately does NOT reopen the browser after closing it. The student
// opens their own browser when they want to; that fresh launch reads and enforces the exam
// policy. Auto-opening a browser on the student PC when the teacher starts the timer was
// unwanted, so it was removed.

// Apply a browser-policy exam mode.
//   mode 'allow' -- Allow Only Listed Sites: block everything, allow only `sites`.
//   mode 'block' -- Block Listed Sites Only: block only `sites`, allow everything else.
// Both are enforced with Chrome/Edge/Firefox enterprise policy (DoH-proof), never a proxy
// or firewall.
async function applyExamBrowserPolicy(mode, sites) {
    if (process.platform !== 'win32') {
        throw new Error('Browser policy is only supported on Windows.');
    }
    if (mode !== 'allow' && mode !== 'block') {
        throw new Error(`Unknown browser policy mode: ${mode}`);
    }

    const domains = browserPolicy.normalizeAllowedDomains(sites);
    if (domains.length === 0) {
        // An empty list must never mean "block everything" (allow) or churn nothing (block).
        return clearExamBrowserPolicy();
    }

    // `wasActive` = a browser restriction was ALREADY in force before this call.
    const wasActive = examBrowserPolicyState.active;
    // Only disruptive when the effective policy actually CHANGES. The server re-sends the
    // exam policy on every reconnect; without this guard each re-send would kill the
    // student's browser again mid-exam.
    const unchanged = wasActive
        && examBrowserPolicyState.mode === mode
        && examBrowserPolicyState.sites.join(' ') === domains.join(' ');

    writeSystemLockMarker({ browserPolicy: mode, sites: domains });
    const applyScript = mode === 'allow'
        ? browserPolicy.buildBrowserAllowlistApplyScript(domains)
        : browserPolicy.buildBrowserBlocklistApplyScript(domains);
    await executePowerShellScriptContent(applyScript);
    try {
        if (mode === 'allow') { browserPolicy.applyFirefoxPolicy(domains); }
        else { browserPolicy.applyFirefoxBlockPolicy(domains); }
    } catch (_) { /* Firefox is optional */ }

    examBrowserPolicyState = { active: true, mode, sites: domains };

    // Close the browser whenever the effective policy CHANGES (first activation OR a
    // mid-exam switch of mode / site list). This is REQUIRED, not cosmetic: a running
    // browser reads enterprise policy only at launch and never refreshes it live — verified
    // that even `gpupdate /force` does not make a running Chrome pick up a new URLBlocklist /
    // URLAllowlist within ~50s. So if the teacher switches e.g. Block-List → Allow-Only
    // mid-exam, the ONLY way the new restriction takes effect is to close the browser so the
    // student reopens it under the new policy. `unchanged` skips redundant re-sends (e.g. the
    // server re-broadcasting the same policy on reconnect) so we don't kick the browser for
    // nothing. We never auto-reopen — the student opens their own browser.
    if (!unchanged) {
        closeBrowsersNow();
    }

    return { success: true, active: true, mode, sites: domains };
}

// Fast, dependable clear: reg.exe is a core Windows tool that starts in milliseconds and
// does purely local work, whereas spawning PowerShell costs ~0.5-1s per call and can hang.
// Deleting an absent key just returns exit 1, which keeps this idempotent.
// Returns { ok, removed } — `removed` counts keys that ACTUALLY existed, which tells the
// caller whether this machine was genuinely left in a restricted state.
function clearBrowserAllowlistViaReg() {
    let ok = true;
    let removed = 0;
    try {
        const { execFileSync } = require('child_process');
        browserPolicy.getClearRegCommands().forEach((args) => {
            try {
                execFileSync('reg.exe', args, { windowsHide: true, timeout: 4000, stdio: 'ignore' });
                removed++; // exit 0 = a key was really there and is now gone
            } catch (error) {
                // Exit code 1 = key not found (fine). Anything else is a real failure.
                if (error && error.status !== undefined && error.status !== 1) {
                    ok = false;
                }
            }
        });
    } catch (_) {
        ok = false;
    }
    return { ok, removed };
}

async function clearExamBrowserPolicy() {
    if (process.platform !== 'win32') {
        examBrowserPolicyState = { active: false, mode: null, sites: [] };
        return { success: true, active: false };
    }

    // reg.exe first (fast path). Only fall back to PowerShell if it reported trouble, so
    // the common case clears in milliseconds instead of seconds.
    if (!clearBrowserAllowlistViaReg().ok) {
        try {
            await executePowerShellScriptContent(browserPolicy.buildBrowserAllowlistClearScript());
        } catch (error) {
            examBrowserPolicyState = { active: false, mode: null, sites: [] };
            return { success: false, active: false, error: error.message };
        }
    }
    try { browserPolicy.clearFirefoxPolicy(); } catch (_) { /* best effort */ }

    examBrowserPolicyState = { active: false, mode: null, sites: [] };

    // We do NOT close the student's browser when the exam is reset — the teacher pressing
    // Reset must never make the student's open browser disappear. The policy keys are gone,
    // so any NEW browser window/tab launch is already unrestricted. A browser that stayed
    // open through the exam keeps the old restriction in-process only until the student
    // restarts it (browsers don't refresh policy live); harmless now that the exam is over.
    return { success: true, active: false };
}

// Synchronous clear for 'before-quit' — an async clear cannot finish before the
// process exits. Uses reg.exe (core Windows tool, always launches, purely local)
// rather than PowerShell so it stays fast and dependable at shutdown.
function restoreBrowserAllowlistSync() {
    if (process.platform !== 'win32') {
        return;
    }
    clearBrowserAllowlistViaReg();
    try { browserPolicy.clearFirefoxPolicy(); } catch (_) { /* ignore */ }
    examBrowserPolicyState = { active: false, mode: null, sites: [] };
    // NOTE: no closeBrowsersNow() here. This runs in 'before-quit', where killing the
    // student's browser would be gratuitous — the policy is gone, so the next browser
    // launch is already unrestricted, and startup self-heal covers the stale-browser case.
}

// Handles BOTH browser-policy exam modes. payload:
//   { active:true, mode:'allow'|'block', sites:[...] } to apply
//   { active:false } (or no mode/sites) to clear.
ipcMain.handle('exam-browser-policy', async (_event, payload) => {
    try {
        const mode = payload && payload.mode;
        const sites = (payload && payload.sites) || [];
        if (!payload || payload.active === false || (mode !== 'allow' && mode !== 'block') || sites.length === 0) {
            return await clearExamBrowserPolicy();
        }
        return await applyExamBrowserPolicy(mode, sites);
    } catch (error) {
        examBrowserPolicyState = { active: false, mode: null, sites: [] };
        return { success: false, active: false, error: error.message, sites: [] };
    }
});

// Synchronous firewall restore — the async clearExamInternetLock() can't finish
// during 'before-quit' (the process exits first), which could leave the machine with
// DefaultOutboundAction = Block. This guarantees outbound is re-allowed on every quit.
function restoreFirewallSync() {
    if (process.platform !== 'win32') {
        return;
    }
    try {
        const { execFileSync } = require('child_process');
        const script = buildExamInternetLockScript(null, false);
        execFileSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', script], { windowsHide: true, timeout: 8000 });
    } catch (_) { /* ignore */ }
}

// CRITICAL SAFETY NET — runs on EVERY launch, before the renderer can connect and
// (re)receive an exam policy. It UNCONDITIONALLY undoes the machine-wide change that
// can leave a PC unable to open apps ("Your Internet security settings prevented ...")
// if a previous session crashed / was hard-killed / uninstalled without cleaning up:
//   • Windows Firewall DefaultOutboundAction = Block (from exam "Block All Internet")
// Device locks (USB/Bluetooth) are only restored when we have evidence WE set them
// (a leftover state file), so we never override an admin's own USB policy.
// If an exam is genuinely running, the teacher re-pushes the policy right after connect.
// Run a small system tool (netsh) best-effort with a hard timeout. Used as the PRIMARY
// self-heal mechanism because netsh.exe is a core Windows tool that always launches and
// does purely-local work — it keeps working even when the PC is "bricked" (blocked
// outbound), unlike the PowerShell NetSecurity module which can be slow/unavailable.
function runToolQuiet(file, args) {
    return new Promise((resolve) => {
        try {
            const { execFile } = require('child_process');
            const child = execFile(file, args, { windowsHide: true, timeout: 8000 }, () => resolve());
            child.on('error', () => resolve());
        } catch (_) {
            resolve();
        }
    });
}

async function selfHealSystemStateOnStartup() {
    if (process.platform !== 'win32') {
        return;
    }

    // --- PRIMARY: netsh (robust even on a bricked PC) ---
    // Re-allow outbound traffic (undo any leftover DefaultOutboundAction=Block left by an
    // exam "Block All Internet" that wasn't cleaned up). netsh is a core Windows tool that
    // keeps working even when the PC is "bricked" (blocked outbound).
    await runToolQuiet('netsh', ['advfirewall', 'set', 'allprofiles', 'firewallpolicy', 'blockinbound,allowoutbound']);

    // Exam browser allow-list: cleared EARLY and via reg.exe, before the slower PowerShell
    // work below. A leftover allow-list blocks all browsing, and this whole function is
    // capped by a 15s race at the call site — running it late risked it being cut off.
    const leftover = clearBrowserAllowlistViaReg();
    try { browserPolicy.clearFirefoxPolicy(); } catch (_) { /* ignore */ }
    if (leftover.removed > 0) {
        // This PC really was left restricted (crash / hard-kill / power-off). Any browser
        // that auto-started at logon has already cached the now-deleted policy and would
        // keep enforcing it, so close it — the student's next launch reads a clean state.
        // Only done when leftovers were actually found, so a normal launch never disturbs
        // the student's browser.
        logAutoStart(`Self-heal: removed ${leftover.removed} leftover browser-policy key(s); closing browsers.`);
        closeBrowsersNow();
    }

    // --- BELT-AND-SUSPENDERS: the app's own PowerShell firewall restore (also removes our
    //     named exam firewall rules). Best-effort; failures are logged only. ---
    const runPs = async (label, script) => {
        try {
            await executePowerShellScriptContent(script);
        } catch (error) {
            logAutoStart(`self-heal ${label} failed: ${error && error.message ? error.message : error}`);
        }
    };
    await runPs('firewall', buildExamInternetLockScript(null, false));
    // Belt-and-suspenders for the reg.exe clear above (unconditional on every launch —
    // if an exam is genuinely running the teacher re-pushes the policy on reconnect).
    await runPs('browser-allowlist', browserPolicy.buildBrowserAllowlistClearScript());
    // Devices: only if a leftover lock-state file exists (never override admin USB policy).
    try {
        if (fs.existsSync(EXAM_DEVICE_LOCK_STATE_FILE)) {
            await runPs('devices', buildExamDeviceLockClearScript());
        }
    } catch (_) { /* ignore */ }

    examInternetLockState = { active: false, teacherHost: null };
    examUrlBlockState = { active: false, blockedTargets: [] };
    examDeviceLockState = { active: false, usbLock: false, bluetoothLock: false, wifiTransferLock: false };
    examBrowserPolicyState = { active: false, mode: null, sites: [] };
    clearSystemLockMarker();
    logAutoStart('Startup self-heal complete (netsh primary, PowerShell backup): firewall + browser policy restored.');
}

ipcMain.handle('exam-device-lock-policy', async (_event, payload) => {
    try {
        if (!payload || payload.active === false) {
            return await clearExamDeviceLocks();
        }

        const usbLock = Boolean(payload.usbLock);
        const bluetoothLock = Boolean(payload.bluetoothLock);
        const wifiTransferLock = Boolean(payload.wifiTransferLock);

        if (!usbLock && !bluetoothLock && !wifiTransferLock) {
            return await clearExamDeviceLocks();
        }

        return await applyExamDeviceLocks({ usbLock, bluetoothLock, wifiTransferLock });
    } catch (error) {
        examDeviceLockState = {
            active: false,
            usbLock: false,
            bluetoothLock: false,
            wifiTransferLock: false
        };

        return {
            success: false,
            active: false,
            error: error.message
        };
    }
});

ipcMain.on('remote-control-command', (_event, payload) => {
    queueRemoteControlCommand(payload);
});

// ===== Active window detection (for Activity Reports) =====
// Runs in the main process because `active-win@9` is ESM-only and ships a
// node-pre-gyp native binary — dynamic-importing it from an Electron
// renderer process fails silently on many setups. Main process is plain
// Node, so the import resolves reliably and the native binding loads.
let activeWindowModulePromise = null;
let activeWindowLoadError = null;
let activeWindowAvailable = null;

async function loadActiveWindowModule() {
    if (activeWindowModulePromise) {
        return activeWindowModulePromise;
    }
    activeWindowModulePromise = (async () => {
        try {
            const mod = await import('active-win');
            const fn = mod?.activeWindow || mod?.default?.activeWindow || mod?.default;
            if (typeof fn === 'function') {
                activeWindowAvailable = true;
                console.log('[ACTIVE WIN] Loaded successfully');
                return fn;
            }
            activeWindowAvailable = false;
            activeWindowLoadError = 'active-win export not a function';
            console.warn('[ACTIVE WIN] Unexpected module shape', Object.keys(mod || {}));
            return null;
        } catch (error) {
            activeWindowAvailable = false;
            activeWindowLoadError = error?.message || String(error);
            console.warn('[ACTIVE WIN] Failed to load active-win:', activeWindowLoadError);
            return null;
        }
    })();
    return activeWindowModulePromise;
}

// Fallback for when active-win can't load on a particular PC.
// Uses PowerShell to query the foreground window's owning process name.
// Returns shape compatible with active-win: { owner: { name }, title }.
function getActiveWindowViaPowerShell() {
    if (process.platform !== 'win32') {
        return Promise.resolve(null);
    }
    return new Promise((resolve) => {
        const script = [
            "Add-Type @'",
            "using System;",
            "using System.Diagnostics;",
            "using System.Runtime.InteropServices;",
            "using System.Text;",
            "public class Win32 {",
            "  [DllImport(\"user32.dll\")] public static extern IntPtr GetForegroundWindow();",
            "  [DllImport(\"user32.dll\", CharSet = CharSet.Auto, SetLastError = true)]",
            "  public static extern int GetWindowText(IntPtr hWnd, StringBuilder s, int n);",
            "  [DllImport(\"user32.dll\")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);",
            "}",
            "'@",
            "$h = [Win32]::GetForegroundWindow()",
            "if ($h -eq [IntPtr]::Zero) { Write-Output ''; exit 0 }",
            "$sb = New-Object System.Text.StringBuilder 512",
            "[Win32]::GetWindowText($h, $sb, 512) | Out-Null",
            "$pid = 0; [Win32]::GetWindowThreadProcessId($h, [ref]$pid) | Out-Null",
            "try { $p = Get-Process -Id $pid -ErrorAction Stop } catch { $p = $null }",
            "$name = if ($p) { $p.ProcessName } else { '' }",
            "Write-Output ($name + '|' + $sb.ToString())"
        ].join('\r\n');
        const encoded = Buffer.from(script, 'utf16le').toString('base64');
        const child = spawn('powershell.exe', [
            '-NoProfile', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded
        ], { windowsHide: true });
        let out = '';
        child.stdout.on('data', (chunk) => { out += chunk.toString(); });
        child.on('error', () => resolve(null));
        child.on('exit', () => {
            const line = out.split(/\r?\n/).find((l) => l.includes('|'));
            if (!line) return resolve(null);
            const [proc, ...titleParts] = line.split('|');
            const title = titleParts.join('|').trim();
            const name = String(proc || '').trim();
            if (!name && !title) return resolve(null);
            resolve({
                owner: { name, processName: name },
                title
            });
        });
    });
}

async function getActiveWindowInfo() {
    const fn = await loadActiveWindowModule();
    if (fn) {
        try {
            const info = await fn();
            if (info) return info;
        } catch (error) {
            console.warn('[ACTIVE WIN] active-win query failed:', error?.message || error);
        }
    }
    return await getActiveWindowViaPowerShell();
}

ipcMain.handle('get-active-window-info', async () => {
    try {
        const info = await getActiveWindowInfo();
        return {
            ok: true,
            info,
            available: activeWindowAvailable,
            error: activeWindowLoadError
        };
    } catch (error) {
        return {
            ok: false,
            info: null,
            available: false,
            error: error?.message || String(error)
        };
    }
});

function buildBrowserUrlUiAutomationScript() {
    return [
        '$ErrorActionPreference = "SilentlyContinue"',
        'Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes',
        'Add-Type @"',
        'using System;',
        'using System.Runtime.InteropServices;',
        'using System.Text;',
        'public class LabDeskForegroundWindow {',
        '  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();',
        '  [DllImport("user32.dll", CharSet = CharSet.Auto)]',
        '  public static extern int GetWindowText(IntPtr hWnd, StringBuilder text, int count);',
        '}',
        '"@',
        '$hwnd = [LabDeskForegroundWindow]::GetForegroundWindow()',
        'if ($hwnd -eq [IntPtr]::Zero) { Write-Output "{}"; exit 0 }',
        '$root = [System.Windows.Automation.AutomationElement]::FromHandle($hwnd)',
        'if ($null -eq $root) { Write-Output "{}"; exit 0 }',
        '$titleBuilder = New-Object System.Text.StringBuilder 512',
        '[LabDeskForegroundWindow]::GetWindowText($hwnd, $titleBuilder, 512) | Out-Null',
        '$windowTitle = $titleBuilder.ToString()',
        '$url = $null',
        '$nameHints = @("address", "search", "url", "omnibox", "location")',
        '$controlTypes = @(',
        '    [System.Windows.Automation.ControlType]::Edit,',
        '    [System.Windows.Automation.ControlType]::ComboBox',
        ')',
        '$candidates = New-Object System.Collections.Generic.List[object]',
        'foreach ($controlType in $controlTypes) {',
        '    $typeCondition = New-Object System.Windows.Automation.PropertyCondition(',
        '        [System.Windows.Automation.AutomationElement]::ControlTypeProperty,',
        '        $controlType',
        '    )',
        '    $elements = $root.FindAll([System.Windows.Automation.TreeScope]::Descendants, $typeCondition)',
        '    foreach ($element in $elements) {',
        '        try {',
        '            $meta = (($element.Current.Name) + " " + ($element.Current.AutomationId) + " " + ($element.Current.ClassName)).ToLower()',
        '            $hintMatch = $false',
        '            foreach ($hint in $nameHints) {',
        '                if ($meta.Contains($hint)) { $hintMatch = $true; break }',
        '            }',
        '            $value = $null',
        '            $valuePattern = $null',
        '            try {',
        '                $valuePattern = $element.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern)',
        '            } catch { $valuePattern = $null }',
        '            if ($valuePattern) {',
        '                $value = [string]$valuePattern.Current.Value',
        '            }',
        '            if (-not $value) { continue }',
        '            $trimmed = $value.Trim()',
        '            if ($trimmed.Length -eq 0) { continue }',
        '            $looksLikeUrl = ($trimmed -match "^https?://") -or (($trimmed -match "\\.") -and ($trimmed -notmatch "\\s"))',
        '            $score = 0',
        '            if ($hintMatch) { $score += 4 }',
        '            if ($looksLikeUrl) { $score += 3 }',
        '            if ($trimmed.Length -lt 2048) { $score += 1 }',
        '            $candidates.Add([PSCustomObject]@{ score = $score; value = $trimmed })',
        '        } catch { }',
        '    }',
        '}',
        '$best = $candidates | Sort-Object -Property score -Descending | Select-Object -First 1',
        'if ($best) { $url = $best.value }',
        '$payload = @{ url = $url; windowTitle = $windowTitle }',
        '$payload | ConvertTo-Json -Compress'
    ].join('\r\n');
}

function getBrowserAddressUrlViaUIA() {
    if (process.platform !== 'win32') {
        return Promise.resolve({ ok: false, url: null, windowTitle: null, error: 'not-windows' });
    }

    return new Promise((resolve) => {
        const encodedCommand = Buffer.from(buildBrowserUrlUiAutomationScript(), 'utf16le').toString('base64');
        const child = spawn('powershell.exe', [
            '-NoProfile',
            '-ExecutionPolicy', 'Bypass',
            '-EncodedCommand', encodedCommand
        ], { windowsHide: true });

        let stdout = '';
        let settled = false;

        const finish = (result) => {
            if (settled) {
                return;
            }
            settled = true;
            clearTimeout(timer);
            resolve(result);
        };

        const timer = setTimeout(() => {
            try {
                child.kill();
            } catch (_error) {
                // Ignore kill failures.
            }
            finish({ ok: false, url: null, windowTitle: null, error: 'timeout' });
        }, 12000);

        child.stdout.on('data', (chunk) => {
            stdout += chunk.toString();
        });

        child.on('error', (error) => {
            finish({
                ok: false,
                url: null,
                windowTitle: null,
                error: error.message
            });
        });

        child.on('exit', () => {
            try {
                const jsonLine = stdout
                    .split(/\r?\n/)
                    .map((line) => line.trim())
                    .filter((line) => line.startsWith('{'))
                    .pop();

                if (!jsonLine) {
                    finish({ ok: true, url: null, windowTitle: null });
                    return;
                }

                const parsed = JSON.parse(jsonLine);
                const url = parsed && parsed.url ? String(parsed.url).trim() : null;
                const windowTitle = parsed && parsed.windowTitle
                    ? String(parsed.windowTitle).trim()
                    : null;

                finish({
                    ok: true,
                    url: url || null,
                    windowTitle: windowTitle || null
                });
            } catch (error) {
                finish({
                    ok: false,
                    url: null,
                    windowTitle: null,
                    error: error.message
                });
            }
        });
    });
}

ipcMain.handle('get-browser-address-url', async () => {
    try {
        return await getBrowserAddressUrlViaUIA();
    } catch (error) {
        return {
            ok: false,
            url: null,
            windowTitle: null,
            error: error?.message || String(error)
        };
    }
});

// Warm the module loader at startup so the first IPC call isn't slow.
loadActiveWindowModule().catch(() => { });

// ===== Direct large-file download from the teacher PC =====
// Streams the URL straight to disk, reports progress to the renderer, and
// reveals the saved file in Explorer when asked. Designed for 2-3 GB files
// over LAN, so we use chunked streaming and never buffer in memory.
function getLabDeskDownloadsDir() {
    const base = app.getPath ? app.getPath('downloads') : path.join(os.homedir(), 'Downloads');
    return path.join(base, 'LabDesk');
}

function sanitizeDownloadFilename(name) {
    const fallback = 'shared-file';
    const cleaned = String(name || '')
        .replace(/[<>:"|?*\x00-\x1f\\/]+/g, '_')
        .replace(/^\.+/, '')
        .trim();
    return cleaned || fallback;
}

function makeUniqueFilePath(dir, originalName) {
    let candidate = path.join(dir, originalName);
    if (!fs.existsSync(candidate)) {
        return candidate;
    }
    const ext = path.extname(originalName);
    const base = path.basename(originalName, ext);
    let counter = 1;
    while (fs.existsSync(candidate) && counter < 1000) {
        candidate = path.join(dir, `${base} (${counter})${ext}`);
        counter += 1;
    }
    return candidate;
}

ipcMain.handle('download-shared-file-direct', async (event, payload) => {
    return new Promise((resolve) => {
        if (!payload || !payload.url || !payload.materialId) {
            resolve({ success: false, error: 'Invalid download request' });
            return;
        }

        let parsed;
        try {
            parsed = new url.URL(payload.url);
        } catch (_error) {
            resolve({ success: false, error: 'Invalid URL' });
            return;
        }

        const transport = parsed.protocol === 'https:' ? https : http;

        let downloadDir;
        try {
            downloadDir = getLabDeskDownloadsDir();
            fs.mkdirSync(downloadDir, { recursive: true });
        } catch (error) {
            resolve({ success: false, error: `Could not create downloads folder: ${error.message}` });
            return;
        }

        const safeName = sanitizeDownloadFilename(payload.name || path.basename(parsed.pathname) || 'shared-file');
        const savedPath = makeUniqueFilePath(downloadDir, safeName);

        const sender = (event && event.sender && !event.sender.isDestroyed()) ? event.sender : null;
        const sendProgress = (data) => {
            if (sender && !sender.isDestroyed()) {
                try { sender.send('shared-file-progress', data); } catch (_e) { /* ignore */ }
            }
        };

        sendProgress({
            materialId: payload.materialId,
            phase: 'starting',
            progress: 0,
            received: 0,
            total: Number(payload.expectedSize) || 0
        });

        const request = transport.request({
            method: 'GET',
            hostname: parsed.hostname,
            port: parsed.port || (parsed.protocol === 'https:' ? 443 : 80),
            path: `${parsed.pathname}${parsed.search || ''}`,
            headers: { 'Accept': '*/*' }
        }, (res) => {
            if (res.statusCode && res.statusCode >= 400) {
                res.resume();
                resolve({ success: false, error: `HTTP ${res.statusCode}` });
                return;
            }

            const total = Number(res.headers['content-length']) || Number(payload.expectedSize) || 0;
            let received = 0;
            let lastEmit = 0;

            const writeStream = fs.createWriteStream(savedPath);

            res.on('data', (chunk) => {
                received += chunk.length;
                const now = Date.now();
                if (now - lastEmit > 250) {
                    lastEmit = now;
                    sendProgress({
                        materialId: payload.materialId,
                        phase: 'downloading',
                        received,
                        total,
                        progress: total > 0 ? Math.min(99, Math.round((received / total) * 100)) : 0
                    });
                }
            });

            res.pipe(writeStream);

            writeStream.on('finish', () => {
                writeStream.close(() => {
                    sendProgress({
                        materialId: payload.materialId,
                        phase: 'completed',
                        received: total || received,
                        total: total || received,
                        progress: 100
                    });
                    resolve({ success: true, savedPath, size: total || received });
                });
            });

            writeStream.on('error', (err) => {
                try { fs.unlinkSync(savedPath); } catch (_e) { /* ignore */ }
                resolve({ success: false, error: err.message });
            });

            res.on('error', (err) => {
                try { writeStream.destroy(); } catch (_e) { /* ignore */ }
                try { fs.unlinkSync(savedPath); } catch (_e) { /* ignore */ }
                resolve({ success: false, error: err.message });
            });
        });

        request.on('error', (err) => {
            resolve({ success: false, error: err.message });
        });

        // No client timeout — these can take minutes on slow LANs.
        request.setTimeout(0);
        request.end();
    });
});

ipcMain.handle('execute-power-action', (_event, payload) => {
    const action = String((payload && payload.action) || '').toLowerCase();
    if (!['shutdown', 'restart', 'logoff'].includes(action)) {
        return { success: false, error: 'Invalid power action' };
    }

    const { execFile } = require('child_process');
    const platform = process.platform;
    let command;
    let args;

    if (platform === 'win32') {
        command = 'shutdown';
        if (action === 'shutdown') args = ['/s', '/t', '0'];
        else if (action === 'restart') args = ['/r', '/t', '0'];
        else args = ['/l'];
    } else if (platform === 'darwin') {
        command = 'osascript';
        const script = action === 'shutdown'
            ? 'tell application "System Events" to shut down'
            : action === 'restart'
                ? 'tell application "System Events" to restart'
                : 'tell application "System Events" to log out';
        args = ['-e', script];
    } else {
        if (action === 'shutdown') {
            command = 'systemctl';
            args = ['poweroff'];
        } else if (action === 'restart') {
            command = 'systemctl';
            args = ['reboot'];
        } else {
            command = 'loginctl';
            const sessionId = process.env.XDG_SESSION_ID;
            args = sessionId
                ? ['terminate-session', String(sessionId)]
                : ['terminate-user', String(process.env.USER || '')];
        }
    }

    try {
        execFile(command, args, { windowsHide: true, timeout: 15000 }, (error) => {
            if (error) {
                console.error('[POWER] command failed:', error.message);
            }
        });
        console.log(`[POWER] Executing ${action} via ${command} ${args.join(' ')}`);
        return { success: true, action };
    } catch (error) {
        return { success: false, error: error.message };
    }
});

ipcMain.handle('reveal-saved-file', (_event, savedPath) => {
    if (!savedPath || typeof savedPath !== 'string') {
        return { success: false, error: 'No path provided' };
    }
    try {
        if (!fs.existsSync(savedPath)) {
            return { success: false, error: 'File no longer exists' };
        }
        shell.showItemInFolder(savedPath);
        return { success: true };
    } catch (error) {
        return { success: false, error: error.message };
    }
});

ipcMain.on('set-freeze-state', (_event, payload) => {
    const frozen = Boolean(payload && payload.frozen);
    if (frozen) {
        showFreezeOverlay();
        return;
    }
    hideFreezeOverlay();
});

ipcMain.on('teacher-screen-share-window-state', (_event, payload) => {
    const active = Boolean(payload && payload.active);
    teacherScreenShareWindowActive = active;

    if (!mainWindow || mainWindow.isDestroyed()) {
        return;
    }

    if (active) {
        // Lock the student to ONLY the teacher's screen — block physical input so
        // the Windows key / Alt+Tab / taskbar can't break out of the kiosk view.
        requestInputBlock('teacher-share');

        if (mainWindow.isMinimized()) {
            mainWindow.restore();
        }

        mainWindow.show();
        mainWindow.setMenuBarVisibility(false);
        mainWindow.setAlwaysOnTop(true, 'screen-saver');
        mainWindow.setFullScreen(true);
        mainWindow.setKiosk(true);
        mainWindow.focus();
        return;
    }

    releaseInputBlock('teacher-share');

    mainWindow.setKiosk(false);
    mainWindow.setFullScreen(false);
    mainWindow.setAlwaysOnTop(false);
    mainWindow.show();
    mainWindow.focus();
});

app.on('before-quit', () => {
    isQuitting = true;
    // Signal the watchdog that this is an intentional exit (no relaunch).
    stopWatchdog();
    // Always restore the firewall synchronously, so quitting during an exam "Block All
    // Internet" never leaves the PC with blocked outbound (which would stop apps from
    // opening). MUST be sync — an async clear can't finish before the process exits.
    restoreFirewallSync();
    // Same reasoning for the exam browser allow-list: quitting mid-exam must never
    // leave Chrome/Edge/Firefox policy-restricted.
    restoreBrowserAllowlistSync();
    clearSystemLockMarker();
    // Restore local mouse/keyboard in case we quit mid-control/freeze/share.
    inputBlockReasons.clear();
    stopLocalInputBlock();
    if (examDeviceLockState.active) {
        void clearExamDeviceLocks().catch(() => { });
    }
    if (tray) {
        tray.destroy();
        tray = null;
    }
    stopRemoteControlHelper();
    hideFreezeOverlay();
    teacherScreenShareWindowActive = false;
});
