// shell/app/src/main/assets/app/permissions.test.mjs -- P3 module 2 assertions. Offline, no device needed.
//
// The claim being tested is the user's premise #1: with Shizuku the preferred path is used; without it the
// ordinary path is used where one exists; and where none exists the capability is REFUSED OUT LOUD instead of
// the tool silently doing nothing or throwing. Both tiers are exercised, because "works on Shizuku" alone
// would not prove graceful degradation.
import { CAPABILITIES, planCapabilities, runCapabilities, summarize } from './permissions.mjs'

let pass = 0
let fail = 0
async function t(name, fn) {
  try { await fn(); console.log('  PASS  ' + name); pass += 1 }
  catch (e) { console.log('  FAIL  ' + name + '\n        ' + String((e && e.message) || e).slice(0, 200)); fail += 1 }
}
const assert = (c, m) => { if (!c) throw new Error(m) }

const WANT = ['read_notification', 'post_notification', 'screen_capture', 'file_read_any', 'file_read_appdir']

await t('目录里每条能力都写明了"首选档"与"降级形态" ✓（不留空白项 ✓）', () => {
  for (const [k, v] of Object.entries(CAPABILITIES)) {
    assert(v.needs === 'shizuku' || v.needs === 'ordinary', k + ' 的 needs 非法: ' + v.needs)
    assert(typeof v.degrade === 'string', k + ' 没写降级形态')
  }
})

await t('**Shizuku 档**：要 Shizuku 的能力走首选路径 ✓', () => {
  const plan = planCapabilities(WANT, { shizuku: true })
  const byName = Object.fromEntries(plan.map((p) => [p.capability, p]))
  assert(byName.screen_capture.tier === 'shizuku' && byName.screen_capture.degraded !== true, 'screen_capture 应走 Shizuku: ' + JSON.stringify(byName.screen_capture))
  assert(byName.file_read_any.tier === 'shizuku', 'file_read_any 应走 Shizuku')
  assert(byName.post_notification.tier === 'ordinary', 'post_notification 本来就是常权档')
})

await t('**常权档（无 Shizuku）**：有降级路径的降级、没路径的**明确拒绝** ✓✓', () => {
  const plan = planCapabilities(WANT, { shizuku: false })
  const byName = Object.fromEntries(plan.map((p) => [p.capability, p]))
  assert(byName.screen_capture.ok === true && byName.screen_capture.tier === 'ordinary' && byName.screen_capture.degraded === true,
    'screen_capture 应降级到常权档: ' + JSON.stringify(byName.screen_capture))
  assert(byName.read_notification.ok === true && byName.read_notification.degraded === true,
    'read_notification 应降级: ' + JSON.stringify(byName.read_notification))
  assert(byName.file_read_any.ok === false && byName.file_read_any.tier === 'none',
    'file_read_any 无降级路径 ⇒ 必须明确不可用: ' + JSON.stringify(byName.file_read_any))
  assert(/不假装/.test(byName.file_read_any.reason), '拒绝理由要说清不是装作能做: ' + byName.file_read_any.reason)
})

await t('**两档都不抛异常**：planCapabilities 从不 throw ✓（工具不能因为缺权限就崩 ✓）', () => {
  planCapabilities(WANT, {})
  planCapabilities(WANT, { shizuku: true })
  planCapabilities(['不存在的能力'], { shizuku: true })
})

await t('未登记的能力被拒绝执行（而不是猜着做 ✓）', () => {
  const plan = planCapabilities(['teleport'], { shizuku: true })
  assert(plan[0].ok === false && plan[0].tier === 'none', '未登记能力必须被拒: ' + JSON.stringify(plan[0]))
})

await t('执行（Shizuku 档）：每条可用能力都被真正调用、并带上档位 ✓', async () => {
  const calls = []
  const done = await runCapabilities(WANT, { shizuku: true }, { call: (cap, how, tier) => { calls.push({ cap, how, tier }); return { ok: true } } })
  const ran = done.filter((d) => d.executed)
  assert(ran.length === 5, '应执行 5 条，实际 ' + ran.length)
  assert(calls.every((c) => typeof c.how === 'string' && c.how.length > 0), '调用没带 how')
  assert(calls.some((c) => c.tier === 'shizuku') && calls.some((c) => c.tier === 'ordinary'), '两档都要出现')
})

await t('执行（常权档）：不可用那条**不调用**、但其余照跑 ✓（降级不拖垮整体 ✓）', async () => {
  const called = []
  const done = await runCapabilities(WANT, { shizuku: false }, { call: (cap) => { called.push(cap); return { ok: true } } })
  assert(!called.includes('file_read_any'), '无降级路径的能力竟然被调用了: ' + called.join(','))
  assert(called.includes('screen_capture'), 'screen_capture 应当以常权档被调用: ' + called.join(','))
  const summary = summarize(done)
  assert(summary.refused.includes('file_read_any'), '总结里应把它列为拒绝: ' + JSON.stringify(summary))
  assert(summary.ran.some((x) => x.includes('screen_capture@ordinary(降级)')), '总结应标明降级: ' + JSON.stringify(summary.ran))
})

await t('单条能力抛错 ⇒ **不拖垮其余** ✓（记下来继续 ✓）', async () => {
  const done = await runCapabilities(WANT, { shizuku: true }, {
    call: (cap) => { if (cap === 'screen_capture') throw new Error('权限被撤销'); return { ok: true } },
  })
  const bad = done.find((d) => d.capability === 'screen_capture')
  assert(bad.executed === false && /权限被撤销/.test(bad.error), '失败那条没被记下: ' + JSON.stringify(bad))
  assert(done.filter((d) => d.executed).length === 4, '其余 4 条应当照跑')
  assert(summarize(done).failed.length === 1, '总结应恰好列一条失败')
})

console.log('\n  permissions 模块自测：' + pass + '/' + (pass + fail) + ' 通过' + (fail === 0 ? ' ✓' : ' ✗'))
process.exit(fail === 0 ? 0 : 1)
