/** @local/dsh-memory -- recall, links, hand-off and the profile that goes into the prompt.
 *
 *  Shape follows what the Operit source study measured, not what sounds nice:
 *    - there is NO automatic top-K memory injection into the system prompt anywhere in their code. Memory reaches
 *      the model through TOOL RESULTS plus a user.md profile injected as <user_profile>. So this bundle provides
 *      tools, and injects exactly one thing: the profile. Inventing an automatic injector would be inventing a
 *      behaviour nobody measured.
 *    - scoring is Reciprocal Rank Fusion: 1/(60 + rank), with a small keyword-coverage bonus (1 + 0.6*matched/total)
 *      and one-hop graph diffusion from the top seeds: source*link.weight*edgeWeight + 0.03*edgeWeight. The measured
 *      device config weights keywords ABOVE vectors (3.0 vs 1.0), which is why this is keyword-first: vectors come
 *      later and only help when there is something to rank.
 *    - a summary never eats the recent tail, and a half-written file must be detectable: hand-off is write-temp-then-
 *      rename, and the reader reports corruption loudly instead of silently starting from empty.
 *
 *  The embedder is the deterministic bigram-hash one (the same idea as the self-written app module): offline, stable,
 *  therefore testable. It can be replaced by injection when a real embedding endpoint is configured.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'

const DEFAULTS = { scope: 'default', order: 520, maxProfileChars: 12000, storeDir: '' }
const text = (s) => [{ type: 'text', text: s }]

export const RRF_K = 60.0
export const COVERAGE_BONUS = 0.6
export const EDGE_FLOOR = 0.03
export const DIM = 256

/** Same deterministic embedding the app module uses: character bigrams hashed into a fixed width, L2-normalised. */
export function embedLocal(s, dim = DIM) {
  const v = new Float64Array(dim)
  const str = String(s)
  for (let i = 0; i < str.length; i += 1) {
    const bi = str.slice(i, i + 2)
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
  if (!a || !b || a.length !== b.length) return 0
  let d = 0
  for (let i = 0; i < a.length; i += 1) d += a[i] * b[i]
  return d
}

/** Where the memory lives. Under the host's own DSH_HOME unless a directory is given. */
export function resolveStoreDir(config) {
  const p = (config && config.memory) || {}
  if (typeof p.storeDir === 'string' && p.storeDir) return p.storeDir
  const home = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
  return path.join(home, 'phone-memory')
}

/** One space per scope: a persona must not read another's memory, so the file names carry the scope. */
export const recordsPath = (dir, scope) => path.join(dir, 'scope-' + scope + '.jsonl')
export const linksPath = (dir, scope) => path.join(dir, 'scope-' + scope + '-links.jsonl')
export const profilePath = (dir, scope) => path.join(dir, 'scope-' + scope + '-user.md')

/** Append one record. Atomic at the line level: a partial line cannot be produced by appendFileSync of one string. */
export function appendRecord(file, rec) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.appendFileSync(file, JSON.stringify(rec) + '\n', 'utf8')
  return rec
}

/** Read every record, reporting corruption LOUDLY. Silence here would look exactly like "a new user". */
export function readRecords(file, scope) {
  if (!fs.existsSync(file)) return { items: [], broken: 0, path: file }
  const lines = fs.readFileSync(file, 'utf8').split('\n').filter((l) => l.trim() !== '')
  let broken = 0
  const items = []
  for (const l of lines) {
    try { items.push(JSON.parse(l)) } catch { broken += 1 }
  }
  return { items, broken, path: file, scope }
}

/** Write-then-rename, so a reader never sees half a file. */
export function writeAtomic(file, body) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = file + '.tmp-' + crypto.randomBytes(4).toString('hex')
  fs.writeFileSync(tmp, body, 'utf8')
  fs.renameSync(tmp, file)
  return file
}

/** Tokenise for keyword ranking: lowercase, split on anything that is not a letter, digit or CJK character. */
export function tokens(s) {
  return String(s).toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((t) => t.length > 0)
}

/**
 * Reciprocal Rank Fusion over the channels that exist here: keyword (title+content tokens, with the measured
 * coverage bonus) and one-hop graph diffusion from the top seeds. Vectors contribute only when a vector is present,
 * and only as a rank channel -- keyword-first, exactly as the measured device weights imply.
 */
export function search(items, links, query, opts = {}) {
  const q = tokens(query)
  const kw = Number.isFinite(opts.keywordWeight) ? opts.keywordWeight : 3.0
  const edgeWeight = Number.isFinite(opts.edgeWeight) ? opts.edgeWeight : 0.4
  // Semantic defaults to OFF. Measured in the source study: the semantic channel there runs only when
  // `effectiveSemanticWeight > 0 && cloudConfig.isReady()` -- i.e. with no embedding endpoint configured it does
  // not run at all. That matters here for a second reason too: the local bigram-hash embedder is a placeholder,
  // and MEASURED, it scores unrelated Chinese text around 0.19 cosine (256 buckets collide, no tf-idf), which is
  // far above the 0.025 relevance threshold. Adding that as a raw score made unrelated memories rank as hits. So the
  // channel is off unless a real embedder is supplied, and then it contributes as a rank channel.
  const semanticWeight = Number.isFinite(opts.semanticWeight) ? opts.semanticWeight : 0
  const limit = Number.isFinite(opts.limit) ? opts.limit : 20
  const threshold = Number.isFinite(opts.threshold) ? opts.threshold : 0.025
  const queryVec = opts.queryVec || (opts.embed ? opts.embed(query) : null)
  const scores = new Map()

  // Keyword channel, ranked per the measured rule: more matched tokens first, then importance, then recency.
  //
  // Matching is SUBSTRING containment on the joined text, not token equality. Measured twice: tokenising Chinese on
  // non-CJK boundaries turns a whole clause into one token, so a query of "key" can never equal "key in the second drawer",
  // and keyword recall silently found nothing -- it only appeared to work while the semantic channel was masking it.
  // The source study's own keyword channel uses containment (`contains(title, fragment, CASE_INSENSITIVE)`), which
  // is why this follows that rule rather than a word-boundary one.
  const keywordRanks = items
    .map((it) => {
      const hayText = ((it.title || '') + ' ' + (it.text || '')).toLowerCase()
      const hay = tokens(hayText)
      const matched = q.filter((t) => hayText.includes(t)).length
      return { it, matched, hay }
    })
    .filter((c) => c.matched > 0)
    .sort((a, b) => (b.matched - a.matched) || ((b.it.importance ?? 0.5) - (a.it.importance ?? 0.5)) || ((b.it.at ?? 0) - (a.it.at ?? 0)))
  keywordRanks.forEach((c, i) => {
    const imp = c.it.importance ?? 0.5
    const coverage = 1 + COVERAGE_BONUS * (c.matched / Math.max(1, q.length))
    const add = (1 / (RRF_K + i + 1)) * imp * kw * coverage
    scores.set(c.it.id, (scores.get(c.it.id) || 0) + add)
  })

  // Semantic channel: rank by cosine, then the measured semantic term. Only when a weight is asked for AND a
  // query vector exists -- see the note above on why this is off by default.
  const withVec = items.filter((it) => Array.isArray(it.vec))
  if (semanticWeight > 0 && queryVec && withVec.length > 0) {
    const semRanks = withVec.map((it) => ({ it, sim: cosine(queryVec, it.vec) })).sort((a, b) => b.sim - a.sim)
    semRanks.forEach((c, i) => {
      const imp = c.it.importance ?? 0.5
      const add = ((1 / (RRF_K + i + 1)) * Math.sqrt(imp) + c.sim * semanticWeight) * (1 / Math.sqrt(Math.max(1, q.length)))
      scores.set(c.it.id, (scores.get(c.it.id) || 0) + add)
    })
  }

  // Graph diffusion, one hop, both directions, from the top seeds only, with the measured floor.
  if (edgeWeight > 0) {
    const seeds = [...scores.entries()].sort((a, b) => b[1] - a[1]).slice(0, 10)
    for (const [seedId, seedScore] of seeds) {
      for (const l of links) {
        const other = l.source === seedId ? l.target : (l.target === seedId ? l.source : null)
        if (!other) continue
        const w = Number.isFinite(l.weight) ? Math.max(0, Math.min(1, l.weight)) : 1.0
        scores.set(other, (scores.get(other) || 0) + seedScore * w * edgeWeight + EDGE_FLOOR * edgeWeight)
      }
    }
  }

  const hits = [...scores.entries()]
    .filter(([, s]) => s >= threshold)
    .sort((a, b) => b[1] - a[1])
    .slice(0, limit)
    .map(([id, score]) => ({ id, score, item: items.find((i) => i.id === id) }))
  return { query, matched: keywordRanks.length, considered: items.length, threshold, hits }
}

/** Keep the tail verbatim and compress only what is older; a summary that eats the tail loses what the next step needs. */
export function summarise(messages, opts = {}) {
  const summaryAt = Number.isFinite(opts.summaryAtMessages) ? opts.summaryAtMessages : 24
  const keepTail = Number.isFinite(opts.keepTail) ? opts.keepTail : 6
  if (messages.length <= summaryAt) return { summary: '', kept: messages, compressed: 0 }
  const older = messages.slice(0, messages.length - keepTail)
  const kept = messages.slice(messages.length - keepTail)
  const summary = 'earlier ' + older.length + ' message(s), compressed:\n' + older
    .map((m) => '- ' + String(m.role || '?') + ': ' + String(m.text || '').replace(/\s+/g, ' ').slice(0, 120))
    .join('\n')
  return { summary, kept, compressed: older.length }
}

export function trimProfile(body, maxChars) {
  const s = typeof body === 'string' ? body.trim() : ''
  if (s.length <= maxChars) return s
  throw new Error('the profile would be ' + s.length + ' characters, above the ' + maxChars + ' limit; shorten it rather than writing a truncated profile')
}

export function readMemoryConfig(config) {
  const p = (config && config.memory) || {}
  return {
    scope: (typeof p.scope === 'string' && p.scope) || DEFAULTS.scope,
    order: Number.isFinite(p.order) ? p.order : DEFAULTS.order,
    maxProfileChars: Math.max(500, Math.min(60000, Number.isFinite(p.maxProfileChars) ? Math.floor(p.maxProfileChars) : DEFAULTS.maxProfileChars)),
    storeDir: resolveStoreDir(config),
  }
}

export const inject = ['tools', 'systemPrompt']

export function apply(ctx, config) {
  const cfg = readMemoryConfig(config)
  const cache = { profile: '', stuck: '' }
  const disposers = []

  const load = () => {
    try {
      const r = readRecords(recordsPath(cfg.storeDir, cfg.scope), cfg.scope)
      const l = readRecords(linksPath(cfg.storeDir, cfg.scope), cfg.scope)
      return { items: r.items, links: l.items, broken: r.broken + l.broken, dir: cfg.storeDir, scope: cfg.scope }
    } catch (error) {
      return { items: [], links: [], broken: 0, dir: cfg.storeDir, scope: cfg.scope, error: String(error && error.message) }
    }
  }
  const loadProfile = () => {
    const f = profilePath(cfg.storeDir, cfg.scope)
    try { cache.profile = fs.existsSync(f) ? fs.readFileSync(f, 'utf8').trim() : '' ; cache.stuck = '' } catch (e) { cache.stuck = String(e && e.message) }
    return cache.profile
  }

  // The one thing injected into the prompt: the profile, as <user_profile>. This is what the measured design does;
  // memory items themselves are reached through the tool, not pushed in.
  disposers.push(ctx.systemPrompt.section({
    name: 'phone-memory-profile',
    order: cfg.order,
    text: () => {
      if (!cache.profile) return '(no user profile has been written for this memory space)'
      return '<user_profile source="phone-memory/' + cfg.scope + '/user.md">\n' + cache.profile + '\n</user_profile>'
    },
  }))

  loadProfile()
  console.log('[dsh-memory] activated scope=' + cfg.scope + ' dir=' + cfg.storeDir + ' profileChars=' + cache.profile.length)

  disposers.push(ctx.tools.register({
    name: 'memory',
    description: 'Long-term memory. action "save" stores something worth reusing; "search" recalls it (keyword-first, with graph diffusion); "link" connects two memories; "profile" reads or replaces the user profile that is injected into the prompt.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['save', 'search', 'link', 'profile', 'stats'], description: 'what to do' },
        title: { type: 'string', description: 'save: a short title' },
        text: { type: 'string', description: 'save: the body worth reusing later' },
        importance: { type: 'number', description: 'save: 0..1, defaults to 0.5' },
        query: { type: 'string', description: 'search: words to look for' },
        limit: { type: 'number', description: 'search: how many hits, 1..50, default 20' },
        source: { type: 'string', description: 'link: one memory id' },
        target: { type: 'string', description: 'link: the other memory id' },
        weight: { type: 'number', description: 'link: 0..1, defaults to 0.7' },
        type: { type: 'string', description: 'link: link type, defaults to related' },
        markdown: { type: 'string', description: 'profile: the whole profile body to store' }
      },
      required: ['action'],
      additionalProperties: false
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          action: { type: 'string' }, id: { type: 'string' }, saved: { type: 'boolean' },
          considered: { type: 'number' }, matched: { type: 'number' }, broken: { type: 'number' },
          hits: { type: 'array', items: { type: 'object' } },
          profile: { type: 'string' }, chars: { type: 'number' }, note: { type: 'string' }
        },
        required: ['action'],
        additionalProperties: true
      },
      render: (_args, value) => {
        if (value.action === 'search') {
          const lines = (value.hits || []).map((h, i) => (i + 1) + '. [' + h.score.toFixed(3) + '] ' + (h.title || h.id) + ' — ' + String(h.text || '').replace(/\s+/g, ' ').slice(0, 100))
          return text('memory search "' + value.query + '": ' + (value.hits || []).length + ' hit(s) from ' + value.considered +
            (value.broken ? '  ⚠ ' + value.broken + ' damaged line(s) in the store' : '') + '\n' + (lines.join('\n') || '(nothing matched)'))
        }
        if (value.action === 'profile') return text('user profile: ' + value.chars + ' chars\n' + (value.profile || '(empty)'))
        return text(value.note || (value.action + ' ok'))
      }
    },
    execute: async (args) => {
      const action = args && args.action
      if (action === 'save') {
        const title = typeof args.title === 'string' ? args.title.trim() : ''
        const body = typeof args.text === 'string' ? args.text : ''
        if (!body.trim()) throw new Error('memory save needs text (and a title helps recall)')
        const rec = {
          id: 'm' + crypto.randomBytes(5).toString('hex'),
          scope: cfg.scope, title, text: body,
          importance: Number.isFinite(args.importance) ? Math.max(0, Math.min(1, args.importance)) : 0.5,
          at: Date.now(),
          vec: embedLocal(title + ' ' + body),
        }
        appendRecord(recordsPath(cfg.storeDir, cfg.scope), rec)
        return { action, id: rec.id, saved: true, note: 'saved ' + rec.id + (title ? ' (' + title + ')' : '') }
      }
      if (action === 'search') {
        const query = typeof args.query === 'string' ? args.query : ''
        if (!query.trim()) throw new Error('memory search needs a query')
        const st = load()
        if (st.error) throw new Error('the memory store could not be read: ' + st.error)
        const r = search(st.items, st.links, query, { limit: Number.isFinite(args.limit) ? Math.max(1, Math.min(50, args.limit)) : 20 })
        return {
          action, query, considered: r.considered, matched: r.matched, broken: st.broken,
          hits: r.hits.map((h) => ({ id: h.id, score: h.score, title: h.item && h.item.title, text: h.item && h.item.text }))
        }
      }
      if (action === 'link') {
        const source = typeof args.source === 'string' ? args.source : ''
        const target = typeof args.target === 'string' ? args.target : ''
        if (!source || !target) throw new Error('memory link needs both source and target ids')
        const st = load()
        if (!st.items.some((i) => i.id === source) || !st.items.some((i) => i.id === target)) {
          throw new Error('both ids must already exist in this memory space; save them first')
        }
        const rec = { source, target, type: (typeof args.type === 'string' && args.type) || 'related', weight: Number.isFinite(args.weight) ? Math.max(0, Math.min(1, args.weight)) : 0.7, at: Date.now() }
        if (st.links.some((l) => l.source === source && l.target === target && l.type === rec.type)) {
          return { action, note: 'that link already exists' }
        }
        appendRecord(linksPath(cfg.storeDir, cfg.scope), rec)
        return { action, note: 'linked ' + source + ' → ' + target + ' (' + rec.type + ', ' + rec.weight + ')' }
      }
      if (action === 'profile') {
        if (args.markdown === undefined) {
          loadProfile()
          return { action, chars: cache.profile.length, profile: cache.profile, note: cache.stuck || undefined }
        }
        const body = trimProfile(args.markdown, cfg.maxProfileChars)
        writeAtomic(profilePath(cfg.storeDir, cfg.scope), body + '\n')
        loadProfile()
        return { action, chars: cache.profile.length, profile: cache.profile, note: 'profile replaced (' + cache.profile.length + ' chars)' }
      }
      if (action === 'stats') {
        const st = load()
        return { action, considered: st.items.length, note: st.items.length + ' memory item(s), ' + st.links.length + ' link(s) in scope "' + cfg.scope + '" at ' + st.dir + (st.broken ? ', ⚠ ' + st.broken + ' damaged line(s)' : '') }
      }
      throw new Error('memory needs an action: save, search, link, profile or stats')
    }
  }))

  return () => { for (const d of disposers) { try { d() } catch { /* unloading must not throw */ } } }
}
