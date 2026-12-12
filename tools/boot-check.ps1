# boot-check.ps1 -- verify cold-boot autostart WITHOUT opening the app.
#
# Waits for the device to finish booting, then reads only:
#   - whether the app process exists (pidof)
#   - diag.json (stage/url/hostPid/bridgeOk)
#   - the BootReceiver line in logcat
#   - the process-start reason for this boot (am_proc_start)
# It never launches MainActivity, so a passing result cannot be explained by "someone opened the app".
#
# Usage: powershell -File tools\boot-check.ps1

param(
  [int]$BootTimeoutSec = 240,
  [int]$AppearTimeoutSec = 180,
  [string]$Adb = Join-Path (Join-Path $env:ANDROID_HOME 'platform-tools') 'adb.exe'
)

$ErrorActionPreference = 'Continue'
Write-Output 'waiting for device...'
& $Adb wait-for-device

$deadline = (Get-Date).AddSeconds($BootTimeoutSec)
while ((Get-Date) -lt $deadline) {
  $done = ((& $Adb shell getprop sys.boot_completed) -join '').Trim()
  if ($done -eq '1') { break }
  Start-Sleep -Seconds 3
}
Write-Output ('sys.boot_completed=' + (((& $Adb shell getprop sys.boot_completed) -join '').Trim()))

$appear = (Get-Date).AddSeconds($AppearTimeoutSec)
$pidText = ''
while ((Get-Date) -lt $appear) {
  $pidText = ((& $Adb shell pidof dsh.mobile) -join '').Trim()
  if ($pidText) { break }
  Start-Sleep -Seconds 5
}
Write-Output ('pid=' + $pidText)

Write-Output '-- diag.json --'
& $Adb shell run-as dsh.mobile cat files/usr/diag.json

Write-Output '-- BootReceiver / boot stages --'
& $Adb logcat -d -s dsh-shell | Select-String -Pattern 'boot receiver|boot stage: boot\(\) entered|host url seen|startup failed' |
  Select-Object -Last 12 | ForEach-Object { $_.Line }

Write-Output '-- process start reason (this boot) --'
& $Adb logcat -b events -d | Select-String -Pattern 'am_proc_start.*dsh.mobile' | Select-Object -Last 4 | ForEach-Object { $_.Line }

Write-Output '-- last exit (why the previous process died) --'
& $Adb shell dumpsys activity exit-info dsh.mobile 2>&1 | Select-String -Pattern 'timestamp=|reason=|description=' |
  Select-Object -First 6 | ForEach-Object { $_.Line.Trim() }
