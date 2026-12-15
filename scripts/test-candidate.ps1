$ErrorActionPreference = 'Stop'
if ($env:GITHUB_ACTIONS -ne 'true' -or $env:CHECK_RUNNER_TYPE -ne 'github-hosted' -or !$IsWindows) {
    throw 'Only run on a disposable GitHub-hosted Windows runner.'
}
$setup = @(Get-ChildItem candidate -Recurse -Filter '*-setup.exe')
if ($setup.Count -ne 1) { throw 'Expected exactly one setup executable' }
$setup = $setup[0].FullName
$root = Join-Path $env:LOCALAPPDATA 'DubMate Studio'
$exe = Join-Path $root 'dubmate-studio.exe'
$data = Join-Path $env:LOCALAPPDATA 'DubMate'
$key = 'HKCU:\Software\Classes\dubmate'
$command = "$key\shell\open\command"
foreach ($path in @($root, $data, $key)) {
    if (Test-Path -LiteralPath $path) { throw "Unclean runner at $path" }
}
function Invoke-Setup([string]$file, [string[]]$switches) {
    $p = Start-Process -FilePath $file -ArgumentList $switches -WindowStyle Hidden -Wait -PassThru
    if ($p.ExitCode -ne 0) { throw "$file returned $($p.ExitCode)" }
}
function Assert-Registration {
    $registered = (Get-Item -LiteralPath $command).GetValue('')
    if ($registered -ne ('"' + $exe + '" "%1"')) { throw "Unexpected command $registered" }
    if ('URL Protocol' -notin (Get-Item -LiteralPath $key).GetValueNames()) { throw 'Missing protocol marker' }
    Write-Host "PASS protocol handler $registered"
}
Write-Host "Setup SHA256 $((Get-FileHash $setup).Hash)"
Invoke-Setup $setup @('/S','/NS')
Assert-Registration
foreach ($binary in 'dubmate-studio.exe','ffmpeg.exe','deep-filter.exe','cloudflared.exe','resources\tools\ffprobe.exe','resources\python-runtime\python.exe') {
    if (!(Test-Path "$root\$binary")) { throw "Missing $binary" }
}
foreach ($file in 'app.py','pack_builder.py','dubmate/builder_api.py','static/js/app.js','static/js/studio/lobby.js','static/js/pack_builder.js','static/builder.html','static/css/builder.css') {
    $actual = (Get-Content -LiteralPath "$root/resources/$file" -Raw).Replace("`r`n","`n")
    if ($actual -cne (Get-Content -LiteralPath $file -Raw).Replace("`r`n","`n")) { throw "Mismatched $file" }
}
Write-Host 'PASS installed sources and bundled tools'
& "$root\resources\python-runtime\python.exe" scripts/verify_staged_media.py --ffmpeg "$root\ffmpeg.exe"
if ($LASTEXITCODE -ne 0) { throw 'Packaged media check failed' }
if (Test-Path "$data\packbuilder.optin") { throw 'Unexpected AI download' }
# No public tunnel for test traffic. Restore the packaged sidecar before reinstalling.
Rename-Item -LiteralPath "$root\cloudflared.exe" -NewName 'cloudflared.test-disabled'
$port = [Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback,8000)
$port.Start()
try {
    Start-Process -FilePath 'dubmate://join/DUB-1234' -WindowStyle Hidden
    for ($i=0; $i -lt 90; $i++) {
        Start-Sleep -Seconds 1
        try { $health = Invoke-RestMethod http://127.0.0.1:8001/health -TimeoutSec 2 } catch { continue }
        if ($health.status -eq 'ok') { break }
    }
    $studio = @(Get-Process dubmate-studio | Where-Object Path -eq $exe)
    if ($studio.Count -ne 1 -or $health.version -ne '2.0.0' -or $health.port -ne 8001 -or $health.missing.Count -ne 0) {
        throw "Unexpected startup result $($health | ConvertTo-Json)"
    }
    Write-Host "PASS URI started Studio, health $($health | ConvertTo-Json -Compress)"
    $second = Start-Process $exe -ArgumentList 'dubmate://join/invalid?url=foreign' -WindowStyle Hidden -PassThru
    if (!$second.WaitForExit(15000) -or $studio[0].HasExited) { throw 'Single instance check failed' }
    Write-Host 'PASS second invocation kept original process'
} finally {
    $port.Stop()
    foreach ($process in (Get-Process dubmate-studio -ErrorAction SilentlyContinue | Where-Object Path -eq $exe)) {
        Stop-Process -Id $process.Id -Force
    }
    Start-Sleep -Seconds 2
    Get-Process python -ErrorAction SilentlyContinue | Where-Object Path -eq "$root\resources\python-runtime\python.exe" | Stop-Process -Force
    Rename-Item -LiteralPath "$root\cloudflared.test-disabled" -NewName 'cloudflared.exe'
}
$sample = "$data\data\verification.txt"
New-Item -ItemType Directory -Force "$data\data" | Out-Null
Set-Content $sample 'keep sample'
Invoke-Setup $setup @('/S','/NS','/AI')
Assert-Registration
if ((Get-Content $sample) -ne 'keep sample' -or !(Test-Path "$data\packbuilder.optin")) { throw 'Reinstall retention failed' }
Write-Host 'PASS reinstall with Pack Builder opt-in retained sample'
Invoke-Setup "$root\uninstall.exe" @('/S')
if ((Test-Path $exe) -or (Test-Path $key)) { throw 'App or protocol remains installed' }
if ((Get-Content $sample) -ne 'keep sample' -or !(Test-Path "$data\packbuilder.optin")) { throw 'Uninstall retention failed' }
Write-Host 'PASS uninstall removed executable and protocol, preserved sample and Pack Builder choice'
