// shell/app/src/main/assets/serve-web.mjs -- what the shell's node serves.
//
// Routes:
//   /            the pre-built official front end (a static copy of chat-demo's dist, placed in files/usr/web)
//   /acceptance  runtime facts + the state of the six P3 modules
//   /modules     JSON: the module self-test report
//
// The module panel is not decoration: the app RUNS each module's own test file on the phone and shows the
// result. That is the difference between "the code is in the APK" and "the code works on this device".
// The tests end with process.exit(), so they must run in a CHILD process -- running them in-process would
// terminate the very server that is serving the page.
import http from 'node:http'
import os from 'node:os'
import fs from 'node:fs'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { planCapabilities } from './app/permissions.mjs'

const port = Number(process.argv[2] ?? '8799')
const prefix = process.env.PREFIX ?? '.'
const root = path.join(prefix, 'web')
const appDir = path.join(prefix, 'app')
const reportPath = path.join(prefix, 'run-report.json')

const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png',
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.ico': 'image/x-icon',
  '.woff': 'font/woff', '.woff2': 'font/woff2', '.ttf': 'font/ttf', '.txt': 'text/plain; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
}

/** Run one test file in a child node and return its verdict from the last non-empty stdout line. */
function runOne(file) {
  return new Promise((resolve) => {
    const started = Date.now()
    const child = spawn(process.execPath, [file], { env: process.env, windowsHide: true })
    let out = ''
    let err = ''
    child.stdout.on('data', (d) => { out += d })
    child.stderr.on('data', (d) => { err += d })
    child.on('error', (e) => resolve({ name: path.basename(file), ok: false, note: 'spawn failed: ' + e.message, ms: 0 }))
    child.on('close', (code) => {
      const last = out.split('\n').map((x) => x.trim()).filter((x) => x !== '').pop() ?? ''
      resolve({
        name: path.basename(file),
        ok: code === 0,
        code,
        note: last.slice(0, 120) || (err.trim().split('\n').pop() ?? '').slice(0, 120),
        ms: Date.now() - started,
      })
    })
  })
}

const report = { at: null, running: true, modules: [], error: null }

async function runAll() {
  try {
    const files = fs.readdirSync(appDir).filter((f) => f.endsWith('.test.mjs')).sort()
    for (const f of files) report.modules.push(await runOne(path.join(appDir, f)))
    report.running = false
    report.at = new Date().toISOString()
    fs.writeFileSync(reportPath, JSON.stringify(report, null, 2), 'utf8')
    const bad = report.modules.filter((m) => !m.ok).length
    console.log('module self-tests on device: ' + (report.modules.length - bad) + '/' + report.modules.length + ' passed' + (bad ? ' (' + bad + ' FAILED)' : ''))
  } catch (e) {
    report.running = false
    report.error = String((e && e.message) || e)
    console.log('module self-test run failed: ' + report.error)
  }
}

async function acceptancePage() {
  const rows = []
  rows.push(['versions.node', process.versions.node])
  rows.push(['platform / arch', process.platform + ' / ' + process.arch])
  rows.push(['Promise.withResolvers', typeof Promise.withResolvers === 'function'])
  rows.push(['PREFIX', process.env.PREFIX ?? '(unset)'])
  rows.push(['LD_LIBRARY_PATH', process.env.LD_LIBRARY_PATH ?? '(unset)'])
  rows.push(['web root', root])
  rows.push(['app dir', appDir])
  rows.push(['web files', (() => { try { return fs.readdirSync(root).length + ' top-level' } catch (e) { return 'ERR ' + e.code } })()])
  rows.push(['tmpdir()', os.tmpdir()])
  // The permission layer, fed with facts read on this device instead of assumptions. Shizuku installed but not
  // running is reported as what it is, and the plan below says which tier each capability would run on.
  // tier.json is written by the Kotlin ShizukuBridge and read fresh on every request (the probe finishes after
  // the server starts, so a cached read would keep showing the pre-probe state).
  let tier = null
  try { tier = JSON.parse(fs.readFileSync(path.join(prefix, 'tier.json'), 'utf8')) } catch (e) { tier = null }
  const probe = {
    shizuku: tier ? (tier.installed === true && tier.usable === true) : false,
    shizukuInstalled: tier ? (tier.installed === true ? 'installed' : 'absent') : (process.env.DSH_PROBE_SHIZUKU ?? 'absent'),
    accessibility: (process.env.DSH_PROBE_A11Y ?? '') !== '',
    accessibilityServices: (process.env.DSH_PROBE_A11Y ?? '') || '(none enabled)',
  }
  rows.push(['probe: shizuku', tier
    ? ('installed=' + tier.installed + ' binder=' + tier.binder + ' permission=' + tier.permission + ' serviceVersion=' + tier.serviceVersion + ' **usable=' + tier.usable + '**')
    : ('bridge has not written tier.json yet (' + probe.shizukuInstalled + ' by package check)')])
  if (tier && typeof tier.proof === 'string' && tier.proof !== '') rows.push(['shizuku proof (id as shell user)', tier.proof])
  rows.push(['probe: accessibility', probe.accessibilityServices])
  const wanted = ['read_notification', 'post_notification', 'screen_capture', 'file_read_shared', 'file_read_any', 'a11y_query']
  // The bridge exists now, so the plan may use the Shizuku tier -- but only when the device PROVED it (usable),
  // which requires the binder, the permission and the `id` proof, not merely the package being installed.
  const HAS_SHIZUKU_BRIDGE = true
  const plan = planCapabilities(wanted, { shizuku: probe.shizuku && HAS_SHIZUKU_BRIDGE })
  const mods = report.modules.map((m) => [m.name, (m.ok ? 'PASS' : 'FAIL') + '  ' + m.note + '  (' + m.ms + ' ms)'])
  const body = '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<title>shell runtime</title><body style="font-family:system-ui;margin:16px">' +
    '<h3>runtime assembled on the phone</h3>' +
    '<table style="border-collapse:collapse;width:100%">' +
    rows.map((r) => '<tr><td style="border:1px solid #ddd;padding:6px;font-size:13px">' + r[0] +
      '</td><td style="border:1px solid #ddd;padding:6px;font-size:13px;word-break:break-all">' + String(r[1]) + '</td></tr>').join('') +
    '</table>' +
    '<h3>permission tiers, decided from this device</h3>' +
    '<table style="border-collapse:collapse;width:100%">' +
    plan.map((c) => '<tr><td style="border:1px solid #ddd;padding:6px;font-size:13px">' + c.capability +
      '</td><td style="border:1px solid #ddd;padding:6px;font-size:13px">' + 'tier=' + c.tier + (c.ok ? '' : ' REFUSED') + (c.degraded ? ' (degraded)' : '') +
      '</td><td style="border:1px solid #ddd;padding:6px;font-size:13px;word-break:break-all">' + c.reason + (c.how ? ' :: ' + c.how : '') + '</td></tr>').join('') +
    '</table>' +
    '<h3>P3 modules, self-tested on this device</h3>' +
    (report.running ? '<p>running... refresh in a few seconds</p>' : (
      '<table style="border-collapse:collapse;width:100%">' +
      mods.map((r) => '<tr><td style="border:1px solid #ddd;padding:6px;font-size:13px">' + r[0] +
        '</td><td style="border:1px solid #ddd;padding:6px;font-size:13px;word-break:break-all">' + r[1] + '</td></tr>').join('') +
      '</table>' + (report.error ? '<p style="color:#a00">' + report.error + '</p>' : '')
    )) +
    '<p style="font-size:12px;color:#777">served by the bundled node at 127.0.0.1:' + port + '</p>'
  return body
}

http.createServer(async (req, res) => {
  const url = (req.url ?? '/').split('?')[0]
  if (url === '/acceptance') {
    // Assembled per request, not once at startup: the module self-tests finish AFTER the server starts, and a
    // cached page would keep showing "running..." forever.
    const html = await acceptancePage()
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    res.end(html)
    return
  }
  if (url === '/modules') {
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
    res.end(JSON.stringify(report))
    return
  }
  const rel = decodeURIComponent(url === '/' ? '/index.html' : url)
  if (rel.includes('..')) { res.writeHead(400).end('bad path'); return }
  // Graceful degradation, the same premise the permission layer follows: when the front end is not installed
  // (assets/web is deliberately deferred), the root route must show what the shell CAN report, not a 404.
  if (rel === '/index.html' && !fs.existsSync(path.join(root, 'index.html'))) {
    const html = await acceptancePage()
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    res.end('<p style="font-family:system-ui;margin:16px;color:#777">front end not installed yet (see DEFERRED.md) - showing the shell panel instead</p>' + html)
    return
  }
  const file = path.join(root, rel)
  fs.readFile(file, (err, data) => {
    if (err) {
      fs.readFile(path.join(root, 'index.html'), (e2, d2) => {
        if (e2) { res.writeHead(404, { 'content-type': 'text/plain' }).end('not found: ' + rel) }
        else { res.writeHead(200, { 'content-type': TYPES['.html'] }).end(d2) }
      })
      return
    }
    res.writeHead(200, { 'content-type': TYPES[path.extname(file).toLowerCase()] ?? 'application/octet-stream' })
    res.end(data)
  })
}).listen(port, '127.0.0.1', () => {
  console.log('serving web on http://127.0.0.1:' + port + ' from ' + root)
  runAll()
})
