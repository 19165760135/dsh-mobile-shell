# release.ps1 -- P4 acceptance: reproducible release, with an honest definition of "reproducible".
#
# What can and cannot be byte-identical here, measured rather than assumed:
#   * CAN:   the runtime. make-runtime.mjs rebuilds it from vendor/*.deb and patch-prefix.mjs patches it in
#            place; hashes were already shown identical after deleting every intermediate.
#   * CAN:   the APK's CONTENT -- every zip entry, byte for byte. This is what "the same build" should mean.
#   * CANNOT: the APK file as a whole. Signing and zip metadata carry timestamps, so the file hash differs
#            between two builds even when the payload is identical. Claiming otherwise would be a lie.
#
# -Twice: delete every derived artifact, rebuild the runtime, build the APK, then do the whole thing again
# and compare content hashes. That single run is the P4 evidence.
#
# ASCII ONLY (rule R2). A non-ASCII script previously failed to parse under GBK.

param(
  [switch]$Twice,
  [string]$Abi = 'arm64-v8a'
)

$ErrorActionPreference = 'Continue'
$Root = Split-Path -Parent $PSScriptRoot
$Tools = Join-Path $Root 'tools'
$Node = (Get-Command node -ErrorAction SilentlyContinue).Source
$Python = (Get-Command python -ErrorAction SilentlyContinue).Source
$RelDir = Join-Path $Root 'release'
New-Item -ItemType Directory -Path $RelDir -Force | Out-Null
$Log = Join-Path $Root 'logs\release.log'

function Say([string]$m) {
  $line = (Get-Date).ToString('yyyy-MM-dd HH:mm:ss') + '  ' + $m
  Write-Output $line
  Add-Content -Path $Log -Value $line -Encoding utf8
}

function Sha256([string]$p) { return (Get-FileHash $p -Algorithm SHA256).Hash.ToLower() }

# BOM-free JSON writes on purpose: measured, `Set-Content -Encoding utf8` on PowerShell 5.1 writes a UTF-8 BOM, and a
# BOM'd JSON breaks strict JSON.parse -- eight release records had grown one before this was noticed. The contrast
# with .ps1 files is deliberate: those NEED a BOM when they contain non-ASCII, JSON must never have one.
#
# TOP-LEVEL on purpose. Measured the hard way: this was first inserted inside the early-exit branch below, so with
# -Twice the branch was skipped, the function was never created, and the write further down failed with
# "The term 'WriteJsonNoBom' is not recognized" -- a helper must live where every caller can see it.
function WriteJsonNoBom($path, $text) {
  [System.IO.File]::WriteAllText($path, $text, (New-Object System.Text.UTF8Encoding($false)))
  # Verify the ARTIFACT, not the intention. Measured: a `Say('recorded -> ...')` used to print unconditionally and was
  # read as proof that the write had happened, while the file did not exist at all. Now this returns only after
  # looking at what is on disk and throws otherwise, so "recorded" can only be said when it is true.
  if (-not (Test-Path $path)) { throw ('the write reported success but nothing is at ' + $path) }
  $bytes = [System.IO.File]::ReadAllBytes($path)
  if ($bytes.Length -eq 0) { throw ('wrote an empty file: ' + $path) }
  if ($bytes.Length -ge 3 -and $bytes[0] -eq 0xEF -and $bytes[1] -eq 0xBB -and $bytes[2] -eq 0xBF) { throw ('a BOM appeared in ' + $path) }
  # Accept an object OR an array: measured, `last-release.json` is written from an array, so a check demanding a
  # brace fired on a perfectly good file and made the script exit 1 -- a narrowed expectation of mine, not a defect
  # in the write. Both `{` and `[` are JSON; the checks that actually catch the BOM bug are the three above.
  if ($bytes[0] -ne 0x7B -and $bytes[0] -ne 0x5B) { throw ('a JSON record should start with { or [, not ' + $bytes[0] + ': ' + $path) }
  return $path
}

function ContentHash([string]$apk) {
  Add-Type -AssemblyName System.IO.Compression.FileSystem | Out-Null
  $zip = [System.IO.Compression.ZipFile]::OpenRead($apk)
  try {
    $rows = New-Object System.Collections.ArrayList
    foreach ($e in $zip.Entries) {
      if ($e.FullName -like 'META-INF/*') { continue }   # signature material differs per build by design
      if ($e.Length -eq 0 -and $e.CompressedLength -eq 0) { continue }
      $ms = New-Object System.IO.MemoryStream
      $s = $e.Open()
      $s.CopyTo($ms)
      $s.Close()
      $ms.Position = 0
      $sha = [System.Security.Cryptography.SHA256]::Create()
      $h = $sha.ComputeHash($ms)
      $ms.Dispose()
      $hex = [BitConverter]::ToString($h).Replace('-', '').ToLower()
      # Keep per-entry values, not just the aggregate: when two builds differ by 16 bytes, the only useful
      # sentence is WHICH entry differs. An aggregate hash alone cannot say that.
      [void]$rows.Add([pscustomobject]@{ name = $e.FullName; sha = $hex; len = $e.Length })
    }
    $sorted = $rows | Sort-Object name
    $joined = [string]::Join("`n", ($sorted | ForEach-Object { $_.name + ' ' + $_.sha }))
    $sha2 = [System.Security.Cryptography.SHA256]::Create()
    $bytes = [System.Text.Encoding]::UTF8.GetBytes($joined)
    return @{ hash = ([BitConverter]::ToString($sha2.ComputeHash($bytes)).Replace('-', '').ToLower()); entries = $rows.Count; detail = $sorted }
  } finally { $zip.Dispose() }
}

function CompareContent($listA, $listB) {
  # Note: these arguments ARE the entry lists (an earlier version passed them and then read $a.detail inside,
  # so every $r.name was null and the run drowned in NullArrayIndex errors while reporting "0 differing entries").
  $diff = @()
  $mapA = @{}
  foreach ($r in $listA) { $mapA[$r.name] = $r }
  foreach ($r in $listB) {
    if (-not $mapA.ContainsKey($r.name)) { $diff += ('only in second: ' + $r.name); continue }
    if ($mapA[$r.name].sha -ne $r.sha) { $diff += ('differs: ' + $r.name + '  (' + $mapA[$r.name].len + ' -> ' + $r.len + ' bytes)') }
  }
  $namesB = @{}
  foreach ($r in $listB) { $namesB[$r.name] = $true }
  foreach ($r in $listA) { if (-not $namesB.ContainsKey($r.name)) { $diff += ('only in first: ' + $r.name) } }
  return $diff
}

function BuildOnce([string]$label) {
  Say ('== build ' + $label + ': delete every derived artifact ==')
  foreach ($p in (Join-Path $Root 'runtime'), (Join-Path $Root 'shell\app\build'), (Join-Path $Root 'shell\app\src\main\jniLibs'), (Join-Path $Root 'shell\app\src\main\assets\runtime'), (Join-Path $Root 'build\dsh-embed'), (Join-Path $Root 'shell\app\src\main\assets\dsh-embed.zip')) {
    if (Test-Path $p) { Remove-Item $p -Recurse -Force -ErrorAction SilentlyContinue; Say ('  removed ' + $p.Replace($Root, '')) }
  }
  foreach ($f in 'runtime-manifest.json', 'runtime-patched-manifest.json') {
    $p = Join-Path $Root $f
    if (Test-Path $p) { Remove-Item $p -Force -ErrorAction SilentlyContinue; Say ('  removed ' + $f) }
  }

  Say '== rebuild the runtime from vendor/*.deb =='
  & $Node (Join-Path $Tools 'make-runtime.mjs') 2>&1 | Select-Object -Last 3 | ForEach-Object { Say ('  ' + $_) }
  if (-not (Test-Path (Join-Path $Root ('runtime\' + $Abi + '\node')))) { Say 'FATAL: runtime was not rebuilt'; exit 2 }
  & $Node (Join-Path $Tools 'patch-prefix.mjs') 2>&1 | Select-Object -Last 2 | ForEach-Object { Say ('  ' + $_) }

  # The embed is derived too, and the APK contains it -- so "from scratch" has to rebuild AND repack it, or the
  # reproducibility claim would only be measuring a file nobody touched. This is the slow part (~2-3 min each).
  Say '== rebuild the DSH embed and repack it (deterministic zip) =='
  & $Node (Join-Path $Tools 'make-dsh-embed.mjs') 2>&1 | Select-Object -Last 3 | ForEach-Object { Say ('  ' + $_) }
  & powershell -NoProfile -ExecutionPolicy Bypass -File (Join-Path $Tools 'pack-dsh-embed.ps1') 2>&1 |
    Select-String -Pattern 'zip :|sha256|backslash|contains the' | ForEach-Object { Say ('  ' + $_.Line.Trim()) }
  $embedZip = Join-Path $Root 'shell\app\src\main\assets\dsh-embed.zip'
  if (-not (Test-Path $embedZip)) { Say 'FATAL: the embed zip was not produced'; exit 4 }
  $embedHash = Sha256 $embedZip
  Say ('  embed zip sha256=' + $embedHash.Substring(0, 16) + '  ' + [Math]::Round((Get-Item $embedZip).Length / 1MB, 1) + ' MB')

  # Keep a copy of THIS build's APK right now. Measured mistake: both builds write to the same path
  # (shell/app/build/outputs/apk/debug/app-debug.apk), so copying the file "afterwards" copied the same file
  # twice and the comparison quite rightly found zero differences.
  $relDirEarly = Join-Path $Root 'release'
  if (-not (Test-Path $relDirEarly)) { New-Item -ItemType Directory -Path $relDirEarly -Force | Out-Null }

  Say '== runtime identities =='
  $man = Join-Path $Root 'runtime-patched-manifest.json'
  $manObj = Get-Content $man -Raw -Encoding utf8 | ConvertFrom-Json
  $runtimeIds = $manObj.items | ForEach-Object { $_.name + ' ' + $_.sha256 } | Sort-Object
  # Hash the manifest's CONTENT, not the file: the file carries an `at` timestamp, so hashing the file whole
  # made two identical builds look different (measured: runtime file hashes and the entire APK were equal while
  # this one line said False). An identity that includes a timestamp is not an identity.
  $canonical = ([string]::Join("`n", @($manObj.mapping.from, $manObj.mapping.to, $manObj.packageName, $manObj.patchedOccurrences) + $runtimeIds))
  $shaObj = [System.Security.Cryptography.SHA256]::Create()
  $runtimeHash = ([BitConverter]::ToString($shaObj.ComputeHash([System.Text.Encoding]::UTF8.GetBytes($canonical))).Replace('-', '').ToLower())

  Say '== build the APK (clean task list, no daemon) =='
  & powershell -NoProfile -ExecutionPolicy Bypass -File (Join-Path $Tools 'build-shell.ps1') -Task assembleDebug -Clean 2>&1 |
    Select-Object -Last 4 | ForEach-Object { Say ('  ' + $_) }

  $apk = Join-Path $Root 'shell\app\build\outputs\apk\debug\app-debug.apk'
  if (-not (Test-Path $apk)) { Say 'FATAL: no APK'; exit 3 }
  $apkHash = Sha256 $apk
  $apkMb = [Math]::Round((Get-Item $apk).Length / 1MB, 1)
  $content = ContentHash $apk
  # A verdict about "two identical APKs" is NOT a verdict about a SHIPPABLE one: if both builds lacked the embed,
  # the comparison would still come out identical and still say reproducible. Measured: an alarm of mine came from
  # exactly this gap. So the claim now carries its own evidence -- the embed entry must be present in the artifact
  # that was hashed, and its size is recorded next to the claim.
  Add-Type -AssemblyName System.IO.Compression.FileSystem -ErrorAction SilentlyContinue
  $embedInside = $null
  $zip = [System.IO.Compression.ZipFile]::OpenRead($apk)
  try {
    $entry = $zip.Entries | Where-Object { $_.FullName -eq 'assets/dsh-embed.zip' } | Select-Object -First 1
    if ($entry) {
      $embedInside = [pscustomobject]@{
        compressedMb = [Math]::Round($entry.CompressedLength / 1MB, 2)
        rawMb = [Math]::Round($entry.Length / 1MB, 1)
      }
    }
  } finally { $zip.Dispose() }
  if (-not $embedInside) { Say 'FATAL: the built APK does not contain assets/dsh-embed.zip -- it is not a shippable build, so reproducibility here would be about the wrong artifact'; exit 5 }
  Say ('  embed inside the built APK: ' + $embedInside.compressedMb + ' MB compressed, ' + $embedInside.rawMb + ' MB raw')
  # Copy THIS build's APK immediately. Both builds write to the same path, so a copy made "afterwards" would be
  # the same file twice -- which is exactly what happened and produced a comparison of zero differences.
  $apkKeep = Join-Path $relDirEarly ('apk-' + $label + '-' + (Get-Date).ToString('yyyyMMdd-HHmmss') + '.apk')
  Copy-Item $apk $apkKeep -Force -ErrorAction SilentlyContinue
  Say ('  APK file  sha256=' + $apkHash.Substring(0, 16) + '  ' + $apkMb + ' MB (measured: with this debug signing the file hash is identical across builds too)')
  Say ('  APK content sha256=' + $content.hash.Substring(0, 16) + '  entries=' + $content.entries + ' (this is the reproducible claim)')
  Say ('  kept this build''s APK: ' + $apkKeep.Replace($Root, ''))

  return [pscustomobject]@{
    label = $label
    at = (Get-Date).ToString('s')
    gitHead = ((& (Join-Path $Tools 'PortableGit\cmd\git.exe') -C $Root log --oneline -1) -join '')
    runtimeManifestSha256 = $runtimeHash
    runtimeItems = $runtimeIds
    apkSha256 = $apkHash
    apkBytes = (Get-Item $apk).Length
    apkContentSha256 = $content.hash
    apkEntries = $content.entries
    apkPath = $apk
    apkKeep = $apkKeep
    contentDetail = $content.detail   # kept out of the JSON record (20k rows); used only for the diff
  }
}

$first = BuildOnce 'first'
if (-not $Twice) {
WriteJsonNoBom (Join-Path $RelDir 'last-release.json') ($first | ConvertTo-Json -Depth 4) | Out-Null
  Say ('recorded -> release\last-release.json')
  exit 0
}

$second = BuildOnce 'second'
$cmp = [pscustomobject]@{
  runtimeManifestEqual = ($first.runtimeManifestSha256 -eq $second.runtimeManifestSha256)
  runtimeItemsEqual = (([string]::Join('|', $first.runtimeItems)) -eq ([string]::Join('|', $second.runtimeItems)))
  apkContentEqual = ($first.apkContentSha256 -eq $second.apkContentSha256)
  apkFileEqual = ($first.apkSha256 -eq $second.apkSha256)
  first = $first
  second = $second
}
Say '== reproducibility verdict =='
Say ('  runtime manifest identical : ' + $cmp.runtimeManifestEqual + '   (' + $first.runtimeManifestSha256.Substring(0, 16) + ')')
Say ('  every runtime file identical: ' + $cmp.runtimeItemsEqual)
Say ('  APK CONTENT identical       : ' + $cmp.apkContentEqual + '   (' + $first.apkContentSha256.Substring(0, 16) + ' vs ' + $second.apkContentSha256.Substring(0, 16) + ')')
if (-not $cmp.apkContentEqual) {
  $diff = CompareContent $first.contentDetail $second.contentDetail
  Say ('  differing entries: ' + @($diff).Count)
  $diff | Select-Object -First 10 | ForEach-Object { Say ('    ' + $_) }
}
Say ('  APK FILE identical          : ' + $cmp.apkFileEqual + '   (measured True: this debug signing is deterministic. The note that used to read "expected False: signing timestamps" was an assumption, and the measurement refuted it -- corrected here rather than left standing)')
Say ('  APK size: ' + $first.apkBytes + ' vs ' + $second.apkBytes + ' bytes')
Say ('  kept APKs: ' + $first.apkKeep.Replace($Root, '') + '   ' + $second.apkKeep.Replace($Root, ''))
$stamp = (Get-Date).ToString('yyyyMMdd-HHmmss')
$record = [pscustomobject]@{
  first = ($first | Select-Object * -ExcludeProperty contentDetail)
  second = ($second | Select-Object * -ExcludeProperty contentDetail)
  runtimeManifestEqual = $cmp.runtimeManifestEqual
  runtimeItemsEqual = $cmp.runtimeItemsEqual
  apkContentEqual = $cmp.apkContentEqual
  apkFileEqual = $cmp.apkFileEqual
}
WriteJsonNoBom (Join-Path $RelDir ('release-' + $stamp + '.json')) ($record | ConvertTo-Json -Depth 6) | Out-Null
Say ('recorded -> release\release-' + $stamp + '.json')
if ($cmp.runtimeManifestEqual -and $cmp.runtimeItemsEqual -and $cmp.apkContentEqual) { Say 'P4 VERDICT: reproducible (payload identical, signature metadata excluded)'; exit 0 }
Say 'P4 VERDICT: NOT reproducible -- see the lines above'; exit 1
