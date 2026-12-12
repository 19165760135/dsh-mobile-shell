// shell/app/src/main/assets/app/orchestrator.test.mjs -- P3 module 5 assertions. Offline.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { CODE_ALPHABET, approxBytes, makeTraceSink, mintRunCode, orchestrate, redact, replay } from './orchestrator.mjs'

let pass = 0
let fail = 0
async function t(name, fn) {
  try { await fn(); console.log('  PASS  ' + name); pass += 1 }
  catch (e) { console.log('  FAIL  ' + name + '\n        ' + String((e && e.message) || e).slice(0, 200)); fail += 1 }
}
const assert = (c, m) => { if (!c) throw new Error(m) }
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-orch-'))

await t('指令码字母表**不含易混字符** ✓（无 0/O、无 1/I/L ✓）', () => {
  for (const bad of ['0', 'O', '1', 'I', 'L']) assert(!CODE_ALPHABET.includes(bad), '字母表里混进了易混字符: ' + bad)
  assert(CODE_ALPHABET.length >= 30, '字母表太小: ' + CODE_ALPHABET.length)
})

await t('指令码：同一次运行内**稳定** ✓、两次运行**不同** ✓（否则留痕串不到一条线上 ✓）', () => {
  const a = mintRunCode(7)
  const b = mintRunCode(7)
  assert(a.length === 7 && b.length === 7, '长度不对')
  assert(a !== b, '两次铸码相同: ' + a)
  assert([...a].every((c) => CODE_ALPHABET.includes(c)), '铸出了字母表外的字符: ' + a)
  const fixed = mintRunCode(4, () => Buffer.from([200, 201, 202, 203]))
  assert(fixed === mintRunCode(4, () => Buffer.from([200, 201, 202, 203])), '同一随机源结果不同')
})

await t('**不落盘就不许跑** ✓（留痕是这个模块存在的理由 ✓）', async () => {
  let threw = false
  try { await orchestrate('g', { plan: () => ({ steps: [] }), step: () => null }) } catch { threw = true }
  assert(threw, '没有 trace 竟然跑起来了')
})

await t('**每步都是一次独立调用**：sessionKey 恒为 null ✓、accumulate 恒为 false ✓✓', async () => {
  const sink = makeTraceSink(path.join(tmp, 'a.jsonl'))
  const seen = []
  const r = await orchestrate('把手机壳做完', {
    plan: () => ({ steps: ['s1', 's2', 's3'] }),
    step: (c) => { seen.push(c); return { ok: true } },
    trace: sink,
  })
  assert(seen.length === 3, '步数不对: ' + seen.length)
  assert(seen.every((c) => c.sessionKey === null), '有步骤带了 session key')
  assert(seen.every((c) => c.accumulate === false), '有步骤在累积')
  assert(seen.every((c) => c.runCode === r.runCode), '有步骤的指令码不一致')
  assert(seen.every((c, i) => c.index === i), '步序不对')
})

await t('**"不累积"是可量的** ✓：故意让第 3 步输入很大 ⇒ growth 会被算出来并标记 ✓✓', async () => {
  const sink = makeTraceSink(path.join(tmp, 'b.jsonl'))
  const r = await orchestrate('g', {
    plan: () => ({ steps: ['短', '短', 'x'.repeat(400)] }),
    step: () => null,
    trace: sink,
  })
  assert(r.payloadSizes.length === 3, '没记下体积')
  assert(r.growth > 1.5, 'growth 没被抓出来: ' + r.growth)
  assert(r.accumulated === true, 'accumulated 没有被标成 true')
})

await t('**"不累积"在正常情形下过关** ✓：同等大小的步骤 ⇒ growth ≈ 1 ✓', async () => {
  const sink = makeTraceSink(path.join(tmp, 'c.jsonl'))
  const steps = Array.from({ length: 8 }, (_, i) => '步骤' + i + '：做一件小事')
  const r = await orchestrate('g', { plan: () => ({ steps }), step: () => null, trace: sink })
  assert(r.accumulated === false, '正常情形被误判成累积: ' + r.growth)
  assert(r.growth < 1.5, 'growth 偏大: ' + r.growth)
})

await t('**留痕落盘**：一步一行合法 JSON ✓、可按指令码回放 ✓✓', async () => {
  const sink = makeTraceSink(path.join(tmp, 'd.jsonl'))
  const r = await orchestrate('目标', { plan: () => ({ steps: ['a', 'b'] }), step: () => ({ ok: true }), trace: sink })
  const recs = sink.read()
  assert(recs.length === 3, '应当 1 条 plan + 2 条 step: ' + recs.length)
  const story = replay(recs, r.runCode)
  assert(story.planned === 2 && story.executed === 2, '回放对不上: ' + JSON.stringify(story))
  assert(story.failed.length === 0, '不该有失败')
  assert(story.sessionKeysUsed.join(',') === 'null', '回放里出现了 session key: ' + story.sessionKeysUsed.join(','))
})

await t('**留痕里不许有凭据** ✓✓（它会比会话活得久 ✓）', async () => {
  const sink = makeTraceSink(path.join(tmp, 'e.jsonl'))
  const secret = 'sk-abcdefghijklmnop1234'
  await orchestrate('goal', {
    plan: () => ({ steps: ['x'] }),
    step: () => ({ authorization: 'Bearer ' + secret, api_key: secret, note: '带密钥的串 ' + secret }),
    trace: sink,
  })
  sink.write({ kind: 'leak-test', authorization: 'Bearer ' + secret, apiKey: secret, nested: { token: secret } })
  const raw = fs.readFileSync(sink.file, 'utf8')
  assert(!raw.includes(secret), '留痕文件里出现了密钥原文')
  assert(!raw.includes('sk-abcdefgh'), '留痕文件里有 sk- 形状的串')
  assert(raw.includes('[redacted]'), '没有留下任何遮蔽痕迹（应当看得出遮蔽过 ✓）')
})

await t('直接单元：redact 递归遮蔽 ✓、不改无关字段 ✓', () => {
  const r = redact({ a: 1, b: { token: 'x' , keep: 'yes' }, c: ['sk-12345678', 'plain'] })
  assert(r.b.token === '[redacted]' && r.b.keep === 'yes', '嵌套遮蔽不对: ' + JSON.stringify(r.b))
  assert(r.c[0] === '[redacted]' && r.c[1] === 'plain', '数组遮蔽不对: ' + JSON.stringify(r.c))
  assert(approxBytes('abc') === 3 && approxBytes({ a: 1 }) > 0, '体积估算不对')
})

await t('一步失败 ⇒ **停在失败那一步** ✓（不半途往下跑 ✓），且留痕写明失败 ✓', async () => {
  const sink = makeTraceSink(path.join(tmp, 'f.jsonl'))
  const r = await orchestrate('g', {
    plan: () => ({ steps: ['ok', 'boom', 'never'] }),
    step: (c) => { if (c.step === 'boom') throw new Error('该步挂了'); return null },
    trace: sink,
  })
  assert(r.steps.length === 2, '应当停在失败那步: ' + r.steps.length)
  assert(r.stoppedAt === 2, 'stoppedAt 不对: ' + r.stoppedAt)
  const story = replay(sink.read(), r.runCode)
  assert(story.failed.length === 1 && story.failed[0].index === 1, '留痕没写明失败: ' + JSON.stringify(story.failed))
})

await t('onFailure=continue ⇒ 失败也往下跑 ✓（两种策略都可选 ✓）', async () => {
  const sink = makeTraceSink(path.join(tmp, 'g.jsonl'))
  const r = await orchestrate('g', {
    plan: () => ({ steps: ['a', 'boom', 'c'] }),
    step: (c) => { if (c.step === 'boom') throw new Error('挂'); return null },
    trace: sink, onFailure: 'continue',
  })
  assert(r.steps.length === 3 && r.stoppedAt === null, 'continue 策略没有走完全部: ' + JSON.stringify(r))
  assert(r.steps[1].ok === false && r.steps[2].ok === true, '成败标记不对')
})

await t('maxSteps 是硬上限 ✓（计划里有更多步也只跑到上限 ✓）', async () => {
  const sink = makeTraceSink(path.join(tmp, 'h.jsonl'))
  const r = await orchestrate('g', {
    plan: () => ({ steps: Array.from({ length: 50 }, (_, i) => 's' + i) }),
    step: () => null, trace: sink, maxSteps: 5,
  })
  assert(r.steps.length === 5, '上限没生效: ' + r.steps.length)
})

await t('两次运行的指令码不同 ⇒ 留痕分得开 ✓', async () => {
  const sink = makeTraceSink(path.join(tmp, 'i.jsonl'))
  const a = await orchestrate('g', { plan: () => ({ steps: ['x'] }), step: () => null, trace: sink })
  const b = await orchestrate('g', { plan: () => ({ steps: ['x'] }), step: () => null, trace: sink })
  assert(a.runCode !== b.runCode, '两次运行同码: ' + a.runCode)
  const recs = sink.read()
  assert(replay(recs, a.runCode).executed === 1 && replay(recs, b.runCode).executed === 1, '两次运行没能分开回放')
})

fs.rmSync(tmp, { recursive: true, force: true })
console.log('\n  orchestrator 模块自测：' + pass + '/' + (pass + fail) + ' 通过' + (fail === 0 ? ' ✓' : ' ✗'))
process.exit(fail === 0 ? 0 : 1)
