/** @local/dsh-persona -- the role card, injected into every session's prompt.
 *
 *  Measured from the installed Service contract before writing this, not remembered:
 *    systemPrompt.section(section: PromptSection): () => void
 *    PromptSection = { name, order: number, text: string | ((context) => string), interpolate?, complete? }
 *  `text` may be a FUNCTION, evaluated at each assembly -- which is exactly what a persona needs: the card can be
 *  changed later without re-registering the section, because the section reads the current value when it is asked.
 *
 *  Where the card lives: the shell's settings file, reached over the same loopback bridge the other bundles use.
 *  One value, owned by the phone, read by this process; a persona is text meant to be shown, so no secret is
 *  involved and no key is needed to verify any of this.
 *
 *  The section is registered once and returns the cached card. The cache is filled at activation, refreshed on
 *  demand by the `persona` tool, and never blocks assembly: if the bridge is absent the section simply says so
 *  instead of leaving a hole in the prompt.
 */
const DEFAULTS = { order: 500, maxChars: 4000, bridge: '' }
const text = (s) => [{ type: 'text', text: s }]
const EMPTY = '(no role card is set on the shell)'

/** Trim to a bounded size, on a character boundary, and say so rather than silently cutting a sentence in half. */
export function clampCard(raw, maxChars) {
  const s = typeof raw === 'string' ? raw.trim() : ''
  if (s.length <= maxChars) return s
  return s.slice(0, maxChars) + '\n… (trimmed at ' + maxChars + ' characters)'
}

/** The thinking tiers are PROMPT-LEVEL, and the names are ours, not DSH's.
 *
 *  Measured before writing this: the reachable reasoning route on this machine advertises no reasoning efforts at
 *  all, so a tier cannot be mapped onto DSH's own effort surface for it. What a tier can honestly do is tell the
 *  model how to work, which is what these are. The prompt always names the tier in force, including when it had to
 *  fall back, so nobody has to guess which behaviour is running.
 */
export const TIER_NAMES = ['fast', 'standard', 'deep']
export const TIER_GUIDANCE = {
  fast: 'Work at speed: answer directly, skip long exploration, and say plainly when something would need checking.',
  standard: 'Work normally: check what you assert, and show the evidence for anything that matters.',
  deep: 'Work slowly and adversarially: for each claim say what would falsify it, prefer the check that CAN go red over the one that cannot, and separate what was measured from what was assumed.',
}

export function readPersona(config) {
  const p = (config && config.persona) || {}
  const tiers = { ...TIER_GUIDANCE }
  if (p.tiers && typeof p.tiers === 'object') {
    for (const [k, v] of Object.entries(p.tiers)) if (typeof v === 'string' && v.trim()) tiers[k] = v
  }
  return {
    order: Number.isFinite(p.order) ? p.order : DEFAULTS.order,
    maxChars: Math.max(200, Math.min(20000, Number.isFinite(p.maxChars) ? Math.floor(p.maxChars) : DEFAULTS.maxChars)),
    bridge: (typeof p.bridge === 'string' && p.bridge) || process.env.DSH_PHONE_BRIDGE || '',
    tiers,
  }
}

/** The tier text for the prompt. Unset or unknown falls back to standard AND says so, rather than inventing a
 *  fourth behaviour or silently pretending the shell asked for one it did not. */
export function thinkingText(persona, tier) {
  const key = TIER_NAMES.includes(tier) ? tier : 'standard'
  const fellBack = key !== tier
  const guidance = (persona && persona.tiers && persona.tiers[key]) || TIER_GUIDANCE[key]
  const note = fellBack
    ? 'Thinking tier: ' + key + ' (the shell asked for "' + (tier === '' || tier === undefined ? 'nothing' : tier) + '", which is not one of ' + TIER_NAMES.join('/') + ')'
    : 'Thinking tier: ' + key
  return note + '\n' + guidance
}

/** The model a prompt is being assembled for, as a stable `provider/model` key.
 *
 *  `systemPrompt.section` receives the assembly context; its `modelSelection` is the same selection the agent loop
 *  resolves before every step. Different models react to the same card differently, so the card is keyed by it.
 */
export function selectionKey(context) {
  const s = context && (context.modelSelection || context.model)
  if (!s) return ''
  const provider = s.provider || s.providerId || s.route || ''
  const model = s.model || s.modelId || ''
  const key = (provider ? provider + '/' : '') + (model || '')
  return key === '/' ? '' : key
}

/** Pick the model-specific card, falling back to the default card when that model has none. */
export function cardFor(cache, context) {
  const key = selectionKey(context)
  if (key && cache && cache.cards && cache.cards[key]) return cache.cards[key]
  return cache || {}
}

/** Read the card from the shell. Returns the card text, or a sentence explaining why there is none. */
export async function fetchCard(bridge, maxChars, timeoutMs = 5000) {
  if (!bridge) return { text: EMPTY, source: 'no shell bridge in this process', tier: '' }
  try {
    const res = await fetch(bridge.replace(/\/+$/, '') + '/phone/settings', { signal: AbortSignal.timeout(timeoutMs) })
    if (!res.ok) return { text: EMPTY, source: 'the shell bridge answered HTTP ' + res.status, tier: '' }
    const body = await res.json()
    const card = body && body.persona
    const name = card && typeof card.name === 'string' ? card.name : ''
    const textBody = card && typeof card.text === 'string' ? card.text : ''
    const tier = card && typeof card.tier === 'string' ? card.tier : ''
    const cards = {}
    const models = card && card.models && typeof card.models === 'object' ? card.models : {}
    for (const [key, value] of Object.entries(models)) {
      if (!value || typeof value.text !== 'string' || !value.text.trim()) continue
      const n = typeof value.name === 'string' ? value.name : ''
      cards[key] = {
        text: clampCard((n ? '# ' + n + '\n' : '') + value.text, maxChars),
        tier: typeof value.tier === 'string' ? value.tier : '',
        name: n,
        raw: value.text,
      }
    }
    if (!textBody.trim()) return { text: EMPTY, source: 'the shell has no persona saved', tier, cards }
    return { text: clampCard((name ? '# ' + name + '\n' : '') + textBody, maxChars), source: 'shell settings', tier, name, raw: textBody, cards }
  } catch (error) {
    return { text: EMPTY, source: 'the shell bridge did not answer: ' + String(error && error.message), tier: '' }
  }
}

export const inject = ['tools', 'systemPrompt']

export function apply(ctx, config) {
  const persona = readPersona(config)
  const cache = { text: EMPTY, source: 'not read yet', tier: '', name: '', raw: '', cards: {} }
  const disposers = []

  // One section, registered once. Its text is a function, so it reflects whatever the cache holds at assembly time.
  disposers.push(ctx.systemPrompt.section({
    name: 'phone-persona',
    order: persona.order,
    text: (context) => cardFor(cache, context).text,
  }))
  // A second, adjacent section for the thinking tier. Kept separate from the card on purpose: the card is who the
  // model is, the tier is how hard it should work, and mixing them would make either one harder to change alone.
  disposers.push(ctx.systemPrompt.section({
    name: 'phone-thinking',
    order: persona.order + 1,
    text: (context) => thinkingText(persona, cardFor(cache, context).tier),
  }))
  // Keep the activation line's wording uniform with the other bundles: "activated" is the word the device gate
  // looks for, and it reads that word from THIS file. Measured: this line used to say "sections registered", which
  // a derived device check quite rightly could not match. The count is derived from the disposers, not typed.
  console.log('[dsh-persona] activated: registering ' + disposers.length + ' prompt sections (order ' + persona.order + '/' + (persona.order + 1) + ', bridge ' + (persona.bridge || 'none') + ')')

  // Fill the cache without blocking activation, and without letting a failure escape.
  fetchCard(persona.bridge, persona.maxChars).then((r) => {
    cache.text = r.text; cache.source = r.source; cache.tier = r.tier || ''; cache.name = r.name || ''; cache.raw = r.raw || ''
  }).catch((e) => { cache.source = 'initial read failed: ' + String(e && e.message) })

  disposers.push(ctx.tools.register({
    name: 'persona',
    description: 'Read, replace, or refresh the role card that is injected into this session\'s prompt. The card lives on the Android shell, so it is the same persona wherever this profile runs.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['show', 'set', 'refresh'], description: 'show: what is in the prompt now. set: replace the card on the shell. refresh: re-read it from the shell.' },
        name: { type: 'string', description: 'For action "set": the card\'s name, for example 小肥鱼.' },
        text: { type: 'string', description: 'For action "set": the card\'s body.' },
        tier: { type: 'string', enum: TIER_NAMES, description: 'For action "set": how hard the model should work -- fast, standard or deep. Omit it and the previous tier is kept.' }
      },
      required: ['action'],
      additionalProperties: false
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          action: { type: 'string' },
          source: { type: 'string' },
          chars: { type: 'number' },
          tier: { type: 'string' },
          name: { type: 'string' },
          text: { type: 'string' }
        },
        required: ['action'],
        additionalProperties: true
      },
      render: (_args, value) => text(
        'persona ' + value.action + ' (' + (value.chars ?? 0) + ' chars, from ' + (value.source || '?') + ')\n' + (value.text || '')
      )
    },
    execute: async (args) => {
      const action = args && args.action
      if (action === 'show') {
        return { action, source: cache.source, chars: cache.text.length, text: cache.text, tier: cache.tier || 'standard', name: cache.name }
      }
      if (action === 'refresh') {
        const r = await fetchCard(persona.bridge, persona.maxChars)
        cache.text = r.text
        cache.source = r.source
        cache.tier = r.tier || ''
        cache.name = r.name || ''
        cache.raw = r.raw || ''
        cache.cards = r.cards || {}
        return { action, source: r.source, chars: r.text.length, text: r.text, tier: cache.tier || 'standard' }
      }
      if (action === 'set') {
        const name = args && typeof args.name === 'string' ? args.name.trim() : ''
        const body = args && typeof args.text === 'string' ? args.text : ''
        if (!body.trim()) throw new Error('persona set needs the card text; pass text (and optionally name)')
        if (!persona.bridge) throw new Error('persona set needs the shell bridge, and this process has none')
        // The tier is validated here rather than written through: an unknown tier would silently fall back to
        // standard in the prompt, and the person setting it would never learn that their word did nothing.
        const wanted = args && typeof args.tier === 'string' ? args.tier.trim() : ''
        if (wanted && !TIER_NAMES.includes(wanted)) {
          throw new Error('persona set: tier must be one of ' + TIER_NAMES.join('/') + ', got "' + wanted + '"')
        }
        const tier = wanted || cache.tier || 'standard'
        // Preserve the per-model cards: this endpoint replaces the whole persona object, so a plain set would
        // silently delete every model-specific card.
        let existingModels = {}
        try {
          const curRes = await fetch(persona.bridge.replace(/\/+$/, '') + '/phone/settings', { signal: AbortSignal.timeout(5000) })
          if (curRes.ok) {
            const cur = await curRes.json()
            const curPersona = cur && cur.persona
            if (curPersona && curPersona.models && typeof curPersona.models === 'object') existingModels = curPersona.models
          }
        } catch { /* a failed read must not block saving the default card */ }
        const payload = { persona: { name, text: clampCard(body, persona.maxChars), tier, models: existingModels } }
        let res
        try {
          res = await fetch(persona.bridge.replace(/\/+$/, '') + '/phone/settings', {
            method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify(payload), signal: AbortSignal.timeout(5000),
          })
        } catch (error) {
          throw new Error('the shell bridge did not answer, so the card was not saved: ' + String(error && error.message))
        }
        if (!res.ok) throw new Error('the shell bridge answered HTTP ' + res.status + ', so the card was not saved')
        const r = await fetchCard(persona.bridge, persona.maxChars)
        cache.text = r.text
        cache.source = 'saved to the shell and re-read'
        cache.tier = r.tier || tier
        cache.name = r.name || name
        cache.raw = r.raw || body
        cache.cards = r.cards || {}
        return { action, source: cache.source, chars: cache.text.length, text: cache.text, tier: cache.tier }
      }
      throw new Error('persona needs an action: "show", "set" or "refresh"')
    }
  }))

  return () => { for (const d of disposers) { try { d() } catch { /* unloading must not throw */ } } }
}
