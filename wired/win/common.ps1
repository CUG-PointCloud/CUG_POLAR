$ErrorActionPreference = "Stop"
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

function Get-Go2WConfig {
    $user = if ($env:GO2W_USER) { $env:GO2W_USER } else { "unitree" }
    $robotHost = if ($env:GO2W_HOST) { $env:GO2W_HOST } else { "192.168.123.18" }
    $pcIp = if ($env:GO2W_PC_IP) { $env:GO2W_PC_IP } else { "192.168.123.99" }
    return @{ User = $user; Host = $robotHost; Target = "$user@$robotHost"; PcIp = $pcIp }
}

function Find-RealPython {
    # 优先 py -3 启动器，其次排除 Microsoft Store 假桩 WindowsApps\python.exe
    $pyCmd = Get-Command py -ErrorAction SilentlyContinue
    if ($pyCmd) {
        try {
            $ver = & $pyCmd.Source -3 -c "import sys; print(sys.version_info.major)" 2>$null
            if ($ver -eq "3") { return @{ Exe = $pyCmd.Source; Args = @("-3") } }
        } catch {}
    }
    foreach ($name in @("python", "python3")) {
        $cmds = Get-Command $name -All -ErrorAction SilentlyContinue
        foreach ($c in $cmds) {
            if ($c.Source -and ($c.Source -notmatch "WindowsApps")) {
                try {
                    $ver = & $c.Source -c "import sys; print(sys.version_info.major)" 2>$null
                    if ($ver -eq "3") { return @{ Exe = $c.Source; Args = @() } }
                } catch {}
            }
        }
    }
    return $null
}

function Send-RemoteBash {
    param(
        [string]$Target,
        [string]$ScriptText,
        [string]$RemoteArgs = "",
        [switch]$BatchMode
    )
    $lf = $ScriptText -replace "`r`n", "`n"
    $sshArgs = @("-T", "-o", "ConnectTimeout=5", "-o", "StrictHostKeyChecking=accept-new")
    if ($BatchMode) { $sshArgs += @("-o", "BatchMode=yes") }
    $cmd = if ($RemoteArgs) { "bash -s -- $RemoteArgs" } else { "bash -s" }
    $sshArgs += @($Target, $cmd)

    $psi = New-Object System.Diagnostics.ProcessStartInfo
    $psi.FileName = (Get-Command ssh).Source
    $psi.Arguments = ($sshArgs -join " ")
    $psi.RedirectStandardInput = $true
    $psi.UseShellExecute = $false
    $proc = [System.Diagnostics.Process]::Start($psi)
    $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
    $bytes = $utf8NoBom.GetBytes($lf)
    $proc.StandardInput.BaseStream.Write($bytes, 0, $bytes.Length)
    $proc.StandardInput.BaseStream.Close()
    $proc.WaitForExit()
    return $proc.ExitCode
}
