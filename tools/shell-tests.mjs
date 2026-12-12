/** shell-tests.mjs -- the mobile-shell project's OWN instrument run ("mobile-shell instrument run" v1).
 *
 *  Why it exists: this project lives OUTSIDE the DSH workspace, so the workspace's own instrument run
 *  (tools-selftest.mjs / regress.mjs / mirror parity) never sees it. It therefore needs its own gate.
 *
 *  Design rules borrowed from the workspace discipline (measured there, kept here):
 *    * every check states WHAT it proves, and each one is a real assertion -- no "looks fine".
 *    * failures are loud, with the observed value, so a later reader can re-derive the verdict.
 *    * all child processes run with windowsHide (a console program started from a consoleless parent
 *      gets a NEW console window: that flash is the thing we spent 2026-12-06 chasing).
 *    * the phone test is OPT-IN (-Phone) because it needs a connected device; everything else runs offline.
 *
 *  Usage:  node tools/shell-tests.mjs [-Phone]
 */
import cp from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

const run = (exe, args, opts = {}) => cp.spawnSync(exe, args, { windowsHide: true, encoding: 'utf8', timeout: 900000, ...opts })
const NODE = process.execPath
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const RUNTIME = path.join(ROOT, 'runtime', 'arm64-v8a')
const MANIFEST_RAW = path.join(ROOT, 'runtime-manifest.json')
const MANIFEST_PATCHED = path.join(ROOT, 'runtime-patched-manifest.json')
const OLD_PREFIX = '/data/data/com.termux'

// Unknown switches are refused, not ignored. Measured: with `-TypoNotASwitch` the whole suite ran, printed 33/33 and
// said nothing about the argument -- so a typo of -Phone would have silently skipped the phone section while the
// reader believed it had been requested. A gate must not quietly answer a different question than the one asked.
const KNOWN_SWITCHES = new Set(['-Phone'])
const unknownSwitches = process.argv.slice(2).filter((a) => !KNOWN_SWITCHES.has(a))
if (unknownSwitches.length > 0) {
  console.error('unknown switch(es): ' + unknownSwitches.join(' '))
  console.error('known switches: ' + [...KNOWN_SWITCHES].join(' ') + '   (usage: node tools/shell-tests.mjs [-Phone])')
  process.exit(64)
}

const results = []
function check(name, fn, opts = {}) {
  // Third state, added after the user deferred the front-end build: SKIP with a reason. Neither a fake pass
  // (which hides a real gap) nor a permanent failure (which trains the reader to ignore red).
  if (opts.skip) {
    results.push({ name, ok: true, skipped: true, note: opts.skip })
    return
  }
  try {
    const note = fn()
    results.push({ name, ok: true, note: note ?? '' })
  } catch (e) {
    results.push({ name, ok: false, note: String(e.message ?? e).slice(0, 160) })
  }
}

/** Deferrals are recorded in DEFERRED.md by tag, with who decided and when. */
const DEFERRED = (() => {
  const p = path.join(ROOT, 'DEFERRED.md')
  return fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : ''
})()
const deferredReason = (tag) => {
  if (!DEFERRED.includes('[' + tag + ']')) return null
  const line = DEFERRED.split('\n').find((l) => l.includes('[' + tag + ']')) ?? ''
  return 'SKIP(已延后 ⇒ 见 DEFERRED.md)' + (line ? ' :: ' + line.replace(/^#+\s*/, '').slice(0, 70) : '')
}
const assert = (cond, msg) => { if (!cond) throw new Error(msg) }
const sha256 = (p) => crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex')

/* ---------------------------------------------------------------- 1) runtime present + hashes match */
check('运行时在位：node + 9 件库（数量与清单一致 ✓）', () => {
  assert(fs.existsSync(RUNTIME), 'runtime dir missing: ' + RUNTIME)
  const raw = JSON.parse(fs.readFileSync(MANIFEST_RAW, 'utf8'))
  const want = raw.items.filter((i) => i.ok).map((i) => i.file)
  const have = fs.readdirSync(RUNTIME).filter((n) => !n.endsWith('.json'))
  const missing = want.filter((w) => !have.includes(w))
  assert(missing.length === 0, 'missing from runtime: ' + missing.join(', '))
  assert(have.length === want.length, 'unexpected extras in runtime: ' + have.filter((h) => !want.includes(h)).join(', '))
  return want.length + ' files, ' + (raw.totalBytes / 1048576).toFixed(1) + ' MB'
})

check('补丁已生效：运行时刻里不再残留 com.termux 前缀 ✓', () => {
  let hits = 0
  for (const f of fs.readdirSync(RUNTIME).filter((n) => !n.endsWith('.json'))) {
    const buf = fs.readFileSync(path.join(RUNTIME, f))
    const s = buf.toString('latin1')
    let i = 0
    while ((i = s.indexOf(OLD_PREFIX, i)) !== -1) { hits += 1; i += OLD_PREFIX.length }
  }
  assert(hits === 0, 'com.termux still present ' + hits + ' times: patch-prefix.mjs was not applied')
  return '0 occurrences'
})

check('补丁清单与运行时刻逐件 sha256 一致 ✓', () => {
  const m = JSON.parse(fs.readFileSync(MANIFEST_PATCHED, 'utf8'))
  const bad = []
  for (const it of m.items) {
    const p = path.join(RUNTIME, it.name)
    if (!fs.existsSync(p)) { bad.push(it.name + '(missing)'); continue }
    if (sha256(p) !== it.sha256) bad.push(it.name + '(hash)')
  }
  assert(bad.length === 0, 'manifest mismatch: ' + bad.join(', '))
  return m.items.length + ' files verified'
})

check('补丁是等长替换：每件体积与替换前完全相同 ✓', () => {
  const raw = JSON.parse(fs.readFileSync(MANIFEST_RAW, 'utf8'))
  const patched = JSON.parse(fs.readFileSync(MANIFEST_PATCHED, 'utf8'))
  const bad = []
  for (const it of patched.items) {
    const o = raw.items.find((x) => x.file === it.name)
    if (!o || !o.ok) continue
    if (o.bytes !== it.bytes) bad.push(it.name + ' ' + o.bytes + '->' + it.bytes)
  }
  assert(bad.length === 0, 'size changed (a shift happened): ' + bad.join(', '))
  return patched.items.length + ' sizes equal'
})

import { readRoutes } from './count-bridge-routes.mjs'

/** The NEWEST bridge port in the device log.
 *
 *  `logcat -d` returns every past boot, so taking the FIRST match forwards to a port from an earlier run -- measured
 *  risk: a healthy bridge then answers "Empty reply" for every request, and the cause looks like the bridge, not the
 *  forward. The last line the bridge printed is the one that is alive.
 *
 *  Defined up here rather than beside its uses, because a helper below its own caller is a temporal-dead-zone error:
 *  measured, the check that asserts this behaviour was placed above the definition and threw
 *  "Cannot access 'newestBridgePort' before initialization".
 */
const newestBridgePort = (text) => {
  const hits = [...String(text).matchAll(/phone bridge listening on http:\/\/127\.0\.0\.1:(\d+)/g)]
  return hits.length > 0 ? hits[hits.length - 1][1] : null
}

/* ---------------------------------------------------------------- 2) the tools' own self-tests */
// DISCOVERED, not listed. Measured: this was a hand list of two filenames, so a third tool carrying a --selftest
// would simply never be run -- the blind spot that had by now appeared four times in one night. The scanner reads
// the tools directory, keeps every file that mentions --selftest, and excludes shell-tests.mjs itself because a gate
// cannot prove itself by invoking itself. It also refuses to proceed on fewer than two finds, so a broken scan is
// loud instead of quietly testing nothing.
const selftestTools = (() => {
  const dir = path.join(ROOT, 'tools')
  const found = fs.readdirSync(dir)
    .filter((n) => n.endsWith('.mjs') && n !== 'shell-tests.mjs')
    .filter((n) => fs.readFileSync(path.join(dir, n), 'utf8').includes('--selftest'))
  if (found.length < 2) throw new Error('the selftest scan found only ' + found.length + ' tool(s): ' + found.join(', '))
  return found
})()
for (const tool of selftestTools) {
  check('量具自测：' + tool + ' --selftest ✓（发现式扫描，不是手写名单 ✓）', () => {
    const r = run(NODE, [path.join(ROOT, 'tools', tool), '--selftest'])
    const line = (r.stdout ?? '').trim().split('\n').filter((x) => x.trim() !== '').pop() ?? ''
    assert(r.status === 0, (r.stdout ?? '') + (r.stderr ?? '') || 'exit ' + r.status)
    return line.slice(0, 60)
  })
}

/* ---------------------------------------------------------------- 3) build inputs the shell needs */
check('壳的构建输入：libnode.so 目标与 9 件库都能进包 ✓', () => {
  const node = path.join(RUNTIME, 'node')
  assert(fs.existsSync(node), 'runtime/node missing')
  const libs = fs.readdirSync(RUNTIME).filter((n) => n.endsWith('.so') || n.includes('.so.'))
  assert(libs.length >= 9, 'expected >= 9 libraries, found ' + libs.length)
  // The APK packaging rule: only names matching lib*.so get extracted by Android. libz.so.1 would NOT,
  // which is exactly why the libraries travel as assets and land in the private prefix.
  const notJniNamed = libs.filter((n) => !/^lib[^/]*\.so$/.test(n))
  return 'node ' + (fs.statSync(node).size / 1048576).toFixed(1) + ' MB; ' + libs.length + ' libs (' + notJniNamed.length + ' of them cannot live in jniLibs: ' + notJniNamed.join(',') + ')'
})

check('ADB 在工程项目内可用 ✓（真机验收的前提）', () => {
  const adb = path.join(ROOT, 'vendor', 'platform-tools', 'adb.exe')
  assert(fs.existsSync(adb), 'adb missing at ' + adb)
  const r = run(adb, ['version'])
  const v = ((r.stdout ?? '') + (r.stderr ?? '')).split('\n').find((x) => /Android Debug Bridge/.test(x)) ?? '(no banner)'
  return v.trim()
})

/* P3 modules: each module ships its own assertions, and the project run executes them.
   Deliberately discovered by glob rather than listed by hand -- a hand-written list is one more thing to
   forget when a module is added, and forgetting it would look exactly like a passing suite.
   Measured slip (2026-12-06): the glob only covered assets/app, so a new bundle test placed at
   assets/phone-tools.test.mjs was silently NOT run and the suite still said 16/16 -- exactly the failure this
   comment warns about. It now walks the whole assets tree. */
function findModuleTests(dir, out = []) {
  if (!fs.existsSync(dir)) return out
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name)
    if (e.isDirectory()) findModuleTests(p, out)
    else if (e.name.endsWith('.test.mjs')) out.push(p)
  }
  return out
}
const assetsDir = path.join(ROOT, 'shell', 'app', 'src', 'main', 'assets')
const moduleTests = findModuleTests(assetsDir).sort()
if (moduleTests.length === 0) {
  check('P3 模块自测：至少应有一个 *.test.mjs ✓', () => { throw new Error('no *.test.mjs found under ' + assetsDir) })
}
for (const tf of moduleTests) {
  const shortName = path.relative(assetsDir, tf).replace(/\\/g, '/')
  check('P3 模块自测：' + shortName + ' ✓', () => {
    const r = run(NODE, [tf])
    const last = (r.stdout ?? '').trim().split('\n').filter((x) => x.trim() !== '').pop() ?? ''
    assert(r.status === 0, (r.stdout ?? '') + (r.stderr ?? '') || 'exit ' + r.status)
    return last.trim().slice(0, 60)
  })
}

check('前端资产已就位：assets/web 有 index.html，且 serve-web.mjs 在 ✓（P2 收尾的门槛）', () => {  const web = path.join(ROOT, 'shell', 'app', 'src', 'main', 'assets', 'web')
  const srv = path.join(ROOT, 'shell', 'app', 'src', 'main', 'assets', 'serve-web.mjs')
  assert(fs.existsSync(srv), 'serve-web.mjs missing (the shell would fall back to the acceptance page)')
  if (!fs.existsSync(web)) throw new Error('assets/web missing: run tools/build-frontend.ps1 (pre-builds the MIT front end on the PC)')
  const files = fs.readdirSync(web)
  assert(files.includes('index.html'), 'no index.html in assets/web: ' + files.slice(0, 8).join(','))
  const total = (function size(p) { let s = 0; const w = (d) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const q = path.join(d, e.name); if (e.isDirectory()) w(q); else s += fs.statSync(q).size } }; w(p); return s })(web)
  return files.length + ' top-level, ' + (total / 1048576).toFixed(2) + ' MB'
}, { skip: deferredReason('frontend-dist') })

/* A general guard, added after the same slip happened FOUR times: an .gitignore that forgot a newly
   generated/installed directory, so a blob (or, once, 26,023 small files totalling 254 MB) got committed.
   The first version only checked each file's size, which a directory of many small files sails straight
   through -- so it now also bounds the TOTAL tracked bytes and the tracked file COUNT. The invariant is what
   matters, not the shape of the mistake. */
/* Task 3 from the user (2026-12-07): a shell window occasionally appears on the PC and should stay in the
   background. "supershell" appears nowhere in this project, the workspace or DSH, so the concrete, checkable
   reading is: some process this project starts can open a console window. On Windows that happens when a spawn
   asks for a new window -- Node's child_process without `windowsHide`, or PowerShell's Start-Process without a
   hidden window style. Inherited-console calls (`& exe`, `cmd /c`) do NOT create one, so they are not flagged.
   This gate keeps the invariant instead of relying on remembering it. */
check('没有哪次启动会弹出控制台窗口（spawn 必须 windowsHide / Start-Process 必须隐藏）✓', () => {
  const files = []
  // Only files WE author. The first run of this check flagged tools/node-win/node_modules/npm/... -- a vendored
  // Node distribution, git-ignored and not ours to police. A gate that nags about third-party trees gets
  // switched off, which is worse than not having it.
  const skip = /(^|[\\/])(node_modules|node-win|vendor|build|release|logs)([\\/]|$)/
  const collect = (dir, filter) => {
    if (!fs.existsSync(dir)) return
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name)
      if (skip.test(p)) continue
      if (e.isDirectory()) collect(p, filter)
      else if (filter(e.name)) files.push(p)
    }
  }
  collect(path.join(ROOT, 'tools'), (n) => n.endsWith('.mjs') || n.endsWith('.ps1'))
  collect(path.join(ROOT, 'shell', 'app', 'src', 'main', 'assets'), (n) => n.endsWith('.mjs'))
  const offenders = []
  for (const f of files) {
    const text = fs.readFileSync(f, 'utf8')
    const rel = path.relative(ROOT, f).replace(/\\/g, '/')
    if (f.endsWith('.mjs')) {
      // A spawn call must carry windowsHide in its options.
      const spawns = text.match(/\.(spawn|spawnSync|exec|execSync|execFile|execFileSync)\s*\(/g) ?? []
      if (spawns.length > 0 && !/windowsHide/.test(text)) offenders.push(rel + ' spawns without windowsHide (' + spawns.length + ' call sites)')
    } else {
      // Start-Process is the window-creating one; `& exe` and `cmd /c` inherit the current console.
      const starts = text.match(/Start-Process/g) ?? []
      if (starts.length > 0 && !/-WindowStyle\s+Hidden/.test(text)) offenders.push(rel + ' uses Start-Process without -WindowStyle Hidden (' + starts.length + ')')
    }
  }
  assert(offenders.length === 0, 'these could open a console window: ' + offenders.join('; '))
  return files.length + ' spawn-capable files audited, 0 that can open a window'
})

check('git 只跟踪少量小文件：>1 MB 的单件为 0，且**总字节 < 5 MB、文件数 < 200** ✓', () => {
  const git = path.join(ROOT, 'tools', 'PortableGit', 'cmd', 'git.exe')
  if (!fs.existsSync(git)) throw new Error('git not installed (tools/PortableGit)')
  const r = run(git, ['-C', ROOT, 'ls-files', '-z'])
  const names = String(r.stdout ?? '').split('\0').filter((x) => x !== '')
  const big = []
  let total = 0
  for (const n of names) {
    const p = path.join(ROOT, n)
    if (!fs.existsSync(p)) continue
    const st = fs.statSync(p)
    if (st.isFile()) {
      total += st.size
      if (st.size > 1048576) big.push(n + ' ' + (st.size / 1048576).toFixed(1) + 'MB')
    }
  }
  assert(big.length === 0, 'tracked files above 1 MB: ' + big.join(', '))
  assert(names.length < 200, 'too many tracked files (' + names.length + '): a big directory slipped past .gitignore')
  assert(total < 5 * 1048576, 'tracked bytes total ' + (total / 1048576).toFixed(1) + ' MB: a big directory slipped past .gitignore')
  return names.length + ' tracked files, ' + (total / 1024).toFixed(0) + ' KB total'
})

check('★ 出厂 bundle 清单与《PROJECT-FACTS》里写的**数目与名字**一致 ✓（文档也会过期，所以它也被量 ✓）', () => {
  // Written after a real miss: the checklist said "five" while the profile had six, because I typed the number from
  // memory. A document that promises what will be verified is part of the instrument, so it gets compared too.
  const embed = fs.readFileSync(path.join(ROOT, 'tools', 'make-dsh-embed.mjs'), 'utf8')
  const declared = [...embed.matchAll(/\{ dir: '[^']+', pkg: '([^']+)' \}/g)].map((m) => m[1])
  assert(declared.length >= 6, 'expected at least six local bundles, found ' + declared.length)
  const docPath = path.join(ROOT, 'PROJECT-FACTS.md')
  assert(fs.existsSync(docPath), 'the checklist is missing: without it the user has no ordered path')
  const doc = fs.readFileSync(docPath, 'utf8')
  // Either the full package name or its @local/ suffix. The checklist states `@local/*` once and then lists the
  // suffixes, which is fine -- what this must catch is a bundle added to the profile without being written down.
  const missing = declared.filter((p) => !doc.includes(p) && !doc.includes(p.replace('@local/', '')))
  assert(missing.length === 0, 'the checklist does not name these shipped bundles: ' + missing.join(', '))
  assert(doc.includes('**' + declared.length + ' 个'), 'the checklist must state the current count (**' + declared.length + ' 个**) rather than a remembered one')
  return declared.length + ' shipped bundles, all named in the checklist with the same count'
})

check('★ 文档里写的**路由条数**与 `PhoneBridge.kt` 一致 ✓（数字也要被量 ✓）', () => {
  // The same class as the bundle count: a number in prose is a number nobody measures. So the count is read from the
  // file that declares the routes, and both documents must state that number.
  const routes = readRoutes()
  assert(routes.length >= 6, 'the route scan found only ' + routes.length + ' routes')
  const doc = fs.readFileSync(path.join(ROOT, 'P1-配方（桥·插件·设置页·留痕）.md'), 'utf8')
  const claimed = (doc.match(/现有路由（(\d+) 条/) ?? [])[1]
  assert(claimed !== undefined, 'the recipe no longer states its route count in the expected form')
  assert(Number(claimed) === routes.length, 'the recipe says ' + claimed + ' routes while the shell declares ' + routes.length)
  const list = fs.readFileSync(path.join(ROOT, 'PROJECT-FACTS.md'), 'utf8')
  assert(list.includes('**' + routes.length + ' 个**端点'),
    'the checklist must state the current endpoint count (**' + routes.length + ' 个**) rather than a remembered one')
  return routes.length + ' routes, and both documents state that number'
})

check('★ 决策表里点名的每个 @local/* 包都在出厂清单里 ✓（表是手写的，所以它也被量 ✓）', () => {
  // The decision table is hand-written, so its status column can go stale -- it did, once, by claiming five items
  // had no landing while all six had landed. What IS derivable is the set of bundles it names: a bundle that does
  // not ship cannot be where anything landed, so a ghost name is a red.
  const embed = fs.readFileSync(path.join(ROOT, 'tools', 'make-dsh-embed.mjs'), 'utf8')
  const shipped = [...embed.matchAll(/pkg: '([^']+)'/g)].map((m) => m[1])
  assert(shipped.length >= 6, 'expected at least six shipped bundles, found ' + shipped.length)
  const doc = fs.readFileSync(path.join(ROOT, 'P1-六项落点与决策表.md'), 'utf8')
  const named = [...new Set([...doc.matchAll(/@local\/[a-z0-9-]+/g)].map((m) => m[0]))]
  assert(named.length >= 5, 'the table names only ' + named.length + ' bundles; the scan is probably broken')
  const ghosts = named.filter((n) => !shipped.includes(n))
  assert(ghosts.length === 0, 'the decision table names bundles that do not ship: ' + ghosts.join(', '))
  return named.length + ' bundles named in the table, all present in the shipped list'
})

check('★ README 与 P0 里写的包名与安卓工程的 applicationId 一致 ✓（第一眼看到的东西也要被量 ✓）', () => {
  // Measured: README said the package was `dsh.shell` while the app and every path in it is `dsh.mobile` -- a wrong
  // fact on the first screen, and the kind of thing a reader trusts rather than checks. The name is derivable.
  const candidates = ['shell/app/build.gradle.kts', 'shell/app/build.gradle'].map((p) => path.join(ROOT, p))
  const gradlePath = candidates.find((p) => fs.existsSync(p))
  assert(gradlePath !== undefined, 'no app gradle file found at ' + candidates.join(' or '))
  const appId = (fs.readFileSync(gradlePath, 'utf8').match(/applicationId\s*=\s*"([^"]+)"/) ?? [])[1]
  assert(appId !== undefined, 'no applicationId in ' + path.basename(gradlePath))
  const BACKTICK = '\u0060'   // written as an escape so no parser has to cope with a literal backtick inside a regex
  // DSH's OWN manifest field names look identical to a package name, and the docs legitimately mention them.
  // Measured: the scan first flagged `dsh.client` in the decision table -- a real DSH field, not a wrong package.
  // This is a short list of MEASURED field names (package.json carries dsh.bundle, dsh.client, dsh.profile), not a guess.
  const DSH_FIELDS = new Set(['dsh.bundle', 'dsh.client', 'dsh.profile'])
  const namesIn = (file) => {
    const doc = fs.readFileSync(path.join(ROOT, file), 'utf8')
    const re = new RegExp(BACKTICK + 'dsh\\.[a-z][a-z0-9]*' + BACKTICK, 'g')
    const all = [...doc.matchAll(re)].map((m) => m[0].slice(1, -1))
    return [...new Set(all.filter((n) => !DSH_FIELDS.has(n)))]
  }
  // README is where the package name is CLAIMED, so it must state it. Every OTHER tracked markdown doc must agree
  // wherever it mentions a `dsh.<word>` name, and the set of those docs is READ rather than hand-written: measured,
  // a hand list stayed green over the five files it covered while two stale names sat in a sixth.
  const readmeNames = namesIn('README.md')
  assert(readmeNames.length >= 1, 'README no longer states the package name at all')
  assert(readmeNames.every((n) => n === appId), 'README names ' + readmeNames.join(', ') + ' while the app id is ' + appId)
  // core.quotepath=false is required: measured, git ls-files quotes non-ASCII paths, so the first version joined
  // ROOT with '"P0-…md"' and read nothing at all (ENOENT on a file whose name only looked wrong).
  const lsOut = String(run(path.join(ROOT, 'tools', 'PortableGit', 'cmd', 'git.exe'), ['-c', 'core.quotepath=false', '-C', ROOT, 'ls-files', '*.md']).stdout ?? '')
  const docs = lsOut.split('\n').filter((x) => x.trim() !== '')
  assert(docs.length >= 5, 'expected at least five tracked markdown docs, found ' + docs.length)
  const wrongNames = []
  for (const f of docs) {
    if (f === 'README.md') continue
    for (const n of namesIn(f)) if (n !== appId) wrongNames.push(f + ' names ' + n)
  }
  assert(wrongNames.length === 0, 'these docs name a package other than the app id (' + appId + '): ' + wrongNames.join('; '))
  return 'package name ' + appId + ' stated in README and consistent across ' + docs.length + ' tracked markdown docs'
})

check('★ 手机 profile 策略：唯一事实源 + 每个被点名的入口都有交代 ✓（从标签反推，不手写包名）', () => {
  // The policy lives in ONE file now: phone-profile-policy.json. Before this, the same list was maintained here,
  // in make-dsh-embed.mjs and in the docs; the terminal was re-enabled on 2026-12-09 while this gate still demanded
  // it disabled, so the device gate went red for a decision that was correct. This check now reads the policy,
  // proves the generated patch agrees with it, and only fails when a labelled carrier has NO explicit decision.
  const embed = path.join(ROOT, 'build', 'dsh-embed')
  const profilePatchPath = path.join(embed, 'phone-profile', 'cordis.patch.yml')
  const nmDir = path.join(embed, 'node_modules', '@deepseek-ai')
  const policyPath = path.join(ROOT, 'phone-profile-policy.json')
  assert(fs.existsSync(policyPath), 'the policy file is missing: ' + policyPath)
  const policy = JSON.parse(fs.readFileSync(policyPath, 'utf8'))
  assert(Array.isArray(policy.rows) && policy.rows.length > 0, 'the policy file has no rows')
  for (const row of policy.rows) {
    assert(typeof row.id === 'string' && row.id.length > 0, 'a policy row has no id')
    assert(typeof row.reason === 'string' && row.reason.length > 0, 'policy row ' + row.id + ' has no reason')
    assert(typeof row.disabled === 'boolean', 'policy row ' + row.id + ' must say disabled: true|false')
  }
  const byId = new Map(policy.rows.map((row) => [row.id, row]))
  const disabledIds = new Set(policy.rows.filter((row) => row.disabled).map((row) => row.id))
  const configIds = new Set((policy.configRows ?? []).map((row) => row.id))

  if (!fs.existsSync(nmDir)) return { skip: 'the embed is not built, so there are no client bundles to scan' }
  assert(fs.existsSync(profilePatchPath), 'the profile patch is missing: ' + profilePatchPath)
  assert(fs.existsSync(path.join(embed, 'phone-profile', 'package.json')), 'the shipped profile has no package.json')

  // The generated patch must agree with the policy; otherwise the generator and the gate drift apart again.
  const patchIds = [...fs.readFileSync(profilePatchPath, 'utf8').matchAll(/^\s*-\s*id:\s*([a-z0-9-]+)/gim)].map((m) => m[1])
  const patchSet = new Set(patchIds)
  const expected = new Set([...disabledIds, ...configIds])
  const mismatch = [...expected].filter((id) => !patchSet.has(id)).concat(patchIds.filter((id) => !expected.has(id)))
  assert(mismatch.length === 0, 'generated patch and policy disagree: ' + mismatch.join(', '))

  // Label -> package, because the labels are what the user reported; only distinctive labels attribute a package.
  const reported = ['意见反馈', '新建终端']
  const carriers = new Set()
  for (const dir of fs.readdirSync(nmDir)) {
    const client = path.join(nmDir, dir, 'lib', 'client.js')
    if (!fs.existsSync(client)) continue
    const text = fs.readFileSync(client, 'utf8')
    if (reported.some((label) => text.includes(label))) carriers.add('@deepseek-ai/' + dir)
  }
  assert(carriers.size > 0, 'no shipped client bundle carries any reported label, so the scan is not reading them')

  // package -> loader row id, read from the web-app patch that declares those rows.
  const webPatch = path.join(nmDir, 'dsh-web-app', 'cordis.patch.yml')
  assert(fs.existsSync(webPatch), 'the web-app patch is missing, so row ids cannot be derived')
  const lines = fs.readFileSync(webPatch, 'utf8').split('\n')
  const idOfPackage = new Map()
  for (let i = 0; i < lines.length; i += 1) {
    const idMatch = lines[i].match(/^\s*-\s*id:\s*([a-z0-9-]+)/i)
    if (!idMatch) continue
    for (let j = i + 1; j < Math.min(i + 4, lines.length); j += 1) {
      const nameMatch = lines[j].match(/^\s*name:\s*'([^']+)'/)
      if (nameMatch) { idOfPackage.set(nameMatch[1], idMatch[1]); break }
    }
  }
  const undecided = []
  for (const pkg of carriers) {
    const id = idOfPackage.get(pkg)
    if (!id) { undecided.push(pkg + ' (no loader row id)'); continue }
    const row = byId.get(id)
    if (!row) { undecided.push(pkg + ' (' + id + ' not in policy)'); continue }
    if (row.disabled === true) continue
    if (row.disabled === false && row.reason) continue
    undecided.push(pkg + ' (' + id + ' has no explicit decision)')
  }
  assert(undecided.length === 0, 'these labelled carriers have no explicit policy decision: ' + undecided.join('; '))
  return carriers.size + ' carrier(s) mapped; policy disables: ' + ([...disabledIds].join(', ') || 'none')
})

check('★ 没有哪个启用的客户端插件还依赖着被禁用的那一个 ✓（悬空依赖是从清单里量出来的，不是猜的）', () => {
  // Measured on the served boot manifest: @deepseek-ai/dsh-client-ui-account-notifications was still enabled and its
  // `inject` named the module we had just disabled, so the module graph had a dangling edge. This derives the rule
  // from the packages themselves: an enabled client plugin may not inject a disabled one.
  const embed = path.join(ROOT, 'build', 'dsh-embed')
  const nmDir = path.join(embed, 'node_modules', '@deepseek-ai')
  const profilePatch = path.join(embed, 'phone-profile', 'cordis.patch.yml')
  if (!fs.existsSync(nmDir) || !fs.existsSync(profilePatch)) return { skip: 'the embed is not built, so there is no client graph to check' }

  // id -> package (from the web-app patch), then the disabled packages.
  const webPatch = fs.readFileSync(path.join(nmDir, 'dsh-web-app', 'cordis.patch.yml'), 'utf8').split('\n')
  const pkgOfId = new Map()
  for (let i = 0; i < webPatch.length; i += 1) {
    const idMatch = webPatch[i].match(/^\s*-\s*id:\s*([a-z0-9-]+)/i)
    if (!idMatch) continue
    for (let j = i + 1; j < Math.min(i + 4, webPatch.length); j += 1) {
      const nameMatch = webPatch[j].match(/^\s*name:\s*'([^']+)'/)
      if (nameMatch) { pkgOfId.set(idMatch[1], nameMatch[1]); break }
    }
  }
  const disabledIds = [...fs.readFileSync(profilePatch, 'utf8').matchAll(/^\s*-\s*id:\s*([a-z0-9-]+)/gim)].map((m) => m[1])
  const disabledPkgs = new Set(disabledIds.map((id) => pkgOfId.get(id)).filter(Boolean))
  assert(disabledPkgs.size >= 2, 'expected the profile to disable at least two plugins, mapped ' + disabledPkgs.size)

  const offenders = []
  let scanned = 0
  for (const dir of fs.readdirSync(nmDir)) {
    const pj = path.join(nmDir, dir, 'package.json')
    if (!fs.existsSync(pj)) continue
    const pkg = '@deepseek-ai/' + dir
    let manifest = null
    try { manifest = JSON.parse(fs.readFileSync(pj, 'utf8')) } catch { continue }
    const client = manifest.dsh && manifest.dsh.client
    if (!client) continue
    scanned += 1
    if (disabledPkgs.has(pkg)) continue
    const injects = Array.isArray(client.inject) ? client.inject : []
    const dangling = injects.filter((d) => disabledPkgs.has(d))
    if (dangling.length > 0) offenders.push(pkg + ' -> ' + dangling.join(', '))
  }
  assert(scanned > 20, 'only ' + scanned + ' client plugins scanned; the scan looks wrong')
  assert(offenders.length === 0, 'these ENABLED client plugins inject a DISABLED one: ' + offenders.join('; '))
  return scanned + ' client plugin(s) scanned; none injects one of the disabled ones'
})

check('★ 《PROJECT-FACTS》§8 里写的包哈希，就是**最新构建出来的那个包** ✓（文档也会过期，所以它被量）', () => {
  // The handover section states "the package is <hash>". That sentence goes stale the moment another build runs, and a
  // stale handover is worse than none: the next reader would verify the wrong artifact. The hash is read from the
  // newest release record (where the build writes it), never hand-copied here.
  const relDir = path.join(ROOT, 'release')
  if (!fs.existsSync(relDir)) return { skip: 'no release records yet' }
  const records = fs.readdirSync(relDir).filter((f) => /^release-\d{8}-\d{6}\.json$/.test(f)).sort()
  if (records.length === 0) return { skip: 'no release records yet' }
  const newest = JSON.parse(fs.readFileSync(path.join(relDir, records[records.length - 1]), 'utf8'))
  // The build writes a 64-hex apkContentSha256 per pass; the handover quotes its first 16, which is what the earlier
  // rounds used in prose. Measured the shape rather than guessing a key name: the first attempt looked for a 16-hex
  // value and found nothing.
  // The record keeps a progress array under first/second and the summary is its LAST element -- measured, after two
  // wrong guesses (the summary is not at index 0, and it is not a top-level key). Find the element that carries a hash.
  const scan = []
  for (const key of ['first', 'second']) {
    const v = newest[key]
    if (Array.isArray(v)) scan.push(...v)
    else if (v && typeof v === 'object') scan.push(v)
  }
  scan.push(newest)
  const run = scan.find((x) => x && typeof x === 'object' && /^[0-9a-f]{64}$/.test(String(x.apkContentSha256 || x.apkSha256 || ''))) || {}
  const full = String(run.apkContentSha256 || run.apkSha256 || '')
  assert(/^[0-9a-f]{64}$/.test(full), 'the newest release record carries no 64-hex apk hash: ' + records[records.length - 1])
  const builtHash = full.slice(0, 16)

  const doc = fs.readFileSync(path.join(ROOT, 'PROJECT-FACTS.md'), 'utf8')
  const section = doc.split('## 8.')[1] || ''
  assert(section.length > 200, 'the handover has no section 8, so it does not state the current package')
  const stated = (section.match(/`([0-9a-f]{16})`/) || [])[1]
  assert(stated, 'section 8 does not state a package hash')
  assert(stated === builtHash, 'section 8 says the package is ' + stated + ' but the newest build is ' + builtHash +
    ' -- update the handover (or the record is from an older build)')
  return 'handover and newest build agree on ' + builtHash
})

check('★ 出厂包里**每一件**的许可都是宽松许可，且没有任何一件来自 NOASSERTION 的来源 ✓（P0 从文档变成量）', () => {
  // P0 produced a written judgement; this makes it a measurement. Two rules, both derived from the packages
  // themselves rather than from a hand list of names:
  //   1. every shipped package states a license, and every license it states is one this project accepts (permissive
  //      only -- a copyleft or UNLICENSED package would change what can be shipped);
  //   2. nothing shipped may come from the source whose license is NOASSERTION: the user's fixed premise forbids
  //      reusing it, so its absence has to be checkable and not merely promised.
  const nm = path.join(ROOT, 'build', 'dsh-embed', 'node_modules')
  if (!fs.existsSync(nm)) return { skip: 'the embed is not built, so there is nothing to license-check' }

  // Permissive ids seen in the shipped tree, measured: MIT, Apache-2.0, ISC, BSD-2/3-Clause, Unlicense, CC0-1.0,
  // Python-2.0, BlueOak-1.0.0. Anything else fails until someone adds it here WITH a reason.
  const ALLOWED = new Set(['MIT', 'Apache-2.0', 'ISC', 'BSD-2-Clause', 'BSD-3-Clause', 'Unlicense', 'CC0-1.0', 'Python-2.0', 'BlueOak-1.0.0'])
  const DENIED_HINTS = /GPL|AGPL|UNLICENSED|SEE LICENSE IN|NOASSERTION|Commons Clause/i

  const packages = []
  const scan = (dir, depth) => {
    if (depth > 4 || !fs.existsSync(dir)) return
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      if (entry.name === 'node_modules') { scan(path.join(dir, entry.name), depth); continue }
      const full = path.join(dir, entry.name)
      const pj = path.join(full, 'package.json')
      if (fs.existsSync(pj)) {
        packages.push({ dir: full, rel: path.relative(nm, full) })
        scan(path.join(full, 'node_modules'), depth + 1)   // nested deps of this package
      } else {
        scan(full, depth)
      }
    }
  }
  // top level may be scoped (@scope/name) or plain
  for (const entry of fs.readdirSync(nm, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    const full = path.join(nm, entry.name)
    if (entry.name.startsWith('@')) {
      for (const sub of fs.readdirSync(full, { withFileTypes: true })) {
        if (!sub.isDirectory()) continue
        const pkgDir = path.join(full, sub.name)
        if (fs.existsSync(path.join(pkgDir, 'package.json'))) {
          packages.push({ dir: pkgDir, rel: path.relative(nm, pkgDir) })
          scan(path.join(pkgDir, 'node_modules'), 1)
        }
      }
    } else if (fs.existsSync(path.join(full, 'package.json'))) {
      packages.push({ dir: full, rel: path.relative(nm, full) })
      scan(path.join(full, 'node_modules'), 1)
    }
  }
  assert(packages.length > 100, 'only ' + packages.length + ' packages scanned; the walk looks wrong')

  const missing = []
  const bad = []
  const forbidden = []
  for (const p of packages) {
    if (/dsh-android/i.test(p.rel) || /dsh-android/i.test(p.dir)) forbidden.push(p.rel)
    let manifest = null
    try { manifest = JSON.parse(fs.readFileSync(path.join(p.dir, 'package.json'), 'utf8')) } catch { missing.push(p.rel + ' (unreadable package.json)'); continue }
    let license = manifest.license
    if (!license && Array.isArray(manifest.licenses)) license = manifest.licenses.map((x) => x.type || x).join(' OR ')
    if (!license) { missing.push(p.rel); continue }
    const text = String(license)
    if (DENIED_HINTS.test(text)) { bad.push(p.rel + ' -> ' + text); continue }
    // "MIT OR CC0-1.0" and similar: every stated option must be acceptable.
    const tokens = text.split(/\s+OR\s+|\s+AND\s+|[/()]/i).map((s) => s.trim()).filter(Boolean)
    const rejected = tokens.filter((t) => !ALLOWED.has(t))
    if (tokens.length === 0 || rejected.length > 0) bad.push(p.rel + ' -> ' + text)
  }
  assert(forbidden.length === 0, 'packages from the NOASSERTION source are in the shipped tree: ' + forbidden.join('; '))
  assert(missing.length === 0, 'these shipped packages state no license: ' + missing.slice(0, 10).join('; '))
  assert(bad.length === 0, 'these shipped packages state a license this project does not accept: ' + bad.slice(0, 10).join('; '))
  return packages.length + ' packages, all permissive; nothing from dsh-android'
})

check('★ 每个含非 ASCII 的 .ps1 都带 BOM ✓（否则本机 PS 5.1 会按 ANSI 读它）', () => {
  // Four probes settled this before it was written down: a BOM-less UTF-8 script containing a Chinese literal either
  // fails to parse ("missing the terminator") or silently fails to match, while the same script WITH a BOM behaves.
  // So the rule is mechanical and this makes it a red instead of something someone has to remember.
  const git = path.join(ROOT, 'tools', 'PortableGit', 'cmd', 'git.exe')
  const files = String((run(git, ['-C', ROOT, 'ls-files', '*.ps1']).stdout ?? '')).split('\n').filter((x) => x.trim() !== '')
  assert(files.length >= 10, 'expected at least ten tracked PowerShell files, found ' + files.length)
  const offenders = []
  let withNonAscii = 0
  for (const f of files) {
    const p = path.join(ROOT, f)
    if (!fs.existsSync(p)) continue
    const b = fs.readFileSync(p)
    let nonAscii = 0
    for (const x of b) if (x > 127) nonAscii += 1
    if (nonAscii === 0) continue
    withNonAscii += 1
    const bom = b.length >= 3 && b[0] === 0xEF && b[1] === 0xBB && b[2] === 0xBF
    if (!bom) offenders.push(f + ' (' + nonAscii + ' non-ASCII byte(s), no BOM)')
  }
  assert(withNonAscii >= 1, 'no PowerShell file carries non-ASCII at all, so the scan may not be reading them')
  assert(offenders.length === 0, 'these PowerShell files hold non-ASCII without a BOM, so PowerShell 5.1 may read them as ANSI: ' + offenders.join('; '))
  return files.length + ' PowerShell files scanned, ' + withNonAscii + ' with non-ASCII, every one carrying a BOM'
})

check('★ 被跟踪的 json/yml/kt/mjs 一律**不带 BOM** ✓（只有含非 ASCII 的 .ps1 才需要 BOM）', () => {
  // The mirror of the check above, and measured the same way: eight release records had grown a BOM because
  // `Set-Content -Encoding utf8` writes one on PowerShell 5.1, and a BOM'd JSON breaks strict JSON.parse. The rule
  // is not "no BOM anywhere" but "a BOM only where the reader needs one" -- .ps1 needs it, JSON must never have it.
  const git = path.join(ROOT, 'tools', 'PortableGit', 'cmd', 'git.exe')
  const files = String((run(git, ['-C', ROOT, 'ls-files']).stdout ?? '')).split('\n').filter((x) => /\.(json|jsonl|yml|yaml|kt|mjs|js)$/.test(x.trim()))
  assert(files.length >= 40, 'expected at least forty tracked json/yml/kt/mjs files, found ' + files.length)
  const offenders = []
  for (const f of files) {
    const p = path.join(ROOT, f)
    if (!fs.existsSync(p)) continue
    const b = fs.readFileSync(p)
    if (b.length >= 3 && b[0] === 0xEF && b[1] === 0xBB && b[2] === 0xBF) offenders.push(f + ' (' + b.length + ' bytes)')
  }
  assert(offenders.length === 0, 'these tracked files carry a UTF-8 BOM, which breaks strict JSON.parse and node imports: ' + offenders.join('; '))
  return files.length + ' json/yml/kt/mjs files scanned, none carrying a BOM'
})

check('★ 《PROJECT-FACTS》里每条命令都能照着跑 ✓（要跑的东西真的存在，而不是我手上的变量）', () => {
  // Measured: the checklist told the user to run `& $node ... -Phone`, and $node is a variable that only exists in
  // my own scripts -- a line that looks clear and breaks the moment anyone else copies it. The check is derivable:
  // every command line's executable must be a real file (or a bare shell name), so a placeholder cannot ship.
  const doc = fs.readFileSync(path.join(ROOT, 'PROJECT-FACTS.md'), 'utf8')
  const cmds = doc.split('\n').map((l) => l.trim()).filter((l) => l.startsWith('& ') || l.startsWith('powershell ') || l.startsWith('pwsh '))
  assert(cmds.length >= 3, 'expected at least three copy-pasteable commands in the checklist, found ' + cmds.length)
  const BARE = new Set(['powershell', 'pwsh', 'cmd'])
  const broken = []
  for (const c of cmds) {
    // Where the executable sits depends on how the line is written: `& <path> args` puts it second, while
    // `powershell -NoProfile ...` puts it first. Measured: taking the second token unconditionally flagged
    // `powershell -NoProfile` as "the first token is not a path", which was the gate's own naivety, not the doc's.
    const tokens = c.split(/\s+/)
    const token = (c.startsWith('& ') ? tokens[1] : tokens[0]).replace(/^"/, '').replace(/"/g, '')
    if (BARE.has(token.toLowerCase())) continue
    if (!token.startsWith('D:\\')) { broken.push(c.slice(0, 80) + '  (the executable is not a path: ' + token + ')'); continue }
    if (!fs.existsSync(token)) broken.push(c.slice(0, 80) + '  (no such file: ' + token + ')')
  }
  assert(broken.length === 0, 'these checklist commands cannot be run as written: ' + broken.join('; '))
  return cmds.length + ' commands in the checklist, and every executable they name exists'
})

check('★ 从设备日志里取桥端口时取的是**最新**那一条 ✓（老端口会让转发指向死端口）', () => {
  // This is testable on the PC with a synthetic log, which is why it is asserted rather than hoped for. Measured
  // risk: logcat -d returns every past boot; taking the first match forwards to a long-dead port and the bridge
  // then answers "Empty reply" for everything, so the symptom points at the bridge instead of at the forward.
  const two = 'I dsh-shell: phone bridge listening on http://127.0.0.1:30001\n' +
    'I dsh-shell: das plan enabled=false\n' +
    'I dsh-shell: phone bridge listening on http://127.0.0.1:40002 (requested 8798)\n'
  assert(newestBridgePort(two) === '40002', 'expected the newest port, got ' + newestBridgePort(two))
  assert(newestBridgePort('phone bridge listening on http://127.0.0.1:1') === '1', 'a single line must still work')
  assert(newestBridgePort('nothing here at all') === null, 'no bridge line must yield null rather than throw')
  return 'newest of several, a single line, and the empty case all behave'
})


const ADB = path.join(ROOT, 'vendor', 'platform-tools', 'adb.exe')
// How many checks the device section would run, read from THIS file rather than estimated in prose. The checklist
// used to say "about 26 items" -- a guess that goes stale the moment a device check is added, which is what
// happened twice tonight. A number that is needed is read from where it is determined, and the scan self-checks.
const phoneCheckCount = (() => {
  const self = fs.readFileSync(new URL(import.meta.url), 'utf8')
  const n = [...self.matchAll(/check\('真机/g)].length
  if (n < 3) throw new Error('the device-check scan found only ' + n + ' checks; it is probably broken')
  return n
})()
// A device guard. Measured: with -Phone given but no device attached, adb waits for one and the whole run hung
// until it was moved to the background. An opt-in flag must say "no device" quickly, not stall.
const phoneDevices = (() => {
  if (!process.argv.includes('-Phone')) return -1
  const r = run(ADB, ['devices'], { timeout: 20000 })
  return String((r.stdout ?? '') + (r.stderr ?? '')).split('\n').filter((l) => /\tdevice$/.test(l.trim())).length
})()
if (process.argv.includes('-Phone') && phoneDevices > 0) {
  // Precondition, measured the hard way: the checks below read the device log for the bridge line and for each
  // bundle's activation line. With the app stopped (or the log cleared) they all went red at once, which reads like a
  // broken build rather than "nothing is running". So the section brings the app up first and waits for its bridge.
  check('真机前置：应用在跑且桥已起 ✓（否则下面几条会对着空日志判红）', () => {
    const portNow = () => {
      const log = ((run(ADB, ['logcat', '-d', '-s', 'dsh-shell']).stdout) ?? '') + ((run(ADB, ['logcat', '-d', '-s', 'dsh-shell']).stderr) ?? '')
      return newestBridgePort(log)
    }
    let port = portNow()
    if (port) return 'already up on ' + port
    const resolved = ((run(ADB, ['shell', 'cmd', 'package', 'resolve-activity', '--brief', 'dsh.mobile']).stdout) ?? '')
      .split('\n').filter((l) => l.includes('/')).pop()
    assert(resolved, 'could not resolve a launch component for dsh.mobile')
    // Force-stop first. Measured: `am start` on an app that is already running only brings it forward, and one earlier
    // launch had left the boot thread stuck with no bridge -- so a plain start "succeeded" and then waited 240s for
    // nothing. A cold start is deterministic: it finished in about five seconds when driven this way.
    run(ADB, ['shell', 'am', 'force-stop', 'dsh.mobile'])
    run(ADB, ['shell', 'logcat', '-c'])
    run(ADB, ['shell', 'am', 'start', '-n', resolved.trim()])
    const deadline = Date.now() + 240000
    while (Date.now() < deadline && !port) {
      run('powershell', ['-NoProfile', '-Command', 'Start-Sleep -Seconds 5'])
      port = portNow()
    }
    assert(port, 'the app did not bring its bridge up within 240s after a cold start')
    return 'cold-started it; bridge on ' + port
  })

  check('真机验收：phone-node-test.ps1 ✓', () => {
    const r = run('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(ROOT, 'tools', 'phone-node-test.ps1')], { timeout: 1200000 })
    const verdict = ((r.stdout ?? '').split('\n').find((x) => /PASS|PARTIAL|FAIL/.test(x)) ?? '(no verdict)').trim()
    // The old line here was a tangle that asserted nothing either way; state the rule plainly instead.
    assert(verdict.includes('PASS'), 'embedded node verdict was: ' + verdict)
    return verdict.slice(0, 80)
  })

  check('真机：DSH embed 在私有目录里（host bin.js 存在）✓', () => {
    const r = run(ADB, ['shell', 'run-as', 'dsh.mobile', 'ls', 'files/usr/dsh/node_modules/@deepseek-ai/dsh/lib/bin.js'])
    const out = ((r.stdout ?? '') + (r.stderr ?? '')).trim()
    assert(out.includes('bin.js'), 'the host bin.js is not on the device: ' + out.slice(0, 120))
    const nm = run(ADB, ['shell', "run-as dsh.mobile sh -c 'ls files/usr/dsh/node_modules | wc -l'"])
    const count = parseInt(((nm.stdout ?? '') + (nm.stderr ?? '')).trim(), 10)
    assert(count > 100, 'node_modules on the device looks too small: ' + count)
    return 'bin.js present, ' + count + ' top-level packages'
  })

  check('★ 真机：手机随包携带的 profile 与 PC 嵌入包一致，且策略里禁用的行真的 disabled ✓✓', () => {
    // Two proofs now: the raw patch on the phone must equal the PC embed's, and the loader's own --dump-config
    // must show every policy-disabled row disabled. The policy list is read, never duplicated here.
    const policy = JSON.parse(fs.readFileSync(path.join(ROOT, 'phone-profile-policy.json'), 'utf8'))
    const policyDisabled = policy.rows.filter((r) => r.disabled).map((r) => r.id)
    const norm = (s) => s.replace(/\r\n/g, '\n').trim()
    const pcPatchPath = path.join(ROOT, 'build', 'dsh-embed', 'phone-profile', 'cordis.patch.yml')
    assert(fs.existsSync(pcPatchPath), 'the PC embed patch is missing; run make-dsh-embed first')
    const pcPatch = norm(fs.readFileSync(pcPatchPath, 'utf8'))
    // Compare the SHIPPED profile (the thing this APK carries) byte-for-byte with the PC embed. The live profile
    // under dsh-home is NOT used for this comparison: DSH itself rewrites that file on startup (it added a
    // ui-settings-general block on the P30), so byte equality there measures DSH's normalisation, not our policy.
    // The loader's own --dump-config below still proves the live rows obey the policy.
    const phoneOut = run(ADB, ['shell', "run-as dsh.mobile sh -c 'cat files/usr/dsh/phone-profile/cordis.patch.yml'"])
    const phonePatch = norm(((phoneOut.stdout ?? '') + (phoneOut.stderr ?? '')))
    assert(phonePatch.length > 0, 'the phone has no shipped profile patch at all')
    assert(phonePatch === pcPatch, 'the shipped phone profile patch differs from the PC embed patch (two trees, not one)')

    const dump = ((run(ADB, ['shell', 'dumpsys', 'package', 'dsh.mobile']).stdout ?? '')
      .split('\n').find((l) => l.includes('legacyNativeLibraryDir=')) ?? '')
    const libDir = (dump.match(/legacyNativeLibraryDir=(\S+)/) ?? [])[1]
    assert(libDir, 'could not read legacyNativeLibraryDir for dsh.mobile')
    const node = libDir + '/arm64/libnode.so'
    const script = [
      '#!/system/bin/sh',
      'U=/data/user/0/dsh.mobile/files/usr',
      'export LD_LIBRARY_PATH=$U/lib',
      'export DSH_HOME=$U/dsh-home',
      'export HOME=$U/home',
      'export TMPDIR=$U/tmp',
      'exec ' + node + ' --expose-internals $U/dsh/node_modules/@deepseek-ai/dsh/lib/bin.js --profile mobile --dump-config',
      '',
    ].join('\n')
    const local = path.join(ROOT, 'logs', '_dump-config.sh')
    fs.mkdirSync(path.join(ROOT, 'logs'), { recursive: true })
    fs.writeFileSync(local, script, 'utf8')   // LF on purpose: a CRLF script fails in sh
    run(ADB, ['push', local, '/data/local/tmp/_dump-config.sh'])
    run(ADB, ['shell', 'chmod', '755', '/data/local/tmp/_dump-config.sh'])
    const out = ((run(ADB, ['shell', 'run-as', 'dsh.mobile', 'sh', '/data/local/tmp/_dump-config.sh']).stdout ?? '') + '')
    assert(out.length > 2000, 'dump-config on the phone produced almost nothing: ' + out.slice(0, 160))
    const lines = out.split('\n')
    const disabledRows = []
    for (const id of policyDisabled) {
      const idx = lines.findIndex((l) => l.trim() === '- id: ' + id)
      assert(idx >= 0, 'the phone dump has no row ' + id)
      const near = lines.slice(idx, idx + 5).join('\n')
      disabledRows.push({ id, disabled: /disabled:\s*true/.test(near) })
    }
    const stillOn = disabledRows.filter((r) => !r.disabled).map((r) => r.id)
    assert(stillOn.length === 0, 'the phone still enables: ' + stillOn.join(', '))
    return 'on the phone: ' + disabledRows.map((r) => r.id + ' disabled').join(', ')
  })

  check('★ 真机：只读无障碍这条路按契约应答 ✓✓（未开时如实说，开了就带边界说明）', () => {
    // The service is switched on by the USER, so both states are normal and the check must accept either -- but it
    // must reject a reply that pretends. Measured while adding it: with the service off the bridge answers
    // {"enabled":false,"error":"...Settings > Accessibility...","hint":"...declares no gesture capability..."}.
    const log = ((run(ADB, ['logcat', '-d', '-s', 'dsh-shell']).stdout ?? '') + (run(ADB, ['logcat', '-d', '-s', 'dsh-shell']).stderr ?? ''))
    const port = newestBridgePort(log)
    assert(port, 'no bridge port in the device log (the precondition above should have started it)')
    const CURL = 'C:\\Windows\\System32\\curl.exe'
    run(ADB, ['forward', '--remove-all'])
    run(ADB, ['forward', 'tcp:19097', 'tcp:' + port])
    let reply = ''
    try {
      reply = ((run(CURL, ['-sS', '--max-time', '20', '--noproxy', '*', 'http://127.0.0.1:19097/phone/a11y']).stdout) ?? '').trim()
    } finally {
      run(ADB, ['forward', '--remove-all'])
    }
    assert(reply.startsWith('{'), 'the a11y route did not answer with JSON: ' + reply.slice(0, 160))
    const value = JSON.parse(reply)
    assert(typeof value.enabled === 'boolean', 'the reply must say whether the service is enabled: ' + reply.slice(0, 200))
    if (!value.enabled) {
      assert(/[Aa]ccessibility/.test(value.error ?? ''), 'a disabled service must name the setting to change: ' + reply.slice(0, 200))
      assert(/read-only|gesture/.test(value.hint ?? ''), 'a disabled service must state the read-only boundary: ' + reply.slice(0, 200))
      return 'off, and it says so with guidance (this is the normal state until the user enables it)'
    }
    assert(/read-only/.test(value.caps ?? ''), 'an enabled service must carry its read-only boundary: ' + reply.slice(0, 240))
    assert(Array.isArray(value.nodes), 'an enabled service must return nodes')
    return 'on, ' + (value.count ?? 0) + ' node(s) read, boundary stated'
  })

  check('真机：桥的新端点（设置读写 / 模块守卫 / 重启）可按契约应答 ✓✓', () => {
    // Everything this night added, verified in one run when the phone is back.
    const log = (() => { const r = run(ADB, ['logcat', '-d', '-s', 'dsh-shell']); return ((r.stdout ?? '') + (r.stderr ?? '')) })()
    const port = newestBridgePort(log)
    assert(port, 'no bridge port in the device log')
    const CURL = 'C:\\Windows\\System32\\curl.exe'
    // Clear stale forwards first: measured, a leftover forward on this local port pointed at a dead port and made
    // a perfectly healthy bridge answer "Empty reply from server" for every request.
    run(ADB, ['forward', '--remove-all'])
    const fwd = run(ADB, ['forward', 'tcp:18811', 'tcp:' + port])
    assert(fwd.status === 0, 'adb forward failed: ' + ((fwd.stdout ?? '') + (fwd.stderr ?? '')).slice(0, 120))
    const base = 'http://127.0.0.1:18811'
    const get = (p) => run(CURL, ['-sS', '--max-time', '25', '--noproxy', '*', base + p])
    const post = (p, body) => run(CURL, ['-sS', '--max-time', '25', '--noproxy', '*', '-X', 'POST', '-H', 'content-type: application/json', '--data-binary', body, base + p])

    const status = get('/phone/status')
    assert(status.status === 0 && /"tier"/.test(status.stdout ?? ''), 'status did not answer with a tier: ' + String(status.stdout).slice(0, 120))
    const settings = get('/phone/settings')
    assert(settings.status === 0 && /"path"/.test(settings.stdout ?? ''), 'settings GET did not answer: ' + String(settings.stdout).slice(0, 120))
    // Write back exactly what was read, so the check leaves no trace.
    let echo = '{}'
    try { const j = JSON.parse(settings.stdout); delete j.path; delete j.exists; echo = JSON.stringify(j) } catch { }
    const wrote = post('/phone/settings', echo)
    assert(wrote.status === 0 && /"ok":true/.test(wrote.stdout ?? ''), 'settings POST did not confirm: ' + String(wrote.stdout).slice(0, 120))
    const notif = get('/phone/notifications?limit=2')
    assert(notif.status === 0 && /"tier"/.test(notif.stdout ?? ''), 'notifications did not answer: ' + String(notif.stdout).slice(0, 120))
    // A bad package name must be refused: this exercises the module guard without leaving anything behind.
    const badModule = post('/phone/module', JSON.stringify({ name: 'not-a-package', files: {} }))
    assert(badModule.status === 0 && /must look like a package/.test(badModule.stdout ?? ''), 'the module guard did not refuse a bad name: ' + String(badModule.stdout).slice(0, 140))
    // Last, because it restarts the host: a restart must answer, not hang.
    const restarted = post('/phone/restart-node', '{}')
    assert(restarted.status === 0 && /host/.test(restarted.stdout ?? ''), 'restart-node did not answer: ' + String(restarted.stdout).slice(0, 120))
    run(ADB, ['forward', '--remove-all'])
    return 'status/settings(GET+POST)/notifications/module-guard/restart all answered on port ' + port
  })

  check('真机：设置文件里的角色卡与档位（档位只能是三档之一，否则说明写坏了）✓✓', () => {
    const log = (() => { const r = run(ADB, ['logcat', '-d', '-s', 'dsh-shell']); return ((r.stdout ?? '') + (r.stderr ?? '')) })()
    const port = newestBridgePort(log)
    assert(port, 'no bridge port in the device log')
    const CURL = 'C:\\Windows\\System32\\curl.exe'
    run(ADB, ['forward', '--remove-all'])
    const fwd = run(ADB, ['forward', 'tcp:18812', 'tcp:' + port])
    assert(fwd.status === 0, 'adb forward failed: ' + ((fwd.stdout ?? '') + (fwd.stderr ?? '')).slice(0, 120))
    try {
      const r = run(CURL, ['-sS', '--max-time', '25', '--noproxy', '*', 'http://127.0.0.1:18812/phone/settings'])
      assert(r.status === 0, 'settings did not answer: ' + ((r.stdout ?? '') + (r.stderr ?? '')).slice(0, 150))
      let body
      try { body = JSON.parse(r.stdout) } catch { throw new Error('settings answered non-JSON: ' + String(r.stdout).slice(0, 150)) }
      const card = body && body.persona
      if (card === undefined || card === null) return 'no role card saved yet (that is a legitimate state, not a failure)'
      assert(typeof card === 'object', 'persona must be an object, got ' + typeof card)
      const tier = card.tier
      if (tier === undefined) return 'role card saved without a tier (the prompt falls back to standard and says so)'
      assert(['fast', 'standard', 'deep'].includes(tier), 'the shell holds a tier that is not one of the three: ' + JSON.stringify(tier))
      return 'role card tier on the device: ' + tier
    } finally {
      run(ADB, ['forward', '--remove-all'])
    }
  })

  check('真机：多步子选项**默认关闭**（dsh-plan 激活行里 enabled=false，且无 did not activate）✓✓', () => {
    // The requirement is that multi-step is off by default and per model. The device cannot show us "the card is
    // absent" without a model turn, so this asserts the posture the plugin reports on activation plus the absence
    // of the failure text -- and says so, rather than implying more than it checks.
    const r = run(ADB, ['logcat', '-d', '-s', 'dsh-shell'])
    const text = (r.stdout ?? '') + (r.stderr ?? '')
    const line = text.split('\n').find((l) => l.includes('[dsh-plan] activated:'))
    assert(line, 'no dsh-plan activation line: the multi-step bundle did not reach the device host')
    assert(/enabled=false/.test(line), 'the sub-option is not off by default on the device: ' + line.trim().slice(0, 140))
    const bad = text.split('\n').filter((l) => l.includes('did not activate'))
    assert(bad.length === 0, 'something did not activate: ' + String(bad[0]).slice(0, 120))
    return line.trim().slice(-72)
  })

  check('真机：手机上的 DSH 激活了 phone-tools 插件（正向信号 ＋ 无 did not activate）✓✓', () => {
    // Both halves matter. A clean boot alone proves nothing -- a boot that loads nothing extra is clean too, so
    // the plugin prints a line only when its apply() truly runs. The assertion is therefore a positive signal
    // AND the absence of the failure text. The tool COUNT is derived from the bundle's own TOOL_NAMES: measured,
    // this line used to hard-code "4 tools" and went stale the moment a fifth tool was added, so a device run would
    // have gone red for a reason that had nothing to do with the device.
    const bundle = fs.readFileSync(path.join(ROOT, 'shell', 'app', 'src', 'main', 'assets', 'phone-tools', 'index.js'), 'utf8')
    const names = (bundle.match(/const TOOL_NAMES = \[([^\]]+)\]/) ?? [])[1]
    const toolCount = names ? names.split(',').length : 0
    assert(toolCount >= 4, 'could not read TOOL_NAMES from the bundle (read ' + toolCount + ')')
    const r = run(ADB, ['logcat', '-d', '-s', 'dsh-shell'])
    const text = (r.stdout ?? '') + (r.stderr ?? '')
    const act = text.split('\n').find((l) => l.includes('[phone-tools] activated: registering ' + toolCount + ' tools'))
    assert(act, 'no activation line for ' + toolCount + ' tools in the device log: the shipped bundle did not reach the device host')
    const bad = text.split('\n').filter((l) => l.includes('did not activate'))
    assert(bad.length === 0, 'something did not activate: ' + String(bad[0]).slice(0, 120))
    return act.trim().slice(-72)
  })

  check('真机：出厂**每一个** @local/* bundle 都有激活行（tag 从它自己打印的地方读）✓✓', () => {
    // Adding a bundle to LOCAL_BUNDLES previously meant remembering to add a device assertion too. Now the list is
    // read from the tool that ships them.
    //
    // The TAG is read from each bundle's own source rather than derived from its directory name. Measured: this
    // check first used the directory name and would have gone red on the device, because mobile-settings logs
    // [dsh-mobile-settings] while phone-tools logs [phone-tools] -- the tags simply are not uniform, and a check
    // that guesses them is a check that lies. Read it where it is printed.
    const embed = fs.readFileSync(path.join(ROOT, 'tools', 'make-dsh-embed.mjs'), 'utf8')
    const declared = [...embed.matchAll(/\{ dir: '([^']+)', pkg: '([^']+)' \}/g)].map((m) => ({ dir: m[1], pkg: m[2] }))
    assert(declared.length >= 6, 'expected at least six local bundles, found ' + declared.length)
    const tagged = declared.map((d) => {
      const src = fs.readFileSync(path.join(ROOT, 'shell', 'app', 'src', 'main', 'assets', d.dir, 'index.js'), 'utf8')
      const m = src.match(/console\.log\('(\[[^\]]+\]) activated/)
      return { ...d, tag: m ? m[1] : null }
    })
    const untagged = tagged.filter((t) => !t.tag)
    assert(untagged.length === 0, 'these bundles print no readable activation tag, so nothing can be asserted about them: ' +
      untagged.map((t) => t.pkg).join(', '))
    const r = run(ADB, ['logcat', '-d', '-s', 'dsh-shell'])
    const text = (r.stdout ?? '') + (r.stderr ?? '')
    const missing = tagged.filter((t) => !text.includes(t.tag + ' activated'))
    assert(missing.length === 0, 'these shipped bundles printed no activation line on the device: ' +
      missing.map((t) => t.pkg + ' (logs ' + t.tag + ')').join(', '))
    const bad = text.split('\n').filter((l) => l.includes('did not activate'))
    assert(bad.length === 0, 'something did not activate: ' + String(bad[0]).slice(0, 120))
    return tagged.length + ' bundles each printed their own activation line: ' + tagged.map((t) => t.tag).join(' ')
  })

  check('真机：host 打印过它自己的 Web GUI 那一行（dsh web: …?token=）✓✓', () => {
    const r = run(ADB, ['logcat', '-d', '-s', 'dsh-shell'])
    const text = (r.stdout ?? '') + (r.stderr ?? '')
    const m = text.split('\n').find((l) => l.includes('dsh: dsh web: http://127.0.0.1:'))
    assert(m, 'no "dsh web:" line in the device log -- the host did not reach its Web GUI')
    const mods = text.split('\n').find((l) => l.includes('module self-tests on device:'))
    assert(mods && mods.includes('passed'), 'the on-device module self-test line is missing or failed (' +
      'it is printed by serve-web.mjs when the panel starts, so a red here means the panel did not run on the device): ' + String(mods).slice(0, 120))
    return m.trim().slice(-60)
  })
} else {
  const askedForPhone = process.argv.includes('-Phone')
  results.push({
    name: askedForPhone ? '真机验收（-Phone 已给，但没有设备）：已跳过' : '真机验收（需要设备）：已跳过',
    ok: true,
    note: (askedForPhone
      ? 'adb devices listed no attached device; skipped quickly instead of waiting on adb. '
      : 'run with -Phone when a phone is attached. ') +
      'With a device this section adds ' + phoneCheckCount + ' checks (counted from this file, not estimated).',
  })
}

/* ---------------------------------------------------------------- report */
let pass = 0
let skipped = 0
for (const r of results) {
  if (r.skipped) {
    skipped += 1
    console.log('  SKIP  ' + r.name + (r.note ? '\n         ' + r.note : ''))
    continue
  }
  console.log('  ' + (r.ok ? 'PASS' : 'FAIL') + '  ' + r.name + (r.note ? '\n         ' + r.note : ''))
  if (r.ok) pass += 1
}
const judged = results.length - skipped
console.log('\n  手机壳量具总跑：' + pass + '/' + judged + ' 通过' + (skipped ? '（另有 ' + skipped + ' 项 SKIP ⇒ 见 DEFERRED.md）' : '') + (pass === judged ? ' ✓' : ' ✗'))
process.exit(pass === judged ? 0 : 1)
