. "$PSScriptRoot\common.ps1"
$root = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)

$py = Find-RealPython
if (-not $py) {
    Write-Host "未检测到 Python 3，请先双击「Windows一键脚本\0-一键配置环境与免密.bat」完成安装。" -ForegroundColor Red
    exit 1
}

# Reuse the local workbench without interrupting its connection.
if (-not $env:GO2W_PORT -or $env:GO2W_PORT -eq "8776") {
    $url = "http://127.0.0.1:8776/"
    $currentPage = $null
    try {
        $currentPage = (Invoke-WebRequest -UseBasicParsing -Uri $url -MaximumRedirection 0 -TimeoutSec 2).Content
    } catch {}
    if ($currentPage -like '*data-go2w-live="1"*') {
        Start-Process -FilePath $url
        exit 0
    }
}
$viewer = Join-Path $root "wired\mac\viewer.py"
$argsAll = @() + $py.Args + @("-u", $viewer)
Write-Host "正在启动 POLAR 工作台，浏览器打开后直接点击右上角「连接机器狗」即可（按 Ctrl+C 关闭）..." -ForegroundColor Cyan
& $py.Exe @argsAll
