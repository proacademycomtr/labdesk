<div align="center">

# 🖥️ LabDesk

**Classroom remote-desktop suite for Windows labs.**

Teacher app + Student app — run both from VS Code in minutes.

`Electron` · `Socket.IO` · `SQLite` · **Windows x64**

</div>

---

## Introduction

**LabDesk** is a complete classroom and computer-lab management platform for schools,
universities, coaching centers, and corporate training rooms. From a single teacher's
computer, an instructor can watch every student's screen live, take remote control to guide
or demonstrate, freeze machines to hold attention, lock down PCs during exams (restricting
internet, USB drives, and unapproved apps), distribute files and assignments, record
sessions, and chat with the class — all running over the institution's existing local
network, with **no monthly cloud subscription** and **no student data leaving the building**.

Its potential is straightforward: any organization that runs supervised computer labs —
academic exams, coding and IT classes, certification testing, digital-literacy or corporate
training — can turn an ordinary room of PCs into a fully monitored, exam-ready,
tamper-resistant environment. Because it is self-hosted and deployed once per site, LabDesk
offers a **lower-cost, data-private alternative** to recurring per-seat licenses charged by
established commercial tools (such as Faronics Insight, Classroom Spy), while giving each
institution complete ownership and control of its own setup.

> A Windows-only classroom control suite: a **Teacher app** that monitors, controls, and runs
> exams on student PCs, and a **tamper-resistant Student client**, connected over the local
> network in real time.

---

## 2. Working features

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

## 3. Tech stack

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

## 4. Feature comparison

How LabDesk compares to established commercial classroom-management tools.

| Feature | LabDesk | Faronics Insight | Classroom Spy |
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

<sub>✓ = supported · Limited = partial · ✕ = not available</sub>

---

## Prerequisites

- **Node.js 18+** — <https://nodejs.org>
- **Visual Studio Code** — <https://code.visualstudio.com>

## Open the project

In VS Code: **File → Open Folder…** → select the `Remote Desktop Application` folder.

Then open a terminal with **`` Ctrl + ` ``** (backtick). You'll run the two apps in **two separate terminals** — click the **＋** in the terminal panel to add a second one.

## ▶️ Start the Teacher app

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
> LABDESK_TEACHER_TOKEN=your-long-random-secret
> ```
> Generate one with: `node -e "console.log(require('crypto').randomBytes(24).toString('hex'))"`

## ▶️ Start the Student app

In a **second terminal**:

```bash
cd student-app
npm install
npm start
```

In the student window, set the server address to **`http://<teacher-ip>:3001`**
(run `ipconfig` on the teacher PC to find its IPv4 address — e.g. `192.168.1.50`).
On the same PC for testing, `http://localhost:3001` works.

---

## ⚠️ N.B. — `better-sqlite3` error on the Teacher app

The teacher app uses **`better-sqlite3`**, a native module that must match Electron's version.
If `npm start` fails with something like:

```
Error: The module '...better_sqlite3.node' was compiled against a different
Node.js version using NODE_MODULE_VERSION xxx. This version requires NODE_MODULE_VERSION yyy.
```

**Fix it — rebuild the module for Electron** (inside `teacher-app`):

```bash
cd teacher-app
npx @electron/rebuild -f -w better-sqlite3
npm start
```

If that doesn't resolve it, do a clean reinstall first:

```bash
cd teacher-app
rmdir /s /q node_modules        # PowerShell: Remove-Item -Recurse -Force node_modules
npm install
npx @electron/rebuild -f -w better-sqlite3
npm start
```

> Only the **teacher app** needs this — the student app has no native database module.

---
