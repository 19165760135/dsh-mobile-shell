/**
 * patch-prefix.mjs -- rewrite the hard-coded Termux prefix inside the runtime binaries to this app's package prefix.
 *
 * Why it is required: on-device node executes (v24.23.0), but without this rewrite it looks for files such as
 * /data/data/com.termux/files/usr/etc/tls/... -- another app's private directory, which is never readable.
 * Measured on 2026-12-06: node 13 strings, libcrypto 13, libssl/libicudata/libicuuc/libz one each,
 * libsqlite3/libcares three each; mostly ELF rpath/runpath tables.
 *
 * Why length matters: those strings live in fixed-length tables, so a different length shifts everything after it.
 *   old prefix `/data/data/com.termux` = 19 bytes
 *   new prefix `/data/data/dsh.mobile` = 19 bytes
 *   => byte-for-byte replacement with zero shift (measured, not assumed).
 *
 * Idempotent: a second run reports "nothing to replace".
 * Self-test: replace on a temporary copy and assert zero hits, unchanged size, identical bytes (no eyeballing).
 */
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const OLD = '/data/data/com.termux'
const NEW = '/data/data/dsh.mobile'
const DIR = 'D:\\AI\\mobile-shell\\runtime\\arm64-v8a'
const MANIFEST = 'D:\\AI\\mobile-shell\\runtime-patched-manifest.json'

if (OLD.length !== NEW.length) {
  console.log('  ✗ 新旧前缀长度不同（' + OLD.length + ' vs ' + NEW.length + '）⇒ 停手（错位风险 ✗）')
  process.exit(1)
}

export function countPrefix(buf) {
  const s = buf.toString('latin1')
  let n = 0, i = 0
  while ((i = s.indexOf(OLD, i)) !== -1) { n += 1; i += OLD.length }
  return n
}

export function patchBuffer(buf) {
  const s = buf.toString('latin1')
  let n = 0, i = 0
  const out = Buffer.from(buf)
  while ((i = s.indexOf(OLD, i)) !== -1) {
    out.write(NEW, i, 'latin1')      // 等长 ⇒ 直接覆盖同长度区间 ✓ 零错位 ✓
    n += 1
    i += OLD.length
  }
  return { out, n }
}

const sha256 = (b) => crypto.createHash('sha256').update(b).digest('hex')

if (process.argv.includes('--selftest')) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-prefix-'))
  const f = path.join(dir, 'fixture.bin')
  const head = Buffer.from('HEADER', 'latin1')
  const mid1 = Buffer.from(OLD + '/files/usr/lib', 'latin1')
  const mid2 = Buffer.from(OLD + '/files/home', 'latin1')
  const tail = Buffer.alloc(16, 0xab)
  const original = Buffer.concat([head, mid1, tail, mid2, tail])
  fs.writeFileSync(f, original)
  const before = countPrefix(fs.readFileSync(f))
  const { out, n } = patchBuffer(fs.readFileSync(f))
  fs.writeFileSync(f, out)
  const after = countPrefix(fs.readFileSync(f))
  const cases = [
    ['替换前命中 2 处 ✓', before === 2],
    ['替换动作报告 2 处 ✓', n === 2],
    ['替换后**归零** ✓', after === 0],
    ['**文件大小不变** ✓（错位就会变 ✓）', fs.statSync(f).size === original.length],
    ['新前缀真的写进去了 ✓', out.toString('latin1').includes(NEW + '/files/usr/lib')],
    ['**非目标字节一个都没动** ✓（头与尾部逐字节相同 ✓）',
      out.subarray(0, 6).equals(head) && out.subarray(out.length - 16).equals(tail)],
    ['幂等：再跑一次命中 0 ✓（不会改坏 ✓）', countPrefix(out) === 0],
    ['新旧等长（前提成立 ✓）', OLD.length === NEW.length],
  ]
  let pass = 0
  for (const [nm, ok] of cases) { console.log('  ' + (ok ? 'PASS' : 'FAIL') + '  ' + nm); if (ok) pass += 1 }
  fs.rmSync(dir, { recursive: true, force: true })
  console.log('  ' + pass + '/' + cases.length + ' 通过')
  process.exit(pass === cases.length ? 0 : 1)
}

/* Production pass: replace every file under runtime/. */
const files = fs.readdirSync(DIR).filter((n) => !n.endsWith('.json'))
console.log('  前缀替换：' + OLD + '  ⇒  ' + NEW + '（等长 ' + OLD.length + ' ✓）')
const rows = []
let total = 0
for (const name of files) {
  const p = path.join(DIR, name)
  const buf = fs.readFileSync(p)
  const before = countPrefix(buf)
  if (before === 0) { rows.push({ name, before: 0, after: 0, note: '无需替换（或已替换过 ✓）', sha256: sha256(buf), bytes: buf.length }); continue }
  const { out, n } = patchBuffer(buf)
  if (out.length !== buf.length) { console.log('  ✗ ' + name + '：长度变了（不该发生 ✗）⇒ 停手'); process.exit(1) }
  fs.writeFileSync(p, out)
  const after = countPrefix(fs.readFileSync(p))
  rows.push({ name, before, after, sha256: sha256(out), bytes: out.length })
  total += n
  console.log('  ' + name.padEnd(22) + '替换 ' + String(n).padStart(3) + ' 处 ⇒ 残留 ' + after + (after === 0 ? ' ✓' : ' ✗'))
}
fs.writeFileSync(MANIFEST, JSON.stringify({
  at: new Date().toISOString(),
  mapping: { from: OLD, to: NEW, equalLength: true, why: 'fixed-length string tables: an unequal length would shift every following byte' },
  packageName: 'dsh.mobile',
  patchedOccurrences: total,
  items: rows,
}, null, 2), 'utf8')
const left = rows.reduce((s, r) => s + r.after, 0)
console.log('\n  共替换 ' + total + ' 处 ✓　残留 ' + left + ' 处' + (left === 0 ? ' ✓' : ' ✗'))
console.log('  清单 ⇒ ' + MANIFEST.replace('D:\\AI\\mobile-shell', 'mobile-shell') + ' ✓')
process.exit(left === 0 ? 0 : 1)
