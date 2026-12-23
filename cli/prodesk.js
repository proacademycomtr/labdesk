#!/usr/bin/env node
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { runServiceCommand } = require('./service');

const VERSION = '1.0.0';
const DEFAULT_URL = 'http://localhost:3001';

let baseUrl = DEFAULT_URL;
let token = '';

function printHelp() {
    console.log(`ProDesk CLI ${VERSION}

Usage:
  prodesk [--server URL] [--token TOKEN] <command> [options]

Global options:
  --server <url>     Server URL (default: $PRODESK_URL or ${DEFAULT_URL})
  --token <token>    Teacher token (default: $PRODESK_TOKEN, $PRODESK_TOKEN_FILE or the Teacher app token file)
  --json             Print raw JSON (status, students, shared list, announce, power, wake)
  -h, --help         Show this help

Commands:
  status                                       Show server status
  students                                     List connected students
  announce <message> [options]                 Send a popup announcement
      --title <text>       Announcement title
      --duration <sec>     Auto-close after N seconds (0 = stay open)
      --all                Send to all students (default)
      --students <ids>     Comma-separated student ids
  power <action> [options]                     Send shutdown, restart or logoff
      --all                Send to all students (default)
      --students <ids>     Comma-separated student ids
      --delay <sec>        Delay before the action runs (0-300)
  wake [options]                               Send Wake-on-LAN magic packets
      --all                Send to all students with a MAC address (default)
      --students <ids>     Comma-separated student ids
      --mac <macs>         Comma-separated MAC addresses
  shared list                                  List shared folder files
  shared upload <file> [options]               Upload a file to the shared folder
      --title <text>       File title
      --description <text> File description
  shared download <id> [-o <file>]             Download a shared file
  shared delete <id>                           Delete a shared file
  service install [options]                    Install and start the ProDesk server as an OS service
      --port <port>        Server port (default: 3001)
      --data-dir <path>    Server data folder (default: OS app-data folder)
      --token <token>      Teacher token (default: reuse existing or generate)
      --system             Install system-wide (root/admin; Linux and macOS)
  service uninstall [--system]                 Stop and remove the service
  service start|stop|restart|status            Control the installed service
  service logs                                 Show recent server log lines
  help                                         Show this help
`);
}

function parseArgs(argv) {
    const positional = [];
    const flags = {};
    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        if (arg === '--help' || arg === '-h') {
            flags.help = true;
            continue;
        }
        if (arg === '--json') {
            flags.json = true;
            continue;
        }
        if (arg === '--all') {
            flags.all = true;
            continue;
        }
        if (arg === '--system') {
            flags.system = true;
            continue;
        }
        if (arg === '-o' || arg === '--output') {
            flags.output = argv[i + 1];
            i++;
            continue;
        }
        if (arg.startsWith('--')) {
            const key = arg.slice(2);
            const eq = key.indexOf('=');
            if (eq !== -1) {
                flags[key.slice(0, eq)] = key.slice(eq + 1);
                continue;
            }
            const next = argv[i + 1];
            if (next === undefined || next.startsWith('--')) {
                flags[key] = true;
                continue;
            }
            flags[key] = next;
            i++;
            continue;
        }
        positional.push(arg);
    }
    return { positional, flags };
}

function readTokenFile(filePath) {
    try {
        return fs.readFileSync(filePath, 'utf8').trim();
    } catch (_e) {
        return '';
    }
}

function findToken() {
    const candidates = [];
    if (process.env.PRODESK_TOKEN_FILE) {
        candidates.push(process.env.PRODESK_TOKEN_FILE);
    }
    if (process.env.PRODESK_DATA_DIR) {
        candidates.push(path.join(process.env.PRODESK_DATA_DIR, 'teacher-token.txt'));
    }

    const home = os.homedir();
    let baseDirs = [];
    if (process.platform === 'darwin') {
        baseDirs = [path.join(home, 'Library', 'Application Support')];
    } else if (process.platform === 'win32') {
        baseDirs = [process.env.APPDATA || path.join(home, 'AppData', 'Roaming')];
    } else {
        baseDirs = [process.env.XDG_CONFIG_HOME || path.join(home, '.config')];
    }
    baseDirs.forEach((base) => {
        ['ProDesk Teacher', 'teacher-app', 'prodesk'].forEach((appName) => {
            candidates.push(path.join(base, appName, 'prodesk-server-data', 'teacher-token.txt'));
        });
        candidates.push(path.join(base, 'prodesk-server-data', 'teacher-token.txt'));
    });

    for (const candidate of candidates) {
        const value = readTokenFile(candidate);
        if (value) {
            return value;
        }
    }
    return '';
}

function printJson(data) {
    console.log(JSON.stringify(data, null, 2));
}

function formatBytes(bytes) {
    const value = Number(bytes) || 0;
    if (value < 1024) return `${value} B`;
    if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`;
    return `${(value / (1024 * 1024)).toFixed(1)} MB`;
}

async function apiRequest(method, apiPath, options) {
    const opts = options || {};
    const headers = Object.assign({ Accept: 'application/json' }, opts.headers || {});
    if (token) {
        headers['X-ProDesk-Token'] = token;
    }
    let body = opts.body;
    if (opts.json !== undefined) {
        headers['Content-Type'] = 'application/json';
        body = JSON.stringify(opts.json);
    }

    let response;
    try {
        response = await fetch(baseUrl + apiPath, { method, headers, body });
    } catch (error) {
        throw new Error(`Cannot reach ProDesk server at ${baseUrl}: ${error.message}`);
    }

    const text = await response.text();
    let data = null;
    try {
        data = text ? JSON.parse(text) : null;
    } catch (_e) {
        data = null;
    }

    if (!response.ok) {
        const message = (data && (data.error || data.message)) || `HTTP ${response.status}`;
        throw new Error(message);
    }
    return data;
}

function resolveTargets(flags) {
    if (flags.students) {
        const ids = String(flags.students)
            .split(',')
            .map((id) => id.trim())
            .filter(Boolean);
        if (ids.length > 0) {
            return ids;
        }
    }
    return 'all';
}

function printStudents(students) {
    if (!students || students.length === 0) {
        console.log('No students connected.');
        return;
    }
    console.log(['PC', 'Name', 'ID', 'MAC'].join('\t'));
    students.forEach((student) => {
        const macs = Array.isArray(student.macAddresses) && student.macAddresses.length > 0
            ? student.macAddresses.join(',')
            : '-';
        console.log([
            student.pcName || '-',
            student.name || '-',
            student.id || '-',
            macs
        ].join('\t'));
    });
}

function printSharedFiles(files) {
    if (!files || files.length === 0) {
        console.log('Shared folder is empty.');
        return;
    }
    console.log(['ID', 'Title', 'Uploader', 'Size', 'Uploaded'].join('\t'));
    files.forEach((file) => {
        console.log([
            file.id || '-',
            file.title || file.originalName || '-',
            `${file.uploadedByName || '-'} (${file.uploadedByRole || '-'})`,
            formatBytes(file.size),
            file.uploadedAt || '-'
        ].join('\t'));
    });
}

async function downloadShared(id, output) {
    const headers = {};
    if (token) {
        headers['X-ProDesk-Token'] = token;
    }

    let response;
    try {
        response = await fetch(`${baseUrl}/api/shared-files/${encodeURIComponent(id)}/download`, { headers });
    } catch (error) {
        throw new Error(`Cannot reach ProDesk server at ${baseUrl}: ${error.message}`);
    }

    if (!response.ok) {
        let message = `HTTP ${response.status}`;
        try {
            const data = await response.json();
            if (data && data.error) message = data.error;
        } catch (_e) { /* ignore */ }
        throw new Error(message);
    }

    const disposition = response.headers.get('content-disposition') || '';
    let filename = '';
    const utf8Match = /filename\*=UTF-8''([^;]+)/i.exec(disposition);
    const plainMatch = /filename="?([^";]+)"?/i.exec(disposition);
    if (utf8Match) {
        try { filename = decodeURIComponent(utf8Match[1]); } catch (_e) { /* ignore */ }
    } else if (plainMatch) {
        filename = plainMatch[1];
    }

    const target = output || path.basename(filename || id) || id;
    const buffer = Buffer.from(await response.arrayBuffer());
    fs.writeFileSync(target, buffer);
    console.log(`Saved ${target} (${buffer.length} bytes)`);
}

async function uploadShared(file, flags) {
    const resolved = path.resolve(file);
    if (!fs.existsSync(resolved)) {
        throw new Error(`File not found: ${resolved}`);
    }

    const buffer = fs.readFileSync(resolved);
    const form = new FormData();
    form.append('file', new Blob([buffer]), path.basename(resolved));
    form.append('uploaderRole', 'teacher');
    form.append('uploaderName', String(flags.name || flags.uploader || 'CLI'));
    if (flags.title) form.append('title', String(flags.title));
    if (flags.description) form.append('description', String(flags.description));

    const headers = {};
    if (token) {
        headers['X-ProDesk-Token'] = token;
    }

    let response;
    try {
        response = await fetch(`${baseUrl}/api/shared-files`, { method: 'POST', headers, body: form });
    } catch (error) {
        throw new Error(`Cannot reach ProDesk server at ${baseUrl}: ${error.message}`);
    }

    const data = await response.json().catch(() => null);
    if (!response.ok || !data || data.ok === false) {
        throw new Error((data && data.error) || `HTTP ${response.status}`);
    }
    console.log(`Uploaded ${data.file.originalName} (id: ${data.file.id})`);
}

async function main() {
    const { positional, flags } = parseArgs(process.argv.slice(2));
    baseUrl = String(flags.server || process.env.PRODESK_URL || DEFAULT_URL).replace(/\/+$/, '');
    token = String(flags.token || process.env.PRODESK_TOKEN || findToken() || '').trim();

    if (flags.help || positional.length === 0) {
        printHelp();
        return;
    }

    const [command, ...rest] = positional;

    if (command === 'help') {
        printHelp();
        return;
    }

    if (command === 'status') {
        const data = await apiRequest('GET', '/api/v1/status');
        if (flags.json) return printJson(data);
        console.log(`Server: ${baseUrl}`);
        console.log(`Connected teachers: ${data.connectedTeachers}`);
        console.log(`Connected students: ${data.connectedStudents}`);
        console.log(`Uptime: ${data.uptimeSec}s`);
        return;
    }

    if (command === 'students') {
        const data = await apiRequest('GET', '/api/v1/students');
        if (flags.json) return printJson(data);
        printStudents(data.students);
        return;
    }

    if (command === 'announce') {
        const message = rest.join(' ').trim();
        if (!message) {
            throw new Error('Usage: prodesk announce <message> [--title text] [--duration sec] [--all|--students ids]');
        }
        const data = await apiRequest('POST', '/api/v1/announcements', {
            json: {
                title: flags.title || '',
                message,
                durationSec: Number(flags.duration) || 0,
                targets: resolveTargets(flags),
                senderName: 'CLI'
            }
        });
        if (flags.json) return printJson(data);
        console.log(`Announcement sent (id: ${data.announcement.id}) to ${data.recipients} student(s).`);
        return;
    }

    if (command === 'power') {
        const action = String(rest[0] || '').toLowerCase();
        if (!['shutdown', 'restart', 'logoff'].includes(action)) {
            throw new Error('Usage: prodesk power <shutdown|restart|logoff> [--all|--students ids] [--delay sec]');
        }
        const data = await apiRequest('POST', '/api/v1/power', {
            json: {
                action,
                delaySec: Number(flags.delay) || 0,
                targets: resolveTargets(flags),
                senderName: 'CLI'
            }
        });
        if (flags.json) return printJson(data);
        console.log(`Power action "${data.action}" sent to ${data.count} student(s) (command: ${data.commandId}).`);
        return;
    }

    if (command === 'wake') {
        const macs = flags.mac
            ? String(flags.mac).split(',').map((mac) => mac.trim()).filter(Boolean)
            : [];
        const data = await apiRequest('POST', '/api/v1/wake-on-lan', {
            json: {
                targets: resolveTargets(flags),
                macs
            }
        });
        if (flags.json) return printJson(data);
        console.log(`Wake-on-LAN sent from ${data.sent.length} MAC address(es): ${data.sent.join(', ')}`);
        if (data.failed && data.failed.length > 0) {
            console.log(`Failed: ${data.failed.map((entry) => `${entry.mac} (${entry.error})`).join(', ')}`);
        }
        return;
    }

    if (command === 'shared') {
        const sub = rest[0];
        if (sub === 'list') {
            const data = await apiRequest('GET', '/api/shared-files');
            if (flags.json) return printJson(data);
            printSharedFiles(data.files || []);
            return;
        }
        if (sub === 'upload') {
            const file = rest[1];
            if (!file) {
                throw new Error('Usage: prodesk shared upload <file> [--title text] [--description text]');
            }
            await uploadShared(file, flags);
            return;
        }
        if (sub === 'download') {
            const id = rest[1];
            if (!id) {
                throw new Error('Usage: prodesk shared download <id> [-o file]');
            }
            await downloadShared(id, flags.output);
            return;
        }
        if (sub === 'delete') {
            const id = rest[1];
            if (!id) {
                throw new Error('Usage: prodesk shared delete <id>');
            }
            await apiRequest('DELETE', `/api/shared-files/${encodeURIComponent(id)}`);
            console.log(`Deleted shared file ${id}.`);
            return;
        }
        throw new Error('Usage: prodesk shared <list|upload|download|delete> ...');
    }

    if (command === 'service') {
        await runServiceCommand(rest, flags);
        return;
    }

    throw new Error(`Unknown command: ${command}. Run "prodesk help".`);
}

main().catch((error) => {
    console.error(`Error: ${(error && error.message) || error}`);
    process.exitCode = 1;
});
