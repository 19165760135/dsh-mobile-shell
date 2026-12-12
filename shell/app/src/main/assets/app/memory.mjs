// shell/app/src/main/assets/app/memory.mjs -- P3 module 4: vector memory, summarisation, disk hand-off.
//
// Written from scratch as the self-written replacement for the Operit memory library (P0 verdict: Operit is
// LGPL-3.0 and is NOT bundled; only the idea is reused, and the idea is not copyrightable). No Operit source
// was read into this file.
//
// Three properties this module is built around, each of which the tests actually exercise:
//   1. Deterministic, offline embedding by default. Network embeddings are better, but a memory system that
//      cannot run without a network cannot be tested. So the default embedder hashes character bigrams --
//      crude, but stable, and replaceable by injection.
//   2. A summary NEVER replaces the recent turns. It compresses the older part and keeps the tail verbatim;
//      a summary that eats the tail loses exactly the context the next step needs.
//   3. Disk hand-off is atomic and verifiable. A half-written index must be detectable, and corruption must be
//      reported loudly rather than silently starting from empty -- silently empty looks identical to "new user".
import fs from 'node:fs'
import path from 'node:path'

export const DEFAULTS = { dim: 256, summaryAtMessages: 24, keepTail: 6, scope: 'default' }

/** Deterministic offline embedding: character bigrams hashed into a fixed-width vector, then L2-normalised.
 *  Same text always yields the same vector, which is what makes every other measurement reproducible. */
export function embedLocal(text, dim = DEFAULTS.dim) {
  const v = new Float64Array(dim)
  const s = String(text)
  for (let i = 0; i < s.length; i += 1) {
    const bi = s.slice(i, i + 2)
    let h = 2166136261
    for (let k = 0; k < bi.length; k += 1) { h ^= bi.charCodeAt(k); h = Math.imul(h, 16777619) }
    v[Math.abs(h) % dim] += 1
  }
  let norm = 0
  for (let i = 0; i < dim; i += 1) norm += v[i] * v[i]
  norm = Math.sqrt(norm) || 1
  for (let i = 0; i < dim; i += 1) v[i] /= norm
  return Array.from(v)
}

export const cosine = (a, b) => {
  let d = 0
  for (let i = 0; i < a.length; i += 1) d += a[i] * b[i]
  return d
}

export function makeMemory(opts = {}) {
  const cfg = { ...DEFAULTS, ...opts }
  const embed = typeof opts.embed === 'function' ? opts.embed : (t) => embedLocal(t, cfg.dim)
  const items = []
  return {
    cfg,
    add(entry) {
      if (!entry || typeof entry.text !== 'string' || entry.text.length === 0) throw new Error('记忆条目必须有 text')
      const scope = entry.scope ?? cfg.scope
      const rec = { id: entry.id ?? 'm' + (items.length + 1), scope, text: entry.text, at: entry.at ?? null, vec: embed(entry.text) }
      items.push(rec)
      return rec
    },
    size: () => items.length,
    /** Search inside ONE scope. Cross-scope hits are refused by design: a persona must not read another's memory. */
    search(query, o = {}) {
      const scope = o.scope ?? cfg.scope
      const qv = embed(query)
      return items
        .filter((it) => it.scope === scope)
        .map((it) => ({ id: it.id, scope: it.scope, text: it.text, score: cosine(qv, it.vec) }))
        .sort((a, b) => b.score - a.score)
        .slice(0, o.limit ?? 5)
    },
    all: () => items.map((it) => ({ id: it.id, scope: it.scope, text: it.text })),
  }
}

/** Decide whether to summarise, and what the model should see afterwards.
 *  Old part -> summariser (injected, typically a cheap-tier call); recent tail stays verbatim. */
export function planContext(messages, opts = {}) {
  const cfg = { ...DEFAULTS, ...opts }
  const tail = cfg.keepTail
  if (messages.length <= cfg.summaryAtMessages) {
    return { summarize: false, older: [], tail: messages, reason: '未过阈值 ⇒ 不总结（省一次调用）' }
  }
  const cut = messages.length - tail
  return {
    summarize: true,
    older: messages.slice(0, cut),
    tail: messages.slice(cut),
    reason: '过阈值 ⇒ 压缩前 ' + cut + ' 条、保留最近 ' + tail + ' 条原文',
  }
}

/** Build the context a next step receives: summary first, verbatim tail after it. */
export function buildContext(plan, summaryText) {
  const parts = []
  if (plan.summarize) parts.push('## 前情提要（已压缩）\n' + String(summaryText ?? '').trim())
  for (const m of plan.tail) parts.push((m.role ?? 'user') + ': ' + String(m.content ?? ''))
  return parts.join('\n')
}

/** Atomic, verifiable write: validate everything FIRST, then temp file, then rename over the target.
 *  The order matters and was wrong once: writing before validating let a payload with text:null overwrite a
 *  good file. Same class of mistake as normalising before validating in persona.mjs -- act only after checking. */
export function saveMemory(file, payload) {
  const dir = path.dirname(file)
  const lines = []
  for (const it of payload.items ?? []) {
    if (!it || typeof it.text !== 'string' || it.text.length === 0) throw new Error('拒绝落盘：条目缺 text（目标文件未被触碰）: ' + JSON.stringify(it))
    lines.push(JSON.stringify({ id: it.id, scope: it.scope, text: it.text, at: it.at ?? null }))
  }
  for (const s of payload.summaries ?? []) {
    if (!s || typeof s.text !== 'string' || s.text.length === 0) throw new Error('拒绝落盘：提要缺 text（目标文件未被触碰）')
    lines.push(JSON.stringify({ kind: 'summary', scope: s.scope, text: s.text, at: s.at ?? null }))
  }
  fs.mkdirSync(dir, { recursive: true })
  const tmp = file + '.tmp-' + process.pid
  const body = lines.join('\n') + (lines.length ? '\n' : '')
  fs.writeFileSync(tmp, body, 'utf8')
  fs.renameSync(tmp, file)
  return { file, lines: lines.length, bytes: Buffer.byteLength(body, 'utf8') }
}

/** Load. Corruption is REPORTED, never smoothed over into an empty store. */
export function loadMemory(file) {
  if (!fs.existsSync(file)) return { items: [], summaries: [], status: 'absent' }
  const text = fs.readFileSync(file, 'utf8')
  const items = []
  const summaries = []
  const bad = []
  const lines = text.split('\n')
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i].trim()
    if (line === '') continue
    try {
      const o = JSON.parse(line)
      if (o.kind === 'summary') summaries.push(o)
      else if (typeof o.text === 'string') items.push(o)
      else bad.push(i + 1)
    } catch { bad.push(i + 1) }
  }
  return { items, summaries, status: bad.length ? 'corrupt' : 'ok', badLines: bad }
}
