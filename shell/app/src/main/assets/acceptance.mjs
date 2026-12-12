// shell/app/src/main/assets/acceptance.mjs -- the P2 acceptance page.
// It reports the same facts the adb test reported, but from INSIDE the app: node version, platform, and the
// APIs DSH is measured to need (Promise.withResolvers first among them). Keeping the two signals identical
// is the point: if this page renders, the runtime is assembled correctly on the device.
import http from 'node:http'
import os from 'node:os'
import fs from 'node:fs'

const port = Number(process.argv[2] ?? '8799')
const rows = []
rows.push(['versions.node', process.versions.node])
rows.push(['platform / arch', process.platform + ' / ' + process.arch])
rows.push(['Promise.withResolvers', typeof Promise.withResolvers === 'function'])
rows.push(['structuredClone', typeof structuredClone === 'function'])
rows.push(['crypto sha256', (await import('node:crypto')).createHash('sha256').update('x').digest('hex').slice(0, 8)])
rows.push(['PREFIX', process.env.PREFIX ?? '(unset)'])
rows.push(['LD_LIBRARY_PATH', process.env.LD_LIBRARY_PATH ?? '(unset)'])
rows.push(['cwd', process.cwd()])
rows.push(['tmpdir()', os.tmpdir()])
try { fs.writeFileSync(os.tmpdir() + '/shell-write-test.txt', 'ok'); rows.push(['filesystem write', 'ok']) } catch (e) { rows.push(['filesystem write', 'ERR ' + e.message]) }

const page = `<!doctype html><html><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>DSH mobile shell -- P2 acceptance</title>
<style>body{font-family:system-ui,sans-serif;margin:16px}h1{font-size:18px}table{border-collapse:collapse;width:100%}td{border:1px solid #ddd;padding:6px;font-size:13px;word-break:break-all}td:first-child{width:42%;color:#555}</style>
</head><body>
<h1>runtime assembled on the phone</h1>
<table>${rows.map(r => '<tr><td>' + r[0] + '</td><td>' + String(r[1]) + '</td></tr>').join('')}</table>
<p style="font-size:12px;color:#777">served by the bundled node at 127.0.0.1:${port}</p>
</body></html>`

http.createServer((req, res) => {
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
  res.end(page)
}).listen(port, '127.0.0.1', () => console.log('acceptance page on http://127.0.0.1:' + port))
