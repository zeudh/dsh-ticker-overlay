// dsh-ticker-bridge —— 服务端（node 侧）插件
// 作用：每 600ms 去字幕条的本地桥接取一条命令，用 DSH 自己的 agent 服务
//      把消息塞进指定会话，或把当前轮停掉。
// 依赖的服务：ctx.agents（get 拿活着的 agent；followup 入队并唤醒；cancel 停轮）
//             ctx.webServer（给侧栏面板用的开关接口）

import { randomUUID } from 'node:crypto'
import { spawn } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'

export const name = 'dsh-ticker-bridge'
export const inject = ['agents', 'webServer']

// 字幕条文件都在这一个目录里（另有 启动字幕条.cmd 和 ticker.log）
const TICKER_DIR = path.join(homedir(), '.dsh', 'ticker-overlay')
const PORT_FILE = path.join(TICKER_DIR, 'ticker', 'port.txt')
const ELECTRON = path.join(homedir(), '.dsh', 'dsh-orb', 'electron-runtime', 'electron.exe')

const PORT_MIN = 7788
const PORT_MAX = 7807
const POLL_MS = 600
const SLOW_POLL_MS = 2000 // 连着连不上就放缓，别空转
const MAX_RETRY = 40
const SCAN_TIMEOUT_MS = 150 // 每个端口最多等这么久
const SCAN_COOLDOWN_MS = 3000 // 出故障时才扫，最多 3 秒一次

let spawned = null
// 认准了就一直用这个端口，不再读文件、不再扫。只有连不上才作废重认。
let cachedPort = 0
let lastScan = 0
let scanning = false

let after = 0
let announced = false
let idleFails = 0
const retries = new Map() // id -> { cmd, tries }

function readPortFile () {
  try {
    const p = Number(String(readFileSync(PORT_FILE, 'utf8')).trim())
    if (p > 0 && p < 65536) return p
  } catch (error) {
    // 字幕条还没起过，按默认口试
  }
  return PORT_MIN
}

// 轻量身份探针：只认回 app==='dsh-ticker' 的。
// 光看「连上了」不够 —— 那可能是别人家的服务，命令会喂错地方。
async function probe (port) {
  try {
    const res = await fetch('http://127.0.0.1:' + port + '/ping', { signal: AbortSignal.timeout(SCAN_TIMEOUT_MS) })
    if (!res.ok) return false
    const info = await res.json()
    return Boolean(info && info.app === 'dsh-ticker')
  } catch (error) {
    return false
  }
}

// 并发探一圈：没人监听的端口会立刻 ECONNREFUSED，几毫秒就回来了。
// 只在 port.txt 那个口不应答时才走到这里，且被 SCAN_COOLDOWN_MS 卡住 ——
// 正常工作时一次都不会发生，所以性能开销是零。
async function scan () {
  const ports = []
  for (let p = PORT_MIN; p <= PORT_MAX; p++) ports.push(p)
  const hits = await Promise.all(ports.map((p) => probe(p).then((ok) => (ok ? p : 0))))
  const found = hits.filter(Boolean)
  return found.length ? found[0] : 0
}

async function bridgePort () {
  if (cachedPort) return cachedPort
  const fromFile = readPortFile()
  if (await probe(fromFile)) {
    cachedPort = fromFile
    return cachedPort
  }
  if (!scanning && Date.now() - lastScan > SCAN_COOLDOWN_MS) {
    scanning = true
    lastScan = Date.now()
    let hit = 0
    try {
      hit = await scan()
    } finally {
      scanning = false
    }
    if (hit) {
      cachedPort = hit
      console.log('[ticker-bridge] port.txt 里的口不对，扫到真端口 ' + hit)
      return cachedPort
    }
  }
  return fromFile
}

async function bridgeAlive () {
  const port = await bridgePort()
  const ok = await probe(port)
  if (!ok) cachedPort = 0
  return ok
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

async function post (pathname, body) {
  try {
    const port = await bridgePort()
    await fetch('http://127.0.0.1:' + port + pathname, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(3000)
    })
  } catch (error) {
    // 字幕条没开就别说废话
  }
}

function liveAgent (ctx, sessionId) {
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

async function run (ctx, cmd) {
  const agent = liveAgent(ctx, cmd.sessionId)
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

async function drain (ctx) {
  for (const [id, item] of retries) {
    const r = await run(ctx, item.cmd)
    if (r.ok) {
      retries.delete(id)
      await post('/result', { id, ...r })
    } else if (++item.tries >= MAX_RETRY) {
      retries.delete(id)
      await post('/result', { id, ...r })
    }
  }
}

async function tick (ctx) {
  const port = await bridgePort()
  const res = await fetch('http://127.0.0.1:' + port + '/next?after=' + after, { signal: AbortSignal.timeout(2500) })
  const data = await res.json()
  if (!announced) {
    announced = true
    const list = ctx.agents && ctx.agents.list ? ctx.agents.list().map((a) => a.id) : []
    await post('/hello', { client: 'dsh-ticker-bridge', sessions: list })
    console.log('[ticker-bridge] 已连上 127.0.0.1:' + port + '，活会话数 ' + list.length)
  }
  for (const cmd of data.commands || []) {
    if (typeof cmd.id === 'number' && cmd.id > after) after = cmd.id
    if (retries.has(cmd.id)) continue
    const r = await run(ctx, cmd)
    if (r.ok) await post('/result', { id: cmd.id, ...r })
    else retries.set(cmd.id, { cmd, tries: 1 })
  }
  if (retries.size) await drain(ctx)
}

async function loop () {
  // ctx 每次都从 globalThis 取最新的：插件热重载换了 ctx，轮询也不中断
  const ctx = globalThis.__tickerBridgeCtx
  if (!ctx) return
  try {
    await tick(ctx)
    idleFails = 0
  } catch (error) {
    // 字幕条关了 / 端口还没起：保持安静，放缓节奏，等它回来
    idleFails += 1
    cachedPort = 0
    announced = false
  }
  const delay = idleFails > 5 ? SLOW_POLL_MS : POLL_MS
  const t = setTimeout(loop, delay)
  if (t.unref) t.unref()
}

export function apply (ctx) {
  // —— 给侧栏面板用的控制接口（网页那一半在 client/client.js）——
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
        cachedPort = 0
        send(res, { ok: true, running: true })
        return undefined
      }
    }), 'ticker: 启动')
    ctx.effect(() => ctx.webServer.register({
      kind: 'exact',
      path: '/ticker/api/stop',
      handler: async (req, res) => {
        const port = await bridgePort()
        try {
          await fetch('http://127.0.0.1:' + port + '/quit', { method: 'POST', signal: AbortSignal.timeout(1200) })
        } catch (error) {
          // 已经关了
        }
        try {
          if (spawned && spawned.pid) process.kill(spawned.pid)
        } catch (error) {
          // 同上
        }
        spawned = null
        cachedPort = 0
        send(res, { ok: true, running: false })
        return undefined
      }
    }), 'ticker: 关闭')
  }

  // 轮询只起一份，而且不挂在 ctx 的清理钩子上：
  // 插件热重载会 dispose 上一次的 effect，以前那样一清就把定时器清死，
  // 之后 apply 又被守卫挡住不再重建 —— 表现就是发送/停止全哑掉。
  globalThis.__tickerBridgeCtx = ctx
  if (!globalThis.__tickerBridgeStarted) {
    globalThis.__tickerBridgeStarted = true
    const t = setTimeout(loop, 50)
    if (t.unref) t.unref()
    console.log('[ticker-bridge] 已启动，轮询 ' + PORT_MIN + '–' + PORT_MAX)
  } else {
    console.log('[ticker-bridge] 已有一份在轮询，只更新 ctx')
  }
}
