/** bridge-stub.test.mjs -- the settings page against a REAL HTTP bridge, on the PC.
 *
 *  Why this exists: mobile-settings.test.mjs drives the client with a fake fetch, which proves the wiring but not
 *  the socket path -- URL building, JSON parsing over the wire, error branches. This test starts a real HTTP
 *  server and lets the client's own code talk to it.
 *
 *  The stub cannot invent fields: its replies are built from the key set extracted from PhoneBridge.kt. So a
 *  reply that satisfies the client but not the shell is impossible by construction, and the triangle
 *  (client -> stub -> Kotlin keys) holds without a phone.
 *
 *  The client finds the stub through window.__DSH_PHONE_BRIDGE__, which is the same hook a shell would use if it
 *  ever had to fall back to an OS-chosen port. Testing it here means that hook is not decoration.
 *
 *  Assertions:
 *    1. the page really fetches /phone/status and /phone/modules over HTTP and receives parseable JSON;
 *    2. the values reach the component's state (the tier string appears in a state update);
 *    3. the model-division control is GONE as the user instructed, and the page says where role assignment
 *       actually lives -- so nothing in the shell stores a value that no code consumes;
 *    4. a bridge that answers HTTP 500 is reported as a readable sentence, not a crash;
 *    5. the stub's own key set comes from PhoneBridge.kt (guarding the guard).
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import { readBridgeKeys, PASSTHROUGH } from '../../../../../tools/bridge-keys.mjs'

// One shared definition of which fields the shell writes, plus the narrow exception list. Read from
// PhoneBridge.kt, so this stub cannot invent a field the real bridge would never send.
const { kotlinKeys } = readBridgeKeys()
const CLIENT = 'D:\\AI\\mobile-shell\\shell\\app\\src\\main\\assets\\mobile-settings\\client.js'

const results = []
const check = async (name, fn) => {
  try { await fn(); results.push({ name, ok: true }) } catch (e) { results.push({ name, ok: false, note: String(e && e.message) }) }
}

/** A reply that only uses keys the shell actually writes.
 *
 *  Both the key set and the passthrough exceptions now come from tools/bridge-keys.mjs, so this stub and the
 *  phone-tools stub cannot drift from each other or from PhoneBridge.kt. */
const reply = (pairs) => {
  const o = {}
  for (const [k, v] of Object.entries(pairs)) {
    if (k === '__error') continue
    if (!kotlinKeys.has(k) && !PASSTHROUGH.has(k)) throw new Error('the stub tried to send a field the shell never writes: ' + k)
    o[k] = v
  }
  return o
}

let failNext = false
const seen = []
const server = http.createServer((req, res) => {
  let body = ''
  req.on('data', (c) => { body += c })
  req.on('end', () => {
    seen.push({ url: req.url, method: req.method, body })
    const send = (obj, code = 200) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)) }
    if (failNext) return send({ __error: 'boom' }, 500)
    if (req.url === '/phone/status') return send(reply({ tier: 'shizuku', android: '17 (sdk 37)', device: 'Xiaomi', bridge: 'http://127.0.0.1:8798', shizuku: 'usable=true' }))
    if (req.url === '/phone/modules') return send(reply({ dir: '/data/user/0/dsh.mobile/files/usr/dsh-modules', count: 1, modules: [] }))
    // The settings route stays reachable (dsh-persona's card page uses it). It now also carries the per-model
    // multi-step object, because that is what the shell echoes back for a page that saved one.
    if (req.url.startsWith('/phone/settings')) {
      if (req.method === 'POST') {
        let parsed = {}
        try { parsed = JSON.parse(body) } catch { }
        return send(reply({ ok: true, path: '/data/user/0/dsh.mobile/files/usr/mobile-settings.json', persona: parsed.persona || {}, multistep: parsed.multistep || {} }))
      }
      return send(reply({ path: '/data/user/0/dsh.mobile/files/usr/mobile-settings.json', exists: true,
        multistep: { enabled: true, models: ['deepseek-chat'], endpoint: 'http://127.0.0.1:9911/plan' } }))
    }
    if (req.url === '/phone/restart-node') return send(reply({ tier: 'shizuku' }))
    if (req.url === '/phone/shizuku') return send(reply({ tier: 'shizuku' }))
    if (req.url.startsWith('/phone/trace')) {
      const code = (req.url.match(/code=([A-Z0-9]+)/) ?? [])[1]
      const items = [JSON.stringify({ runCode: code || 'RAAAAAA', ok: true, at: 1 }), JSON.stringify({ runCode: 'RBBBBBB', ok: false, reason: 'unreachable' })]
      return send(reply({ ok: true, path: '/data/user/0/dsh.mobile/files/usr/run-codes.jsonl', count: items.length, items }))
    }
    send({ error: 'no such phone endpoint: ' + req.url })
  })
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const base = 'http://127.0.0.1:' + server.address().port

/** Minimal React stand-in that records every state update, so a value reaching state can be asserted.
 *
 *  Hooks are keyed by COMPONENT NAME plus hook index, not by how many entries already exist. Measured: the first
 *  version used the map size as the key, so on the second render every key shifted and the state read back as
 *  undefined -- the harness was wrong, not the page. Function components are expanded the way a renderer does. */
function fakeReact() {
  const state = new Map()
  const updates = []
  let hookIndex = 0
  let currentComponent = 'root'
  const react = {
    updates,
    useState(initial) {
      const key = currentComponent + '#' + hookIndex
      hookIndex += 1
      if (!state.has(key)) state.set(key, typeof initial === 'function' ? initial() : initial)
      return [state.get(key), (v) => {
        const next = typeof v === 'function' ? v(state.get(key)) : v
        state.set(key, next)
        updates.push(next)
      }]
    },
    useRef(v) { return { current: v } },
    useCallback(fn) { return fn },
    useEffect(fn) { try { const c = fn(); if (typeof c === 'function') c() } catch { } },
    createElement(type, props, children) {
      if (typeof type === 'function') {
        const savedIndex = hookIndex
        const savedComponent = currentComponent
        hookIndex = 0
        currentComponent = type.name || 'anon'
        try {
          return type(Object.assign({}, props || {}, { children }))
        } finally {
          hookIndex = savedIndex
          currentComponent = savedComponent
        }
      }
      return { type, props: props || {}, children }
    },
  }
  return react
}

const React = fakeReact()
globalThis.window = { __DSH_PHONE_BRIDGE__: base }
let loaded = null
globalThis.window.__ModuleLoader__ = { load: (reg) => { loaded = reg } }
const source = fs.readFileSync(CLIENT, 'utf8')
new Function('window', 'require', source)(globalThis.window, (n) => { if (n === 'react') return React; throw new Error('unexpected require: ' + n) })
const mod = loaded.factory((n) => { if (n === 'react') return React; throw new Error('unexpected require: ' + n) })

const registered = []
mod.apply({ slots: { inject: (k, fn) => fn(), register: (def, Comp) => registered.push({ def, Comp }) } })
const page = registered.find((r) => r.def.id === 'mobile-shell').Comp
// The second seat is the per-model multi-step switch. It is looked up by id, and the lookup asserts below: a silent
// undefined would make every assertion built on it pass by throwing somewhere else.
const multistep = registered.find((r) => r.def.id === 'mobile-multistep').Comp

const settle = () => new Promise((r) => setTimeout(r, 60))

await check('① 页面通过**真 HTTP** 读到状态与模块（不是假 fetch）✓', async () => {
  seen.length = 0
  page({})
  await settle()
  const urls = seen.map((s) => s.url)
  assert.ok(urls.includes('/phone/status'), 'the page never fetched /phone/status: ' + urls.join(','))
  assert.ok(urls.includes('/phone/modules'), 'the page never fetched /phone/modules: ' + urls.join(','))
})

await check('② 读到的值真的进了组件状态（tier 出现在一次状态更新里）✓', async () => {
  React.updates.length = 0
  page({})
  await settle()
  const flat = JSON.stringify(React.updates)
  assert.ok(flat.includes('shizuku'), 'no state update carried the tier: ' + flat.slice(0, 200))
})

/** Walk the rendered tree for a button whose label matches, so the test can press it like a user would. */
const findButton = (node, label) => {
  if (!node || typeof node !== 'object') return null
  const kids = Array.isArray(node.children) ? node.children.flat(4) : (node.children === undefined ? [] : [node.children])
  if (node.type === 'button' && JSON.stringify(kids).includes(label)) return node
  for (const k of kids) { const found = findButton(k, label); if (found) return found }
  return null
}

await check('③ 模型分工那控件**真的取缔了**，且页面说明该去哪儿做 ✓', async () => {
  seen.length = 0
  const tree = page({})
  await settle()
  // The dead control must be absent as a control, not merely disabled: no save button anywhere in the tree.
  assert.equal(findButton(tree, '保存到手机外壳'), null, 'the dead save button is still rendered')
  // And the user must be told where the working equivalent lives, rather than left guessing.
  const flat = JSON.stringify(tree)
  assert.ok(flat.includes('模型分工不在这一页'), 'the page must say where role assignment actually takes effect')
  // Nothing on the page should touch /phone/settings any more -- that is what "removed" has to mean.
  assert.equal(seen.filter((s) => s.url.startsWith('/phone/settings')).length, 0,
    'the page still talks to /phone/settings: ' + JSON.stringify(seen.map((s) => s.method + ' ' + s.url)))
})

await check('④ 桥回 500 时，页面给出**可读的一句**而不是崩 ✓', async () => {
  failNext = true
  try {
    React.updates.length = 0
    page({})
    await settle()
    const flat = JSON.stringify(React.updates)
    assert.ok(flat.includes('HTTP 500'), 'a 500 was not surfaced as a readable message: ' + flat.slice(0, 240))
  } finally {
    failNext = false
  }
})

await check('⑤ 桩的字段全部来自 PhoneBridge.kt（守卫的守卫）✓', async () => {
  assert.ok(kotlinKeys.size >= 8, 'extracted too few shell keys: ' + [...kotlinKeys].join(','))
  assert.throws(() => reply({ tier: 'x', inventedField: 'y' }), /never writes/, 'the stub must refuse to send a field the shell does not write')
  // And the exceptions stay narrow: a name that is neither written nor listed must be refused.
  assert.throws(() => reply({ modelRolesX: {} }), /never writes/)
})

await check('⑥ 痕迹查询：按码去问外壳，并把结果渲染出来 ✓', async () => {
  seen.length = 0
  const tree = page({})
  await settle()
  const input = (function find(node) {
    if (!node || typeof node !== 'object') return null
    const kids = Array.isArray(node.children) ? node.children.flat(4) : (node.children === undefined ? [] : [node.children])
    if (node.type === 'input' && node.props && node.props.placeholder && String(node.props.placeholder).includes('R7K2M4')) return node
    for (const k of kids) { const f = find(k); if (f) return f }
    return null
  })(tree)
  assert.ok(input, 'the page must offer a place to type a run code')
  input.props.onChange({ target: { value: 'R7K2M4' } })
  // Render again. A real React re-renders after setState, which is what gives the button a closure carrying the
  // new code; this harness keeps state between renders but does not re-render by itself, so the test does it. The
  // first version pressed the OLD button and the request went out without any code -- the harness was wrong, not
  // the page.
  const rerendered = page({})
  const button = findButton(rerendered, '查痕迹')
  assert.ok(button && typeof button.props.onClick === 'function', 'no trace lookup button found')
  button.props.onClick()
  await settle()
  const asked = seen.find((s) => s.url.startsWith('/phone/trace'))
  assert.ok(asked, 'the lookup never asked the shell for the trail')
  assert.ok(asked.url.includes('code=R7K2M4'), 'the code was not passed on: ' + asked.url)
  const flat = JSON.stringify(React.updates)
  assert.ok(flat.includes('RAAAAAA') || flat.includes('RBBBBBB'), 'the returned lines never reached the rendered state: ' + flat.slice(0, 240))
})

server.close()
await check('⑦ 多步块的四段结构都在渲染结果里 ✓（拉取与保存的**行为**由 dsh-plan 那条断言与真机往返证明）', async () => {
  // Honest about the limit of this harness, measured twice while writing it: it renders synchronously and keeps no
  // state across renders, so a button pressed here would run a stale closure and an effect that fetches would be
  // invisible. What this CAN prove is that the structure the user asked for is really rendered, with the parts the
  // later MCP iteration will need. The behaviour is proven elsewhere: dsh-plan's live-settings assertion drives
  // settings file -> gate, and the device round trip proved the shell stores and echoes `multistep`.
  const tree = React.createElement(multistep)
  const flat = JSON.stringify(tree)
  for (const part of ['总开关', '参与的模型', '服务端点', '状态']) {
    assert.ok(flat.includes(part), 'the block is missing its part: ' + part)
  }
  assert.ok(flat.includes('MCP'), 'the block must say the MCP layer is iterated later')
  assert.ok(findButton(tree, '保存端点') === null || typeof findButton(tree, '保存端点').props.onClick === 'function',
    'if the endpoint save button renders, it must carry a handler')
  assert.ok(findButton(tree, '加入清单'), 'the model list part must offer an add button')
})

let pass = 0
for (const r of results) {
  console.log('    ' + (r.ok ? 'PASS' : 'FAIL') + '  ' + r.name + (r.note ? '\n           ' + r.note : ''))
  if (r.ok) pass += 1
}
console.log('    bridge 桩上联调：' + pass + '/' + results.length + ' 通过' + (pass === results.length ? ' ✓' : ' ✗'))
process.exit(pass === results.length ? 0 : 1)
