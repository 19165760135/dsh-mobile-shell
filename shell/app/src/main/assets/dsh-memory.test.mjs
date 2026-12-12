/** dsh-memory.test.mjs -- recall, links, hand-off and the profile, asserted with no credential and no network.
 *
 *  The scoring constants and the shape of recall come from a source study of Operit's memory library (measured
 *  file/line facts), not from guesswork: RRF K=60, coverage bonus 0.6, one-hop diffusion with a 0.03 floor, and
 *  keywords weighted ABOVE vectors because that is the measured device configuration. What that study also found is
 *  the absence of any automatic top-K injection into the prompt -- memory is reached through tools, plus one
 *  injected profile -- and this bundle follows that shape rather than inventing an injector.
 *
 *    1. the constants match what was measured, so a later edit that quietly changes the formula goes red;
 *    2. keyword recall ranks by matched coverage, and an unrelated item does not win on its vector alone;
 *    3. ★ graph diffusion is a real behaviour, proven by the pair: on, the neighbour appears; off, it does not;
 *    4. memory spaces are isolated by scope -- one persona cannot read another's memory;
 *    5. hand-off is atomic and leaves no temporary file behind;
 *    6. a damaged line is reported loudly rather than silently reading as empty;
 *    7. a summary keeps the recent tail verbatim;
 *    8. the profile is injected as <user_profile>, and an oversized profile is REFUSED, not silently truncated;
 *    9. every action validates its arguments.
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const results = []
const check = async (name, fn) => {
  try { await fn(); results.push({ name, ok: true }) } catch (e) { results.push({ name, ok: false, note: String(e && e.message) }) }
}

const mod = await import('./dsh-memory/index.js')
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-memory-'))

function fakeCtx() {
  const sections = []
  const tools = []
  return {
    sections, tools,
    ctx: {
      systemPrompt: { section: (s) => { sections.push(s); return () => {} } },
      tools: { register: (d) => { tools.push(d); return () => {} } },
    },
  }
}
const mk = (scope) => {
  const f = fakeCtx()
  mod.apply(f.ctx, { memory: { scope, storeDir: path.join(tmp, scope) } })
  return { ...f, tool: f.tools.find((d) => d.name === 'memory') }
}

await check('① 打分常量与量到的一致（悄悄改公式会红）✓', async () => {
  assert.equal(mod.RRF_K, 60.0, 'RRF K')
  assert.equal(mod.COVERAGE_BONUS, 0.6, 'keyword coverage bonus')
  assert.equal(mod.EDGE_FLOOR, 0.03, 'diffusion floor')
  assert.equal(mod.DIM, 256)
})

await check('② 关键词优先：命中多的排前，不相关的不会靠向量赢 ✓', async () => {
  const hit = { id: 'a', title: '手机外壳的桥端口', text: '桥优先 8798，被占用就退到系统分配。', importance: 0.5 }
  hit.vec = mod.embedLocal(hit.title + ' ' + hit.text)
  const items = [hit]
  // A corpus of a realistic size. Measured: with only two items the RRF term alone (1/(60+rank)) already crosses the
  // 0.025 threshold, so a two-item corpus cannot demonstrate "unrelated items stay out" -- my own expectation was
  // wrong, not the formula. With several unrelated items their ranks drop and the answer becomes meaningful.
  for (let i = 0; i < 6; i += 1) {
    const t = '无关的条目' + i
    items.push({ id: 'n' + i, title: t, text: '完全别的主题，讲的是天气与潮汐。', importance: 1.0, vec: mod.embedLocal(t + ' 完全别的主题，讲的是天气与潮汐。') })
  }
  const r = mod.search(items, [], '桥端口 系统分配', {})
  assert.equal(r.hits[0].id, 'a', 'the keyword match must lead: ' + JSON.stringify(r.hits.map((h) => h.id)))
  assert.ok(r.hits.every((h) => h.id !== 'n0' && h.id !== 'n1'), 'unrelated items must not pass: ' + JSON.stringify(r.hits.map((h) => [h.id, h.score])))

  // ★ And the semantic channel is OFF by default, on purpose. Measured twice: the local bigram-hash embedder
  // scores unrelated Chinese text around 0.19 cosine (256 buckets collide, no tf-idf), far above the 0.025
  // threshold, so using it as a raw score made unrelated memories rank as hits. The source study's semantic channel
  // likewise only runs when an embedding endpoint is configured. A real embedder can still be supplied.
  const off = mod.search(items, [], '桥端口 系统分配', { semanticWeight: 0 })
  assert.deepEqual(off.hits.map((h) => h.id), r.hits.map((h) => h.id), 'off is the default')
  const on = mod.search(items, [], '桥端口 系统分配', { semanticWeight: 1, queryVec: mod.embedLocal('桥端口 系统分配') })
  assert.ok(on.hits.length >= r.hits.length, 'turning the semantic channel on must not remove hits')
})

await check('③ ★ 图谱扩散：开着邻居会出现，关掉就不出现（这对才是有鉴别力的）✓✓', async () => {
  const items = [
    { id: 'seed', title: '桥', text: '桥优先 8798。', importance: 0.5, vec: mod.embedLocal('桥优先 8798。') },
    { id: 'neigh', title: '授权', text: 'Shizuku 授权要在 UI 线程发起。', importance: 0.5, vec: mod.embedLocal('Shizuku 授权要在 UI 线程发起。') },
  ]
  const links = [{ source: 'seed', target: 'neigh', type: 'related', weight: 0.7 }]
  // threshold: 0 on purpose. Measured: in a small corpus the seed's own score is about 0.039, so its neighbour gets
  // 0.039*0.7*0.4 + 0.03*0.4 = 0.023 -- just under the 0.025 relevance threshold, and the mechanism would look
  // absent when it is working. The source study likewise records that the query_memory tool path uses threshold=0,
  // where the 0.025 default does not apply. Here the QUESTION is whether diffusion happens at all, so the threshold
  // is taken out of the way rather than confused with the answer.
  const on = mod.search(items, links, '桥', { threshold: 0 })
  assert.ok(on.hits.some((h) => h.id === 'neigh'), 'with diffusion on, the neighbour should appear: ' + JSON.stringify(on.hits.map((h) => h.id)))
  const off = mod.search(items, links, '桥', { edgeWeight: 0, threshold: 0 })
  assert.ok(!off.hits.some((h) => h.id === 'neigh'), 'with diffusion off it must not: ' + JSON.stringify(off.hits.map((h) => h.id)))
  // And the neighbour's score must actually come FROM the link: a heavier link propagates more than a light one.
  const heavy = mod.search(items, [{ source: 'seed', target: 'neigh', type: 'related', weight: 1.0 }], '桥', { threshold: 0 })
  const light = mod.search(items, [{ source: 'seed', target: 'neigh', type: 'related', weight: 0.1 }], '桥', { threshold: 0 })
  const scoreOf = (r) => (r.hits.find((h) => h.id === 'neigh') || {}).score || 0
  assert.ok(scoreOf(heavy) > scoreOf(light), 'link weight must matter: ' + scoreOf(heavy) + ' vs ' + scoreOf(light))
})

await check('④ 记忆空间互相隔离（一个空间读不到另一个）✓', async () => {
  const p = mk('persona-a')
  const q = mk('persona-b')
  await p.tool.execute({ action: 'save', title: '只属于 A', text: 'A 的私事：钥匙放在第二个抽屉。' })
  const inA = await p.tool.execute({ action: 'search', query: '钥匙 抽屉' })
  const inB = await q.tool.execute({ action: 'search', query: '钥匙 抽屉' })
  assert.equal(inA.hits.length, 1, 'A must find its own memory')
  assert.equal(inB.hits.length, 0, 'B must not see A memory (cross-scope hits are refused by design)')
  assert.ok(fs.existsSync(mod.recordsPath(path.join(tmp, 'persona-a'), 'persona-a')))
})

await check('⑤ 落盘交接是原子的，且不留临时文件 ✓', async () => {
  const file = path.join(tmp, 'atomic', 'user.md')
  mod.writeAtomic(file, 'hello\n')
  assert.equal(fs.readFileSync(file, 'utf8'), 'hello\n')
  const dir = path.dirname(file)
  assert.equal(fs.readdirSync(dir).filter((n) => n.includes('.tmp-')).length, 0, 'a temporary file was left behind: ' + fs.readdirSync(dir).join(','))
})

await check('⑥ 损坏的行要**大声报**，而不是静默当成空 ✓', async () => {
  const dir = path.join(tmp, 'broken')
  fs.mkdirSync(dir, { recursive: true })
  mod.appendRecord(mod.recordsPath(dir, 'broken'), { id: 'x', title: '好的', text: '桥 优先 8798', importance: 0.5 })
  fs.appendFileSync(mod.recordsPath(dir, 'broken'), '{ this is not json\n', 'utf8')
  const f = fakeCtx()
  mod.apply(f.ctx, { memory: { scope: 'broken', storeDir: dir } })
  const tool = f.tools.find((d) => d.name === 'memory')
  const r = await tool.execute({ action: 'search', query: '桥' })
  assert.equal(r.broken, 1, 'the damaged line must be counted and reported')
  const shown = tool.output.render({}, r)[0].text
  assert.match(shown, /damaged line/, 'the render must say so: ' + shown)
})

await check('⑦ 总结不吃掉最近的尾巴 ✓', async () => {
  const msgs = Array.from({ length: 30 }, (_, i) => ({ role: 'user', text: 'msg' + i }))
  const s = mod.summarise(msgs, {})
  assert.equal(s.kept.length, 6, 'the tail is kept verbatim')
  assert.deepEqual(s.kept.map((m) => m.text), msgs.slice(-6).map((m) => m.text))
  assert.ok(s.summary.includes('msg23'), 'the compressed part stops before the tail: ' + s.summary.slice(0, 120))
  assert.equal(s.compressed, 24)
  assert.equal(mod.summarise(msgs.slice(0, 5), {}).summary, '', 'a short conversation needs no summary')
})

await check('⑧ ★ 画像以 <user_profile> 注入；超限**拒绝**而不是悄悄截断 ✓✓', async () => {
  const f = mk('profile-space')
  const tool = f.tool
  await tool.execute({ action: 'profile', markdown: '# 关于我\n喜欢短句。' })
  const shown = f.sections[0].text()
  assert.match(shown, /<user_profile source="phone-memory\/profile-space\/user.md">/, 'the injection must be tagged: ' + shown)
  assert.ok(shown.includes('喜欢短句'), 'and carry the profile')
  await assert.rejects(() => tool.execute({ action: 'profile', markdown: 'x'.repeat(20000) }), /above the 12000 limit/,
    'an oversized profile must be refused, not silently cut')
  const read = await tool.execute({ action: 'profile', markdown: undefined })
  // The profile is read back trimmed, so the stored newline is not part of the length. Measured: my first
  // expectation added a character the reader deliberately removes.
  assert.equal(read.chars, '# 关于我\n喜欢短句。'.length, 'the stored profile is the one that was written')
  assert.equal(read.profile, '# 关于我\n喜欢短句。')
})

await check('⑨ 每个 action 都校验参数；link 要求两端都存在 ✓', async () => {
  const f = mk('valid')
  const tool = f.tool
  await assert.rejects(() => tool.execute({ action: 'save' }), /needs text/)
  await assert.rejects(() => tool.execute({ action: 'search', query: '  ' }), /needs a query/)
  await assert.rejects(() => tool.execute({ action: 'link', source: 'nope', target: 'nope2' }), /both ids must already exist/)
  await assert.rejects(() => tool.execute({ action: 'dance' }), /needs an action/)
  const s = await tool.execute({ action: 'stats' })
  assert.match(s.note, /0 memory item/, 'a fresh space reports zero rather than failing')
})

fs.rmSync(tmp, { recursive: true, force: true })
let pass = 0
for (const r of results) {
  console.log('    ' + (r.ok ? 'PASS' : 'FAIL') + '  ' + r.name + (r.note ? '\n           ' + r.note : ''))
  if (r.ok) pass += 1
}
console.log('    dsh-memory 模块自测：' + pass + '/' + results.length + ' 通过' + (pass === results.length ? ' ✓' : ' ✗'))
process.exit(pass === results.length ? 0 : 1)
