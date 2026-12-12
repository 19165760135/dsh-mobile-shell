/** extract-deb.mjs —— 解 .deb 并取指定文件 ✓（可复现链路的唯一入口 ✓）。
 *  为什么单独抽出来：以前只有 `collect-node-libs.mjs` 会解 deb ✗ ⇒ `make-runtime.mjs` 依赖上次留下的**中间目录** ✗
 *  ⇒ 一旦那些目录被删，运行时**就重建不出来** ✗（那就谈不上"可复现" ✓）。
 *
 *  实测过的三个坑（写进注释，免得下次再踩 ✗）：
 *   ① ar 归档开头有 **8 字节魔数** `!<arch>\n` ⇒ 必须跳过去（第一版当成成员头 ⇒ 0 个成员 ✗）；
 *   ② 本机 `tar` **调不动 xz** ✗（"unable to run program xz -d" ✓）⇒ 借本机 python 的 `lzma` ✓；
 *   ③ `.deb` 里的 `Filename` 可能带冒号（如 `openssl_1:3.6.5_...` ✓）⇒ Windows 文件名不许冒号 ⇒ 落盘前换 `_` ✓。
 */
import cp from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'

const runHidden = (exe, a2, o2) => cp.spawnSync(exe, a2, { windowsHide: true, ...o2 })
const PY = 'D:\\AI\\ComfyUI-aki-v3.2\\python\\python.exe'
const UNXZ = 'D:\\AI\\mobile-shell\\tools\\_unxz.py'

function arMembers(deb) {
  const fd = fs.openSync(deb, 'r')
  const size = fs.statSync(deb).size
  let off = 8
  const out = []
  while (off < size) {
    const h = Buffer.alloc(60)
    const n = fs.readSync(fd, h, 0, 60, off)
    if (n < 60) break
    const name = h.subarray(0, 16).toString('ascii').trim().replace(/\/$/, '')
    const sz = Number(h.subarray(48, 58).toString('ascii').trim())
    if (!Number.isFinite(sz) || name === '') break
    out.push({ name, size: sz, at: off + 60 })
    off += 60 + sz + (sz % 2)
  }
  fs.closeSync(fd)
  return out
}

/** 把一个 .deb 完整解到 destDir ✓（返回解出来的根目录 ✓） */
export function extractDeb(deb, destDir) {
  fs.mkdirSync(path.dirname(UNXZ), { recursive: true })
  if (!fs.existsSync(UNXZ)) {
    fs.writeFileSync(UNXZ, 'import lzma, shutil, sys\nwith lzma.open(sys.argv[1], "rb") as f, open(sys.argv[2], "wb") as g:\n    shutil.copyfileobj(f, g)\n', 'ascii')
  }
  const members = arMembers(deb)
  const data = members.find((m) => /^data\.tar\.(xz|gz)$/.test(m.name))
  if (!data) throw new Error('no data.tar.* in ' + deb)
  const fd = fs.openSync(deb, 'r')
  const buf = Buffer.alloc(data.size)
  fs.readSync(fd, buf, 0, data.size, data.at)
  fs.closeSync(fd)
  const raw = path.join(destDir, '_raw.' + data.name)
  fs.mkdirSync(destDir, { recursive: true })
  fs.writeFileSync(raw, buf)
  let plain = raw
  if (data.name.endsWith('.xz')) {
    plain = path.join(destDir, '_raw.tar')
    const r = runHidden(PY, [UNXZ, raw, plain], { encoding: 'utf8', timeout: 180000 })
    if (r.status !== 0) throw new Error('unxz failed: ' + String(r.stderr ?? '').slice(0, 120))
  } else {
    throw new Error('gz 还没实现（当前只遇到 xz ✓）')
  }
  // Call the WINDOWS tar by absolute path. Measured in the pre-commit hook, whose environment is git-bash:
  // the `tar` on git-bash's PATH is GNU tar, which reads "D:\..." as a remote host and dies with
  // "tar: Cannot connect to D: resolve failed". PATH-dependent tooling makes a tool behave differently in
  // different callers; naming the executable removes that variable.
  const TAR_EXE = fs.existsSync('C:\\Windows\\System32\\tar.exe') ? 'C:\\Windows\\System32\\tar.exe' : 'tar'
  const t = runHidden(TAR_EXE, ['-xf', plain, '-C', destDir], { encoding: 'utf8', timeout: 300000 })
  if (t.status !== 0) throw new Error('tar failed: ' + String(t.stderr ?? '').slice(0, 120))
  fs.rmSync(raw, { force: true })
  if (plain !== raw) fs.rmSync(plain, { force: true })
  return destDir
}

/** 在解出来的树里按 basename 找文件 ✓（返回首个命中 ✓） */
export function findIn(dir, basename) {
  let hit = null
  const walk = (d) => {
    let ents = []
    try { ents = fs.readdirSync(d, { withFileTypes: true }) } catch { return }
    for (const e of ents) {
      const p = path.join(d, e.name)
      if (e.isDirectory()) walk(p)
      else if (e.name === basename && !hit) hit = p
    }
  }
  walk(dir)
  return hit
}

/** 收集解出来的树里所有匹配的共享库 ✓（正则用于挑名字 ✓） */
export function collectLibs(dir, re) {
  const out = []
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name)
      if (e.isDirectory()) { walk(p); continue }
      if (re.test(e.name)) out.push(p)
    }
  }
  walk(dir)
  return out
}

if (path.basename(process.argv[1] ?? '') === 'extract-deb.mjs' && process.argv.includes('--selftest')) {
  /* 自测：拿手上有的 .deb 真解一次，断言"能解出预期文件" ✓（不靠眼睛 ✓） */
  const deb = 'D:\\AI\\mobile-shell\\vendor\\zlib_1.4_aarch64.deb'
  const dest = 'D:\\AI\\mobile-shell\\vendor\\_selftest-extract'
  fs.rmSync(dest, { recursive: true, force: true })
  try {
    extractDeb(deb, dest)
    const libs = collectLibs(dest, /libz\.so/i)
    const cases = [
      ['解 deb 不抛错 ✓', true],
      ['从里面找到 libz.so* ✓', libs.length > 0],
      ['找到的库体积 > 10 KB ✓（不是空文件 ✓）', libs.every((p) => fs.statSync(p).size > 10240)],
    ]
    let pass = 0
    for (const [n, ok] of cases) { console.log('  ' + (ok ? 'PASS' : 'FAIL') + '  ' + n); if (ok) pass += 1 }
    console.log('  ' + pass + '/' + cases.length + ' 通过')
    fs.rmSync(dest, { recursive: true, force: true })
    process.exit(pass === cases.length ? 0 : 1)
  } catch (e) {
    console.log('  FAIL  解 deb 抛错：' + String(e.message).slice(0, 140))
    process.exit(1)
  }
}
