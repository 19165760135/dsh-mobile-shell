/** @local/dsh-router -- routing POLICY, deliberately not a model client.
 *
 *  What this does and does not do. It answers "for this role, which provider should be tried first, and what next
 *  if that one failed", and it records each attempt on the shell's trail so a run can be read back by its code.
 *  It does NOT call a model: the shape of DSH's own model-call API has not been measured here, and inventing one
 *  would be writing a contract out of hope. DSH's model machinery keeps doing the calling; this decides the order.
 *
 *  That split is what makes the whole item verifiable without credentials: the policy is pure, and the parts that
 *  need a key are exactly the parts this bundle never touches. Keys are named as environment variables in each
 *  provider entry and never stored.
 *
 *  Config (the row's `config`):
 *   routing:
 *     attempts: 3                      how many providers one role may try
 *     timeoutMs: 30000                 handed to the caller as advice for each attempt
 *     providers: [{ name, endpoint, keyEnv }]
 *     roles: { <roleId>: { prefer: [providerName, ...], model?: '...' } }
 */
const DEFAULTS = { attempts: 3, timeoutMs: 30000, providers: [], roles: {} }
const text = (s) => [{ type: 'text', text: s }]

/** Normalise the row's config into something the policy can trust, tolerating a half-filled table. */
export function readRouting(config) {
  const r = (config && config.routing) || {}
  const providers = Array.isArray(r.providers) ? r.providers.filter((p) => p && p.name) : []
  const roles = {}
  for (const [id, v] of Object.entries(r.roles || {})) {
    const prefer = Array.isArray(v && v.prefer) ? v.prefer.filter((n) => providers.some((p) => p.name === n)) : []
    roles[id] = { prefer, model: (v && v.model) || '' }
  }
  return {
    attempts: Math.max(1, Math.min(10, Number.isFinite(r.attempts) ? Math.floor(r.attempts) : DEFAULTS.attempts)),
    timeoutMs: Math.max(1000, Math.min(600000, Number.isFinite(r.timeoutMs) ? Math.floor(r.timeoutMs) : DEFAULTS.timeoutMs)),
    providers,
    roles,
  }
}

/**
 * The policy itself, as a pure function so it can be asserted directly.
 *   role        -- which role's order to use
 *   failed      -- provider names already tried and failed for THIS step (any order)
 * Returns the ordered, bounded attempt list: the role's preference first, then every other provider as a last
 * resort -- so a role with one preferred provider still has somewhere to go, which is what "multi-brand fallback"
 * has to mean in practice.
 */
export function routeOrder(routing, role, failed = []) {
  const tried = new Set(Array.isArray(failed) ? failed : [])
  const pref = (routing.roles[role] && routing.roles[role].prefer) || []
  const rest = routing.providers.map((p) => p.name).filter((n) => !pref.includes(n))
  const order = [...pref, ...rest].filter((n) => !tried.has(n)).slice(0, routing.attempts)
  const withModel = order.map((n) => {
    const p = routing.providers.find((x) => x.name === n)
    return { name: n, endpoint: p ? p.endpoint : '', keyEnv: p ? p.keyEnv : '', model: (routing.roles[role] && routing.roles[role].model) || '' }
  })
  return { role, order: withModel, skipped: [...tried] }
}

export const inject = ['tools']

export function apply(ctx, config) {
  const routing = readRouting(config)
  const disposers = []

  disposers.push(ctx.tools.register({
    name: 'route',
    description: 'Routing policy for a role: which provider to try first and what to try next after failures. Use action "order" to get the attempt list for a step, and action "note" to record what happened on the shell\'s run trail.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['order', 'note'], description: 'order: ask for the attempt list. note: record an attempt result on the trail.' },
        role: { type: 'string', description: 'Role id from the routing table, for example json, plan, long or review.' },
        failed: { type: 'array', items: { type: 'string' }, description: 'For action "order": provider names already tried and failed for this step.' },
        provider: { type: 'string', description: 'For action "note": which provider the attempt used.' },
        ok: { type: 'boolean', description: 'For action "note": did that attempt succeed.' },
        runCode: { type: 'string', description: 'For action "note": the run code this attempt belongs to.' },
        reason: { type: 'string', description: 'For action "note": why it failed, when it did.' }
      },
      required: ['action'],
      additionalProperties: false
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          role: { type: 'string' },
          order: { type: 'array', items: { type: 'object' } },
          skipped: { type: 'array', items: { type: 'string' } },
          traced: { type: 'string' },
          note: { type: 'string' }
        },
        required: ['role'],
        additionalProperties: true
      },
      render: (_args, value) => {
        if (Array.isArray(value.order)) {
          if (value.order.length === 0) return text('role ' + value.role + ': nothing left to try' + (value.skipped && value.skipped.length ? ' (already failed: ' + value.skipped.join(', ') + ')' : ''))
          return text('role ' + value.role + ': try ' + value.order.map((o) => o.name + (o.model ? ' (' + o.model + ')' : '')).join(' → ') +
            (value.skipped && value.skipped.length ? '\nskipping: ' + value.skipped.join(', ') : ''))
        }
        return text(String(value.note || 'noted'))
      }
    },
    execute: async (args) => {
      const action = args && args.action
      if (action === 'order') {
        const role = args && typeof args.role === 'string' ? args.role : ''
        if (!role) throw new Error('route needs a role, for example json or plan')
        if (!routing.roles[role]) {
          const known = Object.keys(routing.roles)
          throw new Error('no such role: ' + role + (known.length ? ' (configured: ' + known.join(', ') + ')' : ' (the routing table is empty)'))
        }
        return routeOrder(routing, role, args.failed || [])
      }
      if (action === 'note') {
        const role = args && typeof args.role === 'string' ? args.role : ''
        const provider = args && typeof args.provider === 'string' ? args.provider : ''
        if (!role || !provider) throw new Error('route note needs both role and provider')
        const entry = {
          kind: 'route-attempt', role, provider,
          ok: args.ok === true,
          runCode: typeof args.runCode === 'string' ? args.runCode : '',
          reason: typeof args.reason === 'string' ? args.reason.slice(0, 120) : '',
        }
        // Best effort, same as the multi-step trail: recording must never be the reason a step fails.
        const bridge = process.env.DSH_PHONE_BRIDGE
        if (!bridge) return { role, traced: 'no shell bridge in this process', note: 'noted locally only' }
        try {
          const res = await fetch(bridge.replace(/\/+$/, '') + '/phone/trace', {
            method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify(entry), signal: AbortSignal.timeout(5000),
          })
          return { role, traced: res.ok ? 'traced' : 'the shell bridge answered HTTP ' + res.status, note: 'recorded' }
        } catch (error) {
          return { role, traced: 'trace failed: ' + String(error && error.message), note: 'the attempt stands; only its record was lost' }
        }
      }
      throw new Error('route needs an action: "order" or "note"')
    }
  }))

  console.log('[dsh-router] activated with ' + routing.providers.length + ' provider(s) and ' + Object.keys(routing.roles).length + ' role(s)')
  return () => { for (const d of disposers) { try { d() } catch { /* unloading must not throw */ } } }
}
