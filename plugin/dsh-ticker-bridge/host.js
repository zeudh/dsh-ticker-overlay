// dsh-ticker-bridge —— 服务端（node 侧）插件
// 作用：每 600ms 去字幕条的本地桥接（127.0.0.1:7788）取一条命令，
//      用 DSH 自己的 agent 服务把消息塞进指定会话，或把当前轮停掉。
// 依赖的服务：ctx.agents（get 拿活着的 agent；followup 入队并唤醒；cancel 停轮）

import { randomUUID } from 'node:crypto'
import { spawn } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'

export const name = 'dsh-ticker-bridge'
export const inject = ['agents', 'webServer']

const PORT_FILE = path.join(homedir(), '.dsh', 'ticker-overlay', 'ticker', 'port.txt')
// 端口由字幕条自己选（7788 被占会往上挪），它写在 port.txt 里，这里每次读一下
function bridgeBase () {
  let port = 7788
  try {
    const p = Number(String(readFileSync(PORT_FILE, 'utf8')).trim())
    if (p > 0 && p < 65536) port = p
  } catch (error) {
    // 字幕条还没起过，先用默认端口
  }
  return 'http://127.0.0.1:' + port
}
const POLL_MS = 600
const MAX_RETRY = 40

// 字幕条文件都在这一个目录里（另有 启动字幕条.cmd 和 ticker.log）
const TICKER_DIR = path.join(homedir(), '.dsh', 'ticker-overlay')
const ELECTRON = path.join(homedir(), '.dsh', 'dsh-orb', 'electron-runtime', 'electron.exe')
let spawned = null

async function bridgeAlive () {
  try {
    const res = await fetch(bridgeBase() + '/next?after=0', { signal: AbortSignal.timeout(600) })
    return res.ok
  } catch (error) {
    return false
  }
}

function deepFreeze (value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value)
    for (const key of Object.keys(value)) deepFreeze(value[key])
  }
  return value
}

// 与 @deepseek-ai/dsh-llm 的 createUserMessage 同形：{id, role, content, source}
function userMessage (text, rpcId) {
  return deepFreeze({
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text: String(text) }],
    source: { kind: 'user', rpcId }
  })
}

export function apply (ctx) {
  // —— 给侧栏面板用的控制接口（网页那一半在 client/client.js）——
  // 面板里点「打开/关闭字幕条」就是打这三个接口。
  if (ctx.webServer && ctx.webServer.register) {
    const send = (res, obj) => {
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
      res.end(JSON.stringify(obj))
    }
    ctx.effect(() => ctx.webServer.register({
      kind: 'exact',
      path: '/ticker/api/status',
      handler: async (req, res) => send(res, { ok: true, running: await bridgeAlive(), dir: TICKER_DIR })
    }), 'ticker: 状态')
    ctx.effect(() => ctx.webServer.register({
      kind: 'exact',
      path: '/ticker/api/start',
      handler: async (req, res) => {
        if (await bridgeAlive()) return send(res, { ok: true, running: true, note: '本来就在跑' })
        if (!existsSync(ELECTRON)) return send(res, { ok: false, error: '找不到 Electron 运行时：' + ELECTRON })
        const env = { ...process.env }
        delete env.ELECTRON_RUN_AS_NODE // 不清掉的话 electron 会当纯 node 跑
        try {
          spawned = spawn(ELECTRON, [path.join(TICKER_DIR, 'ticker')], { detached: true, stdio: 'ignore', env })
          spawned.unref()
        } catch (error) {
          return send(res, { ok: false, error: String(error && error.message ? error.message : error) })
        }
        send(res, { ok: true, running: true })
        return undefined
      }
    }), 'ticker: 启动')
    ctx.effect(() => ctx.webServer.register({
      kind: 'exact',
      path: '/ticker/api/stop',
      handler: async (req, res) => {
        try {
          await fetch(bridgeBase() + '/quit', { method: 'POST', signal: AbortSignal.timeout(1200) })
        } catch (error) {
          // 已经关了
        }
        try {
          if (spawned && spawned.pid) process.kill(spawned.pid)
        } catch (error) {
          // 同上
        }
        spawned = null
        send(res, { ok: true, running: false })
        return undefined
      }
    }), 'ticker: 关闭')
  }

  // 防御：万一被挂载两次（依赖自动挂载 + patch 插入），只让一份轮询跑起来
  if (globalThis.__tickerBridgeStarted) {
    console.log('[ticker-bridge] 已有实例在跑，跳过重复挂载')
    return
  }
  globalThis.__tickerBridgeStarted = true

  let after = 0
  let closed = false
  let announced = false
  const retries = new Map() // id -> { cmd, tries }
  const log = (...a) => console.log('[ticker-bridge]', ...a)

  async function post (path, body) {
    try {
      await fetch(bridgeBase() + path, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(3000)
      })
    } catch (error) {
      // 字幕条没开就别说废话
    }
  }

  function liveAgent (sessionId) {
    const agents = ctx.agents
    if (!agents) return undefined
    const list = agents.list ? agents.list() : []
    if (!sessionId) return list.length === 1 ? list[0] : undefined
    if (agents.get) {
      const direct = agents.get(sessionId)
      if (direct) return direct
    }
    // DSH 的 agent id 带 "session-" 前缀，字幕条用的会话 id 不带，两边对一下
    const bare = String(sessionId).replace(/^session-/, '')
    return list.find((a) => {
      const id = String(a && a.id ? a.id : '')
      return id === bare || id === 'session-' + bare || id.endsWith(bare)
    })
  }

  async function run (cmd) {
    const agent = liveAgent(cmd.sessionId)
    if (!agent) {
      return { ok: false, error: '会话还没在 DSH 里打开（冷会话），先把那个会话点开或发一句再试' }
    }
    if (cmd.kind === 'stop') {
      agent.cancel({ kind: 'user' }, { keepInbox: true })
      return { ok: true, note: '已请求停止' }
    }
    agent.followup(userMessage(cmd.text, cmd.id ? 'ticker-' + cmd.id : randomUUID()))
    return { ok: true, sessionId: agent.id }
  }

  async function drain () {
    for (const [id, item] of retries) {
      const r = await run(item.cmd)
      if (r.ok) {
        retries.delete(id)
        await post('/result', { id, ...r })
      } else if (++item.tries >= MAX_RETRY) {
        retries.delete(id)
        await post('/result', { id, ...r })
      }
    }
  }

  async function tick () {
    if (closed) return
    try {
      const res = await fetch(`${bridgeBase()}/next?after=${after}`, { signal: AbortSignal.timeout(2500) })
      const data = await res.json()
      if (!announced) {
        announced = true
        const list = ctx.agents && ctx.agents.list ? ctx.agents.list().map((a) => a.id) : []
        await post('/hello', { client: 'dsh-ticker-bridge', sessions: list })
        log('bridge 已连上，活会话数 ' + list.length)
      }
      for (const cmd of data.commands || []) {
        if (typeof cmd.id === 'number' && cmd.id > after) after = cmd.id
        if (retries.has(cmd.id)) continue
        const r = await run(cmd)
        if (r.ok) await post('/result', { id: cmd.id, ...r })
        else retries.set(cmd.id, { cmd, tries: 1 })
      }
      if (retries.size) await drain()
    } catch (error) {
      // 字幕条关了或端口还没起：保持安静，下一轮继续试；等它回来再报一次到
      announced = false
    }
  }

  const timer = setInterval(tick, POLL_MS)
  if (timer.unref) timer.unref()

  ctx.effect(() => () => {
    closed = true
    clearInterval(timer)
  }, 'ticker-bridge.poll')

  log('已启动，轮询 ' + bridgeBase())
}

