# build-shell.ps1 -- reproducible build for the mobile shell (P2 gate).
#
# It brings its own Gradle (this machine has none) from a CN mirror first, writes local.properties, and then
# runs the requested Gradle task. Everything stays under tools/ so the project can be moved
# or deleted as a unit. Idempotent. ASCII ONLY (Windows PowerShell 5.1 parses .ps1 as GBK).
#
# Usage:  .\build-shell.ps1 [-Task assembleDebug] [-Clean]

param(
  [string]$Task = 'assembleDebug',
  [switch]$Clean
)

# Install guard: while NO-INSTALL.lock exists, refuse any task that would push a new build onto the phone.
# Reason (user instruction 2026-12-10): the P30 asks for the lock-screen password to install a debug build, and the user is
# asleep -- an unexpected prompt would block and leave a dialog nobody can dismiss. Remove the lock file to re-enable.
$lockPath = Join-Path $PSScriptRoot '..\NO-INSTALL.lock'
if ((Test-Path $lockPath) -and ($Task -match 'install|deploy|flash')) {
  Write-Host '  REFUSED: NO-INSTALL.lock exists (user asleep). Build-only tasks are still allowed.'
  exit 3
}
$ErrorActionPreference = 'Continue'
$ProgressPreference = 'SilentlyContinue'
$Root = Split-Path -Parent $PSScriptRoot
$Tools = Join-Path $Root 'tools'
$Shell = Join-Path $Root 'shell'
$Log = Join-Path $Root 'logs\build-shell.log'
New-Item -ItemType Directory -Path (Split-Path $Log) -Force | Out-Null

function Say([string]$m) {
  $line = (Get-Date).ToString('yyyy-MM-dd HH:mm:ss') + '  ' + $m
  Write-Output $line
  Add-Content -Path $Log -Value $line -Encoding utf8
}

# ------------------------------------------------------------------ environment
$env:JAVA_HOME = Join-Path $Tools 'jdk-17'
$env:ANDROID_HOME = Join-Path $Tools 'android-sdk'
$env:ANDROID_SDK_ROOT = $env:ANDROID_HOME
Say ('JAVA_HOME=' + $env:JAVA_HOME)
Say ('ANDROID_HOME=' + $env:ANDROID_HOME)

$java = Join-Path $env:JAVA_HOME 'bin\java.exe'
if (-not (Test-Path $java)) { Say 'FATAL: no JDK. Run tools\install-toolchain.ps1 first.'; exit 2 }

# ------------------------------------------------------------------ local.properties (forward slashes: properties files treat backslash as escape)
$lp = Join-Path $Shell 'local.properties'
$sdkForProps = $env:ANDROID_HOME -replace '\\', '/'
Set-Content -Path $lp -Value ('sdk.dir=' + $sdkForProps) -Encoding ascii
Say ('wrote ' + $lp)

# ------------------------------------------------------------------ gradle (not installed on this machine)
$GradleVersion = '8.11.1'
$GradleDir = Join-Path $Tools ('gradle-' + $GradleVersion)
$GradleBat = Join-Path $GradleDir 'bin\gradle.bat'
if (-not (Test-Path $GradleBat)) {
  Say ('gradle ' + $GradleVersion + ' not present, fetching')
  $zip = Join-Path $Tools ('gradle-' + $GradleVersion + '-bin.zip')
  $urls = @(
    'https://mirrors.cloud.tencent.com/gradle/gradle-8.11.1-bin.zip',
    'https://mirrors.aliyun.com/macports/distfiles/gradle/gradle-8.11.1-bin.zip',
    'https://services.gradle.org/distributions/gradle-8.11.1-bin.zip'
  )
  $got = $false
  foreach ($u in $urls) {
    Say ('  try ' + $u)
    & curl.exe -sS -L --max-time 1800 -o $zip -w '%{http_code} %{size_download}' $u 2>&1 | ForEach-Object { Say ('    curl: ' + $_) }
    if ((Test-Path $zip) -and (Get-Item $zip).Length -gt 20MB) { $got = $true; break }
    Remove-Item $zip -Force -ErrorAction SilentlyContinue
  }
  if (-not $got) { Say 'FATAL: could not fetch gradle from any mirror'; exit 3 }
  Say ('  unzip ' + [Math]::Round((Get-Item $zip).Length / 1MB, 1) + ' MB')
  $tmp = Join-Path $Tools '_gradle'
  Remove-Item $tmp -Recurse -Force -ErrorAction SilentlyContinue
  Expand-Archive -Path $zip -DestinationPath $tmp -Force
  $inner = Get-ChildItem $tmp -Directory | Select-Object -First 1
  Move-Item $inner.FullName $GradleDir -Force
  Remove-Item $tmp -Recurse -Force -ErrorAction SilentlyContinue
  Remove-Item $zip -Force -ErrorAction SilentlyContinue
}

# ------------------------------------------------------------------ build
Push-Location $Shell
if ($Clean) {
  Say 'gradle clean'
  & $GradleBat -p $Shell clean --no-daemon 2>&1 | ForEach-Object { Say ('  ' + $_) }
}
Say ('gradle ' + $Task + ' (first run downloads AGP/Kotlin; expect several minutes)')
& $GradleBat -p $Shell $Task --no-daemon --stacktrace 2>&1 | ForEach-Object { Say ('  ' + $_) }
$code = $LASTEXITCODE
Say ('gradle exit=' + $code)
Pop-Location

# ------------------------------------------------------------------ artifacts
$apkDir = Join-Path $Shell 'app\build\outputs\apk'
if (Test-Path $apkDir) {
  Get-ChildItem $apkDir -Recurse -File -Filter '*.apk' | ForEach-Object {
    $h = (Get-FileHash $_.FullName -Algorithm SHA256).Hash
    Say ('APK ' + $_.Name + '  ' + [Math]::Round($_.Length / 1MB, 1) + ' MB  sha256=' + $h.Substring(0, 16))
  }
} else {
  Say 'no APK directory yet (build did not reach packaging)'
}
exit $code
