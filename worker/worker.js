// 식단 앱 칼로리 사전 검색용 Cloudflare Worker (server.py의 /api/ds/* 와 같은 일)
//  GET /api/ds/ping
//  GET /api/ds/search?q=김밥&page=1  → {items:[{idx,n,b,kcal}], more}
//  GET /api/ds/food?idx=123&name=김밥 → {label, amount, unit, kcal}
// 사용자가 앱에서 검색할 때만 한 번씩 물어보고, 결과는 하루 동안 캐시한다.

import { sendPush, PUSH_HOST } from './push.js';

const BASE = 'https://www.dietshin.com/calorie/';
const HEADERS = {
  'User-Agent': 'Mozilla/5.0 (personal diet app; on-demand lookup)',
  'Accept': 'text/html,application/xhtml+xml',
  'Accept-Language': 'ko-KR,ko;q=0.9',
  'Cache-Control': 'no-cache', 'Pragma': 'no-cache',
};
// 이 주소에서 연 앱만 쓸 수 있게
const ALLOW = [/^https:\/\/charaing\.github\.io$/, /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/];

const ENT = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', '#39': "'" };
const unescape = s => s.replace(/&(#x[\da-f]+|#\d+|\w+);/gi, (m, e) =>
  e[0] === '#' ? String.fromCodePoint(e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : +e.slice(1)) : ENT[e.toLowerCase()] ?? m);
const strip = s => unescape(s.replace(/<[^>]+>/g, '')).trim();
const escHtml = s => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#x27;');
const num = s => parseFloat(s.replace(/,/g, ''));

async function get(url, check) {
  // check(text) 가 참일 때만 인정 (다른 검색어 페이지가 섞여 오는 경우 방지), 한 번 더 시도
  for (let i = 0; i < 2; i++) {
    const r = await fetch(url, { headers: HEADERS, cf: { cacheTtl: 0 } });
    const t = await r.text();
    if (r.ok && check(t)) return t;
    if (i === 0) await new Promise(s => setTimeout(s, 1000));
  }
  throw new Error('칼로리 사전 응답이 검색어와 맞지 않아요');
}

export async function search(q, page) {
  const url = BASE + 'calorie_search.asp?keyword=' + encodeURIComponent(q) + (page > 1 ? `&gotopage=${page}` : '');
  const t = await get(url, t => !t.includes('calorie-foodview') || t.includes(`<font color='red'>${escHtml(q)}</font>`) || t.includes(`<font color='red'>${q}</font>`));
  const ROW = /calorie-foodview\.asp\?cal_idx=(\d+)&cal_type=F">([\s\S]*?)<\/a><\/td>\s*<td>\s*([\d.,]+)\s*kcal/g;
  const items = [];
  for (const [, idx, raw, kcal] of t.matchAll(ROW)) {
    let n = strip(raw), b = '';
    const m = n.match(/^\[([^\]]+)\]\s*(.*)$/);
    if (m) [b, n] = [m[1], m[2]];
    items.push({ idx, n, b, kcal: num(kcal) });
  }
  return { items, more: t.includes(`gotopage=${page + 1}"`) };
}

export async function food(idx, name = '') {
  const want = name.replace(/\s/g, '');
  const t = await get(BASE + `calorie-foodview.asp?cal_idx=${parseInt(idx, 10)}&cal_type=F`,
    t => !want || strip(t).replace(/\s+/g, '').includes(want));
  const flat = strip(t).replace(/\s+/g, ' ');
  let m = flat.match(/(\d[\d.]*\s*\S{0,4}?)\s*\(\s*([\d.,]+)\s*(g|ml|mL|kg|L)\s*\)\s*칼로리\s*([\d.,]+)\s*kcal/);
  if (m) {
    let amt = num(m[2]), unit = m[3].toLowerCase();
    if (unit === 'kg') [amt, unit] = [amt * 1000, 'g'];
    if (unit === 'l') [amt, unit] = [amt * 1000, 'ml'];
    return { label: m[1].trim(), amount: amt, unit, kcal: num(m[4]) };
  }
  m = flat.match(/(\S{1,12})\s*칼로리\s*([\d.,]+)\s*kcal/);
  return { label: m ? m[1] : '1인분', amount: null, unit: null, kcal: m ? num(m[2]) : null };
}

function cors(req) {
  const o = req.headers.get('Origin') || '';
  return ALLOW.some(r => r.test(o)) ? { 'Access-Control-Allow-Origin': o, 'Vary': 'Origin' } : {};
}

export default {
  async fetch(req, env, ctx) {
    const u = new URL(req.url), h = cors(req);
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: { ...h, 'Access-Control-Allow-Methods': 'GET, POST', 'Access-Control-Allow-Headers': 'Content-Type', 'Access-Control-Max-Age': '86400' } });
    if (u.pathname.startsWith('/api/push/')) return withCors(await pushApi(req, u, env), h);
    if (req.method !== 'GET' || !u.pathname.startsWith('/api/ds/')) return new Response('not found', { status: 404 });

    const cache = globalThis.caches?.default, key = new Request(u.toString());
    if (cache && u.pathname !== '/api/ds/ping') {
      const hit = await cache.match(key);
      if (hit) { const r = new Response(hit.body, hit); for (const [k, v] of Object.entries(h)) r.headers.set(k, v); return r; }
    }
    let data, status = 200;
    try {
      const p = u.searchParams;
      if (u.pathname === '/api/ds/ping') data = { ok: true };
      else if (u.pathname === '/api/ds/search') {
        const q = (p.get('q') || '').trim().slice(0, 40);
        const page = Math.max(1, Math.min(50, parseInt(p.get('page') || '1', 10) || 1));
        data = q ? await search(q, page) : { items: [], more: false };
      } else if (u.pathname === '/api/ds/food') data = await food(p.get('idx') || '0', p.get('name') || '');
      else return new Response('not found', { status: 404 });
    } catch (e) { data = { error: String(e.message || e) }; status = 502; }

    const res = new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'public, max-age=86400' } });
    if (cache && status === 200 && u.pathname !== '/api/ds/ping') ctx.waitUntil(cache.put(key, res.clone()));
    for (const [k, v] of Object.entries(h)) res.headers.set(k, v);
    return res;
  },

  // 1분마다: 알림 시간이 된 사람에게 보내기
  async scheduled(event, env, ctx) {
    ctx.waitUntil(runAlarms(env));
  },
};

/* ---------------- 알림 ---------------- */
// KV 'subs' 키 하나에 {id: {sub, data, sent, updated}} 로 저장 (1분에 한 번만 읽음)
const loadSubs = async env => JSON.parse(await env.PUSH.get('subs') || '{}');
const saveSubs = (env, all) => env.PUSH.put('subs', JSON.stringify(all));
const json = (d, status = 200) => new Response(JSON.stringify(d), { status, headers: { 'Content-Type': 'application/json; charset=utf-8' } });
const withCors = (r, h) => { for (const [k, v] of Object.entries(h)) r.headers.set(k, v); return r; };
const sha = async s => [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)))].map(b => b.toString(16).padStart(2, '0')).join('');
const jwkOf = env => JSON.parse(env.VAPID_JWK);

async function pushApi(req, u, env) {
  if (req.method !== 'POST') return json({ error: 'POST only' }, 405);
  if (!ALLOW.some(r => r.test(req.headers.get('Origin') || ''))) return json({ error: 'origin' }, 403);
  const raw = await req.text();
  if (raw.length > 200000) return json({ error: 'too big' }, 413);
  let b; try { b = JSON.parse(raw); } catch { return json({ error: 'bad json' }, 400); }
  const endpoint = b.sub?.endpoint || b.endpoint || '';
  if (!PUSH_HOST.test(endpoint)) return json({ error: 'bad endpoint' }, 400);
  const id = await sha(endpoint);

  if (u.pathname === '/api/push/sync') {
    const s = b.sub;
    if (!s?.keys?.p256dh || !s?.keys?.auth) return json({ error: 'bad sub' }, 400);
    const all = await loadSubs(env);
    all[id] = { sub: s, data: { tz: +b.tz || 540, items: b.items || {}, days: b.days || {} }, sent: all[id]?.sent || {}, updated: Date.now() };
    await saveSubs(env, all);
    return json({ ok: true });
  }
  if (u.pathname === '/api/push/delete') {
    const all = await loadSubs(env);
    if (all[id]) { delete all[id]; await saveSubs(env, all); }
    return json({ ok: true });
  }
  if (u.pathname === '/api/push/test') {
    const row = (await loadSubs(env))[id];
    if (!row) return json({ error: 'not registered' }, 404);
    const r = await sendPush(row.sub, { title: '식단', body: '알림이 잘 와요 👍', tag: 'test' }, jwkOf(env));
    return json({ ok: r.ok, status: r.status }, r.ok ? 200 : 502);
  }
  return json({ error: 'not found' }, 404);
}

const fmt = n => Math.round(n).toLocaleString('ko-KR');
const pad = n => String(n).padStart(2, '0');

// 알림 내용 만들기 (보낼 게 없으면 null)
export function message(kind, day) {
  if (['아침', '점심', '저녁'].includes(kind)) {
    const P = (day?.plan || []).filter(p => p[0] === kind);
    if (!P.length) return { title: `${kind} 시간이에요`, body: '계획한 음식이 없어요. 먹으면 기록해 주세요.' };
    const left = P.filter(p => !p[4]);
    const list = P.map(p => `${p[1]} ${p[2]}`).join(', ');
    const kc = P.reduce((a, p) => a + p[3], 0);
    return { title: `${kind} 계획 · ${fmt(kc)} kcal`, body: left.length ? list : `${list} (다 먹음 ✓)` };
  }
  if (kind === '정리') {
    if (!day) return { title: '오늘 하루 정리', body: '오늘 먹은 걸 기록해 주세요.' };
    const left = (day.plan || []).filter(p => !p[4]).length;
    const g = day.goal ? ` / ${fmt(day.goal)}` : '';
    const over = day.goal && day.eaten > day.goal ? ` · ${fmt(day.eaten - day.goal)} kcal 넘었어요` : '';
    return { title: `오늘 ${fmt(day.eaten)}${g} kcal`, body: (left ? `체크 안 한 계획 ${left}개` : '오늘 기록 끝!') + over };
  }
  if (kind === '체중') return day?.w ? null : { title: '체중 기록', body: '오늘 체중을 기록해 주세요.' };
  return null;
}

async function runAlarms(env) {
  const all = await loadSubs(env), jwk = jwkOf(env);
  let dirty = false;
  for (const [id, row] of Object.entries(all)) {
    try {
      const d = row.data, sent = row.sent ||= {};
      const local = new Date(Date.now() + d.tz * 60000);
      const k = `${local.getUTCFullYear()}-${pad(local.getUTCMonth() + 1)}-${pad(local.getUTCDate())}`;
      const nowMin = local.getUTCHours() * 60 + local.getUTCMinutes();
      for (const [kind, it] of Object.entries(d.items || {})) {
        if (!it?.on || !/^\d\d:\d\d$/.test(it.t || '') || sent[kind] === k) continue;
        const at = +it.t.slice(0, 2) * 60 + +it.t.slice(3);
        if (nowMin < at || nowMin - at > 10) continue; // 정한 시간 ~10분 안에서만 (늦은 실행 대비)
        sent[kind] = k; dirty = true;
        const m = message(kind, d.days?.[k]);
        if (!m) continue;
        const r = await sendPush(row.sub, { ...m, tag: kind }, jwk);
        if (r.status === 404 || r.status === 410) { delete all[id]; break; } // 알림 해제된 기기
      }
    } catch (e) { console.log('alarm error', id, e.message); }
  }
  if (dirty) await saveSubs(env, all);
}
