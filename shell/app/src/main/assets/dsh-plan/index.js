/**
 * @local/dsh-plan -- the multi-step engine, offered as a PER-MODEL sub-option.
 *
 * The requirement (fixed by the user): multi-step must be a sub-option inside model settings, decided per model
 * configuration, OFF by default, and it must not change how other models of the same provider behave. Steps go
 * through that model's own route and credentials, and each step is one small independent call to mcp-http's
 * POST /plan (no session_key, nothing accumulated).
 *
 * Where that lands, measured from the installed Service contract rather than guessed:
 *   ctx.tools.register(definition, { when })  -- and `when` receives ToolActivationContext, which carries
 *   `modelSelection`. So the gate hangs on the model that the step actually selected, not on the provider. A
 *   sibling model therefore cannot be affected: structurally, it is a different selection.
 *
 * The shape of `modelSelection` is NOT yet measured (the contract names the type but not its fields), so the
 * reader below is deliberately tolerant and the exact field is still marked as an open question in
 * P1 six-item decision table. Being tolerant here is honest; pretending to know the field would not be.
 *
 * Config (the row's `config` in the profile patch):
 *   { "multistep": { "enabled": false, "models": [], "endpoint": "http://127.0.0.1:8797/plan" } }
 *   enabled  -- master switch, absent/false means the tool never appears
 *   models   -- allowlist of model ids; empty means "every model, but only while enabled"
 *   endpoint -- where POST /plan lives (mcp-http on the PC; on the phone it will simply report unreachable)
 */
const DEFAULTS = { enabled: false, models: [], endpoint: 'http://127.0.0.1:8797/plan' }
const text = (s) => [{ type: 'text', text: s }]

import crypto from 'node:crypto'
import fs from 'node:fs'

/* LIVE SETTINGS: this is what makes "a per-model sub-option in model settings" real rather than decorative.
 *
 * The shell passes the settings file's absolute path (DSH_PHONE_SETTINGS). Reading it here -- cached for one second,
 * so no timer or resident poller is created -- means a save in the settings page takes effect on the next tool
 * availability check. Without this the page would store a switch that nothing consults, which is exactly the defect
 * the user reported and asked to have removed or replaced.
 *
 * Precedence: the page wins over the bundle's config, because the page is the user's latest word. When the variable
 * is absent (a plain PC, or an older shell) the config alone applies -- the previous behaviour, not a silent default.
 */
const settingsPath = () => process.env.DSH_PHONE_SETTINGS || ''
let liveAt = 0
let liveValue = null
export function liveMultistep() {
  const file = settingsPath()
  if (!file) return null
  const now = Date.now()
  if (liveValue !== null && now - liveAt < 1000) return liveValue
  liveAt = now
  try {
    const doc = JSON.parse(fs.readFileSync(file, 'utf8'))
    const m = doc && doc.multistep
    liveValue = (m && typeof m === 'object') ? m : null
  } catch {
    liveValue = null
  }
  return liveValue
}

/** Forget the one-second cache. Used by the self-test so it need not sleep to prove a change takes effect. */
export function resetLiveCache() {
  liveValue = null
  liveAt = 0
}

/** Config merged with whatever the settings page saved. Exported so the self-test can drive it. */
export function effectiveConfig(config) {
  const merged = { ...DEFAULTS, ...((config && config.multistep) || {}) }
  const page = liveMultistep() || {}
  if (typeof page.enabled === 'boolean') merged.enabled = page.enabled
  if (Array.isArray(page.models)) merged.models = page.models.map(String)
  if (typeof page.endpoint === 'string' && page.endpoint) merged.endpoint = page.endpoint
  return merged
}

/* The random run code. The requirement is that every multi-step run leaves a trace that can be found again later,
 * so each run gets a short code that goes into the request AND into the result. The alphabet is the one the
 * workspace's run-code tool uses, read from memory-audit/tools/run-code.mjs rather than remembered: no 0/O/1/I/L,
 * so a code read off a screen cannot be mistyped. */
export const RUN_CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'
export function makeRunCode(prefix = 'R') {
  let s = ''
  for (let i = 0; i < 6; i += 1) s += RUN_CODE_ALPHABET[crypto.randomInt(0, RUN_CODE_ALPHABET.length)]
  return prefix + s
}

/** Leave a trace on the phone shell, when this process has a bridge to one.
 *
 *  Best effort by design: a run must not fail because its trail could not be written, and the code is in the
 *  result either way. Bounded to five seconds so a silent bridge cannot hold a step open.
 */
export async function traceRun(runCode, entry) {
  const bridge = process.env.DSH_PHONE_BRIDGE
  if (!bridge) return 'no shell bridge in this process'
  try {
    const res = await fetch(bridge.replace(/\/+$/, '') + '/phone/trace', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ runCode, ...entry }),
      signal: AbortSignal.timeout(5000)
    })
    return res.ok ? 'traced' : 'the shell bridge answered HTTP ' + res.status
  } catch (error) {
    return 'trace failed: ' + String(error && error.message)
  }
}

/** Pull a model id out of whatever the selection turns out to be. Tolerant on purpose; see the note above. */
export function modelIdOf(selection) {
  if (selection == null) return undefined
  if (typeof selection === 'string') return selection
  return selection.model ?? selection.modelId ?? selection.id ?? selection.name ?? undefined
}

/** The gate. Exported so the self-test can drive it with two different selections and compare.
 *
 *  It re-evaluates the effective config on EVERY call, so a change saved in the settings page applies to the next
 *  availability check without a restart. */
export function makeGate(config) {
  return (context) => {
    const cfg = effectiveConfig(config)
    const models = Array.isArray(cfg.models) ? cfg.models.map(String) : []
    if (cfg.enabled !== true) return false
    if (models.length === 0) return true
    const id = modelIdOf(context && context.modelSelection)
    return id != null && models.includes(String(id))
  }
}

export const inject = ['tools']

export function apply(ctx, config) {
  const gate = makeGate(config)
  const disposers = []

  disposers.push(ctx.tools.register({
    name: 'plan_run',
    description: 'Run a multi-step plan: each step is one independent call to the plan endpoint, with no session carried between steps. Only available for models whose configuration enables multi-step.',
    parameters: {
      type: 'object',
      properties: {
        goal: { type: 'string', description: 'What the plan should accomplish, in one or two sentences.' },
        steps: { type: 'number', description: 'Maximum number of steps to ask for. Default 5, maximum 20.' }
      },
      required: ['goal'],
      additionalProperties: false
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          endpoint: { type: 'string' },
          steps: { type: 'number' },
          results: { type: 'array', items: { type: 'object' } },
          note: { type: 'string' }
        },
        required: ['endpoint'],
        additionalProperties: true
      },
      render: (_args, value) => text(
        'plan endpoint ' + value.endpoint + '\n' + (value.runCode ? 'run code ' + value.runCode + '\n' : '') +
        (value.note ? value.note : (value.steps ?? 0) + ' step(s) ran independently')
      )
    },
    // This is the whole point of the file: the tool exists only for the models the configuration names.
    execute: async (args) => {
      const cfg = effectiveConfig(config)
      const goal = args && typeof args.goal === 'string' ? args.goal : ''
      if (!goal) throw new Error('plan_run needs a goal, for example: gather the phone battery, storage and build info')
      const steps = Math.min(20, Math.max(1, Number.isFinite(args && args.steps) ? Math.floor(args.steps) : 5))
      // One code per run, decided here so it exists even if the endpoint never answers -- a trace you can search for
      // must survive the failure it is meant to help diagnose.
      const runCode = makeRunCode()
      console.log('[dsh-plan] run ' + runCode + ' starts: ' + steps + ' step(s) against ' + cfg.endpoint)
      try {
        const res = await fetch(cfg.endpoint, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ goal, steps, independent: true, session_key: null, runCode }),
          signal: AbortSignal.timeout(120000)
        })
        const body = await res.text()
        if (!res.ok) {
          const traced = await traceRun(runCode, { goal, steps, endpoint: cfg.endpoint, ok: false, status: res.status })
          throw new Error('the plan endpoint answered HTTP ' + res.status + ' (run code ' + runCode + ', ' + traced + '): ' + body.slice(0, 200))
        }
        let parsed
        try { parsed = JSON.parse(body) } catch { parsed = { note: 'the endpoint answered non-JSON: ' + body.slice(0, 200) } }
        // Per-step trail, when the endpoint reports step results. ONE trace write carrying every step, not one
        // request per step: a trail that costs twenty round trips would become a reason not to leave one. Bounded
        // at twenty steps and sixty characters each, so a runaway plan cannot fill the trail with noise.
        const stepResults = Array.isArray(parsed.results)
          ? parsed.results.slice(0, 20).map((r, i) => ({
              step: i + 1,
              ok: !(r && r.isError === true),
              label: String((r && (r.name || r.tool || r.label)) || '').slice(0, 60),
            }))
          : undefined
        const traced = await traceRun(runCode, stepResults
          ? { goal, steps, endpoint: cfg.endpoint, ok: true, stepCount: stepResults.length, stepResults }
          : { goal, steps, endpoint: cfg.endpoint, ok: true })
        // runCode last, so the code this side actually used is the one reported back.
        return { endpoint: cfg.endpoint, ...parsed, runCode, traced }
      } catch (error) {
        if (error instanceof Error && error.message.startsWith('the plan endpoint answered')) throw error
        if (error && error.name === 'TimeoutError') {
          const traced = await traceRun(runCode, { goal, steps, endpoint: cfg.endpoint, ok: false, reason: 'timeout' })
          throw new Error('the plan endpoint did not answer within 120000 ms (run code ' + runCode + ', ' + traced + ')')
        }
        const traced = await traceRun(runCode, { goal, steps, endpoint: cfg.endpoint, ok: false, reason: 'unreachable' })
        throw new Error('the plan endpoint at ' + cfg.endpoint + ' is not reachable, so plan_run cannot run here (run code ' + runCode + ', ' + traced + '): ' + String(error && error.message))
      }
    }
  }, { when: gate }))

  const atStart = effectiveConfig(config)
  console.log('[dsh-plan] activated: enabled=' + atStart.enabled + ' models=[' + atStart.models.join(',') + '] endpoint=' + atStart.endpoint + ' liveSettings=' + (settingsPath() ? 'yes' : 'no'))
  return () => { for (const d of disposers) { try { d() } catch { /* unloading must not throw */ } } }
}
