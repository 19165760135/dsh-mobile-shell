// shell/app/src/main/assets/app/router.mjs -- P3 module 1: model registry + per-model multi-step sub-option.
//
// The rule this module exists to enforce (user's own words): the multi-step independent-invocation option is
// a SUB-OPTION OF THE MODEL CONFIGURATION -- "turning it on for one model must not change any sibling model
// of the same provider". That is why the registry is keyed by MODEL, why planMode() only ever reads the
// model's own entry, and why the test asserts sibling isolation rather than merely trusting the shape.
//
// Two more measured constraints from the workspace side that are carried over here:
//   * Credentials are referenced by NAME (keyRef) and resolved at call time, never stored in the registry.
//   * Keyless relays are public-only: they may be used for public data, never for private payloads.
//
// The network call is INJECTED (opts.call) so the routing decisions can be tested with no network at all.
import fs from 'node:fs'

export const DEFAULTS = { enabled: false, tier: 'low', maxSteps: 20, noAccumulation: true, trace: 'run-code', onFailure: 'single' }

export function loadRegistry(path) {
  const reg = JSON.parse(fs.readFileSync(path, 'utf8'))
  if (!reg.providers || !Array.isArray(reg.models)) throw new Error('registry shape: need providers{} and models[]')
  for (const m of reg.models) {
    if (!m.id || !m.provider) throw new Error('模型条目必须带 id 与 provider: ' + JSON.stringify(m).slice(0, 80))
    if (!reg.providers[m.provider]) throw new Error('模型 ' + m.id + ' 指向了不存在的 provider: ' + m.provider)
  }
  return reg
}

export const findModel = (reg, id) => reg.models.find((m) => m.id === id) ?? null

/** The per-model sub-option, with defaults filled in. Reads ONLY this model's entry -- never a provider's. */
export function planMode(reg, id) {
  const m = findModel(reg, id)
  if (!m) throw new Error('unknown model: ' + id)
  const raw = m.multiStep ?? {}
  return { ...DEFAULTS, ...raw, modelId: m.id }
}

/** Every sibling of the given model that must remain unaffected by a change to it. Used by the test. */
export function siblings(reg, id) {
  const m = findModel(reg, id)
  if (!m) throw new Error('unknown model: ' + id)
  return reg.models.filter((x) => x.provider === m.provider && x.id !== m.id).map((x) => ({ id: x.id, multiStep: planMode(reg, x.id) }))
}

/** Route resolution with failover. `direct` means "no proxy": the measured PC-side behaviour where a
 *  missing local proxy must fall back to a direct connection instead of failing the request. */
export function routeOrder(reg, id, opts = {}) {
  const m = findModel(reg, id)
  if (!m) throw new Error('unknown model: ' + id)
  const p = reg.providers[m.provider]
  const chain = [m.provider, ...(p.fallback ?? ['direct'])]
  if (opts.requireKey === true && p.keyRef === null) return chain.filter((x) => x !== m.provider)
  return chain
}

/** One model call. `opts.call` is required (injected), so this function never touches the network by itself. */
export async function callModel(reg, id, messages, opts = {}) {
  if (typeof opts.call !== 'function') throw new Error('callModel requires opts.call (injected transport)')
  const m = findModel(reg, id)
  const p = reg.providers[m.provider]
  const key = p.keyRef ? (opts.env?.[p.keyRef] ?? null) : null
  if (p.keyRef && !key && opts.requireKey !== false) throw new Error('missing credential: ' + p.keyRef)
  return opts.call({ provider: m.provider, baseUrl: p.baseUrl, model: m.model, messages, key, trust: m.trust ?? 'private' })
}

/** The multi-step path: plan first, then one SMALL INDEPENDENT call per step, no session_key, no accumulation.
 *  Each step goes through the SAME model's own route and credential (never a sibling's). */
export async function runMultiStep(reg, id, goal, opts = {}) {
  const mode = planMode(reg, id)
  if (!mode.enabled) return { mode, steps: [], usedMultiStep: false, reason: '子选项未开启 ⇒ 走单次调用' }
  if (typeof opts.plan !== 'function' || typeof opts.step !== 'function') throw new Error('runMultiStep requires opts.plan and opts.step')
  const plan = await opts.plan({ modelId: id, goal, tier: mode.tier, maxSteps: mode.maxSteps })
  const steps = []
  const list = (plan.steps ?? []).slice(0, mode.maxSteps)
  for (const s of list) {
    // No session key and no accumulation: each step is a fresh, small, independent call through this model.
    const r = await opts.step({ modelId: id, step: s, tier: mode.tier, sessionKey: null, accumulate: !mode.noAccumulation })
    steps.push({ step: s, ok: r?.ok !== false })
    if (r?.ok === false && mode.onFailure === 'single') return { mode, steps, usedMultiStep: false, reason: '一步失败 ⇒ 按 onFailure 退回单次调用' }
  }
  return { mode, steps, usedMultiStep: true, reason: '按模型自己的子选项走多步' }
}
