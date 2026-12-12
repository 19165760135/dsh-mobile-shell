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
      const [note, setNote] = React.useState('')
      const [busy, setBusy] = React.useState(false)

      const load = React.useCallback(async () => {
        setNote('读取中…')
        try {
          const s = await call('/phone/settings')
          const card = (s && s.persona) || {}
          setName(typeof card.name === 'string' ? card.name : '')
          setBody(typeof card.text === 'string' ? card.text : '')
          setTier(typeof card.tier === 'string' && card.tier ? card.tier : 'standard')
          setNote('已从手机外壳读取。')
        } catch (e) {
          setNote(String(e && e.message) + '（在电脑上打开时这是正常的：那边没有手机外壳。）')
        }
      }, [])
      React.useEffect(() => { load() }, [load])

      const save = async () => {
        setBusy(true)
        setNote('保存中…')
        try {
          // The tier rides along: the shell replaces the whole persona record, so saving the card without it would
          // silently drop whatever tier was in force -- a save that quietly loses a setting is worse than a refusal.
          const out = await call('/phone/settings', { method: 'POST', body: { persona: { name, text: body, tier } } })
          const saved = (out && out.persona) || {}
          setNote('已保存到手机外壳：' + (saved.name || '(无名)') + ' · ' + String((saved.text || '').length) + ' 字 · 档位 ' + (saved.tier || tier))
        } catch (e) {
          setNote('保存失败：' + String(e && e.message))
        } finally {
          setBusy(false)
        }
      }

      return h('div', { className: 'dshp-wrap' }, [
        h(Styles, { key: 's' }),
        h('div', { key: 'd', className: 'dshp-muted' }, '角色卡存在手机外壳上，并注入到每个会话的提示词里；在这儿改，各处都跟着变。'),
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
        h('div', { key: 'n2', className: 'dshp-muted' }, '档位只影响提示词里那段工作方式，不改变模型本身；换档后下一次装配即生效。'),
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
