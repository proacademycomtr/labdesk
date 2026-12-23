<div align="center">

# 🖥️ ProDesk

**Self-hosted classroom remote-desktop and exam-lockdown suite for Windows labs.**

Monitor, control, and lock down every PC in a computer lab from one teacher machine — over your own LAN, with no cloud and no per-seat subscription.

[![Platform](https://img.shields.io/badge/platform-Windows%20x64-0078D6?logo=windows&logoColor=white)](#prerequisites)
[![Electron](https://img.shields.io/badge/Electron-2B2E3A?logo=electron&logoColor=9FEAF9)](https://www.electronjs.org/)
[![Node.js](https://img.shields.io/badge/Node.js-18%2B-5FA04E?logo=nodedotjs&logoColor=white)](https://nodejs.org)
[![Socket.IO](https://img.shields.io/badge/Socket.IO-010101?logo=socketdotio&logoColor=white)](https://socket.io/)
[![Release](https://img.shields.io/badge/release-v1.0.0-blue)](https://github.com/proacademycomtr/prodesk/releases)
[![PRs Welcome](https://img.shields.io/badge/PRs-welcome-brightgreen)](#contributing)

[Download](#download) · [Quick Start](#getting-started) · [Features](#features) · [Contributing](#contributing) · [Report a Bug](#issue-tracking)

</div>

---

## Table of Contents

- [About](#about)
- [Download](#download)
- [Features](#features)
- [Feature Comparison](#feature-comparison)
- [Tech Stack](#tech-stack)
- [Getting Started](#getting-started)
  - [Prerequisites](#prerequisites)
  - [Option A — Install the Prebuilt App](#option-a--install-the-prebuilt-app-end-users)
  - [Option B — Run from Source](#option-b--run-from-source-developers)
- [Usage](#usage)
- [Building & Packaging](#building--packaging)
- [REST API & CLI](#rest-api--cli)
- [System Service](#system-service)
- [Website & Student Setup Links](#website--student-setup-links)
- [Android Student Client & Store Publishing](#android-student-client--store-publishing)
- [Troubleshooting](#troubleshooting)
- [Roadmap](#roadmap)
- [Contributing](#contributing)
- [Issue Tracking](#issue-tracking)
- [Security](#security)
- [Code of Conduct](#code-of-conduct)
- [License](#license)
- [Maintainers & Support](#maintainers--support)
- [Acknowledgments](#acknowledgments)

---

## About

**ProDesk** is a complete classroom and computer-lab management platform for schools,
universities, coaching centers, and corporate training rooms. From a single teacher's
computer, an instructor can watch every student's screen live, take remote control to guide
or demonstrate, freeze machines to hold attention, lock down PCs during exams (restricting
internet, USB drives, and unapproved apps), distribute files and assignments, record
sessions, and chat with the class — all running over the institution's existing local
network, with **no monthly cloud subscription** and **no student data leaving the building**.

Its potential is straightforward: any organization that runs supervised computer labs —
academic exams, coding and IT classes, certification testing, digital-literacy or corporate
training — can turn an ordinary room of PCs into a fully monitored, exam-ready,
tamper-resistant environment. Because it is self-hosted and deployed once per site, ProDesk
offers a **lower-cost, data-private alternative** to recurring per-seat licenses charged by
established commercial tools (such as Faronics Insight, Classroom Spy), while giving each
institution complete ownership and control of its own setup.

> A Windows-only classroom control suite: a **Teacher app** that monitors, controls, and runs
> exams on student PCs, and a **tamper-resistant Student client**, connected over the local
> network in real time.

---

## Download

Use the download website: **[proacademycomtr.github.io/prodesk](https://proacademycomtr.github.io/prodesk/)** (Turkish and English).

| Component | Installs on | Available for |
|---|---|---|
| **Teacher** | The instructor's PC (also runs the built-in server) | Windows x64, macOS (Intel + Apple Silicon), Linux (AppImage / deb x64) |
| **Student** | Each student / lab PC | Windows x64, macOS (Intel + Apple Silicon), Linux (AppImage / deb x64) |
| **Student (Android)** | Student phones / tablets | Google Play — coming soon |

Installers are built by the [Build Desktop Releases](.github/workflows/release.yml) workflow and attached to **[GitHub Releases](https://github.com/proacademycomtr/prodesk/releases)**.

> The installers are not code-signed yet. On Windows, SmartScreen may warn on first launch: choose **More info → Run anyway**. On macOS 15 and later, the first launch shows an "Apple could not verify" warning: go to **System Settings → Privacy & Security** and click **Open Anyway**.

---

## Features

**Monitoring & control**
- Real-time screen grid of every connected student (live JPEG thumbnails)
- Enlarge any single student to a smooth ~30 fps **WebRTC** live view
- Remote **keyboard & mouse** control to guide or demonstrate
- **Freeze** one student or the whole room; **auto-freeze** every screen when the exam timer hits zero

**Class interaction**
- Two-way **chat** — broadcast to all, individual, or multiple selected students
- **File distribution** — drag-and-drop a file to share with the class
- **Assignment portal** — post assignments (deadline + allowed file types), students submit, teacher downloads all as a ZIP, with in-app Office→PDF preview
- Built-in **PDF / slide viewer** with live teacher annotations
- **Screen recording** of a single student or the grid

**Exam mode & lockdown**
- **Countdown timer** with presets and a whole-class freeze at zero
- **Internet access modes:** allow all · block all · block only listed sites · **allow only listed sites** (browser-policy allowlist, subdomain-aware)
- **Application lockdown** — only teacher-approved apps may run
- **USB / pendrive lock**, **Bluetooth lock**, **Wi-Fi transfer lock**
- **Activity reports** — per-student timeline, exportable

**Platform**
- **Tamper-resistant** student client (close-to-tray, password-protected quit, watchdog)
- Individual **teacher profile** + shared auth token to stop rogue LAN devices posing as teacher
- Runs entirely over the local **LAN** — self-hosted, no cloud

---

## Feature Comparison

How ProDesk compares to established commercial classroom-management tools.

| Feature | ProDesk | Faronics Insight | Classroom Spy |
|---|:---:|:---:|:---:|
| Real-time screen grid | ✓ | ✓ | ✓ |
| Remote keyboard / mouse | ✓ | ✕ | ✕ |
| Screen freeze | ✓ | ✕ | ✕ |
| Auto-freeze at timer zero | ✓ | ✕ | ✕ |
| File distribution | ✓ | ✓ | ✓ |
| Two-way instructor–student chat | ✓ | Limited | Limited |
| Screen recording | ✓ | ✕ | ✓ |
| Exam countdown timer | ✓ | ✕ | ✕ |
| URL restriction | ✓ | Limited | ✓ |
| Activity report | ✓ | ✕ | ✓ |
| Application lockdown | ✓ | ✕ | ✓ |
| Individual teacher profile | ✓ | ✕ | ✕ |
| Assignment portal | ✓ | ✕ | ✕ |
| USB / pendrive lock | ✓ | ✕ | ✕ |
| Bluetooth lock | ✓ | ✕ | ✕ |
| Wi-Fi transfer lock | ✓ | ✕ | ✕ |
| Internet access mode | ✓ | ✕ | ✕ |
| Works over LAN | ✓ | ✓ | ✓ |

<sub>✓ = supported · Limited = partial · ✕ = not available. Comparison reflects the vendors' publicly documented feature sets at the time of writing; corrections via [issue](#issue-tracking) are welcome.</sub>

---

## Tech Stack

| Layer | Technology |
|---|---|
| Desktop apps | **Electron** (Teacher + Student) |
| Real-time messaging | **Socket.IO** |
| Live single-student video | **WebRTC** (`simple-peer`) |
| Embedded server | **Node.js + Express** (bundled inside the Teacher app) |
| Database | **SQLite** (`better-sqlite3`) |
| Screen capture | `screenshot-desktop` · Electron `desktopCapturer` |
| Active-window tracking | `active-win` |
| Remote input | PowerShell helper (`control-helper.ps1`) |
| PDF / slides | `pdfjs-dist` (pdf.js) |
| File uploads | `multer` |
| Recording / encoding | `ffmpeg-static` · `fluent-ffmpeg` |
| Packaging | `electron-builder` (NSIS installer + portable) |
| Platform | **Windows x64** |

---

## Getting Started

### Prerequisites

| Requirement | Notes |
|---|---|
| **Windows 10 / 11 (x64)** | Teacher and student machines |
| **Node.js 18+** | Source builds only — <https://nodejs.org> |
| **Git** | Source builds only — <https://git-scm.com> |
| **Visual Studio Code** (optional) | Convenient for running both apps side by side — <https://code.visualstudio.com> |
| **Same LAN / subnet** | Teacher and students must reach each other on port `3001` |
| **Administrator rights** | Needed on student PCs for lockdown features (USB, Bluetooth, app restrictions) |

### Option A — Install the Prebuilt App (end users)

1. On the **teacher PC**, run `ProDesk-Teacher-Setup-1.0.0.exe`.
2. On **each student PC**, run `ProDesk-Student-Setup-1.0.0.exe`.
3. Find the teacher's IPv4 address — open Command Prompt on the teacher PC and run:
   ```bat
   ipconfig
   ```
   Look for `IPv4 Address` (e.g. `192.168.1.50`).
4. In each student app, set the server address to `http://<teacher-ip>:3001`.
5. Allow ProDesk through Windows Defender Firewall on the teacher PC when prompted (**Private networks**).

Jump to [Usage](#usage) to run your first session.

### Option B — Run from Source (developers)

```bash
git clone https://github.com/proacademycomtr/prodesk.git
cd prodesk
```

Open the folder in VS Code (**File → Open Folder…**), then open a terminal with <kbd>Ctrl</kbd> + <kbd>`</kbd>. You'll run the two apps in **two separate terminals** — click **＋** in the terminal panel to add a second one.

**1. Start the Teacher app**

```bash
cd teacher-app
npm install
npm start
```

The teacher window opens with the dashboard **and** the built-in server (port **`3001`**).

> **Optional — teacher token (`.env`).** Not required: the app auto-generates a
> per-PC token on first run. Create one only to set a fixed token (e.g. to share it
> across teacher machines):
>
> ```bash
> cd teacher-app
> copy .env.example .env      # PowerShell: Copy-Item .env.example .env
> ```
>
> Then put a long random value in `.env`:
> ```
> PRODESK_TEACHER_TOKEN=your-long-random-secret
> ```
> Generate one with: `node -e "console.log(require('crypto').randomBytes(24).toString('hex'))"`

**2. Start the Student app** (second terminal)

```bash
cd student-app
npm install
npm start
```

In the student window, set the server address to **`http://<teacher-ip>:3001`**
(run `ipconfig` on the teacher PC to find its IPv4 address — e.g. `192.168.1.50`).
On the same PC for testing, `http://localhost:3001` works.

> Hitting a `better-sqlite3` / `NODE_MODULE_VERSION` error on the teacher app? See [Troubleshooting](#troubleshooting) — it is the single most common first-run issue.

---

## Usage

A typical exam session, end to end:

1. **Launch the Teacher app.** The server starts automatically on port `3001`.
2. **Students connect.** Each student PC points at `http://<teacher-ip>:3001` and appears as a live tile in the grid.
3. **Watch the room.** The grid shows live thumbnails. Click any tile to open the full-rate WebRTC view.
4. **Guide a student.** From the enlarged view, take remote keyboard/mouse control to demonstrate.
5. **Start exam mode.**
   - Set the **countdown timer** (preset or custom).
   - Pick an **internet access mode** — e.g. *allow only listed sites*, then add the exam portal's domain.
   - Enable **application lockdown** and allow only the apps the exam needs.
   - Turn on **USB**, **Bluetooth**, and **Wi-Fi transfer** locks.
6. **Distribute the paper.** Drag the question file onto the grid, or post it through the assignment portal with a deadline and allowed file types.
7. **Monitor.** Freeze an individual screen to intervene, or record the session for review.
8. **Collect.** At timer zero every screen freezes automatically. Download all submissions as a ZIP and export the per-student activity report.

---

## Building & Packaging

Packaging uses **electron-builder**. Windows builds produce an NSIS installer and a portable app; macOS builds produce DMG and ZIP packages; Linux builds produce AppImage and `.deb` packages. Run the build from within each app folder:

```bash
cd teacher-app
npm install
npx @electron/rebuild -f -w better-sqlite3   # teacher app only — native module
npm run dist:win        # Windows x64 (NSIS + portable)
npm run dist:mac        # macOS (dmg + zip, x64 + arm64)
npm run dist:linux      # Linux (AppImage x64/arm64 + deb x64)
```

```bash
cd student-app
npm install
npm run dist:win
npm run dist:mac
npm run dist:linux
```

Artifacts are written to each app's `dist/` directory.

Platform notes:

- **Windows** has the full feature set (PowerPoint/Word/Excel COM conversion, PowerShell helpers, input locking, elevated auto-start).
- **macOS** needs **Screen Recording** permission (System Settings > Privacy & Security > Screen Recording). The app asks for it at first start. Office preview and PowerPoint slide conversion use LibreOffice (`soffice`) when Microsoft Office is not available. On macOS 15 and later, unsigned builds need System Settings > Privacy & Security > Open Anyway on first launch.
- **Linux** uses LibreOffice (`soffice`) for Office preview/slide conversion and needs the `zip` package for ZIP exports. Screen capture and remote control need an X11 session; on Wayland they are limited. Auto-start writes `~/.config/autostart/prodesk-student.desktop`.
- Build each target on its own OS. Cross-compiling from Windows to macOS or Linux is not supported.

## REST API & CLI

The ProDesk server exposes a JSON REST API under `/api/v1` and ships with a small CLI that uses it. Both talk to the same server as the Teacher app (default `http://localhost:3001`).

### Authentication

When the Teacher app starts the server it generates a per-PC teacher token and writes it to `prodesk-server-data/teacher-token.txt` inside the Electron user-data folder (or set `PRODESK_TEACHER_TOKEN`). Send the token with every `/api/v1` request in either header:

- `X-ProDesk-Token: <token>`
- `Authorization: Bearer <token>`

The CLI finds the token file automatically, or pass `--token` / set `PRODESK_TOKEN`.

### Endpoints

| Method | Path | Description |
|---|---|---|
| GET | `/api/v1/health` | Server is up (no token needed) |
| GET | `/api/v1/status` | Connected teacher/student counts and uptime |
| GET | `/api/v1/students` | Connected students (id, name, PC, MAC addresses, ...) |
| GET | `/api/v1/announcements` | Announcement history with read counts |
| POST | `/api/v1/announcements` | Send a popup announcement (`title`, `message`, `durationSec`, `targets`: `"all"` or student ids) |
| POST | `/api/v1/power` | Send `shutdown`, `restart` or `logoff` (`action`, `targets`, `delaySec`) |
| POST | `/api/v1/wake-on-lan` | Send Wake-on-LAN packets (`targets` and/or `macs`) |

Example:

```bash
curl -X POST http://localhost:3001/api/v1/announcements \
  -H "Content-Type: application/json" \
  -H "X-ProDesk-Token: $PRODESK_TOKEN" \
  -d '{"title":"Break","message":"5 minute break","durationSec":30,"targets":"all"}'
```

### CLI

```bash
node cli/prodesk.js status
node cli/prodesk.js students
node cli/prodesk.js announce "Lab will close in 10 minutes" --title Notice --duration 30 --all
node cli/prodesk.js power shutdown --students <id1>,<id2> --delay 60
node cli/prodesk.js wake --all
node cli/prodesk.js shared list
node cli/prodesk.js shared upload ./worksheet.pdf --title "Worksheet 1"
node cli/prodesk.js shared download <file-id> -o worksheet.pdf
node cli/prodesk.js shared delete <file-id>
```

Run `npm link` in the repo root to install `prodesk` as a global command. Use `--server <url>` or `PRODESK_URL` for a remote server.

## System Service

You can run the ProDesk server as an operating-system service. It starts at boot and keeps running without the Teacher app window. The service runs the same `teacher-app/server/index.js` and keeps its data (uploads, shared folder, announcements, teacher token) in the OS app-data folder.

```bash
node cli/prodesk.js service install          # install and start
node cli/prodesk.js service status
node cli/prodesk.js service logs
node cli/prodesk.js service restart
node cli/prodesk.js service stop
node cli/prodesk.js service uninstall
```

Options for `install`:

- `--port <port>` — server port (default `3001`).
- `--data-dir <path>` — data folder. The default is the shared Teacher data folder (`prodesk-server-data`), so the REST API token and the CLI work the same way.
- `--token <token>` — teacher token. By default the service reuses `teacher-token.txt` in the data folder, or creates one.
- `--system` — install system-wide (needs root/admin; Linux: `/etc/systemd/system`, macOS: `/Library/LaunchDaemons`).

Platform details:

- **Linux**: systemd unit `prodesk-server.service`. A user install writes to `~/.config/systemd/user` and tries `loginctl enable-linger` so it starts at boot before login. A system install uses `/etc/systemd/system` and `/var/lib/prodesk/server-data`. Logs go to the systemd journal (`journalctl --user -u prodesk-server`).
- **macOS**: launchd agent `com.prodesk.server` in `~/Library/LaunchAgents` (or `/Library/LaunchDaemons` with `--system`). Logs go to `logs/server.log` and `logs/server-error.log` in the data folder. If the repository is inside `Documents`, `Desktop` or `Downloads`, macOS may ask for Files and Folders access the first time the service starts. Allow it, or keep the repository in another folder.
- **Windows**: scheduled task `ProDeskServer` that runs the server as `SYSTEM` at boot. Run the install from an Administrator terminal. Logs go to `logs\server.log` in the data folder.

If the service is already using port `3001`, the Teacher app skips its own embedded server and uses the running one. The server dependencies must exist in `teacher-app` (`npm install --omit=dev`). If you install the service with a custom `--data-dir` or `--token`, start the Teacher app with the same `PRODESK_TEACHER_TOKEN` so its renderer can authenticate.

---

## Website & Student Setup Links

ProDesk has a static website in [`docs/`](docs/) that GitHub Pages serves at
**https://proacademycomtr.github.io/prodesk/**. It has a Turkish / English switch and lists
downloads for the Teacher and Student apps on Windows, macOS and Linux, and the Android
student app on Google Play ("coming soon"). There is no iOS app yet.

The **Create a Student Page** section removes manual IP entry for students:

1. The teacher types their PC's IP address (for example `192.168.1.20`; port 3001 is added when missing).
2. The page creates a shareable student page URL (`student.html?server=http://192.168.1.20:3001`), a direct `prodesk://setup?server=...` link, and a QR code.
3. The student installs ProDesk Student once, opens the student page, and clicks **Open App and Connect**.
4. The `prodesk` protocol opens the app, saves the server address, and auto-connects. The address stays saved for later launches.

The installer does not contain a per-teacher IP address; the IP is delivered by the setup link.
The site is fully static, so no server is needed besides GitHub Pages.

- **Release builds:** push a `v*` tag or run the **Build Desktop Releases** workflow manually. It builds the apps on Windows, macOS and Linux and publishes fixed-name assets such as `ProDesk-Student-Windows-x64.exe` and `ProDesk-Teacher-Linux-x64.AppImage` to the latest GitHub Release.
- **Store links:** set `PLAY_STORE_URL` at the top of [`docs/app.js`](docs/app.js) when the Google Play listing goes live.
- **Pages setup:** enable GitHub Pages for the `main` branch, `/docs` folder.

---

## Android Student Client & Store Publishing

An Android student client lives in `android/`. It uses the same Socket.IO events and REST endpoints as the desktop student app, so it joins a class as a normal student device (`platform: android`).

Features:

- Server address, student name and device name login (saved locally).
- Teacher announcements as pop-ups with read receipts.
- Class chat with the teacher.
- Shared folder: list, download, open and upload files.
- Assignments: view deadlines, allowed types and attempts, and submit files.
- Opt-in screen sharing (MediaProjection, JPEG frames to `screen-frame`) and teacher screen view.
- Freeze / input-lock overlay, exam banner and timer, and a power-action notice.

Android limits: app blocking, USB locks, system-wide input lock and power actions need device-owner mode. The app shows a notice for these requests and acknowledges power actions as unsupported.

Build (JDK 17+ and Android SDK 36):

```bash
cd android
export JAVA_HOME="/Applications/Android Studio.app/Contents/jbr/Contents/Home"  # macOS example
export ANDROID_HOME="$HOME/Library/Android/sdk"
./gradlew assembleDebug bundleRelease
```

- Debug APK: `android/app/build/outputs/apk/debug/app-debug.apk`
- Release AAB: `android/app/build/outputs/bundle/release/app-release.aab`

Signing values are read from `android/keystore.properties` (ignored) or the environment variables `ANDROID_KEYSTORE_PATH`, `ANDROID_KEYSTORE_PASSWORD`, `ANDROID_KEY_ALIAS` and `ANDROID_KEY_PASSWORD`. The GitHub Actions workflow `.github/workflows/android.yml` builds the debug APK and the release AAB on changes under `android/`.

Store files: Play listing texts and graphics are in `android/fastlane/metadata/android/` (en-US, tr-TR). The privacy policy is in `android/PRIVACY.md`. Signing, Play Console, data safety and release steps are in `android/STORE_PUBLISHING.md`.

---

## Troubleshooting

<details open>
<summary><strong><code>better-sqlite3</code> / <code>NODE_MODULE_VERSION</code> error on the Teacher app</strong></summary>

<br>

The teacher app uses **`better-sqlite3`**, a native module that must be compiled against Electron's Node version rather than your system Node. If `npm start` fails with:

```
Error: The module '...better_sqlite3.node' was compiled against a different
Node.js version using NODE_MODULE_VERSION xxx. This version requires NODE_MODULE_VERSION yyy.
```

**Fix — rebuild the module for Electron** (inside `teacher-app`):

```bash
cd teacher-app
npx @electron/rebuild -f -w better-sqlite3
npm start
```

If that doesn't resolve it, do a clean reinstall first:

```bash
cd teacher-app
rmdir /s /q node_modules
# PowerShell: Remove-Item -Recurse -Force node_modules
npm install
npx @electron/rebuild -f -w better-sqlite3
npm start
```

Only the **teacher app** needs this — the student app has no native database module.

</details>

<details>
<summary><strong>Students can't connect to the teacher</strong></summary>

<br>

Work through these in order:

1. **Right IP?** Run `ipconfig` on the teacher PC and use the `IPv4 Address` of the adapter actually on the lab network. Include the port: `http://192.168.1.50:3001`.
2. **Firewall.** Allow the teacher app (or TCP port `3001`) through Windows Defender Firewall for **Private** networks.
3. **Same subnet.** Teacher and students must be on the same LAN segment. Guest/isolated Wi-Fi and client-isolation switch settings will block it.
4. **Reachability test.** From a student PC: `ping <teacher-ip>`, then open `http://<teacher-ip>:3001` in a browser.
5. **Port in use.** If another process holds `3001`, find it with `netstat -ano | findstr :3001`.

</details>

<details>
<summary><strong>Windows SmartScreen blocks the installer</strong></summary>

<br>

The release binaries are not code-signed. Choose **More info → Run anyway**.

</details>

Still stuck? [Open an issue](#issue-tracking) with your OS build, app version, and the full error text.

---

## Roadmap

- [ ] Code-signed release binaries
- [ ] Multi-subnet / VLAN discovery
- [ ] Localization (i18n) for the teacher and student UIs
- [ ] Linux student client (exploratory)

Have a suggestion? Open a [feature request](#issue-tracking) — roadmap items are driven by real lab deployments.

---

## Contributing

Contributions are welcome and appreciated — bug reports, docs fixes, translations, and code alike. This section is the short version; the full guide lives in [CONTRIBUTING.md](CONTRIBUTING.md).

### Ways to Contribute

| Type | Where to start |
|---|---|
| 🐛 Report a bug | [Open a bug report](#issue-tracking) |
| ✨ Suggest a feature | [Open a feature request](#issue-tracking) |
| 📖 Improve docs | Edit the file and open a PR directly |
| 🌍 Translate | Comment on the localization roadmap issue |
| 🧑‍💻 Write code | Claim an issue labeled `good first issue` or `help wanted` |
| 💬 Help others | Answer questions in Issues / Discussions |

### Development Setup

```bash
# 1. Fork the repo on GitHub, then clone your fork
git clone https://github.com/<your-username>/prodesk.git
cd prodesk

# 2. Add the upstream remote so you can stay in sync
git remote add upstream https://github.com/proacademycomtr/prodesk.git

# 3. Install dependencies for both apps
cd teacher-app && npm install && npx @electron/rebuild -f -w better-sqlite3 && cd ..
cd student-app && npm install && cd ..

# 4. Create a branch off the default branch
git checkout -b feat/short-description
```

Run the teacher and student apps in two terminals as described in [Option B](#option-b--run-from-source-developers). For most changes you'll want both running so you can see both sides of the connection.

### Branch Naming

```
feat/<short-description>      # new feature
fix/<short-description>       # bug fix
docs/<short-description>      # documentation only
refactor/<short-description>  # no behavior change
chore/<short-description>     # tooling, deps, build
```

### Commit Messages

Follow [Conventional Commits](https://www.conventionalcommits.org/):

```
<type>(<optional scope>): <description>

feat(teacher): add per-student bandwidth indicator to the grid
fix(student): prevent tray icon duplication after watchdog restart
docs(readme): document the PRODESK_TEACHER_TOKEN variable
```

Types: `feat` · `fix` · `docs` · `style` · `refactor` · `perf` · `test` · `build` · `ci` · `chore`.

### Pull Request Process

1. **Open an issue first** for anything larger than a small fix, so the approach can be agreed before you invest time.
2. **Keep PRs focused** — one logical change per PR. Unrelated cleanups belong in their own PR.
3. **Sync with upstream** before opening: `git fetch upstream && git rebase upstream/main`.
4. **Test manually on Windows** with at least one teacher and one student instance, and say in the PR description what you tested.
5. **Update the docs** — README, `.env.example`, or in-app help — when behavior changes.
6. **Fill in the PR template**, linking the issue with `Closes #123`.
7. **Respond to review.** Push follow-up commits rather than force-pushing mid-review, so reviewers can see what changed.

### PR Checklist

- [ ] Branch is up to date with the default branch
- [ ] Commits follow Conventional Commits
- [ ] Change is scoped to a single concern
- [ ] Manually verified on Windows x64 (teacher + student)
- [ ] No secrets, tokens, `.env` files, or `node_modules` committed
- [ ] Docs updated if behavior or configuration changed
- [ ] Linked issue referenced in the description

### Code Style

- Match the style of the file you're editing — this project favors consistency over any single style guide.
- Use descriptive names; avoid single-letter identifiers outside tight loops.
- Comment the *why*, not the *what*.
- Keep IPC and socket event names in the existing convention so both apps stay in sync.
- Never log the teacher token, student file contents, or screen data.

### A Note on Sensitive Features

ProDesk includes monitoring and lockdown capabilities. Contributions that add **covert operation, detection evasion, or hidden data exfiltration** will be declined. Features must remain visible and disclosable to the people being monitored — that boundary is not negotiable, and PRs that cross it will be closed without merge.

---

## Issue Tracking

All bugs, features, and questions are tracked in **[GitHub Issues](https://github.com/proacademycomtr/prodesk/issues)**.

### Before You Open One

1. **Search existing issues** — open *and* closed. Add a 👍 or a comment with your details rather than filing a duplicate.
2. **Check [Troubleshooting](#troubleshooting)** — connection and `better-sqlite3` problems are covered there.
3. **Confirm you're on the latest release.**
4. **Never post security vulnerabilities as public issues** — see [Security](#security).

### Filing a Bug Report

Include all of the following, or triage will have to ask for it:

```markdown
**Environment**
- ProDesk version:        e.g. v1.0.0
- Component:              Teacher / Student / both
- Windows version:        e.g. Windows 11 23H2 (x64)
- Install method:         installer / from source
- Node.js version:        (source builds only)
- Network:                e.g. wired LAN, 1 teacher + 24 students

**Description**
A clear, concise description of what went wrong.

**Steps to Reproduce**
1. ...
2. ...
3. ...

**Expected Behavior**
What you expected to happen.

**Actual Behavior**
What actually happened.

**Logs / Screenshots**
Full error text in a code block; screenshots of the UI state.
Redact student names, IP ranges, and the teacher token.
```

### Filing a Feature Request

```markdown
**Problem**
What can't you do today? Describe the classroom situation, not the solution.

**Proposed Solution**
What you'd like ProDesk to do.

**Alternatives Considered**
Workarounds you've tried.

**Deployment Context**
Lab size, exam type, institution type — this drives prioritization.
```

### Labels

| Label | Meaning |
|---|---|
| `bug` | Something isn't working as documented |
| `enhancement` | New feature or improvement |
| `documentation` | README, guides, in-app help |
| `good first issue` | Small, well-scoped — ideal entry point |
| `help wanted` | Maintainers would welcome outside help |
| `teacher-app` / `student-app` | Which component is affected |
| `exam-mode` / `lockdown` / `networking` | Subsystem |
| `needs-info` | Waiting on the reporter for details |
| `needs-repro` | Cannot reproduce yet |
| `duplicate` / `wontfix` / `invalid` | Closing reasons |
| `priority: high` / `medium` / `low` | Triage outcome |

### Issue Lifecycle

```
  opened → triage → accepted → in progress → PR open → merged → closed
                 ↘ needs-info / needs-repro ↘ stale → closed
                 ↘ duplicate / wontfix        → closed
```

- **Triage** aims to happen within a few working days; a label and a priority are applied then.
- Issues marked `needs-info` are closed after **30 days** without a reply — comment any time to reopen.
- Closed does not mean rejected. If a decision looks wrong, say so on the thread with new information.

### Questions vs. Issues

Deployment help, "how do I…", and configuration questions belong in **Discussions** (or the maintainer contact below), not the issue tracker. Issues are for defects and concrete feature proposals.

---

## Security

**Do not report security vulnerabilities through public GitHub issues.**

ProDesk can capture screens, inject input, and change system policy — a vulnerability here is high-impact, so please disclose it privately:

- Email **internal-comms@intelligentlab.ai** with `[SECURITY]` in the subject, or
- Use GitHub's **[Private vulnerability reporting](https://docs.github.com/en/code-security/security-advisories/guidance-on-reporting-and-writing-information-about-vulnerabilities/privately-reporting-a-security-vulnerability)** on the repository.

Include: affected component and version, a description of the impact, reproduction steps, and any proof-of-concept. You can expect an acknowledgment within **72 hours** and a status update within **7 days**. Please allow a reasonable window for a fix before public disclosure — credit is given in the advisory unless you prefer otherwise.

### Deployment Hardening

- Keep `PRODESK_TEACHER_TOKEN` secret and rotate it if a teacher machine is lost or reimaged.
- Run the lab on a dedicated VLAN where practical.
- Never commit `.env` files.
- Code-sign the installers before institutional rollout.
- Tell students that monitoring is active — disclosure is both an ethical requirement and, in many jurisdictions, a legal one.

---

## Code of Conduct

This project follows the [Contributor Covenant](https://www.contributor-covenant.org/version/2/1/code_of_conduct/). By participating, you're expected to uphold it: be respectful, assume good faith, and keep discussion focused on the work. Report unacceptable behavior to **internal-comms@intelligentlab.ai**.

---

## License

Copyright © 2026 IntelligentLab AI.

---

## Maintainers & Support

| | |
|---|---|
| **Maintainer** | IntelligentLab AI |
| **Contact** | internal-comms@intelligentlab.ai |
| **Bugs & features** | [GitHub Issues](https://github.com/proacademycomtr/prodesk/issues) |
| **Security reports** | See [Security](#security) |

---

## Acknowledgments

Built on the work of the open-source community — in particular [Electron](https://www.electronjs.org/), [Socket.IO](https://socket.io/), [simple-peer](https://github.com/feross/simple-peer), [better-sqlite3](https://github.com/WiseLibs/better-sqlite3), [pdf.js](https://mozilla.github.io/pdf.js/), [FFmpeg](https://ffmpeg.org/), and [electron-builder](https://www.electron.build/).

<div align="center">
<sub>If ProDesk is useful in your lab, a ⭐ helps other institutions find it.</sub>
</div>
