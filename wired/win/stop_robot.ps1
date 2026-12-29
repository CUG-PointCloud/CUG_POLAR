. "$PSScriptRoot\common.ps1"
$cfg = Get-Go2WConfig
$root = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)

if (-not (Test-Connection -ComputerName $cfg.Host -Count 1 -Quiet -ErrorAction SilentlyContinue)) {
    Write-Host "无法连通 $($cfg.Host)，请检查网线。" -ForegroundColor Red
    exit 1
}

$ctrlText = Get-Content (Join-Path $root "wired\mac\control.sh") -Raw -Encoding UTF8
Write-Host "正在安全停止机器狗全部外接作业进程（建图 / 避障 / 轮腿里程计 / XT-16 / Gemini 335L）..." -ForegroundColor Yellow
$code = Send-RemoteBash -Target $cfg.Target -ScriptText $ctrlText -RemoteArgs "stop_all"
if ($code -eq 0) {
    Write-Host "机器狗外接作业进程已安全停止。" -ForegroundColor Green
} else {
    Write-Host "停止指令返回异常码 $code。" -ForegroundColor Red
    exit $code
}
