// DSH ticker overlay v1 (read-only). Transparent always-on-top strip at screen top.
const { app, BrowserWindow, ipcMain, screen } = require('electron');
const { spawn } = require('child_process');
const http = require('http');
const path = require('path');
const fs = require('fs');

const LOG = path.join(__dirname, '..', 'ticker.log');
const PORT_FILE = path.join(__dirname, 'port.txt');
// 只记错误。正常流程一律不写日志（不然文件会一直长）。
function logLine(s) {
  if (!/error|fail|EADDRINUSE|ECONNREFUSED|失败/i.test(String(s))) return;
  try {
    const st = fs.statSync(LOG);
    if (st.size > 256 * 1024) fs.renameSync(LOG, LOG + '.1'); // 只留一份旧的，别涨
  } catch {}
  try {
    fs.appendFileSync(LOG, new Date().toISOString() + ' ' + s + '\n');
  } catch {}
}

// Portable runtime: honour an explicit node binary when given, otherwise reuse
// this very Electron executable in "node mode" so the reader needs no extra runtime.
const NODE = process.env.DSH_TICKER_NODE || process.execPath;
const NODE_IS_ELECTRON = !process.env.DSH_TICKER_NODE;
const READER = path.join(__dirname, 'reader.mjs');

let win = null;
let reader = null;
let interactive = false;
let hoveringHit = false;
let currentSession = null;
const PIN_FILE = path.join(__dirname, 'pin.txt');

function readPin() {
  try {
    return String(fs.readFileSync(PIN_FILE, 'utf8')).trim();
  } catch {
    return '';
  }
}

function writePin(id) {
  try {
    if (id) fs.writeFileSync(PIN_FILE, String(id));
    else fs.rmSync(PIN_FILE, { force: true });
  } catch (e) {
    logLine('pin write failed ' + e.message);
  }
}

// ---- local bridge: the DSH client plugin polls this to pick up queued commands.
const BRIDGE_PORT = 7788;
let cmdSeq = 0;
const pending = [];

const submitTimers = new Map();
// 插件报上来的活会话 id（DSH 里带 session- 前缀，字幕条这边不带，要翻译一下）
let liveSessions = [];

function resolveSession(id) {
  if (!id) return null;
  const s = String(id);
  if (liveSessions.includes(s)) return s;
  const hit = liveSessions.find((x) => x === 'session-' + s || x.endsWith(s));
  return hit || s;
}

// 兜底：DSH 那边插件只在启动时报一次到。字幕条后重启的话，从日志里把上次报上来的会话名捞回来。
function seedSessionsFromLog() {
  try {
    const raw = fs.readFileSync(LOG, 'utf8');
    const lines = raw.split('\n');
    for (let i = lines.length - 1; i >= 0 && i > lines.length - 400; i--) {
      const line = lines[i];
      const at = line.indexOf('plugin hello ');
      if (at < 0) continue;
      const json = line.slice(at + 'plugin hello '.length).trim();
      const info = JSON.parse(json);
      if (info && Array.isArray(info.sessions) && info.sessions.length) {
        liveSessions = info.sessions.map(String);
        logLine('seeded sessions from log: ' + liveSessions.join(','));
        return;
      }
    }
  } catch {}
}

function pushCommand(cmd) {
  // 命令号必须单调递增（插件记着自己看到哪了），所以用时间戳，别用从 1 开始的计数
  cmdSeq = Math.max(cmdSeq + 1, Date.now());
  cmd.id = cmdSeq;
  cmd.sessionId = cmd.sessionId || resolveSession(currentSession) || null;
  cmd.time = Date.now();
  pending.push(cmd);
  logLine('cmd queued ' + JSON.stringify(cmd));
  return cmd;
}

function pruneCommands() {
  const now = Date.now();
  while (pending.length && now - pending[0].time > 90000) pending.shift();
  while (pending.length > 50) pending.shift();
}

function startBridge() {
  seedSessionsFromLog();
  const handler = (req, res) => {
    const cors = {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Headers': 'content-type',
      'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
      'Cache-Control': 'no-store',
    };
    if (req.method === 'OPTIONS') {
      res.writeHead(204, cors);
      res.end();
      return;
    }
    const url = new URL(req.url, 'http://127.0.0.1');
    if (url.pathname === '/quit') { // 侧栏「关闭字幕条」走这里
      res.writeHead(200, Object.assign({ 'content-type': 'application/json' }, cors));
      res.end('{"ok":true}');
      setTimeout(() => app.quit(), 120);
      return;
    }
    if (url.pathname === '/ping') { // 身份灯：DSH 那边扫端口时只认这个，比 /next 轻
      res.writeHead(200, Object.assign({ 'content-type': 'application/json' }, cors));
      res.end('{"app":"dsh-ticker","port":' + (bound || 0) + '}');
      return;
    }
    if (url.pathname === '/next') {
      pruneCommands();
      const after = Number(url.searchParams.get('after') || 0) || 0;
      const body = { app: 'dsh-ticker', commands: pending.filter((c) => c.id > after), session: currentSession };
      res.writeHead(200, Object.assign({ 'content-type': 'application/json' }, cors));
      res.end(JSON.stringify(body));
      return;
    }
    if (req.method === 'POST' && (url.pathname === '/result' || url.pathname === '/hello' || url.pathname === '/cmd')) {
      let raw = '';
      req.on('data', (c) => {
        raw += c;
        if (raw.length > 20000) req.destroy();
      });
      req.on('end', () => {
        let info = {};
        try {
          info = JSON.parse(raw || '{}');
        } catch {}
        if (url.pathname === '/hello') {
          logLine('plugin hello ' + raw.slice(0, 200));
          if (Array.isArray(info.sessions)) {
            liveSessions = info.sessions.map(String);
            logLine('live sessions: ' + liveSessions.join(','));
          }
          const ok = currentSession && resolveSession(currentSession) !== currentSession ? '桥接已连接（会话号已对上）' : '桥接已连接';
          sendToWindow({ kind: 'state', text: ok });
        } else if (url.pathname === '/cmd') {
          const kind = info.kind === 'stop' ? 'stop' : 'send';
          const cmd = pushCommand({ kind: kind, text: String(info.text || ''), mode: info.mode || 'queue' });
          res.writeHead(200, Object.assign({ 'content-type': 'application/json' }, cors));
          res.end(JSON.stringify({ queued: cmd }));
          return;
        } else {
          logLine('plugin result ' + raw.slice(0, 300));
          const timer = submitTimers.get(info.id);
          if (timer) {
            clearTimeout(timer);
            submitTimers.delete(info.id);
          }
          const text = info.ok ? '已送达 DSH' : '没送达：' + String(info.error || '未知错误').slice(0, 80);
          sendToWindow({ kind: 'state', text: text });
        }
        res.writeHead(200, cors);
        res.end('ok');
      });
      return;
    }
    res.writeHead(404, cors);
    res.end('no');
  };
  // 端口：优先钉住 7788，并且「绑成功了才写文件，写的是真实绑定的那个号」。
  // 原来的写法是撞一次就 port+=1 再 listen，而同一个错误会触发好几遍，
  // 几个 listen 排队后完成顺序还乱，结果文件里写的号 ≠ 真正在监听的号，
  // DSH 那边照着文件去敲，敲的是个没人住的房间 —— 发送/停止就全没反应。
  let bound = 0;
  let trying = false;
  let givenUp = false;

  function writePortFile(p) {
    try {
      const cur = String(fs.readFileSync(PORT_FILE, 'utf8')).trim();
      if (cur === String(p)) return;
    } catch {}
    try {
      fs.writeFileSync(PORT_FILE, String(p));
    } catch (e) {
      logLine('port.txt write failed ' + e.message);
    }
  }

  // 自愈：每 5 秒对一次账，文件里不是真实端口就按真实的重写。
  // 只读 4 个字节比一下，开销可以忽略；专治「以后以任何方式又被写歪」。
  const heal = setInterval(() => {
    if (bound) writePortFile(bound);
  }, 5000);
  if (heal.unref) heal.unref();

  // 问一句「这个口上住的是不是上一个我自己」，150ms 没人应声就当不是
  function askPeer(p, cb) {
    let done = false;
    const finish = (v) => {
      if (done) return;
      done = true;
      cb(v);
    };
    const req = http.get({ host: '127.0.0.1', port: p, path: '/ping', timeout: 150 }, (r) => {
      let b = '';
      r.on('data', (c) => {
        b += c;
      });
      r.on('end', () => {
        try {
          finish(JSON.parse(b).app === 'dsh-ticker');
        } catch {
          finish(false);
        }
      });
    });
    req.on('timeout', () => {
      req.destroy();
      finish(false);
    });
    req.on('error', () => finish(false));
  }

  function attempt(p) {
    // 串行锁：上一次没出结果就绝不再起一次。原来就是这里叠出来的错位。
    if (givenUp || bound || trying) return;
    trying = true;
    // 每个端口都用新的 server，避免失败过的 handle 被重用
    const srv = http.createServer(handler);
    const onError = (e) => {
      srv.removeListener('listening', onListening);
      trying = false;
      try { srv.close(); } catch {}
      logLine('bridge error ' + e.message);
      if (e.code !== 'EADDRINUSE') {
        sendToWindow({ kind: 'state', text: '本地桥接起不来（' + p + '）：' + e.code });
        return;
      }
      askPeer(p, (mine) => {
        if (mine) {
          // 是旧的自己：请它退场，然后绑回同一个口，端口号就不会漂了
          logLine('端口 ' + p + ' 上是旧的自己，请它退场');
          const q = http.request({ host: '127.0.0.1', port: p, path: '/quit', method: 'POST', timeout: 300 }, () => {});
          q.on('error', () => {});
          q.on('timeout', () => q.destroy());
          q.end();
          setTimeout(() => attempt(p), 900);
          return;
        }
        if (p < BRIDGE_PORT + 20) {
          setTimeout(() => attempt(p + 1), 60);
        } else {
          givenUp = true;
          sendToWindow({ kind: 'state', text: '本地桥接端口全被占（' + BRIDGE_PORT + '–' + p + '）' });
        }
      });
    };
    const onListening = () => {
      srv.removeListener('error', onError);
      trying = false;
      const addr = srv.address();
      const real = addr && addr.port ? addr.port : p;
      bound = real;
      writePortFile(real); // 关键：写实际绑定的端口，不写变量
      logLine('bridge listening 127.0.0.1:' + real);
    };
    srv.once('error', onError);
    srv.once('listening', onListening);
    srv.listen(p, '127.0.0.1');
  }

  attempt(BRIDGE_PORT);
}

function sendToWindow(obj) {
  if (win && !win.isDestroyed()) win.webContents.send('ticker:event', obj);
}

app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion');
app.disableHardwareAcceleration();

function applyMouseMode() {
  if (!win) return;
  const passThrough = !interactive && !hoveringHit;
  if (lastPassthrough !== passThrough) {
    lastPassthrough = passThrough;
    win.setIgnoreMouseEvents(passThrough, { forward: true });
  }
  // 注意：不要调 win.setResizable(true)。Electron 底层会重新加上 WS_THICKFRAME，
  // 原生缩放边框和那个「禁止」光标就又回来了。缩放全靠 setBounds，用不到这个开关。
}

// The window is click-through while locked, so hover detection cannot rely on
// forwarded mouse moves alone. Poll the real cursor and open a small hot zone
// around the header buttons.
const HOT = { w: 108, h: 22 };
let lastPassthrough = null;

function cursorInZone() {
  if (!win || win.isDestroyed()) return false;
  const p = screen.getCursorScreenPoint();
  const b = win.getBounds();
  if (p.x < b.x || p.x > b.x + b.width || p.y < b.y || p.y > b.y + b.height) return false;
  return p.x >= b.x + b.width - HOT.w && p.y <= b.y + HOT.h;
}

function pollCursor() {
  if (!win || win.isDestroyed()) return;
  if (interactive) {
    if (lastPassthrough !== false) {
      lastPassthrough = false;
      win.setIgnoreMouseEvents(false);
    }
    return;
  }
  const inside = cursorInZone();
  if (inside !== hoveringHit) {
    hoveringHit = inside;
    if (win && !win.isDestroyed()) win.webContents.send('ticker:hover', inside);
    applyMouseMode();
  }
}

function createWindow() {
  const area = screen.getPrimaryDisplay().workArea;
  const halfW = Math.round(area.width / 2);
  win = new BrowserWindow({
    x: area.x + area.width - halfW,
    y: area.y,
    width: halfW,
    height: 84, // 启动就留三行的高度（头部 22 + 3 行 * 18 + 间距），别只露一行
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    hasShadow: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    resizable: false,
    thickFrame: false, // 去掉 Windows 原生缩放边框：它给的「禁止」光标看着像不能拖
    movable: true,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    // 必须保持 focusable：带 WS_EX_NOACTIVATE 的窗口永远不会成为前台窗口，
    // Windows 输入法不会把输入上下文挂上来，结果就是只能打英文。
    // 锁定态的"不抢焦点"靠 setIgnoreMouseEvents(true) + showInactive() 保证，不用这个。
    focusable: true,
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false,
    },
  });

  win.setAlwaysOnTop(true, 'screen-saver');
  win.setVisibleOnAllWorkspaces(true);
  // 置顶守护：PowerToys 的「置于顶层」、某些全屏程序会把我们的 topmost 改掉，
  // 被改掉就成了普通窗口，harness 都能挡住。每 2 秒查一次，被降级就重新声明。
  const guard = setInterval(() => {
    if (!win || win.isDestroyed()) return
    if (!win.isAlwaysOnTop()) {
      win.setAlwaysOnTop(true, 'screen-saver')
      logLine('置顶被改掉了，已重新置顶')
    }
  }, 2000);
  if (guard.unref) guard.unref();
  win.on('closed', () => clearInterval(guard));
  win.webContents.on('console-message', (_e, level, message, line, source) => {
    if (level >= 2) logLine('renderer[' + level + '] ' + message + ' @' + line);
  });
  win.loadFile(path.join(__dirname, 'index.html'));
  win.once('ready-to-show', () => {
    win.showInactive();
    applyMouseMode();
  });
  win.on('closed', () => {
    win = null;
  });
}

function startReader() {
  const env = Object.assign({}, process.env);
  if (NODE_IS_ELECTRON) env.ELECTRON_RUN_AS_NODE = '1';
  else delete env.ELECTRON_RUN_AS_NODE;
  reader = spawn(NODE, [READER, '--interval', '600'], { env, windowsHide: true });
  logLine('reader spawned pid=' + (reader.pid || 'none'));
  reader.on('error', (err) => {
    logLine('reader error ' + err.message);
    if (win && !win.isDestroyed()) win.webContents.send('ticker:event', { kind: 'error', text: 'reader 启动失败: ' + err.message });
  });
  let buf = '';
  reader.stdout.on('data', (chunk) => {
    logLine('out ' + String(chunk).slice(0, 200).replace(/\n/g, ' | '));
    buf += chunk.toString('utf8');
    let idx;
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx);
      buf = buf.slice(idx + 1);
      if (!line.trim()) continue;
      try {
        const obj = JSON.parse(line);
        if (obj && obj.session) currentSession = String(obj.session);
        if (win && !win.isDestroyed()) win.webContents.send('ticker:event', obj);
      } catch {}
    }
  });
  reader.stderr.on('data', (c) => {
    const s = String(c).slice(0, 400);
    logLine('err ' + s.replace(/\n/g, ' | '));
    if (win && !win.isDestroyed()) win.webContents.send('ticker:event', { kind: 'error', text: s });
  });
  reader.on('exit', (code, sig) => {
    logLine('reader exit code=' + code + ' sig=' + sig);
    if (win && !win.isDestroyed()) {
      win.webContents.send('ticker:event', { kind: 'error', text: 'reader 退出 code=' + code });
    }
  });
}

ipcMain.on('ui:pointer', (_e, insideHit, insideWindow) => {
  if (interactive) {
    hoveringHit = !!insideHit;
    return;
  }
  if (!insideWindow) hoveringHit = false;
});

ipcMain.on('ui:toggle-interactive', () => {
  interactive = !interactive;
  hoveringHit = interactive;
  if (win && !win.isDestroyed()) {
    if (interactive) {
      // 真正抬成前台窗口，输入法才会附着到这条字幕条上
      win.show();
      win.moveTop();
      win.focus();
    } else {
      win.blur();
    }
  }
  applyMouseMode();
  logLine('interactive=' + interactive);
  if (win && !win.isDestroyed()) win.webContents.send('ticker:mode', interactive);
});

// 输入框被点/被聚焦时再拉一次前台（点击穿透切回来、或系统改过前台时兜底）
ipcMain.on('ui:kick', () => {
  if (!win || win.isDestroyed()) return;
  win.show();
  win.moveTop();
  win.focus();
});

ipcMain.on('ui:submit', (_e, text) => {
  const t = String(text == null ? '' : text).trim();
  if (!t) return;
  if (!currentSession) {
    sendToWindow({ kind: 'state', text: '还没抓到会话，等一下' });
    return;
  }
  pushCommand({ kind: 'send', text: t, mode: 'queue' });
  const cmd = pending[pending.length - 1];
  sendToWindow({ kind: 'state', text: '已排队，等 DSH 来取' });
  const timer = setTimeout(() => {
    submitTimers.delete(cmd.id);
    sendToWindow({ kind: 'state', text: '没人来取：桥接插件没在 DSH 里跑' });
  }, 6000);
  if (timer.unref) timer.unref();
  submitTimers.set(cmd.id, timer);
});

ipcMain.on('ui:pin', () => {
  if (!currentSession) return;
  const pinned = readPin() === currentSession;
  writePin(pinned ? '' : currentSession);
  logLine('pin=' + (pinned ? 'off' : currentSession));
  if (win && !win.isDestroyed()) {
    win.webContents.send('ticker:pin', { pinned: !pinned, session: currentSession });
  }
  sendToWindow({
    kind: 'state',
    text: pinned ? '已解锁，跟着最新会话走' : '已锁定会话 ' + String(currentSession).slice(0, 8),
  });
});

ipcMain.on('ui:stop', () => {
  if (!currentSession) return;
  pushCommand({ kind: 'stop' });
  sendToWindow({ kind: 'state', text: '已请求停止' });
});

ipcMain.on('ui:set-size', (_e, height) => {
  if (!win || win.isDestroyed()) return;
  const b = win.getBounds();
  const h = Math.max(28, Math.min(600, Math.round(height)));
  if (h === b.height) return;
  win.setBounds({ x: b.x, y: b.y, width: b.width, height: h });
});

ipcMain.on('ui:set-width', (_e, width) => {
  if (!win || win.isDestroyed()) return;
  const b = win.getBounds();
  const area = screen.getPrimaryDisplay().workArea;
  const w = Math.max(240, Math.min(area.width, Math.round(width)));
  if (w === b.width) return;
  const right = b.x + b.width;
  let x = right - w;
  if (x < area.x) x = area.x;
  win.setBounds({ x, y: b.y, width: w, height: b.height });
});

// 边缘拖拽缩放（自绘，替代 Windows 原生边框）
let edgeDrag = null;
ipcMain.on('ui:edge', (_e, msg) => {
  if (!win || win.isDestroyed() || !msg || !msg.edge) return;
  if (msg.phase === 'begin') {
    edgeDrag = { edge: String(msg.edge), b: win.getBounds() };
    return;
  }
  if (!edgeDrag) return;
  if (msg.phase === 'end') { // 松手就只是结束，别再用 0 位移重算边界（那样会弹回原位）
    edgeDrag = null;
    return;
  }
  const d = edgeDrag;
  const b = d.b;
  const area = screen.getPrimaryDisplay().workArea;
  const dx = Math.round(msg.dx || 0);
  const dy = Math.round(msg.dy || 0);
  let x = b.x;
  let y = b.y;
  let width = b.width;
  let height = b.height;
  if (d.edge.indexOf('e') >= 0) width = b.width + dx;
  if (d.edge.indexOf('w') >= 0) { width = b.width - dx; x = b.x + dx; }
  if (d.edge.indexOf('s') >= 0) height = b.height + dy;
  if (d.edge.indexOf('n') >= 0) { height = b.height - dy; y = b.y + dy; }
  if (width < 240) { if (d.edge.indexOf('w') >= 0) x = b.x + b.width - 240; width = 240; }
  if (width > area.width) { if (d.edge.indexOf('w') >= 0) x = b.x + b.width - area.width; width = area.width; }
  if (height < 28) { if (d.edge.indexOf('n') >= 0) y = b.y + b.height - 28; height = 28; }
  if (height > 600) { if (d.edge.indexOf('n') >= 0) y = b.y + b.height - 600; height = 600; }
  win.setBounds({ x, y, width, height });
});

ipcMain.on('ui:close', () => {
  if (reader) {
    try {
      reader.kill();
    } catch {}
  }
  if (win && !win.isDestroyed()) win.close();
  app.quit();
});

app.whenReady().then(() => {
  createWindow();
  startReader();
  startBridge();
  setInterval(pollCursor, 80);
});

app.on('window-all-closed', () => app.quit());
app.on('before-quit', () => {
  if (reader) {
    try {
      reader.kill();
    } catch {}
  }
});

