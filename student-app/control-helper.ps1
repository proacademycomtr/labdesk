Add-Type -AssemblyName System.Windows.Forms

Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;

public static class NativeInput
{
    [DllImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    public static extern bool SetCursorPos(int X, int Y);

    [DllImport("user32.dll")]
    public static extern void mouse_event(uint dwFlags, uint dx, uint dy, int dwData, UIntPtr dwExtraInfo);

    [DllImport("user32.dll")]
    public static extern void keybd_event(byte bVk, byte bScan, uint dwFlags, UIntPtr dwExtraInfo);

    [DllImport("user32.dll")]
    public static extern int GetSystemMetrics(int nIndex);

    public const uint KEYEVENTF_KEYUP = 0x0002;
    public const uint MOUSEEVENTF_LEFTDOWN = 0x0002;
    public const uint MOUSEEVENTF_LEFTUP = 0x0004;
    public const uint MOUSEEVENTF_RIGHTDOWN = 0x0008;
    public const uint MOUSEEVENTF_RIGHTUP = 0x0010;
    public const uint MOUSEEVENTF_MIDDLEDOWN = 0x0020;
    public const uint MOUSEEVENTF_MIDDLEUP = 0x0040;
    public const uint MOUSEEVENTF_WHEEL = 0x0800;
    public const int SM_XVIRTUALSCREEN = 76;
    public const int SM_YVIRTUALSCREEN = 77;
    public const int SM_CXVIRTUALSCREEN = 78;
    public const int SM_CYVIRTUALSCREEN = 79;
}
"@

$script:pressedModifiers = @{
    control = $false
    shift = $false
    alt = $false
    command = $false
}

function Write-Ready {
    Write-Output 'READY'
}

function Get-VirtualScreenBounds {
    $x = [NativeInput]::GetSystemMetrics([NativeInput]::SM_XVIRTUALSCREEN)
    $y = [NativeInput]::GetSystemMetrics([NativeInput]::SM_YVIRTUALSCREEN)
    $width = [NativeInput]::GetSystemMetrics([NativeInput]::SM_CXVIRTUALSCREEN)
    $height = [NativeInput]::GetSystemMetrics([NativeInput]::SM_CYVIRTUALSCREEN)

    if ($width -le 0 -or $height -le 0) {
        $bounds = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds
        return @{
            X = [int]$bounds.X
            Y = [int]$bounds.Y
            Width = [int]$bounds.Width
            Height = [int]$bounds.Height
        }
    }

    return @{
        X = [int]$x
        Y = [int]$y
        Width = [int]$width
        Height = [int]$height
    }
}

function Normalize-ModifierName {
    param([string]$Name)

    if ([string]::IsNullOrWhiteSpace($Name)) {
        return $null
    }

    switch ($Name.ToLowerInvariant()) {
        'ctrl' { 'control' }
        'control' { 'control' }
        'shift' { 'shift' }
        'alt' { 'alt' }
        'meta' { 'command' }
        'command' { 'command' }
        default { $null }
    }
}

function Get-ModifierVirtualKey {
    param([string]$Name)

    switch ($Name) {
        'control' { 0x11 }
        'shift' { 0x10 }
        'alt' { 0x12 }
        'command' { 0x5B }
        default { $null }
    }
}

function Is-ModifierCode {
    param([string]$Code, [string]$Key)

    $value = if ($Code) { $Code } elseif ($Key) { $Key } else { '' }

    switch -Regex ($value) {
        '^(Control|ControlLeft|ControlRight)$' { return $true }
        '^(Shift|ShiftLeft|ShiftRight)$' { return $true }
        '^(Alt|AltLeft|AltRight)$' { return $true }
        '^(Meta|MetaLeft|MetaRight|OSLeft|OSRight|Command|CommandLeft|CommandRight)$' { return $true }
        default { return $false }
    }
}

function Get-KeyVirtualKey {
    param([string]$Code, [string]$Key)

    if ([string]::IsNullOrWhiteSpace($Code)) {
        $Code = $Key
    }

    if ([string]::IsNullOrWhiteSpace($Code)) {
        return $null
    }

    switch -Regex ($Code) {
        '^Key([A-Z])$' { return [int][char]$matches[1] }
        '^Digit([0-9])$' { return [int][char]$matches[1] }
        '^Numpad([0-9])$' { return 0x60 + [int]$matches[1] }
        '^NumpadAdd$' { return 0x6B }
        '^NumpadSubtract$' { return 0x6D }
        '^NumpadMultiply$' { return 0x6A }
        '^NumpadDivide$' { return 0x6F }
        '^NumpadDecimal$' { return 0x6E }
        '^NumpadEnter$' { return 0x0D }
        '^Enter$' { return 0x0D }
        '^Tab$' { return 0x09 }
        '^Escape$' { return 0x1B }
        '^Backspace$' { return 0x08 }
        '^Delete$' { return 0x2E }
        '^Insert$' { return 0x2D }
        '^Space$' { return 0x20 }
        '^ArrowUp$' { return 0x26 }
        '^ArrowDown$' { return 0x28 }
        '^ArrowLeft$' { return 0x25 }
        '^ArrowRight$' { return 0x27 }
        '^Home$' { return 0x24 }
        '^End$' { return 0x23 }
        '^PageUp$' { return 0x21 }
        '^PageDown$' { return 0x22 }
        '^CapsLock$' { return 0x14 }
        '^Minus$' { return 0xBD }
        '^Equal$' { return 0xBB }
        '^BracketLeft$' { return 0xDB }
        '^BracketRight$' { return 0xDD }
        '^Backslash$' { return 0xDC }
        '^Semicolon$' { return 0xBA }
        '^Quote$' { return 0xDE }
        '^Comma$' { return 0xBC }
        '^Period$' { return 0xBE }
        '^Slash$' { return 0xBF }
        '^Backquote$' { return 0xC0 }
        '^F([1-9]|1[0-2])$' { return 0x6F + [int]$matches[1] }
        '^PrintScreen$' { return 0x2C }
        '^ScrollLock$' { return 0x91 }
        '^Pause$' { return 0x13 }
        default {
            if ($Code.Length -eq 1) {
                return [int][char]$Code.ToUpperInvariant()
            }

            return $null
        }
    }
}

function Press-Key {
    param([int]$VirtualKey)
    [NativeInput]::keybd_event([byte]$VirtualKey, 0, 0, [UIntPtr]::Zero)
}

function Release-Key {
    param([int]$VirtualKey)
    [NativeInput]::keybd_event([byte]$VirtualKey, 0, [NativeInput]::KEYEVENTF_KEYUP, [UIntPtr]::Zero)
}

function Hold-Modifier {
    param([string]$Name)

    $normalized = Normalize-ModifierName $Name
    if ($null -eq $normalized) {
        return
    }

    if (-not $script:pressedModifiers.ContainsKey($normalized)) {
        return
    }

    if (-not $script:pressedModifiers[$normalized]) {
        $vk = Get-ModifierVirtualKey $normalized
        if ($null -ne $vk) {
            Press-Key $vk
            $script:pressedModifiers[$normalized] = $true
        }
    }
}

function Release-Modifier {
    param([string]$Name)

    $normalized = Normalize-ModifierName $Name
    if ($null -eq $normalized) {
        return
    }

    if (-not $script:pressedModifiers.ContainsKey($normalized)) {
        return
    }

    if ($script:pressedModifiers[$normalized]) {
        $vk = Get-ModifierVirtualKey $normalized
        if ($null -ne $vk) {
            Release-Key $vk
        }

        $script:pressedModifiers[$normalized] = $false
    }
}

function Invoke-MouseMove {
    param($Params)

    if ($null -eq $Params) {
        return
    }

    $x = 0
    $y = 0

    if ($Params.normalized) {
        $bounds = Get-VirtualScreenBounds
        $normalizedX = [double]$Params.x
        $normalizedY = [double]$Params.y
        $x = [int][Math]::Round(($normalizedX * [Math]::Max(0, $bounds.Width - 1)) + $bounds.X)
        $y = [int][Math]::Round(($normalizedY * [Math]::Max(0, $bounds.Height - 1)) + $bounds.Y)
    } else {
        $x = [int]$Params.x
        $y = [int]$Params.y
    }

    [NativeInput]::SetCursorPos($x, $y) | Out-Null
}

function Invoke-MouseToggle {
    param(
        [string]$Button,
        [bool]$Down
    )

    switch ($Button) {
        'right' {
            $flag = if ($Down) { [NativeInput]::MOUSEEVENTF_RIGHTDOWN } else { [NativeInput]::MOUSEEVENTF_RIGHTUP }
        }
        'middle' {
            $flag = if ($Down) { [NativeInput]::MOUSEEVENTF_MIDDLEDOWN } else { [NativeInput]::MOUSEEVENTF_MIDDLEUP }
        }
        default {
            $flag = if ($Down) { [NativeInput]::MOUSEEVENTF_LEFTDOWN } else { [NativeInput]::MOUSEEVENTF_LEFTUP }
        }
    }

    [NativeInput]::mouse_event($flag, 0, 0, 0, [UIntPtr]::Zero)
}

function Invoke-MouseClick {
    param([string]$Button)

    Invoke-MouseToggle -Button $Button -Down $true
    Start-Sleep -Milliseconds 25
    Invoke-MouseToggle -Button $Button -Down $false
}

function Invoke-MouseScroll {
    param([int]$Amount)

    $wheelDelta = [int]($Amount * 120)
    [NativeInput]::mouse_event([NativeInput]::MOUSEEVENTF_WHEEL, 0, 0, $wheelDelta, [UIntPtr]::Zero)
}

function Invoke-TypeText {
    param([string]$Text)

    if ([string]::IsNullOrWhiteSpace($Text)) {
        return
    }

    foreach ($char in $Text.ToCharArray()) {
        switch ($char) {
            '{' { [System.Windows.Forms.SendKeys]::SendWait('{{}') }
            '}' { [System.Windows.Forms.SendKeys]::SendWait('{}}') }
            '+' { [System.Windows.Forms.SendKeys]::SendWait('{+}') }
            '^' { [System.Windows.Forms.SendKeys]::SendWait('{^}') }
            '%' { [System.Windows.Forms.SendKeys]::SendWait('{%}') }
            '~' { [System.Windows.Forms.SendKeys]::SendWait('{~}') }
            '(' { [System.Windows.Forms.SendKeys]::SendWait('{(}') }
            ')' { [System.Windows.Forms.SendKeys]::SendWait('{)}') }
            '[' { [System.Windows.Forms.SendKeys]::SendWait('{[}') }
            ']' { [System.Windows.Forms.SendKeys]::SendWait('{]}') }
            default { [System.Windows.Forms.SendKeys]::SendWait([string]$char) }
        }
    }
}

function Invoke-KeyboardCommand {
    param(
        [string]$Command,
        $Params
    )

    if ($null -eq $Params) {
        return
    }

    $key = $Params.key
    $code = $Params.code
    $vk = Get-KeyVirtualKey $code $key

    if ($null -eq $vk) {
        Write-Output "[CONTROL] Unsupported key: $key / $code"
        return
    }

    if (Is-ModifierCode $code $key) {
        $modifierName = Normalize-ModifierName $key
        if ($null -eq $modifierName) {
            $modifierName = Normalize-ModifierName $code
        }

        if ($Command -eq 'key-up') {
            Release-Modifier $modifierName
        } else {
            Hold-Modifier $modifierName
        }

        return
    }

    if ($Command -eq 'key-up') {
        return
    }

    $temporaryModifiers = @()
    foreach ($modifier in @($Params.modifier)) {
        $normalizedModifier = Normalize-ModifierName $modifier
        if ($null -eq $normalizedModifier) {
            continue
        }

        if (-not $script:pressedModifiers[$normalizedModifier]) {
            Hold-Modifier $normalizedModifier
            $temporaryModifiers += $normalizedModifier
        }
    }

    Press-Key $vk
    Start-Sleep -Milliseconds 10
    Release-Key $vk

    for ($index = $temporaryModifiers.Count - 1; $index -ge 0; $index--) {
        Release-Modifier $temporaryModifiers[$index]
    }
}

function Normalize-CommandName {
    param([string]$Command)

    if ([string]::IsNullOrWhiteSpace($Command)) {
        return $null
    }

    return $Command.Trim().ToLowerInvariant().Replace('_', '-')
}

Write-Ready

while ($true) {
    $line = [Console]::In.ReadLine()
    if ($null -eq $line) {
        break
    }

    if ([string]::IsNullOrWhiteSpace($line)) {
        continue
    }

    $payload = $null

    try {
        $payload = $line | ConvertFrom-Json
    } catch {
        $sanitizedLine = $line.Trim([char]0xFEFF, [char]0)
        if (-not [string]::IsNullOrWhiteSpace($sanitizedLine)) {
            try {
                $payload = $sanitizedLine | ConvertFrom-Json
            } catch {
                $payload = $null
            }
        }
    }

    if ($null -eq $payload) {
        Write-Output "[CONTROL] Invalid payload: $line"
        continue
    }

    if ($payload -is [string]) {
        try {
            $payload = $payload | ConvertFrom-Json
        } catch {
            Write-Output "[CONTROL] Invalid nested payload: $line"
            continue
        }
    }

    $command = Normalize-CommandName $payload.command
    if ($null -eq $command) {
        Write-Output "[CONTROL] Missing command in payload"
        continue
    }

    try {
        switch ($command) {
            'mouse-move' {
                Invoke-MouseMove $payload.params
            }
            'mouse-click' {
                $button = if ($payload.params.button) { $payload.params.button } else { 'left' }
                Invoke-MouseClick $button
            }
            'mouse-toggle' {
                $button = if ($payload.params.button) { $payload.params.button } else { 'left' }
                $down = [bool]$payload.params.down
                Invoke-MouseToggle -Button $button -Down $down
            }
            'mouse-scroll' {
                $amount = 0
                if ($payload.params.y) {
                    $amount = [int]$payload.params.y
                }
                Invoke-MouseScroll $amount
            }
            'mouse-double-click' {
                Invoke-MouseClick 'left'
                Start-Sleep -Milliseconds 75
                Invoke-MouseClick 'left'
            }
            'key-down' {
                Invoke-KeyboardCommand -Command 'key-down' -Params $payload.params
            }
            'key-up' {
                Invoke-KeyboardCommand -Command 'key-up' -Params $payload.params
            }
            'key-press' {
                Invoke-KeyboardCommand -Command 'key-press' -Params $payload.params
            }
            'type-text' {
                if ($payload.params.text) {
                    Invoke-TypeText $payload.params.text
                }
            }
            default {
                Write-Output "[CONTROL] Unknown command: $command"
            }
        }
    } catch {
        Write-Output "[CONTROL] Failed command ${command}: $($_.Exception.Message)"
    }
}
