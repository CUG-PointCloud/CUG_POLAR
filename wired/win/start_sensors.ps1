. "$PSScriptRoot\common.ps1"
$cfg = Get-Go2WConfig
$root = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)

if (-not (Test-Connection -ComputerName $cfg.Host -Count 1 -Quiet -ErrorAction SilentlyContinue)) {
    Write-Host "无法连通 $($cfg.Host)，请先运行「0-一键配置环境与免密.bat」或检查网线。" -ForegroundColor Red
    exit 1
}

$envText = Get-Content (Join-Path $root "wired\mac\env.sh") -Raw -Encoding UTF8
$sensorText = Get-Content (Join-Path $root "wired\mac\sensors.sh") -Raw -Encoding UTF8
Write-Host "正在机器狗 ($($cfg.Target)) 上启动 XT-16 雷达与 Gemini 335L 相机（已运行则跳过）..." -ForegroundColor Cyan
$code = Send-RemoteBash -Target $cfg.Target -ScriptText ($envText + "`n" + $sensorText)
if ($code -eq 0) {
    Write-Host "外接传感器检查/启动完成。请双击「2-打开实时测绘与避障工作台.bat」。" -ForegroundColor Green
} else {
    Write-Host "启动返回异常码 $code，请检查网络与 SSH 登录。" -ForegroundColor Red
    exit $code
}
