# LabDesk — Local input blocker.
#
# While the teacher is remotely controlling this PC we must stop the STUDENT's
# own physical mouse/keyboard from interfering, WITHOUT blocking the teacher's
# injected input (which arrives via control-helper.ps1 using keybd_event /
# mouse_event / SetCursorPos — all of which set the Windows "injected" flag).
#
# Approach: install low-level hooks (WH_KEYBOARD_LL / WH_MOUSE_LL). In each
# callback we inspect the event's injected flag. Physical (non-injected) events
# are swallowed (return 1); injected (teacher) events pass through. BlockInput()
# can't be used because it would also block the teacher's separate process.
#
# Safety: the helper auto-exits (restoring input) if its parent Electron process
# dies, so a crash can never leave the student permanently locked out. Killing
# this process also removes the hooks automatically. Ctrl+Alt+Del is a kernel
# secure-attention sequence that low-level hooks cannot block, so the student
# always retains that escape hatch.

param([int]$ParentPid = 0)

Add-Type -TypeDefinition @"
using System;
using System.Diagnostics;
using System.Runtime.InteropServices;

public static class InputBlocker
{
    private const int WH_KEYBOARD_LL = 13;
    private const int WH_MOUSE_LL = 14;
    private const int HC_ACTION = 0;
    private const uint LLKHF_INJECTED = 0x10;
    private const uint LLKHF_LOWER_IL_INJECTED = 0x02;
    private const uint LLMHF_INJECTED = 0x01;
    private const uint LLMHF_LOWER_IL_INJECTED = 0x02;
    private const uint WM_TIMER = 0x0113;

    private delegate IntPtr HookProc(int nCode, IntPtr wParam, IntPtr lParam);

    [StructLayout(LayoutKind.Sequential)]
    private struct KBDLLHOOKSTRUCT { public uint vkCode; public uint scanCode; public uint flags; public uint time; public IntPtr dwExtraInfo; }
    [StructLayout(LayoutKind.Sequential)]
    private struct POINT { public int x; public int y; }
    [StructLayout(LayoutKind.Sequential)]
    private struct MSLLHOOKSTRUCT { public POINT pt; public uint mouseData; public uint flags; public uint time; public IntPtr dwExtraInfo; }
    [StructLayout(LayoutKind.Sequential)]
    private struct MSG { public IntPtr hwnd; public uint message; public IntPtr wParam; public IntPtr lParam; public uint time; public POINT pt; }

    [DllImport("user32.dll", SetLastError=true)]
    private static extern IntPtr SetWindowsHookEx(int idHook, HookProc lpfn, IntPtr hMod, uint dwThreadId);
    [DllImport("user32.dll", SetLastError=true)]
    private static extern bool UnhookWindowsHookEx(IntPtr hhk);
    [DllImport("user32.dll")]
    private static extern IntPtr CallNextHookEx(IntPtr hhk, int nCode, IntPtr wParam, IntPtr lParam);
    [DllImport("kernel32.dll")]
    private static extern IntPtr GetModuleHandle(string lpModuleName);
    [DllImport("user32.dll")]
    private static extern int GetMessage(out MSG lpMsg, IntPtr hWnd, uint min, uint max);
    [DllImport("user32.dll")]
    private static extern bool TranslateMessage(ref MSG lpMsg);
    [DllImport("user32.dll")]
    private static extern IntPtr DispatchMessage(ref MSG lpMsg);
    [DllImport("user32.dll")]
    private static extern IntPtr SetTimer(IntPtr hWnd, IntPtr nIDEvent, uint uElapse, IntPtr lpTimerFunc);

    private static IntPtr _kbHook = IntPtr.Zero;
    private static IntPtr _msHook = IntPtr.Zero;
    private static HookProc _kbProc;   // keep a reference alive so the GC can't collect the delegate
    private static HookProc _msProc;
    private static Process _parent;

    private static IntPtr KeyboardCallback(int nCode, IntPtr wParam, IntPtr lParam)
    {
        if (nCode >= HC_ACTION)
        {
            KBDLLHOOKSTRUCT info = (KBDLLHOOKSTRUCT)Marshal.PtrToStructure(lParam, typeof(KBDLLHOOKSTRUCT));
            bool injected = (info.flags & (LLKHF_INJECTED | LLKHF_LOWER_IL_INJECTED)) != 0;
            if (!injected) { return (IntPtr)1; }   // swallow the student's physical keystroke
        }
        return CallNextHookEx(_kbHook, nCode, wParam, lParam);
    }

    private static IntPtr MouseCallback(int nCode, IntPtr wParam, IntPtr lParam)
    {
        if (nCode >= HC_ACTION)
        {
            MSLLHOOKSTRUCT info = (MSLLHOOKSTRUCT)Marshal.PtrToStructure(lParam, typeof(MSLLHOOKSTRUCT));
            bool injected = (info.flags & (LLMHF_INJECTED | LLMHF_LOWER_IL_INJECTED)) != 0;
            if (!injected) { return (IntPtr)1; }   // swallow the student's physical mouse action
        }
        return CallNextHookEx(_msHook, nCode, wParam, lParam);
    }

    public static void Run(int parentPid)
    {
        if (parentPid > 0)
        {
            try { _parent = Process.GetProcessById(parentPid); } catch { _parent = null; }
        }

        _kbProc = KeyboardCallback;
        _msProc = MouseCallback;
        IntPtr hMod = GetModuleHandle(null);
        _kbHook = SetWindowsHookEx(WH_KEYBOARD_LL, _kbProc, hMod, 0);
        _msHook = SetWindowsHookEx(WH_MOUSE_LL, _msProc, hMod, 0);

        // Wake the message loop twice a second to confirm the parent is alive.
        SetTimer(IntPtr.Zero, IntPtr.Zero, 500, IntPtr.Zero);

        MSG msg;
        while (GetMessage(out msg, IntPtr.Zero, 0, 0) > 0)
        {
            if (msg.message == WM_TIMER && _parent != null)
            {
                try { if (_parent.HasExited) { break; } }
                catch { break; }
            }
            TranslateMessage(ref msg);
            DispatchMessage(ref msg);
        }

        if (_kbHook != IntPtr.Zero) { UnhookWindowsHookEx(_kbHook); _kbHook = IntPtr.Zero; }
        if (_msHook != IntPtr.Zero) { UnhookWindowsHookEx(_msHook); _msHook = IntPtr.Zero; }
    }
}
"@

Write-Output "BLOCKING"
[InputBlocker]::Run($ParentPid)
