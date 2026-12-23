// ============================================================================
// ProDesk Student — BROWSER POLICY ALLOWLIST  ("Allow Only Listed Sites")
// ============================================================================
//
// Enforces the exam allow-list at the BROWSER level using enterprise policy,
// NOT at the OS network level.
//
// ⚠️ WHY IT IS DONE THIS WAY — READ BEFORE CHANGING ANYTHING HERE.
// This mode previously ran a local whitelist proxy on 127.0.0.1:8717 and pointed
// the WinINET system proxy (ProxyEnable/ProxyServer in HKCU *and* HKLM with
// ProxySettingsPerUser=0) at it, plus firewall DefaultOutboundAction=Block.
// A crash / hard-kill / power-off left the PC aimed at a dead proxy with outbound
// blocked, so Windows could no longer complete its Authenticode, SmartScreen and
// security-zone lookups — and then NOTHING would launch, not even cmd or Task
// Manager ("Your Internet security settings prevented one or more files from
// being opened"). Lab PCs had to be re-imaged.
//
// This module must NEVER:
//   • touch ProxyEnable / ProxyServer / ProxyOverride / ProxySettingsPerUser
//   • run a proxy the OS is pointed at
//   • set a global firewall outbound block
//
// Worst case if this policy is ever left applied after a crash: browsing is
// restricted. Windows still boots and every application still launches. That is
// the entire point of the design.
//
// MECHANISM
//   Chromium family — HKLM\SOFTWARE\Policies\<vendor>\URLBlocklist  "1" = "*"
//                     HKLM\SOFTWARE\Policies\<vendor>\URLAllowlist  "1".."N" = domains
//     The allowlist takes precedence over the blocklist, and a BARE host filter
//     ("chatgpt.com") already matches the host, every subdomain and every path —
//     which is exactly the matching rule this feature requires. (A leading dot,
//     ".chatgpt.com", would mean exact-host-only — so we must NOT emit that.)
//   Firefox — ignores Chromium policy; uses a WebsiteFilter policy written to
//     <install>\distribution\policies.json.
// ============================================================================

const fs = require('fs');
const os = require('os');
const path = require('path');

// Chromium-family policy roots. Each is independent; a browser that isn't
// installed simply ends up with an unused (harmless) registry key.
const CHROMIUM_POLICY_ROOTS = [
    'HKLM\\SOFTWARE\\Policies\\Google\\Chrome',
    'HKLM\\SOFTWARE\\Policies\\Microsoft\\Edge',
    'HKLM\\SOFTWARE\\Policies\\Chromium',
    'HKLM\\SOFTWARE\\Policies\\BraveSoftware\\Brave',
    'HKLM\\SOFTWARE\\Policies\\Vivaldi',
    'HKLM\\SOFTWARE\\Policies\\Opera Software\\Opera'
];

// Written next to a policies.json WE created, so a clear only ever deletes our
// own file and never an IT-managed one that happened to be there first.
const FIREFOX_MARKER_NAME = '.prodesk-policy';

// ⚠️ Browsers read enterprise policy ONCE, AT LAUNCH. Measured on Windows 11 + Chrome:
// a browser that was already running did NOT pick up a newly-written URLBlocklist within
// 60-76s, with or without the policy root key pre-existing. The same staleness applies in
// reverse — after the policy is removed, an already-running browser keeps enforcing it.
// So a policy change is only truly in effect once these processes are restarted. This is
// also required for exam integrity: a tab loaded BEFORE the exam would otherwise stay
// usable and bypass the allow-list completely.
// ProDeskStudent.exe is deliberately absent — we must never kill ourselves.
const BROWSER_EXE_NAMES = [
    'chrome.exe', 'msedge.exe', 'brave.exe', 'vivaldi.exe',
    'opera.exe', 'opera_gx.exe', 'firefox.exe'
];

// taskkill argument sets. taskkill is a core Windows tool, starts in milliseconds, and
// returns non-zero when the process simply isn't running — which keeps this idempotent.
function getCloseBrowserCommands() {
    return BROWSER_EXE_NAMES.map((name) => ['/IM', name, '/F', '/T']);
}

// ---------------------------------------------------------------------------
// Domain normalisation
// ---------------------------------------------------------------------------

// Reduce a free-form entry ("https://www.ChatGPT.com/foo", "chatgpt.com/") to a
// bare lowercase hostname. Returns null when the input is not a usable host.
// A leading dot is stripped deliberately: in the Chromium filter format a dotted
// host means "exact host only", which would break subdomain matching.
function normalizeAllowedDomain(rawValue) {
    const value = String(rawValue || '').trim();
    if (!value) return null;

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
            .split('/')[0].split('?')[0].split('#')[0].split(':')[0];
    }

    host = String(host || '').trim().toLowerCase().replace(/^\.+/, '').replace(/\.+$/, '');
    if (!host || host === 'localhost' || host === '127.0.0.1' || host === '::1') {
        return null;
    }
    // Must look like a hostname; reject anything with whitespace/quotes that
    // could otherwise be smuggled into a generated script.
    if (!/^[a-z0-9.-]+$/.test(host)) return null;

    return host;
}

function normalizeAllowedDomains(list) {
    const seen = new Set();
    const out = [];
    (Array.isArray(list) ? list : []).forEach((entry) => {
        const host = normalizeAllowedDomain(entry);
        if (host && !seen.has(host)) {
            seen.add(host);
            out.push(host);
        }
    });
    return out;
}

// ---------------------------------------------------------------------------
// Firefox
// ---------------------------------------------------------------------------

function getFirefoxInstallDirs() {
    const roots = [
        process.env['ProgramFiles'],
        process.env['ProgramFiles(x86)'],
        process.env['ProgramW6432']
    ].filter(Boolean);

    const dirs = [];
    roots.forEach((root) => {
        let entries = [];
        try {
            entries = fs.readdirSync(root, { withFileTypes: true });
        } catch (_) {
            return;
        }
        entries.forEach((entry) => {
            if (!entry.isDirectory()) return;
            if (!/^Mozilla Firefox/i.test(entry.name)) return;
            const dir = path.join(root, entry.name);
            if (fs.existsSync(path.join(dir, 'firefox.exe')) && !dirs.includes(dir)) {
                dirs.push(dir);
            }
        });
    });
    return dirs;
}

// Domain -> the two Firefox match patterns that cover the bare host AND all subdomains.
function firefoxHostPatterns(domains) {
    const patterns = [];
    domains.forEach((d) => {
        patterns.push(`*://*.${d}/*`);
        patterns.push(`*://${d}/*`);
    });
    return patterns;
}

// ALLOW-ONLY: block everything, then except the approved domains.
function buildFirefoxPolicyObject(domains) {
    return {
        policies: {
            WebsiteFilter: {
                Block: ['<all_urls>'],
                Exceptions: firefoxHostPatterns(domains)
            }
        }
    };
}

// BLOCK-LIST: block only the listed domains, allow everything else.
function buildFirefoxBlockPolicyObject(domains) {
    return {
        policies: {
            WebsiteFilter: {
                Block: firefoxHostPatterns(domains)
            }
        }
    };
}

// Idempotent: writes OUR policies.json (+ marker) or leaves a pre-existing IT-managed
// policies.json untouched. `policyObject` is the full { policies: {...} } document.
function writeFirefoxPolicy(policyObject) {
    const results = [];
    getFirefoxInstallDirs().forEach((dir) => {
        const distDir = path.join(dir, 'distribution');
        const policyPath = path.join(distDir, 'policies.json');
        const markerPath = path.join(distDir, FIREFOX_MARKER_NAME);
        try {
            if (fs.existsSync(policyPath) && !fs.existsSync(markerPath)) {
                results.push({ dir, skipped: 'pre-existing policies.json not created by ProDesk' });
                return;
            }
            fs.mkdirSync(distDir, { recursive: true });
            fs.writeFileSync(policyPath, JSON.stringify(policyObject, null, 2), 'utf8');
            fs.writeFileSync(markerPath, 'ProDesk exam policy. Safe to delete.\r\n', 'utf8');
            results.push({ dir, applied: true });
        } catch (error) {
            results.push({ dir, error: error.message });
        }
    });
    return results;
}

function applyFirefoxPolicy(domains) {
    return writeFirefoxPolicy(buildFirefoxPolicyObject(domains));
}

function applyFirefoxBlockPolicy(domains) {
    return writeFirefoxPolicy(buildFirefoxBlockPolicyObject(domains));
}

// Only removes a policies.json we created (marker present). Idempotent.
function clearFirefoxPolicy() {
    const results = [];
    getFirefoxInstallDirs().forEach((dir) => {
        const distDir = path.join(dir, 'distribution');
        const policyPath = path.join(distDir, 'policies.json');
        const markerPath = path.join(distDir, FIREFOX_MARKER_NAME);
        try {
            if (fs.existsSync(markerPath)) {
                fs.rmSync(policyPath, { force: true });
                fs.rmSync(markerPath, { force: true });
                results.push({ dir, cleared: true });
            } else {
                results.push({ dir, cleared: false });
            }
        } catch (error) {
            results.push({ dir, error: error.message });
        }
    });
    return results;
}

// ---------------------------------------------------------------------------
// Chromium-family registry policy
// ---------------------------------------------------------------------------

function psQuote(value) {
    return String(value).replace(/'/g, "''");
}

// PowerShell used for APPLY (many key/value writes in one elevated pass).
function buildBrowserAllowlistApplyScript(rawDomains) {
    const domains = normalizeAllowedDomains(rawDomains);
    if (domains.length === 0) {
        // Never emit a bare "block everything" policy — an empty allow list must
        // leave browsing untouched, not brick it.
        return buildBrowserAllowlistClearScript();
    }

    const lines = [
        "$ErrorActionPreference = 'Continue'",
        '# ProDesk exam allow-list -- browser policy only. Touches NO proxy and NO firewall.',
        `$roots = @(${CHROMIUM_POLICY_ROOTS.map(r => `'${psQuote(r.replace(/^HKLM\\/, 'HKLM:\\'))}'`).join(',')})`,
        `$allowed = @(${domains.map(d => `'${psQuote(d)}'`).join(',')})`,
        'foreach ($root in $roots) {',
        "    $block = Join-Path $root 'URLBlocklist'",
        "    $allow = Join-Path $root 'URLAllowlist'",
        '    foreach ($k in @($block, $allow)) {',
        '        if (Test-Path -LiteralPath $k) { Remove-Item -LiteralPath $k -Recurse -Force -ErrorAction SilentlyContinue }',
        '        New-Item -Path $k -Force -ErrorAction SilentlyContinue | Out-Null',
        '    }',
        '    # Block everything...',
        "    New-ItemProperty -Path $block -Name '1' -Value '*' -PropertyType String -Force -ErrorAction SilentlyContinue | Out-Null",
        '    # ...then re-allow the approved domains. A BARE host matches the host,',
        '    # all its subdomains and all paths. Allowlist beats blocklist.',
        '    for ($i = 0; $i -lt $allowed.Count; $i++) {',
        '        New-ItemProperty -Path $allow -Name ([string]($i + 1)) -Value $allowed[$i] -PropertyType String -Force -ErrorAction SilentlyContinue | Out-Null',
        '    }',
        '}',
        'exit 0'
    ];
    return lines.join('\r\n');
}

// BLOCK-LIST ("Block Listed Sites Only") — URLBlocklist = the listed domains, NO '*' and
// NO allowlist, so everything else keeps working. A BARE host blocks the host + all its
// subdomains + all paths (verified), and — unlike the hosts file — this is NOT bypassed by
// the browser's DNS-over-HTTPS. Any leftover URLAllowlist (from a previous allow-list exam)
// is removed so the two modes never mix.
function buildBrowserBlocklistApplyScript(rawDomains) {
    const domains = normalizeAllowedDomains(rawDomains);
    if (domains.length === 0) {
        // Nothing to block -> clear, never leave an empty policy behind.
        return buildBrowserAllowlistClearScript();
    }

    const lines = [
        "$ErrorActionPreference = 'Continue'",
        '# ProDesk exam block-list -- browser policy only. Touches NO proxy and NO firewall.',
        `$roots = @(${CHROMIUM_POLICY_ROOTS.map(r => `'${psQuote(r.replace(/^HKLM\\/, 'HKLM:\\'))}'`).join(',')})`,
        `$blocked = @(${domains.map(d => `'${psQuote(d)}'`).join(',')})`,
        'foreach ($root in $roots) {',
        "    $block = Join-Path $root 'URLBlocklist'",
        "    $allow = Join-Path $root 'URLAllowlist'",
        '    # Drop any allow-list leftovers, then rebuild a fresh block list.',
        '    if (Test-Path -LiteralPath $allow) { Remove-Item -LiteralPath $allow -Recurse -Force -ErrorAction SilentlyContinue }',
        '    if (Test-Path -LiteralPath $block) { Remove-Item -LiteralPath $block -Recurse -Force -ErrorAction SilentlyContinue }',
        '    New-Item -Path $block -Force -ErrorAction SilentlyContinue | Out-Null',
        '    for ($i = 0; $i -lt $blocked.Count; $i++) {',
        '        New-ItemProperty -Path $block -Name ([string]($i + 1)) -Value $blocked[$i] -PropertyType String -Force -ErrorAction SilentlyContinue | Out-Null',
        '    }',
        '}',
        'exit 0'
    ];
    return lines.join('\r\n');
}

// PowerShell CLEAR (used by the async paths and self-heal). Shared by BOTH modes —
// it removes URLBlocklist and URLAllowlist regardless of which mode wrote them.
function buildBrowserAllowlistClearScript() {
    return [
        "$ErrorActionPreference = 'Continue'",
        '# Idempotent: removes ONLY the two policy subkeys ProDesk creates.',
        `$roots = @(${CHROMIUM_POLICY_ROOTS.map(r => `'${psQuote(r.replace(/^HKLM\\/, 'HKLM:\\'))}'`).join(',')})`,
        'foreach ($root in $roots) {',
        "    foreach ($name in @('URLBlocklist','URLAllowlist')) {",
        '        $k = Join-Path $root $name',
        '        if (Test-Path -LiteralPath $k) { Remove-Item -LiteralPath $k -Recurse -Force -ErrorAction SilentlyContinue }',
        '    }',
        '}',
        'exit 0'
    ].join('\r\n');
}

// reg.exe argument sets for the SYNCHRONOUS quit-time clear. reg.exe is a core
// Windows tool that always launches and does purely local work, so it stays
// reliable in exactly the situations where cleanup matters most. Deleting a key
// that does not exist is a harmless non-zero exit, which keeps this idempotent.
function getClearRegCommands() {
    const cmds = [];
    CHROMIUM_POLICY_ROOTS.forEach((root) => {
        ['URLBlocklist', 'URLAllowlist'].forEach((name) => {
            cmds.push(['delete', `${root}\\${name}`, '/f']);
        });
    });
    return cmds;
}

module.exports = {
    CHROMIUM_POLICY_ROOTS,
    FIREFOX_MARKER_NAME,
    BROWSER_EXE_NAMES,
    getCloseBrowserCommands,
    normalizeAllowedDomain,
    normalizeAllowedDomains,
    getFirefoxInstallDirs,
    buildFirefoxPolicyObject,
    buildFirefoxBlockPolicyObject,
    applyFirefoxPolicy,
    applyFirefoxBlockPolicy,
    clearFirefoxPolicy,
    buildBrowserAllowlistApplyScript,
    buildBrowserBlocklistApplyScript,
    buildBrowserAllowlistClearScript,
    getClearRegCommands
};
