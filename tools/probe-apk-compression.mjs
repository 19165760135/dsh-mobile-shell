/** probe-apk-compression.mjs -- name where an APK's size actually goes.
 *
 *  Why: measured 91.2 MB -> 145.8 MB after the embed went in, while the sum of the entries' Deflate sizes was
 *  only 91.1 MB. A total cannot say WHERE the extra ~55 MB sits; the zip central directory can, because each
 *  entry records its compression method (0 = stored, 8 = deflate). .NET's ZipArchiveEntry does not expose it.
 *
 *  Prints: totals per method, and the largest STORED entries by name.
 */
import fs from 'node:fs'

const apk = process.argv[2] ?? 'D:\\AI\\mobile-shell\\shell\\app\\build\\outputs\\apk\\debug\\app-debug.apk'
const buf = fs.readFileSync(apk)
const fileBytes = buf.length

// Find the End Of Central Directory record: signature 0x06054b50, scanning back over the comment field.
let eocd = -1
for (let i = buf.length - 22; i >= 0 && i > buf.length - 22 - 65535; i--) {
  if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break }
}
if (eocd < 0) { console.log('no EOCD found; not a zip'); process.exit(2) }
const count = buf.readUInt16LE(eocd + 10)
const cdSize = buf.readUInt32LE(eocd + 12)
const cdOffset = buf.readUInt32LE(eocd + 16)
console.log('  entries in the central directory: ' + count)
console.log('  central directory: offset ' + cdOffset + ', size ' + cdSize + ' bytes')

const rows = []
let p = cdOffset
for (let i = 0; i < count; i++) {
  if (buf.readUInt32LE(p) !== 0x02014b50) { console.log('  stopped: bad CD signature at ' + p); break }
  const method = buf.readUInt16LE(p + 10)
  const compSize = buf.readUInt32LE(p + 20)
  const rawSize = buf.readUInt32LE(p + 24)
  const nameLen = buf.readUInt16LE(p + 28)
  const extraLen = buf.readUInt16LE(p + 30)
  const commentLen = buf.readUInt16LE(p + 32)
  const localOffset = buf.readUInt32LE(p + 42)
  const name = buf.toString('utf8', p + 46, p + 46 + nameLen)
  rows.push({ name, method, compSize, rawSize, localOffset })
  p += 46 + nameLen + extraLen + commentLen
}

const byMethod = new Map()
for (const r of rows) {
  const k = r.method === 0 ? 'stored (0)' : r.method === 8 ? 'deflate (8)' : ('method ' + r.method)
  const agg = byMethod.get(k) ?? { n: 0, raw: 0, comp: 0 }
  agg.n += 1
  agg.raw += r.rawSize
  agg.comp += r.compSize
  byMethod.set(k, agg)
}
const mb = (n) => (n / 1048576).toFixed(1) + ' MB'
console.log('== where the bytes are ==')
console.log('  APK file: ' + mb(fileBytes))
for (const [k, v] of [...byMethod.entries()].sort((a, b) => b[1].comp - a[1].comp)) {
  console.log('  ' + k.padEnd(14) + v.n + ' entries   raw ' + mb(v.raw).padEnd(10) + ' stored/deflated ' + mb(v.comp))
}
const accounted = [...byMethod.values()].reduce((s, v) => s + v.comp, 0)
console.log('  sum of compressed sizes: ' + mb(accounted) + '   (file minus that: ' + mb(fileBytes - accounted) + ')')

// Local headers carry an extra field (alignment padding) whose length the central directory does not report,
// which is a standard way for a packager to inflate a file without changing entry sizes. Measure the gap.
console.log('== the gap, per entry: local header start -> data start ==')
let overhead = 0
const gaps = []
for (const r of rows) {
  const nameLen = buf.readUInt16LE(r.localOffset + 26)
  const extraLen = buf.readUInt16LE(r.localOffset + 28)
  const dataStart = r.localOffset + 30 + nameLen + extraLen
  const declared = r.localOffset + 30 + nameLen
  const pad = extraLen
  overhead += 30 + nameLen + extraLen
  if (pad > 0) gaps.push({ name: r.name, pad })
}
console.log('  total local-header + padding bytes: ' + (overhead / 1048576).toFixed(2) + ' MB across ' + rows.length + ' entries')
gaps.sort((a, b) => b.pad - a.pad)
console.log('  entries with local extra-field padding: ' + gaps.length)
for (const g of gaps.slice(0, 8)) console.log('    ' + String(g.pad).padStart(9) + ' bytes  ' + g.name)

console.log('== largest STORED entries (these are the ones that could be deflated) ==')
rows.filter((r) => r.method === 0).sort((a, b) => b.rawSize - a.rawSize).slice(0, 12)
  .forEach((r) => console.log('    ' + mb(r.rawSize).padStart(10) + '  ' + r.name))

// The decisive measurement. The central directory says the compressed sizes sum to ~91 MB while the file is
// ~146 MB, and the directory sits at the very end -- so the entries must occupy more room than they declare.
// Compute each entry's ACTUAL footprint from its local header to the next one, and show the biggest lies.
console.log('== actual footprint vs declared (sorted by the difference) ==')
const localStart = (r) => r.localOffset + 30 + buf.readUInt16LE(r.localOffset + 26) + buf.readUInt16LE(r.localOffset + 28)
const byOffset = [...rows].sort((a, b) => a.localOffset - b.localOffset)
const diffs = []
for (let i = 0; i < byOffset.length; i++) {
  const r = byOffset[i]
  const start = localStart(r)
  const end = i + 1 < byOffset.length ? byOffset[i + 1].localOffset : cdOffset
  const actual = end - start
  diffs.push({ name: r.name, actual, declared: r.compSize, delta: actual - r.compSize, method: r.method })
}
let sumActual = 0
let sumDeclared = 0
for (const d of diffs) { sumActual += d.actual; sumDeclared += d.declared }
console.log('  sum of ACTUAL footprints: ' + mb(sumActual) + '   sum of declared compressed sizes: ' + mb(sumDeclared))
diffs.sort((a, b) => b.delta - a.delta)
for (const d of diffs.slice(0, 10)) {
  console.log('    delta ' + mb(d.delta).padStart(10) + '   actual ' + mb(d.actual).padStart(10) + '   declared ' + mb(d.declared).padStart(10) + '   method ' + d.method + '   ' + d.name)
}
// The footprint walk above gives one bogus row (classes3.dex: declared 0, so its "footprint" is really the gap
// up to some far-away entry). So settle it the plain way: count how many times the big payload's bytes actually
// occur in the file. Two occurrences mean the build put the embed in twice.
console.log('== how many times does each big payload occur in the file? ==')
for (const needle of ['assets/dsh-embed.zip', 'lib/arm64-v8a/libnode.so', 'libicudata.so.79']) {
  const nb = Buffer.from(needle, 'utf8')
  let hits = 0
  const at = []
  let from = 0
  for (;;) {
    const i = buf.indexOf(nb, from)
    if (i < 0) break
    hits += 1
    if (at.length < 4) at.push(i)
    from = i + 1
  }
  console.log('    ' + needle.padEnd(28) + hits + ' occurrence(s)   at ' + at.map((x) => mb(x)).join(', '))
}
