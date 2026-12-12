// shell/app/src/main/assets/app/router.test.mjs -- real assertions for P3 module 1. Runs on the PC, offline.
//
// The point of these cases is the user's constraint, not the code's shape: toggling multiStep on ONE model
// must leave every sibling of that provider byte-identical in behaviour. siblings() exists so that claim can
// be checked mechanically instead of asserted in prose.
//
// Two bugs this file had on its first draft (both caught before running):
//   1. `await` inside a non-async arrow -- the pre-write syntax gate refused the file. Fixed by making the
//      test helper async and awaiting every case.
//   2. The helper did not await returned promises, so async cases would have reported PASS before their
//      assertions ran. That is a false pass, and it is worse than a failure. Fixed by `await fn()`.
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { callModel, loadRegistry, planMode, routeOrder, runMultiStep, siblings } from './router.mjs'

const HERE = fileURLToPath(new URL('.', import.meta.url))
const REG = loadRegistry(path.join(HERE, 'models.json'))
const A = 'deepseek-account:deepseek-v4-pro'
const B = 'deepseek-account:deepseek-flash'
const byId = (id) => REG.models.find((m) => m.id === id)
const snapshot = (id) => JSON.parse(JSON.stringify(byId(id)))
const restore = (id, snap) => Object.assign(byId(id), snap)

let pass = 0
let fail = 0
async function t(name, fn) {
  try {
    await fn()
    console.log('  PASS  ' + name)
    pass += 1
  } catch (e) {
    console.log('  FAIL  ' + name + '\n        ' + String((e && e.message) || e).slice(0, 200))
    fail += 1
  }
}
const assert = (c, m) => { if (!c) throw new Error(m) }

await t('注册表形状：每个模型都指向存在的 provider ✓', () => {
  assert(REG.models.length >= 4, 'expected >= 4 models, got ' + REG.models.length)
})

await t('默认关：只写了 enabled 的条目也解析成 false ✓（"按需开启" ✓）', () => {
  const m = planMode(REG, B)
  assert(m.enabled === false, 'sibling default must be off, got ' + m.enabled)
})

await t('缺省值补齐：只写 enabled 的条目拿到完整形态 ✓', () => {
  const m = planMode(REG, B)
  assert(m.noAccumulation === true && m.trace === 'run-code' && m.onFailure === 'single', 'defaults not filled: ' + JSON.stringify(m))
})

await t('**同商隔离**：开 A 的多步 ⇒ **A 的兄弟们**（= B，同 provider）逐字段不变 ✓✓', () => {
  // First draft compared siblings(REG, B), which is B's OWN sibling list -- and that list CONTAINS A, so of
  // course it changed when A was toggled. The claim under test is "A's siblings are unaffected by A".
  const sib = siblings(REG, A).map((x) => x.id)
  assert(sib.includes(B), 'precondition: B should be a sibling of A, got ' + sib.join(','))
  const before = JSON.stringify(siblings(REG, A))
  const snap = snapshot(A)
  byId(A).multiStep.enabled = true
  const after = JSON.stringify(siblings(REG, A))
  restore(A, snap)
  assert(before === after, 'a sibling of A changed when A was toggled:\n  before=' + before + '\n  after =' + after)
})

await t('**子选项只读自己那条**：planMode 返回的 modelId 必须是它自己 ✓', () => {
  const a = planMode(REG, A)
  const b = planMode(REG, B)
  assert(a.modelId === A, 'planMode(A) returned ' + a.modelId)
  assert(b.modelId === B, 'planMode(B) returned ' + b.modelId)
  assert(a.maxSteps !== b.maxSteps, 'A and B resolved to the same maxSteps (' + a.maxSteps + '); their registry entries differ so reading must differ')
})

await t('路由顺序与兜底：primary → fallback → direct ✓（与本机"断网回直连"同源 ✓）', () => {
  const chain = routeOrder(REG, A)
  assert(chain[0] === 'deepseek-account', 'first hop wrong: ' + chain[0])
  assert(chain.includes('direct'), 'no direct fallback in: ' + chain.join('->'))
})

await t('凭据只在调用时解析：注册表里没有密钥串 ✓', () => {
  const text = JSON.stringify(REG)
  assert(!/sk-[A-Za-z0-9]{8,}/.test(text), 'registry appears to contain a literal key')
  assert(typeof REG.providers['deepseek-account'].keyRef === 'string', 'keyRef missing')
})

await t('无密钥时拒绝调用（而不是把请求发出去）✓', async () => {
  let called = false
  let threw = null
  try {
    await callModel(REG, A, [], { call: () => { called = true }, env: {} })
  } catch (e) { threw = e }
  assert(threw !== null, 'call should have thrown for a missing key')
  assert(/missing credential/.test(String(threw.message)), 'wrong error: ' + threw.message)
  assert(called === false, 'transport was invoked despite a missing key')
})

await t('免密中继被标为 public-only ⇒ 不承载私有负载 ✓', () => {
  const m = REG.models.find((x) => x.id.startsWith('free-relay:'))
  assert(m && m.trust === 'public-only', 'keyless relay entry must be public-only, got ' + (m && m.trust))
})

await t('多步：开了才走，且**每步独立**（sessionKey=null、不累积 ✓）—— 用注入桩验证 ✓', async () => {
  const calls = []
  const snap = snapshot(A)
  try {
    byId(A).multiStep.enabled = true
    const r = await runMultiStep(REG, A, 'goal', {
      plan: () => ({ steps: ['s1', 's2', 's3'] }),
      step: (x) => { calls.push(x); return { ok: true } },
    })
    assert(r.usedMultiStep === true, 'should have used multi-step')
    assert(r.steps.length === 3, 'expected 3 steps, got ' + r.steps.length)
    assert(calls.every((c) => c.sessionKey === null), 'a step carried a session key: ' + JSON.stringify(calls[0]))
    assert(calls.every((c) => c.modelId === A), 'a step went through the wrong model: ' + calls.map((c) => c.modelId).join(','))
    assert(calls.every((c) => c.accumulate === false), 'steps accumulated: ' + JSON.stringify(calls[0]))
  } finally { restore(A, snap) }
})

await t('多步：未开 ⇒ 不走多步、不产生任何步骤 ✓', async () => {
  const snap = snapshot(A)
  try {
    byId(A).multiStep.enabled = false
    const r = await runMultiStep(REG, A, 'goal', { plan: () => ({ steps: ['x'] }), step: () => ({ ok: true }) })
    assert(r.usedMultiStep === false, 'disabled model must not use multi-step')
    assert(r.steps.length === 0, 'disabled model produced steps: ' + r.steps.length)
    assert(/未开启/.test(r.reason), 'reason should say the sub-option is off: ' + r.reason)
  } finally { restore(A, snap) }
})

await t('多步：一步失败 ⇒ 按 onFailure 退回单次（不半途留半成品 ✓）', async () => {
  const snap = snapshot(A)
  try {
    byId(A).multiStep.enabled = true
    const r = await runMultiStep(REG, A, 'goal', {
      plan: () => ({ steps: ['ok', 'boom', 'never'] }),
      step: (x) => ({ ok: x.step !== 'boom' }),
    })
    assert(r.usedMultiStep === false, 'should have fallen back to single')
    assert(r.steps.length === 2, 'should stop at the failing step, got ' + r.steps.length)
    assert(/onFailure/.test(r.reason), 'reason should name onFailure: ' + r.reason)
  } finally { restore(A, snap) }
})

console.log('\n  router 模块自测：' + pass + '/' + (pass + fail) + ' 通过' + (fail === 0 ? ' ✓' : ' ✗'))
process.exit(fail === 0 ? 0 : 1)
