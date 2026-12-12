// shell/app/src/main/assets/app/persona.mjs -- P3 module 3: character cards, multiple personas, thinking tiers.
//
// Written from scratch. Operit AI is LGPL-3.0 and its repository is explicitly NOT to be bundled or copied,
// so this module takes only the IDEA (a card carries persona + model + memory + tool bindings) and writes its
// own implementation and its own data shape. No Operit source is read into this file.
//
// The two properties worth testing here, because they are the ones that break silently in practice:
//   1. A card's model / memory / tool bindings must not leak into another card. Same failure mode as the
//      multi-step sibling rule in router.mjs, and just as invisible when it goes wrong.
//   2. Prompt assembly must be DETERMINISTIC: the same card and context must produce byte-identical text.
//      A prompt that drifts between identical calls makes every other measurement unreproducible.

export const THINKING_TIERS = ['off', 'low', 'medium', 'high']

/** Stage -> thinking tier. A tool step never needs the top tier; the final answer does. */
export const STAGE_TIERS = {
  plan: 'medium',
  tool: 'low',
  observe: 'low',
  answer: 'high',
  chat: 'low',
}

export const CARD_DEFAULTS = {
  thinking: 'medium',
  tools: [],
  memory: null,
  model: null,
  greeting: '',
}

/** Validate + fill a card. Unknown fields are kept (forward compatible), missing ones get defaults.
 *  Pure: the caller's object is never written to. Order matters and was wrong once -- validating `tools`
 *  before defaults existed made a card that simply omitted `tools` throw, contradicting the promise above. */
export function normalizeCard(card) {
  if (!card || typeof card !== 'object') throw new Error('角色卡必须是对象')
  if (!card.id || typeof card.id !== 'string') throw new Error('角色卡缺 id')
  if (!card.name || typeof card.name !== 'string') throw new Error('角色卡缺 name: ' + card.id)
  const out = { ...CARD_DEFAULTS, ...card }
  if (!Array.isArray(out.tools)) throw new Error('tools 必须是数组: ' + card.id)
  if (out.thinking && !THINKING_TIERS.includes(out.thinking)) throw new Error('思考档非法: ' + out.thinking)
  // A card must never carry a secret. Credentials are referenced by name elsewhere (see models.json keyRef).
  for (const k of Object.keys(out)) {
    if (/^(api_?key|token|secret|password)$/i.test(k)) throw new Error('角色卡不得内嵌凭据: ' + card.id + '.' + k)
    if (typeof out[k] === 'string' && /^sk-[A-Za-z0-9]{8,}$/.test(out[k])) throw new Error('角色卡里出现了密钥串: ' + card.id)
  }
  return out
}

export function makePersonaSet(cards) {
  const norm = cards.map(normalizeCard)
  const ids = new Set()
  for (const c of norm) {
    if (ids.has(c.id)) throw new Error('角色 id 重复: ' + c.id)
    ids.add(c.id)
  }
  return {
    cards: norm,
    get(id) {
      const c = norm.find((x) => x.id === id)
      if (!c) throw new Error('没有这个角色: ' + id) // explicit, never a silent fallback to the first card
      return c
    },
  }
}

/** Speaker order for a group turn. Explicit `order` wins; otherwise a deterministic round-robin. */
export function speakerOrder(set, opts = {}) {
  if (opts.order) {
    for (const id of opts.order) set.get(id)
    return [...opts.order]
  }
  const ids = set.cards.map((c) => c.id).sort()
  const turn = Number.isInteger(opts.turn) ? opts.turn : 0
  if (ids.length === 0) return []
  const start = ((turn % ids.length) + ids.length) % ids.length
  return ids.slice(start).concat(ids.slice(0, start))
}

/** Per-call thinking tier: stage default, raised/lowered by the card, and in a group turn the non-lead
 *  speakers drop one tier (measured intent: only the persona actually answering should spend the top tier). */
export function thinkingFor(set, id, stage, opts = {}) {
  const card = set.get(id)
  const base = STAGE_TIERS[stage]
  if (!base) throw new Error('未知阶段: ' + stage)
  let tier = card.thinking && card.thinking !== CARD_DEFAULTS.thinking ? card.thinking : base
  if (opts.groupTurn === true && opts.leadId && opts.leadId !== id) tier = lower(tier)
  return tier
}

function lower(tier) {
  const i = THINKING_TIERS.indexOf(tier)
  return THINKING_TIERS[Math.max(0, i - 1)]
}

/** Deterministic prompt assembly: card, then optional memory digest, then optional tool list.
 *  Same inputs must give byte-identical output, so nothing here reads clocks, env or randomness. */
export function assemblePrompt(set, id, ctx = {}) {
  const card = set.get(id)
  const parts = []
  parts.push('# 角色：' + card.name)
  if (card.persona) parts.push(String(card.persona).trim())
  if (ctx.memoryDigest) parts.push('## 已知（来自记忆）\n' + String(ctx.memoryDigest).trim())
  const tools = Array.isArray(ctx.tools) ? ctx.tools : card.tools
  if (tools && tools.length > 0) parts.push('## 可用工具\n' + tools.slice().sort().join('\n'))
  if (card.greeting && ctx.includeGreeting === true) parts.push('## 开场\n' + card.greeting)
  return parts.join('\n\n')
}

/** Resolve, for one turn, which model/memory/tools this persona uses -- and prove it is this card's own. */
export function bindingsFor(set, id) {
  const c = set.get(id)
  return { model: c.model, memory: c.memory, tools: [...c.tools].sort(), thinking: c.thinking }
}
