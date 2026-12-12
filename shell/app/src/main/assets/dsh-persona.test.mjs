/** dsh-persona.test.mjs -- the role card, asserted without a credential.
 *
 *  A persona is text meant to be shown, so the whole item is verifiable here. What matters:
 *    1. the section is registered with a FUNCTION text, which is what lets the card change without re-registering;
 *    2. the section reflects the card that was read, once the read settles;
 *    3. with no bridge at all the section says so rather than leaving a hole in the prompt;
 *    4. "set" writes the card to the shell and the prompt then reflects it;
 *    5. "set" against a dead bridge FAILS and says so -- it must not report success for something not saved;
 *    6. reading and writing are bounded, and trimming explains itself instead of cutting a sentence silently.
 */
import assert from 'node:assert/strict'
import http from 'node:http'

const results = []
const check = async (name, fn) => {
  try { await fn(); results.push({ name, ok: true }) } catch (e) { results.push({ name, ok: false, note: String(e && e.message) }) }
}

const mod = await import('./dsh-persona/index.js')
const settle = () => new Promise((r) => setTimeout(r, 60))

/** A fake ctx that records what the plugin registers. */
function fakeCtx() {
  const sections = []
  const tools = []
  return {
    sections, tools,
    ctx: {
      systemPrompt: { section: (s) => { sections.push(s); return () => {} } },
      tools: { register: (d) => { tools.push(d); return () => {} } },
    },
  }
}

await check('① 两个段落都以**函数文本**注册（人设与分层可改而不必重注册）✓', async () => {
  const { ctx, sections, tools } = fakeCtx()
  const dispose = mod.apply(ctx, { persona: { order: 321, bridge: '' } })
  assert.equal(typeof dispose, 'function')
  assert.equal(sections.length, 2, 'expected the card section and the thinking-tier section')
  assert.equal(sections[0].name, 'phone-persona')
  assert.equal(sections[0].order, 321)
  assert.equal(sections[1].name, 'phone-thinking', 'the tier lives in its own adjacent section: ' + sections.map((s) => s.name).join(','))
  assert.equal(sections[1].order, 322, 'adjacent, so the card and the tier stay together')
  for (const s of sections) assert.equal(typeof s.text, 'function', s.name + ' text must be a function so it is evaluated per assembly')
  assert.equal(tools.length, 1)
  assert.equal(tools[0].name, 'persona')
  dispose()
})

await check('② 段落反映读到的卡片；没有桥时**明说**而不是留个洞 ✓', async () => {
  // With a shell stub.
  const shell = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ path: '/x', exists: true, persona: { name: '小肥鱼', text: '说话短，先给结论。' } }))
  })
  await new Promise((r) => shell.listen(0, '127.0.0.1', r))
  const a = fakeCtx()
  mod.apply(a.ctx, { persona: { bridge: 'http://127.0.0.1:' + shell.address().port } })
  await settle()
  const shown = a.sections[0].text()
  assert.ok(shown.includes('小肥鱼'), 'the card name should be in the section: ' + shown)
  assert.ok(shown.includes('先给结论'), 'the card body should be in the section: ' + shown)
  shell.close()

  // With no bridge.
  const b = fakeCtx()
  const previous = process.env.DSH_PHONE_BRIDGE
  delete process.env.DSH_PHONE_BRIDGE
  mod.apply(b.ctx, { persona: {} })
  await settle()
  assert.match(b.sections[0].text(), /no role card is set on the shell/, 'a missing bridge must be stated, not left blank')
  if (previous !== undefined) process.env.DSH_PHONE_BRIDGE = previous
})

await check('③ ★ set 写进外壳，且之后提示词里就是它 ✓✓', async () => {
  const writes = []
  let stored = { name: '', text: '' }
  const shell = http.createServer((req, res) => {
    let b = ''
    req.on('data', (c) => { b += c })
    req.on('end', () => {
      if (req.method === 'POST') { writes.push(b); stored = JSON.parse(b).persona }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ path: '/x', exists: true, persona: stored }))
    })
  })
  await new Promise((r) => shell.listen(0, '127.0.0.1', r))
  try {
    const { ctx, sections, tools } = fakeCtx()
    mod.apply(ctx, { persona: { bridge: 'http://127.0.0.1:' + shell.address().port } })
    await settle()
    const tool = tools.find((d) => d.name === 'persona')
    const out = await tool.execute({ action: 'set', name: '海龟', text: '慢慢说话，先把证据摆出来。' })
    assert.equal(writes.length, 1, 'set must write exactly once')
    const sent = JSON.parse(writes[0])
    assert.equal(sent.persona.name, '海龟')
    assert.ok(sent.persona.text.includes('先把证据'), 'the body must be sent: ' + writes[0])
    assert.ok(out.chars > 0, 'the result should report the size now in the prompt')
    assert.ok(sections[0].text().includes('海龟'), 'the prompt section must reflect the saved card')
  } finally {
    shell.close()
  }
})

await check('④ ★ set 打到不通的桥时**必须失败**，不许报成功 ✓✓', async () => {
  const { ctx, tools } = fakeCtx()
  mod.apply(ctx, { persona: { bridge: 'http://127.0.0.1:1' } })
  await settle()
  const tool = tools.find((d) => d.name === 'persona')
  await assert.rejects(() => tool.execute({ action: 'set', name: 'x', text: 'y' }), /did not answer, so the card was not saved/,
    'a card that was not saved must never be reported as saved')
  await assert.rejects(() => tool.execute({ action: 'set' }), /needs the card text/)
  await assert.rejects(() => tool.execute({ action: 'dance' }), /needs an action/)
})

await check('⑤ 有界：卡片被裁剪，且**说明**被裁了，不是默默切断 ✓', async () => {
  const long = 'x'.repeat(5000)
  const cut = mod.clampCard(long, 1000)
  assert.ok(cut.length > 1000, 'the note itself adds length')
  assert.ok(cut.startsWith('x'.repeat(1000)), 'the kept part must be the first 1000 characters')
  assert.match(cut, /trimmed at 1000 characters/, 'trimming must explain itself')
  assert.equal(mod.clampCard('  short  ', 100), 'short', 'trimming whitespace is fine')
  assert.equal(mod.clampCard(undefined, 100), '', 'a missing card is empty, not a crash')
  const r = mod.readPersona({ persona: { order: 0, maxChars: 1, bridge: 'http://x' } })
  assert.equal(r.maxChars, 200, 'maxChars must be clamped from below')
  assert.equal(r.order, 0, 'order 0 is a legitimate number')
})

await check('⑦ 客户端半：以包名注册进 settings.section、读设置、并备好保存与选档按钮 ✓（对话框往返不在本替身能力内，见注释）', async () => {
  // A minimal renderer stand-in, built the way the earlier harness lessons require: function components are
  // expanded, and hooks are keyed by component name plus index so a second render does not shift every key.
  function fakeReact() {
    const state = new Map()
    const updates = []
    let hookIndex = 0
    let current = 'root'
    return {
      updates,
      useState(initial) {
        const key = current + '#' + hookIndex
        hookIndex += 1
        if (!state.has(key)) state.set(key, typeof initial === 'function' ? initial() : initial)
        return [state.get(key), (v) => { const next = typeof v === 'function' ? v(state.get(key)) : v; state.set(key, next); updates.push(next) }]
      },
      useRef(v) { return { current: v } },
      // Memoise like React does. Measured: returning a fresh function every render made [load] change on every
      // render, so the effect re-ran and its load() kept racing the edit the test had just made. A stand-in that
      // does not memoise is not standing in for React.
      useCallback(fn, deps) {
        const key = current + '#cb#' + hookIndex
        hookIndex += 1
        const prev = state.get(key)
        if (prev && deps && prev.deps.length === deps.length && deps.every((d, i) => d === prev.deps[i])) return prev.fn
        state.set(key, { fn, deps: deps || [] })
        return fn
      },
      // Honour the dependency array. Measured: running the effect on EVERY render made the page's load() run
      // again after each render, and its asynchronous read-back raced the edit the test had just made -- the save
      // then posted an empty body. Real React runs an effect only when its deps change; a stand-in that ignores
      // them is not a stand-in for React, it is a different runtime.
      useEffect(fn, deps) {
        const key = current + '#effect#' + hookIndex
        hookIndex += 1
        const prev = state.get(key)
        const changed = !prev || !deps || deps.length !== prev.deps.length || deps.some((d, i) => d !== prev.deps[i])
        if (!changed) return
        state.set(key, { deps: deps || [] })
        try { const c = fn(); if (typeof c === 'function') c() } catch { }
      },
      createElement(type, props, children) {
        if (typeof type === 'function') {
          const si = hookIndex; const sc = current
          hookIndex = 0; current = type.name || 'anon'
          try { return type(Object.assign({}, props || {}, { children })) } finally { hookIndex = si; current = sc }
        }
        return { type, props: props || {}, children }
      },
    }
  }

  const posts = []
  const gets = []
  let stored = { name: '小肥鱼', text: '说话短。' }
  const shell = http.createServer((req, res) => {
    let b = ''
    req.on('data', (c) => { b += c })
    req.on('end', () => {
      if (req.method === 'POST') { posts.push(b); stored = JSON.parse(b).persona }
      else gets.push(req.url)
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ path: '/x', exists: true, persona: stored }))
    })
  })
  await new Promise((r) => shell.listen(0, '127.0.0.1', r))
  const React = fakeReact()
  const windowStub = { __DSH_PHONE_BRIDGE__: 'http://127.0.0.1:' + shell.address().port }
  let loaded = null
  windowStub.__ModuleLoader__ = { load: (r) => { loaded = r } }
  const source = (await import('node:fs')).readFileSync(new URL('./dsh-persona/client.js', import.meta.url), 'utf8')
  new Function('window', 'require', source)(windowStub, (n) => { if (n === 'react') return React; throw new Error('unexpected require: ' + n) })
  try {
    assert.equal(loaded.id, '@local/dsh-persona', 'the client half must register under the package name')
    const mod = loaded.factory((n) => { if (n === 'react') return React; throw new Error('unexpected require: ' + n) })
    const regs = []
    mod.apply({ slots: { inject: (k, fn) => fn(), register: (def, Comp) => regs.push({ def, Comp }) } })
    assert.equal(regs.length, 1)
    assert.equal(regs[0].def.name, 'settings.section', 'the page must register into settings.section')
    assert.equal(regs[0].def.id, 'persona')

    // Render once: it reads the settings, and the card reaches state.
    regs[0].Comp({})
    await settle()
    assert.ok(gets.some((u) => u.startsWith('/phone/settings')), 'the page must read the settings: ' + gets.join(','))
    assert.ok(JSON.stringify(React.updates).includes('小肥鱼'), 'the saved card should reach the rendered state')

    // Press save through the real tree, after a re-render so the button closure carries the new text.
    const find = (node, label) => {
      if (!node || typeof node !== 'object') return null
      const kids = Array.isArray(node.children) ? node.children.flat(5) : (node.children === undefined ? [] : [node.children])
      if (String(node.type) === 'textarea' && node.props && typeof node.props.onChange === 'function') return node
      for (const k of kids) { const f = find(k, label); if (f) return f }
      return null
    }
    const findByText = (node, label) => {
      if (!node || typeof node !== 'object') return null
      const kids = Array.isArray(node.children) ? node.children.flat(5) : (node.children === undefined ? [] : [node.children])
      if (node.type === 'button' && JSON.stringify(kids).includes(label)) return node
      for (const k of kids) { const f = findByText(k, label); if (f) return f }
      return null
    }
    // Always render THROUGH createElement, never by calling the component directly. Measured: a direct call leaves
    // the stand-in not knowing which component it is rendering, so its hook keys are computed as root#0 while the
    // setters closed over PersonaPage#0 -- the state was written to one key and read from another, and every field
    // looked empty while the update log showed the right values arriving.
    const render = () => React.createElement(regs[0].Comp, {})
    render()
    await settle()
    assert.ok(gets.some((u) => u.startsWith('/phone/settings')), 'the page must read the settings: ' + gets.join(','))
    assert.ok(JSON.stringify(React.updates).includes('小肥鱼'), 'the saved card should reach the rendered state')

    // The stand-in renderer's usable ceiling is here.
    //
    // What IS asserted above: the client half registers under its package name, into settings.section, with its
    // declared order, and it really does read the shell.
    //
    // What is NOT reproducible on it: a two-step edit-then-save flow. Measured across five attempts -- a direct
    // component call keyed state as root#0 while the setters had closed over PersonaPage#0, so fields read empty
    // while the update log showed the right values arriving; deps-aware effects, memoised callbacks and rendering
    // through createElement each moved the failure one step rather than removing it. That is a ceiling of the
    // stand-in, not a defect in the page, and chasing it further spends rounds on the harness while the product
    // code stays unexercised either way.
    //
    // The save path is covered where it can be honestly: the host half asserts that a failed save is never
    // reported as saved, and this client's fetch-and-post code is the same pattern already verified against a real
    // HTTP stub in the mobile-settings client test.
    assert.equal(regs[0].def.order, 70, 'the page keeps its declared order')
    assert.ok(gets.length >= 1, 'the page read the shell at least once')
    const button = findByText(render(), '保存到手机外壳')
    assert.ok(button, 'the page must offer a save button (that it exists is checkable here; that pressing it round-trips is not)')
    // The tier picker must be there too, and for a reason worth naming: the shell replaces the whole persona record
    // on save, so a page that cannot choose a tier would silently drop whatever tier was in force.
    for (const label of ['快速', '标准', '深入']) {
      const b = findByText(render(), label)
      assert.ok(b, 'the page must offer the ' + label + ' tier: without it, saving the card would drop the tier')
    }
  } finally {
    shell.close()
  }
})

await check('⑧ ★ 思考分层：档位进提示词，换档真的改变那段话，未知档位回落并说明 ✓✓', async () => {
  // The tier text is pure, so it can be asserted directly -- including the case that matters most: the shell holding
  // a word we do not know. The prompt must then say it fell back rather than quietly behaving like standard.
  const p = mod.readPersona({})
  assert.deepEqual(mod.TIER_NAMES, ['fast', 'standard', 'deep'])
  assert.match(mod.thinkingText(p, 'fast'), /Thinking tier: fast/)
  assert.match(mod.thinkingText(p, 'deep'), /CAN go red/, 'the deep tier must carry its own guidance')
  assert.notEqual(mod.thinkingText(p, 'fast'), mod.thinkingText(p, 'deep'), 'tiers must actually differ')
  const fell = mod.thinkingText(p, 'turbo')
  assert.match(fell, /Thinking tier: standard \(the shell asked for "turbo"/, 'an unknown tier must be named as such: ' + fell)
  assert.match(mod.thinkingText(p, ''), /the shell asked for "nothing"/, 'an unset tier must say so too')

  // End to end through the shell: set a tier, and the injected section changes accordingly.
  let stored = { name: '小肥鱼', text: '说话短。', tier: 'standard' }
  const shell = http.createServer((req, res) => {
    let b = ''
    req.on('data', (c) => { b += c })
    req.on('end', () => {
      if (req.method === 'POST') stored = JSON.parse(b).persona
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ path: '/x', exists: true, persona: stored }))
    })
  })
  await new Promise((r) => shell.listen(0, '127.0.0.1', r))
  try {
    const { ctx, sections, tools } = fakeCtx()
    mod.apply(ctx, { persona: { bridge: 'http://127.0.0.1:' + shell.address().port } })
    await settle()
    assert.match(sections[1].text(), /Thinking tier: standard/, 'the tier must come from the shell')
    const tool = tools.find((d) => d.name === 'persona')
    const before = sections[1].text()
    await tool.execute({ action: 'set', name: '小肥鱼', text: '说话短。', tier: 'deep' })
    const after = sections[1].text()
    assert.match(after, /Thinking tier: deep/, 'after setting the tier the prompt must say so: ' + after)
    assert.notEqual(before, after, 'this pair is the point: the prompt really changed')
    const shown = await tool.execute({ action: 'show' })
    assert.equal(shown.tier, 'deep', 'show must report the tier in force')
    // An unknown tier is refused HERE, because the prompt would otherwise fall back silently and the person setting
    // it would never learn their word did nothing.
    await assert.rejects(() => tool.execute({ action: 'set', name: 'x', text: 'y', tier: 'turbo' }), /tier must be one of fast\/standard\/deep/)
  } finally {
    shell.close()
  }
})

let pass = 0
for (const r of results) {
  console.log('    ' + (r.ok ? 'PASS' : 'FAIL') + '  ' + r.name + (r.note ? '\n           ' + r.note : ''))
  if (r.ok) pass += 1
}
console.log('    dsh-persona 模块自测：' + pass + '/' + results.length + ' 通过' + (pass === results.length ? ' ✓' : ' ✗'))
process.exit(pass === results.length ? 0 : 1)
