import fs from 'node:fs'

/** Merge phone DSH memory notes/scope items into the PC Operit memory repository, de-duplicated by uuid. */
const notesPath = process.argv[2]
const memoriesPath = process.argv[3]
const mergedPath = process.argv[4]
const scopePath = process.argv[5]

const notes = fs
  .readFileSync(notesPath, 'utf8')
  .split(/\r?\n/)
  .filter(Boolean)
  .map((line) => {
    try { return JSON.parse(line) } catch { return null }
  })
  .filter(Boolean)

const repo = JSON.parse(fs.readFileSync(memoriesPath, 'utf8'))
const memories = Array.isArray(repo.memories) ? repo.memories : []
const seen = new Set(memories.map((m) => String(m.uuid || '').toLowerCase()))
let added = 0
for (const note of notes) {
  const id = String(note.id || '')
  if (!id.startsWith('dsh-')) continue
  const uuid = id.slice(4).toLowerCase()
  if (!uuid || seen.has(uuid)) continue
  const text = String(note.text || '')
  if (!text.trim()) continue
  const bare = text.replace(/^\[DSH\]\s*/, '')
  const title = bare.split(/[\n。！？]/)[0].slice(0, 80) || 'phone note'
  const createdAt = Date.parse(note.ts || '') || Date.now()
  memories.push({
    uuid,
    title,
    content: bare,
    contentType: 'text/plain',
    source: 'phone-dsh',
    credibility: 1,
    importance: 0.6,
    folderPath: 'phone-sync',
    createdAt,
    updatedAt: createdAt,
  })
  seen.add(uuid)
  added++
}

// The DSH memory database is richer than notes.jsonl. Merge its items too, keyed by a phone-scoped uuid, but
// never echo back items this script itself pushed to the phone (id starts with pc-).
let scopeAdded = 0
if (scopePath && fs.existsSync(scopePath)) {
  const scopeLines = fs.readFileSync(scopePath, 'utf8').split(/\r?\n/).filter(Boolean)
  for (const line of scopeLines) {
    let item
    try { item = JSON.parse(line) } catch { continue }
    const id = String(item.id || '')
    if (!id || id.startsWith('pc-')) continue
    const uuid = ('phone-' + id).toLowerCase()
    if (seen.has(uuid)) continue
    const text = String(item.text || item.title || '').trim()
    if (!text) continue
    const createdAt = Number(item.at) || Date.now()
    memories.push({
      uuid,
      title: String(item.title || text.split(/[\n。！？]/)[0]).slice(0, 80),
      content: text,
      contentType: 'text/plain',
      source: 'phone-dsh-scope',
      credibility: 1,
      importance: Number(item.importance) || 0.5,
      folderPath: 'phone-sync',
      createdAt,
      updatedAt: createdAt,
    })
    seen.add(uuid)
    scopeAdded++
  }
}

repo.memories = memories
repo.generatedAt = new Date().toISOString()
repo.source = 'phone-sync'
fs.writeFileSync(mergedPath, JSON.stringify(repo, null, 2), 'utf8')
console.log(JSON.stringify({ notes: notes.length, added, scopeAdded, total: memories.length }))
