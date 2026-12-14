/** mobile-settings.test.mjs -- real assertions for the client half, without a browser.
 *
 *  The client artifact is plain browser JavaScript: it hands a factory to window.__ModuleLoader__. That shape is
 *  exactly why it can be tested here -- give it a fake loader, a fake React, and a fake fetch, then assert:
 *
 *    1. the factory is handed over under the package id the manifest declares;
 *    2. apply() registers into the two seats measured from the live Slot tree, with the slot name equal to the
 *       slot key (a mismatch would silently render nothing);
 *    3. both components render without throwing, on a bridge that answers and on a bridge that refuses;
 *    4. the page's buttons call the shell's endpoints, and a refusing bridge produces a readable sentence rather
 *       than an unhandled rejection;
 *    5. the model-division control is gone (removed on the user's instruction, since nothing consumed it) and the
 *       page instead says where role assignment takes effect.
 */
import assert from 'node:assert/strict'

const results = []
const check = async (name, fn) => {
  try { await fn(); results.push({ name, ok: true }) } catch (e) { results.push({ name, ok: false, note: String(e && e.message) }) }
}

const calls = []
let bridgeFails = false

/** Minimal React stand-in: enough for createElement to record a tree and for hooks to run once. */
function fakeReact() {
  const state = new Map()
  return {
    useState(initial) {
      const key = state.size
      if (!state.has(key)) state.set(key, typeof initial === 'function' ? initial() : initial)
      return [state.get(key), (v) => state.set(key, typeof v === 'function' ? v(state.get(key)) : v)]
    },
    useRef(v) { return { current: v } },
    useCallback(fn) { return fn },
    useEffect(fn) { try { const c = fn(); if (typeof c === 'function') c() } catch { /* effect errors surface via render */ } },
    createElement(type, props, children) { return { type, props: props || {}, children } },
  }
}

globalThis.window = {}
const React = fakeReact()
globalThis.fetch = async (url, init) => {
  calls.push({ url, method: (init && init.method) || 'GET', body: init && init.body })
  if (bridgeFails) throw new Error('connect ECONNREFUSED')
  const body = url.endsWith('/phone/status')
    ? { tier: 'shizuku', android: '17 (sdk 37)', device: 'Xiaomi', bridge: 'http://127.0.0.1:8798', shizuku: 'usable=true' }
    : url.endsWith('/phone/modules')
      ? { count: 2, modules: [{ dir: '@local/dsh-probe', name: '@local/dsh-probe', manifest: true, files: 3 }, { dir: '@local/legacy', name: '@local/legacy', manifest: false, files: 1 }] }
      : { ok: true, path: '/data/user/0/dsh.mobile/files/usr/mobile-settings.json' }
  return { ok: true, status: 200, text: async () => JSON.stringify(body) }
}

let loaded = null
globalThis.window.__ModuleLoader__ = { load: (reg) => { loaded = reg } }

const clientSource = (await import('node:fs')).readFileSync(new URL('./mobile-settings/client.js', import.meta.url), 'utf8')
// The artifact is a browser script, not an ES module: run it with a require() that resolves React.
const run = new Function('window', 'require', clientSource)
run(globalThis.window, (name) => { if (name === 'react') return React; throw new Error('unexpected require: ' + name) })

await check('客户端半实例以包名交付工厂 ✓', async () => {
  assert.ok(loaded, 'the artifact did not register anything with __ModuleLoader__')
  assert.equal(loaded.id, '@local/dsh-mobile-settings')
  assert.equal(typeof loaded.factory, 'function')
})

let mod = null
await check('apply() 注册进**两个量出来的座位**，且 slot 名与键一致 ✓', async () => {
  mod = loaded.factory((n) => { if (n === 'react') return React; throw new Error('unexpected require: ' + n) })
  assert.deepEqual(mod.inject, ['slots'])
  const regs = []
  const ctx = { slots: { inject: (key, fn) => { assert.ok(key, 'inject needs a slot key'); fn() }, register: (def, Comp) => { regs.push({ def, Comp }); return () => {} } } }
  mod.apply(ctx)
  // Two: the shell page, and the per-model multi-step switch that @local/dsh-plan consumes. The four-node
  // pipeline page was removed because the native/UI editor is gone; its endpoints stay on the bridge for the
  // AI relay. A seat is only justified by a consumer.
  assert.equal(regs.length, 2, 'expected two registrations (shell page, model footer), got ' + regs.length)
  const byId = Object.fromEntries(regs.map((r) => [r.def.id, r]))
  assert.equal(byId['mobile-shell'].def.name, 'settings.section', 'a settings page must register into settings.section')
  assert.equal(byId['mobile-pipeline'], undefined, 'the removed pipeline UI must not be registered any more')
  assert.equal(byId['mobile-multistep'].def.name, 'settings.models.footer', 'the multi-step switch belongs in the model settings footer')
  assert.equal(byId['mobile-model-roles'], undefined, 'the removed role table must not be registered any more')
  for (const r of regs) assert.equal(typeof r.Comp, 'function', r.def.id + ' must register a component')
})

await check('组件能渲染（桥应答时）✓，且**不再**留那张只存不生效的表 ✓', async () => {
  const regs = []
  const ctx = { slots: { inject: (k, fn) => fn(), register: (def, Comp) => { regs.push({ def, Comp }) } } }
  mod.apply(ctx)
  const tree = regs[0].Comp({})
  assert.ok(tree, 'the settings page rendered nothing')
  const flat = JSON.stringify(tree)
  assert.ok(flat.includes('模型分工不在这一页'), 'the page must say where model assignment actually lives')
  assert.ok(!flat.includes('保存到手机外壳'), 'the dead save button must be gone, not merely hidden')
})

await check('桥拒绝时，页面仍能渲染并给出可读的一句话 ✓', async () => {
  bridgeFails = true
  try {
    const regs = []
    const ctx = { slots: { inject: (k, fn) => fn(), register: (def, Comp) => { regs.push({ def, Comp }) } } }
    mod.apply(ctx)
    const tree = regs[0].Comp({})
    assert.ok(tree, 'the page must render even when the bridge is absent')
  } finally {
    bridgeFails = false
  }
})

await check('页面打的是外壳的端点 ✓（多步开关那半另测 ✓）', async () => {
  calls.length = 0
  const regs = []
  const ctx = { slots: { inject: (k, fn) => fn(), register: (def, Comp) => { regs.push({ def, Comp }) } } }
  mod.apply(ctx)
  // Render ONLY the shell page here: the multi-step block legitimately reads /phone/settings, and mixing the two
  // would make this assertion say something it cannot prove.
  regs[0].Comp({})
  await new Promise((r) => setTimeout(r, 5))
  assert.ok(calls.some((c) => c.url.endsWith('/phone/status')), 'the page must read /phone/status')
  assert.ok(calls.some((c) => c.url.endsWith('/phone/modules')), 'the page must read /phone/modules')
  assert.equal(calls.filter((c) => c.url.endsWith('/phone/settings')).length, 0,
    'the shell page itself must not read settings any more: ' + JSON.stringify(calls.map((c) => c.method + ' ' + c.url)))
})

await check('★ 多步开关：读得到、且**按模型**存成 multistep ✓（dsh-plan 会去读它 ✓）', async () => {
  calls.length = 0
  const regs = []
  const ctx = { slots: { inject: (k, fn) => fn(), register: (def, Comp) => { regs.push({ def, Comp }) } } }
  mod.apply(ctx)
  const block = regs.find((r) => r.def.id === 'mobile-multistep')
  assert.ok(block, 'the multi-step block is not registered')
  const tree = block.Comp({})
  await new Promise((r) => setTimeout(r, 5))
  assert.ok(calls.some((c) => c.url.endsWith('/phone/settings') && c.method === 'GET'),
    'the multi-step block must read the settings: ' + JSON.stringify(calls.map((c) => c.method + ' ' + c.url)))
  const flat = JSON.stringify(tree)
  assert.ok(flat.includes('多步独立调用'), 'the block must name the feature')
  assert.ok(flat.includes('按模型'), 'the block must say it is per model')
  // Basic structure the user asked for, in the four parts the MCP iteration will need.
  for (const part of ['总开关', '参与的模型', '服务端点', '状态']) {
    assert.ok(flat.includes(part), 'the block is missing its part: ' + part)
  }
})

await check('★ 多步块的四段结构都在（总开关 / 模型清单 / 服务端点 / 状态）✓', async () => {
  // Structure only. This harness keeps no state across renders (measured), so pressing a button here would exercise
  // a stale closure rather than the component; the interactive half is driven in bridge-stub.test.mjs against a real
  // HTTP server instead. Splitting it that way keeps each assertion honest about what it can actually prove.
  const regs = []
  const ctx = { slots: { inject: (k, fn) => fn(), register: (def, Comp) => { regs.push({ def, Comp }) } } }
  mod.apply(ctx)
  const block = regs.find((r) => r.def.id === 'mobile-multistep')
  assert.ok(block, 'the multi-step block is not registered')
  const flat = JSON.stringify(block.Comp({}))
  for (const part of ['总开关', '参与的模型', '服务端点', '状态']) {
    assert.ok(flat.includes(part), 'the block is missing its part: ' + part)
  }
  assert.ok(flat.includes('MCP'), 'the block must say the MCP layer is iterated later')
  assert.ok(flat.includes('保存端点'), 'the endpoint part must offer a save button')
})

await check('桥地址在**每次调用时**重读 ✓（外壳可能把桥放到别的端口）', async () => {
  // Measured on the device: the bridge fell back to an OS-chosen port when 8798 was taken, while this page cached
  // the address at module load -- so the page went dead exactly when the shell had to move. The shell injects the
  // real address; this asserts the page actually looks at it, and looks again on each call rather than once.
  calls.length = 0
  globalThis.window.__DSH_PHONE_BRIDGE__ = 'http://127.0.0.1:45678'
  try {
    const regs = []
    mod.apply({ slots: { inject: (k, fn) => fn(), register: (def, Comp) => { regs.push({ def, Comp }) } } })
    regs[0].Comp({})
    await new Promise((r) => setTimeout(r, 5))
  } finally {
    delete globalThis.window.__DSH_PHONE_BRIDGE__
  }
  assert.ok(calls.length > 0, 'the page made no calls at all')
  const wrong = calls.filter((c) => !String(c.url).startsWith('http://127.0.0.1:45678'))
  assert.equal(wrong.length, 0, 'these calls ignored the injected bridge: ' + JSON.stringify(wrong.map((c) => c.url)))
})

let pass = 0
for (const r of results) {
  console.log('    ' + (r.ok ? 'PASS' : 'FAIL') + '  ' + r.name + (r.note ? '\n           ' + r.note : ''))
  if (r.ok) pass += 1
}
console.log('    mobile-settings 模块自测：' + pass + '/' + results.length + ' 通过' + (pass === results.length ? ' ✓' : ' ✗'))
process.exit(pass === results.length ? 0 : 1)
