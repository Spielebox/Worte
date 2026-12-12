// Worte – Cloudflare Worker (KV-Binding: WORTE, optional Variable ALLOWED_ORIGIN)
// Ein einziger Endpunkt: POST /api/sync

const RE_ID = /^[A-Za-z0-9_-]{8,40}$/;
const RE_DATE = /^\d{4}-\d{2}-\d{2}$/;
const MAX_CIDS = 25, MAX_PIDS = 15, MAX_DATES = 90, KEEP_DAYS = 400;

const clean = (s) => String(s ?? '').replace(/[<>]/g, '').trim().slice(0, 24);
const okRes = (a, s) => Number.isInteger(a) && a >= 1 && a <= 6 && typeof s === 'boolean' && (s || a === 6);

export default {
  async fetch(req, env) {
    const origin = env.ALLOWED_ORIGIN || '*';
    const cors = {
      'Access-Control-Allow-Origin': origin,
      'Access-Control-Allow-Methods': 'POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
      'Vary': 'Origin',
    };
    const json = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { ...cors, 'Content-Type': 'application/json' } });
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
    const url = new URL(req.url);
    if (req.method !== 'POST' || url.pathname !== '/api/sync') return json({ error: 'not_found' }, 404);
    let body;
    try { body = await req.json(); } catch { return json({ error: 'bad_json' }, 400); }
    if (JSON.stringify(body).length > 20000) return json({ error: 'too_large' }, 413);
    try { return json(await sync(body, env)); } catch (e) { return json({ error: 'server', message: String(e && e.message || e) }, 500); }
  },
};

export async function sync(body, env) {
  const kv = env.WORTE;
  const me = body.me || {};
  if (!RE_ID.test(me.pid || '')) throw new Error('bad_pid');
  const myName = clean(me.name);
  const out = { ok: true, notes: [] };
  const getJ = async (k) => { const v = await kv.get(k); return v ? JSON.parse(v) : null; };
  const putJ = (k, v, ttl) => kv.put(k, JSON.stringify(v), ttl ? { expirationTtl: ttl } : undefined);

  // 1) Herausforderung anlegen (nur wenn neu)
  if (body.create) {
    const c = body.create;
    if (RE_ID.test(c.cid || '') && (c.kind === 'duel' || c.kind === 'puzzle')) {
      const ex = await getJ('c:' + c.cid);
      if (!ex) {
        const sres = c.kind === 'duel' && c.sres && okRes(c.sres.attempts, c.sres.solved)
          ? { attempts: c.sres.attempts, solved: c.sres.solved } : null;
        await putJ('c:' + c.cid, { kind: c.kind, spid: me.pid, sname: myName, sres, results: {}, t: Date.now() }, 60 * 60 * 24 * 365);
      }
    }
  }

  // 2) Ergebnis zu einer Herausforderung melden (nur einmal je Person)
  if (body.result) {
    const r = body.result;
    if (RE_ID.test(r.cid || '') && okRes(r.attempts, r.solved)) {
      const c = await getJ('c:' + r.cid);
      if (!c) out.notes.push('unknown_challenge');
      else if (c.spid === me.pid) out.notes.push('own_challenge');
      else if (!c.results[me.pid]) {
        c.results[me.pid] = { name: myName, attempts: r.attempts, solved: r.solved, t: Date.now() };
        await putJ('c:' + r.cid, c, 60 * 60 * 24 * 365);
      }
    }
  }

  // 3) Tageswort melden (einmal je Datum)
  let myDaily = await getJ('dp:' + me.pid);
  if (body.daily) {
    const d = body.daily;
    if (RE_DATE.test(d.date || '') && okRes(d.attempts, d.solved)) {
      myDaily = myDaily || { name: myName, days: {} };
      myDaily.name = myName || myDaily.name;
      if (!myDaily.days[d.date]) {
        myDaily.days[d.date] = [d.attempts, d.solved ? 1 : 0];
        const keys = Object.keys(myDaily.days).sort();
        while (keys.length > KEEP_DAYS) delete myDaily.days[keys.shift()];
        await putJ('dp:' + me.pid, myDaily);
      }
    }
  }

  // 4) Abfragen
  const q = body.query || {};
  const cids = (q.cids || []).filter((x) => RE_ID.test(x)).slice(0, MAX_CIDS);
  out.challenges = {};
  for (const cid of cids) {
    const c = await getJ('c:' + cid);
    if (!c) { out.challenges[cid] = null; continue; }
    const isSender = c.spid === me.pid;
    const mine = c.results[me.pid];
    const e = { kind: c.kind, spid: c.spid, sname: c.sname };
    if (isSender) {
      e.sres = c.sres;
      e.results = Object.entries(c.results).map(([pid, v]) => ({ pid, name: v.name, attempts: v.attempts, solved: v.solved }));
    } else if (mine) {
      e.sres = c.sres;            // Absender-Ergebnis erst sichtbar, wenn man selbst fertig ist
      e.mine = { attempts: mine.attempts, solved: mine.solved };
    }
    out.challenges[cid] = e;
  }

  const pids = (q.pids || []).filter((x) => RE_ID.test(x) && x !== me.pid).slice(0, MAX_PIDS);
  const dates = (q.dates || []).filter((x) => RE_DATE.test(x)).slice(0, MAX_DATES);
  out.daily = {};
  if (myDaily && dates.length) {
    for (const pid of pids) {
      const o = await getJ('dp:' + pid);
      if (!o) continue;
      const res = {};
      for (const dt of dates) {
        if (myDaily.days[dt] && o.days[dt]) res[dt] = { attempts: o.days[dt][0], solved: !!o.days[dt][1] };
      }
      out.daily[pid] = { name: o.name, days: res };
    }
  }
  return out;
}
