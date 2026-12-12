/** bridge-contract.test.mjs -- the client half and the Kotlin shell must agree, and that is checkable here.
 *
 *  Both halves name the same endpoints and the same preferred port in two different languages. A single
 *  character of drift -- a renamed route, a port changed on one side -- is invisible to every other test in this
 *  project and only shows up on the phone, where fixing it costs a build, an install and a round trip. This test
 *  reads both files and compares, so the drift is caught on the PC in a second.
 *
 *  It checks:
 *    1. every /phone/... route the clients call exists in the Kotlin dispatcher;
 *    2. the preferred port declared in Kotlin is the port the clients default to;
 *    3. the settings route accepts both methods the page uses (GET to read, POST to write);
 *    4. unused Kotlin routes are REPORTED, not failed: a route may legitimately exist before a client uses it.
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

const ASSETS = 'D:\\AI\\mobile-shell\\shell\\app\\src\\main\\assets'
const KOTLIN = 'D:\\AI\\mobile-shell\\shell\\app\\src\\main\\java\\dsh\\mobile\\PhoneBridge.kt'

const kotlin = fs.readFileSync(KOTLIN, 'utf8')
const routes = [...kotlin.matchAll(/path\s*==\s*"(\/phone\/[^"]+)"/g)].map((m) => m[1])
const preferred = kotlin.match(/PREFERRED_PORT\s*=\s*(\d+)/)

// TWO lists, because two different questions are being asked.
//
// routeClients: everything that calls the bridge, so every route it uses must exist in the shell.
// replyClients: only those whose replies COME FROM the shell. dsh-plan also calls the bridge (to leave its run-code
//   trail) but its rendered values come from the PLAN endpoint, a different server -- asking the shell's key set
//   about those fields would be asking the wrong server, which is exactly the mistake this file exists to catch.
const routeClients = [
  path.join(ASSETS, 'phone-tools', 'index.js'),
  path.join(ASSETS, 'mobile-settings', 'client.js'),
  path.join(ASSETS, 'dsh-plan', 'index.js'),
  path.join(ASSETS, 'dsh-persona', 'client.js'),
]
const replyClients = [
  path.join(ASSETS, 'phone-tools', 'index.js'),
  path.join(ASSETS, 'mobile-settings', 'client.js'),
  path.join(ASSETS, 'dsh-persona', 'client.js'),
]
// A third, narrower list for the port comparison: only the clients that hard-code the BRIDGE's default port.
// Measured: adding dsh-plan to the route clients made this check fail, because dsh-plan contains
// 127.0.0.1:8797 -- the PLAN endpoint's port, a different service entirely. The check must ask about the bridge's
// port, not about every port any client happens to mention.
const bridgeDefaultClients = [
  path.join(ASSETS, 'phone-tools', 'index.js'),
  path.join(ASSETS, 'mobile-settings', 'client.js'),
]

const called = []
for (const f of routeClients) {
  const text = fs.readFileSync(f, 'utf8')
  // Capture the WHOLE literal up to its closing quote. Measured failure of the first version: `[a-z-]+` stopped
  // at the first unexpected character, so a client asking for "/phone/restart-nodeX" was read as
  // "/phone/restart-node" -- the gate stayed green while the drift was real. A check that truncates its input
  // answers about something other than what it was given.
  for (const m of text.matchAll(/['"`](\/phone\/[A-Za-z0-9_\-/]*)/g)) called.push({ file: path.basename(f), route: m[1] })
}
for (const f of bridgeDefaultClients) {
  const text = fs.readFileSync(f, 'utf8')
  for (const m of text.matchAll(/127\.0\.0\.1:(\d+)/g)) called.push({ file: path.basename(f), port: m[1] })
}

const results = []
const check = (name, fn) => {
  try { fn(); results.push({ name, ok: true }) } catch (e) { results.push({ name, ok: false, note: String(e && e.message) }) }
}

check('壳侧至少声明了这些路由（读到了才谈得上比）✓', () => {
  assert.ok(routes.length >= 6, 'expected at least six /phone routes in PhoneBridge.kt, found ' + routes.length + ': ' + routes.join(', '))
  assert.ok(preferred, 'PREFERRED_PORT not found in PhoneBridge.kt')
})

check('★ 客户端打的每个端点，壳侧都真的有 ✓', () => {
  const unknown = []
  for (const c of called) {
    if (!c.route) continue
    if (!routes.includes(c.route)) unknown.push(c.file + ' calls ' + c.route)
  }
  assert.deepEqual(unknown, [], 'the shell has no such route: ' + unknown.join('; ') + '  (declared: ' + routes.join(', ') + ')')
})

check('★ 两边的端口一致（客户端默认 ＝ Kotlin 的 PREFERRED_PORT）✓', () => {
  const ports = new Set(called.filter((c) => c.port).map((c) => c.port))
  assert.ok(ports.size > 0, 'no port literal found in the client halves')
  assert.deepEqual([...ports], [preferred[1]], 'client defaults to ' + [...ports].join(',') + ' but the shell prefers ' + preferred[1])
})

check('settings 支持页面用到的两种方法（读 GET / 写 POST）✓', () => {
  assert.ok(routes.includes('/phone/settings'), 'no /phone/settings route')
  // The dispatcher takes the method as a parameter and branches on POST; assert that branch exists.
  assert.ok(/settings\(reader,\s*contentLength,\s*method\)/.test(kotlin), 'the settings route must receive the method')
  assert.ok(/if\s*\(method\s*==\s*"POST"\)/.test(kotlin), 'the settings handler must branch on POST')
})

check('未使用的壳侧路由只报告，不算失败 ✓', () => {
  const used = new Set(called.filter((c) => c.route).map((c) => c.route))
  const idle = routes.filter((r) => !used.has(r))
  assert.ok(true, 'idle: ' + (idle.length ? idle.join(', ') : 'none'))
})

/* ------------------------------------------------------------------ JSON field names */
// The routes can all match while the page still shows nothing, because the two halves also have to agree on the
// field names inside the replies.
//
// Measured twice while writing this. The first version stayed green on a mutated field name because its scan
// pattern truncated the literal; the second version stayed green because it only checked a hand-written EXPECTED
// list, so a name nobody had listed was never asked about. Both are the same failure: the check answered about
// something other than what it was given. The rule below is therefore DERIVED from the shell's own writes, with
// every exception named and justified -- no list of fields to keep in sync by hand.
const PASSTHROUGH_FIELDS = new Set([
  // `modelRoles` used to be here, justified by "the settings route echoes back whatever the page saved". The page
  // that saved it has been removed on the user's instruction because nothing read it, so the justification died
  // with the writer and the exception is gone. `persona` keeps the same justification and is still a live writer.
  'persona',      // the role card page saves this, and the settings route echoes every merged key back
  'multistep',    // the per-model multi-step switch the settings page saves, same echo, consumed by @local/dsh-plan
  'path',         // same: the settings reply reports the file it used
  'exists',
])
const clientReads = new Map()   // field -> where it was read
const note = (field, where) => { if (field) clientReads.set(field, where) }
for (const f of replyClients) {
  const text = fs.readFileSync(f, 'utf8')
  const base = path.basename(f)
  // Explicit name-based reads: optString('tier') and the like.
  for (const m of text.matchAll(/\.(?:optString|optBoolean|optInt)\('([A-Za-z][A-Za-z0-9_]*)'\)/g)) note(m[1], base + ' opt*')
  // Property reads on objects that come from a bridge reply. Local variables with other names (the role rows the
  // page builds itself) are deliberately not scanned, and that scoping is what keeps this rule honest.
  for (const m of text.matchAll(/\b(?:status|value|modules|m)\.([A-Za-z][A-Za-z0-9_]*)\b/g)) note(m[1], base + ' .' + m[1])
}
const kotlinWrites = new Set()
for (const m of kotlin.matchAll(/put\("([A-Za-z][A-Za-z0-9_]*)"/g)) kotlinWrites.add(m[1])

/** The top-level keys of the object literal that follows `marker`, found by matching braces.
 *
 *  Why this exists: a tool's render reads the RESULTS THE TOOL ITSELF PRODUCED (action, found, restarted...), which
 *  the shell never writes. Demanding those from PhoneBridge.kt asked the wrong server -- measured, and it reddened
 *  the moment a tool rendered its own status. Those fields are declared in the tool's own `output.schema.properties`,
 *  so the allowance is DERIVED from that declaration instead of being another hand-written list to keep in sync. */
function schemaKeys(text, marker = 'properties:') {
  const keys = new Set()
  let from = 0
  while (true) {
    const at = text.indexOf(marker, from)
    if (at === -1) break
    from = at + marker.length
    let depth = 0
    let started = false
    let buf = ''
    for (let i = from; i < text.length; i += 1) {
      const c = text[i]
      if (c === '{') { depth += 1; started = true; if (depth > 1) buf = ''; continue }
      if (c === '}') { depth -= 1; if (depth === 0) break; continue }
      if (!started) continue
      if (depth !== 1) continue
      buf += c
      const m = buf.match(/([A-Za-z][A-Za-z0-9_]*)\s*:/)
      if (m) { keys.add(m[1]); buf = '' }
    }
  }
  return keys
}
const ownResultKeys = new Set()
for (const f of routeClients.concat(replyClients)) {
  const text = fs.readFileSync(f, 'utf8')
  for (const k of schemaKeys(text)) ownResultKeys.add(k)
}

check('★ 客户端读的每个回复字段，壳侧都写了（例外只有明确列出的回声字段，或客户端自己产出的字段）✓', () => {
  const missing = []
  for (const [field, where] of clientReads) {
    if (kotlinWrites.has(field)) continue
    if (PASSTHROUGH_FIELDS.has(field)) continue
    if (ownResultKeys.has(field)) continue
    missing.push(field + ' (read at ' + where + ')')
  }
  assert.deepEqual(missing, [], 'the client reads fields that are neither written by the shell nor produced by the client: ' + missing.join('; ') +
    '   (shell writes: ' + [...kotlinWrites].sort().join(', ') + '   client-produced: ' + [...ownResultKeys].sort().join(', ') + ')')
})

check('门禁的输入面本身是有效的（读到了足够多的字段名）✓', () => {
  assert.ok(clientReads.size >= 6, 'only ' + clientReads.size + ' client field reads found; the scan may be broken: ' + [...clientReads.keys()].join(', '))
  assert.ok(kotlinWrites.size >= 8, 'only ' + kotlinWrites.size + ' kotlin field writes found: ' + [...kotlinWrites].join(', '))
  assert.ok(routes.length >= 6 && preferred, 'the route side of this file is not reading what it thinks it is')
})

let pass = 0
for (const r of results) {
  console.log('    ' + (r.ok ? 'PASS' : 'FAIL') + '  ' + r.name + (r.note ? '\n           ' + r.note : ''))
  if (r.ok) pass += 1
}
console.log('    bridge 契约自测：' + pass + '/' + results.length + ' 通过' + (pass === results.length ? ' ✓' : ' ✗'))
console.log('    壳侧路由：' + routes.join(', '))
process.exit(pass === results.length ? 0 : 1)
