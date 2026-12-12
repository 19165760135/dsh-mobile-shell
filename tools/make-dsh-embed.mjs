/** make-dsh-embed.mjs -- build the payload that goes into the phone shell, reproducibly.
 *
 *  This is the whole recipe in one script, so it can be rebuilt and re-verified instead of hand-assembled:
 *    1. walk the host's dependency closure over the EXTRACTED payload (535 packages measured),
 *    2. copy each package dir AS-IS (including any nested node_modules) so resolution keeps working,
 *    3. substitute the platform shim for node-addon-require-builtin's native entry,
 *    4. VERIFY the three packages that closed the six inactive entries, and every declared dependency of theirs,
 *    5. write a manifest with counts, sizes and a per-package hash, plus a note explaining the shim and its
 *       trade-off -- the note travels with the artifact.
 *
 *  Output is bounded on purpose (counts, a few names, sizes) -- a full listing of 6000 paths flooded a context
 *  once already.
 */
import cp from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const PAYLOAD = path.join(ROOT, 'vendor', 'dsh-payload')
const HOST = path.join(PAYLOAD, 'node_modules', '@deepseek-ai', 'dsh')
const OUT = path.join(ROOT, 'build', 'dsh-embed')
const SHIM = path.join(ROOT, 'shell', 'app', 'src', 'main', 'assets', 'dsh-shim', 'require-builtin-shim.cjs')
// The three packages that closed the six inactive entries, plus deps they declare (verified below).
const REQUIRED = [
  '@deepseek-ai/dsh-agent-preset',
  '@deepseek-ai/dsh-skill-office',
  'fflate',
  '@deepseek-ai/schemastery',
  'yaml',
]
const DATES = { kept: 0, shimmed: 0 }

const readJson = (p) => { try { return JSON.parse(fs.readFileSync(p, 'utf8')) } catch { return null } }
const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex')

function dirSize(dir) {
  let bytes = 0
  let files = 0
  const walk = (d) => {
    let es = []
    try { es = fs.readdirSync(d, { withFileTypes: true }) } catch { return }
    for (const e of es) {
      const p = path.join(d, e.name)
      if (e.isDirectory()) walk(p)
      else { try { bytes += fs.statSync(p).size; files += 1 } catch { } }
    }
  }
  walk(dir)
  return { bytes, files }
}

/* ---------------------------------------------------------------- 1) closure walk over the payload */
const seen = new Set()
const resolved = [] // { name, fromDir (absolute source), target (relative under node_modules) }
function pkgDir(name, fromDir) {
  const direct = path.join(fromDir, 'node_modules', name)
  if (fs.existsSync(path.join(direct, 'package.json'))) return { dir: direct, nested: true }
  const top = path.join(PAYLOAD, 'node_modules', name)
  if (fs.existsSync(path.join(top, 'package.json'))) return { dir: top, nested: false }
  return null
}
function visit(dir, name, targetRel) {
  if (seen.has(name)) return
  seen.add(name)
  const j = readJson(path.join(dir, 'package.json'))
  resolved.push({ name, dir, targetRel })
  // dependencies alone are NOT enough: measured failure was
  //   Cannot find package '@deepseek-ai/cordis-plugin-group' imported from dsh-app-boot at runtime
  // and that package appears in no `dependencies` list of the walk that missed it -- it is a peer/optional.
  // The boot is the arbiter, so the walk follows every dependency-ish field.
  const depNames = [...new Set([
    ...Object.keys((j && j.dependencies) ?? {}),
    ...Object.keys((j && j.peerDependencies) ?? {}),
    ...Object.keys((j && j.optionalDependencies) ?? {}),
  ])]
  for (const d of depNames) {
    const got = pkgDir(d, dir)
    if (got) visit(got.dir, d, path.join('node_modules', d))
    else console.log('  note: dependency-ish field names a package not present in the payload: ' + d)
  }
}
if (!fs.existsSync(path.join(HOST, 'package.json'))) { console.log('FATAL: host package not found at ' + HOST); process.exit(2) }
visit(HOST, '@deepseek-ai/dsh', path.join('node_modules', '@deepseek-ai', 'dsh'))

console.log('== 1) closure ==')
console.log('  packages resolved: ' + resolved.length)

/* ---------------------------------------------------------------- 2) materialise */
// Measured failure mode: EPERM on this exact line, because a leftover DSH host boot had its cwd here (my own
// earlier test process). Say so plainly instead of leaving a raw node stack.
try {
  fs.rmSync(OUT, { recursive: true, force: true })
} catch (e) {
  console.log('cannot clear ' + OUT)
  console.log('  ' + (e.code ?? 'ERR') + ' ' + e.message)
  console.log('  something holds this directory. Measured cause: a leftover DSH host boot (its cwd is here).')
  console.log('  find it with:  Get-CimInstance Win32_Process -Filter "Name=\'node.exe\'" | ? { $_.CommandLine -match \'dsh-embed\' }')
  process.exit(5)
}
fs.mkdirSync(OUT, { recursive: true })
let copiedBytes = 0
let copiedFiles = 0
for (const r of resolved) {
  const dst = path.join(OUT, r.targetRel)
  fs.mkdirSync(path.dirname(dst), { recursive: true })
  if (fs.existsSync(dst)) continue
  // A plain recursive copy that keeps nested node_modules intact.
  fs.cpSync(r.dir, dst, { recursive: true })
  const sz = dirSize(dst)
  copiedBytes += sz.bytes
  copiedFiles += sz.files
}
console.log('  copied: ' + copiedFiles + ' files, ' + (copiedBytes / 1048576).toFixed(1) + ' MB')

/* ---------------------------------------------------------------- 3) the shim */
const addonDir = path.join(OUT, 'node_modules', 'node-addon-require-builtin')
if (fs.existsSync(addonDir)) {
  const entry = path.join(addonDir, 'lib', 'index.js')
  fs.mkdirSync(path.dirname(entry), { recursive: true })
  if (fs.existsSync(entry)) fs.copyFileSync(entry, path.join(addonDir, 'lib', 'index.js.orig-native'))
  fs.copyFileSync(SHIM, entry)
  DATES.shimmed += 1
  console.log('== 2) shim ==')
  console.log('  installed ' + SHIM.replace(ROOT, '') + ' over ' + entry.replace(OUT, '(embed)'))
  console.log('  the real native entry is kept beside it as lib/index.js.orig-native')
} else {
  console.log('== 2) shim ==')
  console.log('  WARNING: node-addon-require-builtin is NOT in the closure; the host will fail on this platform')
}

/* ---------------------------------------------------------------- 4) verify the packages that closed the 6 entries */
console.log('== 3) verification ==')
let bad = 0
for (const n of REQUIRED) {
  const p = path.join(OUT, 'node_modules', n)
  const ok = fs.existsSync(path.join(p, 'package.json'))
  if (!ok) bad += 1
  const sz = ok ? dirSize(p) : { bytes: 0, files: 0 }
  console.log('  ' + (ok ? 'OK  ' : 'MISS') + ' ' + n.padEnd(32) + (sz.bytes / 1048576).toFixed(2) + ' MB (' + sz.files + ' files)')
}
// Every declared dependency of the host and of the required packages must be present, or the boot will warn.
const manifestJ = { embed: {}, shim: {}, required: REQUIRED, verification: { missing: bad } }
let unresolved = 0
for (const r of resolved) {
  const j = readJson(path.join(OUT, r.targetRel, 'package.json'))
  for (const d of Object.keys((j && j.dependencies) ?? {})) {
    if (!fs.existsSync(path.join(OUT, 'node_modules', d, 'package.json'))) {
      unresolved += 1
      if (unresolved <= 8) console.log('  UNRESOLVED dependency: ' + r.name + ' -> ' + d)
    }
  }
}
console.log('  unresolved dependencies at the top level: ' + unresolved)

/* ---------------------------------------------------------------- 5) manifest + the note that travels with it */
const pkgHashes = {}
for (const r of resolved) {
  const j = readJson(path.join(OUT, r.targetRel, 'package.json'))
  if (j) pkgHashes[j.name] = sha256(JSON.stringify(j.dependencies ?? {})) + ':' + (j.version ?? '?')
}
const total = dirSize(OUT)
// No wall-clock value may travel INSIDE the shipped zip. Measured the hard way: a manifest carrying
// `at: new Date().toISOString()` made two from-scratch builds differ by exactly one APK entry
// (assets/dsh-embed.zip, same byte length 60960640, different bytes) -- an ISO stamp has constant length, so
// the size stayed identical and only the content moved. This is the same lesson as
// "a manifest containing a timestamp is not an identity", now shipping inside the artifact instead of
// documenting it: the timestamp goes OUTSIDE the zip, and the manifest carries a derived identity instead.
/* ---------------------------------------------------------------- 5) the phone profile travels with the embed */
// The phone has no package manager, so the profile is authored here and shipped: a bundles list plus the
// phone-tools bundle in node_modules. Measured on the PC: booting with --from-default-profile REGENERATES the
// profile's package.json and silently drops a hand-written bundles list, so the shell boots WITHOUT that flag
// and this directory is the profile.
// The bundle sources that the phone profile carries are listed in LOCAL_BUNDLES above.
const PROFILE_SRC = path.join(ROOT, 'shell', 'app', 'src', 'main', 'assets', 'phone-tools')
const PROFILE_OUT = path.join(OUT, 'phone-profile')
const PROFILE_NAME = 'mobile'
// Every local bundle the phone profile carries. Adding a bundle here is the whole change needed for it to ship:
// node_modules gets the package, the bundles list gets its name, and the loader applies its cordis.patch.yml.
const LOCAL_BUNDLES = [
  { dir: 'phone-tools', pkg: '@local/dsh-phone-tools' },
  { dir: 'dsh-plan', pkg: '@local/dsh-plan' },
  { dir: 'mobile-settings', pkg: '@local/dsh-mobile-settings' },
  { dir: 'dsh-router', pkg: '@local/dsh-router' },
  { dir: 'dsh-persona', pkg: '@local/dsh-persona' },
  { dir: 'dsh-memory', pkg: '@local/dsh-memory' },
]
for (const b of LOCAL_BUNDLES) {
  const from = path.join(ROOT, 'shell', 'app', 'src', 'main', 'assets', b.dir)
  const to = path.join(PROFILE_OUT, 'node_modules', ...b.pkg.split('/'))
  if (!fs.existsSync(from)) { console.log('  WARNING: bundle source missing: ' + from); continue }
  fs.mkdirSync(to, { recursive: true })
  fs.cpSync(from, to, { recursive: true })
}
// Prune packages that are for a platform this shell will never run on.
//
// Measured: the installed tree carried node-addon-require-builtin-win32-x64-msvc, @deepseek-ai/dsh-win32-process,
// @img/sharp-win32-x64 and @vscode/ripgrep-win32-x64 -- four Windows-only payloads on an Android arm64 phone. One of
// them matters beyond dead weight: @img/sharp-win32-x64 is "Apache-2.0 AND LGPL-3.0-or-later", so shipping it for no
// reason also carries a copyleft obligation. The rule below is derived from the target platform (Android arm64), not
// from a hand list: a package whose name names another platform goes, and anything that turns out to be needed shows
// up immediately as a failed boot in the acceptance run.
const TARGET_PLATFORM_TOKENS = ['android', 'linux-arm64', 'linux-arm']
const FOREIGN_PLATFORM = /(^|[-_/])(win32|win64|darwin|linux-x64|linux-arm64|linux-arm|linux-ia32|freebsd|openbsd|sunos)([-_/]|$)/i
// A name is not a usage. Measured 2026-12-09: pruning @deepseek-ai/dsh-win32-process left dsh-subprocess-local unable to
// import it (a plain top-level import, no platform branch), so the subprocess service failed, the shell service never
// started, and EVERY session on the phone failed with
//   agent-preset/invalid: tool-bash ... waiting for shell ... waiting for subprocess
// The boot itself looked fine, which is why this survived a full day of testing: the damage only showed at the first
// session. Any package listed here ships no matter how foreign its name looks.
const KEEP_DESPITE_PLATFORM = new Set(['@deepseek-ai/dsh-win32-process'])
const keepDespite = (scope, name) => KEEP_DESPITE_PLATFORM.has(scope + '/' + name)
const pruned = []
{
  const nmRoot = path.join(OUT, 'node_modules')
  const walk = (dir, depth) => {
    if (depth > 4 || !fs.existsSync(dir)) return
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const full = path.join(dir, entry.name)
      if (entry.name.startsWith('@')) { walk(full, depth); continue }
      const name = entry.name
      const isPlatformPkg = FOREIGN_PLATFORM.test(name)
      const isTarget = TARGET_PLATFORM_TOKENS.some((t) => name.toLowerCase().includes(t))
      if (isPlatformPkg && !isTarget) {
        pruned.push(path.relative(nmRoot, full))
        fs.rmSync(full, { recursive: true, force: true })
        continue
      }
      walk(path.join(full, 'node_modules'), depth + 1)
    }
  }
  for (const entry of fs.readdirSync(nmRoot, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    if (entry.name.startsWith('@')) {
      for (const sub of fs.readdirSync(path.join(nmRoot, entry.name), { withFileTypes: true })) {
        if (!sub.isDirectory()) continue
        const full = path.join(nmRoot, entry.name, sub.name)
        const name = sub.name
        if (FOREIGN_PLATFORM.test(name) && !TARGET_PLATFORM_TOKENS.some((t) => name.toLowerCase().includes(t)) && !keepDespite(entry.name, name)) {
          pruned.push(path.relative(nmRoot, full))
          fs.rmSync(full, { recursive: true, force: true })
          continue
        }
        walk(path.join(full, 'node_modules'), 1)
      }
      continue
    }
    if (FOREIGN_PLATFORM.test(entry.name) && !TARGET_PLATFORM_TOKENS.some((t) => entry.name.toLowerCase().includes(t))) {
      const full = path.join(nmRoot, entry.name)
      pruned.push(entry.name)
      fs.rmSync(full, { recursive: true, force: true })
      continue
    }
    walk(path.join(nmRoot, entry.name, 'node_modules'), 1)
  }
}
console.log('  pruned ' + pruned.length + ' foreign-platform package(s)' + (pruned.length ? ': ' + pruned.join(', ') : ''))

const profileJson = {
  name: 'dsh-profile-' + PROFILE_NAME,
  private: true,
  dependencies: Object.fromEntries(LOCAL_BUNDLES.map((b) => [b.pkg, 'file:node_modules/' + b.pkg])),
  dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', ...LOCAL_BUNDLES.map((b) => b.pkg)] } },
}
// Written by node, which emits plain UTF-8: PowerShell's `Set-Content -Encoding utf8` writes a BOM, and DSH's
// strict JSON.parse rejects it (SyntaxError: Unexpected token '').
fs.writeFileSync(path.join(PROFILE_OUT, 'package.json'), JSON.stringify(profileJson, null, 2) + '\n', 'utf8')

// The phone profile's disabled rows come from ONE file (`phone-profile-policy.json`). Before this, the list lived
// in three places -- this generator, tools/shell-tests.mjs and the docs -- and they drifted: the terminal was
// deliberately re-enabled on 2026-12-09 while the gate still demanded it disabled. One source, three readers.
const policyPath = path.join(ROOT, 'phone-profile-policy.json')
const policy = JSON.parse(fs.readFileSync(policyPath, 'utf8'))
const disabledRows = policy.rows.filter((r) => r.disabled === true)
// Config-only rows (not disables) also come from the same policy file, so the gate can account for every patch id.
const configRows = Array.isArray(policy.configRows) ? policy.configRows : []
const profilePatch = [
  '# Rows this phone profile turns off, with the reason next to each one.',
  '# Generated by tools/make-dsh-embed.mjs from phone-profile-policy.json -- edit that file, not this one.',
  '',
  ...disabledRows.flatMap((r) => [
    '- id: ' + r.id,
    '  # ' + r.reason + ' (since ' + r.since + ')',
    '  disabled: true',
    '',
  ]),
  ...configRows.flatMap((r) => [
    '- id: ' + r.id,
    '  # ' + (r.reason ?? 'config row'),
    '  config:',
    ...Object.entries(r.config ?? {}).map(([k, v]) => '    ' + k + ': ' + v),
    '',
  ]),
].join('\n')
fs.writeFileSync(path.join(PROFILE_OUT, 'cordis.patch.yml'), profilePatch, 'utf8')
fs.writeFileSync(path.join(PROFILE_OUT, 'policy.json'), JSON.stringify(policy, null, 2) + '\n', 'utf8')
console.log('  profile patch: ' + disabledRows.length + ' row(s) disabled (from phone-profile-policy.json)')
const profileFiles = dirSize(PROFILE_OUT)
console.log('== 4) phone profile ==')
console.log('  ' + PROFILE_OUT.replace(OUT, '(embed)') + '   ' + profileFiles.files + ' files, ' + profileFiles.bytes + ' bytes')
console.log('  bundles: ' + profileJson.dsh.profile.bundles.join(', '))

const manifest = {
  identity: sha256(Buffer.from(JSON.stringify(pkgHashes))),   // derived from the payload, not from the clock
  source: PAYLOAD,
  packages: resolved.length,
  files: total.files,
  bytes: total.bytes,
  shim: { file: SHIM.replace(ROOT, ''), replaces: 'node-addon-require-builtin/lib/index.js', requires: 'node --expose-internals' },
  requiredPresent: bad === 0,
  unresolvedTopLevelDeps: unresolved,
  packageFingerprints: pkgHashes,
}
fs.writeFileSync(path.join(OUT, 'EMBED-MANIFEST.json'), JSON.stringify(manifest, null, 2), 'utf8')
// The wall-clock record lives BESIDE the embed (build/dsh-embed-at.txt), outside anything that gets packed.
fs.writeFileSync(path.join(ROOT, 'build', 'dsh-embed-at.txt'),
  'built ' + new Date().toISOString() + ' from ' + PAYLOAD + '\nidentity ' + manifest.identity + '\n', 'utf8')
// EMBED-README.md is a MIRROR of the repository's authoritative doc, COPIED rather than re-typed here.
// Measured: the inline copy that used to sit at this spot said "the three packages" while six ship, and told people
// to start a laid-down profile with --from-default-profile web -- which regenerates the profile and silently drops
// the hand-written bundle list. Two drifts in one file, and the file only existed inside the gitignored build dir,
// so nothing could catch either. One author: the embedding and shim design note (P2).
const authoritativeReadme = path.join(ROOT, 'P2-嵌入与垫片.md')
if (!fs.existsSync(authoritativeReadme)) {
  console.error('FATAL: the authoritative embed doc is missing: ' + authoritativeReadme)
  process.exit(1)
}
fs.writeFileSync(path.join(OUT, 'EMBED-README.md'),
  '> MIRROR of the repository doc `P2-嵌入与垫片.md`, copied by tools/make-dsh-embed.mjs. Edit that one, not this.\n\n' +
  fs.readFileSync(authoritativeReadme, 'utf8'), 'utf8')

console.log('== 5) result ==')
console.log('  embed at ' + OUT.replace(ROOT, '') + '   ' + (total.bytes / 1048576).toFixed(1) + ' MB, ' + total.files + ' files, ' + resolved.length + ' packages')
if (bad > 0) {
  console.log('  VERDICT: FAIL -- one or more of the packages that closed the six inactive entries is missing')
  process.exit(1)
}
// Unresolved top-level deps are REPORTED, not fatal. Measured: the source payload boots clean while listing
// 36 of these -- tslib, koffi (a native FFI lib, lazily loaded), fast-deep-equal, libreoffice-kit,
// sherpa-onnx-node -- so "unresolved" here means optional/lazy, and failing on them would fail a working build.
// The arbiter is the boot: it must print only the `dsh web:` line, with no `did not activate` warning.
console.log('  unresolved top-level deps: ' + unresolved + '  (reported as information; the BOOT is the arbiter)')
console.log('  VERDICT: built -- now boot it and require exactly one output line, with no activation warning')
process.exit(0)
