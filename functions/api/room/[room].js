// 同期用の中継（Cloudflare Pages Functions + D1）
// GET  /api/room/1234?v=N&wait=1 … 版番号vがNより新しくなるまで最大20秒待ってから返す（ロングポーリング）
// POST /api/room/1234            … {src, state} を保存し、版番号を1つ進める
// D1データベースを「DB」という名前でこのPagesプロジェクトに紐付けておく必要がある。

const INIT_SQL = 'CREATE TABLE IF NOT EXISTS rooms (id TEXT PRIMARY KEY, v INTEGER NOT NULL, state TEXT NOT NULL, src TEXT, t INTEGER)';
const WAIT_MS = 20000;
const STEP_MS = 300;
const MAX_STATE = 600000;   // 問題CSVも状態に含めて同期するので大きめに（日本語1文字=3バイトでもD1の上限2MB未満）
let ready = false;

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  });
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function prepare(env) {
  if (!env.DB) return false;
  if (!ready) { await env.DB.prepare(INIT_SQL).run(); ready = true; }
  return true;
}

export async function onRequestGet({ params, request, env }) {
  const room = String(params.room || '');
  if (!/^\d{4}$/.test(room)) return json({ ok: false, error: 'bad-room' }, 400);
  if (!(await prepare(env))) return json({ ok: false, error: 'no-db' }, 503);
  const url = new URL(request.url);
  const since = Number(url.searchParams.get('v') ?? -1);
  const wait = url.searchParams.get('wait') === '1';
  const deadline = Date.now() + WAIT_MS;
  const stmt = env.DB.prepare('SELECT v, state, src FROM rooms WHERE id = ?').bind(room);
  for (;;) {
    const row = await stmt.first();
    const v = row ? row.v : 0;
    if (!wait || v > since || Date.now() >= deadline || request.signal?.aborted) {
      const fresh = row && v > since;
      return json({ ok: true, v, src: fresh ? row.src || '' : '', state: fresh ? JSON.parse(row.state) : null });
    }
    await sleep(STEP_MS);
  }
}

export async function onRequestPost({ params, request, env }) {
  const room = String(params.room || '');
  if (!/^\d{4}$/.test(room)) return json({ ok: false, error: 'bad-room' }, 400);
  if (!(await prepare(env))) return json({ ok: false, error: 'no-db' }, 503);
  let body;
  try { body = await request.json(); } catch (e) { return json({ ok: false, error: 'bad-json' }, 400); }
  if (!body || typeof body.state !== 'object' || body.state === null) return json({ ok: false, error: 'bad-state' }, 400);
  const state = JSON.stringify(body.state);
  if (state.length > MAX_STATE) return json({ ok: false, error: 'too-large' }, 413);
  const row = await env.DB.prepare(
    'INSERT INTO rooms (id, v, state, src, t) VALUES (?1, 1, ?2, ?3, ?4) ' +
    'ON CONFLICT(id) DO UPDATE SET v = rooms.v + 1, state = excluded.state, src = excluded.src, t = excluded.t RETURNING v'
  ).bind(room, state, String(body.src || '').slice(0, 32), Date.now()).first();
  return json({ ok: true, v: row.v });
}
