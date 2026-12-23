# ProDesk Student — SAFETY RESET (runs as SYSTEM at every startup + logon).
#
# Last line of defence against the exam "Block All Internet" mode bricking a PC. That mode
# sets a Windows Firewall outbound block; if it is ever left applied (crash, hard power-off,
# uninstall of an old build) Windows can no longer verify apps and NOTHING opens ("Your
# Internet security settings prevented one or more files from being opened").
#
# A dedicated Scheduled Task (ProDeskStudentSafetyReset) runs THIS script as SYSTEM at boot
# and at logon, completely independent of the Electron app — so even if the app never
# launches, the machine is restored to a working state before the user hits the wall. If an
# exam is genuinely running, the teacher re-applies the policy a few seconds after the app
# reconnects.
#
# NOTE: "Allow Only Listed Sites" is now enforced with BROWSER ENTERPRISE POLICY, never a
# system proxy. This script therefore touches NO proxy settings at all — and must not be
# changed to. (The old proxy version of that mode is what bricked PCs in the first place.)

$ErrorActionPreference = 'SilentlyContinue'

# 1) Firewall: re-allow outbound and drop our exam rules.
try { netsh advfirewall set allprofiles firewallpolicy blockinbound,allowoutbound | Out-Null } catch { }
try { Get-NetFirewallRule -DisplayName 'ProDesk Exam*' -ErrorAction SilentlyContinue | Remove-NetFirewallRule -ErrorAction SilentlyContinue } catch { }

# 2) Remove any leftover ProDesk block section from the hosts file (exam "Block Specific Sites").
try {
    $hosts = Join-Path $env:SystemRoot 'System32\drivers\etc\hosts'
    if (Test-Path $hosts) {
        $c = Get-Content -LiteralPath $hosts -Raw -ErrorAction SilentlyContinue
        if ($c -and $c -match 'ProDesk Exam URL Block') {
            $c2 = [regex]::Replace($c, "(?s)\r?\n?# ProDesk Exam URL Block Start.*?# ProDesk Exam URL Block End\r?\n?", "`r`n")
            [System.IO.File]::WriteAllText($hosts, $c2, [System.Text.Encoding]::ASCII)
        }
    }
} catch { }

# 3) Remove any leftover exam "Allow Only Listed Sites" browser policy. Only the two
#    subkeys ProDesk creates are removed, so an IT-managed Chrome/Edge policy survives.
try {
    $roots = @(
        'HKLM:\SOFTWARE\Policies\Google\Chrome',
        'HKLM:\SOFTWARE\Policies\Microsoft\Edge',
        'HKLM:\SOFTWARE\Policies\Chromium',
        'HKLM:\SOFTWARE\Policies\BraveSoftware\Brave',
        'HKLM:\SOFTWARE\Policies\Vivaldi',
        'HKLM:\SOFTWARE\Policies\Opera Software\Opera'
    )
    foreach ($root in $roots) {
        foreach ($name in @('URLBlocklist', 'URLAllowlist')) {
            $k = Join-Path $root $name
            if (Test-Path -LiteralPath $k) {
                Remove-Item -LiteralPath $k -Recurse -Force -ErrorAction SilentlyContinue
            }
        }
    }
} catch { }

# 4) Remove a Firefox policies.json we wrote (identified by our marker file, so an
#    IT-managed policies.json is never deleted).
try {
    foreach ($base in @($env:ProgramFiles, ${env:ProgramFiles(x86)})) {
        if (-not $base) { continue }
        Get-ChildItem -LiteralPath $base -Directory -Filter 'Mozilla Firefox*' -ErrorAction SilentlyContinue | ForEach-Object {
            $dist   = Join-Path $_.FullName 'distribution'
            $marker = Join-Path $dist '.prodesk-policy'
            if (Test-Path -LiteralPath $marker) {
                Remove-Item -LiteralPath (Join-Path $dist 'policies.json') -Force -ErrorAction SilentlyContinue
                Remove-Item -LiteralPath $marker -Force -ErrorAction SilentlyContinue
            }
        }
    }
} catch { }

exit 0
