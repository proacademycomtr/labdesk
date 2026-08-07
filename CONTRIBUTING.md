# Contributing to LabDesk

Thanks for taking the time to contribute. LabDesk is a self-hosted classroom management suite used in real exam halls, so changes here affect live teaching environments — this guide exists to keep that safe and predictable.

Everything below expands on the [Contributing section of the README](README.md#contributing).

## Table of Contents

- [Code of Conduct](#code-of-conduct)
- [Ways to Contribute](#ways-to-contribute)
- [Before You Start](#before-you-start)
- [Development Setup](#development-setup)
- [Project Layout](#project-layout)
- [Making Changes](#making-changes)
  - [Branch Naming](#branch-naming)
  - [Commit Messages](#commit-messages)
  - [Code Style](#code-style)
- [Testing Your Changes](#testing-your-changes)
- [Pull Request Process](#pull-request-process)
- [Review Expectations](#review-expectations)
- [Scope Boundaries](#scope-boundaries)
- [Release Process](#release-process)
- [Getting Help](#getting-help)

---

## Code of Conduct

This project is governed by the [Code of Conduct](CODE_OF_CONDUCT.md). By participating, you agree to uphold it. Report unacceptable behavior to **internal-comms@intelligentlab.ai**.

---

## Ways to Contribute

You do not need to write code to help.

| Type | Where to start |
|---|---|
| 🐛 Report a bug | [Open a bug report](https://github.com/intelligentlab-ai/labdesk/issues/new?template=bug_report.yml) |
| ✨ Suggest a feature | [Open a feature request](https://github.com/intelligentlab-ai/labdesk/issues/new?template=feature_request.yml) |
| 📖 Improve docs | Edit the file and open a PR directly — no issue needed |
| 🌍 Translate | Comment on the localization roadmap issue |
| 🧑‍💻 Write code | Claim an issue labeled `good first issue` or `help wanted` |
| 🧪 Test a release candidate | Deploy it in a real lab and report what broke |
| 💬 Help others | Answer questions in Issues / Discussions |

Deployment reports from real labs are especially valuable — class size, network topology, and what failed under load are things maintainers cannot easily reproduce.

---

## Before You Start

1. **Search [existing issues](https://github.com/intelligentlab-ai/labdesk/issues)** — open *and* closed — so you don't duplicate work.
2. **Open an issue first** for anything larger than a small fix. Agreeing the approach before you write code avoids wasted effort on both sides.
3. **Comment on the issue** to claim it, so two people don't build the same thing.
4. **Don't open a PR for a security vulnerability** — follow [SECURITY.md](SECURITY.md) instead.

---

## Development Setup

**Prerequisites:** Windows 10/11 x64, [Node.js 18+](https://nodejs.org), [Git](https://git-scm.com). See the [README prerequisites table](README.md#prerequisites) for the full list.

```bash
# 1. Fork the repo on GitHub, then clone your fork
git clone https://github.com/<your-username>/labdesk.git
cd labdesk

# 2. Add the upstream remote so you can stay in sync
git remote add upstream https://github.com/intelligentlab-ai/labdesk.git

# 3. Install dependencies for both apps
cd teacher-app && npm install && npx @electron/rebuild -f -w better-sqlite3 && cd ..
cd student-app && npm install && cd ..

# 4. Create a branch off the default branch
git checkout -b feat/short-description
```

**Run both apps** in two terminals — the teacher app first (it hosts the server on port `3001`), then the student app pointed at `http://localhost:3001`. For most changes you'll want both running so you can see both sides of the connection.

```bash
# Terminal 1
cd teacher-app && npm start

# Terminal 2
cd student-app && npm start
```

> **`better-sqlite3` / `NODE_MODULE_VERSION` error?** The native module must be compiled against Electron's Node version, not your system Node. Run `npx @electron/rebuild -f -w better-sqlite3` inside `teacher-app`. Full details in [Troubleshooting](README.md#troubleshooting).

**Development on non-Windows machines** is possible for UI and server-side work, but lockdown features, screen capture, and the PowerShell input helper are Windows-only. Any PR touching those paths must be verified on Windows before it can be merged.

---

## Project Layout

```
labdesk/
├── teacher-app/     Electron app + embedded Express/Socket.IO server + SQLite
├── student-app/     Electron client — capture, lockdown enforcement, chat
└── .github/         Issue templates, PR template
```

The two apps communicate over Socket.IO (control, chat, thumbnails, commands) and WebRTC (the enlarged single-student live view). **Socket event names and IPC channel names are a shared contract** — changing one side without the other silently breaks the connection at runtime, and there is no compiler to catch it. Search both apps for an event name before renaming it.

---

## Making Changes

### Branch Naming

```
feat/<short-description>      # new feature
fix/<short-description>       # bug fix
docs/<short-description>      # documentation only
refactor/<short-description>  # no behavior change
perf/<short-description>      # performance work
chore/<short-description>     # tooling, deps, build
```

### Commit Messages

Follow [Conventional Commits](https://www.conventionalcommits.org/):

```
<type>(<optional scope>): <description>
```

Examples:

```
feat(teacher): add per-student bandwidth indicator to the grid
fix(student): prevent tray icon duplication after watchdog restart
docs(readme): document the LABDESK_TEACHER_TOKEN variable
perf(teacher): throttle thumbnail encoding above 30 students
```

Types: `feat` · `fix` · `docs` · `style` · `refactor` · `perf` · `test` · `build` · `ci` · `chore`

Keep the subject line under ~72 characters, in the imperative mood ("add", not "added"). Put the reasoning in the body — the *why* matters more than the *what*, which the diff already shows.

### Code Style

- **Match the style of the file you're editing.** This project favors internal consistency over any single external style guide.
- Use descriptive names; avoid single-letter identifiers outside tight loops.
- Comment the *why*, not the *what*.
- Keep IPC and socket event names in the existing convention so both apps stay in sync.
- **Never log the teacher token, student file contents, screen data, or student-identifying details.** This is a hard rule — logs from exam halls end up in bug reports.
- Don't commit `node_modules/`, `dist/`, `.env`, or any real credentials.

---

## Testing Your Changes

There is no automated test suite yet (adding one is on the [roadmap](README.md#roadmap) — contributions very welcome). Until then, **manual verification on Windows x64 is required** and you must describe what you tested in the PR.

Baseline check for any change:

1. Teacher app starts and the server comes up on `3001`.
2. At least one student connects and appears in the grid.
3. Thumbnails update; the enlarged WebRTC view opens and stays smooth.
4. Chat works both directions.
5. Disconnect and reconnect a student — it recovers cleanly.

Additionally, if you touched:

| Area | Also verify |
|---|---|
| **Exam mode / timer** | Timer counts down and auto-freeze fires at zero |
| **Lockdown** | USB, Bluetooth, app, and Wi-Fi transfer locks apply *and release* — a lock left on after class is a serious bug |
| **Internet modes** | All four modes, including subdomain handling in the allowlist |
| **Remote control** | Keyboard and mouse injection on a second physical machine, not just localhost |
| **Files / assignments** | Upload, deadline enforcement, ZIP download, Office→PDF preview |
| **Recording** | Output file plays back and is not truncated |
| **Networking** | Two physical machines on a real LAN — localhost hides latency and firewall issues |

Test with more than one student where the change affects the grid, broadcast, or performance.

---

## Pull Request Process

1. **Sync with upstream** before opening:
   ```bash
   git fetch upstream
   git rebase upstream/main
   ```
2. **Keep the PR focused** — one logical change. Unrelated cleanups belong in their own PR.
3. **Fill in the PR template** completely, including what you tested and on what hardware.
4. **Link the issue** with `Closes #123`.
5. **Update the docs** — README, `.env.example`, or in-app help — whenever behavior or configuration changes.
6. **Add screenshots or a short clip** for any UI change.
7. **Mark it a draft** if you want early feedback on an unfinished approach.

### PR Checklist

- [ ] Branch is up to date with the default branch
- [ ] Commits follow Conventional Commits
- [ ] Change is scoped to a single concern
- [ ] Manually verified on Windows x64 (teacher + student)
- [ ] Tested with two physical machines if the change touches networking
- [ ] Locks/restrictions release correctly if the change touches lockdown
- [ ] No secrets, tokens, `.env` files, or `node_modules` committed
- [ ] No logging of tokens, screen data, or student-identifying details
- [ ] Docs updated if behavior or configuration changed
- [ ] Linked issue referenced in the description

---

## Review Expectations

- A maintainer aims to give a first response within a few working days.
- **Push follow-up commits rather than force-pushing mid-review**, so reviewers can see what changed. Squashing happens at merge.
- Review comments are about the code, not the author. If feedback seems wrong, say so — a reasoned disagreement is welcome.
- PRs with no response to review feedback for **30 days** may be closed. Reopen any time.
- Maintainers may push small fixes directly to your branch to get a PR over the line.

---

## Scope Boundaries

LabDesk includes screen capture, remote input injection, and system-policy control. Those capabilities are legitimate in a **supervised, disclosed, consent-based lab** — and dangerous outside one. Contributions are held to that line:

**Will not be merged:**

- Covert or hidden operation — anything that removes the student-side indication that monitoring is active
- Detection evasion, anti-forensics, or hiding the client from Task Manager, admins, or endpoint security
- Silent data exfiltration, or sending student data anywhere outside the institution's LAN
- Persistence mechanisms that survive an administrator's deliberate uninstall
- Keylogging beyond what an exam-integrity feature requires and discloses

**Welcomed:**

- Clearer student-side disclosure of what is being monitored
- Reliability, performance, and scale work for larger labs
- Accessibility and localization
- Documentation, deployment guides, and hardening advice
- Tests and CI

If you're unsure which side of the line an idea falls on, open an issue and ask before building it.

---

## Release Process

Maintainers handle releases. LabDesk follows [Semantic Versioning](https://semver.org/):

- **MAJOR** — breaking change to the teacher↔student protocol (mixed versions in one lab will not work)
- **MINOR** — backward-compatible features
- **PATCH** — backward-compatible fixes

Notable changes go in [CHANGELOG.md](CHANGELOG.md) under `## [Unreleased]`. Add your entry in the PR — it's much easier than reconstructing it at release time.

Because teacher and student apps must speak the same protocol, **any change to socket events, IPC channels, or the auth handshake is potentially breaking** and must be called out explicitly in the PR description.

---

## Getting Help

| Need | Where |
|---|---|
| Deployment or "how do I…" questions | [Discussions](https://github.com/intelligentlab-ai/labdesk/discussions) |
| Bugs and feature proposals | [Issues](https://github.com/intelligentlab-ai/labdesk/issues) |
| Security vulnerabilities | [SECURITY.md](SECURITY.md) — **not** a public issue |
| Anything else | internal-comms@intelligentlab.ai |

Thanks for contributing to LabDesk. 🖥️
