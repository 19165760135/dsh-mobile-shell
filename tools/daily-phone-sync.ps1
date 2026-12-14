# daily-phone-sync.ps1 -- two-way wired (USB adb) information pass, once per day.
#
# Memory: phone -> PC merge (uuid dedupe) AND PC -> phone append of PC-only items (keyword-searchable, vectors
#         omitted on the phone side). Role cards: conflict-aware -- never overwrite a side that changed since the
#         last successful pass; a conflict is recorded and the phone version is snapshotted instead.
# No device -> exit 0 with a log line. Every write is preceded by a backup.
#
# ASCII ONLY except the role-card filename; this file must keep a UTF-8 BOM under Windows PowerShell 5.1.

$ErrorActionPreference = 'Stop'
$Root = 'D:\AI\mobile-shell'
$Work = 'D:\AI\dsh-workspace\default-workspace'
$Adb = Join-Path $Root 'tools\android-sdk\platform-tools\adb.exe'
$Node = Join-Path $Root 'tools\node-win\node.exe'
$RoleCards = Join-Path $Work '角色卡与提示词_三合一.md'
$StatePath = Join-Path $Work 'phone-sync\state.json'
$Stamp = Get-Date -Format 'yyyyMMdd'
$OutDir = Join-Path $Work ('phone-sync\' + $Stamp)
$Log = Join-Path $Work 'phone-sync\last-run.json'
New-Item -ItemType Directory -Force -Path $OutDir 2>$null | Out-Null
New-Item -ItemType Directory -Force -Path (Split-Path $Log) 2>$null | Out-Null

function Write-Log($obj) { $obj | ConvertTo-Json -Depth 6 | Set-Content -Path $Log -Encoding UTF8 }

$devices = & $Adb devices
$serial = ($devices | Where-Object { $_ -match "^\S+\s+device$" } | ForEach-Object { ($_ -split "\s+")[0] } | Select-Object -First 1)
if (-not $serial) {
  Write-Log ([ordered]@{ at = (Get-Date).ToString('o'); ok = $false; reason = 'no adb device' })
  Write-Output 'SKIP: no adb device'
  exit 0
}

& $Adb -s $serial forward tcp:18798 tcp:8798 2>$null | Out-Null

function Pull-Phone($remote, $local) {
  $tmp = [IO.Path]::GetTempFileName()
  $cmd = '"' + $Adb + '" -s ' + $serial + ' exec-out run-as dsh.mobile cat "' + $remote + '" > "' + $tmp + '"'
  cmd /c $cmd 2>$null | Out-Null
  Move-Item -Force $tmp $local
  return (Get-Item $local).Length
}

$pulled = [ordered]@{}
$pulled.scope = Pull-Phone 'files/usr/dsh-home/phone-memory/scope-default.jsonl' (Join-Path $OutDir 'scope-default.jsonl')
$pulled.notes = Pull-Phone 'files/usr/dsh-home/phone-memory/notes.jsonl' (Join-Path $OutDir 'notes.jsonl')
$pulled.settings = Pull-Phone 'files/usr/mobile-settings.json' (Join-Path $OutDir 'mobile-settings.json')
$pulled.roleCardsPhone = Pull-Phone 'files/usr/home/默认/角色卡与提示词_三合一.md' (Join-Path $OutDir 'role-cards-phone.md')

$persona = curl.exe -s --max-time 8 --noproxy '*' 'http://127.0.0.1:18798/phone/settings'
$persona | Set-Content -Path (Join-Path $OutDir 'phone-settings.json') -Encoding UTF8

# ---- memory: phone -> PC merge -------------------------------------------------------------------------------
$mergeOut = Join-Path $OutDir 'memories-merged.json'
$mergeInfo = & $Node (Join-Path $Root 'tools\merge-phone-notes.mjs') (Join-Path $OutDir 'notes.jsonl') (Join-Path $Work 'operit-config\memories-dsh.json') $mergeOut (Join-Path $OutDir 'scope-default.jsonl')
$m = ($mergeInfo -join '') | ConvertFrom-Json
$notesAdded = $m.added
$scopeAdded = $m.scopeAdded

if ($notesAdded -gt 0 -or $scopeAdded -gt 0) {
  Copy-Item (Join-Path $Work 'operit-config\memories-dsh.json') (Join-Path $OutDir 'memories-dsh.before.json') -Force
  Move-Item -Force $mergeOut (Join-Path $Work 'operit-config\memories-dsh.json')
}

# ---- memory: PC -> phone delta --------------------------------------------------------------------------------
$inbox = Join-Path $OutDir 'phone-inbox.jsonl'
$pushInfo = & $Node (Join-Path $Root 'tools\push-memories-to-phone.mjs') (Join-Path $Work 'operit-config\memories-dsh.json') (Join-Path $OutDir 'scope-default.jsonl') (Join-Path $OutDir 'notes.jsonl') $inbox
$p = ($pushInfo -join '') | ConvertFrom-Json
$memoryPushed = [int]$p.pushed

if ($memoryPushed -gt 0) {
  Copy-Item (Join-Path $OutDir 'scope-default.jsonl') (Join-Path $OutDir 'scope-before-push.jsonl') -Force
  & $Adb -s $serial push $inbox /data/local/tmp/phone-inbox.jsonl 2>$null | Out-Null
  & $Adb -s $serial push (Join-Path $Root 'tools\phone-append-memories.sh') /data/local/tmp/phone-append-memories.sh 2>$null | Out-Null
  & $Adb -s $serial shell chmod 755 /data/local/tmp/phone-append-memories.sh 2>$null | Out-Null
  & $Adb -s $serial shell run-as dsh.mobile sh /data/local/tmp/phone-append-memories.sh 2>$null | Out-Null
  curl.exe -s --max-time 8 --noproxy '*' -X POST 'http://127.0.0.1:18798/phone/restart-node' 2>$null | Out-Null
  Start-Sleep -Seconds 20
}

# ---- role cards: conflict-aware two-way ------------------------------------------------------------------------
$phoneRole = Join-Path $OutDir 'role-cards-phone.md'
$pcHash = if (Test-Path $RoleCards) { (Get-FileHash $RoleCards -Algorithm SHA256).Hash.ToLower() } else { '' }
$phoneHash = if (Test-Path $phoneRole) { (Get-FileHash $phoneRole -Algorithm SHA256).Hash.ToLower() } else { '' }
$state = @{}
if (Test-Path $StatePath) { try { $state = Get-Content $StatePath -Raw | ConvertFrom-Json } catch { $state = @{} } }

$roleState = 'unchanged'
$pcChanged = $pcHash -and $pcHash -ne $state.pcRoleHash
$phoneChanged = $phoneHash -and $phoneHash -ne $state.phoneRoleHash
if ($pcHash -and $phoneHash -and $pcHash -eq $phoneHash) {
  $roleState = 'unchanged'
} elseif ($pcChanged -and $phoneChanged) {
  $roleState = 'conflict'
  Copy-Item $phoneRole (Join-Path $OutDir 'role-cards-phone-conflict.md') -Force
} elseif ($pcChanged) {
  & $Adb -s $serial push $RoleCards /data/local/tmp/role-cards.md 2>$null | Out-Null
  & $Adb -s $serial push (Join-Path $Root 'tools\phone-copy-role.sh') /data/local/tmp/phone-copy-role.sh 2>$null | Out-Null
  & $Adb -s $serial shell chmod 755 /data/local/tmp/phone-copy-role.sh 2>$null | Out-Null
  & $Adb -s $serial shell run-as dsh.mobile sh /data/local/tmp/phone-copy-role.sh 2>$null | Out-Null
  $phoneHash = $pcHash
  $roleState = 'pushed'
} elseif ($phoneChanged) {
  Copy-Item $phoneRole (Join-Path $OutDir 'role-cards-phone-latest.md') -Force
  $roleState = 'phone-edited'
}
$newState = [ordered]@{
  pcRoleHash = $pcHash
  phoneRoleHash = $phoneHash
  updatedAt = (Get-Date).ToString('o')
}
$newState | ConvertTo-Json | Set-Content -Path $StatePath -Encoding UTF8

Write-Log ([ordered]@{
  at = (Get-Date).ToString('o')
  ok = $true
  serial = $serial
  pulled = $pulled
  notesAdded = $notesAdded
  scopeAdded = $scopeAdded
  memoryPushed = $memoryPushed
  roleCards = $roleState
  snapshot = $OutDir
})
Write-Output ('OK serial=' + $serial + ' phoneToPc=' + ($notesAdded + $scopeAdded) + ' pcToPhone=' + $memoryPushed + ' roleCards=' + $roleState)
exit 0
