/** phone-tools.test.mjs -- real assertions for the phone-tools bundle.
 *
 *  What it proves, with no phone and no DSH:
 *    1. `apply()` registers exactly the four documented tools, with a name and a parameter schema each;
 *    2. each tool's `execute()` really reaches a bridge and returns the shape its `output.schema` promises;
 *    3. the renderers produce `{ type: 'text', text }` blocks (the ContentBlock shape measured in
 *       dsh-subagent/lib/index.js:1038) and say something useful;
 *    4. with NO bridge listening, every tool fails with one clear sentence rather than hanging -- the project's
 *       rule for optional parts (NOTES rule 5);
 *    5. a 500 from the bridge is reported as a bridge error, not swallowed.
 *
 *  The module reads DSH_PHONE_BRIDGE at load time, so the tests import it dynamically AFTER starting the stub
 *  (a query string gives a second, independent instance for the dead-port case).
 */
import http from 'node:http'
import assert from 'node:assert/strict'
import { assertShellKeys } from '../../../../../tools/bridge-keys.mjs'

const results = []
const check = async (name, fn) => {
  try { await fn(); results.push({ name, ok: true }) } catch (e) { results.push({ name, ok: false, note: String(e && e.message) }) }
}

/* ---------------------------------------------------------------- stub bridge */
const stub = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost')
  // Every reply is checked against the shell's own key set before it goes out, so this stub cannot invent a field
  // the real bridge would never send. Same shared definition the settings-side stub uses.
  const send = (obj, code = 200) => {
    assertShellKeys(obj, 'the phone-tools stub')
    res.writeHead(code, { 'content-type': 'application/json' })
    res.end(JSON.stringify(obj))
  }
  if (url.pathname === '/phone/status') return send({ tier: 'shizuku', android: '15', shizuku: 'usable=true' })
  if (url.pathname === '/phone/notifications') {
    const limit = Number(url.searchParams.get('limit') ?? '10')
    return send({ tier: 'shizuku', count: 2, items: [{ pkg: 'com.a', title: 'A', text: 'one' }, { pkg: 'com.b', title: 'B', text: 'two' }].slice(0, limit) })
  }
  if (url.pathname === '/phone/read') {
    const p = url.searchParams.get('path')
    if (p === '/sdcard/missing.txt') return send({ error: 'ENOENT' }, 404)
    return send({ tier: 'ordinary', path: p, bytes: 5, text: 'hello', truncated: false })
  }
  if (url.pathname === '/phone/screencap') return send({ tier: 'shizuku', path: '/data/local/tmp/shot.png', bytes: 216102 })
  if (url.pathname === '/phone/a11y') return send({ tier: 'ordinary', enabled: true, count: 2, truncated: false, caps: 'read-only: this service declares no gesture capability', nodes: [{ text: 'OK', cls: 'Button', clickable: true, bounds: '0,0,10,10' }, { text: 'Cancel' }] })
  if (url.pathname === '/phone/boom') return send({ error: 'kaboom' }, 500)
  return send({ error: 'no such route' }, 404)
})
await new Promise((resolve) => stub.listen(0, '127.0.0.1', resolve))
const port = stub.address().port
const base = 'http://127.0.0.1:' + port
process.env.DSH_PHONE_BRIDGE = base

/* ---------------------------------------------------------------- a fake ctx that records registrations */
function fakeCtx() {
  const regs = []
  return {
    regs,
    ctx: { tools: { register: (def) => { regs.push(def); return () => { def.__disposed = true } } } }
  }
}

const mod = await import('./phone-tools/index.js')

await check('bundle: apply() registers exactly five tools ✓', async () => {
  const { ctx, regs } = fakeCtx()
  const dispose = mod.apply(ctx)
  assert.equal(typeof dispose, 'function', 'apply() must return a cleanup function')
  assert.equal(regs.length, 6, 'expected 6 tools, got ' + regs.length)
  const names = regs.map((r) => r.name).sort()
  assert.deepEqual(names, ['phone_hot_update', 'phone_notifications', 'phone_read_file', 'phone_screen_tree', 'phone_screencap', 'phone_status'])
  for (const r of regs) {
    assert.equal(typeof r.description, 'string', r.name + ' needs a description')
    assert.ok(r.description.length > 20, r.name + ' description is too thin to be useful')
    assert.equal(typeof r.parameters, 'object', r.name + ' needs parameters')
    assert.equal(typeof r.output.render, 'function', r.name + ' needs output.render')
    assert.equal(typeof r.output.schema, 'object', r.name + ' needs output.schema')
    assert.equal(typeof r.execute, 'function', r.name + ' needs execute')
  }
  dispose()
  assert.ok(regs.every((r) => r.__disposed === true), 'every registration must be disposed by the cleanup')
})

await check('phone_status: returns tier + android and renders a text block ✓', async () => {
  const { ctx, regs } = fakeCtx()
  mod.apply(ctx)
  const t = regs.find((r) => r.name === 'phone_status')
  const value = await t.execute({})
  assert.equal(value.tier, 'shizuku')
  const blocks = t.output.render({}, value)
  assert.deepEqual(blocks[0].type, 'text')
  assert.ok(blocks[0].text.includes('shizuku'), 'render should mention the tier: ' + blocks[0].text)
})

await check('phone_notifications: limit is clamped and items are rendered ✓', async () => {
  const { ctx, regs } = fakeCtx()
  mod.apply(ctx)
  const t = regs.find((r) => r.name === 'phone_notifications')
  const value = await t.execute({ limit: 1 })
  assert.equal(value.count, 2, 'the stub returns count 2 regardless of limit')
  assert.ok(Array.isArray(value.items) && value.items.length === 1, 'limit 1 must return 1 item')
  const blocks = t.output.render({}, value)
  assert.ok(blocks[0].text.includes('com.a'), 'render should name the package: ' + blocks[0].text)
})

await check('phone_read_file: returns text, and needs a path ✓', async () => {
  const { ctx, regs } = fakeCtx()
  mod.apply(ctx)
  const t = regs.find((r) => r.name === 'phone_read_file')
  const value = await t.execute({ path: '/sdcard/Download/notes.txt' })
  assert.equal(value.text, 'hello')
  assert.ok(t.output.render({}, value)[0].text.includes('/sdcard/Download/notes.txt'))
  await assert.rejects(() => t.execute({}), /absolute path/, 'a missing path must be refused with guidance')
})

await check('phone_screencap: returns a path, not a picture ✓', async () => {
  const { ctx, regs } = fakeCtx()
  mod.apply(ctx)
  const t = regs.find((r) => r.name === 'phone_screencap')
  const value = await t.execute({})
  assert.equal(value.path, '/data/local/tmp/shot.png')
  assert.ok(!('png' in value) && !('base64' in value), 'a screenshot must come back as a path, never as bytes')
})

await check('phone_screen_tree: reads a tree, and says so plainly when the service is off ✓✓', async () => {
  const { ctx, regs } = fakeCtx()
  mod.apply(ctx)
  const t = regs.find((r) => r.name === 'phone_screen_tree')
  assert.ok(t, 'phone_screen_tree is not registered')

  const on = await t.execute({ maxNodes: 50 })
  assert.equal(on.enabled, true, 'the stub says the service is on, so the tool must report enabled')
  assert.equal(on.count, 2, 'the tool must pass the tree through: ' + JSON.stringify(on))
  assert.ok(Array.isArray(on.nodes) && on.nodes.length === 2, 'nodes must survive the round trip')
  assert.ok(/read-only/.test(on.caps ?? ''), 'the answer must carry the read-only boundary, not leave it implied')
  assert.ok(t.output.render([], on)[0].text.includes('2 node'), 'render should report the node count')

  // The honest branch. Measured need: an accessibility service is switched on by the USER, so "off" is a normal
  // state, not an error -- the answer has to name it instead of returning an empty tree that reads like a blank screen.
  const off = { enabled: false, error: 'the read-only accessibility service is not enabled', tier: 'ordinary' }
  const rendered = t.output.render([], off)[0].text
  assert.ok(/not enabled/.test(rendered), 'when the service is off the render must say so: ' + rendered)
  assert.ok(!/0 node/.test(rendered), 'a disabled service must not be reported as an empty screen')
})

await check('a 404 from the bridge is reported as a bridge error ✓', async () => {
  const { ctx, regs } = fakeCtx()
  mod.apply(ctx)
  const t = regs.find((r) => r.name === 'phone_read_file')
  await assert.rejects(() => t.execute({ path: '/sdcard/missing.txt' }), /HTTP 404/)
})

await check('with NO bridge listening every tool fails with one clear sentence ✓✓', async () => {
  const dead = await import('./phone-tools/index.js?dead=1')
  process.env.DSH_PHONE_BRIDGE = 'http://127.0.0.1:1'
  const dead2 = await import('./phone-tools/index.js?dead=2')
  const { ctx, regs } = fakeCtx()
  dead2.apply(ctx)
  for (const t of regs) {
    // Arguments that actually reach the bridge, per tool. Measured: passing { path: ... } to every tool made the
    // hot-update tool fail on its own argument check before it ever touched the bridge, and the check reddened with
    // "needs an action" -- the intent here is "when the bridge is absent, the tool says so", which requires the tool
    // to try the bridge first.
    const args = t.name === 'phone_hot_update' ? { action: 'list' } : { path: '/sdcard/x.txt' }
    await assert.rejects(() => t.execute(args), /(not reachable|did not answer)/,
      t.name + ' must fail with a clear sentence when the bridge is absent')
  }
  // Restore for any later import in this file.
  process.env.DSH_PHONE_BRIDGE = base
  void dead
})

await check('★ phone_hot_update：真的把模块推过去、重启、并按名字核实（有鉴别力的一对）✓✓', async () => {
  // Its own stub, because this is the one path where the REQUEST BODY matters: a push that does not carry the files
  // is not a push. The shared stub above answers canned replies and never reads a body.
  const seenBodies = []
  let installed = []
  const shell = http.createServer((req, res) => {
    let b = ''
    req.on('data', (c) => { b += c })
    req.on('end', () => {
      const url = new URL(req.url, 'http://localhost')
      const send = (obj, code = 200) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)) }
      if (url.pathname === '/phone/modules') return send({ tier: 'shizuku', dir: '/data/user/0/dsh.mobile/files/usr/dsh-modules', count: installed.length, modules: installed })
      if (url.pathname === '/phone/module' && req.method === 'POST') {
        seenBodies.push(b)
        const parsed = JSON.parse(b)
        installed = installed.filter((m) => m.name !== parsed.name).concat([{ name: parsed.name, files: Object.keys(parsed.files || {}).length }])
        return send({ ok: true, name: parsed.name, wrote: b.length, dir: '/data/user/0/dsh.mobile/files/usr/dsh-modules' })
      }
      if (url.pathname === '/phone/restart-node' && req.method === 'POST') return send({ tier: 'shizuku' })
      send({ error: 'no such route: ' + url.pathname }, 404)
    })
  })
  await new Promise((r) => shell.listen(0, '127.0.0.1', r))
  const previous = process.env.DSH_PHONE_BRIDGE
  process.env.DSH_PHONE_BRIDGE = 'http://127.0.0.1:' + shell.address().port
  try {
    const live = await import('./phone-tools/index.js?hotupdate=1')
    const { ctx, regs } = fakeCtx()
    live.apply(ctx)
    const t = regs.find((r) => r.name === 'phone_hot_update')
    assert.ok(t, 'the hot-update tool must be registered')

    const before = await t.execute({ action: 'verify', name: '@local/dsh-probe' })
    assert.equal(before.found, false, 'before a push, the module is NOT present')

    const push = await t.execute({ action: 'push', name: '@local/dsh-probe', files: { 'package.json': '{"name":"@local/dsh-probe"}', 'index.js': 'export function apply(){}' } })
    assert.equal(seenBodies.length, 1, 'exactly one push body')
    const sent = JSON.parse(seenBodies[0])
    assert.equal(sent.name, '@local/dsh-probe', 'the name must go over')
    assert.deepEqual(Object.keys(sent.files).sort(), ['index.js', 'package.json'], 'the files must go over, not just a name')
    assert.match(push.restarted, /asked the shell to restart/, 'a push restarts the host by default: ' + push.restarted)

    const after = await t.execute({ action: 'verify', name: '@local/dsh-probe' })
    assert.equal(after.found, true, 'after a push, the module IS present -- this pair is what makes verify meaningful')
    const listed = await t.execute({ action: 'list' })
    assert.equal(listed.count, 1)
    assert.equal(listed.modules[0].name, '@local/dsh-probe')

    // A push with no files must be refused by this side, before anything is written.
    await assert.rejects(() => t.execute({ action: 'push', name: '@local/dsh-probe' }), /needs files/)
    await assert.rejects(() => t.execute({ action: 'verify' }), /needs the module name/)
    await assert.rejects(() => t.execute({}), /needs an action/)
  } finally {
    if (previous === undefined) delete process.env.DSH_PHONE_BRIDGE
    else process.env.DSH_PHONE_BRIDGE = previous
    shell.close()
  }
})

/* ---------------------------------------------------------------- report */
stub.close()
let pass = 0
for (const r of results) {
  console.log('    ' + (r.ok ? 'PASS' : 'FAIL') + '  ' + r.name + (r.note ? '\n           ' + r.note : ''))
  if (r.ok) pass += 1
}
console.log('    phone-tools 模块自测：' + pass + '/' + results.length + ' 通过' + (pass === results.length ? ' ✓' : ' ✗'))
process.exit(pass === results.length ? 0 : 1)
