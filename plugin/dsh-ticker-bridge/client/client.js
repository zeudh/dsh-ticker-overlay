// dsh-ticker-bridge 的网页半边：侧边栏一个「字幕条」入口 + 面板（打开/关闭/状态）。
// 写法照抄 DSH 官方插件（Aurabot 同类）：window.__ModuleLoader__.load + require('react')。
window.__ModuleLoader__.load({
  id: 'dsh-ticker-bridge',
  factory: (require) => {
    const React = require('react')
    const h = React.createElement
    const inject = ['slots']
    const PANEL_ID = 'ticker'
    const API = '/ticker/api'

    function TickerIcon () {
      return h('svg', { width: 16, height: 16, viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': true },
        h('rect', { x: 1, y: 5, width: 14, height: 6, rx: 3, stroke: 'currentColor', strokeWidth: 1.4 }),
        h('circle', { cx: 4.5, cy: 8, r: 1, fill: 'currentColor' }),
        h('rect', { x: 6.5, y: 7.2, width: 6, height: 1.6, rx: 0.8, fill: 'currentColor' }))
    }

    function useTicker () {
      const [state, setState] = React.useState({ running: null, dir: '', err: '' })
      const [busy, setBusy] = React.useState(false)
      const refresh = React.useCallback(async () => {
        try {
          const res = await fetch(API + '/status', { cache: 'no-store' })
          const j = await res.json()
          setState({ running: !!j.running, dir: j.dir || '', err: '' })
        } catch (error) {
          setState({ running: false, dir: '', err: '连不上 DSH 服务端：' + String(error && error.message ? error.message : error) })
        }
      }, [])
      React.useEffect(() => {
        refresh()
        const timer = setInterval(refresh, 5000)
        return () => clearInterval(timer)
      }, [refresh])
      const act = React.useCallback(async (path) => {
        setBusy(true)
        try {
          const res = await fetch(API + path, { method: 'POST' })
          const j = await res.json()
          if (j && j.error) setState((s) => ({ ...s, err: j.error }))
          else setState((s) => ({ ...s, err: j.note || '' }))
          await refresh()
        } catch (error) {
          setState((s) => ({ ...s, err: String(error && error.message ? error.message : error) }))
        } finally {
          setBusy(false)
        }
      }, [refresh])
      return { state, busy, act }
    }

    const box = { padding: '18px 20px', maxWidth: 560, fontSize: 13, lineHeight: 1.7 }
    const btn = (on) => ({
      padding: '7px 16px', borderRadius: 8, fontSize: 13, cursor: on ? 'pointer' : 'default',
      border: '1px solid var(--dsw-alias-border-secondary, rgba(128,128,128,.35))',
      background: 'var(--dsw-alias-bg-elevated, rgba(128,128,128,.08))',
      color: 'var(--dsw-alias-label-primary, inherit)', opacity: on ? 1 : 0.5
    })
    const dim = { color: 'var(--dsw-alias-label-tertiary, #888)', fontSize: 12 }

    function TickerPage () {
      const { state, busy, act } = useTicker()
      const running = state.running === true
      return h('div', { style: box },
        h('div', { style: { fontSize: 15, fontWeight: 600, marginBottom: 10 } }, '屏幕顶部字幕条'),
        h('div', { style: { display: 'flex', alignItems: 'center', gap: 10, marginBottom: 14 } },
          h('span', {
            style: {
              width: 8, height: 8, borderRadius: '50%',
              background: state.running === null ? '#999' : running ? '#39c07a' : '#888'
            }
          }),
          h('span', null, state.running === null ? '正在查状态…' : running ? '运行中' : '没在跑'),
          h('span', { style: { flex: 1 } }),
          h('button', { style: btn(!busy && !running), disabled: busy || running, onClick: () => act('/start') }, '打开字幕条'),
          h('button', { style: btn(!busy && running), disabled: busy || !running, onClick: () => act('/stop') }, '关闭')),
        state.err ? h('div', { style: { ...dim, color: '#f5a524', marginBottom: 10 } }, state.err) : null,
        h('div', { style: dim, marginBottom: 4 }, '文件位置：' + (state.dir || '~/.dsh/ticker-overlay')),
        h('div', { style: { height: 12 } }),
        h('div', null, '用法：'),
        h('ul', { style: { margin: '6px 0 0 18px', padding: 0 } },
          h('li', null, '平时整条鼠标穿透，不挡任何点击。'),
          h('li', null, '点条右上角那个小锁，取消穿透：这条就能拖动、拉宽高、滚轮翻历史。'),
          h('li', null, '条最下面的输入框直接打字回车，就发到这个会话里。'),
          h('li', null, '■ 是停止按钮，能掐掉正在跑的那一轮。'),
          h('li', null, '上行灰字是过程（调了什么工具），下行白字是我的正文。'),
          h('li', null, '右上角有 token 用量；上下文占用超过 80% 会变黄，95% 变红。')))
    }

    function apply (ctx) {
      const slots = ctx.get('slots')
      if (slots === undefined) return
      slots.inject('main', () => slots.register({ name: 'main', key: PANEL_ID }, TickerPage))
      slots.inject('sidebar.panellist', () => slots.register({ name: 'sidebar.panellist', id: PANEL_ID, order: 21, label: () => '字幕条' }, TickerIcon))
    }

    const module = { exports: {} }
    module.exports.apply = apply
    module.exports.inject = inject
    module.exports.TickerPage = TickerPage
    module.exports.TickerIcon = TickerIcon
    return module.exports
  }
})
