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
    const isX = url.pathname === '/api/xfer';
    const isB = url.pathname === '/api/backup';
    if (req.method !== 'POST' || (url.pathname !== '/api/sync' && !isX && !isB)) return json({ error: 'not_found' }, 404);
    let body, raw;
    try { raw = await req.text(); body = JSON.parse(raw); } catch { return json({ error: 'bad_json' }, 400); }
    if (raw.length > ((isX || isB) ? 450000 : 20000)) return json({ error: 'too_large' }, 413);
    if (isX) { try { return json(await xfer(body, env, req.headers.get('CF-Connecting-IP') || '')); } catch (e) { return json({ error: 'server', message: String(e && e.message || e) }, 500); } }
    if (isB) { try { return json(await backup(body, env)); } catch (e) { return json({ error: 'server', message: String(e && e.message || e) }, 500); } }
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

  // 2b) Freund verbinden: dem Einladenden meine Kennung hinterlegen
  if (body.friend && RE_ID.test(body.friend.to || '') && body.friend.to !== me.pid) {
    const fl = (await getJ('fr:' + body.friend.to)) || [];
    if (!fl.some((x) => x.pid === me.pid) && fl.length < 300) {
      fl.push({ pid: me.pid, name: myName });
      await putJ('fr:' + body.friend.to, fl);
    }
  }

  // 2c) Reaktion an eine Person (je Absender nur die letzte, Emoji-Nummer 0 bis 5)
  if (body.react && RE_ID.test(body.react.to || '') && body.react.to !== me.pid && Number.isInteger(body.react.e) && body.react.e >= 0 && body.react.e < 6) {
    const m = (await getJ('rx:' + body.react.to)) || {};
    if (m[me.pid] || Object.keys(m).length < 100) {
      m[me.pid] = { n: myName, e: body.react.e, t: Date.now() };
      await putJ('rx:' + body.react.to, m, 60 * 60 * 24 * 30);
    }
  }

  // 2d) Herausforderung direkt an verbundene Personen schicken (Eingang je Empfänger)
  if (body.send && RE_ID.test(body.send.cid || '') && typeof body.send.w === 'string' && /^[a-z]{5}$/.test(body.send.w)) {
    const c = await getJ('c:' + body.send.cid);
    if (c && c.spid === me.pid) {
      for (const to of (body.send.to || []).filter((x) => RE_ID.test(x) && x !== me.pid).slice(0, 10)) {
        const ib = (await getJ('ib:' + to)) || [];
        if (!ib.some((x) => x.cid === body.send.cid)) {
          ib.push({ cid: body.send.cid, k: c.kind === 'duel' ? 'd' : 'p', w: body.send.w, n: myName, p: me.pid, t: Date.now() });
          await putJ('ib:' + to, ib.slice(-30), 60 * 60 * 24 * 30);
        }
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

  out.friends = ((await getJ('fr:' + me.pid)) || []).slice(0, 300);
  out.inbox = (await getJ('ib:' + me.pid)) || [];
  const rx = (await getJ('rx:' + me.pid)) || {};
  out.reacts = Object.entries(rx).map(([pid, v]) => ({ pid, name: v.n, e: v.e, t: v.t })).slice(0, 100);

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

// Umzug auf den Home-Bildschirm: Stand kurz ablegen (6-stelliger Code, 30 Minuten, einmal einlösbar)
export async function xfer(body, env, ip = '') {
  const kv = env.WORTE;
  if (typeof body.put === 'string') {
    if (body.put.length > 400000) throw new Error('too_large');
    for (let i = 0; i < 10; i++) {
      const n = crypto.getRandomValues(new Uint32Array(1))[0] % 1000000;
      const code = String(n).padStart(6, '0');
      if (!(await kv.get('x:' + code))) {
        await kv.put('x:' + code, body.put, { expirationTtl: 1800 });
        return { ok: true, code };
      }
    }
    throw new Error('no_code');
  }
  if (/^\d{6}$/.test(String(body.get || ''))) {
    const ak = 'xa:' + ip, tries = Number(await kv.get(ak) || 0);
    if (tries >= 10) return { error: 'rate' };
    const v = await kv.get('x:' + body.get);
    if (!v) { await kv.put(ak, String(tries + 1), { expirationTtl: 600 }); return { error: 'unknown' }; }
    await kv.delete('x:' + body.get);
    return { ok: true, blob: v };
  }
  throw new Error('bad_request');
}

// Automatische Sicherung: der Stand liegt verschlüsselt unter einer Kennung, die aus dem Wiederherstellungscode abgeleitet wird.
export async function backup(body, env) {
  const kv = env.WORTE;
  const okId = (x) => /^[a-f0-9]{32,64}$/.test(String(x || ''));
  if (body.put && okId(body.put.id) && typeof body.put.blob === 'string') {
    if (body.put.blob.length > 400000) throw new Error('too_large');
    await kv.put('b:' + body.put.id, body.put.blob, { expirationTtl: 60 * 60 * 24 * 400 });
    return { ok: true, t: Date.now() };
  }
  if (okId(body.get)) {
    const v = await kv.get('b:' + body.get);
    return v ? { ok: true, blob: v } : { error: 'unknown' };
  }
  throw new Error('bad_request');
}
