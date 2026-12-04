// dsh-ticker-bridge — client-side plugin.
// Runs inside the DSH web UI. Long-polls the desktop ticker overlay on
// 127.0.0.1:7788 and turns queued commands into real session actions.
const PORT = 7788;
const BASE = 'http://127.0.0.1:' + PORT;
const POLL_MS = 400;

export const name = 'dsh-ticker-bridge';
export const inject = ['remote'];

function stamp() {
  return new Date().toISOString();
}

export function apply(ctx) {
  let after = 0;
  let alive = true;
  let announced = false;

  const remote = () => ctx.remote;
  const timeZone = () => {
    try {
      return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
    } catch {
      return 'UTC';
    }
  };

  function reason(out, fallback) {
    const err = out && out.error;
    if (!err) return fallback;
    return String(err.message || err.code || err);
  }

  async function run(cmd) {
    const result = { id: cmd.id, kind: cmd.kind, ok: false };
    try {
      if (cmd.kind === 'send') {
        if (!cmd.sessionId) throw new Error('no session id');
        const out = await remote().session.prompt({
          requestId: crypto.randomUUID(),
          sessionId: cmd.sessionId,
          mode: cmd.mode || 'queue',
          content: [{ type: 'text', text: String(cmd.text || '') }],
          clientTimeZone: timeZone(),
        });
        result.ok = !!(out && out.ok);
        if (!result.ok) result.error = reason(out, 'prompt failed');
      } else if (cmd.kind === 'stop') {
        if (!cmd.sessionId) throw new Error('no session id');
        const out = await remote().session.cancel({ sessionId: cmd.sessionId });
        result.ok = !!(out && out.ok);
        if (!result.ok) result.error = reason(out, 'cancel failed');
      } else {
        result.error = 'unknown command ' + String(cmd.kind);
      }
    } catch (e) {
      result.error = String((e && e.message) || e);
    }
    try {
      await fetch(BASE + '/result', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(result),
      });
    } catch {}
  }

  async function announce() {
    announced = true;
    try {
      await fetch(BASE + '/hello', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ at: stamp(), href: typeof location === 'object' ? location.href : '' }),
      });
    } catch {
      announced = false;
    }
  }

  async function poll() {
    if (!alive) return;
    try {
      const r = await fetch(BASE + '/next?after=' + after, { cache: 'no-store' });
      if (!r.ok) return;
      const data = await r.json();
      if (!announced) await announce();
      const list = Array.isArray(data.commands) ? data.commands : [];
      for (const cmd of list) {
        if (typeof cmd.id === 'number' && cmd.id > after) after = cmd.id;
        await run(cmd);
      }
    } catch {
      announced = false;
    }
  }

  const timer = setInterval(poll, POLL_MS);
  ctx.effect(
    () => () => {
      alive = false;
      clearInterval(timer);
    },
    'ticker-bridge.poll',
  );
}
