// shell/app/src/main/assets/app/updater.test.mjs -- P3 module 6 assertions. Offline, uses temp directories.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { apply, plan, rollback, sha256File, validateManifest, verify } from './updater.mjs'

let pass = 0
let fail = 0
async function t(name, fn) {
  try { await fn(); console.log('  PASS  ' + name); pass += 1 }
  catch (e) { console.log('  FAIL  ' + name + '\n        ' + String((e && e.message) || e).slice(0, 200)); fail += 1 }
}
const assert = (c, m) => { if (!c) throw new Error(m) }
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-upd-'))
const live = path.join(root, 'modules')

/** Build a candidate package directory: manifest.json + module files, all hashes real. */
function makePackage(dir, modules, integrity) {
  fs.rmSync(dir, { recursive: true, force: true })
  fs.mkdirSync(dir, { recursive: true })
  const list = []
  for (const [id, version, body] of modules) {
    const file = id + '.mjs'
    fs.writeFileSync(path.join(dir, file), body, 'utf8')
    list.push({ id, version, file, sha256: sha256File(path.join(dir, file)), bytes: Buffer.byteLength(body) })
  }
  const manifest = { modules: list }
  if (integrity) manifest.integrity = integrity
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf8')
  return manifest
}

await t('清单校验：缺 version / 缺 sha256 / 路径越界 / id 重复 ⇒ **一律拒** ✓（先验后动 ✓）', () => {
  const cases = [
    { modules: [{ id: 'a', file: 'a.mjs', sha256: 'x'.repeat(64) }] },
    { modules: [{ id: 'a', version: '1.0.0', file: 'a.mjs' }] },
    { modules: [{ id: 'a', version: '1.0.0', file: '../evil.mjs', sha256: 'a'.repeat(64) }] },
    { modules: [{ id: 'a', version: '1.0.0', file: '/abs.mjs', sha256: 'a'.repeat(64) }] },
    { modules: [{ id: 'a', version: '1.0.0', file: 'a.mjs', sha256: 'a'.repeat(64) }, { id: 'a', version: '1.0.1', file: 'a.mjs', sha256: 'b'.repeat(64) }] },
    { modules: [{ id: 'a', version: '1.0.0', file: 'a.mjs', sha256: 'nothex' }] },
  ]
  let refused = 0
  for (const c of cases) { try { validateManifest(c) } catch { refused += 1 } }
  assert(refused === cases.length, '应当全部被拒，实际拒了 ' + refused + '/' + cases.length)
})

await t('首次安装（live 不存在）⇒ bundle ✓，装完可 verify 通过 ✓', () => {
  const stage = path.join(root, 'stage1')
  const man = makePackage(stage, [['router', '1.0.0', 'router v1'], ['memory', '1.0.0', 'memory v1']])
  const p = plan(live, stage, { strategy: 'bundle' })
  assert(p.changed.length === 2, '首次应当两条都算变动: ' + p.changed.length)
  const r = apply(p, live, stage)
  assert(r.applied === true && r.strategy === 'bundle', '没装成: ' + JSON.stringify(r.strategy))
  const v = verify(live, man)
  assert(v.ok === true, '装完 verify 不过: ' + JSON.stringify(v))
})

await t('**热更只动改过的那些** ✓✓：未变的模块**逐字节不变** ✓', () => {
  const before = sha256File(path.join(live, 'memory.mjs'))
  const stage = path.join(root, 'stage2')
  makePackage(stage, [['router', '1.0.1', 'router v2 改过了'], ['memory', '1.0.0', 'memory v1']])
  const p = plan(live, stage, { strategy: 'hotpatch' })
  assert(p.changed.join(',') === 'router', 'change 集合不对: ' + p.changed.join(','))
  assert(p.unchanged.join(',') === 'memory', 'unchanged 集合不对: ' + p.unchanged.join(','))
  const r = apply(p, live, stage)
  assert(r.strategy === 'hotpatch', '策略不对: ' + r.strategy)
  assert(fs.readFileSync(path.join(live, 'memory.mjs'), 'utf8') === 'memory v1', '未变模块内容变了')
  assert(sha256File(path.join(live, 'memory.mjs')) === before, '未变模块哈希变了')
  assert(fs.readFileSync(path.join(live, 'router.mjs'), 'utf8') === 'router v2 改过了', '改过的模块没换上')
})

await t('**哈希对不上 ⇒ 拒装，且线上目录一字未动** ✓✓（先验后动 ✓）', () => {
  const stage = path.join(root, 'stage3')
  const man = makePackage(stage, [['router', '1.0.2', 'router v3']])
  // Corrupt the file AFTER the manifest recorded its hash.
  fs.writeFileSync(path.join(stage, 'router.mjs'), 'router v3 被改坏了', 'utf8')
  const liveBefore = fs.readdirSync(live).sort().join(',') + '|' + sha256File(path.join(live, 'router.mjs'))
  let threw = false
  try { plan(live, stage, { strategy: 'bundle' }) } catch { threw = true }
  assert(threw, '坏包竟然通过了计划')
  const liveAfter = fs.readdirSync(live).sort().join(',') + '|' + sha256File(path.join(live, 'router.mjs'))
  assert(liveAfter === liveBefore, '线上目录被动过了')
  assert(man.modules.length === 1, '前置条件')
})

await t('**装配后自检失败 ⇒ 不换线上目录** ✓（第二道闸 ✓）', () => {
  const stage = path.join(root, 'stage4')
  makePackage(stage, [['router', '1.0.3', 'router v4']])
  const p = plan(live, stage, { strategy: 'bundle' })
  // Sabotage the staged copy between plan and apply: the assembled set will fail its own check.
  fs.writeFileSync(path.join(stage, 'router.mjs'), '被掉包了', 'utf8')
  const before = sha256File(path.join(live, 'router.mjs'))
  let threw = false
  try { apply(p, live, stage) } catch { threw = true }
  assert(threw, '装配自检没拦住')
  assert(sha256File(path.join(live, 'router.mjs')) === before, '线上目录被动过了')
})

await t('降级默认被拒 ✓，显式 allowDowngrade 才放行 ✓', () => {
  const stage = path.join(root, 'stage5')
  makePackage(stage, [['router', '0.9.0', 'router 旧版']])
  let threw = false
  try { plan(live, stage) } catch { threw = true }
  assert(threw, '降级竟然通过了')
  const p = plan(live, stage, { allowDowngrade: true })
  assert(p.changed.includes('router'), '强制降级后应当算变动')
})

await t('无变化 ⇒ 策略 none、不写盘 ✓（幂等 ✓）', () => {
  const stage = path.join(root, 'stage6')
  makePackage(stage, [['router', '1.0.1', 'router v2 改过了'], ['memory', '1.0.0', 'memory v1']])
  const p = plan(live, stage)
  assert(p.strategy === 'none', '应当无需更新: ' + p.strategy)
  const r = apply(p, live, stage)
  assert(r.applied === false, '无变化却动了盘')
})

await t('**回滚**：把上一版放回去 ⇒ 逐字节回到原样 ✓✓', () => {
  const stage = path.join(root, 'stage7')
  makePackage(stage, [['router', '2.0.0', 'router v5 新版'], ['memory', '1.0.0', 'memory v1']])
  const beforeRouter = sha256File(path.join(live, 'router.mjs'))
  const p = plan(live, stage, { strategy: 'bundle' })
  const r = apply(p, live, stage, { keepPrevious: true })
  assert(r.applied === true && r.rollbackAvailable === true, '没保留上一版: ' + JSON.stringify(r.rollbackAvailable))
  assert(fs.readFileSync(path.join(live, 'router.mjs'), 'utf8') === 'router v5 新版', '新版本没生效')
  const back = rollback(live, r.previousDir)
  assert(back.manifest.modules.length === 2, '回滚后清单不对')
  assert(sha256File(path.join(live, 'router.mjs')) === beforeRouter, '回滚后不是原字节')
})

await t('移除的模块会被清掉 ✓（前后端一起更新时不留孤儿 ✓）', () => {
  const stage = path.join(root, 'stage8')
  makePackage(stage, [['router', '2.1.0', 'router v6']])
  const p = plan(live, stage, { strategy: 'bundle' })
  assert(p.removed.includes('memory'), '没把消失的模块列出来: ' + p.removed.join(','))
  apply(p, live, stage)
  assert(!fs.existsSync(path.join(live, 'memory.mjs')), '孤儿模块还在')
  assert(fs.existsSync(path.join(live, 'router.mjs')), '该在的没在')
})

await t('verify 能指出"缺的"和"漂移的" ✓（线上体检 ✓）', () => {
  const man = JSON.parse(fs.readFileSync(path.join(live, 'manifest.json'), 'utf8'))
  assert(verify(live, man).ok === true, '刚装完却说不过')
  fs.appendFileSync(path.join(live, 'router.mjs'), '\n被改了一下', 'utf8')
  const v = verify(live, man)
  assert(v.ok === false && v.drifted.length === 1, '漂移没查出来: ' + JSON.stringify(v.drifted))
  assert(v.drifted[0].id === 'router', '漂移的模块名不对')
  fs.rmSync(path.join(live, 'router.mjs'))
  const v2 = verify(live, man)
  assert(v2.missing.includes('router'), '缺失没查出来: ' + JSON.stringify(v2.missing))
})

await t('不保留上一版 ⇒ **previousDir 给 null**，不递出一个悬空路径 ✓（原来这里连路径都没返回过 ✓）', () => {
  const dir = path.join(root, 'firstinstall')
  const stage = path.join(root, 'stage9')
  makePackage(stage, [['solo', '1.0.0', 'solo v1']])
  const p = plan(dir, stage, { strategy: 'bundle' })
  const r = apply(p, dir, stage) // keepPrevious defaults to false
  assert(r.applied === true, '没装成')
  assert(r.previousDir === null, '不该递出上一版路径，实得: ' + JSON.stringify(r.previousDir))
  assert(r.rollbackAvailable === false, '首次安装不该说可回滚')
  const r2 = apply(plan(dir, stage, { strategy: 'bundle' }), dir, stage)
  assert(r2.applied === false && r2.strategy === 'none', '重复安装应当是 none')
})

fs.rmSync(root, { recursive: true, force: true })
console.log('\n  updater 模块自测：' + pass + '/' + (pass + fail) + ' 通过' + (fail === 0 ? ' ✓' : ' ✗'))
process.exit(fail === 0 ? 0 : 1)
