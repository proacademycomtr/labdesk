#!/usr/bin/env node
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

const SERVICE_NAME = 'labdesk-server';
const SERVICE_LABEL = 'com.labdesk.server';
const WINDOWS_TASK = 'LabDeskServer';
const DEFAULT_PORT = 3001;

function repoRoot() {
    return path.resolve(__dirname, '..');
}

function serverEntry() {
    return path.join(repoRoot(), 'teacher-app', 'server', 'index.js');
}

function serverDir() {
    return path.join(repoRoot(), 'teacher-app', 'server');
}

function appDataBase() {
    const home = os.homedir();
    if (process.platform === 'darwin') {
        return path.join(home, 'Library', 'Application Support');
    }
    if (process.platform === 'win32') {
        return process.env.APPDATA || path.join(home, 'AppData', 'Roaming');
    }
    return process.env.XDG_CONFIG_HOME || path.join(home, '.config');
}

function defaultDataDir(systemWide) {
    if (systemWide) {
        if (process.platform === 'darwin') {
            return path.join('/Library', 'Application Support', 'LabDesk', 'server-data');
        }
        if (process.platform === 'win32') {
            return path.join(process.env.ProgramData || 'C:\\ProgramData', 'LabDesk', 'server-data');
        }
        return '/var/lib/labdesk/server-data';
    }
    return path.join(appDataBase(), 'LabDesk Teacher', 'labdesk-server-data');
}

function ensureToken(dataDir, explicitToken) {
    const tokenPath = path.join(dataDir, 'teacher-token.txt');
    const clean = String(explicitToken || '').trim();
    if (clean) {
        fs.writeFileSync(tokenPath, clean, 'utf8');
        return clean;
    }
    try {
        const existing = fs.readFileSync(tokenPath, 'utf8').trim();
        if (existing) {
            return existing;
        }
    } catch (_e) { /* generate below */ }
    const token = crypto.randomBytes(24).toString('hex');
    fs.writeFileSync(tokenPath, token, 'utf8');
    return token;
}

function run(cmd, args, options) {
    try {
        const stdout = execFileSync(cmd, args, Object.assign({
            encoding: 'utf8',
            stdio: ['ignore', 'pipe', 'pipe']
        }, options || {}));
        return { ok: true, stdout: String(stdout || ''), stderr: '' };
    } catch (error) {
        return {
            ok: false,
            stdout: String((error && error.stdout) || ''),
            stderr: String((error && (error.stderr || error.message)) || error)
        };
    }
}

function sleepSync(ms) {
    try {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
    } catch (_e) { /* ignore */ }
}

function isRoot() {
    if (process.platform === 'win32') {
        return true;
    }
    return typeof process.getuid === 'function' && process.getuid() === 0;
}

function requireRoot(command) {
    if (!isRoot()) {
        throw new Error(`"service ${command}" with --system needs root. Run it with sudo.`);
    }
}

function ensureServerFiles() {
    if (!fs.existsSync(serverEntry())) {
        throw new Error(`LabDesk server not found at ${serverEntry()}. Run this CLI from the LabDesk repository.`);
    }
    const nodeModules = path.join(repoRoot(), 'teacher-app', 'node_modules');
    if (!fs.existsSync(nodeModules)) {
        throw new Error('LabDesk server dependencies are missing. Run "npm install --omit=dev" in the teacher-app folder first.');
    }
}

function tailFile(filePath, lines) {
    try {
        const text = fs.readFileSync(filePath, 'utf8');
        const all = text.split(/\r?\n/);
        const slice = all.slice(Math.max(0, all.length - (lines || 50))).join('\n');
        console.log(slice.replace(/\n+$/, ''));
    } catch (_e) {
        console.log(`No log file yet: ${filePath}`);
    }
}

function xmlEscape(value) {
    return String(value)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;');
}

// ===== Linux (systemd) =====
function linuxUnitPath(systemWide) {
    if (systemWide) {
        return path.join('/etc', 'systemd', 'system', `${SERVICE_NAME}.service`);
    }
    return path.join(os.homedir(), '.config', 'systemd', 'user', `${SERVICE_NAME}.service`);
}

function systemctl(systemWide, args) {
    const fullArgs = systemWide ? args : ['--user', ...args];
    return run('systemctl', fullArgs);
}

function linuxUnitContent(config) {
    return `[Unit]
Description=LabDesk Server
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
WorkingDirectory=${config.serverDir}
ExecStart="${config.nodePath}" "${config.entry}"
Environment=PORT=${config.port}
Environment=LABDESK_DATA_DIR=${config.dataDir}
Environment=LABDESK_TEACHER_TOKEN=${config.token}
Restart=always
RestartSec=5

[Install]
WantedBy=multi-user.target
`;
}

function linuxInstall(config, systemWide) {
    const unitPath = linuxUnitPath(systemWide);
    fs.mkdirSync(path.dirname(unitPath), { recursive: true });
    fs.writeFileSync(unitPath, linuxUnitContent(config), 'utf8');

    const reload = systemctl(systemWide, ['daemon-reload']);
    if (!reload.ok) {
        throw new Error(`systemctl daemon-reload failed: ${reload.stderr.trim()}`);
    }
    const enable = systemctl(systemWide, ['enable', '--now', SERVICE_NAME]);
    if (!enable.ok) {
        throw new Error(`systemctl enable failed: ${enable.stderr.trim()}`);
    }
    if (!systemWide) {
        // Keep the user service alive at boot before the user logs in.
        run('loginctl', ['enable-linger', os.userInfo().username]);
    }
    console.log(`Installed ${unitPath}`);
}

// ===== macOS (launchd) =====
function launchAgentDir(systemWide) {
    return systemWide
        ? path.join('/Library', 'LaunchDaemons')
        : path.join(os.homedir(), 'Library', 'LaunchAgents');
}

function launchPlistPath(systemWide) {
    return path.join(launchAgentDir(systemWide), `${SERVICE_LABEL}.plist`);
}

function launchDomain(systemWide) {
    return systemWide ? 'system' : `gui/${process.getuid()}`;
}

function launchServiceTarget(systemWide) {
    return `${launchDomain(systemWide)}/${SERVICE_LABEL}`;
}

function launchPlistContent(config) {
    const logFile = path.join(config.logDir, 'server.log');
    const errorFile = path.join(config.logDir, 'server-error.log');
    return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>Label</key>
    <string>${SERVICE_LABEL}</string>
    <key>ProgramArguments</key>
    <array>
        <string>${xmlEscape(config.nodePath)}</string>
        <string>${xmlEscape(config.entry)}</string>
    </array>
    <key>WorkingDirectory</key>
    <string>${xmlEscape(config.serverDir)}</string>
    <key>EnvironmentVariables</key>
    <dict>
        <key>PORT</key>
        <string>${xmlEscape(config.port)}</string>
        <key>LABDESK_DATA_DIR</key>
        <string>${xmlEscape(config.dataDir)}</string>
        <key>LABDESK_TEACHER_TOKEN</key>
        <string>${xmlEscape(config.token)}</string>
    </dict>
    <key>RunAtLoad</key>
    <true/>
    <key>KeepAlive</key>
    <true/>
    <key>StandardOutPath</key>
    <string>${xmlEscape(logFile)}</string>
    <key>StandardErrorPath</key>
    <string>${xmlEscape(errorFile)}</string>
</dict>
</plist>
`;
}

function launchIsLoaded(systemWide) {
    return run('launchctl', ['print', launchServiceTarget(systemWide)]);
}

function waitForUnload(systemWide, timeoutMs) {
    const deadline = Date.now() + (timeoutMs || 3000);
    while (Date.now() < deadline) {
        if (!launchIsLoaded(systemWide).ok) {
            return;
        }
        sleepSync(150);
    }
}

function macInstall(config, systemWide) {
    const plistPath = launchPlistPath(systemWide);
    fs.mkdirSync(path.dirname(plistPath), { recursive: true });
    fs.writeFileSync(plistPath, launchPlistContent(config), 'utf8');

    if (launchIsLoaded(systemWide).ok) {
        run('launchctl', ['bootout', launchServiceTarget(systemWide)]);
        waitForUnload(systemWide, 3000);
    }
    const res = run('launchctl', ['bootstrap', launchDomain(systemWide), plistPath]);
    if (!res.ok && !/already loaded|already bootstrapped/i.test(res.stderr)) {
        throw new Error(`launchctl bootstrap failed: ${res.stderr.trim()}`);
    }
    console.log(`Installed ${plistPath}`);
}

function macStart(systemWide, plistPath) {
    const loaded = launchIsLoaded(systemWide);
    if (loaded.ok) {
        if (/state\s*=\s*running/i.test(loaded.stdout)) {
            return;
        }
        const res = run('launchctl', ['kickstart', launchServiceTarget(systemWide)]);
        if (!res.ok) {
            throw new Error(`launchctl kickstart failed: ${res.stderr.trim()}`);
        }
        return;
    }
    const res = run('launchctl', ['bootstrap', launchDomain(systemWide), plistPath]);
    if (!res.ok) {
        throw new Error(`launchctl bootstrap failed: ${res.stderr.trim()}`);
    }
}

function macStop(systemWide) {
    if (!launchIsLoaded(systemWide).ok) {
        return;
    }
    run('launchctl', ['bootout', launchServiceTarget(systemWide)]);
    waitForUnload(systemWide, 3000);
}

// ===== Windows (Task Scheduler) =====
function windowsCmdPath(dataDir) {
    return path.join(dataDir, 'labdesk-service.cmd');
}

function windowsCmdContent(config) {
    const logFile = path.join(config.logDir, 'server.log');
    return [
        '@echo off',
        `cd /d "${config.serverDir}"`,
        `set "PORT=${config.port}"`,
        `set "LABDESK_DATA_DIR=${config.dataDir}"`,
        `set "LABDESK_TEACHER_TOKEN=${config.token}"`,
        `if not exist "${config.logDir}" mkdir "${config.logDir}"`,
        `"${config.nodePath}" "${config.entry}" >> "${logFile}" 2>&1`,
        ''
    ].join('\r\n');
}

function schtasks(args) {
    return run('schtasks', args);
}

function windowsInstall(config) {
    fs.mkdirSync(config.logDir, { recursive: true });
    const cmdPath = windowsCmdPath(config.dataDir);
    fs.writeFileSync(cmdPath, windowsCmdContent(config), 'utf8');

    const res = schtasks([
        '/Create', '/F', '/TN', WINDOWS_TASK,
        '/SC', 'ONSTART', '/RU', 'SYSTEM', '/RL', 'HIGHEST',
        '/TR', `"${cmdPath}"`
    ]);
    if (!res.ok) {
        throw new Error(`schtasks failed: ${res.stderr.trim()}. Run this command from an Administrator terminal.`);
    }
    console.log(`Installed scheduled task ${WINDOWS_TASK}`);
}

// ===== CLI entry =====
function printServiceHelp() {
    console.log(`Usage: labdesk service <command> [options]

Commands:
  install [options]      Install the LabDesk server as an OS service and start it
      --port <port>          Server port (default: 3001)
      --data-dir <path>      Server data folder (default: OS app-data folder)
      --token <token>        Teacher token (default: reuse existing or generate)
      --system               Install system-wide (root/admin; Linux and macOS)
  uninstall [--system]   Stop and remove the service
  start|stop|restart     Control the installed service
  status                 Show if the service is running
  logs                   Show recent server log lines

Platforms:
  Linux  : systemd unit (user: ~/.config/systemd/user, --system: /etc/systemd/system)
  macOS  : launchd agent (~/Library/LaunchAgents, --system: /Library/LaunchDaemons)
  Windows: scheduled task (${WINDOWS_TASK}) that starts at boot as SYSTEM
`);
}

async function runServiceCommand(positional, flags) {
    const sub = String(positional[0] || '').toLowerCase();
    if (!sub || sub === 'help') {
        printServiceHelp();
        return;
    }

    const supported = ['install', 'uninstall', 'start', 'stop', 'restart', 'status', 'logs'];
    if (supported.indexOf(sub) === -1) {
        throw new Error('Usage: labdesk service <install|uninstall|start|stop|restart|status|logs>');
    }

    const systemWide = Boolean(flags.system);
    if (process.platform !== 'win32' && systemWide) {
        requireRoot(sub);
    }

    const dataDir = path.resolve(String(flags['data-dir'] || flags.dataDir || defaultDataDir(systemWide)));
    const port = Math.max(1, Math.min(65535, Math.round(Number(flags.port) || DEFAULT_PORT)));

    function makeConfig(includeToken) {
        const config = {
            nodePath: process.execPath,
            entry: serverEntry(),
            serverDir: serverDir(),
            dataDir,
            port,
            logDir: path.join(dataDir, 'logs'),
            token: ''
        };
        if (includeToken) {
            config.token = ensureToken(dataDir, flags.token);
        }
        return config;
    }

    if (sub === 'install') {
        ensureServerFiles();
        fs.mkdirSync(dataDir, { recursive: true });
        fs.mkdirSync(path.join(dataDir, 'logs'), { recursive: true });
        const config = makeConfig(true);
        if (process.platform === 'linux') {
            linuxInstall(config, systemWide);
        } else if (process.platform === 'darwin') {
            macInstall(config, systemWide);
        } else if (process.platform === 'win32') {
            windowsInstall(config);
        } else {
            throw new Error(`Unsupported platform: ${process.platform}`);
        }
        console.log('LabDesk server service installed and started.');
        console.log(`  Server URL : http://localhost:${port}`);
        console.log(`  Data folder: ${dataDir}`);
        console.log(`  Token file : ${path.join(dataDir, 'teacher-token.txt')}`);
        return;
    }

    if (process.platform === 'linux') {
        const unitPath = linuxUnitPath(systemWide);
        if (!fs.existsSync(unitPath) && sub !== 'logs') {
            console.log('LabDesk service is not installed.');
            return;
        }
        if (sub === 'uninstall') {
            systemctl(systemWide, ['disable', '--now', SERVICE_NAME]);
            fs.unlinkSync(unitPath);
            systemctl(systemWide, ['daemon-reload']);
            console.log('LabDesk service removed.');
            return;
        }
        if (sub === 'status') {
            const active = systemctl(systemWide, ['is-active', SERVICE_NAME]);
            const state = active.stdout.trim() || (active.ok ? 'active' : 'inactive');
            console.log(`LabDesk service: ${state}`);
            if (!active.ok) {
                process.exitCode = 1;
            }
            return;
        }
        if (sub === 'logs') {
            const res = systemWide
                ? run('journalctl', ['-u', SERVICE_NAME, '-n', '50', '--no-pager'])
                : run('journalctl', ['--user', '-u', SERVICE_NAME, '-n', '50', '--no-pager']);
            if (!res.ok) {
                throw new Error(`journalctl failed: ${res.stderr.trim()}`);
            }
            console.log(res.stdout.replace(/\n+$/, ''));
            return;
        }
        const action = sub;
        const res = systemctl(systemWide, [action, SERVICE_NAME]);
        if (!res.ok) {
            throw new Error(`systemctl ${action} failed: ${res.stderr.trim()}`);
        }
        console.log(`LabDesk service: ${action} requested.`);
        return;
    }

    if (process.platform === 'darwin') {
        const plistPath = launchPlistPath(systemWide);
        if (!fs.existsSync(plistPath) && sub !== 'logs') {
            console.log('LabDesk service is not installed.');
            return;
        }
        if (sub === 'uninstall') {
            macStop(systemWide);
            fs.unlinkSync(plistPath);
            console.log('LabDesk service removed.');
            return;
        }
        if (sub === 'start') {
            macStart(systemWide, plistPath);
            console.log('LabDesk service: start requested.');
            return;
        }
        if (sub === 'stop') {
            macStop(systemWide);
            console.log('LabDesk service: stopped.');
            return;
        }
        if (sub === 'restart') {
            macStop(systemWide);
            macStart(systemWide, plistPath);
            console.log('LabDesk service: restarted.');
            return;
        }
        if (sub === 'status') {
            const loaded = launchIsLoaded(systemWide);
            if (!loaded.ok) {
                console.log('LabDesk service: stopped (installed)');
                process.exitCode = 1;
                return;
            }
            const running = /state\s*=\s*running/i.test(loaded.stdout);
            console.log(`LabDesk service: ${running ? 'running' : 'stopped (loaded)'}`);
            if (!running) {
                process.exitCode = 1;
            }
            return;
        }
        if (sub === 'logs') {
            tailFile(path.join(dataDir, 'logs', 'server.log'), 50);
            const errFile = path.join(dataDir, 'logs', 'server-error.log');
            if (fs.existsSync(errFile) && fs.statSync(errFile).size > 0) {
                console.log('--- server-error.log ---');
                tailFile(errFile, 20);
            }
            return;
        }
        return;
    }

    if (process.platform === 'win32') {
        const cmdPath = windowsCmdPath(dataDir);
        if (sub === 'uninstall') {
            const query = schtasks(['/Query', '/TN', WINDOWS_TASK]);
            if (!query.ok && !fs.existsSync(cmdPath)) {
                console.log('LabDesk service is not installed.');
                return;
            }
            schtasks(['/End', '/TN', WINDOWS_TASK]);
            const res = schtasks(['/Delete', '/TN', WINDOWS_TASK, '/F']);
            if (!res.ok) {
                throw new Error(`schtasks delete failed: ${res.stderr.trim()}. Run as Administrator.`);
            }
            try { fs.unlinkSync(cmdPath); } catch (_e) { /* ignore */ }
            console.log('LabDesk service removed.');
            return;
        }
        if (sub === 'start') {
            const res = schtasks(['/Run', '/TN', WINDOWS_TASK]);
            if (!res.ok) {
                throw new Error(`schtasks run failed: ${res.stderr.trim()}. Run as Administrator.`);
            }
            console.log('LabDesk service: start requested.');
            return;
        }
        if (sub === 'stop') {
            const res = schtasks(['/End', '/TN', WINDOWS_TASK]);
            if (!res.ok) {
                throw new Error(`schtasks end failed: ${res.stderr.trim()}. Run as Administrator.`);
            }
            console.log('LabDesk service: stopped.');
            return;
        }
        if (sub === 'restart') {
            schtasks(['/End', '/TN', WINDOWS_TASK]);
            const res = schtasks(['/Run', '/TN', WINDOWS_TASK]);
            if (!res.ok) {
                throw new Error(`schtasks run failed: ${res.stderr.trim()}. Run as Administrator.`);
            }
            console.log('LabDesk service: restarted.');
            return;
        }
        if (sub === 'status') {
            const res = schtasks(['/Query', '/TN', WINDOWS_TASK, '/FO', 'LIST']);
            if (!res.ok) {
                console.log('LabDesk service is not installed.');
                return;
            }
            const match = /Status:\s*([^\r\n]+)/i.exec(res.stdout);
            const state = match ? match[1].trim() : 'installed';
            console.log(`LabDesk service: ${state}`);
            return;
        }
        if (sub === 'logs') {
            tailFile(path.join(dataDir, 'logs', 'server.log'), 50);
            return;
        }
        return;
    }

    throw new Error(`Unsupported platform: ${process.platform}`);
}

module.exports = { runServiceCommand, printServiceHelp };
