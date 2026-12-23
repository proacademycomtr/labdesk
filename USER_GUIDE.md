<div align="center">

# 🖥️ ProDesk — User Guide

**A complete A–Z guide to the Teacher app and the Student app, with every feature explained.**

`Windows 10/11` · `Same Wi-Fi / LAN` · `Run both apps as Administrator`

</div>

---

## How ProDesk works (in 20 seconds)

The **Teacher app** runs a built-in server on the teacher's PC. Every **Student app** on the
same Wi-Fi / LAN connects to the teacher's IP address. Once connected, the teacher can watch
and control student screens, share files, post assignments, chat, run exams with
internet / device / app locks, and record screens — all in real time, over the local network,
with no cloud and no student data leaving the building.

---
---

# 👩‍🏫 Part 1 — Teacher App

## A. Install & First Run

- **Requirements:** Windows 10/11. Teacher and student PCs must be on the **same Wi-Fi or LAN**
  (same network / subnet).
- **Run as administrator:** Both apps need admin rights (for firewall, device locks, remote
  control). Click **Yes** on the Windows UAC prompt. The student app auto-requests admin on
  every launch.

1. Install the **Teacher app** on the teacher's PC and the **Student app** on each student PC.
2. Open the Teacher app first — it starts the server automatically.
3. Open the Student app on each student PC and connect (see section B).

## B. Connecting Students to the Teacher

1. **Find the teacher's IP.** The connection address looks like `http://192.168.x.x:3001`.
   (Find the IP via Windows *Settings → Network*, or run `ipconfig`.)
2. **On each student PC**, open the Student app and enter:
   - **Server Address** — the teacher's address, e.g. `http://192.168.10.5:3001`
   - **Your Name** — the student's name
   - **PC Name** — auto-filled (the computer's hostname)
3. **Click "Join Session".** The student appears on the teacher's Dashboard. Tip: enable
   *Auto-connect* in the student app so lab PCs rejoin automatically.

## C. Dashboard & Live Monitoring

The Dashboard shows every connected student as a live thumbnail.

- **Stat cards** — Total / Online / Locked / Away counts.
- **Live thumbnails** — each student's screen updates in real time. Click a card to open the
  full live view.
- **Freeze All / Unfreeze All** — instantly freeze (lock) or release every student's screen
  (e.g., "eyes on me").
- **Per-card buttons** — Remote Control, Chat, Unfreeze.
- **Recording** — use the **Record** toolbar: pick a student and **Start Recording** for one,
  or tick multiple student cards and click **Record Grid** to record several at once in a
  grid-layout MP4. Files save to your Downloads (or the folder set in Settings).

## D. Remote Control

1. Click a student card to open the **full live view**.
2. Click **Enable Control**. Now your mouse and keyboard control that student's PC.
3. Toggle **Mouse** / **Keyboard** on/off as needed.
4. Click **Freeze** to lock the student out while you work, **Unfreeze** to release.
5. Close the view to stop controlling.

> The student's screen is streamed sharply while you control it, and drops to a light
> thumbnail again when you close the view — keeping the network fast even with many students.

## E. Share Your Screen with Students

Click **Share Screen** in the top bar to broadcast the teacher's screen to all connected
students (great for demonstrations). Students see it on their **Teacher Live** view. Click
again to stop sharing.

## F. File Distribution

1. Go to **File Distribution**.
2. Enter a **Title**, drag-and-drop or browse a **file** (PDF, PPT, DOC, TXT — up to 500 MB),
   and add an optional **note**.
3. Click **Share to All Students**. It appears in every student's Materials.
4. Track who marked it **understood** or asked for **help** in the Distributed Materials list.

> PDFs can be opened in the built-in viewer where you can **draw / highlight** and send
> **annotations** that students see live. PowerPoint **slides** (.pptx / .ppt) can be opened
> with **View Slides** — the app converts them and shows them in the same viewer.

## G. Assignments (Post & Collect)

Post assignments and collect student submissions — like a mini Canvas built into the lab.

1. Go to **Assignments** and click **New Assignment**.
2. Add a **title**, instructions, a **deadline**, the **allowed file types** (e.g., PDF, DOCX,
   ZIP), and optionally attach a **question paper** (PDF).
3. Click **Post Assignment** — it appears instantly in every student's Assignments tab.
4. Students submit their files before the deadline; late / blocked types are rejected
   automatically.
5. Open the assignment to see all submissions, **preview** Office / PDF files in-app, and
   **Download all** as a single ZIP (organised per student).

## H. Exam Mode (Locks & Timer)

Exam Mode lets you lock down student PCs and run a synced countdown.

### Internet — choose ONE mode

- **Allow Internet Access** — no internet restriction; students browse freely (device locks
  below still apply if enabled).
- **Block All Internet** — no internet at all (teacher server + LAN still allowed).
- **Block Listed Sites Only** — everything works EXCEPT the domains you list (e.g., block
  `chatgpt.com`, `youtube.com`).
- **Allow Only Listed Sites** — the reverse: *only* the domains you list open in the browser
  and everything else is blocked. Subdomains and all paths of a listed domain are included
  automatically (adding `chatgpt.com` also covers `www.chatgpt.com/anything`).

> The two list modes are enforced in **Chrome, Edge & Firefox** via browser policy, so pair
> them with **App Lockdown** (allow only Chrome/Edge) for full coverage. You can also add
> **per-student URL exceptions**.

### Device Locks & App Lockdown (toggles)

- **USB / Pendrive Lock** — disables USB storage.
- **Bluetooth Lock** — disables Bluetooth.
- **Wi-Fi Transfer Lock** — blocks hotspot / nearby sharing.
- **Application Lockdown** — only the apps you approve may run; any other app a student opens
  is closed automatically. Add apps by name or use the quick presets (Word, Excel, Chrome, …).

### Running an exam

1. Set the **duration** (hours / minutes / seconds), or use a quick preset.
2. Pick the internet mode, device locks and App Lockdown.
3. Click **Start Exam** — locks apply to all students and the timer counts down on every
   screen.
4. When the timer hits **zero**, every student's screen **auto-freezes** (blue lock screen)
   so no one keeps working after time is up.
5. Click **Reset** to end — the timer clears, all locks are removed, and devices, internet and
   browsers return to normal immediately.

> **Note:** when a browser-list mode starts, any browser a student already had open is closed
> so the new policy takes effect — they simply reopen it and only the allowed sites work.
> Reset never closes their browser.

## I. Chat

- Select one or more students (or **All students**) on the left.
- Type a message, attach a **photo / video**, or record a **voice note**, then send.
- Students reply from their Chat tab; you see the whole conversation.

## J. Activity Reports

See which apps / sites each student used and for how long. Pick a student (or all), let it
auto-refresh, and click **Export CSV** to save a report. (Activity is tracked silently on the
student side — students don't see their own log.)

## K. Profile & Roster

Built for shared lab PCs used by **multiple teachers**.

- **Add Teacher** — create a profile, optionally **password-protected**.
- **Courses** — add courses and store the teacher's important **files** in each; download a
  course's files as a **ZIP**.
- **Student Roster** — map PC hostnames to student names / IDs, then **Push to Server** so the
  dashboard shows real names live.

## L. Settings

- **Connection** — server address & teacher display name.
- **Appearance** — Dark / Light theme (also via the top-bar toggle).
- **Screen recording** — FPS & save location for MP4s.
- **Exam Mode defaults** — which locks are pre-ticked when you open Exam Mode.
- **Activity reports** — auto-refresh interval. **Notifications** — toast on / off.

## M. The Student App (what students do)

- **Join** — enter server address + name, click Join Session.
- **Dashboard** — shows connection status and the exam timer.
- **Chat** — message the teacher. **Materials** — open shared files.
- **Runs in background** — closing (X) only hides it to the tray; it keeps running so the
  teacher never loses connection. It also auto-restarts if killed. Quitting requires the
  teacher / admin password.
- **Leave Session** — returns to the login screen.

## N. Tips & Troubleshooting

- **Student can't connect?** Check both PCs are on the same Wi-Fi/LAN and the server
  address / IP is correct (not *localhost* from another PC).
- **Features not working?** Make sure both apps were allowed admin (UAC **Yes**).
- **Allowed site won't load?** Many sites pull logins / scripts from other domains — add those
  too (e.g. `google.com` also needs `gstatic.com`). Pair **Allow Only Listed Sites** with
  **App Lockdown** (Chrome/Edge only), since browser policy cannot restrict other browsers or
  non-browser apps.
- **Pendrive stuck blocked after exam?** Click **Reset** in Exam Mode to restore devices.
- **Many students lagging?** Prefer wired LAN over Wi-Fi for 20+ students.

---
---

# 🎓 Part 2 — Student App

> Your teacher monitors and manages this session from their PC. A quick guide to using the
> ProDesk Student app.

## 1. Joining a session

- On the login screen, enter the **Server Address** your teacher gives you (e.g.
  `http://192.168.10.5:3001`) and a **PC Name** (e.g. `LAB-PC-01` — usually set once by your
  admin).
- Click **Join Session**. You're now connected — the teacher can see your screen.
- Make sure you're on the **same Wi-Fi / network** as the teacher.

## 2. The screens

- **Dashboard** — shows your connection status and the **exam timer** when one is running.
- **Chat** — send messages, photos or voice notes to your teacher.
- **Materials** — open files (notes, slides, PDFs) your teacher shares.
- **Assignments** — see assignments your teacher posts (with deadlines) and **submit your
  files** before the due time. Only the allowed file types are accepted.
- **Teacher Live** — when your teacher shares their screen, it appears in full screen.

## 3. During an exam

- A **countdown timer** appears on your Dashboard. When it reaches zero, your screen is
  **frozen automatically**.
- Internet may be **fully blocked**, have **some sites blocked**, or be limited to **only the
  sites your teacher allowed** (in Chrome / Edge / Firefox).
- If a browser was open when the exam starts, it may **close** so the rules take effect — just
  **reopen it**, and only the permitted sites will work.
- **Only certain apps may open** (App Lockdown) — other apps will close if you try to use them.
- USB drives, Bluetooth and file-transfer may be **disabled**.
- Your teacher can **freeze** your screen — just wait until it's unlocked.
- When the teacher ends the exam, internet, apps and devices **return to normal automatically**.

## 4. Good to know

- The app **keeps running in the background** — closing the window only hides it to the system
  tray so you stay connected.
- Your teacher can **view and control** your screen during the session.
- This app stays connected for the whole class — your administrator manages it from the system
  tray.

---

<div align="center">
<sub>ProDesk · Windows-first classroom control · Self-hosted over your local network</sub>
</div>
