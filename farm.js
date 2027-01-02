/*
 * farm.js — фарм карточек на одном аккаунте.
 *
 * Как это работает:
 *   1. Входим в Steam (по сохранённому токену, а если его нет — по паролю и коду из maFile).
 *   2. Получаем веб-сессию и читаем страницу значков: у каждой игры там написано,
 *      сколько карточек ещё может выпасть.
 *   3. Ставим статус «в игре» для первой игры, где остались карточки. Сама игра не запускается.
 *   4. Раз в несколько минут перечитываем значки. Игра выбита — берём следующую.
 *   5. Карточек не осталось — выходим.
 */
'use strict';
const zlib = require('zlib');
const https = require('https');
const path = require('path');
const SteamUser = require('steam-user');
const SteamTotp = require('steam-totp');
const { HttpsProxyAgent } = require('https-proxy-agent');
const { SocksProxyAgent } = require('socks-proxy-agent');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const eres = (e) => (e && e.eresult != null ? (SteamUser.EResult[e.eresult] || String(e.eresult)) : (e && e.message) || String(e));

// ---------- точный счёт трафика «по проводу» ----------
// Всё, что идёт через прокси (веб-запросы, вход аккаунта, постоянная связь со Steam), в итоге идёт по обычным соединениям с адресом прокси.
// Считаем байты прямо на этих соединениях — это то, что видит и тарифицирует продавец прокси.
const netMod = require('net');
const proxyHosts = new Set(), liveSocks = new Set();
const wire = { since: Date.now(), closed: 0, conns: 0 };
function noteProxyHost(proxy) { try { proxyHosts.add(new URL(proxy).hostname.replace(/^\[|\]$/g, '')); } catch { /* строка прокси не разобралась — просто не считаем */ } }
const origConnect = netMod.Socket.prototype.connect;
netMod.Socket.prototype.connect = function (...args) {
  try {
    let o = args[0]; if (Array.isArray(o)) o = o[0];
    const host = o && typeof o === 'object' ? o.host : typeof args[1] === 'string' ? args[1] : '';
    if (host && proxyHosts.has(String(host)) && !liveSocks.has(this)) {
      liveSocks.add(this); wire.conns++;
      this.once('close', () => { liveSocks.delete(this); wire.closed += (this.bytesRead || 0) + (this.bytesWritten || 0); });
    }
  } catch { /* счётчик не должен мешать соединению */ }
  return origConnect.apply(this, args);
};
const wireTotal = () => { let n = wire.closed; for (const k of liveSocks) n += (k.bytesRead || 0) + (k.bytesWritten || 0); return n; };

function agentFor(proxy) {
  if (!proxy) return undefined;
  noteProxyHost(proxy);
  return /^socks/i.test(proxy) ? new SocksProxyAgent(proxy) : new HttpsProxyAgent(proxy);
}
// Соединения для чтения держим открытыми и используем повторно: каждое новое соединение через прокси — это ещё и обмен ключами (несколько килобайт трафика и секунда-две времени).
// Запросы с телом (покупка, обмен) всегда идут по свежему соединению: оборванное старое нельзя отличить от отправленного запроса.
const keepAgents = new Map();
// «Тёплое» соединение: через этот прокси только что (до 6 секунд назад) пришёл ответ, значит открытое соединение живое.
// По нему можно отправить и запрос с телом: новое соединение стоит около 8 КБ трафика (проба 01.01.2027), а покупка из пяти карточек открывала их пять подряд.
// Повторов для запросов с телом по-прежнему нет.
const warmAt = new Map();
const isWarm = (proxy) => !!proxy && keepAgents.has(proxy) && Date.now() - (warmAt.get(proxy) || 0) < 6000;
function keepAgentFor(proxy) {
  if (!proxy) return undefined;
  let a = keepAgents.get(proxy);
  if (!a) {
    noteProxyHost(proxy);
    if (keepAgents.size > 4000) { for (const x of keepAgents.values()) { try { x.destroy(); } catch { /* */ } } keepAgents.clear(); }
    const o = { keepAlive: true, maxSockets: 2, maxFreeSockets: 1, timeout: 20000 };
    a = /^socks/i.test(proxy) ? new SocksProxyAgent(proxy, o) : new HttpsProxyAgent(proxy, o);
    keepAgents.set(proxy, a);
  }
  return a;
}

/** Запрос через прокси аккаунта; opts.form — тело POST в виде формы. Возвращает {status, body, location} */
// учёт трафика через прокси: сколько байт пришло и ушло по видам запросов (прокси оплачиваются по трафику)
const traffic = { since: Date.now(), total: 0, conns: 0, by: {} };
function trafficKind(url) {
  const u = String(url);
  if (/\/badges/.test(u)) return 'значки';
  if (/\/gamecards\//.test(u)) return 'страница игры';
  if (/\/inventory\//.test(u)) return 'инвентарь';
  if (/\/market\/pricehistory/.test(u)) return 'история продаж';
  if (/\/market\/priceoverview/.test(u)) return 'радар цен';
  if (/\/market\//.test(u)) return 'площадка';
  if (/store\.steampowered|checkout/.test(u)) return 'магазин';
  if (/api\.steampowered/.test(u)) return 'API Steam';
  if (/mobileconf|tradeoffer/.test(u)) return 'обмены и подтверждения';
  return 'прочее';
}
// живая статистика сети: сколько запросов прошло, сколько оборвалось, как быстро отвечают прокси
const net = { since: Date.now(), ok: 0, fail: 0, timeouts: 0, retried: 0, ms: [], byProxy: new Map() };
function noteNet(proxy, ok, ms, err) {
  if (ok) { net.ok++; net.ms.push(ms); if (net.ms.length > 3000) net.ms.splice(0, 1000); } else { net.fail++; if (/timeout/i.test(err)) net.timeouts++; }
  if (!proxy) return;
  const p = net.byProxy.get(proxy) || { ok: 0, fail: 0, streak: 0 };
  if (ok) { p.ok++; p.streak = 0; } else { p.fail++; p.streak++; }
  net.byProxy.set(proxy, p);
}
/** Запрос с повтором: чтение (GET/HEAD) при обрыве или таймауте повторяется ещё раз — прокси моргают. Запросы с телом (покупка, обмен) не повторяются никогда. */
// ---------- предохранители ----------
// Steam режет тех, кто стучится часто. Каждый вид запроса к Steam идёт не чаще заданного шага на один аккаунт, с небольшим случайным разбросом.
// Получили отказ 429 на действии с площадкой — этот вид действий встаёт на паузу для всех аккаунтов, и никто не долбится.
// Шаги взяты из ASF (подтверждения 10 с, инвентарь 4 с, обычные запросы 0,3 с) и из опыта площадки (около 12 лотов в минуту — потолок).
const GUARDS = [
  { kind: 'sell', re: /\/market\/sellitem/, gap: 6000, jitter: 2500, perHour: 90, breaker: 30 * 60000 },
  { kind: 'unlist', re: /\/market\/removelisting/, gap: 3000, jitter: 1500, perHour: 150, breaker: 30 * 60000 },
  { kind: 'buy', re: /\/market\/(createbuyorder|cancelbuyorder|buylisting)/, gap: 4000, jitter: 1500, perHour: 60, breaker: 30 * 60000 },
  { kind: 'conf', re: /\/mobileconf\/getlist/, gap: 10000, jitter: 1000, perHour: 0, breaker: 0 },
  { kind: 'trade', re: /\/tradeoffer\/new\/send/, gap: 5000, jitter: 2000, perHour: 60, breaker: 20 * 60000 },
  { kind: 'accept', re: /\/tradeoffer\/\d+\/(accept|decline|cancel)/, gap: 3000, jitter: 1000, perHour: 400, breaker: 20 * 60000 },
  { kind: 'inv', re: /\/inventory\//, gap: 4000, jitter: 500, perHour: 0, breaker: 0 },
  { kind: 'web', re: /^https:\/\/(steamcommunity\.com|store\.steampowered\.com)\//, gap: 300, jitter: 0, perHour: 0, breaker: 0 },
];
const guard = { last: new Map(), hour: new Map(), open: new Map(), trips: [] };      // open: вид → до какого времени пауза
const guardKind = (url) => GUARDS.find((g) => g.re.test(url)) || null;
const guardWho = (opts) => { const m = /steamLoginSecure=(\d{17})/.exec(opts.cookie || ''); return m ? m[1] : 'p:' + (opts.proxy || 'direct'); };
/** решение предохранителя без ожидания (для проверок): {wait, error} */
function guardCheck(url, opts = {}, now = Date.now()) {
  const g = guardKind(url);
  if (!g || opts.noGuard) return { wait: 0 };
  const until = guard.open.get(g.kind) || 0;
  if (g.breaker && now < until && !opts.probe) return { error: `пауза после отказа Steam (${g.kind}) до ${new Date(until).toTimeString().slice(0, 5)}` };
  const key = g.kind + '|' + guardWho(opts);
  if (g.perHour) { const h = (guard.hour.get(key) || []).filter((t) => now - t < 3600000); guard.hour.set(key, h); if (h.length >= g.perHour && !opts.probe) return { error: `лимит ${g.perHour} в час на аккаунт (${g.kind}) исчерпан` }; }
  return { wait: Math.max(0, (guard.last.get(key) || 0) + g.gap - now), g, key };
}
async function guardBefore(url, opts) {
  const c = guardCheck(url, opts);
  if (c.error) throw new Error(c.error);
  if (!c.g) return;
  const at = Date.now() + c.wait + (c.g.jitter ? Math.floor(Math.random() * c.g.jitter) : 0);
  guard.last.set(c.key, at);      // место в очереди занимаем сразу, чтобы параллельные запросы встали друг за другом
  if (c.g.perHour) guard.hour.get(c.key).push(at);
  if (at > Date.now()) await sleep(at - Date.now());
}
function guardAfter(url, opts, status) {
  const g = guardKind(url);
  if (!g || !g.breaker || opts.noGuard) return;
  if (status === 429) { guard.open.set(g.kind, Date.now() + g.breaker); guard.trips.push({ at: Date.now(), kind: g.kind }); if (guard.trips.length > 100) guard.trips.shift(); }
  else if (status === 200 && opts.probe) guard.open.delete(g.kind);      // дозор увидел, что Steam снова принимает
}
setInterval(() => { const now = Date.now(); for (const [k, t] of guard.last) if (now - t > 2 * 3600000) guard.last.delete(k); for (const [k, h] of guard.hour) { const f = h.filter((t) => now - t < 3600000); if (f.length) guard.hour.set(k, f); else guard.hour.delete(k); } }, 15 * 60000).unref();
// Входы: как LoginLimiterDelay в ASF — один аккаунт входит не чаще раза в 15 секунд, с одного адреса входы идут с шагом 3 секунды.
const loginLast = new Map();
async function loginGate(acc) {
  const now = Date.now(), ka = 'a:' + acc.login, kp = 'p:' + (acc.proxy || 'direct');
  const at = Math.max(now, (loginLast.get(ka) || 0) + 15000, (loginLast.get(kp) || 0) + 3000);
  loginLast.set(ka, at); loginLast.set(kp, at);
  if (loginLast.size > 60000) for (const [k, t] of loginLast) if (now - t > 600000) loginLast.delete(k);
  if (at > now) await sleep(at - now);
}
const guardState = () => ({ paused: Object.fromEntries([...guard.open].filter(([, t]) => t > Date.now())), trips: guard.trips.slice(-10) });

async function httpRequest(url, opts = {}) {
  await guardBefore(url, opts);
  const r = await httpRequestRaw(url, opts);
  guardAfter(url, opts, r.status);
  return r;
}
async function httpRequestRaw(url, opts = {}) {
  const tries = opts.form ? 1 : Math.max(1, opts.tries || 2);
  for (let i = 0; ; i++) {
    const t0 = Date.now();
    try { const r = await httpOnce(url, opts); if (r.status === 407) { noteNet(opts.proxy, false, 0, 'HTTP 407'); const p = net.byProxy.get(opts.proxy); if (p) p.auth = (p.auth || 0) + 1; } else noteNet(opts.proxy, true, Date.now() - t0); return r; }
    catch (e) {
      noteNet(opts.proxy, false, 0, String(e.message || e));
      if (i >= tries - 1 || !/timeout|ECONNRESET|ECONNREFUSED|EPIPE|socket hang up|EAI_AGAIN|unexpected end/i.test(String(e.message || e))) throw e;
      net.retried++; await sleep(1500);
    }
  }
}
function httpOnce(url, { cookie = '', proxy = '', timeout = 30000, form = null, headers = {}, method = '', headersOnly = false } = {}) {
  return new Promise((resolve, reject) => {
    const body = form ? new URLSearchParams(form).toString() : null;
    const req = https.request(url, {
      method: method || (form ? 'POST' : 'GET'),
      agent: (form || headersOnly) && !isWarm(proxy) ? agentFor(proxy) : keepAgentFor(proxy),
      // Ответы просим сжатыми: страница значков — сотни килобайт, через медленный прокси несжатая не успевала за 30 с (отсюда «читаю значки: timeout»)
      headers: { Cookie: cookie, 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131 Safari/537.36', 'Accept-Language': 'en-US,en;q=0.9', 'Accept-Encoding': 'gzip, deflate',
        ...(form ? { 'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8', 'Content-Length': Buffer.byteLength(body) } : {}), ...headers },
    }, (res) => {
      const enc = String(res.headers['content-encoding'] || '').toLowerCase();
      if (proxy && !headersOnly) res.once('end', () => { if (warmAt.size > 6000) warmAt.clear(); warmAt.set(proxy, Date.now()); });
      // headersOnly: нужны только заголовки ответа (отметка в cookie) — соединение рвём сразу, тело страницы в сотни килобайт не качаем
      if (headersOnly) { resolve({ status: res.statusCode, body: '', location: res.headers.location || '', setCookie: res.headers['set-cookie'] || [] }); req.destroy(); return; }
      const noBody = method === 'HEAD' || res.statusCode === 204 || res.statusCode === 304;      // у таких ответов тела нет — распаковывать нечего
      const out = noBody ? res : enc === 'gzip' ? res.pipe(zlib.createGunzip()) : enc === 'deflate' ? res.pipe(zlib.createInflate()) : res;
      let data = '';
      out.setEncoding('utf8');
      out.on('data', (c) => { data += c; });
      out.on('error', reject); res.on('error', reject);
      out.on('end', () => resolve({ status: res.statusCode, body: data, location: res.headers.location || '', setCookie: res.headers['set-cookie'] || [] }));
    });
    req.setTimeout(timeout, () => req.destroy(new Error('timeout')));
    const hard = setTimeout(() => req.destroy(new Error('timeout')), timeout + 15000);      // прокси может молча не соединиться — тогда обычный таймаут не сработает
    req.on('close', () => clearTimeout(hard));
    req.on('socket', (sock) => {
      if (!sock.listenerCount('error')) sock.on('error', () => {});
      if (!proxy) return;
      // трафик считаем по самому соединению: сколько байт реально ушло и пришло, вместе с обменом ключами и заголовками
      const r0 = sock.bytesRead || 0, w0 = sock.bytesWritten || 0, fresh = !req.reusedSocket;
      let counted = false;
      const count = () => {
        if (counted) return; counted = true;
        const k = trafficKind(url), t = traffic.by[k] || (traffic.by[k] = { n: 0, bytes: 0 });
        let n = Math.max(0, (sock.bytesRead || 0) - r0) + Math.max(0, (sock.bytesWritten || 0) - w0);
        if (fresh) { n += 8000; traffic.conns++; }      // новое соединение: запрос к прокси и обмен ключами со Steam идут до этого счётчика — около 8 КБ (замер по проводу 01.01.2027)
        t.n++; t.bytes += n; traffic.total += n;
      };
      req.on('close', count);
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}
const httpGet = (url, opts) => httpRequest(url, opts);

/** Разбор страницы значков: [{appid, name, remaining}] только для игр, где карточки ещё падают */
function parseBadges(html) {
  const out = [];
  const rows = html.split(/<div class="badge_row[\s"]/).slice(1);
  for (const row of rows) {
    const app = row.match(/\/gamecards\/(\d+)/);
    const rem = row.match(/progress_info_bold">\s*(\d+)\s+card drops? remaining/i);
    if (!app || !rem) continue;
    const title = row.match(/<div class="badge_title">\s*([\s\S]*?)(?:&nbsp;|<span|<\/div>)/);
    out.push({ appid: Number(app[1]), name: title ? title[1].replace(/<[^>]+>/g, '').trim() : String(app[1]), remaining: Number(rem[1]) });
  }
  const pages = [...html.matchAll(/[?&]p=(\d+)/g)].map((m) => Number(m[1]));
  return { games: out.filter((g) => g.remaining > 0), pages: pages.length ? Math.max(...pages) : 1, looksLikeBadges: /badge_row|badges_sheet|profile_badges/.test(html) };
}

/** Сколько карточек осталось выбить на аккаунте — по всем страницам значков */
async function fetchDrops(steamid, cookie, proxy) {
  const all = [];
  let pages = 1, base = '';
  for (let p = 1; p <= pages && p <= 20; p++) {
    // Steam часто отвечает перенаправлением: на адрес с именем профиля (/id/имя/badges) — идём следом, но только внутри steamcommunity.com
    let url = `${base || `https://steamcommunity.com/profiles/${steamid}`}/badges/?l=english&p=${p}`, r = null;
    for (let hop = 0; hop < 4; hop++) {
      r = await httpGet(url, { cookie, proxy });
      if (![301, 302, 303, 307].includes(r.status) || !r.location) break;
      const to = new URL(r.location, url);
      if (/\/login/i.test(to.pathname)) throw new Error('веб-сессия не принята (перенаправило на вход)');
      if (to.hostname !== 'steamcommunity.com') throw new Error('значки: перенаправило на чужой адрес ' + to.hostname);
      const where = to.pathname.replace(/\d{17}/, '…').slice(0, 60);
      if (!/\/badges\/?$/i.test(to.pathname)) throw new Error(/\/edit|welcome|setup/i.test(to.pathname) ? `профиль сообщества не настроен (перенаправило на ${where})` : `значки: перенаправило на ${where}`);
      base = to.origin + to.pathname.replace(/\/badges\/?$/i, '');            // запоминаем настоящий адрес профиля для следующих страниц
      if (!to.searchParams.has('l')) to.searchParams.set('l', 'english');
      if (!to.searchParams.has('p')) to.searchParams.set('p', String(p));
      url = to.toString();
    }
    if (r.status !== 200) throw new Error('значки: HTTP ' + r.status + (r.location ? ' → ' + String(r.location).replace(/\d{17}/, '…').slice(0, 70) : ''));
    const parsed = parseBadges(r.body);
    if (p === 1 && !parsed.looksLikeBadges) throw new Error('страница значков не распознана');
    all.push(...parsed.games);
    pages = parsed.pages;
    if (p < pages) await sleep(1500);
  }
  return all;
}

/**
 * Вход в аккаунт. Возвращает {user, steamid, cookie, refreshToken}.
 * opts: {dataDir, timeoutSec}
 */
async function login(acc, opts, useToken = true) {
  await loginGate(acc);
  return loginRaw(acc, opts, useToken);
}
function loginRaw(acc, opts, useToken = true) {
  return new Promise((resolve, reject) => {
    const o = { autoRelogin: !!opts.prime, dataDirectory: opts.dataDir };   // в долгом фарме купленных игр — входить заново самому
    if (acc.proxy) { noteProxyHost(acc.proxy); o[/^socks/i.test(acc.proxy) ? 'socksProxy' : 'httpProxy'] = acc.proxy; }
    const user = new SteamUser(o);
    let settled = false, newToken = '';
    const fail = (err) => {
      if (settled) return; settled = true; clearTimeout(timer);
      try { user.logOff(); } catch { /* */ }
      user.removeAllListeners(); user.on('error', () => {});
      reject(new Error(err));
    };
    const timer = setTimeout(() => fail('timeout'), (opts.timeoutSec || 45) * 1000);
    user.on('refreshToken', (t) => { newToken = t; });
    user.on('error', (e) => {
      if (useToken && acc.refreshToken && !settled) {          // токен протух — пробуем обычный вход
        settled = true; clearTimeout(timer);
        try { user.logOff(); } catch { /* */ }
        user.removeAllListeners(); user.on('error', () => {});
        acc.refreshToken = '';
        return login(acc, opts, false).then(resolve, reject);
      }
      fail(eres(e));
    });
    user.on('loggedOn', () => { try { user.setPersona(SteamUser.EPersonaState.Invisible); user.webLogOn(); } catch (e) { fail(e.message); } });
    user.on('webSession', (sessionID, cookies) => {
      if (settled) return; settled = true; clearTimeout(timer);
      user.removeAllListeners('error'); user.on('error', () => {});
      const cookie = cookies.map((c) => c.split(';')[0]).join('; ');
      acc.web = { cookie, steamid: user.steamID.getSteamID64(), at: Date.now() };      // ключ веб-сессии живёт около суток: с ним следующие веб-действия идут без нового входа (вход — 20–27 КБ трафика)
      resolve({ user, steamid: user.steamID.getSteamID64(), cookie, refreshToken: newToken });
    });
    if (useToken && acc.refreshToken) user.logOn({ refreshToken: acc.refreshToken });
    else if (!acc.shared_secret) fail('нет maFile');
    else user.logOn({ accountName: acc.login, password: acc.password, twoFactorCode: SteamTotp.generateAuthCode(acc.shared_secret) });
  });
}

/**
 * Фарм в уже открытой сессии s (её вернул login).
 * opts: {scanOnly, onlyApps: [appid] | null, checkEveryMin, maxHoursPerGame, onState(text), shouldStop()}
 * Возвращает {drops: [{appid,name,remaining}], dropped, stopped?}
 */
/** сколько карточек ещё выпадет в одной игре — со страницы самой игры (она знает это и про игру, которой нет в списке значков); null — не прочиталось */
async function fetchGameDrops(steamid, cookie, proxy, appid, memo = null) {
  // memo.base — настоящий адрес профиля (/id/имя), выученный по первой переадресации: дальше спрашиваем сразу его, без лишнего запроса
  let url = `${(memo && memo.base) || `https://steamcommunity.com/profiles/${steamid}`}/gamecards/${appid}/?l=english`, r = null;
  for (let hop = 0; hop < 4; hop++) {
    r = await httpGet(url, { cookie, proxy });
    if (![301, 302, 303, 307].includes(r.status) || !r.location) break;
    const to = new URL(r.location, url);
    if (to.hostname !== 'steamcommunity.com' || /\/login/i.test(to.pathname)) return null;
    if (!to.searchParams.has('l')) to.searchParams.set('l', 'english');
    if (memo) { const m = /^(.*)\/gamecards\/\d+\/?$/i.exec(to.origin + to.pathname); if (m) memo.base = m[1]; }
    url = to.toString();
  }
  if (!r || r.status !== 200) return null;
  const m = /(\d+)\s+card drops? remaining/i.exec(r.body);
  if (m) return Number(m[1]);
  return /No card drops remaining/i.test(r.body) ? 0 : null;
}
async function farmSession(s, acc, opts) {
  const state = (t) => opts.onState && opts.onState(t);
  const only = opts.onlyApps && opts.onlyApps.length ? new Set(opts.onlyApps.map(Number)) : null;
  let lost = null, gotItems = false;
  let fatal = false, lostAt = 0, playing = [];
  const onErr = (e) => { lost = eres(e); fatal = true; }, onDisc = () => { lost = lost || 'связь потеряна'; lostAt = lostAt || Date.now(); }, onItems = (n) => { if (n > 0) gotItems = true; };
  // связь через прокси рвётся: steam-user сам входит заново — тогда продолжаем, а не бросаем многочасовой фарм
  const onBack = () => { if (!fatal) { lost = null; lostAt = 0; try { if (playing.length) s.user.gamesPlayed(playing); } catch { /* */ } } };
  const gone = () => !!lost && (fatal || Date.now() - lostAt > 5 * 60000);          // ждём возврата связи до 5 минут
  const play = (ids) => { playing = ids; s.user.gamesPlayed(ids); };
  s.user.on('error', onErr); s.user.on('disconnected', onDisc); s.user.on('newItems', onItems); s.user.on('loggedOn', onBack);
  let dropped = 0, drops = [];
  const skipped = new Set();
  try {
    let before = null, current = null, since = 0;
    // Только что купленные игры: Steam не отдаёт карточки, пока в игре не наиграно 2 часа (правило для покупок, которые ещё можно вернуть).
    // Проверено 31.12.2026: за 2 часа фарма по одной игре не выпало ни одной карточки. Поэтому сначала набираем по 2 часа во всех купленных играх сразу.
    if (opts.prime && only && !opts.scanOnly) {
      const NEED = 125; let played = new Map();
      if (opts.played) played = opts.played;      // список игр уже прочитан вызывающим — второй раз не спрашиваем
      else try { const r = await s.user.getUserOwnedApps(s.user.steamID, { includePlayedFreeGames: true, includeFreeSub: false }); played = new Map(((r && r.apps) || []).map((x) => [Number(x.appid), Number(x.playtime_forever) || 0])); } catch { /* время неизвестно — набираем полностью */ }
      const need = [...only].filter((id) => (played.get(id) || 0) < NEED).slice(0, 30);
      if (need.length) {
        const mins = NEED - Math.min(...need.map((id) => played.get(id) || 0)), until = Date.now() + mins * 60000;
        play(need);
        while (Date.now() < until) {
          state(`набираю 2 часа в ${need.length} играх сразу, осталось ${Math.ceil((until - Date.now()) / 60000)} мин`);
          if (gone()) throw new Error(lost);
          if (opts.shouldStop && opts.shouldStop()) return { drops, dropped, stopped: true };
          await sleep(5000);
        }
        play([]); await sleep(5000);
      }
    }
    const known = new Map(), names = new Map(), memo = {}; let readFails = 0, scanned = false;      // для купленных игр: последнее известное число карточек со страницы игры
    for (;;) {
      if (opts.prime && only && scanned) {
        // Экономный круг: весь список значков уже прочитан. Счётчик меняется только у игры, в которую сейчас играем,
        // поэтому спрашиваем одну её страницу (и те, что ещё ни разу не прочитались), а не все игры заново.
        const ask = [...only].filter((id) => !known.has(id) || (opts.fast ? known.get(id) > 0 : current && id === current.appid));
        if (ask.length) state('проверяю карточки');
        for (const id of ask) {
          let n = null; try { n = await fetchGameDrops(s.steamid, s.cookie, acc.proxy, id, memo); } catch { /* прокси моргнул — остаёмся на прошлом числе */ }
          if (n != null) known.set(id, n);
          if (ask.length > 1) await sleep(1200);
        }
        drops = [...only].filter((id) => known.get(id) > 0).map((id) => ({ appid: id, name: names.get(id) || 'игра ' + id, remaining: known.get(id) }));
      } else {
      state('читаю значки');
      try { drops = await fetchDrops(s.steamid, s.cookie, acc.proxy); readFails = 0; scanned = true; }
      catch (e) { if (!opts.prime || ++readFails > 6) throw e; await sleep(8000); }     // прокси моргнул — работаем по прошлым данным
      if (opts.prime && only) {
        // купленных игр может не быть в списке значков — спрашиваем страницу каждой игры
        const listed = new Set(drops.map((g) => g.appid));
        for (const g of drops) if (only.has(g.appid)) { known.set(g.appid, g.remaining); names.set(g.appid, g.name); }
        for (const id of only) {
          if (listed.has(id)) continue;
          let n = null; try { n = await fetchGameDrops(s.steamid, s.cookie, acc.proxy, id, memo); } catch { /* */ }
          if (n != null) known.set(id, n);
          if (known.get(id) > 0) drops.push({ appid: id, name: 'игра ' + id, remaining: known.get(id) });
          await sleep(1200);
        }
      }
      }
      const mine = only ? drops.filter((g) => only.has(g.appid)) : drops;
      const total = mine.reduce((n, g) => n + g.remaining, 0);
      if (before != null && total < before) { dropped += before - total; if (opts.onDrop) opts.onDrop(dropped); }
      before = total;
      if (opts.scanOnly) break;
      const todo = mine.filter((g) => !skipped.has(g.appid));
      if (!todo.length) break;
      if (opts.fast && todo.length > 1) {
        // Опыт «быстрый фарм»: 5 минут играем во все оставшиеся игры сразу, потом по 8 секунд в каждую отдельно.
        // Так делает «быстрый режим» Idle Master: Steam пересчитывает выпадение, когда игра закрывается.
        const ids = todo.map((g) => g.appid);
        state(`быстрый режим: ${ids.length} игр сразу, осталось карточек ${total}`);
        gotItems = false; current = null;
        for (let round = 0; round < 3 && !gotItems; round++) {
          play(ids);
          const till = Date.now() + 5 * 60000;
          while (Date.now() < till && !gotItems) { if (gone()) throw new Error(lost); if (opts.shouldStop && opts.shouldStop()) return { drops, dropped, stopped: true }; await sleep(2000); }
          for (const id of ids) { if (gotItems) break; play([id]); await sleep(8000); }
          play([]); await sleep(1500);
        }
        if (gotItems) await sleep(4000);
        continue;
      }
      const next = current && todo.find((g) => g.appid === current.appid) || todo[0];
      if (!current || current.appid !== next.appid) { current = next; since = Date.now(); play([next.appid]); }
      else {
        if (next.remaining < current.remaining) since = Date.now();                       // карточка выпала — отсчёт заново
        else if (Date.now() - since > (opts.maxHoursPerGame || 8) * 3600e3) { skipped.add(next.appid); current = null; continue; } // игра не отдаёт карточки
        current = next;
      }
      state(`фармит ${next.name}, осталось ${next.remaining} (всего ${total})`);
      // ждём либо уведомления о новом предмете, либо очередной плановой проверки
      gotItems = false;
      const until = Date.now() + (opts.checkEveryMin || 10) * 60000;
      while (Date.now() < until && !gotItems) {
        if (gone()) throw new Error(lost);
        if (opts.shouldStop && opts.shouldStop()) return { drops, dropped, stopped: true };
        await sleep(2000);
      }
      if (gotItems) await sleep(5000);
    }
    return { drops, dropped };
  } finally {
    try { s.user.gamesPlayed([]); } catch { /* */ }
    s.user.removeListener('error', onErr); s.user.removeListener('disconnected', onDisc); s.user.removeListener('newItems', onItems); s.user.removeListener('loggedOn', onBack);
  }
}

function closeSession(s) {
  if (!s || !s.user) return;      // сохранённая веб-сессия: соединения со Steam нет, закрывать нечего
  try { s.user.logOff(); } catch { /* */ }
  s.user.removeAllListeners(); s.user.on('error', () => {});
}
/** сохранённая веб-сессия аккаунта, если она моложе maxHours; иначе null. Годится только для веб-запросов: кошелька и игры в ней нет. */
function savedWeb(acc, maxHours = 12) {
  const w = acc && acc.web;
  if (!w || !w.cookie || !w.steamid || Date.now() - (w.at || 0) > maxHours * 3600e3) return null;
  return { user: null, steamid: w.steamid, cookie: w.cookie, refreshToken: '', saved: true };
}

/** Фарм одного аккаунта целиком: вход, фарм, выход. opts — как у farmSession плюс {dataDir, timeoutSec} */
async function farmAccount(acc, opts) {
  if (opts.onState) opts.onState('вход');
  const s = await login(acc, opts);
  if (s.refreshToken) acc.refreshToken = s.refreshToken;
  acc.steamid = s.steamid;
  try { return await farmSession(s, acc, opts); } finally { closeSession(s); }
}

module.exports = { guardCheck, guardState, guardKind, net, traffic, wire, wireTotal, savedWeb, fetchGameDrops, farmAccount, farmSession, closeSession, fetchDrops, parseBadges, login, httpGet, httpRequest, sleep, eres };
