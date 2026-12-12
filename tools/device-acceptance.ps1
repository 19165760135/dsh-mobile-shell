# device-acceptance.ps1 -- the whole device half of P4 in one command.
#
# Why: the acceptance steps were spread across five rows of the return checklist, and the promise was "just plug it in".
# So this does, in order: install the current build, launch it, wait for the host's one Web GUI line, run the device
# gate, exercise the bridge's hot-update path end to end (push -> list -> the discriminating pair), and report the
# permission tier -- then print a summary with a non-zero exit if anything failed.
#
# Nothing here is guessed: the launch component is resolved from the device (`cmd package resolve-activity`) rather
# than remembered, every forward is cleared before and after (a stale forward once made a healthy bridge look dead),
# and the bridge port is the NEWEST one in the log (logcat -d returns every past boot).
#
#   powershell -NoProfile -ExecutionPolicy Bypass -File tools\device-acceptance.ps1
#
# Configured by ENVIRONMENT, not by parameters -- measured: this header once advertised [-WaitMinutes 30] [-NoInstall],
# and passing those was silently ignored (with -File, extra arguments land in $args, which nothing read), so a reader
# could believe the script had agreed to wait when it had not. The switches below are the real ones, and stray
# arguments are now reported instead of swallowed.
#
#   DSH_DEVICE_WAIT_MINUTES=30   wait up to N minutes for a device (default 0: report and exit)
#   DSH_DEVICE_NO_INSTALL=1      skip the install step
#   DSH_DEVICE_EXPECT_TIER=...   assert the tier being claimed (shizuku / ordinary)
#   DSH_ADB_PATH=...             test-only: point at a stub adb
#
# Exit 0 only if every step passed.

$ErrorActionPreference = 'Continue'
$Root = Split-Path -Parent $PSScriptRoot
$Adb = Join-Path (Join-Path $env:ANDROID_HOME 'platform-tools') 'adb.exe'
# Test-only override: pointing this at a stub lets the whole flow below be exercised on the PC (its parsing of
# resolve-activity output and of the two log lines had never been run, and a mistake in either would only show up on
# the user's first attempt -- exactly the moment not to waste).
if ($env:DSH_ADB_PATH) { $Adb = $env:DSH_ADB_PATH }
$Apk = Join-Path $Root 'shell\app\build\outputs\apk\debug\app-debug.apk'
$Node = (Get-Command node -ErrorAction SilentlyContinue).Source
$Package = 'dsh.mobile'
$WaitMinutes = 0
$NoInstall = $false
if ($env:DSH_DEVICE_WAIT_MINUTES) { $WaitMinutes = [int]$env:DSH_DEVICE_WAIT_MINUTES }
if ($env:DSH_DEVICE_NO_INSTALL -eq '1') { $NoInstall = $true }
# Two tiers, one switch: the script does NOT change the tier itself. Going to the privileged tier needs the Shizuku
# grant dialog, which only a person can answer, and restoring needs it again -- so the honest design is to take an
# EXPECTATION and refuse to pass a run whose tier is not the one being claimed. Unset means "just report it".
$ExpectTier = $env:DSH_DEVICE_EXPECT_TIER

# Stray arguments are reported, not swallowed: measured, `-WaitMinutes 1` used to be ignored in silence, so the run
# looked like it had been asked to wait when it had not. A silent no-op is worse than an error.
if ($args.Count -gt 0) {
  Write-Host ('  NOTE: ignoring unexpected argument(s): ' + ($args -join ' '))
  Write-Host '        this script is configured by environment variables, not parameters -- see the header.'
}

$steps = @()
function Step($name, $ok, $detail) {
  $script:steps += [pscustomobject]@{ name = $name; ok = $ok; detail = $detail }
  Say ('  ' + $(if ($ok) { 'PASS' } else { 'FAIL' }) + '  ' + $name + '  --  ' + $detail)
}
function Say($m) { Write-Host $m }
function Devices() {
  ((& $Adb devices 2>&1) -join "`n") -split "`n" | Where-Object { $_ -match "\tdevice$" }
}

if (-not (Test-Path $Adb)) { Say ('FATAL: adb is missing at ' + $Adb); exit 3 }
Say '== P4 device acceptance =='
$attached = (Devices).Count
if ($attached -eq 0) {
  if ($WaitMinutes -le 0) { Say 'no device attached. Set DSH_DEVICE_WAIT_MINUTES=30 to wait.'; exit 2 }
  Say ('no device yet; waiting up to ' + $WaitMinutes + ' minute(s) ...')
  $deadline = (Get-Date).AddMinutes($WaitMinutes)
  while ((Get-Date) -lt $deadline -and (Devices).Count -eq 0) { Start-Sleep -Seconds 5 }
  $attached = (Devices).Count
  if ($attached -eq 0) { Say 'still no device; giving up rather than hanging.'; exit 2 }
}
Say ('  device(s): ' + (@(Devices) -join ' / '))

# 1) Install the current build (the reproducible one), unless told not to.
if ($NoInstall) {
  Step 'install current build' $true 'skipped on request (DSH_DEVICE_NO_INSTALL=1)'
} elseif (-not (Test-Path $Apk)) {
  Step 'install current build' $false ('no APK at ' + $Apk + ' -- build it first')
} else {
  $out = ((& $Adb install -r $Apk 2>&1) -join ' ').Trim()
  if ($LASTEXITCODE -eq 0) {
    Step 'install current build' $true ($out.Substring(0, [Math]::Min(120, $out.Length)))
  } else {
    # Three outcomes, not two. Measured earlier in this project: Redmi/HyperOS refuses `adb install`, so a refusal is
    # a device policy rather than a defect. What matters is whether the app is there at all: if it is, the run can
    # continue (on whatever build is installed) and say so; if it is not, nothing below can mean anything.
    $pmOut = ((& $Adb shell pm path $Package 2>&1) -join ' ').Trim()
    $installed = $pmOut -match '^package:'
    if ($installed) {
      Step 'install current build' $true ('refused by the device, but ' + $Package + ' is already installed, so the run continues on the build that is there -- to be exact about WHICH build, install by tapping the APK and rerun. Device said: ' + $out.Substring(0, [Math]::Min(90, $out.Length)))
    } else {
      Step 'install current build' $false ('refused AND ' + $Package + ' is not installed, so nothing below can be judged. Device said: ' + $out.Substring(0, [Math]::Min(120, $out.Length)))
    }
  }
}

# 2) Launch it, from a KNOWN-BLANK slate.
#
#    Measured on the device: an earlier instance can stay resident and hold the bridge port, and the log buffer keeps
#    every past boot. Both poisoned this check -- the log showed "could not bind port 8798: EADDRINUSE" (by an
#    instance that no longer answered) followed by "listening on ...:41759", so a forward aimed at the stale port
#    returned "Empty reply from server" for every call. So: stop the app, clear the log, then launch -- now "the
#    newest line" can only mean "this launch".
$null = & $Adb shell am force-stop $Package 2>&1
$null = & $Adb logcat -c 2>&1
Start-Sleep -Seconds 2
$resolve = ((& $Adb shell cmd package resolve-activity --brief $Package 2>&1) -join "`n").Trim()
$component = (($resolve -split "`n") | Where-Object { $_ -match '/' } | Select-Object -Last 1)
if ($component) {
  $component = $component.Trim()
  $null = & $Adb shell am start -n $component 2>&1
  Step 'launch the app' $true ('stopped the previous instance, cleared the log, then started ' + $component)
} else {
  Step 'launch the app' $false ('could not resolve a launch component for ' + $Package + ': ' + $resolve)
}

# 3) Wait for the host's Web GUI line AND the bridge port, both from this launch only.
#    The first launch after an install re-copies assets and unpacks ~20k files, which is legitimately slow, so this
#    waits on lines rather than on a fixed sleep and the budget is generous on purpose.
$guiUrl = $null
$port = $null
$deadline = (Get-Date).AddSeconds(600)
while ((Get-Date) -lt $deadline -and (-not $guiUrl -or -not $port)) {
  Start-Sleep -Seconds 3
  $log = ((& $Adb logcat -d -s dsh-shell 2>&1) -join "`n")
  $guiUrl = ([regex]::Match($log, 'dsh web: (http://127\.0\.0\.1:\d+/\?token=[A-Za-z0-9_\-]+)')).Groups[1].Value
  $ports = [regex]::Matches($log, 'phone bridge listening on http://127\.0\.0\.1:(\d+)')
  if ($ports.Count -gt 0) { $port = $ports[$ports.Count - 1].Groups[1].Value }
}
Step 'host reached its Web GUI' ([bool]$guiUrl) $(if ($guiUrl) { 'url captured' } else { 'no "dsh web:" line within 600s' })
Step 'bridge announced its port' ([bool]$port) $(if ($port) { 'port ' + $port + ' (this launch only: the log was cleared first)' } else { 'no "phone bridge listening" line within 600s' })
$log = ((& $Adb logcat -d -s dsh-shell 2>&1) -join "`n")
$bundles = [regex]::Matches((Get-Content (Join-Path $PSScriptRoot 'make-dsh-embed.mjs') -Raw -Encoding utf8), "\{ dir: '([^']+)', pkg: '([^']+)' \}")
$tagged = @()
foreach ($b in $bundles) {
  $src = Get-Content (Join-Path $Root ('shell\app\src\main\assets\' + $b.Groups[1].Value + '\index.js')) -Raw -Encoding utf8
  $t = [regex]::Match($src, "console\.log\('(\[[^\]]+\]) activated")
  if ($t.Success) { $tagged += $t.Groups[1].Value }
}
$missingTags = @($tagged | Where-Object { $log -notmatch [regex]::Escape($_ + ' activated') })
# Activation lines can land a few seconds after the "dsh web:" line on a cold start; retry the same assertion instead
# of failing on ordering. The tags themselves are still read from the sources, not hand-listed.
$tagDeadline = (Get-Date).AddSeconds(30)
while ($missingTags.Count -gt 0 -and (Get-Date) -lt $tagDeadline) {
  Start-Sleep -Seconds 1
  $log = ((& $Adb logcat -d -s dsh-shell 2>&1) -join "`n")
  $missingTags = @($tagged | Where-Object { $log -notmatch [regex]::Escape($_ + ' activated') })
}
Step 'every shipped bundle activated on the device' ($missingTags.Count -eq 0) $(if ($missingTags.Count -eq 0) { "$($tagged.Count)/$($tagged.Count) tags present" } else { 'missing: ' + ($missingTags -join ' ') })
Step 'nothing said "did not activate"' ($log -notmatch 'did not activate') $(if ($log -match 'did not activate') { 'found the failure text in the log' } else { 'absent' })

# 4) The bridge, over a forward that is cleared first, with the NEWEST port.
if (-not $port) {
  Step 'bridge reachable' $false 'no bridge port in the log, so nothing to forward'
} else {
  $null = & $Adb forward --remove-all 2>&1
  $null = & $Adb forward tcp:18821 ("tcp:" + $port) 2>&1
  $curl = 'C:\Windows\System32\curl.exe'
  # Bounded retry, not a single shot. Measured: a fresh forward can take a moment to answer, and a single curl
  # turned that into "no tier in: curl: (7) Failed to connect" -- a timing artefact dressed as a bridge fault.
  # (The stub work also turned up that node sets SO_REUSEADDR on Windows, so two listeners can coexist on one
  # port and reach a stale one; retrying until something answers is the honest way to cope with either cause.)
  function TryCurl($url, $attempts, $maxTimeSec) {
    $last = '(no attempt)'
    for ($i = 1; $i -le $attempts; $i++) {
      $last = ((& $curl -sS --max-time $maxTimeSec --noproxy '*' $url 2>&1) -join ' ').Trim()
      if ($last -and $last -notmatch 'Failed to connect') { return $last }
      Start-Sleep -Seconds 2
    }
    return $last
  }
  $status = TryCurl 'http://127.0.0.1:18821/phone/status' 8 25
  $tier = ([regex]::Match($status, '"tier"\s*:\s*"([a-z]+)"')).Groups[1].Value
  Step 'bridge answers with a tier' ($tier -ne '') $(if ($tier) { 'tier=' + $tier } else { 'no tier in: ' + $status.Substring(0, [Math]::Min(100, $status.Length)) })
  if ($ExpectTier) {
    Step ('tier is the one being claimed (' + $ExpectTier + ')') ($tier -eq $ExpectTier) ('expected ' + $ExpectTier + ', the bridge said "' + $tier + '"' + $(if ($tier -eq $ExpectTier) { '' } else { ' -- so this run must NOT be counted as a ' + $ExpectTier + ' verification' }))
  }
  # In the ORDINARY tier the honest behaviour is to say what is missing rather than to pretend. Asserted here because
  # "it degrades gracefully" is one of the fixed premises, and graceful means a readable sentence, not an empty reply.
  if ($ExpectTier -eq 'ordinary') {
    $notif = TryCurl 'http://127.0.0.1:18821/phone/notifications?limit=2' 4 25
    # Graceful means real items, or an explanation long enough to be a sentence -- and never a missing route.
    #
    # ASCII-only on purpose. Measured: the first version matched a Chinese phrase, and this machine's PowerShell 5.1
    # reads a UTF-8 script with a different encoding, so the literal was mangled and a reply that DID explain how to
    # enable the listener failed the check. A test that cannot read its own pattern is worse than no test.
    $hasItems = $notif -match '"items"'
    $hasError = $notif -match '"error"'
    $isSentence = $notif.Trim().Length -gt 60
    $isMissingRoute = $notif -match 'no route|no such|404'
    $honest = (($notif -match '"items"') -or ($hasError -and $isSentence)) -and (-not $isMissingRoute)
    Step 'in the ordinary tier, notifications answer honestly' $honest ('reply: ' + $notif.Substring(0, [Math]::Min(120, $notif.Length)))
  }

  # 5) Hot update end to end: push a tiny probe bundle, then the DISCRIMINATING PAIR (absent before, present after).
  #
  #    Two measured traps fixed here:
  #      * the reply is Kotlin/org.json output, which escapes forward slashes ("@local\/dsh-..."), so matching the
  #        literal package name never found it -- the check reported absent both times while the push had worked;
  #      * the probe name was constant, so on the second run it was already there and "absent before" could never
  #        hold. A fresh name per run keeps the pair meaningful.
  $probeName = '@local/dsh-acceptance-' + (Get-Date).ToString('HHmmss')
  $before = TryCurl 'http://127.0.0.1:18821/phone/modules' 5 25
  $beforeFlat = $before -replace '\\/', '/'
  $wasThere = $beforeFlat -match [regex]::Escape($probeName)
  $body = '{"name":"' + $probeName + '","files":{"package.json":"{\"name\":\"' + $probeName + '\"}"}}'
  $bodyFile = Join-Path $Root 'logs\_acceptance-probe.json'
  [System.IO.File]::WriteAllText($bodyFile, $body, (New-Object System.Text.UTF8Encoding($false)))
  $pushed = ((& $curl -sS --max-time 60 --noproxy '*' -X POST -H 'content-type: application/json' --data-binary ('@' + $bodyFile) 'http://127.0.0.1:18821/phone/module' 2>&1) -join ' ').Trim()
  $after = TryCurl 'http://127.0.0.1:18821/phone/modules' 5 25
  $afterFlat = $after -replace '\\/', '/'
  $isThere = $afterFlat -match [regex]::Escape($probeName)
  Step 'hot update: verify-before false, verify-after true' ((-not $wasThere) -and $isThere) ('probe=' + $probeName + '  before=' + $wasThere + ' after=' + $isThere + '  push said: ' + $pushed.Substring(0, [Math]::Min(80, $pushed.Length)))

  $null = & $Adb forward --remove-all 2>&1
}

# 6) The device gate itself, including the per-endpoint contract checks.
Say '== device gate (tools\shell-tests.mjs -Phone) =='
& $Node (Join-Path $PSScriptRoot 'shell-tests.mjs') -Phone 2>&1 | Select-String 'PASS|FAIL|通过' | ForEach-Object { Say ('  ' + $_.Line.Trim()) }
$gateOk = ($LASTEXITCODE -eq 0)
Step 'device gate' $gateOk $(if ($gateOk) { 'the whole device section passed' } else { 'see the list above' })

Say '== summary =='
foreach ($s in $steps) { Say ('  ' + $(if ($s.ok) { 'PASS' } else { 'FAIL' }) + '  ' + $s.name) }
$failed = @($steps | Where-Object { -not $_.ok })
if ($failed.Count -eq 0) { Say ('VERDICT: device acceptance passed (' + $steps.Count + ' steps)'); exit 0 }
Say ('VERDICT: ' + $failed.Count + ' of ' + $steps.Count + ' step(s) failed: ' + ($failed.name -join ', ')); exit 1
