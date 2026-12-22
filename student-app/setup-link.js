/*
 * Shared helpers for LabDesk setup links.
 *
 * A setup link looks like:
 *   labdesk://setup?server=http%3A%2F%2F192.168.1.20%3A3001
 *
 * The teacher's website page builds the link. The student app parses it,
 * stores the server address, and connects without the student typing an IP.
 */

const DEFAULT_SERVER_PORT = '3001';

function normalizeServerUrl(raw) {
    if (raw === null || raw === undefined) {
        return null;
    }
    let value = String(raw).trim();
    if (!value) {
        return null;
    }
    if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) {
        value = 'http://' + value;
    }

    let parsed;
    try {
        parsed = new URL(value);
    } catch (_error) {
        return null;
    }

    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        return null;
    }
    if (!parsed.hostname || /\s/.test(parsed.hostname)) {
        return null;
    }
    if (parsed.username || parsed.password) {
        return null;
    }

    const port = parsed.port || DEFAULT_SERVER_PORT;
    return parsed.protocol + '//' + parsed.hostname + ':' + port;
}

function parseSetupProtocolUrl(rawUrl) {
    let parsed;
    try {
        parsed = new URL(String(rawUrl || '').trim());
    } catch (_error) {
        return null;
    }
    if (parsed.protocol !== 'labdesk:') {
        return null;
    }
    return normalizeServerUrl(parsed.searchParams.get('server'));
}

function buildSetupProtocolUrl(serverUrl) {
    const normalized = normalizeServerUrl(serverUrl);
    if (!normalized) {
        return null;
    }
    return 'labdesk://setup?server=' + encodeURIComponent(normalized);
}

module.exports = {
    DEFAULT_SERVER_PORT,
    normalizeServerUrl,
    parseSetupProtocolUrl,
    buildSetupProtocolUrl
};
