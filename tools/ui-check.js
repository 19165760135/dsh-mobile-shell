(() => {
  window.__uiCheck = 'pending'
  const labels = ['插件', '自动化任务', '设置', '全局面板']

  const buttonByLabel = (label) =>
    [...document.querySelectorAll('button')].find(
      (x) => (x.getAttribute('aria-label') || '') === label || (x.textContent || '').trim() === label,
    )

  ;(async () => {
    const panels = []
    for (const label of labels) {
      const b = buttonByLabel(label)
      if (!b) {
        panels.push({ label, state: 'missing' })
        continue
      }
      b.click()
      await new Promise((r) => setTimeout(r, 900))
      const txt = document.body.innerText || ''
      panels.push({
        label,
        state: txt.length > 80 ? 'rendered' : 'empty',
        chars: txt.length,
        error: /加载失败|无法加载|404|not found/i.test(txt.slice(-3000)),
      })
      const close = [...document.querySelectorAll('button')].find(
        (x) => (x.getAttribute('aria-label') || '') === '关闭' || (x.textContent || '').trim() === '关闭',
      )
      if (close) close.click()
      await new Promise((r) => setTimeout(r, 400))
    }

    let sections = []
    const settings = buttonByLabel('设置')
    if (settings) {
      settings.click()
      await new Promise((r) => setTimeout(r, 900))
      sections = [...document.querySelectorAll('[class*="_section"]')].map((el) => {
        const title = el.querySelector('[class*="_title"]')
        return {
          title: (title ? title.textContent : '').trim().slice(0, 40),
          chars: (el.textContent || '').trim().length,
        }
      })
      const close = [...document.querySelectorAll('button')].find(
        (x) => (x.getAttribute('aria-label') || '') === '关闭' || (x.textContent || '').trim() === '关闭',
      )
      if (close) close.click()
    }

    window.__uiCheck = JSON.stringify({ panels, sections })
  })()
  return 'started'
})()
