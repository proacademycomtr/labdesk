<div align="center">

# 🌐 LabDesk — Network Setup

**Connect the Teacher PC and Student PCs over the same Wi-Fi / LAN.**

Server port: **`3001`** · Windows x64

</div>

---

## 📡 How it works

The Teacher app runs the server itself — you don't start a separate server. As long as
every PC is on the same Wi-Fi/LAN, students connect using the Teacher PC's IP.

```
        Router / Switch (192.168.1.1)
                  │
     ┌────────────┼────────────┐
     │            │            │
 Teacher PC   Student PC 1  Student PC 2
 .1.100:3001    .1.101       .1.102
 (server +      (student     (student
  dashboard)     app)         app)
```

---

## 1️⃣ Teacher PC

**Step 1 — Find the IP address:**

```powershell
ipconfig
```

Look under the Wi-Fi or Ethernet adapter for:

```
IPv4 Address. . . . . . . . . . . : 192.168.1.100
```

**Step 2 — Allow port `3001` through the firewall** (PowerShell, *Run as Administrator*):

```powershell
New-NetFirewallRule -DisplayName "LabDesk Server" -Direction Inbound -LocalPort 3001 -Protocol TCP -Action Allow
```

**Step 3 — Start the Teacher app** (the server is built in):

```bash
cd teacher-app
npm start
```

> With the packaged installer, just open **LabDesk Teacher** — the server starts automatically.

---

## 2️⃣ Student PC

1. Connect to the **same Wi-Fi/LAN** as the Teacher PC.
2. Start the Student app:

   ```bash
   cd student-app
   npm start
   ```

3. Set the server address to the Teacher PC's IP:

   ```
   http://192.168.1.100:3001
   ```

   > Testing on the same PC: `http://localhost:3001`

---

## ✅ Connection test

**Ping test** — from the Student PC:

```powershell
ping 192.168.1.100
```

- ✅ `Reply from 192.168.1.100 ...` → the network is fine
- ❌ `Request timed out` → check the same network / firewall

**Browser test** — open `http://192.168.1.100:3001` in the Student PC's browser.
If the page loads or connects (no timeout), the server is reachable.

---

## 🛠️ Troubleshooting

| Problem | Fix |
|---|---|
| Student can't connect | Check both PCs are on the same network; verify the IP and port `3001` are correct. |
| Firewall is blocking | Run the `New-NetFirewallRule` command above (admin PowerShell). |
| `EADDRINUSE :3001` | Another LabDesk/server is already running — close it, or run on a different port with `set PORT=3002`. |
| Ping works but no connection | Confirm the Teacher app is actually running and the firewall rule exists. |
| Different network / Wi-Fi | Put them on the same LAN, or join all PCs to one virtual network with a VPN (ZeroTier / Hamachi). |

---

## 📶 Bandwidth (approximate)

| Feature | Per student |
|---|---|
| Screen preview | ~500 Kbps |
| Remote control | ~10 Kbps |
| File transfer | Depends on file size |

**For 30 students:** ~20 Mbps upload from the Teacher PC, ~1 Mbps per student.
For large classes, prefer wired LAN over Wi-Fi.

---

<div align="center">
<sub>Use within a trusted lab network · Windows-first · LabDesk</sub>
</div>
