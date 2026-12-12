/** @local/dsh-mobile-settings -- client half.
 *
 *  TWO seats, both measured from the live Slot tree before writing this, and both justified by a consumer:
 *    * settings.section        -- the Android shell's own controls: restart the node host, request Shizuku
 *      authorization, read the permission tier, list hot-update modules, look a run code up.
 *    * settings.models.footer  -- the PER-MODEL multi-step switch. It is consumed by @local/dsh-plan, which reads the
 *      same `multistep` object out of the shell's settings file on every availability check, so saving here changes
 *      whether plan_run appears for a model -- off by default, per model, siblings untouched.
 *
 *  History worth keeping: this footer previously held a role-to-model table that saved `modelRoles` and had NO
 *  consumer anywhere in the repository. It was removed on the user's instruction ("unusable controls: remove or
 *  replace with something that works"), and replaced by the switch above, which is the same seat doing real work.
 *
 *  The controls are not decorations: they drive the shell, so they talk to the shell's own loopback bridge, the
 *  same API the phone-tools host bundle uses. On a plain PC there is no shell, and the page says so in one
 *  sentence instead of failing silently.
 *
 *  Shizuku authorization is deliberately a UI-only action. The installed guidance (user-actions.md) says an
 *  action that grants or confirms authority stays user-only, so no agent tool exists for it.
 *
 *  Styling follows the guidance: component-local styles render as React elements, so unmounting removes them,
 *  and colours inherit the host theme rather than hard-coding a palette.
 */
window.__ModuleLoader__.load({
  id: '@local/dsh-mobile-settings',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    // Where the phone bridge is. The shell injects the real address into the page (`window.__DSH_PHONE_BRIDGE__`),
    // because it is the only side that knows the port: measured on the device, the bridge legitimately lands on an
    // OS-chosen port when 8798 is already taken (a stale instance, or a restart), and the old code cached this value
    // at module load and otherwise fell back to a hard-coded 8798 -- so the whole settings page went dead exactly
    // when the shell had to move. Read it on EVERY call, so a value injected after this module was evaluated counts.
    const DEFAULT_BRIDGE = 'http://127.0.0.1:8798'
    function bridgeBase() {
      const injected = (typeof window !== 'undefined' && window.__DSH_PHONE_BRIDGE__) || ''
      return String(injected || DEFAULT_BRIDGE).replace(/\/+$/, '')
    }

    async function call(path, options) {
      const opts = options || {}
      const init = { method: opts.method || 'GET' }
      if (opts.body !== undefined) {
        init.method = 'POST'
        init.headers = { 'content-type': 'application/json' }
        init.body = JSON.stringify(opts.body)
      }
      const base = bridgeBase()
      let res
      try {
        res = await fetch(base + path, init)
      } catch (error) {
        throw new Error('手机外壳的桥（' + base + '）没有应答：' + String(error && error.message))
      }
      const text = await res.text()
      if (!res.ok) throw new Error('桥回了 HTTP ' + res.status + '：' + text.slice(0, 200))
      try { return JSON.parse(text) } catch { throw new Error('桥回的不是 JSON：' + text.slice(0, 200)) }
    }

    function Styles() {
      return h('style', null, [
        '.dshms-wrap{display:flex;flex-direction:column;gap:14px;font-size:14px}',
        '.dshms-row{display:flex;gap:10px;align-items:center;flex-wrap:wrap}',
        '.dshms-btn{padding:6px 12px;border-radius:6px;border:1px solid currentColor;background:transparent;color:inherit;cursor:pointer;font:inherit}',
        '.dshms-btn[disabled]{opacity:.5;cursor:default}',
        '.dshms-muted{opacity:.72}',
        '.dshms-kv{display:grid;grid-template-columns:auto 1fr;gap:4px 12px;font-variant-numeric:tabular-nums}',
        '.dshms-err{white-space:pre-wrap}',
        '.dshms-table{width:100%;border-collapse:collapse}',
        '.dshms-table th,.dshms-table td{text-align:left;padding:4px 8px 4px 0;vertical-align:top}',
        '.dshms-input{width:100%;padding:4px 8px;border-radius:6px;border:1px solid currentColor;background:transparent;color:inherit;font:inherit}',
        '.dshms-card{border:1px solid currentColor;border-radius:8px;padding:10px;display:flex;flex-direction:column;gap:8px}',
      ].join(''))
    }

    /** Read the shell's run-code trail back: recent runs, or one code's whole story. Each line is a JSON record the
     *  shell appended, so a bad line is skipped rather than breaking the list. */
    function TraceLookup() {
      const [code, setCode] = React.useState('')
      const [state, setState] = React.useState(null)
      const [busy, setBusy] = React.useState(false)
      const look = async () => {
        setBusy(true)
        try {
          const q = '/phone/trace?limit=5' + (code.trim() ? '&code=' + encodeURIComponent(code.trim()) : '')
          setState(await call(q))
        } catch (e) {
          setState({ error: String(e && e.message) })
        } finally {
          setBusy(false)
        }
      }
      const lines = []
      if (state && Array.isArray(state.items)) {
        for (const raw of state.items) {
          try {
            const o = JSON.parse(raw)
            lines.push({ code: o.runCode || '?', ok: o.ok, at: o.at, reason: o.reason || o.status || '' })
          } catch {
            lines.push({ code: '(无法解析的一行)', ok: null, at: null, reason: String(raw).slice(0, 60) })
          }
        }
      }
      return h('div', { className: 'dshms-wrap' }, [
        h('div', { key: 'd' }, '运行痕迹（按随机指令码找回）'),
        h('div', { key: 'm', className: 'dshms-muted' }, '每次多步运行都会在外壳上留一笔；填一个码就只看那一次。'),
        h('div', { key: 'r', className: 'dshms-row' }, [
          h('input', { key: 'i', className: 'dshms-input', value: code, placeholder: '例如 R7K2M4（留空看最近几笔）', onChange: (e) => setCode(e.target.value) }),
          h('button', { key: 'b', className: 'dshms-btn', disabled: busy, onClick: look }, '查痕迹'),
        ]),
        state && state.error ? h('div', { key: 'e', className: 'dshms-err' }, state.error) : null,
        state && !state.error
          ? h('div', { key: 'l' }, [
              h('div', { key: 'c', className: 'dshms-muted' }, '命中 ' + (state.count ?? lines.length) + ' 笔'),
              lines.length === 0
                ? h('div', { key: 'n', className: 'dshms-muted' }, '（没有）')
                : h('ul', { key: 'u' }, lines.map((l, i) => h('li', { key: i }, l.code + (l.ok === true ? ' · 成功' : l.ok === false ? ' · 失败' : '') + (l.reason ? ' · ' + l.reason : '')))),
            ])
          : null,
      ])
    }

    function MobileShellPage() {
      const [status, setStatus] = React.useState(null)
      const [modules, setModules] = React.useState(null)
      const [error, setError] = React.useState(null)
      const [busy, setBusy] = React.useState('')
      const [note, setNote] = React.useState('')

      const refresh = React.useCallback(async () => {
        setError(null)
        try {
          const [s, m] = await Promise.all([call('/phone/status'), call('/phone/modules')])
          setStatus(s)
          setModules(m)
        } catch (e) {
          setStatus(null)
          setModules(null)
          setError(String(e && e.message))
        }
      }, [])
      React.useEffect(() => { refresh() }, [refresh])

      const act = async (label, path) => {
        setBusy(label)
        setNote('')
        try {
          const r = await call(path, { method: 'POST' })
          setNote(label + '：' + JSON.stringify(r))
          await refresh()
        } catch (e) {
          setNote(label + ' 失败：' + String(e && e.message))
        } finally {
          setBusy('')
        }
      }

      return h('div', { className: 'dshms-wrap' }, [
        h(Styles, { key: 's' }),
        h('div', { key: 't', className: 'dshms-muted' }, '这些开关驱动的是手机外壳本身（内置 Node 与权限档），不是本机 DSH。'),
        error
          ? h('div', { key: 'e', className: 'dshms-err' }, [
              h('div', { key: 'a' }, error),
              h('div', { key: 'b', className: 'dshms-muted' }, '（在电脑上打开时这是正常的：那边没有手机外壳。）'),
            ])
          : null,
        status
          ? h('div', { key: 'st', className: 'dshms-kv' }, [
              h('span', { key: 'k1' }, '权限档'),
              h('span', { key: 'v1' }, status.tier),
              h('span', { key: 'k2' }, 'Android'),
              h('span', { key: 'v2' }, status.android || '—'),
              h('span', { key: 'k3' }, '设备'),
              h('span', { key: 'v3' }, status.device || '—'),
              h('span', { key: 'k4' }, '桥'),
              h('span', { key: 'v4' }, status.bridge || bridgeBase()),
              h('span', { key: 'k5' }, 'Shizuku'),
              h('span', { key: 'v5' }, status.shizuku || '—'),
            ])
          : null,
        h('div', { key: 'b', className: 'dshms-row' }, [
          h('button', { key: 'r', className: 'dshms-btn', disabled: !!busy || !status, onClick: () => act('重启内置 Node', '/phone/restart-node') }, '重启内置 Node'),
          h('button', { key: 'z', className: 'dshms-btn', disabled: !!busy || !status, onClick: () => act('请求 SHIZUKU 授权', '/phone/shizuku') }, '请求 SHIZUKU 授权'),
          h('button', { key: 'f', className: 'dshms-btn', disabled: !!busy, onClick: refresh }, '刷新'),
        ]),
        note ? h('div', { key: 'n', className: 'dshms-muted' }, note) : null,
        h('div', { key: 'note', className: 'dshms-muted' }, MODEL_ASSIGNMENT_NOTE),
        modules && modules.modules
          ? h('div', { key: 'm' }, [
              h('div', { key: 'h' }, '已装入的模块（' + modules.modules.length + '）－ 往这里放一个包即可热更，不必重装 APK；放好后按上面的「重启内置 Node」，下次 host 启动时并入 profile'),
              modules.modules.length === 0
                ? h('div', { key: 'n', className: 'dshms-muted' }, '（暂无）')
                : h('ul', { key: 'l' }, modules.modules.map((m, i) => h('li', { key: i },
                    (m.name || '?') + '  ·  ' + m.files + ' 个文件' + (m.manifest === false ? '  ·  缺 package.json（认不出名字）' : '')))),
            ])
          : null,
        h(TraceLookup, { key: 'trace' }),
      ])
    }

    /** The model-division table used to live here. It was removed on the user's instruction, because nothing in the
     *  shell consumed what it saved: the block wrote `modelRoles` into files/usr/mobile-settings.json, and a
     *  repository-wide search found no reader -- only this writer and its tests. `@local/dsh-router` is explicitly
     *  routing POLICY and not a model client, so the role map never reached a model call. A control that stores and
     *  does nothing is worse than no control, so the page now says where role assignment actually takes effect
     *  (DSH's own model settings) instead of offering a table that cannot.
     *
     *  It is a plain constant rather than a component on purpose: measured, the two test harnesses disagree about
     *  expanding function components -- one does, one does not -- so a static sentence that is only reachable through
     *  a component would be visible to one test and invisible to the other. Rendering the text directly keeps the
     *  assertion honest in both. */
    const MODEL_ASSIGNMENT_NOTE =
      '模型分工不在这一页：手机外壳没有能消费它的东西，所以这里不放一张"只存、不生效"的表——' +
      '要按角色分模型，请在 DSH 自己的模型设置里做（那儿才有人真的去调它）。'

    /** The per-model multi-step sub-option, in the model settings area, and it actually drives behaviour.
     *
     *  This replaces the role-to-model table that was removed for storing values nothing read. What makes this one
     *  different is the other half: @local/dsh-plan reads the same `multistep` object out of the shell's settings file
     *  (its path is handed to the host as DSH_PHONE_SETTINGS) on every availability check, so saving here changes
     *  whether plan_run appears for a model -- per model, off by default, siblings untouched, which is the shape the
     *  requirement fixed. */
    /** The per-model multi-step sub-option -- BASIC STRUCTURE, on purpose.
     *
     *  The user asked for the UI skeleton now and said the MCP service behind it will be iterated separately later.
     *  So this block is organised in the four parts such a service will need, and every part already round-trips
     *  through the shell's settings file:
     *    1. master switch      -- off by default, must be on before any model sees the tool
     *    2. per-model list     -- the allowlist; empty means "every model, once the master switch is on"
     *    3. service endpoint   -- where POST /plan lives; the MCP service will replace this address later
     *    4. status line        -- what was last saved, and that saving applies without a restart
     *
     *  It is not decoration: @local/dsh-plan reads the same `multistep` object out of the settings file on every
     *  availability check (one-second cache, no resident poller), so saving here changes whether plan_run appears
     *  for a model. The role-to-model table that used to sit in this seat saved values nothing read and was removed
     *  for that reason; this one names its consumer. */
    function MultistepBlock() {
      const [enabled, setEnabled] = React.useState(false)
      const [models, setModels] = React.useState([])
      const [draft, setDraft] = React.useState('')
      const [endpoint, setEndpoint] = React.useState('')
      const [endpointDraft, setEndpointDraft] = React.useState('')
      const [state, setState] = React.useState('正在读取…')

      React.useEffect(() => {
        let alive = true
        call('/phone/settings')
          .then((s) => {
            if (!alive) return
            const ms = (s && s.multistep) || {}
            setEnabled(ms.enabled === true)
            setModels(Array.isArray(ms.models) ? ms.models.map(String) : [])
            const ep = typeof ms.endpoint === 'string' ? ms.endpoint : ''
            setEndpoint(ep)
            setEndpointDraft(ep)
            setState('已从手机外壳读取。')
          })
          .catch((e) => { if (alive) setState(String(e && e.message)) })
        return () => { alive = false }
      }, [])

      const save = async (nextEnabled, nextModels, nextEndpoint) => {
        setState('保存中…')
        try {
          const body = { enabled: nextEnabled, models: nextModels }
          if (nextEndpoint !== '') body.endpoint = nextEndpoint
          await call('/phone/settings', { method: 'POST', body: { multistep: body } })
          setState('已保存 ✓ 下一次工具可用性检查即生效（不必重启）')
        } catch (e) {
          setState('保存失败：' + String(e && e.message))
        }
      }

      const toggle = () => {
        const next = !enabled
        setEnabled(next)
        save(next, models, endpoint)
      }
      const add = () => {
        const id = draft.trim()
        if (!id || models.includes(id)) return
        const next = models.concat([id])
        setModels(next)
        setDraft('')
        save(enabled, next, endpoint)
      }
      const remove = (id) => {
        const next = models.filter((m) => m !== id)
        setModels(next)
        save(enabled, next, endpoint)
      }
      const saveEndpoint = () => {
        const ep = endpointDraft.trim()
        setEndpoint(ep)
        save(enabled, models, ep)
      }

      return h('div', { className: 'dshms-wrap' }, [
        h(Styles, { key: 's' }),
        h('div', { key: 't' }, '多步独立调用（按模型）'),
        h('div', { key: 'd', className: 'dshms-muted' },
          '开启后，只有下面列出的模型会多出 plan_run 工具；清单留空＝所有模型都可多步。默认关闭，同一提供商的其他模型不受影响。'),

        h('div', { key: 'h1' }, '① 总开关'),
        h('div', { key: 'r', className: 'dshms-row' }, [
          h('button', { key: 'b', className: 'dshms-btn', onClick: toggle }, enabled ? '已开启（点此关闭）' : '已关闭（点此开启）'),
        ]),

        h('div', { key: 'h2' }, '② 参与的模型（清单）'),
        h('div', { key: 'm', className: 'dshms-row' }, [
          h('input', {
            key: 'i', className: 'dshms-input', value: draft,
            placeholder: '模型 id，例如 deepseek-chat',
            onChange: (e) => setDraft(e.target.value),
          }),
          h('button', { key: 'a', className: 'dshms-btn', onClick: add }, '加入清单'),
        ]),
        models.length === 0
          ? h('div', { key: 'n', className: 'dshms-muted' }, '（清单为空：所有模型都可多步，但仍需上面处于「已开启」）')
          : h('ul', { key: 'l' }, models.map((m) => h('li', { key: m }, [
              m + '  ',
              h('button', { key: 'x', className: 'dshms-btn', onClick: () => remove(m) }, '移除'),
            ]))),

        h('div', { key: 'h3' }, '③ 服务端点'),
        h('div', { key: 'e', className: 'dshms-row' }, [
          h('input', {
            key: 'ei', className: 'dshms-input', value: endpointDraft,
            placeholder: '例如 http://127.0.0.1:PORT/plan（默认值见下方状态）',
            onChange: (ev) => setEndpointDraft(ev.target.value),
          }),
          h('button', { key: 'eb', className: 'dshms-btn', onClick: saveEndpoint }, '保存端点'),
        ]),
        h('div', { key: 'en', className: 'dshms-muted' },
          '当前端点：' + (endpoint || '（未设置，用出厂默认）') + '｜MCP 服务这一层会另外迭代，这里先把结构留好。'),

        h('div', { key: 'h4' }, '④ 状态'),
        state ? h('div', { key: 'st', className: 'dshms-muted' }, state) : null,
      ])
    }

    const PIPELINE_NODES = [
      { id: 'understand', title: '① 理解与思考' },
      { id: 'plan', title: '② 计划' },
      { id: 'execute', title: '③ 多样化子执行' },
      { id: 'answer', title: '④ 回答' },
    ]
    function newCandidate() {
      return { id: 'c' + Math.random().toString(36).slice(2, 7), label: '', baseUrl: '', model: '', keyRef: '' }
    }
    function emptyPipeline() {
      const nodes = {}
      for (const n of PIPELINE_NODES) nodes[n.id] = { enabled: true, candidates: [], selected: '', admission: {}, confirmed: false, prompt: '' }
      return { nodes, limits: { timeoutMs: 120000, retries: 1 } }
    }
    function badgeOf(a) {
      if (!a) return '未测试'
      if (a.error) return '失败：' + String(a.error).slice(0, 40)
      if (a.nativeTools) return '原生工具'
      if (a.xmlTools) return 'XML 工具（需解析）'
      if (a.textOnly) return '纯文本'
      return '未判定'
    }
    function PipelineSection() {
      const [pipeline, setPipeline] = React.useState(null)
      const [msg, setMsg] = React.useState('')
      const [testing, setTesting] = React.useState('')
      React.useEffect(() => {
        call('/phone/settings').then((s) => {
          const p = s && s.pipeline && s.pipeline.nodes ? s.pipeline : emptyPipeline()
          setPipeline(JSON.parse(JSON.stringify(p)))
        }).catch((e) => setMsg(String(e && e.message)))
      }, [])
      if (!pipeline) return h('div', { className: 'dshms-wrap' }, [h(Styles, { key: 's' }), h('div', { key: 'l' }, '正在读取编排配置…'), msg ? h('div', { key: 'e', className: 'dshms-err' }, msg) : null])
      const save = async (next) => {
        setPipeline(next)
        try {
          await call('/phone/settings', { method: 'POST', body: { pipeline: next } })
          setMsg('已保存（' + new Date().toLocaleTimeString() + '）')
        } catch (e) { setMsg(String(e && e.message)) }
      }
      const updateNode = (id, patch) => {
        const node = { ...pipeline.nodes[id], ...patch, confirmed: false, confirmedAt: null }
        save({ ...pipeline, nodes: { ...pipeline.nodes, [id]: node } })
      }
      const updateCandidate = (id, cid, patch) => {
        const node = pipeline.nodes[id]
        updateNode(id, { candidates: node.candidates.map((c) => (c.id === cid ? { ...c, ...patch } : c)) })
      }
      const test = async (id, c) => {
        if (!c.baseUrl || !c.model) { setMsg('先填 baseUrl 和模型名'); return }
        setTesting(id + ':' + c.id)
        try {
          const r = await call('/phone/model-test', { method: 'POST', body: { baseUrl: c.baseUrl, model: c.model, keyRef: c.keyRef } })
          const node = { ...pipeline.nodes[id], admission: { ...(pipeline.nodes[id].admission || {}), [c.id]: r }, selected: pipeline.nodes[id].selected || c.id, confirmed: false }
          await save({ ...pipeline, nodes: { ...pipeline.nodes, [id]: node } })
          setMsg(badgeOf(r))
        } catch (e) { setMsg(String(e && e.message)) } finally { setTesting('') }
      }
      const cards = PIPELINE_NODES.map((def) => {
        const node = pipeline.nodes[def.id] || emptyPipeline().nodes[def.id]
        const adm = node.admission || {}
        const selAdm = node.selected ? adm[node.selected] : null
        const rows = node.candidates.map((c) => {
          const a = adm[c.id]
          return h('div', { key: c.id, className: 'dshms-row' }, [
            h('input', { key: 'l', className: 'dshms-input', defaultValue: c.label, placeholder: '名称', onBlur: (e) => updateCandidate(def.id, c.id, { label: e.target.value }) }),
            h('input', { key: 'b', className: 'dshms-input', defaultValue: c.baseUrl, placeholder: 'baseUrl（OpenAI 兼容）', onBlur: (e) => updateCandidate(def.id, c.id, { baseUrl: e.target.value }) }),
            h('input', { key: 'm', className: 'dshms-input', defaultValue: c.model, placeholder: '模型 id', onBlur: (e) => updateCandidate(def.id, c.id, { model: e.target.value }) }),
            h('input', { key: 'k', className: 'dshms-input', defaultValue: c.keyRef, placeholder: 'keyRef（环境变量名）', onBlur: (e) => updateCandidate(def.id, c.id, { keyRef: e.target.value }) }),
            h('button', { key: 't', className: 'dshms-btn', disabled: testing === def.id + ':' + c.id, onClick: () => test(def.id, c) }, testing === def.id + ':' + c.id ? '测试中…' : '测试'),
            h('span', { key: 's', className: 'dshms-muted' }, badgeOf(a)),
            h('button', { key: 'x', className: 'dshms-btn', onClick: () => updateNode(def.id, { candidates: node.candidates.filter((x) => x.id !== c.id) }) }, '移除'),
          ])
        })
        return h('div', { key: def.id, className: 'dshms-card' }, [
          h('div', { key: 'h', className: 'dshms-row' }, [
            h('strong', { key: 't' }, def.title),
            h('label', { key: 'e' }, [h('input', { type: 'checkbox', checked: node.enabled !== false, onChange: (e) => updateNode(def.id, { enabled: e.target.checked }) }), ' 启用']),
            h('span', { key: 'c', className: node.confirmed ? 'dshms-muted' : 'dshms-err' }, node.confirmed ? '已确认' : '未确认（pipeline 不会运行）'),
          ]),
          ...rows,
          h('div', { key: 'a', className: 'dshms-row' }, [
            h('button', { key: 'add', className: 'dshms-btn', onClick: () => updateNode(def.id, { candidates: node.candidates.concat([newCandidate()]) }) }, '加候选'),
            h('button', {
              key: 'sel', className: 'dshms-btn',
              disabled: !node.candidates.some((c) => c.id === node.selected),
              onClick: () => {
                if (node.selected && adm[node.selected] && adm[node.selected].ok) {
                  const c = { ...node, confirmed: true, confirmedAt: Date.now() }
                  save({ ...pipeline, nodes: { ...pipeline.nodes, [def.id]: c } })
                } else setMsg('先测试选中的候选，再确认')
              },
            }, '确认此节点'),
          ]),
          h('textarea', { key: 'p', className: 'dshms-input', rows: 2, defaultValue: node.prompt, placeholder: '该节点的提示词（可改）', onBlur: (e) => updateNode(def.id, { prompt: e.target.value }) }),
        ])
      })
      return h('div', { className: 'dshms-wrap' }, [
        h(Styles, { key: 's' }),
        h('div', { key: 't' }, '模型编排（四节点）'),
        h('div', { key: 'd', className: 'dshms-muted' }, '每个节点都要先测试准入、再确认；少一步整条 pipeline 不运行。测试只预填建议，所有字段都能改。'),
        msg ? h('div', { key: 'm', className: 'dshms-muted' }, msg) : null,
        ...cards,
      ])
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        // Two seats, both driving real behaviour: the shell page, and the per-model multi-step switch in the model
        // settings area. The role-to-model table that used to occupy the second seat was removed because nothing
        // consumed it; this one is consumed by @local/dsh-plan.
        ctx.slots.inject('settings.section', () => {
          const a = ctx.slots.register({
            name: 'settings.section', id: 'mobile-shell', order: 60,
          }, MobileShellPage)
          const b = ctx.slots.register({
            name: 'settings.section', id: 'mobile-pipeline', order: 61,
          }, PipelineSection)
          return () => { try { a() } catch { /* unloading must not throw */ } try { b() } catch { /* same */ } }
        })
        ctx.slots.inject('settings.models.footer', () => ctx.slots.register({
          name: 'settings.models.footer', id: 'mobile-multistep', order: 20,
        }, MultistepBlock))
      },
    }
  },
})
