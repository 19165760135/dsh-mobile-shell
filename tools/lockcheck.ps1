# lockcheck.ps1 -- one command for the rule "if the keyguard is up, pause the goal".
#
# Reads both signals: the app's own diag.json (written every 5 s from a background thread, so it survives a blocked
# UI) and the platform keyguard. Prints a single line so a loop can branch on it without parsing prose.
#
# Usage: powershell -File tools\lockcheck.ps1
# Output: LOCKED=True|False WAKELOCK=True|False FGS=<type> STAGE=<stage>

param(
  [string]$Adb = Join-Path (Join-Path $env:ANDROID_HOME 'platform-tools') 'adb.exe'
)

$diag = ((& $Adb shell run-as dsh.mobile cat /data/data/dsh.mobile/files/usr/diag.json) -join '').Trim()
$locked = 'False'
$wake = 'False'
$fgs = '?'
$stage = '?'
if ($diag) {
  try {
    $j = $diag | ConvertFrom-Json
    $locked = [string]$j.locked
    $wake = [string]$j.wakelock
    $fgs = [string]$j.fgsType
    $stage = [string]$j.stage
  } catch { }
}
# The platform answer is the tie-breaker: diag can be up to five seconds old.
$kg = ((& $Adb shell dumpsys window) -join "`n")
if ($kg -match 'mDreamingLockscreen=true' -or $kg -match 'isKeyguardShowing=true') { $locked = 'True' }
Write-Output ("LOCKED=" + $locked + " WAKELOCK=" + $wake + " FGS=" + $fgs + " STAGE=" + $stage)
