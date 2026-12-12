/** dsh-plan.test.mjs -- the credential-free half of the per-model sub-option, asserted.
 *
 *  The requirement is "a sub-option of each model configuration; it must not affect other models of the same
 *  provider". That sentence has a testable form, and these are those tests:
 *
 *    1. OFF by default: with enabled=false the gate refuses EVERY selection;
 *    2. enabled with an empty allowlist opens for any model;
 *    3. enabled with an allowlist is TRUE for the named model and FALSE for a sibling -- this is the requirement
 *       itself, stated as an assertion rather than as prose;
 *    4. the id reader tolerates the plausible shapes of modelSelection (its exact shape is still unmeasured);
 *    5. the gate is actually attached as the registration's `when`, so DSH evaluates it per step rather than us
 *       merely having a helper nobody calls;
 *    6. plan_run refuses an empty goal with guidance, and reports an unreachable endpoint in one sentence.
 */
import assert from 'node:assert/strict'
import http from 'node:http'

const results = []
const check = async (name, fn) => {
  try { await fn(); results.push({ name, ok: true }) } catch (e) { results.push({ name, ok: false, note: String(e && e.message) }) }
}

const mod = await import('./dsh-plan/index.js')

const SIBLING = { model: 'glm-4-flash-250414' }
const OTHER = { model: 'deepseek-ai/DeepSeek-V4.1-Flash' }

await check('默认关闭：enabled=false 时，任何模型选择都看不到 ✓', async () => {
  const gate = mod.makeGate({ multistep: { enabled: false, models: ['glm-4-flash-250414'] } })
  assert.equal(gate({ modelSelection: SIBLING }), false, 'a disabled sub-option must refuse even a listed model')
  assert.equal(gate({ modelSelection: OTHER }), false)
  assert.equal(gate({}), false, 'a missing selection must also refuse')
})

await check('开启且白名单为空：任何模型都放行 ✓', async () => {
  const gate = mod.makeGate({ multistep: { enabled: true, models: [] } })
  assert.equal(gate({ modelSelection: SIBLING }), true)
  assert.equal(gate({ modelSelection: OTHER }), true)
})

await check('★ 开启且给了白名单：名单里的模型放行，**同商其他模型不放行** ✓✓', async () => {
  const gate = mod.makeGate({ multistep: { enabled: true, models: ['glm-4-flash-250414'] } })
  assert.equal(gate({ modelSelection: SIBLING }), true, 'the listed model must see the tool')
  assert.equal(gate({ modelSelection: OTHER }), false, 'a sibling model must NOT see the tool')
  // And the reverse allowlist proves it is the list doing the work, not the model names' luck.
  const reverse = mod.makeGate({ multistep: { enabled: true, models: ['deepseek-ai/DeepSeek-V4.1-Flash'] } })
  assert.equal(reverse({ modelSelection: SIBLING }), false)
  assert.equal(reverse({ modelSelection: OTHER }), true)
})

await check('★ 设置页一存就生效：开关读的是外壳设置文件，不是只在 bundle config 里 ✓✓', async () => {
  // The requirement is that multi-step is a sub-option in the MODEL SETTINGS and changes behaviour per model. A
  // switch that only lives in the bundle's config would be a table that stores and does nothing -- the defect the
  // user reported. This drives the real path: settings file on disk -> gate -> per-model decision.
  const fs = await import('node:fs')
  const os = await import('node:os')
  const path = await import('node:path')
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dshplan-'))
  const file = path.join(dir, 'mobile-settings.json')
  const previous = process.env.DSH_PHONE_SETTINGS
  try {
    fs.writeFileSync(file, JSON.stringify({ multistep: { enabled: true, models: ['glm-4-flash-250414'] } }), 'utf8')
    process.env.DSH_PHONE_SETTINGS = file
    mod.resetLiveCache()
    // The bundle config says OFF; the page says ON. The page is the user's latest word, so the tool must appear.
    const gate = mod.makeGate({ multistep: { enabled: false, models: [] } })
    assert.equal(gate({ modelSelection: SIBLING }), true, 'the page enabled it, so the listed model must see the tool')
    assert.equal(gate({ modelSelection: OTHER }), false, 'a sibling model must still not see it')

    // Now turn it off in the file and prove the change is picked up without a restart.
    fs.writeFileSync(file, JSON.stringify({ multistep: { enabled: false, models: [] } }), 'utf8')
    mod.resetLiveCache()
    assert.equal(gate({ modelSelection: SIBLING }), false, 'turning it off in the page must take effect')

    // And with no file at all the bundle config applies again (previous behaviour, not a silent default).
    delete process.env.DSH_PHONE_SETTINGS
    mod.resetLiveCache()
    const fromConfig = mod.makeGate({ multistep: { enabled: true, models: ['glm-4-flash-250414'] } })
    assert.equal(fromConfig({ modelSelection: SIBLING }), true, 'without live settings the config must still work')
  } finally {
    if (previous === undefined) delete process.env.DSH_PHONE_SETTINGS
    else process.env.DSH_PHONE_SETTINGS = previous
    mod.resetLiveCache()
    try { fs.rmSync(dir, { recursive: true, force: true }) } catch { /* temp dir */ }
  }
})

await check('modelSelection 的几种可能形状都能读出 id ✓（形状尚未实测，所以宽容 ✓）', async () => {
  assert.equal(mod.modelIdOf('glm-4-flash-250414'), 'glm-4-flash-250414')
  assert.equal(mod.modelIdOf({ model: 'a' }), 'a')
  assert.equal(mod.modelIdOf({ modelId: 'b' }), 'b')
  assert.equal(mod.modelIdOf({ id: 'c' }), 'c')
  assert.equal(mod.modelIdOf({ name: 'd' }), 'd')
  assert.equal(mod.modelIdOf(null), undefined)
  assert.equal(mod.modelIdOf({}), undefined)
})

await check('★ 门控**真的挂在注册上**（是 when，而不只是一个没人调的助手）✓✓', async () => {
  const regs = []
  const ctx = { tools: { register: (def, opts) => { regs.push({ def, opts }); return () => {} } } }
  const dispose = mod.apply(ctx, { multistep: { enabled: true, models: ['glm-4-flash-250414'] } })
  assert.equal(typeof dispose, 'function', 'apply must return a cleanup function')
  assert.equal(regs.length, 1, 'expected exactly one tool, got ' + regs.length)
  assert.equal(regs[0].def.name, 'plan_run')
  assert.equal(typeof regs[0].def.output.render, 'function')
  assert.equal(typeof regs[0].opts.when, 'function', 'the registration must carry the gate as `when`')
  assert.equal(regs[0].opts.when({ modelSelection: SIBLING }), true)
  assert.equal(regs[0].opts.when({ modelSelection: OTHER }), false)
  dispose()
})

await check('★ 每次运行都有随机指令码：格式对、久抽不撞、且真的上了线 ✓✓', async () => {
  // Shape and alphabet. The alphabet is the workspace run-code tool's, which excludes 0 O 1 I L so a code read off
  // a screen cannot be mistyped; asserting the shape alone would not catch a forbidden character sneaking back in.
  const shape = /^R[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{6}$/
  const codes = new Set()
  for (let i = 0; i < 500; i += 1) {
    const c = mod.makeRunCode()
    assert.match(c, shape, 'bad code shape: ' + c)
    codes.add(c)
  }
  assert.equal(codes.size, 500, 'codes collided within 500 draws: ' + (500 - codes.size) + ' duplicates')
  assert.ok(!/[0O1IL]/.test([...codes].join('')), 'a forbidden character appeared in 500 codes')

  // And the code must reach the endpoint, come back, and be shown: a trace nobody can see is not a trace.
  const bodies = []
  const srv = http.createServer((req, res) => {
    let b = ''
    req.on('data', (c) => { b += c })
    req.on('end', () => { bodies.push(b); res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ steps: 3 })) })
  })
  await new Promise((r) => srv.listen(0, '127.0.0.1', r))
  try {
    const url = 'http://127.0.0.1:' + srv.address().port + '/plan'
    const regs = []
    mod.apply({ tools: { register: (def) => { regs.push(def); return () => {} } } }, { multistep: { enabled: true, models: [], endpoint: url } })
    const out = await regs[0].execute({ goal: 'gather phone info', steps: 2 })
    assert.equal(bodies.length, 1, 'the endpoint should have been called once')
    const sent = JSON.parse(bodies[0])
    assert.match(sent.runCode, shape, 'the request carried no usable run code: ' + bodies[0].slice(0, 160))
    assert.equal(sent.independent, true, 'steps must be declared independent')
    assert.equal(sent.session_key, null, 'nothing may accumulate between steps')
    assert.equal(out.runCode, sent.runCode, 'the reported code must be the one actually sent')
    const shown = regs[0].output.render({}, out)[0].text
    assert.ok(shown.includes(sent.runCode), 'the rendered result must show the code: ' + shown)
  } finally {
    srv.close()
  }
})

await check('plan_run：缺 goal 时给出可照做的指引 ✓；端点不通时一句话说清（并带上指令码）✓', async () => {
  const regs = []
  const ctx = { tools: { register: (def, opts) => { regs.push(def); return () => {} } } }
  mod.apply(ctx, { multistep: { enabled: true, models: [], endpoint: 'http://127.0.0.1:1/plan' } })
  const tool = regs.find((d) => d.name === 'plan_run')
  await assert.rejects(() => tool.execute({}), /needs a goal/, 'an empty goal must be refused with guidance')
  await assert.rejects(() => tool.execute({ goal: 'gather phone info' }), /not reachable.*run code [A-Z0-9]{7}|run code/, 'an unreachable endpoint must be one clear sentence carrying the run code')
})

await check('★ 每次运行都在手机外壳上留一笔（尽力而为，且不因它失败而失败）✓✓', async () => {
  // Two servers are in play: the plan endpoint, and (when this process has one) the shell's bridge for the trail.
  // Stubs stand in for both, so the trail can be asserted without a phone.
  const planBodies = []
  const plan = http.createServer((req, res) => {
    let b = ''
    req.on('data', (c) => { b += c })
    req.on('end', () => {
      planBodies.push(b)
      // Fifty steps reported: the trail must take a bounded slice, and must not let the array break the run.
      const results = Array.from({ length: 50 }, (_, i) => ({ name: 'step' + (i + 1), isError: i === 0 }))
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ steps: 3, results }))
    })
  })
  await new Promise((r) => plan.listen(0, '127.0.0.1', r))
  const planUrl = 'http://127.0.0.1:' + plan.address().port + '/plan'

  const trailWrites = []
  const shell = http.createServer((req, res) => {
    let b = ''
    req.on('data', (c) => { b += c })
    req.on('end', () => { trailWrites.push({ url: req.url, body: b }); res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ ok: true })) })
  })
  await new Promise((r) => shell.listen(0, '127.0.0.1', r))

  const previous = process.env.DSH_PHONE_BRIDGE
  try {
    process.env.DSH_PHONE_BRIDGE = 'http://127.0.0.1:' + shell.address().port
    const regs = []
    mod.apply({ tools: { register: (def) => { regs.push(def); return () => {} } } }, { multistep: { enabled: true, models: [], endpoint: planUrl } })
    const out = await regs[0].execute({ goal: 'trace me', steps: 1 })
    assert.equal(trailWrites.length, 1, 'expected exactly one trail write, got ' + trailWrites.length)
    assert.equal(trailWrites[0].url, '/phone/trace')
    const logged = JSON.parse(trailWrites[0].body)
    assert.equal(logged.runCode, JSON.parse(planBodies[0]).runCode, 'the trail must carry the same code the run used')
    assert.equal(logged.ok, true, 'the trail should record that this run succeeded')
    assert.equal(out.traced, 'traced', 'the result should say the trail was written: ' + out.traced)
    // Per-step trail: every step recorded in ONE write, bounded, with each step's outcome preserved.
    assert.ok(Array.isArray(logged.stepResults), 'the trail should carry the step results: ' + JSON.stringify(logged).slice(0, 200))
    assert.equal(logged.stepResults.length, 20, 'fifty reported steps must be trimmed to the twenty-step bound')
    assert.equal(logged.stepCount, 20)
    assert.equal(logged.stepResults[0].step, 1)
    assert.equal(logged.stepResults[0].ok, false, 'a failing step must be recorded as failing')
    assert.equal(logged.stepResults[0].label, 'step1')
    assert.equal(logged.stepResults[1].step, 2, 'step numbering must survive the trim')
    assert.equal(logged.stepResults[1].ok, true)
    // One request for the trail, no matter how many steps -- a trail that costs a round trip per step would be a
    // reason not to leave one.
    assert.equal(trailWrites.length, 1, 'the per-step trail must still be a single write, got ' + trailWrites.length)

    // A shell that REFUSES the trail must not fail the run: the run is the work, the trail is a convenience. This
    // is the property that keeps a trace from becoming a new way for a step to die.
    process.env.DSH_PHONE_BRIDGE = 'http://127.0.0.1:1'
    const regs2 = []
    mod.apply({ tools: { register: (def) => { regs2.push(def); return () => {} } } }, { multistep: { enabled: true, models: [], endpoint: planUrl } })
    const out2 = await regs2[0].execute({ goal: 'trail is down', steps: 1 })
    assert.equal(out2.runCode.startsWith('R'), true, 'the run still produced its code')
    assert.ok(/trace failed|HTTP/.test(String(out2.traced)), 'the result should report the trail problem: ' + out2.traced)
  } finally {
    if (previous === undefined) delete process.env.DSH_PHONE_BRIDGE
    else process.env.DSH_PHONE_BRIDGE = previous
    shell.close()
    plan.close()
  }
})

let pass = 0
for (const r of results) {
  console.log('    ' + (r.ok ? 'PASS' : 'FAIL') + '  ' + r.name + (r.note ? '\n           ' + r.note : ''))
  if (r.ok) pass += 1
}
console.log('    dsh-plan 模块自测：' + pass + '/' + results.length + ' 通过' + (pass === results.length ? ' ✓' : ' ✗'))
process.exit(pass === results.length ? 0 : 1)
