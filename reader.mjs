// DSH ticker reader: tails the live session store and prints compact JSON lines.
// Usage: node reader.mjs [--interval 700]
// 模型上下文上限：harness 的 header.config 只暴露「单轮输出上限」(256000)，
// 不是窗口大小，所以不能直接拿它当分母。这里统一按模型真实窗口 1M 算。
const WINDOW_FALLBACK = 1000000
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);
// 锁定会话用：里面写一个 session id，就固定跟它；空/不存在 = 跟着最新有动静的会话走
const PIN_FILE = path.join(path.dirname(fileURLToPath(import.meta.url)), 'pin.txt');
const intervalArg = process.argv.indexOf('--interval');
const INTERVAL = intervalArg > 0 ? Number(process.argv[intervalArg + 1]) || 700 : 700;

// 首屏回放历史时打的标记：渲染层据此不把旧记录的 usage 累加进来
let inHistory = false;

function out(obj) {
  if (inHistory) obj.h = 1;
  process.stdout.write(JSON.stringify(obj) + '\n');
}

function allStores() {
  const root = path.join(os.homedir(), '.dsh', 'sessions');
  const list = [];
  let dirs = [];
  try {
    dirs = fs.readdirSync(root, { withFileTypes: true }).filter((d) => d.isDirectory());
  } catch {
    return list;
  }
  for (const d of dirs) {
    const ws = path.join(root, d.name);
    let subs = [];
    try {
      subs = fs.readdirSync(ws, { withFileTypes: true }).filter((x) => x.isDirectory());
    } catch {
      continue;
    }
    for (const s of subs) {
      const file = path.join(ws, s.name, 'session.v4.jsonl.zstd');
      try {
        const st = fs.statSync(file);
        list.push({ file: file, id: s.name.replace(/^session-/, ''), mtime: st.mtimeMs });
      } catch {}
    }
  }
  return list;
}

function pinnedId() {
  try {
    return String(fs.readFileSync(PIN_FILE, 'utf8')).trim();
  } catch {
    return '';
  }
}

function newestStore() {
  const list = allStores();
  if (!list.length) return null;
  const pin = pinnedId();
  if (pin) {
    const hit = list.find((x) => x.id === pin);
    if (hit) return hit.file;
  }
  list.sort((a, b) => b.mtime - a.mtime);
  return list[0].file;
}

function frames(buf) {
  const starts = [];
  let i = 0;
  while (true) {
    const idx = buf.indexOf(MAGIC, i);
    if (idx === -1) break;
    starts.push(idx);
    i = idx + 4;
  }
  const records = [];
  for (let k = 0; k < starts.length; k++) {
    const end = k + 1 < starts.length ? starts[k + 1] : buf.length;
    try {
      const text = zlib.zstdDecompressSync(buf.subarray(starts[k], end)).toString('utf8');
      for (const line of text.split('\n')) {
        const t = line.trim();
        if (!t) continue;
        try {
          records.push(JSON.parse(t));
        } catch {}
      }
    } catch {}
  }
  return records;
}

function clip(s, n) {
  s = String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
  return s.length > n ? s.slice(0, n) + '…' : s;
}

function blocks(msg) {
  const content = (msg && msg.content) || [];
  const res = { text: '', reasoning: '', tools: [] };
  for (const b of content) {
    if (!b || !b.type) continue;
    if (b.type === 'text') res.text += b.text || '';
    else if (b.type === 'reasoning') res.reasoning += b.text || '';
    else if (b.type === 'tool-call') {
      let args = b.arguments;
      if (typeof args === 'string') {
        try {
          args = JSON.parse(args);
        } catch {}
      }
      const brief =
        (args && (args.command || args.description || args.path || args.query || args.url)) || '';
      res.tools.push({ name: b.name, brief });
    }
  }
  return res;
}

// 工具 → 「正在干什么」的文案/图标/配色（颜色在 index.html 里按 tone 上）
const TOOLS = [
  [/^(pwsh|bash|shell|command|exec)/i, '>_', '正在运行命令', 'cmd'],
  [/^(read)$/i, '▤', '正在读取', 'read'],
  [/^(write|edit|apply_patch|multiedit)/i, '✎', '正在编辑', 'edit'],
  [/^(grep|glob|search)/i, '⌕', '正在搜索', 'search'],
  [/^(web_search|web_fetch)/i, '◎', '正在联网', 'net'],
  [/subagent|workflow|ralph|^agent/i, '⧉', '正在派子任务', 'agent'],
  [/todo|plan/i, '☰', '正在整理计划', 'plan'],
];

function toolAct(name, brief) {
  const n = String(name || '');
  for (const row of TOOLS) {
    if (row[0].test(n)) return { icon: row[1], verb: row[2], tone: row[3], detail: brief || '' };
  }
  return { icon: '·', verb: '正在调用 ' + n, tone: 'read', detail: brief || '' };
}

// 工具调用「在飞」的计数：用来区分「真的闲了」和「在等工具返回」
let pendingTools = 0;
const emitBusy = (base) => out({ ...base, kind: 'busy', pending: pendingTools });

function emitRecord(rec) {
  const d = rec.data || {};
  const type = rec.type || '';
  const base = { seq: rec.seq, type, time: rec.time };
  if (type === 'turn/start') return out({ ...base, kind: 'state', text: '开始新一轮' });
  if (type === 'turn/end') {
    pendingTools = 0;
    emitBusy(base);
    return out({ ...base, kind: 'state', text: '本轮结束' });
  }
  if (type === 'step/start') return;
  if (type === 'user/message' || (type.indexOf('user/message') === 0)) {
    const b = blocks(d.message);
    const text = clip(b.text, 300);
    if (!text) return;
    return out({ ...base, kind: 'user', text });
  }
  if (type === 'request/context') {
    if (typeof d.contextWindow === 'number') return out({ ...base, kind: 'ctx', window: d.contextWindow });
    return;
  }
  if (type === 'request/header') {
    const cfg = (d.header && d.header.config) || {};
    const win = [cfg.contextWindow, cfg.maxContextTokens, d.contextWindow].find((v) => typeof v === 'number' && v >= 100000);
    return out({ ...base, kind: 'ctx', window: win || WINDOW_FALLBACK, model: cfg.model });
  }
  if (type.indexOf('assistant/message') === 0) {
    const b = blocks(d.message);
    const u = d.usage;
    if (u && typeof u.inputTokens === 'number') {
      out({
        ...base,
        kind: 'usage',
        input: u.inputTokens || 0,
        output: u.outputTokens || 0,
        cacheRead: u.cacheReadTokens || 0,
        cacheWrite: u.cacheWriteTokens || 0,
        total: typeof u.totalTokens === 'number'
          ? u.totalTokens
          : (u.inputTokens || 0) + (u.outputTokens || 0) + (u.cacheReadTokens || 0) + (u.cacheWriteTokens || 0),
        turn: d.turn,
        step: d.step,
      });
    }
    if (b.text) out({ ...base, kind: 'say', text: clip(b.text, 1200) });
    for (const t of b.tools) {
      if (!t || !t.name) continue;
      pendingTools += 1;
      out({ ...base, kind: 'act', ...toolAct(t.name, t.brief) });
    }
    if (b.tools.length) emitBusy(base);
    if (!b.text && !b.tools.length && b.reasoning) {
      out({ ...base, kind: 'act', icon: '✻', verb: '正在分析请求', tone: 'think', detail: '' });
    }
    return;
  }
  if (type === 'tool/call') {
    return; // duplicates the assistant/message tool-call block
  }
  if (type.indexOf('tool/result') === 0) {
    const msg = d.message || {};
    let t = '';
    for (const b of msg.content || []) {
      if (!b) continue;
      if (b.type === 'tool-result') {
        const v = b.output != null ? b.output : b.text != null ? b.text : b.result;
        if (typeof v === 'string') t += v;
        else if (v != null) t += JSON.stringify(v);
      } else if (b.type === 'text') t += b.text || '';
    }
    const bad = /exit code: [1-9]|Error|error:|失败/.test(t);
    pendingTools = Math.max(0, pendingTools - 1);
    emitBusy(base);
    return out({ ...base, kind: 'state', text: bad ? '返回：出错' : '返回：正常' });
  }
  if (type === 'command/run') return out({ ...base, kind: 'state', text: '执行指令' });
  if (type === 'approval/request' || type === 'approval/policy') {
    return out({ ...base, kind: 'state', text: '审批相关事件' });
  }
}

let lastPath = null;
let lastSeenSeq = 0;
let lastSize = -1;

function tick() {
  const file = newestStore();
  if (!file) return;
  if (file !== lastPath) {
    lastPath = file;
    lastSeenSeq = 0;
    lastSize = -1;
    const sid = path.basename(path.dirname(file)).replace(/^session-/, '');
    out({ kind: 'info', text: '已连接会话文件', session: sid, pinned: pinnedId() === sid });
  }
  let size = 0;
  try {
    size = fs.statSync(file).size;
  } catch {
    return;
  }
  if (size === lastSize) return;
  lastSize = size;
  let buf;
  try {
    buf = fs.readFileSync(file);
  } catch {
    return;
  }
  let records = [];
  try {
    records = frames(buf);
  } catch {
    return;
  }
  let fresh = [];
  for (const rec of records) {
    if (typeof rec.seq === 'number' && rec.seq > lastSeenSeq) fresh.push(rec);
  }
  const firstLoad = lastSeenSeq === 0;
  if (firstLoad) {
    // 首屏回放最近 1500 条，让解锁后往上滚能看到前面几轮的过程；
    // 只是回放（h=1），渲染层不会把它算进本轮 token。
    fresh = fresh.slice(-1500);
  }
  if (fresh.length) lastSeenSeq = fresh[fresh.length - 1].seq;
  inHistory = firstLoad;
  for (const rec of fresh) {
    try {
      emitRecord(rec);
    } catch {}
  }
  inHistory = false;
}

out({ kind: 'info', text: 'reader 已启动' });
tick();
setInterval(tick, INTERVAL);
