import fs from 'node:fs'

/** Build the PC -> phone memory delta: PC items the phone has never seen, encoded as phone scope items. */
const pcPath = process.argv[2]
const phoneScope = process.argv[3]
const phoneNotes = process.argv[4]
const outPath = process.argv[5]

const repo = JSON.parse(fs.readFileSync(pcPath, 'utf8'))
const pc = Array.isArray(repo.memories) ? repo.memories : []

const phoneIds = new Set()
if (phoneScope && fs.existsSync(phoneScope)) {
  for (const line of fs.readFileSync(phoneScope, 'utf8').split(/\r?\n/)) {
    if (!line) continue
    try { phoneIds.add(String(JSON.parse(line).id || '')) } catch { /* skip malformed */ }
  }
}
if (phoneNotes && fs.existsSync(phoneNotes)) {
  for (const line of fs.readFileSync(phoneNotes, 'utf8').split(/\r?\n/)) {
    if (!line) continue
    try {
      const id = String(JSON.parse(line).id || '')
      if (id.startsWith('dsh-')) phoneIds.add(id.slice(4))
    } catch { /* skip malformed */ }
  }
}

const out = []
for (const m of pc) {
  const uuid = String(m.uuid || '').toLowerCase()
  if (!uuid) continue
  // Already phone-originated (these came FROM the phone in previous passes).
  if (uuid.startsWith('phone-')) continue
  if (phoneIds.has(uuid)) continue
  const id = 'pc-' + uuid.slice(0, 24)
  if (phoneIds.has(id)) continue
  const text = String(m.content || m.text || m.title || '').trim()
  if (!text) continue
  out.push({
    id,
    scope: 'default',
    title: String(m.title || text.split(/[\n。！？]/)[0]).slice(0, 80),
    text,
    importance: Number(m.importance) || 0.5,
    at: Number(m.createdAt) || Date.now(),
  })
  phoneIds.add(id)
}
fs.writeFileSync(outPath, out.map((x) => JSON.stringify(x)).join('\n') + (out.length ? '\n' : ''), 'utf8')
console.log(JSON.stringify({ phoneItems: phoneIds.size, pushed: out.length }))
