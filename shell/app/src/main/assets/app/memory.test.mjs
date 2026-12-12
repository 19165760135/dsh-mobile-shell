// shell/app/src/main/assets/app/memory.test.mjs -- P3 module 4 assertions. Offline, no device, no network.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DEFAULTS, buildContext, cosine, embedLocal, loadMemory, makeMemory, planContext, saveMemory } from './memory.mjs'

let pass = 0
let fail = 0
async function t(name, fn) {
  try { await fn(); console.log('  PASS  ' + name); pass += 1 }
  catch (e) { console.log('  FAIL  ' + name + '\n        ' + String((e && e.message) || e).slice(0, 200)); fail += 1 }
}
const assert = (c, m) => { if (!c) throw new Error(m) }
const tmpdir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-mem-'))

await t('**离线嵌入是确定性的**：同文本两次得到同一向量 ✓✓（不然一切检索都不可复现 ✓）', () => {
  const a = embedLocal('他今天在造手机壳')
  const b = embedLocal('他今天在造手机壳')
  assert(a.length === DEFAULTS.dim, '维度不对: ' + a.length)
  assert(JSON.stringify(a) === JSON.stringify(b), '两次嵌入不同')
  const c = embedLocal('完全不相关的一句话')
  assert(JSON.stringify(a) !== JSON.stringify(c), '不同文本嵌成了同一向量')
})

await t('向量是单位长度（L2 归一 ✓）⇒ 余弦分可比 ✓', () => {
  const v = embedLocal('随便一句')
  const n = Math.sqrt(v.reduce((s, x) => s + x * x, 0))
  assert(Math.abs(n - 1) < 1e-9, '模长不是 1: ' + n)
  assert(Math.abs(cosine(v, v) - 1) < 1e-9, '自相似不是 1')
})

await t('检索：把最相关的排在最前 ✓', () => {
  const m = makeMemory()
  m.add({ text: '今天在装 Android 工具链，NDK 占了 2.4 GB' })
  m.add({ text: '猫粮快没了，记得买' })
  m.add({ text: '手机壳用的是 Termux 预编译的 node' })
  const hits = m.search('Android 工具链 NDK')
  assert(hits.length >= 2, '命中太少: ' + hits.length)
  assert(/NDK/.test(hits[0].text), '第一名不是最相关的: ' + hits[0].text)
  assert(hits[0].score >= hits[1].score, '分数没有降序')
})

await t('**跨 scope 不串**：一个角色的记忆读不到另一个角色的 ✓✓（与角色卡那条同源 ✓）', () => {
  const m = makeMemory()
  m.add({ scope: 'kb-main', text: '主号知道的事：包名定为 dsh.mobile' })
  m.add({ scope: 'kb-writer', text: '写手知道的事：替他把话改短' })
  const a = m.search('包名 dsh.mobile', { scope: 'kb-main' })
  const b = m.search('包名 dsh.mobile', { scope: 'kb-writer' })
  assert(a.length === 1 && /dsh\.mobile/.test(a[0].text), 'kb-main 没查到自己那条')
  assert(b.every((x) => x.scope === 'kb-writer'), 'kb-writer 查到了别人的记忆: ' + JSON.stringify(b))
})

await t('空文本条目被拒 ✓（免得往库里塞无意义向量 ✓）', () => {
  const m = makeMemory()
  let threw = false
  try { m.add({ text: '' }) } catch { threw = true }
  assert(threw, '空 text 竟然入库了')
})

await t('**总结触发**：未过阈值 ⇒ 不总结 ✓（省一次调用 ✓）', () => {
  const msgs = Array.from({ length: 10 }, (_, i) => ({ role: 'user', content: 'm' + i }))
  const plan = planContext(msgs, { summaryAtMessages: 24 })
  assert(plan.summarize === false && plan.older.length === 0, '不该总结: ' + JSON.stringify(plan.summarize))
  assert(plan.tail.length === 10, '不总结时应原样保留全部')
})

await t('**总结触发**：过阈值 ⇒ 压缩前段但**保留最近 N 条原文** ✓✓（吃尾巴的总结最坏 ✓）', () => {
  const msgs = Array.from({ length: 40 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', content: 'm' + i }))
  const plan = planContext(msgs, { summaryAtMessages: 24, keepTail: 6 })
  assert(plan.summarize === true, '应触发总结')
  assert(plan.tail.length === 6, '尾巴条数不对: ' + plan.tail.length)
  assert(plan.tail[5].content === 'm39', '尾巴不是最近的: ' + plan.tail[5].content)
  assert(plan.older.length === 34, '前段条数不对: ' + plan.older.length)
  assert(plan.older[33].content === 'm33', '前段与尾巴接不上: ' + plan.older[33].content)
})

await t('上下文装配：提要在前、**原文尾巴在后** ✓；不总结时不给空提要段 ✓', () => {
  const plan = { summarize: true, older: [1], tail: [{ role: 'user', content: '最后一句' }] }
  const text = buildContext(plan, '他今天在造手机壳。')
  assert(text.indexOf('前情提要') < text.indexOf('最后一句'), '提要没排在前面')
  const plain = buildContext({ summarize: false, older: [], tail: [{ role: 'user', content: '只有这句' }] }, '不该出现')
  assert(!plain.includes('前情提要'), '未总结却出现了提要段')
  assert(plain.includes('只有这句'), '尾巴丢了')
})

await t('**落盘往返**：存了再读，条目与提要对得上 ✓', () => {
  const f = path.join(tmpdir, 'index.jsonl')
  const items = [{ id: 'a', scope: 'kb-main', text: '包名 dsh.mobile' }, { id: 'b', scope: 'kb-main', text: 'NDK 30.0.16248370' }]
  const w = saveMemory(f, { items, summaries: [{ scope: 'kb-main', text: '今天在造壳' }] })
  assert(w.lines === 3, '写进行数不对: ' + w.lines)
  const r = loadMemory(f)
  assert(r.status === 'ok', '状态不是 ok: ' + r.status)
  assert(r.items.length === 2 && r.summaries.length === 1, '读回数量不对: ' + r.items.length + '/' + r.summaries.length)
  assert(r.items[1].text === 'NDK 30.0.16248370', '内容对不上')
})

await t('**落盘是原子的**：写入失败不留半截目标文件、也不留临时文件 ✓', () => {
  const f = path.join(tmpdir, 'atomic.jsonl')
  saveMemory(f, { items: [{ id: 'x', scope: 's', text: '第一版' }] })
  const before = fs.readFileSync(f, 'utf8')
  // A failing payload must not damage the file that is already there. (Whether it throws or not is
  // implementation-defined; the invariant that matters is that the existing file survives intact.)
  try { saveMemory(f, { items: [{ id: 'y', scope: 's', text: null }], summaries: [] }) } catch { /* tolerated */ }
  const after = fs.readFileSync(f, 'utf8')
  assert(after === before, '失败的那次写坏了已有文件: ' + JSON.stringify(after.slice(0, 60)))
  assert(fs.readdirSync(tmpdir).every((n) => !n.includes('.tmp-')), '留下了临时文件: ' + fs.readdirSync(tmpdir).join(','))
})

await t('**损坏要报出来**，不许悄悄当成空库 ✓✓（"空"看起来和"新用户"一模一样 ✓）', () => {
  const f = path.join(tmpdir, 'broken.jsonl')
  fs.writeFileSync(f, '{"id":"a","scope":"s","text":"好的"}\n这不是 JSON\n{"id":"b","scope":"s","text":"也好"}\n', 'utf8')
  const r = loadMemory(f)
  assert(r.status === 'corrupt', '损坏文件竟然报 ok: ' + r.status)
  assert(r.badLines.length === 1 && r.badLines[0] === 2, '坏行定位不对: ' + JSON.stringify(r.badLines))
  assert(r.items.length === 2, '好行应当照样读出来: ' + r.items.length)
})

await t('不存在的文件 ⇒ status=absent（这与"损坏"是两件事 ✓）', () => {
  const r = loadMemory(path.join(tmpdir, 'never-existed.jsonl'))
  assert(r.status === 'absent' && r.items.length === 0, '状态不对: ' + r.status)
})

await t('注入式嵌入可替换 ✓（将来换真嵌入不必改这个模块 ✓）', () => {
  const m = makeMemory({ dim: 4, embed: (s) => (s === 'Q' ? [1, 0, 0, 0] : [0.9, 0.1, 0, 0]) })
  m.add({ text: 'A' })
  const hits = m.search('Q')
  assert(hits.length === 1 && Math.abs(hits[0].score - 0.9) < 1e-9, '注入的嵌入没被用上: ' + JSON.stringify(hits))
})

fs.rmSync(tmpdir, { recursive: true, force: true })
console.log('\n  memory 模块自测：' + pass + '/' + (pass + fail) + ' 通过' + (fail === 0 ? ' ✓' : ' ✗'))
process.exit(fail === 0 ? 0 : 1)
