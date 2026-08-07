# Security Policy

LabDesk can capture screens, inject keyboard and mouse input, and change system-level policy on student machines. A vulnerability here is high-impact, and it lands in schools and exam halls. Please treat disclosure accordingly.

## Supported Versions

| Version | Supported |
|---|:---:|
| 1.0.x | ✅ |
| < 1.0 | ❌ |

Only the latest release line receives security fixes. Upgrade before reporting if you can.

## Reporting a Vulnerability

**Do not report security vulnerabilities through public GitHub issues, Discussions, or pull requests.**

Use one of these private channels instead:

1. **GitHub Private vulnerability reporting** — the [Security tab](https://github.com/intelligentlab-ai/labdesk/security/advisories/new) of this repository ([how it works](https://docs.github.com/en/code-security/security-advisories/guidance-on-reporting-and-writing-information-about-vulnerabilities/privately-reporting-a-security-vulnerability)). Preferred.
2. **Email** — **internal-comms@intelligentlab.ai** with `[SECURITY]` in the subject line.

### What to Include

The more of this you provide, the faster a fix ships:

- **Affected component** — teacher app, student app, or both
- **Version** and install method (installer or from source)
- **Type of issue** — e.g. authentication bypass, privilege escalation, RCE, lockdown bypass, token disclosure, unauthorized screen access
- **Impact** — what an attacker gains, and what access they need to start (student PC? same LAN? physical access?)
- **Reproduction steps**, and a proof-of-concept if you have one
- **Environment** — Windows version, network topology, lab size
- Any suggested mitigation

### What to Expect

| Stage | Target |
|---|---|
| Acknowledgment of your report | within **72 hours** |
| Initial assessment and severity | within **7 days** |
| Fix or mitigation plan communicated | within **30 days** |
| Public advisory + patched release | coordinated with you |

We'll keep you updated as the fix progresses. Please allow a reasonable window before public disclosure so deployed labs can update. You'll be credited in the advisory unless you'd rather not be.

## Scope

**In scope:**

- Authentication bypass of the teacher token, or impersonating a teacher on the LAN
- Unauthorized screen viewing, recording, or input injection
- Lockdown bypass that defeats exam integrity (USB, application, internet, Bluetooth, Wi-Fi transfer)
- Privilege escalation on teacher or student machines
- Remote code execution via the Socket.IO channel, WebRTC signaling, file distribution, or assignment upload paths
- Path traversal or arbitrary file write through file/assignment handling
- Disclosure of the teacher token, student submissions, SQLite contents, or activity reports
- Tamper-resistance bypass that lets a student silently disable the client during an exam

**Out of scope:**

- Anything requiring the attacker to already hold administrator rights on the target machine
- Physical attacks on unattended, unlocked machines
- Missing code-signing on release binaries (a known gap — see the [roadmap](README.md#roadmap))
- Social engineering of teachers or students
- Denial of service by flooding the LAN, or general network-level attacks against infrastructure LabDesk doesn't control
- Vulnerabilities in third-party dependencies with no exploitable path in LabDesk — report those upstream
- Findings from automated scanners with no demonstrated impact

## Deployment Hardening

Recommendations for institutions running LabDesk:

- **Protect the teacher token.** Keep `LABDESK_TEACHER_TOKEN` secret and rotate it if a teacher machine is lost, reimaged, or leaves the institution. Anyone holding it can control the lab.
- **Use a dedicated VLAN** for lab machines where practical, and enable client isolation between students.
- **Never commit `.env` files** or bake tokens into deployment images shared outside the institution.
- **Code-sign the installers** with your institution's certificate before mass deployment.
- **Keep student PCs patched** — LabDesk's lockdown assumes the underlying OS is not already compromised.
- **Restrict physical access** to the teacher machine; it is the single point of control for the room.
- **Disclose monitoring to students.** Tell them what is captured and when. This is an ethical requirement and, in many jurisdictions, a legal one.
- **Turn lockdown off after class.** Verify USB, Bluetooth, and application restrictions have released.

## A Note on Intended Use

LabDesk is built for supervised, consent-based lab environments where the operator administers the machines and participants know monitoring is active. Reports that amount to "this tool can monitor people" describe the documented purpose, not a vulnerability. Reports that it can do so **covertly, without authorization, or beyond the operator's own machines** are exactly what we want to hear about.
