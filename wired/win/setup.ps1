. "$PSScriptRoot\common.ps1"
$cfg = Get-Go2WConfig
$root = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)

Write-Host "=== POLAR Windows 一键配置环境与免密 SSH ===" -ForegroundColor Cyan

# 1. 检查 Python 3
$py = Find-RealPython
if (-not $py) {
    Write-Host "[1/4] 未检测到 Python 3。" -ForegroundColor Yellow
    $ans = Read-Host "是否尝试通过 winget 自动安装 Python 3.12？(Y/N)"
    if ($ans -match "^[Yy]") {
        winget install -e --id Python.Python.3.12 --accept-package-agreements --accept-source-agreements
        Write-Host "安装完成后，请关闭本窗口并重新双击「0-一键配置环境与免密.bat」。" -ForegroundColor Green
    } else {
        Write-Host "请前往 https://www.python.org/downloads/ 下载安装 Python 3（务必勾选 Add Python to PATH）。" -ForegroundColor Yellow
    }
    exit 1
} else {
    Write-Host "[1/4] Python 3 就绪: $($py.Exe)" -ForegroundColor Green
}

# 2. 检查 OpenSSH
$ssh = Get-Command ssh -ErrorAction SilentlyContinue
$keygen = Get-Command ssh-keygen -ErrorAction SilentlyContinue
if (-not $ssh -or -not $keygen) {
    Write-Host "[2/4] 未检测到 Windows OpenSSH 客户端。" -ForegroundColor Red
    Write-Host "请在管理员 PowerShell 中运行：Add-WindowsCapability -Online -Name OpenSSH.Client~~~~0.0.1.0" -ForegroundColor Yellow
    exit 1
}
Write-Host "[2/4] OpenSSH 就绪: $($ssh.Source)" -ForegroundColor Green

# 3. 检测并按需配置有线网卡 192.168.123.99/24
$reachable = Test-Connection -ComputerName $cfg.Host -Count 1 -Quiet -ErrorAction SilentlyContinue
if (-not $reachable) {
    Write-Host "[3/4] 暂未连通 $($cfg.Host)，正在检测已连接的有线网卡..." -ForegroundColor Yellow
    $adapters = Get-NetAdapter | Where-Object {
        $_.Status -eq "Up" -and
        $_.InterfaceDescription -notmatch "Wi-Fi|Wireless|WLAN|Bluetooth|Virtual|Loopback|Hyper-V|VMware|TAP|TUN"
    }
    if (-not $adapters) {
        Write-Host "未找到已插网线的物理网卡，请确认网线已连接机器狗后重试。" -ForegroundColor Red
    } else {
        $list = @($adapters)
        for ($i = 0; $i -lt $list.Count; $i++) {
            Write-Host "  [$i] $($list[$i].Name) - $($list[$i].InterfaceDescription)"
        }
        $pick = if ($list.Count -eq 1) { 0 } else { [int](Read-Host "请输入机器狗连接的网卡编号") }
        $iface = $list[$pick]
        $hasIp = Get-NetIPAddress -InterfaceIndex $iface.ifIndex -AddressFamily IPv4 -ErrorAction SilentlyContinue |
            Where-Object { $_.IPAddress -like "192.168.123.*" }
        if (-not $hasIp) {
            $ans = Read-Host "是否为「$($iface.Name)」添加静态 IP $($cfg.PcIp)/24（将弹出 UAC 管理员确认，不修改 Wi-Fi）？(Y/N)"
            if ($ans -match "^[Yy]") {
                $cmd = "New-NetIPAddress -InterfaceIndex $($iface.ifIndex) -IPAddress '$($cfg.PcIp)' -PrefixLength 24 -ErrorAction SilentlyContinue | Out-Null"
                Start-Process powershell -Verb RunAs -Wait -ArgumentList "-NoProfile -Command `"$cmd`""
                Start-Sleep -Seconds 2
            }
        }
    }
    $reachable = Test-Connection -ComputerName $cfg.Host -Count 1 -Quiet -ErrorAction SilentlyContinue
}

if (-not $reachable) {
    Write-Host "[3/4] 仍无法 ping 通 $($cfg.Host)。请检查网线、机器狗电源或有线网卡 IPv4（需为 192.168.123.x/24，网关留空）。" -ForegroundColor Red
    exit 1
}
Write-Host "[3/4] 网络已连通: $($cfg.Host)" -ForegroundColor Green

# 4. 配置 SSH 免密公钥
$sshDir = Join-Path $env:USERPROFILE ".ssh"
$keyPath = Join-Path $sshDir "id_ed25519"
$pubPath = "$keyPath.pub"
if (-not (Test-Path $sshDir)) { New-Item -ItemType Directory -Path $sshDir -Force | Out-Null }
if (-not (Test-Path $pubPath)) {
    Write-Host "[4/4] 正在生成本机 SSH 密钥: $keyPath" -ForegroundColor Cyan
    & $keygen.Source -t ed25519 -N '""' -f $keyPath | Out-Null
}

& $ssh.Source -o BatchMode=yes -o ConnectTimeout=5 -o StrictHostKeyChecking=accept-new $cfg.Target true 2>$null
if ($LASTEXITCODE -eq 0) {
    Write-Host "[4/4] 已配置免密登录，无需重复部署。" -ForegroundColor Green
} else {
    $pub = (Get-Content $pubPath -Raw).Trim()
    Write-Host "[4/4] 正在把本机公钥写入 $($cfg.Target)（只需输入一次机器狗 SSH 密码，输入时不显示字符）：" -ForegroundColor Cyan
    $remoteCmd = "mkdir -p ~/.ssh && chmod 700 ~/.ssh && touch ~/.ssh/authorized_keys && chmod 600 ~/.ssh/authorized_keys && (grep -qF '$pub' ~/.ssh/authorized_keys || printf '%s\n' '$pub' >> ~/.ssh/authorized_keys) && echo KEY_INSTALLED"
    & $ssh.Source -o StrictHostKeyChecking=accept-new $cfg.Target $remoteCmd
    if ($LASTEXITCODE -ne 0) {
        Write-Host "免密配置未成功，请检查密码并重试。" -ForegroundColor Red
        exit 1
    }
    Write-Host "免密登录配置成功！" -ForegroundColor Green
}

Write-Host ""
Write-Host "全部配置完成！以后按顺序双击：" -ForegroundColor Green
Write-Host "  1-启动机器狗外接传感器.bat"
Write-Host "  2-打开实时测绘与避障工作台.bat"
