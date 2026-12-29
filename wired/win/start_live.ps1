. "$PSScriptRoot\common.ps1"
$root = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)

$py = Find-RealPython
if (-not $py) {
    Write-Host "未检测到 Python 3，请先双击「Windows一键脚本\0-一键配置环境与免密.bat」完成安装。" -ForegroundColor Red
    exit 1
}

$viewer = Join-Path $root "wired\mac\viewer.py"
$argsAll = @() + $py.Args + @("-u", $viewer)
Write-Host "正在启动 Go2-W 纯白苹果风工作台，浏览器打开后直接点击右上角「连接机器狗」即可（按 Ctrl+C 关闭）..." -ForegroundColor Cyan
& $py.Exe @argsAll
