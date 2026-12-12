/** @local/dsh-phone-tools -- DSH tools that reach the phone through the shell's local bridge.
 *
 *  Why the bridge exists: the privileged tier (Shizuku) is a Java binder, so a Node plugin cannot call it
 *  directly. The shell (Kotlin) owns the tier choice and its fallback, and answers a small loopback HTTP API;
 *  these tools are thin, bounded clients of that API. When the bridge is absent -- a plain Node host on a PC,
 *  or a phone where the shell did not start it -- every tool fails with one clear sentence instead of hanging,
 *  which is the project's rule for optional parts (NOTES rule 5).
 *
 *  Design rules taken from the installed documentation (skills/dsh-doc/references/tool-design.md): state
 *  behaviour rather than mechanism, put parameter rules on the parameter, keep outputs bounded, and hand back
 *  paths (not megabytes) for anything large.
 *
 *  Bridge contract (implemented by the shell):
 *    GET  /phone/status                          -> { tier, android, shizuku, bridge }
 *    GET  /phone/notifications?limit=N            -> { tier, count, items: [{ pkg, title, text }] }
 *    GET  /phone/read?path=...&maxBytes=N         -> { tier, path, bytes, text, truncated }
 *    POST /phone/screencap                        -> { tier, path, bytes }
 *    GET  /phone/a11y?maxNodes=&maxDepth=         -> { tier, enabled, count, nodes, truncated, caps }
 *  Every response carries `tier`: "shizuku" or "ordinary", so a caller can tell what it was allowed to do.
 */
const BRIDGE = (process.env.DSH_PHONE_BRIDGE ?? 'http://127.0.0.1:8798').replace(/\/+$/, '')
const text = (s) => [{ type: 'text', text: s }]
/** Kept in one place so the activation line and the tools cannot drift apart. */
const TOOL_NAMES = ['phone_status', 'phone_notifications', 'phone_read_file', 'phone_screencap', 'phone_screen_tree', 'phone_hot_update']

/** Call the shell's bridge once, bounded, and turn every failure into a sentence a model can act on.
 *  `body` is optional and only the routes that take one use it (sending a module). Added when the hot-update tool
 *  needed it; existing callers pass no body and are unaffected. */
async function bridge(pathname, { method = 'GET', timeoutMs = 15000, body } = {}) {
  try {
    const init = { method, signal: AbortSignal.timeout(timeoutMs) }
    if (body !== undefined) {
      init.headers = { 'content-type': 'application/json' }
      init.body = JSON.stringify(body)
    }
    const res = await fetch(BRIDGE + pathname, init)
    // NOT `body`: that name is the request body this function may have been handed, and shadowing it made every
    // call throw "Cannot access 'body' before initialization" -- the parameter was read before the local existed.
    const raw = await res.text()
    if (!res.ok) throw new Error('bridge answered HTTP ' + res.status + ': ' + raw.slice(0, 200))
    try {
      return JSON.parse(raw)
    } catch {
      throw new Error('bridge answered non-JSON: ' + raw.slice(0, 200))
    }
  } catch (error) {
    if (error && error.name === 'TimeoutError') throw new Error('the phone bridge did not answer within ' + timeoutMs + ' ms')
    if (error instanceof Error && error.message.startsWith('bridge answered')) throw error
    throw new Error('the phone bridge at ' + BRIDGE + ' is not reachable, so this tool cannot run here: ' + String(error && error.message))
  }
}

const num = (v, fallback, min, max) => {
  const n = typeof v === 'number' && Number.isFinite(v) ? Math.floor(v) : fallback
  return Math.min(max, Math.max(min, n))
}

export const inject = ['tools']

export function apply(ctx) {
  const disposers = []
  // A positive, discriminating signal. Measured lesson: a *clean* boot proves nothing on its own -- a boot that
  // loads nothing extra is clean too, so an earlier claim that "DSH accepted the bundle" rested on a clean start
  // and had no discrimination. This line is printed only when this plugin's apply() actually runs.
  console.log('[phone-tools] activated: registering ' + TOOL_NAMES.length + ' tools against the shell bridge at ' + BRIDGE)

  disposers.push(ctx.tools.register({
    name: 'phone_status',
    description: 'Report the Android shell behind this session: which permission tier it is running under, Android version, and whether the privileged tier is usable.',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: {
      schema: {
        type: 'object',
        properties: {
          tier: { type: 'string', description: 'shizuku when the privileged tier answers, otherwise ordinary' },
          android: { type: 'string' },
          shizuku: { type: 'string', description: 'the shell\'s own verdict for the privileged tier' }
        },
        required: ['tier'],
        additionalProperties: true
      },
      render: (_args, value) => text(
        'phone tier: ' + value.tier + (value.android ? '  android ' + value.android : '') +
        (value.shizuku ? '\nshizuku: ' + value.shizuku : '')
      )
    },
    execute: () => bridge('/phone/status')
  }))

  disposers.push(ctx.tools.register({
    name: 'phone_notifications',
    description: 'List the most recent Android notifications. Under the ordinary tier this returns what the shell was granted; under the privileged tier it can read all of them.',
    parameters: {
      type: 'object',
      properties: {
        limit: { type: 'number', description: 'How many notifications to return. Default 10, maximum 50.' }
      },
      additionalProperties: false
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          tier: { type: 'string' },
          count: { type: 'number' },
          items: {
            type: 'array',
            items: { type: 'object', properties: { pkg: { type: 'string' }, title: { type: 'string' }, text: { type: 'string' } } }
          }
        },
        required: ['tier', 'count'],
        additionalProperties: true
      },
      render: (_args, value) => {
        const items = Array.isArray(value.items) ? value.items : []
        if (value.count === 0) return text('no notifications readable (tier ' + value.tier + ')')
        return text(value.count + ' notification(s) via ' + value.tier + ':\n' + items
          .map((i) => '- [' + (i.pkg ?? '?') + '] ' + (i.title ?? '') + (i.text ? ' - ' + i.text : ''))
          .join('\n'))
      }
    },
    execute: (args) => bridge('/phone/notifications?limit=' + num(args && args.limit, 10, 1, 50))
  }))

  disposers.push(ctx.tools.register({
    name: 'phone_read_file',
    description: 'Read a file from the phone\'s shared storage (for example /sdcard/Download/notes.txt). Returns text, bounded by maxBytes.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Absolute path on the phone, such as /sdcard/Download/notes.txt' },
        maxBytes: { type: 'number', description: 'Byte budget for the returned text. Default 65536, maximum 1048576.' }
      },
      required: ['path'],
      additionalProperties: false
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          tier: { type: 'string' },
          path: { type: 'string' },
          bytes: { type: 'number' },
          text: { type: 'string' },
          truncated: { type: 'boolean' }
        },
        required: ['tier', 'path'],
        additionalProperties: true
      },
      render: (_args, value) => text(
        value.bytes + ' bytes from ' + value.path + (value.truncated ? ' (truncated)' : '') + ':\n' + (value.text ?? '')
      )
    },
    // async on purpose: the documented signature is `execute(...): Promise<unknown>`, and a synchronous throw
    // here would also slip past callers (and test helpers) that expect a rejected promise.
    execute: async (args) => {
      const path = args && typeof args.path === 'string' ? args.path : ''
      if (!path) throw new Error('phone_read_file needs an absolute path, for example /sdcard/Download/notes.txt')
      return await bridge('/phone/read?maxBytes=' + num(args.maxBytes, 65536, 1, 1048576) + '&path=' + encodeURIComponent(path), { timeoutMs: 30000 })
    }
  }))

  disposers.push(ctx.tools.register({
    name: 'phone_screencap',
    description: 'Capture the phone screen to a PNG and return its path and size. Use phone_read_file or the shell UI to look at the image.',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: {
      schema: {
        type: 'object',
        properties: { tier: { type: 'string' }, path: { type: 'string' }, bytes: { type: 'number' } },
        required: ['tier', 'path'],
        additionalProperties: true
      },
      render: (_args, value) => text('captured ' + value.bytes + ' bytes to ' + value.path + ' (tier ' + value.tier + ')')
    },
    execute: () => bridge('/phone/screencap', { method: 'POST', timeoutMs: 30000 })
  }))

  // Read-only screen tree. Deliberately NOT an action tool: the accessibility service this talks to declares no
  // gesture capability, so nothing here can tap or swipe even if a model asks for it -- the honest answer comes back
  // instead. When the user has not switched the service on, the bridge says so and names where to switch it on.
  disposers.push(ctx.tools.register({
    name: 'phone_screen_tree',
    description: 'Read what is currently on the phone screen as a tree of text/labels with their bounds. Read-only: it cannot tap, swipe or type. Requires the user to have enabled the shell\'s accessibility service; when it is off the answer says so.',
    parameters: {
      type: 'object',
      properties: {
        maxNodes: { type: 'number', description: 'how many nodes to return at most (default 400)' },
        maxDepth: { type: 'number', description: 'how deep to walk (default 24)' }
      },
      additionalProperties: false
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          tier: { type: 'string' }, enabled: { type: 'boolean' }, count: { type: 'number' },
          nodes: { type: 'array', items: { type: 'object' } }, truncated: { type: 'boolean' },
          caps: { type: 'string' }, error: { type: 'string' }, hint: { type: 'string' }, note: { type: 'string' }
        },
        required: ['enabled'],
        additionalProperties: true
      },
      render: (_args, value) => text(value.enabled
        ? 'read ' + (value.count ?? 0) + ' node(s)' + (value.truncated ? ' (truncated: the screen is bigger than the budget)' : '')
        : 'the read-only accessibility service is not enabled: ' + (value.error ?? 'no reason given'))
    },
    execute: (args) => bridge('/phone/a11y?maxNodes=' + num(args && args.maxNodes, 400, 20, 2000) +
      '&maxDepth=' + num(args && args.maxDepth, 24, 2, 60))
  }))

  disposers.push(ctx.tools.register({
    name: 'phone_hot_update',
    description: 'Update one module on the phone shell without reinstalling the APK. action "push" sends a bundle (a package name plus its files) and restarts the host so it loads, "list" shows what is installed, and "verify" answers whether a named module is really present.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'push', 'verify'], description: 'what to do' },
        name: { type: 'string', description: 'the package name, for example @local/dsh-probe' },
        files: { type: 'object', description: 'push: relative path -> file text. The shell refuses oversized bodies.' },
        restart: { type: 'boolean', description: 'push: restart the host afterwards so the module loads (default true)' }
      },
      required: ['action'],
      additionalProperties: false
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          action: { type: 'string' }, name: { type: 'string' }, found: { type: 'boolean' },
          count: { type: 'number' }, dir: { type: 'string' }, wrote: { type: 'number' },
          restarted: { type: 'string' }, modules: { type: 'array', items: { type: 'object' } }, note: { type: 'string' }
        },
        required: ['action'],
        additionalProperties: true
      },
      render: (_args, value) => {
        if (value.action === 'list') {
          const names = (value.modules || []).map((m) => m.name).join(', ')
          return text(value.count + ' module(s) in ' + value.dir + '\n' + (names || '(none)'))
        }
        if (value.action === 'verify') {
          return text(value.name + ' is ' + (value.found ? 'PRESENT' : 'NOT present') + ' on the shell (' + value.count + ' installed)')
        }
        return text('pushed ' + value.name + ' (' + value.wrote + ' bytes into ' + value.dir + '), ' + value.restarted)
      }
    },
    execute: async (args) => {
      const action = args && args.action
      const name = args && typeof args.name === 'string' ? args.name.trim() : ''
      if (action === 'list') {
        const m = await bridge('/phone/modules', { timeoutMs: 30000 })
        return { action, count: m.count, dir: m.dir, modules: m.modules || [] }
      }
      if (action === 'verify') {
        if (!name) throw new Error('phone_hot_update verify needs the module name')
        const m = await bridge('/phone/modules', { timeoutMs: 30000 })
        const found = (m.modules || []).some((x) => x.name === name)
        return { action, name, found, count: m.count }
      }
      if (action === 'push') {
        if (!name) throw new Error('phone_hot_update push needs the module name, for example @local/dsh-probe')
        const files = args && args.files
        if (!files || typeof files !== 'object' || Array.isArray(files) || Object.keys(files).length === 0) {
          throw new Error('phone_hot_update push needs files: an object of relative path -> file text')
        }
        const pushed = await bridge('/phone/module', { method: 'POST', timeoutMs: 60000, body: { name, files } })
        let restarted = 'not asked for'
        if (args.restart !== false) {
          try {
            await bridge('/phone/restart-node', { method: 'POST', timeoutMs: 15000 })
            restarted = 'asked the shell to restart the host, so the module is loaded from now on'
          } catch (error) {
            // The module IS on disk by this point, so a restart failure must not read as a failed push.
            restarted = 'pushed, but the restart did not answer (' + String(error && error.message) + ')'
          }
        }
        return { action, name, wrote: pushed.wrote, dir: pushed.dir || pushed.path, restarted, note: 'pushed ' + name }
      }
      throw new Error('phone_hot_update needs an action: list, push or verify')
    }
  }))

  return () => { for (const dispose of disposers) { try { dispose() } catch { /* unloading must not throw */ } } }
}
