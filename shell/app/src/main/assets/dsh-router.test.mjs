/** dsh-router.test.mjs -- the routing policy, asserted without a credential and without a model.
 *
 *  The point of this bundle's shape is that the verifiable part is the part that matters: the order a role tries
 *  providers in, what happens after a failure, and that each attempt can be recorded. None of that needs a key.
 *
 *    1. the table is read tolerantly, and entries naming an unknown provider are dropped rather than trusted;
 *    2. a role's preferred order comes first, and providers it did not name follow as a last resort -- otherwise a
 *       role with one preferred provider would have nowhere to go, and "fallback" would be a word, not a behaviour;
 *    3. already-failed providers are skipped, and the attempt list is bounded by `attempts`;
 *    4. exhausting every provider says so plainly instead of returning an empty list with no explanation;
 *    5. an unknown role is refused with the configured roles named;
 *    6. recording an attempt goes to the shell bridge, and a missing or refusing bridge never fails the attempt.
 */
import assert from 'node:assert/strict'
import http from 'node:http'

const results = []
const check = async (name, fn) => {
  try { await fn(); results.push({ name, ok: true }) } catch (e) { results.push({ name, ok: false, note: String(e && e.message) }) }
}

const mod = await import('./dsh-router/index.js')

const CONFIG = {
  routing: {
    attempts: 2,
    providers: [
      { name: 'zhipu', endpoint: 'https://open.bigmodel.cn/api/paas/v4', keyEnv: 'ZHIPU_API_KEY' },
      { name: 'siliconflow', endpoint: 'https://api.siliconflow.cn/v1', keyEnv: 'SILICONFLOW_API_KEY' },
      { name: 'kimi', endpoint: 'https://api.moonshot.cn/v1', keyEnv: 'MOONSHOT_API_KEY' },
    ],
    roles: {
      json: { prefer: ['zhipu', 'siliconflow'], model: 'glm-4-flash-250414' },
      long: { prefer: ['siliconflow'] },
      ghost: { prefer: ['nowhere'] },
    },
  },
}

await check('① 读表宽容：未列在 providers 里的名字被丢弃，attempts 被夹紧 ✓', async () => {
  const r = mod.readRouting(CONFIG)
  assert.equal(r.providers.length, 3)
  assert.equal(r.roles.json.prefer.join(','), 'zhipu,siliconflow')
  assert.deepEqual(r.roles.ghost.prefer, [], 'a preference naming an unknown provider must be dropped, not trusted')
  const tight = mod.readRouting({ routing: { attempts: 999, timeoutMs: 1, providers: [{ name: 'a' }], roles: {} } })
  assert.equal(tight.attempts, 10, 'attempts must be clamped')
  assert.equal(tight.timeoutMs, 1000, 'timeout must be clamped from below')
  assert.equal(mod.readRouting(undefined).providers.length, 0, 'a missing config must read as empty, not throw')
})

await check('② ★ 首选在前，未点名的提供商殿后（否则"兜底"只是名词）✓✓', async () => {
  const r = mod.readRouting(CONFIG)
  const e = mod.routeOrder(r, 'long')
  assert.deepEqual(e.order.map((o) => o.name), ['siliconflow', 'zhipu'], 'a one-provider role still needs a next step')
  assert.equal(e.order[0].keyEnv, 'SILICONFLOW_API_KEY', 'the entry must carry how the key is found')
  assert.equal(e.order[0].endpoint, 'https://api.siliconflow.cn/v1')
  const j = mod.routeOrder(r, 'json')
  assert.deepEqual(j.order.map((o) => o.name), ['zhipu', 'siliconflow'], 'the role order wins, bounded by attempts')
  assert.equal(j.order[0].model, 'glm-4-flash-250414', 'the role model rides along')
})

await check('③ 已失败的会被跳过，未点名的仍殿后，且清单受 attempts 限制 ✓', async () => {
  const r = mod.readRouting(CONFIG)
  const e = mod.routeOrder(r, 'json', ['zhipu'])
  // attempts is 2, so: the role's remaining preference (siliconflow), then the last resort (kimi). The first
  // version of this test expected only siliconflow -- it had narrowed its own expectation to the preferred list,
  // which contradicts check 2. The code was right.
  assert.deepEqual(e.order.map((o) => o.name), ['siliconflow', 'kimi'])
  assert.equal(e.order.length, 2, 'attempts bounds the list')
  assert.deepEqual(e.skipped, ['zhipu'])
  const none = mod.routeOrder(r, 'json', ['zhipu', 'siliconflow', 'kimi'])
  assert.deepEqual(none.order, [], 'nothing left to try')
})

await check('④ 全都试过时，说清楚而不是给一个没解释的空表 ✓', async () => {
  const regs = []
  const ctx = { tools: { register: (d) => { regs.push(d); return () => {} } } }
  mod.apply(ctx, CONFIG)
  const tool = regs.find((d) => d.name === 'route')
  // Every provider in the table, so the list really is exhausted.
  const value = await tool.execute({ action: 'order', role: 'json', failed: ['zhipu', 'siliconflow', 'kimi'] })
  const shown = tool.output.render({}, value)[0].text
  assert.ok(/nothing left to try/.test(shown), 'the render must say the list is exhausted: ' + shown)
  assert.ok(/zhipu/.test(shown), 'and name what was already tried: ' + shown)
})

await check('⑤ 未知角色被拒绝，并列出已配置的角色 ✓', async () => {
  const regs = []
  mod.apply({ tools: { register: (d) => { regs.push(d); return () => {} } } }, CONFIG)
  const tool = regs.find((d) => d.name === 'route')
  await assert.rejects(() => tool.execute({ action: 'order', role: 'nope' }), /no such role.*json/s, 'the refusal should name the configured roles')
  await assert.rejects(() => tool.execute({ action: 'order' }), /needs a role/)
  await assert.rejects(() => tool.execute({ action: 'dance' }), /needs an action/)
})

await check('⑥ ★ 记录尝试进痕迹；桥不在或拒绝，都**不影响这次尝试** ✓✓', async () => {
  const writes = []
  const shell = http.createServer((req, res) => {
    let b = ''
    req.on('data', (c) => { b += c })
    req.on('end', () => { writes.push({ url: req.url, body: b }); res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"ok":true}') })
  })
  await new Promise((r) => shell.listen(0, '127.0.0.1', r))
  const previous = process.env.DSH_PHONE_BRIDGE
  try {
    const regs = []
    mod.apply({ tools: { register: (d) => { regs.push(d); return () => {} } } }, CONFIG)
    const tool = regs.find((d) => d.name === 'route')

    process.env.DSH_PHONE_BRIDGE = 'http://127.0.0.1:' + shell.address().port
    const ok = await tool.execute({ action: 'note', role: 'json', provider: 'zhipu', ok: false, runCode: 'R7K2M4', reason: 'HTTP 429' })
    assert.equal(ok.traced, 'traced')
    assert.equal(writes.length, 1)
    assert.equal(writes[0].url, '/phone/trace')
    const rec = JSON.parse(writes[0].body)
    assert.equal(rec.runCode, 'R7K2M4', 'the record must carry the run code')
    assert.equal(rec.kind, 'route-attempt')
    assert.equal(rec.ok, false)
    assert.equal(rec.reason, 'HTTP 429')

    delete process.env.DSH_PHONE_BRIDGE
    const noBridge = await tool.execute({ action: 'note', role: 'json', provider: 'zhipu', ok: true })
    assert.match(noBridge.traced, /no shell bridge/, 'without a bridge it must say so rather than throw')

    process.env.DSH_PHONE_BRIDGE = 'http://127.0.0.1:1'
    const dead = await tool.execute({ action: 'note', role: 'json', provider: 'zhipu', ok: true })
    assert.match(dead.traced, /trace failed/, 'a dead bridge must be reported, and the attempt must still stand')
  } finally {
    if (previous === undefined) delete process.env.DSH_PHONE_BRIDGE
    else process.env.DSH_PHONE_BRIDGE = previous
    shell.close()
  }
})

let pass = 0
for (const r of results) {
  console.log('    ' + (r.ok ? 'PASS' : 'FAIL') + '  ' + r.name + (r.note ? '\n           ' + r.note : ''))
  if (r.ok) pass += 1
}
console.log('    dsh-router 模块自测：' + pass + '/' + results.length + ' 通过' + (pass === results.length ? ' ✓' : ' ✗'))
process.exit(pass === results.length ? 0 : 1)
