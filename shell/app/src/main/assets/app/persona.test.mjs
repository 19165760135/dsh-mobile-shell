// shell/app/src/main/assets/app/persona.test.mjs -- P3 module 3 assertions. Offline, no device needed.
import {
  CARD_DEFAULTS, STAGE_TIERS, THINKING_TIERS,
  assemblePrompt, bindingsFor, makePersonaSet, normalizeCard, speakerOrder, thinkingFor,
} from './persona.mjs'

let pass = 0
let fail = 0
async function t(name, fn) {
  try { await fn(); console.log('  PASS  ' + name); pass += 1 }
  catch (e) { console.log('  FAIL  ' + name + '\n        ' + String((e && e.message) || e).slice(0, 200)); fail += 1 }
}
const assert = (c, m) => { if (!c) throw new Error(m) }

const SET = makePersonaSet([
  { id: 'lead', name: '小肥鱼', persona: '稳、直、先量后说。', model: 'deepseek-account:deepseek-v4-pro', memory: 'kb-main', tools: ['shell_exec', 'read_notification'], thinking: 'high' },
  { id: 'writer', name: '智谱娘', persona: '话少，替他改字。', model: 'zhipu:glm-4-flash', memory: 'kb-writer', tools: ['read_notification'] },
  { id: 'runner', name: '豆包', persona: '跑腿，不说废话。', model: 'doubao:pro', memory: null, tools: ['screen_capture'] },
])

await t('卡形：缺 id/name 会**明确报错**（不静默补一个 ✓）', () => {
  let threw = false
  try { normalizeCard({ name: '无名' }) } catch { threw = true }
  assert(threw, '缺 id 竟然通过了')
  threw = false
  try { normalizeCard({ id: 'x' }) } catch { threw = true }
  assert(threw, '缺 name 竟然通过了')
})

await t('卡形：思考档非法即拒 ✓（只在四档里选 ✓）', () => {
  let threw = false
  try { normalizeCard({ id: 'x', name: 'x', thinking: 'ultra' }) } catch { threw = true }
  assert(threw, 'thinking=ultra 竟然通过了')
  assert(THINKING_TIERS.join(',') === 'off,low,medium,high', '档位表变了: ' + THINKING_TIERS.join(','))
})

await t('卡形：缺省值补齐 ✓（tools 空数组、thinking 默认 medium ✓）', () => {
  const c = normalizeCard({ id: 'a', name: 'a' })
  assert(Array.isArray(c.tools) && c.tools.length === 0, 'tools 缺省不是空数组')
  assert(c.thinking === CARD_DEFAULTS.thinking, 'thinking 缺省不对: ' + c.thinking)
})

await t('**卡里不许带凭据** ✓（密钥串与 key 字段都拦 ✓）', () => {
  let a = false
  try { normalizeCard({ id: 'x', name: 'x', api_key: 'whatever' }) } catch { a = true }
  assert(a, 'api_key 字段竟然通过了')
  let b = false
  try { normalizeCard({ id: 'x', name: 'x', greeting: 'sk-abcdefgh12345' }) } catch { b = true }
  assert(b, '密钥串竟然通过了')
})

await t('**多角色不串味**：每个角色解析出的 model/memory/tools 都是**它自己那份** ✓✓', () => {
  const a = bindingsFor(SET, 'lead')
  const b = bindingsFor(SET, 'writer')
  const c = bindingsFor(SET, 'runner')
  assert(a.model === 'deepseek-account:deepseek-v4-pro' && b.model === 'zhipu:glm-4-flash' && c.model === 'doubao:pro', '模型绑定串了')
  assert(a.memory === 'kb-main' && b.memory === 'kb-writer' && c.memory === null, '记忆绑定串了')
  assert(a.tools.join(',') === 'read_notification,shell_exec', 'lead 的工具集不对: ' + a.tools.join(','))
  assert(c.tools.join(',') === 'screen_capture', 'runner 的工具集不对: ' + c.tools.join(','))
})

await t('未知角色 ⇒ **明确报错**，不静默退回第一个 ✓', () => {
  let threw = false
  try { SET.get('nobody') } catch { threw = true }
  assert(threw, '未知角色竟然返回了东西')
})

await t('重复 id ⇒ 建集合时就拒 ✓（免得后写的那张悄悄盖掉前一张 ✓）', () => {
  let threw = false
  try { makePersonaSet([{ id: 'x', name: 'a' }, { id: 'x', name: 'b' }]) } catch { threw = true }
  assert(threw, '重复 id 竟然通过了')
})

await t('群聊发言顺序：显式 order 优先 ✓、否则**确定性轮转** ✓（同一 turn 两次结果一致 ✓）', () => {
  const one = speakerOrder(SET, { turn: 1 })
  const two = speakerOrder(SET, { turn: 1 })
  assert(one.join(',') === two.join(','), '同一 turn 两次结果不同: ' + one.join(',') + ' vs ' + two.join(','))
  assert(one.length === 3, '应含 3 个角色')
  const explicit = speakerOrder(SET, { order: ['runner', 'lead'] })
  assert(explicit.join(',') === 'runner,lead', '显式顺序没被尊重: ' + explicit.join(','))
  let threw = false
  try { speakerOrder(SET, { order: ['nobody'] }) } catch { threw = true }
  assert(threw, '显式顺序里有不存在的角色竟然通过了')
})

await t('**思考分层**：阶段决定基准档 ✓（工具步低、终答高 ✓）', () => {
  assert(STAGE_TIERS.tool === 'low' && STAGE_TIERS.answer === 'high', '阶段档位表变了')
  const runner = { id: 'r2', name: 'r2', tools: [] }
  const s2 = makePersonaSet([runner])
  assert(thinkingFor(s2, 'r2', 'tool') === 'low', '工具步应当是 low')
  assert(thinkingFor(s2, 'r2', 'answer') === 'high', '终答应当是 high')
})

await t('**思考分层**：角色自定的档位**覆盖**阶段基准 ✓', () => {
  assert(thinkingFor(SET, 'lead', 'tool') === 'high', 'lead 自定 high 应覆盖工具步的 low: ' + thinkingFor(SET, 'lead', 'tool'))
})

await t('**思考分层**：群聊时**非主讲降一档** ✓（只有真正答话的那个花最高档 ✓）', () => {
  const lead = thinkingFor(SET, 'lead', 'answer', { groupTurn: true, leadId: 'lead' })
  const other = thinkingFor(SET, 'lead', 'answer', { groupTurn: true, leadId: 'writer' })
  assert(lead === 'high', '主讲应保持 high: ' + lead)
  assert(other === 'medium', '非主讲应降一档: ' + other)
})

await t('未知阶段 ⇒ 报错（不悄悄按最低档跑 ✓）', () => {
  let threw = false
  try { thinkingFor(SET, 'lead', 'telepathy') } catch { threw = true }
  assert(threw, '未知阶段竟然通过了')
})

await t('**提示词装配是确定性的**：同输入两次**逐字节相同** ✓✓（不然一切测量都不可复现 ✓）', () => {
  const ctx = { memoryDigest: '他今天在造手机壳。', tools: ['read_notification', 'shell_exec'] }
  const one = assemblePrompt(SET, 'lead', ctx)
  const two = assemblePrompt(SET, 'lead', ctx)
  assert(one === two, '两次装配结果不同')
  assert(one.includes('小肥鱼'), '提示词里没有角色名')
  assert(one.includes('## 可用工具'), '提示词里没有工具段')
  assert(one.indexOf('read_notification') < one.indexOf('shell_exec'), '工具段没有稳定排序: ' + one)
})

await t('提示词装配：不同角色 ⇒ 不同提示词 ✓（不会串到同一张卡 ✓）', () => {
  const a = assemblePrompt(SET, 'lead', {})
  const b = assemblePrompt(SET, 'writer', {})
  assert(a !== b, '两张卡的提示词居然一样')
  assert(a.includes('稳、直、先量后说'), 'lead 的人设没进去')
  assert(!a.includes('话少'), 'lead 的提示词里混进了别人的话')
})

await t('提示词装配：不读时钟/环境/随机 ⇒ 与运行次数无关 ✓', () => {
  const before = assemblePrompt(SET, 'runner', { memoryDigest: 'x' })
  const t0 = Date.now()
  while (Date.now() - t0 < 5) { /* spin: a clock-reading implementation would drift here */ }
  const after = assemblePrompt(SET, 'runner', { memoryDigest: 'x' })
  assert(before === after, '等待前后结果不同 ⇒ 装配里掺了时间')
})

console.log('\n  persona 模块自测：' + pass + '/' + (pass + fail) + ' 通过' + (fail === 0 ? ' ✓' : ' ✗'))
process.exit(fail === 0 ? 0 : 1)
