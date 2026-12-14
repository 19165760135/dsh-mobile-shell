/** @local/dsh-persona -- client half: the role card page.
 *
 *  Registered into settings.section, the same seat the phone-shell page uses, because both are settings for this
 *  particular deployment. The card itself lives on the shell (files/usr/mobile-settings.json under `persona`),
 *  reached over the same loopback bridge as everything else -- one value, whichever surface edits it.
 *
 *  The page says what it did in words: a save that fails must not look like a save that worked.
 */
window.__ModuleLoader__.load({
  id: '@local/dsh-persona',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    // Where the phone bridge is. The shell injects the real address; measured on the device, the bridge can land on
    // an OS-chosen port when 8798 is taken, and caching the fallback at module load meant this page went dead in the
    // same situation the shell had to move. Read it on every call so a later injection still counts.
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
        '.dshp-wrap{display:flex;flex-direction:column;gap:12px;font-size:14px}',
        '.dshp-row{display:flex;gap:10px;align-items:center;flex-wrap:wrap}',
        '.dshp-btn{padding:6px 12px;border-radius:6px;border:1px solid currentColor;background:transparent;color:inherit;cursor:pointer;font:inherit}',
        '.dshp-muted{opacity:.72}',
        '.dshp-input,.dshp-area{width:100%;padding:6px 8px;border-radius:6px;border:1px solid currentColor;background:transparent;color:inherit;font:inherit}',
        '.dshp-area{min-height:9em;resize:vertical}',
        '.dshp-err{white-space:pre-wrap}',
      ].join(''))
    }

    function PersonaPage() {
      const [name, setName] = React.useState('')
      const [body, setBody] = React.useState('')
      const [tier, setTier] = React.useState('standard')
      const [modelKey, setModelKey] = React.useState('')
      const [models, setModels] = React.useState({})
      const [def, setDef] = React.useState({ name: '', text: '', tier: 'standard' })
      const [note, setNote] = React.useState('')
      const [busy, setBusy] = React.useState(false)

      const applyCard = (key, all, fallback) => {
        const card = key && all[key] ? all[key] : fallback
        setName(typeof card.name === 'string' ? card.name : '')
        setBody(typeof card.text === 'string' ? card.text : '')
        setTier(typeof card.tier === 'string' && card.tier ? card.tier : 'standard')
      }

      const load = React.useCallback(async () => {
        setNote('读取中…')
        try {
          const s = await call('/phone/settings')
          const card = (s && s.persona) || {}
          const all = card.models && typeof card.models === 'object' ? card.models : {}
          const fallback = {
            name: typeof card.name === 'string' ? card.name : '',
            text: typeof card.text === 'string' ? card.text : '',
            tier: typeof card.tier === 'string' && card.tier ? card.tier : 'standard',
          }
          const keys = Object.keys(all)
          const key = keys.length ? keys[0] : ''
          setModels(all)
          setDef(fallback)
          setModelKey(key)
          applyCard(key, all, fallback)
          setNote(keys.length ? '已读取，共 ' + keys.length + ' 个按模型的卡。' : '已读取默认卡；还没有按模型的卡。')
        } catch (e) {
          setNote(String(e && e.message) + '（在电脑上打开时这是正常的：那边没有手机外壳。）')
        }
      }, [])
      React.useEffect(() => { load() }, [load])

      const pickModel = (key) => {
        setModelKey(key)
        applyCard(key.trim(), models, def)
      }

      const save = async () => {
        setBusy(true)
        setNote('保存中…')
        try {
          const key = modelKey.trim()
          const nextModels = { ...models }
          if (key) nextModels[key] = { name, text: body, tier }
          const persona = {
            name: def.name, text: def.text, tier: def.tier, models: nextModels,
          }
          const out = await call('/phone/settings', { method: 'POST', body: { persona } })
          const saved = (out && out.persona) || {}
          setModels(nextModels)
          setNote(key
            ? '已保存模型 ' + key + ' 的卡：' + (name || '(无名)') + ' · ' + String(body.length) + ' 字'
            : '已保存默认卡：' + (saved.name || '(无名)') + ' · ' + String((saved.text || '').length) + ' 字')
        } catch (e) {
          setNote('保存失败：' + String(e && e.message))
        } finally {
          setBusy(false)
        }
      }

      const modelOptions = Object.keys(models)

      return h('div', { className: 'dshp-wrap' }, [
        h(Styles, { key: 's' }),
        h('div', { key: 'd', className: 'dshp-muted' }, '角色卡按模型分开保存：不同模型对同一段提示词的反应不同。当前会话用哪个模型，就注入那张模型卡；没配的模型用默认卡。'),
        h('div', { key: 'm', className: 'dshp-row' }, [
          h('span', { key: 'ml', className: 'dshp-muted' }, '模型（provider/model）：'),
          h('input', {
            key: 'mi', className: 'dshp-input', value: modelKey,
            placeholder: '例如 deepseek-official/deepseek-v4.1-flash；留空编辑默认卡',
            onChange: (e) => pickModel(e.target.value),
          }),
        ]),
        modelOptions.length ? h('div', { key: 'mo', className: 'dshp-row' }, [
          h('span', { key: 'mol', className: 'dshp-muted' }, '已有：'),
          ...modelOptions.map((k) => h('button', {
            key: k, className: 'dshp-btn', disabled: busy, onClick: () => pickModel(k),
          }, k)),
        ]) : null,
        h('input', { key: 'n', className: 'dshp-input', value: name, placeholder: '卡片名字（例如 小肥鱼）', onChange: (e) => setName(e.target.value) }),
        h('textarea', { key: 't', className: 'dshp-area', value: body, placeholder: '人设正文：语气、边界、习惯……', onChange: (e) => setBody(e.target.value) }),
        h('div', { key: 'tr', className: 'dshp-row' }, [
          h('span', { key: 'l', className: 'dshp-muted' }, '思考分层：'),
          ...['fast', 'standard', 'deep'].map((k) => h('button', {
            key: k,
            className: 'dshp-btn',
            disabled: busy,
            'aria-pressed': tier === k,
            onClick: () => setTier(k),
          }, tier === k ? '● ' + (k === 'fast' ? '快速' : k === 'standard' ? '标准' : '深入') : k === 'fast' ? '快速' : k === 'standard' ? '标准' : '深入')),
        ]),
        h('div', { key: 'n2', className: 'dshp-muted' }, '模型栏留空＝编辑默认卡；填了模型就只改那张模型卡。保存后下一次装配生效。'),
        h('div', { key: 'r', className: 'dshp-row' }, [
          h('button', { key: 'b', className: 'dshp-btn', disabled: busy, onClick: save }, '保存到手机外壳'),
          h('button', { key: 'l2', className: 'dshp-btn', disabled: busy, onClick: load }, '重新读取'),
        ]),
        note ? h('div', { key: 'no', className: note.startsWith('保存失败') ? 'dshp-err' : 'dshp-muted' }, note) : null,
      ])
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        ctx.slots.inject('settings.section', () => ctx.slots.register({
          name: 'settings.section', id: 'persona', order: 70,
        }, PersonaPage))
      },
    }
  },
})
