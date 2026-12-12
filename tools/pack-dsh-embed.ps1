# pack-dsh-embed.ps1 -- turn the built embed into ONE compressed asset, and report the numbers.
#
# Why one zip instead of thousands of asset files:
#   * AGP would merge 19979 files into the assets tree on every build; one file keeps the build sane;
#   * the APK stores assets compressed anyway, so a zip buys predictability rather than size;
#   * the shell unpacks it ONCE into its private dir, which is exactly the pattern the other assets already use
#     (runtime/, app/, web/) including the revision marker that makes updates re-copy.
#
# It prints the raw size, the zipped size and the zip's sha256 -- the APK impact should be a measured number,
# not a surprise. ASCII ONLY (R2).

$ErrorActionPreference = 'Continue'
$Root = Split-Path -Parent $PSScriptRoot
$Src = Join-Path $Root 'build\dsh-embed'
$Dest = Join-Path $Root 'shell\app\src\main\assets\dsh-embed.zip'

Write-Output '== 1) pre-flight =='
if (-not (Test-Path (Join-Path $Src 'EMBED-MANIFEST.json')) -and -not (Test-Path (Join-Path $Src 'EMBED-README.md'))) {
  Write-Output '  FATAL: the embed does not look built (no EMBED-MANIFEST.json / EMBED-README.md).'
  Write-Output '  run: node tools/make-dsh-embed.mjs'
  exit 2
}
$files = @(Get-ChildItem $Src -Recurse -File -ErrorAction SilentlyContinue)
$raw = ($files | Measure-Object Length -Sum).Sum
Write-Output ('  source: ' + $Src.Replace($Root, '') + '   ' + $files.Count + ' files, ' + ([Math]::Round($raw / 1MB, 1)) + ' MB')

Write-Output '== 2) zip it (optimal, entry by entry so names use / not \) =='
if (Test-Path $Dest) { Remove-Item $Dest -Force -ErrorAction SilentlyContinue }
Add-Type -AssemblyName System.IO.Compression.FileSystem | Out-Null
# ZipArchiveMode lives in System.IO.Compression, not in ...FileSystem (measured: "Unable to find type
# [System.IO.Compression.ZipArchiveMode]" until this second assembly was loaded).
Add-Type -AssemblyName System.IO.Compression | Out-Null
$sw = [Diagnostics.Stopwatch]::StartNew()
# CreateFromDirectory on .NET Framework stores BACKSLASH separators in entry names (measured: my exact-name
# check then found neither the shim nor the host, and on the phone a backslash path would not create the
# directories at all). Entries are therefore written explicitly with forward slashes.
$zip = [System.IO.Compression.ZipFile]::Open($Dest, [System.IO.Compression.ZipArchiveMode]::Create)
try {
  $i = 0
  # Sort by relative path: entries are then written in a fixed order regardless of what order the filesystem
  # hands them back (directory enumeration order is not a guarantee, and it would show up as "same size,
  # different bytes" in the APK, which is exactly how the timestamp problem above was finally named).
  foreach ($f in ($files | Sort-Object { $_.FullName.ToLower() })) {
    $rel = $f.FullName.Substring($Src.Length + 1).Replace('\', '/')
    $entry = $zip.CreateEntry($rel, [System.IO.Compression.CompressionLevel]::Optimal)
    # Deterministic timestamps. Left alone, ZipArchiveEntry defaults to "now", so packing the same embed twice
    # produced different zips -- and since this zip now rides inside the APK, a non-deterministic archive would
    # quietly break the P4 claim that the payload is byte-identical between two from-scratch builds.
    # 1980-01-01 is the earliest instant the zip format allows; it is the usual reproducible-build choice.
    $entry.LastWriteTime = [System.DateTimeOffset]::new([System.DateTime]::new(1980, 1, 1, 0, 0, 0, [System.DateTimeKind]::Unspecified))
    $es = $entry.Open()
    $fs = [System.IO.File]::OpenRead($f.FullName)
    try { $fs.CopyTo($es) } finally { $fs.Dispose(); $es.Dispose() }
    $i += 1
    if (($i % 5000) -eq 0) { Write-Output ('    ... ' + $i + ' entries') }
  }
} finally { $zip.Dispose() }
$sw.Stop()
$zipLen = (Get-Item $Dest).Length
Write-Output ('  wrote ' + $Dest.Replace($Root, '') + ' in ' + [Math]::Round($sw.Elapsed.TotalSeconds, 1) + 's')
Write-Output ('  zip : ' + ([Math]::Round($zipLen / 1MB, 1)) + ' MB   (' + $files.Count + ' entries)')
Write-Output ('  ratio: ' + [Math]::Round(($zipLen / $raw) * 100, 1) + ' percent of raw')
Write-Output ('  sha256: ' + (Get-FileHash $Dest -Algorithm SHA256).Hash.ToLower())

# The unpack marker the phone compares against. Measured: the shell keyed this on versionCode-lastUpdateTime,
# which changes on EVERY install -- so a rebuilt APK whose embed was byte-identical still re-unpacked all 20020
# files, and on this phone that took 12m25s (4500 entries in the first 2s, the remaining 15500 at ~48ms each).
# A user sees a blank app that long and calls the feature broken. Keying on the embed's own content means
# "re-unpack only when the payload really changed".
$revFile = Join-Path $Root 'shell\app\src\main\assets\dsh-embed-rev.txt'
$sha = (Get-FileHash $Dest -Algorithm SHA256).Hash.ToLower()
[System.IO.File]::WriteAllText($revFile, $sha, (New-Object System.Text.UTF8Encoding($false)))
Write-Output ('  unpack marker: ' + $revFile.Replace($Root, '') + '  = ' + $sha.Substring(0, 16) + '...')

Write-Output '== 3) what this means for the APK =='
Write-Output ('  the APK grows by roughly the zip size (' + ([Math]::Round($zipLen / 1MB, 1)) + ' MB) plus the shell itself;')
Write-Output '  the installed app additionally unpacks it once into its private dir.'

Write-Output '== 4) verify the zip is readable and complete =='
$z = [System.IO.Compression.ZipFile]::OpenRead($Dest)
try {
  $entries = @($z.Entries)
  $missing = 0
  foreach ($e in $entries) { if ($e.Length -eq 0 -and $e.CompressedLength -eq 0) { $missing += 1 } }
  Write-Output ('  entries readable: ' + $entries.Count + '   empty entries: ' + $missing)
  Write-Output '  -- first 6 entry names (they must use / and must start with node_modules or a top-level file) --'
  $entries | Select-Object -First 6 | ForEach-Object { Write-Output ('    ' + $_.FullName) }
  $hasShim = $false
  $hasBin = $false
  $backslash = 0
  foreach ($e in $entries) {
    if ($e.FullName -eq 'node_modules/node-addon-require-builtin/lib/index.js') { $hasShim = $true }
    if ($e.FullName -eq 'node_modules/@deepseek-ai/dsh/lib/bin.js') { $hasBin = $true }
    if ($e.FullName.Contains('\')) { $backslash += 1 }
  }
  Write-Output ('  contains the shim entry: ' + $hasShim + '   contains the host bin.js: ' + $hasBin)
  Write-Output ('  entries with backslash separators: ' + $backslash + $(if ($backslash -eq 0) { '  (good)' } else { '  (BAD: the phone cannot create these paths)' }))
  if ($entries.Count -eq 0 -or -not $hasBin -or $backslash -ne 0) {
    Write-Output '  FATAL: the zip is not shippable (see the counts above).'
    exit 3
  }
} finally { $z.Dispose() }
Write-Output '== done =='
