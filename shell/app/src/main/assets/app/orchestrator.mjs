// shell/app/src/main/assets/app/orchestrator.mjs -- P3 module 5: multi-step orchestration with traceability.
//
// This is the mcp-http lineage: a planning call produces steps, then EACH STEP IS ONE SMALL INDEPENDENT CALL
// with no session key and no accumulation. Two of those words are easy to claim and hard to verify, so this
// module makes both mechanical:
//
//   * "no accumulation" is measured, not asserted in prose: every step's request payload must not grow with
//     the step index. The test feeds a deliberately chatty step and checks the growth stays inside a bound.
//   * "traceability" means every step of one run carries THE SAME run code, minted from an alphabet without
//     confusable characters, and the trace file round-trips as valid JSON lines with no credential inside.
//
// Credentials never enter this module: callers pass an injected transport, and the trace writer redacts.
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

/** Confusable-free alphabet (no 0/O, no 1/I/L). Same reasoning as the workspace-side run codes: a code that
 *  can be misread is a code that cannot be used as evidence.
 *  Note: the first draft of this line kept the L while claiming to exclude it, and the module's own test
 *  caught the contradiction. L is excluded because uppercase L is confusable with I and 1 in common fonts. */
export const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'

export function mintRunCode(len = 7, randomBytes = crypto.randomBytes) {
  const bytes = randomBytes(len)
  let out = ''
  for (let i = 0; i < len; i += 1) out += CODE_ALPHABET[bytes[i] % CODE_ALPHABET.length]
  return out
}

/** Redact anything that looks like a secret before it can reach a log that outlives the session. */
export function redact(value) {
  if (value === null || value === undefined) return value
  if (typeof value === 'string') {
    return value
      .replace(/sk-[A-Za-z0-9_-]{8,}/g, '[redacted]')
      .replace(/(authorization|api[-_]?key|token|secret)"?\s*[:=]\s*"?[^\s",}]+/gi, '$1=[redacted]')
  }
  if (Array.isArray(value)) return value.map(redact)
  if (typeof value === 'object') {
    const out = {}
    for (const [k, v] of Object.entries(value)) {
      if (/^(api[-_]?key|token|secret|password|authorization)$/i.test(k)) out[k] = '[redacted]'
      else out[k] = redact(v)
    }
    return out
  }
  return value
}

export const approxBytes = (v) => Buffer.byteLength(typeof v === 'string' ? v : JSON.stringify(v), 'utf8')

/** Append one JSON line per step: durable, greppable by run code, and never carrying a credential. */
export function makeTraceSink(file) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  return {
    file,
    write(record) {
      const line = JSON.stringify(redact(record))
      fs.appendFileSync(file, line + '\n', 'utf8')
      return line
    },
    read() {
      if (!fs.existsSync(file)) return []
      const out = []
      for (const l of fs.readFileSync(file, 'utf8').split('\n')) {
        const t = l.trim()
        if (t === '') continue
        out.push(JSON.parse(t))
      }
      return out
    },
  }
}

/**
 * Run a multi-step task the mcp-http way.
 * opts.plan({ goal, runCode, tier }) -> { steps: [...] }        one small independent call
 * opts.step({ step, runCode, index, tier, sessionKey }) -> any  one small independent call per step
 * opts.trace: sink from makeTraceSink (required -- no trace, no run: the point is the evidence)
 */
export async function orchestrate(goal, opts = {}) {
  if (typeof opts.plan !== 'function' || typeof opts.step !== 'function') throw new Error('orchestrate requires opts.plan and opts.step')
  if (!opts.trace || typeof opts.trace.write !== 'function') throw new Error('orchestrate requires opts.trace (run without a trace is not allowed)')
  const runCode = opts.runCode ?? mintRunCode()
  const tier = opts.tier ?? 'low'
  const maxSteps = opts.maxSteps ?? 40
  const payloadSizes = []

  const plan = await opts.plan({ goal, runCode, tier })
  const steps = (plan.steps ?? []).slice(0, maxSteps)
  opts.trace.write({ kind: 'plan', runCode, tier, goalBytes: approxBytes(goal), steps: steps.length })

  const done = []
  for (let i = 0; i < steps.length; i += 1) {
    // Each step: fresh, independent, no session key, and carrying only its own instruction.
    const call = { step: steps[i], runCode, index: i, tier, sessionKey: null, accumulate: false }
    payloadSizes.push(approxBytes(call.step))
    let result = null
    let error = null
    try { result = await opts.step(call) } catch (e) { error = String((e && e.message) || e) }
    opts.trace.write({ kind: 'step', runCode, index: i, stepBytes: approxBytes(call.step), sessionKey: call.sessionKey, error, hasResult: result !== null })
    done.push({ index: i, step: steps[i], ok: error === null, result, error })
    if (error !== null && (opts.onFailure ?? 'single') === 'single') break
  }

  // "No accumulation": the largest step's payload must not exceed the first by more than a small factor.
  const first = payloadSizes[0] ?? 0
  const largest = payloadSizes.reduce((a, b) => Math.max(a, b), 0)
  const growth = first === 0 ? 0 : largest / first
  return {
    runCode,
    tier,
    steps: done,
    payloadSizes,
    growth,
    accumulated: growth > (opts.growthLimit ?? 1.5),
    stoppedAt: done.length < steps.length ? done.length : null,
  }
}

/** Rebuild the story of a run from its trace alone -- this is what the run code is for. */
export function replay(traceRecords, runCode) {
  const mine = traceRecords.filter((r) => r.runCode === runCode)
  const plan = mine.find((r) => r.kind === 'plan') ?? null
  const steps = mine.filter((r) => r.kind === 'step').sort((a, b) => a.index - b.index)
  return {
    runCode,
    planned: plan ? plan.steps : null,
    executed: steps.length,
    failed: steps.filter((s) => s.error).map((s) => ({ index: s.index, error: s.error })),
    sessionKeysUsed: [...new Set(steps.map((s) => String(s.sessionKey)))],
  }
}
