// shell/app/src/main/assets/app/updater.mjs -- P3 module 6: deployment and updates (bundle vs hot-patch).
//
// Two strategies, one property that matters more than either:
//   * bundle:    replace the whole module set at once.
//   * hotpatch:  replace only the modules whose hash changed, leaving the rest byte-identical.
//   * PROERTY:   the live directory is never observed half-updated, and a failure always leaves either the
//                old set or the new set -- never a mixture. If anything fails, the previous bytes are restored.
//
// Rule 1 of this project ("validate before you act") is structural here, not a comment:
//   plan() validates the whole manifest and verifies every staged hash BEFORE apply() touches the live dir.
//   apply() re-verifies, stages into a temp sibling, and only then swaps. Nothing writes into the live dir.
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

export const sha256File = (p) => crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex')

/** Validate a manifest without touching anything. Refuses the whole thing on the first problem. */
export function validateManifest(manifest) {
  if (!manifest || typeof manifest !== 'object') throw new Error('清单必须是对象')
  if (!Array.isArray(manifest.modules) || manifest.modules.length === 0) throw new Error('清单里没有模块')
  const seen = new Set()
  for (const m of manifest.modules) {
    if (!m.id || typeof m.id !== 'string') throw new Error('模块缺 id')
    if (seen.has(m.id)) throw new Error('模块 id 重复: ' + m.id)
    seen.add(m.id)
    if (!m.version || typeof m.version !== 'string') throw new Error('模块缺 version: ' + m.id)
    if (!m.file || typeof m.file !== 'string') throw new Error('模块缺 file: ' + m.id)
    if (!m.sha256 || !/^[0-9a-f]{64}$/.test(m.sha256)) throw new Error('模块缺合法的 sha256: ' + m.id)
    if (path.isAbsolute(m.file) || m.file.includes('..')) throw new Error('模块 file 必须是包内相对路径: ' + m.id)
  }
  if (manifest.integrity && !/^[0-9a-f]{64}$/.test(manifest.integrity)) throw new Error('integrity 不是合法 sha256')
  return true
}

const cmpVersion = (a, b) => {
  const pa = String(a).split('.').map(Number)
  const pb = String(b).split('.').map(Number)
  for (let i = 0; i < Math.max(pa.length, pb.length); i += 1) {
    const x = pa[i] ?? 0
    const y = pb[i] ?? 0
    if (Number.isNaN(x) || Number.isNaN(y)) return 0
    if (x !== y) return x < y ? -1 : 1
  }
  return 0
}

/**
 * Decide what an update would do, verifying the staged bytes. Pure: writes nothing.
 * liveDir: current installed modules (may not exist yet). stageDir: the downloaded candidate.
 */
export function plan(liveDir, stageDir, opts = {}) {
  const staged = JSON.parse(fs.readFileSync(path.join(stageDir, 'manifest.json'), 'utf8'))
  validateManifest(staged)
  const live = readLive(liveDir)

  // Verify every staged file BEFORE anything else happens (rule 1).
  for (const m of staged.modules) {
    const p = path.join(stageDir, m.file)
    if (!fs.existsSync(p)) throw new Error('候选包里缺少文件: ' + m.file)
    const got = sha256File(p)
    if (got !== m.sha256) throw new Error('候选包哈希对不上: ' + m.id + ' 期望 ' + m.sha256.slice(0, 12) + ' 实得 ' + got.slice(0, 12))
  }

  const changed = []
  const unchanged = []
  for (const m of staged.modules) {
    const cur = live.byId.get(m.id)
    if (cur && cur.sha256 === m.sha256) unchanged.push(m.id)
    else changed.push(m.id)
  }
  const removed = [...live.byId.keys()].filter((id) => !staged.modules.some((m) => m.id === id))

  if (opts.allowDowngrade !== true) {
    for (const m of staged.modules) {
      const cur = live.byId.get(m.id)
      if (cur && cmpVersion(m.version, cur.version) < 0 && cur.sha256 !== m.sha256) {
        throw new Error('拒绝降级: ' + m.id + ' ' + cur.version + ' -> ' + m.version + '（如需强制，显式 allowDowngrade）')
      }
    }
  }

  // Idempotence outranks the requested strategy: if nothing differs, the answer is "do nothing", even when a
  // caller explicitly asked for a strategy. The first version let an explicit strategy override this, which
  // meant a no-op update rewrote identical bytes -- mtime churn and risk for no reason.
  if (changed.length === 0 && removed.length === 0) {
    return { staged, changed, unchanged, removed, strategy: 'none', live }
  }
  const strategy = opts.strategy ?? (changed.length > staged.modules.length / 2 ? 'bundle' : 'hotpatch')
  return { staged, changed, unchanged, removed, strategy, live }
}

function readLive(liveDir) {
  const byId = new Map()
  const manifestPath = path.join(liveDir, 'manifest.json')
  if (!fs.existsSync(manifestPath)) return { byId, manifest: null, exists: false }
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
  validateManifest(manifest)
  for (const m of manifest.modules) {
    const p = path.join(liveDir, m.file)
    byId.set(m.id, { ...m, present: fs.existsSync(p), actual: fs.existsSync(p) ? sha256File(p) : null })
  }
  return { byId, manifest, exists: true }
}

/**
 * Apply a plan. Never writes into liveDir piecemeal: it builds a complete replacement in a temp sibling of
 * liveDir, verifies it, then swaps directories. The previous set is kept for rollback.
 */
export function apply(planResult, liveDir, stageDir, opts = {}) {
  const { staged, strategy } = planResult
  if (strategy === 'none') return { applied: false, strategy, reason: '所有模块哈希相同 ⇒ 无需更新', live: readLive(liveDir) }

  const parent = path.dirname(liveDir)
  const next = path.join(parent, path.basename(liveDir) + '.next-' + process.pid)
  const prev = path.join(parent, path.basename(liveDir) + '.prev-' + process.pid)
  fs.rmSync(next, { recursive: true, force: true })
  fs.mkdirSync(next, { recursive: true })

  // 1) build the complete new set in the temp dir (bundle = everything; hotpatch = only what changed,
  //    the rest copied from live so the result is always a COMPLETE set).
  const keep = strategy === 'hotpatch' ? new Set(planResult.unchanged) : new Set()
  for (const m of staged.modules) {
    const dst = path.join(next, m.file)
    fs.mkdirSync(path.dirname(dst), { recursive: true })
    if (keep.has(m.id)) {
      const cur = planResult.live.byId.get(m.id)
      fs.copyFileSync(path.join(liveDir, cur.file), dst)
    } else {
      fs.copyFileSync(path.join(stageDir, m.file), dst)
    }
  }
  fs.writeFileSync(path.join(next, 'manifest.json'), JSON.stringify(staged, null, 2), 'utf8')

  // 2) verify the assembled set before swapping. If anything is off, throw with the live dir untouched.
  for (const m of staged.modules) {
    const got = sha256File(path.join(next, m.file))
    if (got !== m.sha256) {
      fs.rmSync(next, { recursive: true, force: true })
      throw new Error('装配后校验失败（线上目录未被触碰）: ' + m.id)
    }
  }
  for (const id of planResult.removed) {
    const cur = planResult.live.byId.get(id)
    if (cur) fs.rmSync(path.join(next, cur.file), { force: true })
  }

  // 3) swap: move the old set aside, move the new one in, drop the old one (unless a caller wants it kept).
  if (planResult.live.exists) {
    fs.rmSync(prev, { recursive: true, force: true })
    fs.renameSync(liveDir, prev)
  }
  fs.renameSync(next, liveDir)
  const rolled = { previous: planResult.live.manifest, previousDir: prev, exists: planResult.live.exists }
  if (opts.keepPrevious !== true && rolled.exists) fs.rmSync(prev, { recursive: true, force: true })
  return {
    applied: true, strategy,
    changed: planResult.changed, unchanged: planResult.unchanged, removed: planResult.removed,
    // Hand the rollback handle OUT, and only if it still exists on disk (otherwise it is a dangling path).
    previousDir: rolled.exists && fs.existsSync(prev) ? prev : null,
    previousManifest: rolled.previous,
    rollbackAvailable: rolled.exists && opts.keepPrevious === true,
    live: readLive(liveDir),
  }
}

/** Put the previous set back. Used when a post-update check fails on the device. */
export function rollback(liveDir, previousDir) {
  if (!fs.existsSync(previousDir)) throw new Error('没有可回滚的上一版: ' + previousDir)
  const ta = liveDir + '.rollback-' + process.pid
  fs.rmSync(ta, { recursive: true, force: true })
  if (fs.existsSync(liveDir)) fs.renameSync(liveDir, ta)
  fs.renameSync(previousDir, liveDir)
  fs.rmSync(ta, { recursive: true, force: true })
  return readLive(liveDir)
}

/** Compare an installed set against a manifest: what is missing, what drifted. Used as a health check. */
export function verify(liveDir, manifest) {
  validateManifest(manifest)
  const live = readLive(liveDir)
  const missing = []
  const drifted = []
  for (const m of manifest.modules) {
    const cur = live.byId.get(m.id)
    if (!cur || !cur.present) missing.push(m.id)
    else if (cur.actual !== m.sha256) drifted.push({ id: m.id, expected: m.sha256.slice(0, 12), actual: String(cur.actual).slice(0, 12) })
  }
  return { ok: missing.length === 0 && drifted.length === 0, missing, drifted }
}
