#!/usr/bin/env node
/*
 * Слежка за Steam: новые наборы карточек, дешёвые ключи на игры с карточками,
 * новые игры с предметами на торговой площадке. Результат — веб-страница.
 *
 * Node 18+, без зависимостей.
 *   node watch.js run      один проход: собрать данные, обновить public/index.html
 *   node watch.js serve    только отдавать страницу
 *   node watch.js loop     отдавать страницу и делать проход каждые N часов (режим для сервера)
 *
 * Настройки — в config.json рядом со скриптом (создаётся при первом запуске).
 */
'use strict';
const fs = require('fs');
const path = require('path');
const http = require('http');
const crypto = require('crypto');

const DIR = __dirname;
const DATA = path.join(DIR, 'data');
const PUB = path.join(DIR, 'public');
const CFG_FILE = path.join(DIR, 'config.json');
const STATE_FILE = path.join(DATA, 'state.json');

const DEFAULTS = {
  usdRub: 77,                 // курс доллара
  tf2KeyCashUsd: 1.85,        // за сколько реально уходит ключ TF2
  tf2KeyMarketUsd: 2.30,      // цена ключа TF2 на площадке Steam
  botSetsPerKey: 9.5,         // массовый курс ботов: наборов за ключ
  maxKeyPriceRub: 40,         // ключи дороже не рассматриваем
  newGameDays: 90,            // «новая игра» — вышла не раньше чем N дней назад
  storeTags: { Trading: 4202, Idler: 615955, Clicker: 379975 },  // какие метки магазина Steam просматривать
  upcomingDays: 60,           // показывать игры, которые выйдут в ближайшие N дней
  storeCountry: 'ru',         // в чьих ценах смотреть магазин Steam (регион аккаунтов): ru, us, kz, tr…
  ownedAppids: [357070],      // игры, которые уже есть и выбиты на аккаунтах (357070 — UBERMOSH); в расчёт не идут
  watchPackages: [95016, 96994, 66335, 82862, 76949],   // наборы Steam, которые проверяются всегда (95016 — UBERMOSH Collection, 96994 — NUKGAMES PACK)
  priceCacheHours: 5,          // сколько часов верить запомненной цене игры; меньше интервала сбора — значит, каждый сбор цены перечитываются
  packageChecksPerRun: 250,    // у скольких лучших игр за проход искать наборы (пакеты) с ними
  marketChecksPerRun: 60,     // сколько игр проверять на площадке за проход
  runEveryHours: 6,
  port: 8787,
  host: '127.0.0.1',          // 0.0.0.0 — открыть наружу (тогда обязателен пароль)
  user: 'admin',
  password: '',               // пароль на страницу; пустой = без пароля, только с самого сервера
  steamApiKey: '',            // необязательно: ключ Steam Web API для точной проверки дропа за время
};
if (!fs.existsSync(CFG_FILE)) fs.writeFileSync(CFG_FILE, JSON.stringify(DEFAULTS, null, 2));
const CFG = { ...DEFAULTS, ...JSON.parse(fs.readFileSync(CFG_FILE, 'utf8')) };
// Наборы и игры, которые проверяются всегда. Встроенный список дополняет то, что записано в config.json:
// файл создаётся при первом запуске и сам новых номеров не получает.
const BUILTIN_PACKAGES = [95016, 96994, 66335, 82862, 76949,      // UBERMOSH Collection, NukGames Pack, EDGE&TRIGGER, JRPG Bundle, Labyronia
  76471, 55062, 57773, 218803, 76911, 126366];                    // Daedalic Gigantic, Daedalic Armageddon, Shadows of War, Reflex, Ino, Lurk
const BUILTIN_APPS = [806140, 546980, 400740, 594810, 1363850, 502210, 314830];   // Achievement printer, Midnight Carnival, VERGE:Lost chapter, Color Jumper, THE IMPOSSIBLE, Super Markup Man, Blackguards 2
CFG.watchPackages = [...new Set([...(CFG.watchPackages || []), ...BUILTIN_PACKAGES].map(Number))];
CFG.watchApps = [...new Set([...(CFG.watchApps || []), ...BUILTIN_APPS].map(Number))];
fs.mkdirSync(DATA, { recursive: true });
fs.mkdirSync(PUB, { recursive: true });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const now = () => Date.now();
const DAY = 86400e3;
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131 Safari/537.36';
const num = (s) => Number(String(s).replace(/\s/g, '').replace(',', '.'));
const r2 = (x) => (x == null || isNaN(x) ? null : Math.round(x * 100) / 100);
function log(...a) {
  const line = new Date().toISOString().slice(0, 19).replace('T', ' ') + ' ' + a.join(' ');
  console.log(line);
  try { fs.appendFileSync(path.join(DATA, 'log.txt'), line + '\n'); } catch { /* */ }
}

const extra = { bots: null, key: null, ticket: null, vol: {} };
const sources = {}; // статус каждого источника данных — показывается внизу страницы
function mark(name, ok, note) { sources[name] = { ok, note: String(note || ''), at: now() }; }

// ---------- прокси: запросы к Steam расходятся по списку адресов, чтобы не упираться в ограничение частоты ----------
let proxyPool = [];                  // задаётся панелью: ['http://user:pass@host:port', 'socks5://…']
const proxyCool = new Map();         // «прокси|сайт» → до какого времени не трогать
let proxyTurn = 0;
const proxyStat = { viaProxy: 0, direct: 0, limited: 0, dead: 0 };
function setProxies(list) { proxyPool = Array.isArray(list) ? list.filter(Boolean) : []; }
/** во сколько раз можно сократить паузы между запросами к Steam */
const speedup = () => Math.min(Math.max(proxyPool.length, 1), 8);
const pace = (ms) => sleep(Math.ceil(ms / speedup()));
function pickProxy(host) {
  for (let i = 0; i < proxyPool.length; i++) {
    const p = proxyPool[proxyTurn++ % proxyPool.length];
    if ((proxyCool.get(p + '|' + host) || 0) < now()) return p;
  }
  return null;                       // все отдыхают
}
function proxyGetReal(url, proxy, headers, hops = 0) {
  const https = require('https');
  const agent = /^socks/i.test(proxy) ? new (require('socks-proxy-agent').SocksProxyAgent)(proxy) : new (require('https-proxy-agent').HttpsProxyAgent)(proxy);
  return new Promise((resolve, reject) => {
    const req = https.request(url, { method: 'GET', agent, headers }, (res) => {
      if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location && hops < 4) { res.resume(); return resolve(proxyGetReal(new URL(res.headers.location, url).toString(), proxy, headers, hops + 1)); }
      let data = ''; res.setEncoding('utf8');
      res.on('data', (c) => { data += c; });
      res.on('error', reject);
      res.on('aborted', () => reject(new Error('aborted')));
      res.on('end', () => resolve({ status: res.statusCode, body: data }));
    });
    req.setTimeout(30000, () => req.destroy(new Error('timeout')));
    const hard = setTimeout(() => req.destroy(new Error('timeout')), 60000);   // прокси может молча не соединиться: тогда сокета нет и обычный таймаут не сработает — сбор зависал навсегда
    req.on('close', () => clearTimeout(hard));
    req.on('socket', (sock) => { if (!sock.listenerCount('error')) sock.on('error', () => {}); });   // обрыв соединения с прокси не должен ронять программу
    req.on('error', reject);
    req.end();
  });
}
let proxyGet = proxyGetReal;
async function get(url, { json = false, tries = 3 } = {}) {
  const steam = /steampowered\.com|steamcommunity\.com/.test(url);
  const headers = { 'User-Agent': UA, 'Accept-Language': steam ? 'en-US,en;q=0.9' : 'ru,en;q=0.8' };
  const host = new URL(url).host;
  const pooled = steam && proxyPool.length > 0;          // через прокси идут только запросы к Steam: лимиты там
  const max = pooled ? Math.max(tries, Math.min(proxyPool.length, 6)) : tries;
  for (let a = 1; ; a++) {
    const proxy = pooled ? pickProxy(host) : null;
    try {
      let status, body;
      if (proxy) { const r = await proxyGet(url, proxy, headers); status = r.status; body = r.body; proxyStat.viaProxy++; }
      else { const res = await fetch(url, { headers, signal: AbortSignal.timeout(30000) }); status = res.status; body = await res.text(); proxyStat.direct++; }
      if (status === 429 || status >= 500) throw new Error(`HTTP ${status}`);
      if (status < 200 || status >= 300) { log(`  ! HTTP ${status}: ${url.slice(0, 120)}`); return null; }
      if (!json) return body;
      try { return JSON.parse(body.replace(/\0+$/, '')); } catch { log(`  ! не JSON: ${url.slice(0, 100)} — ${body.slice(0, 80).replace(/\s+/g, ' ')}`); return null; }
    } catch (e) {
      const limited = /429/.test(e.message);
      if (proxy) {
        // этот адрес упёрся в лимит или не работает — даём ему отдохнуть и сразу пробуем следующий
        proxyCool.set(proxy + '|' + host, now() + (limited ? 10 * 60e3 : /HTTP 5/.test(e.message) ? 30e3 : 3 * 60e3));
        if (limited) proxyStat.limited++; else if (!/HTTP 5/.test(e.message)) proxyStat.dead++;
        if (a >= max) { log(`  ! ${url.slice(0, 100)} — ${e.message} (через прокси, попыток ${a})`); return null; }
        await sleep(300);
        continue;
      }
      if (a >= max) { log(`  ! ${url.slice(0, 100)} — ${e.message}`); return null; }
      await sleep(limited ? (pooled ? 20000 : 45000 * a) : 4000 * a);
    }
  }
}

function loadState() {
  try { return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')); } catch {
    return { sceSeen: null, newSets: [], productApp: {}, keysSeen: {}, market: {}, games: {}, prices: {}, appPkgs: {}, pkgs: {} };
  }
}
function saveState(st) {
  fs.writeFileSync(STATE_FILE + '.tmp', JSON.stringify(st));
  fs.renameSync(STATE_FILE + '.tmp', STATE_FILE);
}

const norm = (s) => String(s).toLowerCase()
  .replace(/&#0?39;|&apos;/g, "'").replace(/&amp;/g, '&')
  .replace(/\[[^\]]*\]|\([^)]*\)/g, ' ').replace(/18\s*\+|no\s+ru\s*\/?\s*cis|ru\s*\/\s*cis/g, ' ')
  .replace(/\b(steam key|steam edition|\d{2,4}p)\b/g, ' ')
  .replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

function htmlToLines(html) {
  return html
    .replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, '\n')
    .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#0?39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .split('\n').map((s) => s.replace(/\s+/g, ' ').trim()).filter(Boolean);
}

/** сколько получит продавец, если покупатель платит buyer центов */
function sellerNet(buyer) {
  for (let s = Math.floor(buyer); s > 0; s--) {
    if (s + Math.max(1, Math.floor(s * 0.05)) + Math.max(1, Math.floor(s * 0.10)) <= buyer) return s;
  }
  return 0;
}

// ============ ИСТОЧНИК 1: база наборов карточек (steamcardexchange) ============
async function loadSce() {
  const j = await get('https://www.steamcardexchange.net/api/request.php?GetBadgePrices_Guest', { json: true });
  const rows = (j && j.data) || [];
  const byId = new Map(), byName = new Map();
  for (const r of rows) {
    if (!Array.isArray(r) || !Array.isArray(r[0])) continue;
    const appid = Number(r[0][0]), name = unesc(r[0][1]), n = Number(r[1]);
    const setUsd = Number(String(r[2]).replace(/[^\d.]/g, ''));
    if (!appid || !n || isNaN(setUsd)) continue;
    const g = { appid, name, n, setUsd };
    byId.set(appid, g);
    const k = norm(name);
    if (k) { if (!byName.has(k)) byName.set(k, []); byName.get(k).push(g); }
  }
  mark('База наборов карточек', byId.size > 1000, `${byId.size} игр`);
  log(`База наборов: ${byId.size} игр`);
  return { byId, byName };
}

// Сигнал А: новые наборы карточек
function detectNewSets(st, sce) {
  if (!sce.byId.size) return;
  const ids = [...sce.byId.keys()];
  if (!st.sceSeen) { st.sceSeen = ids; log('Первый запуск: запомнил текущие наборы, новые появятся со следующего прохода'); return; }
  const seen = new Set(st.sceSeen);
  let added = 0;
  for (const id of ids) {
    if (seen.has(id)) continue;
    const g = sce.byId.get(id);
    st.newSets.unshift({ appid: id, name: g.name, n: g.n, firstUsd: g.setUsd, firstSeen: now() });
    added++;
  }
  st.sceSeen = ids;
  st.newSets = st.newSets.slice(0, 300);
  if (added) log(`Новых наборов карточек: ${added}`);
}

// ============ ИСТОЧНИК 2: оптовики ============
function parseBaty(html) {
  const lines = htmlToLines(html), out = [];
  const junk = /^(Купить|В корзину|Руб\.?|\.|\d+(?:[.,]\d+)?\s*(Руб\.?)?)$|Цена за|шт\./i;
  for (let i = 0; i < lines.length; i++) {
    const sm = lines[i].match(/(\d+)\s*шт\./);
    if (!sm || /Цена за\s*$/.test(lines[i].slice(0, sm.index))) continue;
    const pm = lines.slice(i, i + 6).join(' ').match(/Цена за 1 шт\.?\s*(\d+(?:[.,]\d+)?)\s*Руб/);
    if (!pm) continue;
    let j = i - 1;
    while (j >= 0 && junk.test(lines[j])) j--;
    if (j >= 0 && lines[j].length <= 140) out.push({ game: lines[j], stock: Number(sm[1]), price: num(pm[1]) });
  }
  return out;
}
function parseGamesForFarm(html) {
  const raw = htmlToLines(html), lines = [], out = [];
  for (let i = 0; i < raw.length; i++) {
    if (raw[i + 1] === '₽' && /^\d[\d ]*(?:[.,]\d{1,2})?$/.test(raw[i])) { lines.push(raw[i] + ' ₽'); i++; } else lines.push(raw[i]);
  }
  const tag = /^(Достижения|Achievements|Коллекционные карточки|Trading cards|\+1( к счетчику игр)?|-\d+%)$/i;
  for (let i = 0; i < lines.length; i++) {
    const pm = lines[i].match(/^(\d[\d ]*(?:[.,]\d{1,2})?)\s*₽$/);
    if (!pm) continue;
    let j = i - 1, cards = false;
    while (j >= 0 && tag.test(lines[j])) { if (/карточк|trading cards/i.test(lines[j])) cards = true; j--; }
    if (j < 0 || /₽|%$/.test(lines[j]) || lines[j].length > 140) continue;
    if (cards) out.push({ game: lines[j], price: num(pm[1]), stock: null });
  }
  return out;
}
function parseSteamKeyStore(html) {
  const out = [], seen = new Set();
  const re = /<a[^>]+href="([^"]*\/goods\/info\/(\d+)[^"]*)"[^>]*>([\s\S]*?)<\/a>([\s\S]{0,800}?)(\d+(?:[.,]\d{1,2})?)\s*Руб/g;
  let m;
  while ((m = re.exec(html))) {
    const name = m[3].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
    if (!name || seen.has(m[2])) continue;
    seen.add(m[2]);
    const url = m[1].startsWith('http') ? m[1] : 'https://steamkey.store' + m[1];
    out.push({ game: name, price: num(m[5]), stock: null, url });
  }
  return out;
}
const SHOPS = [
  { name: 'baty131shop', url: 'https://baty131shop.com/', parse: parseBaty },
  { name: 'gamesforfarm', url: 'https://gamesforfarm.com/', parse: parseGamesForFarm },
  { name: 'steamkey.store', url: 'https://steamkey.store/', parse: parseSteamKeyStore },
];
const SKIP_NAME = /soundtrack|\bdlc\b|\bost\b|\bpack\b|random|content|рандом|случайн|cheapest keys/i;

async function loadShops() {
  const all = [];
  for (const s of SHOPS) {
    const html = await get(s.url);
    let rows = [];
    try { rows = html ? s.parse(html) : []; } catch (e) { log(`  ! парсер ${s.name}: ${e.message}`); }
    mark('Магазин ' + s.name, rows.length > 0, `${rows.length} позиций`);
    if (html && !rows.length) fs.writeFileSync(path.join(DATA, `debug_${s.name}.txt`), htmlToLines(html).join('\n'));
    rows.forEach((r) => all.push({ shop: s.name, shopUrl: s.url, ...r }));
  }
  log(`Оптовики: ${all.length} позиций`);
  return all.filter((r) => r.price > 0 && !SKIP_NAME.test(r.game));
}

/** со страницы товара берём номер игры в Steam — так отсекаются тёзки */
async function productAppId(st, url) {
  if (url in st.productApp) return st.productApp[url];
  const html = await get(url);
  if (html == null) return undefined; // сбой сети — не кэшируем
  const m = html.match(/store\.steampowered\.com\/app\/(\d+)/);
  st.productApp[url] = m ? Number(m[1]) : 0;
  await sleep(1200);
  return st.productApp[url];
}

// Сигнал Б: ключи, на которых выходит плюс
async function detectKeys(st, sce, shops) {
  const keyRub = CFG.tf2KeyCashUsd * CFG.usdRub, w2c = CFG.tf2KeyCashUsd / CFG.tf2KeyMarketUsd;
  const out = [];
  let fetched = 0;
  const cand = shops.filter((s) => s.price <= CFG.maxKeyPriceRub && sce.byName.has(norm(s.game))).sort((a, b) => a.price - b.price);
  for (const s of cand) {
    const matches = sce.byName.get(norm(s.game));
    let g = matches[0], check = 'по названию';
    if (s.url) {
      if (!(s.url in st.productApp) && fetched >= 80) continue; // остальное — на следующем проходе
      if (!(s.url in st.productApp)) fetched++;
      const id = await productAppId(st, s.url);
      if (id === undefined) continue;
      if (id) {
        g = sce.byId.get(id);
        if (!g) continue; // на странице товара другая игра, и карточек у неё нет
        check = 'по номеру игры';
      }
    } else if (matches.length > 1) check = 'по названию, есть тёзки';
    const drops = Math.ceil(g.n / 2), perAcc = drops / g.n;
    const revMarket = drops * sellerNet(g.setUsd * 100 / g.n) / 100 * CFG.usdRub * w2c;
    const revBots = perAcc * keyRub / CFG.botSetsPerKey;
    const profit = Math.max(revMarket, revBots) - s.price;
    const id = `${s.shop}|${g.appid}`;
    if (!st.keysSeen[id]) st.keysSeen[id] = now();
    out.push({ shop: s.shop, link: s.url || s.shopUrl, game: s.game, appid: g.appid, steamName: g.name, price: s.price, stock: s.stock,
      n: g.n, setRub: r2(g.setUsd * CFG.usdRub), revMarket: r2(revMarket), revBots: r2(revBots), profit: r2(profit), check, firstSeen: st.keysSeen[id] });
  }
  out.sort((a, b) => b.profit - a.profit);
  mark('Сверка ключей с наборами', true, `${out.length} совпадений, в плюс ${out.filter((x) => x.profit > 0).length}`);
  log(`Ключи с карточками: ${out.length}, в плюс: ${out.filter((x) => x.profit > 0).length}`);
  return out;
}

// ============ ИСТОЧНИК 3: новые игры в магазине Steam + предметы на площадке ============
function parseStoreResults(html) {
  const out = [];
  const re = /<a[^>]+data-ds-appid="(\d+)"[\s\S]*?<span class="title">([\s\S]*?)<\/span>[\s\S]*?search_released[^>]*>([\s\S]*?)<\/div>/g;
  let m;
  while ((m = re.exec(html))) out.push({ appid: Number(m[1]), name: unesc(m[2].replace(/<[^>]+>/g, '').trim()), released: m[3].replace(/<[^>]+>/g, '').trim() });
  return out;
}
async function loadNewGames(st) {
  let found = 0, okAny = false;
  const queries = [];
  for (const [tagName, tagId] of Object.entries(CFG.storeTags)) {
    queries.push({ tagName, kind: 'released', url: `https://store.steampowered.com/search/results/?query=&start=0&count=100&sort_by=Released_DESC&maxprice=free&tags=${tagId}&category1=998&infinite=1&cc=us&l=english` });
    queries.push({ tagName, kind: 'upcoming', url: `https://store.steampowered.com/search/results/?query=&start=0&count=100&sort_by=Released_ASC&filter=comingsoon&tags=${tagId}&category1=998&infinite=1&cc=us&l=english` });
  }
  for (const q of queries) {
    const j = await get(q.url, { json: true });
    const rows = j && j.results_html ? parseStoreResults(j.results_html) : [];
    if (j && !rows.length) fs.writeFileSync(path.join(DATA, `debug_store_${q.tagName}_${q.kind}.txt`), JSON.stringify(j).slice(0, 20000));
    if (rows.length) okAny = true;
    for (const r of rows) {
      const t = Date.parse(r.released);
      if (isNaN(t)) continue;                                           // «Coming soon», «Q1 2027» — без точной даты не берём
      if (now() - t > CFG.newGameDays * DAY) continue;                  // старая игра
      if (t - now() > CFG.upcomingDays * DAY) continue;                 // выйдет слишком нескоро
      const g = st.games[r.appid] || (st.games[r.appid] = { appid: r.appid, firstSeen: now(), tags: [] });
      g.name = r.name; g.released = r.released; g.releasedTs = t;
      if (!g.tags.includes(q.tagName)) g.tags.push(q.tagName);
      found++;
    }
    await sleep(2000);
  }
  mark('Новинки магазина Steam', okAny, okAny ? `${Object.keys(st.games).length} игр в наблюдении` : 'ответ не разобран, см. data/debug_store_*.txt');
  log(`Игры по меткам (вышедшие и скоро выходящие): ${found}`);
}

// Сколько людей сейчас в игре — открытый адрес Steam, ключ не нужен. Рост онлайна — главный признак «выстрелившей» игры.
async function loadPlayers(st) {
  let ok = 0, bad = 0;
  for (const g of Object.values(st.games)) {
    if (g.releasedTs > now()) continue;
    const j = await get(`https://api.steampowered.com/ISteamUserStats/GetNumberOfCurrentPlayers/v1/?appid=${g.appid}`, { json: true, tries: 1 });
    const c = j && j.response && typeof j.response.player_count === 'number' ? j.response.player_count : null;
    if (c == null) { bad++; continue; }
    ok++;
    g.hist = (g.hist || []).concat([[now(), c]]).slice(-60);
    g.players = c;
    const old = g.hist.filter(([t]) => now() - t >= 20 * 3600e3).pop();   // замер примерно суточной давности
    g.growth = old && old[1] > 0 ? Math.round((c / old[1] - 1) * 100) : null;
    await pace(300);
  }
  if (ok + bad) mark('Онлайн игр (Steam)', ok > 0, `получено ${ok}, без ответа ${bad}`);
}

/** сколько предметов игры выставлено на площадке; null — не удалось понять */
function parseMarketCount(html) {
  let m = html.match(/Found\s+([\d,.\s]+?)\s+results?/i) || html.match(/"total_count"\s*:\s*(\d+)/) || html.match(/searchResults_total[^>]*>([\d,.\s]+)</);
  if (m) return Number(String(m[1]).replace(/[^\d]/g, ''));
  if (/No Listings Found|There were no items matching/i.test(html)) return 0;
  return null;
}
async function checkMarket(st) {
  const list = Object.values(st.games)
    .filter((g) => g.releasedTs <= now() && (!g.marketAt || now() - g.marketAt > DAY))
    .sort((a, b) => (a.marketAt || 0) - (b.marketAt || 0)).slice(0, CFG.marketChecksPerRun);
  let ok = 0, bad = 0, fails = 0;
  for (const g of list) {
    const html = await get(`https://steamcommunity.com/market/search?appid=${g.appid}`, { tries: 1 });
    const c = html == null ? null : parseMarketCount(html);
    if (c == null) {
      bad++; fails++;
      if (fails >= 3) { log('  площадка не отвечает (ограничение частоты) — остальные игры проверю в следующий проход'); break; }   // не ждём часами
      if (html && bad === 1) fs.writeFileSync(path.join(DATA, 'debug_market.html'), html.slice(0, 300000));
    } else {
      ok++; fails = 0;
      if (c > 0 && !g.marketSince) g.marketSince = now();
      g.marketItems = c;
    }
    g.marketAt = now();
    // точная проверка «дроп за время» — только если задан ключ Steam Web API
    if (CFG.steamApiKey && c) await checkItemDefs(g);
    await pace(3000);
  }
  if (list.length) mark('Площадка Steam (число предметов)', ok > 0, `проверено ${ok}, не разобрано ${bad}` + (bad && !ok ? ' — см. data/debug_market.html' : ''));
  // старые игры убираем из наблюдения
  for (const id of Object.keys(st.games)) {
    const g = st.games[id];
    if (g.releasedTs && now() - g.releasedTs > (CFG.newGameDays + 30) * DAY) delete st.games[id];
  }
}
async function checkItemDefs(g) {
  const meta = await get(`https://api.steampowered.com/IInventoryService/GetItemDefMeta/v1/?key=${CFG.steamApiKey}&appid=${g.appid}`, { json: true });
  const digest = meta && meta.response && meta.response.digest;
  if (!digest) { mark('Описания предметов (Web API)', false, 'нет digest в ответе'); return; }
  const defs = await get(`https://api.steampowered.com/IGameInventory/GetItemDefArchive/v1/?appid=${g.appid}&digest=${encodeURIComponent(digest)}`, { json: true });
  if (!Array.isArray(defs)) { mark('Описания предметов (Web API)', false, 'архив не разобран'); return; }
  g.playtimeDrop = defs.some((d) => d.type === 'playtimegenerator');
  g.marketableDefs = defs.filter((d) => d.marketable === true || d.marketable === 'true').length;
  mark('Описания предметов (Web API)', true, 'работает');
}

// ---------- регионы: валюты кошельков, кроме основной. Задаёт панель по своим аккаунтам ----------
let regions = [];   // [{cur:'UAH', cc:'ua', id:18}]
let demand = null;   // настоящие продажи карточек за 30 дней: {appid: {s — продаж, p — цена продажи ₽}}; задаёт панель
function setDemand(map) { demand = map && Object.keys(map).length ? map : null; }
function setRegions(list) { regions = (list || []).filter((r) => r && r.cur && r.cc && r.id).slice(0, 6); }
/** «74,50₴», «Rp 37 499», «Rp 37.499», «1.234,56» → число. Разделитель с 1–2 цифрами в конце — дробная часть, иначе разряды */
function parseAmount(text) {
  const t = String(text || '').replace(/[^\d.,]/g, '').replace(/^[.,]+|[.,]+$/g, '');
  if (!t) return null;
  const m = t.match(/^(.*)[.,](\d{1,2})$/);
  const v = m ? Number(m[1].replace(/[.,]/g, '') + '.' + m[2]) : Number(t.replace(/[.,]/g, ''));
  return Number.isFinite(v) && v > 0 ? v : null;
}
/**
 * Курс самого Steam: одна и та же вещь (ключ TF2) на площадке в двух валютах. Steam пересчитывает лот своим курсом,
 * который обновляет раз в сутки, — отношение цен и есть этот курс. Возвращает {UAH: {rub, at}}.
 */
async function loadSteamFx(st, keyRub) {
  st.steamFx = st.steamFx || {};
  if (!regions.length) return st.steamFx;
  const item = encodeURIComponent('Mann Co. Supply Crate Key');
  // рублёвую цену берём заново, вплотную к остальным: сравнивать можно только один и тот же лот
  let rub = keyRub;
  const again = await get(`https://steamcommunity.com/market/priceoverview/?appid=440&currency=5&market_hash_name=${item}`, { json: true });
  if (again && again.success && parseAmount(again.lowest_price)) rub = parseAmount(again.lowest_price);
  if (!rub) { mark('Курсы валют Steam', false, 'нет рублёвой цены ключа — сравнивать не с чем'); return st.steamFx; }
  let ok = 0;
  for (const r of regions) {
    await sleep(1500);
    const k = await get(`https://steamcommunity.com/market/priceoverview/?appid=440&currency=${r.id}&market_hash_name=${item}`, { json: true });
    const local = k && k.success ? parseAmount(k.lowest_price) : null;
    if (local) { st.steamFx[r.cur] = { rub: rub / local, at: now(), keyLocal: local, keyRub: rub }; ok++; }
  }
  mark('Курсы валют Steam', ok > 0, ok ? regions.filter((r) => st.steamFx[r.cur]).map((r) => `1 ${r.cur} = ${+(st.steamFx[r.cur].rub).toPrecision(4)} ₽`).join(', ') : 'площадка не ответила — остаются курсы Банка России');
  return st.steamFx;
}
/**
 * Когда кончается скидка: IStoreBrowseService/GetItems отдаёт по пакету дату конца акции. Ответ разбираем осторожно:
 * интерфейс не описан официально, и любое несовпадение просто оставляет дату пустой.
 */
async function loadOfferEnds(st, packs) {
  st.ends = st.ends || {};
  const ids = packs.filter((p) => p.disc > 0 && !(st.ends[p.id] && now() - st.ends[p.id].at < 6 * 3600e3)).map((p) => p.id).slice(0, 100);
  let ok = 0;
  for (let i = 0; i < ids.length; i += 25) {
    const part = ids.slice(i, i + 25);
    detail(`до какого числа скидки: ${Math.min(i + 25, ids.length)} из ${ids.length}`);
    const input = { ids: part.map((id) => ({ packageid: id })), context: { language: 'english', country_code: String(CFG.storeCountry || 'ru').toUpperCase() }, data_request: { include_basic_info: true } };
    const j = await get('https://api.steampowered.com/IStoreBrowseService/GetItems/v1/?input_json=' + encodeURIComponent(JSON.stringify(input)), { json: true });
    for (const it of (j && j.response && j.response.store_items) || []) {
      const id = Number(it.id || it.packageid), opt = it.best_purchase_option || (it.purchase_options || [])[0] || {};
      const ends = (opt.active_discounts || []).map((d) => Number(d.discount_end_date) || 0).filter((x) => x > 1e9);
      if (id) { st.ends[id] = { at: now(), end: ends.length ? Math.min(...ends) * 1000 : null }; ok++; }
    }
    await pace(1700);
  }
  if (ids.length) mark('Сроки скидок', ok > 0, ok ? `получено по ${ok} наборам из ${ids.length}` : 'Steam не отдал сроки — на странице их не будет');
  for (const p of packs) if (st.ends[p.id] && st.ends[p.id].end > now()) p.ends = st.ends[p.id].end;
}
/**
 * Лента «что изменилось»: набор ушёл в глубокую скидку, подешевел или впервые стал выгодным.
 * Сравниваем с тем, что видели в прошлый сбор; первый сбор ленту не заполняет — сравнивать не с чем.
 */
function detectNews(st, packs, games) {
  const first = !st.seenDeals;
  st.seenDeals = st.seenDeals || {}; st.news = st.news || [];
  const add = (key, kind, name, text, link) => st.news.unshift({ at: now(), key, kind, name, text, link });
  for (const [list, pre, url] of [[packs, 'sub:', (x) => `https://store.steampowered.com/sub/${x.id}/`], [games, 'app:', (x) => `https://store.steampowered.com/app/${x.appid}/`]]) {
    for (const x of list) {
      const key = pre + (x.id || x.appid), was = st.seenDeals[key], cur = { p: x.price, d: x.disc || 0, plus: x.profit > 0 };
      if (!first) {
        const tail = `${x.price} ₽${cur.d ? `, скидка ${cur.d}%` : ''}, карточки дадут ${x.rev} ₽`;
        if (!was) { if (cur.plus) add(key, 'new', x.name, `появился и сразу в плюс: ${tail}`, url(x)); }
        else if (cur.d >= 75 && was.d < 75) add(key, 'sale', x.name, `ушёл в скидку ${cur.d}% (было ${was.d}%): ${tail}`, url(x));
        else if (cur.p < was.p * 0.8) add(key, 'cheaper', x.name, `подешевел с ${was.p} до ${x.price} ₽: карточки дадут ${x.rev} ₽`, url(x));
        else if (cur.plus && !was.plus) add(key, 'plus', x.name, `стал выгодным: ${tail}`, url(x));
        else if (was.d >= 75 && cur.d < 50) add(key, 'over', x.name, `скидка кончилась: теперь ${x.price} ₽`, url(x));
      }
      st.seenDeals[key] = cur;
    }
  }
  st.news = st.news.filter((n) => now() - n.at < 14 * DAY).slice(0, 200);
  return st.news;
}

/** цены наборов в других регионах: st.pkgsR[cc][id] = {final, cur, disc, at} */
async function loadRegionPacks(st, packs) {
  if (!regions.length || !packs.length) return;
  st.pkgsR = st.pkgsR || {};
  const watch = new Set((CFG.watchPackages || []).map(Number));
  const list = packs.filter((p) => watch.has(p.id)).concat(packs.filter((p) => !watch.has(p.id)).slice(0, 15));
  const todo = [];
  for (const r of regions) for (const p of list) { const c = (st.pkgsR[r.cc] || {})[p.id]; if (!c || now() - c.at > DAY) todo.push([r, p]); }
  let n = 0, ok = 0;
  for (const [r, p] of todo) {
    detail(`цены наборов в других регионах: ${++n} из ${todo.length}`);
    const j = await get(`https://store.steampowered.com/api/packagedetails?packageids=${p.id}&cc=${r.cc}`, { json: true });
    if (!j) { await sleep(3000); continue; }
    const d = j[p.id] && j[p.id].success ? j[p.id].data : null;
    (st.pkgsR[r.cc] = st.pkgsR[r.cc] || {})[p.id] = { at: now(), final: d && d.price ? d.price.final : null, cur: d && d.price ? d.price.currency : null, disc: d && d.price ? d.price.discount_percent : 0 };
    ok++;
    await pace(1700);
  }
  if (todo.length) mark('Цены наборов по регионам', ok > 0, `регионы: ${regions.map((r) => r.cur).join(', ')}; запрошено ${ok} из ${todo.length}`);
  for (const p of packs) {
    p.regions = {};
    for (const r of regions) {
      const c = (st.pkgsR[r.cc] || {})[p.id];
      if (!c) continue;
      // валюта ответа должна совпасть с валютой кошельков: иначе регион продаёт в другой валюте и цена нам не подходит
      p.regions[r.cur] = c.final != null && c.cur === r.cur ? { local: c.final / 100, disc: c.disc } : { local: null, note: c.final == null ? 'в этом регионе не продаётся' : `продаётся за ${c.cur}` };
    }
  }
  saveState(st);
}

// ============ ИСТОЧНИК 4: цены магазина Steam — игры и наборы дешевле своих карточек ============
/** сколько рублей в кошелёк дают карточки одной игры с одного аккаунта (выпадает половина набора) */
let saneCardUsd = Infinity;   // потолок цены карточки: дешевле стоят 9 из 10 наборов базы. Выше — лоты мёртвых игр, которые никто не покупает
function cardRevenueRub(g) {
  const drops = Math.ceil(g.n / 2);
  return drops * sellerNet(Math.min(g.setUsd / g.n, saneCardUsd) * 100) / 100 * CFG.usdRub;
}
function toRub(minor, currency) {
  if (currency === 'RUB') return minor / 100;
  if (currency === 'USD') return minor / 100 * CFG.usdRub;
  return null; // другую валюту не пересчитываем
}

async function loadDeals(st, sce) {
  st.prices = st.prices || {}; st.appPkgs = st.appPkgs || {}; st.pkgs = st.pkgs || {};
  const owned = new Set((CFG.ownedAppids || []).map(Number));
  const cc = encodeURIComponent(CFG.storeCountry);
  { const per = [...sce.byId.values()].map((g) => g.setUsd / g.n).filter((x) => x > 0).sort((a, b) => a - b); saneCardUsd = per.length > 200 ? per[Math.floor(per.length * 0.9)] : Infinity; }
  // 1. цены всех игр с карточками, пачками по 50 (кэш на 12 часов)
  const need = [...sce.byId.keys()].filter((id) => !st.prices[id] || now() - st.prices[id].at > (CFG.priceCacheHours || 5) * 3600e3);
  let got = 0, failed = 0, otherCur = 0;
  for (let i = 0; i < need.length; i += 50) {
    const ids = need.slice(i, i + 50);
    const j = await get(`https://store.steampowered.com/api/appdetails?appids=${ids.join(',')}&filters=price_overview&cc=${cc}`, { json: true });
    if (!j) { failed++; if (failed >= 5 && !got) break; await sleep(3000); continue; }
    for (const id of ids) {
      const po = j[id] && j[id].success && j[id].data && j[id].data.price_overview;
      const rub = po ? toRub(po.final, po.currency) : null;
      if (po && rub == null) otherCur++;
      st.prices[id] = { p: rub, d: po ? po.discount_percent : 0, at: now() };   // p == null: бесплатная, снята с продажи или недоступна в регионе
      got++;
    }
    detail(`цены игр: ${Math.min(i + 50, need.length)} из ${need.length}`);
    if ((i / 50) % 40 === 39) { saveState(st); log(`  цены Steam: ${i + 50}/${need.length}`); }
    await pace(1700);
  }
  if (need.length) {
    mark('Цены магазина Steam', got > 0, `запрошено ${got} игр, сбоев ${failed}` + (otherCur ? `, в непонятной валюте ${otherCur} — проверь storeCountry` : ''));
    saveState(st);
  }

  // 2. одиночные игры: карточки дороже самой игры
  const games = [];
  for (const g of sce.byId.values()) {
    const pr = st.prices[g.appid];
    if (!pr || pr.p == null || pr.p <= 0 || owned.has(g.appid)) continue;
    const rev = cardRevenueRub(g);
    games.push({ appid: g.appid, name: g.name, price: r2(pr.p), disc: pr.d, n: g.n, setRub: r2(g.setUsd * CFG.usdRub), rev: r2(rev), profit: r2(rev - pr.p) });
  }
  games.sort((a, b) => b.profit - a.profit);

  // 3. наборы (пакеты), в которые входят лучшие игры: один набор — несколько игр с карточками
  // набор выгоден как раз тогда, когда игры поодиночке не окупаются, поэтому кандидатов берём по отдаче на рубль и по глубине скидки
  const cand = games.slice().sort((a, b) => b.rev / b.price - a.rev / a.price).slice(0, 500);
  for (const g of games) if (g.disc >= 75 && cand.length < 900 && !cand.includes(g)) cand.push(g);
  // от спроса: игры, чьи карточки на самом деле покупают (каждую — хотя бы раз в двое суток), по отдаче на рубль при цене настоящих продаж. Их наборы ищем первыми
  if (demand) {
    const hot = [];
    for (const g of games) {
      const dm = demand[g.appid];
      if (!dm || !(dm.p > 0) || dm.s / 30 / g.n < 0.5) continue;
      g.sales30 = dm.s; g.realRev = r2(Math.ceil(g.n / 2) * sellerNet(dm.p * 100) / 100);
      hot.push(g);
    }
    hot.sort((a, b) => b.realRev / b.price - a.realRev / a.price);
    const first = hot.slice(0, 300), seen = new Set(first);
    cand.unshift(...first); for (let i = cand.length - 1; i >= first.length; i--) if (seen.has(cand[i])) cand.splice(i, 1);
    log(`  по спросу: игр с живыми продажами карточек ${hot.length}, в поиск наборов первыми идут ${first.length}`);
  }
  { const wa = new Set(CFG.watchApps), mine = games.filter((g) => wa.has(g.appid)); for (const g of mine) { const i = cand.indexOf(g); if (i >= 0) cand.splice(i, 1); } cand.unshift(...mine); }   // игры под наблюдением — первыми
  const top = cand.filter((g) => !st.appPkgs[g.appid] || now() - st.appPkgs[g.appid].at > 3 * DAY).slice(0, CFG.packageChecksPerRun);
  let topN = 0;
  for (const g of top) {
    detail(`в какие наборы входят игры: ${++topN} из ${top.length}`);
    const j = await get(`https://store.steampowered.com/api/appdetails?appids=${g.appid}&cc=${cc}`, { json: true });
    const d = j && j[g.appid] && j[g.appid].success ? j[g.appid].data : null;
    if (!j) { await sleep(3000); continue; }
    const ids = new Set(d && Array.isArray(d.packages) ? d.packages : []);
    for (const grp of (d && d.package_groups) || []) for (const sub of grp.subs || []) if (sub.packageid) ids.add(Number(sub.packageid));
    st.appPkgs[g.appid] = { ids: [...ids], at: now() };
    await pace(1700);
  }
  const pkgIds = new Set((CFG.watchPackages || []).map(Number));          // свои наборы — первыми и всегда
  for (const g of cand) for (const id of (st.appPkgs[g.appid] ? st.appPkgs[g.appid].ids : [])) pkgIds.add(id);
  let pkgOk = 0, pkgN = 0;
  const pkgTodo = [...pkgIds].filter((id) => !(st.pkgs[id] && now() - st.pkgs[id].at < DAY)).length;
  for (const id of pkgIds) {
    if (st.pkgs[id] && now() - st.pkgs[id].at < DAY) continue;
    detail(`цены наборов: ${++pkgN} из ${pkgTodo}`);
    const j = await get(`https://store.steampowered.com/api/packagedetails?packageids=${id}&cc=${cc}`, { json: true });
    const d = j && j[id] && j[id].success ? j[id].data : null;
    if (j) { st.pkgs[id] = { at: now(), name: d ? d.name : null, apps: d ? (d.apps || []).map((a) => Number(a.id)) : [], final: d && d.price ? d.price.final : null, cur: d && d.price ? d.price.currency : null, disc: d && d.price ? d.price.discount_percent : 0 }; pkgOk++; }
    await pace(1700);
  }
  if (pkgOk) mark('Наборы магазина Steam', true, `проверено ${pkgOk} пакетов`);
  const packs = [];
  for (const id of pkgIds) {
    const pk = st.pkgs[id];
    if (!pk || pk.final == null || pk.apps.length < 2) continue;
    const price = toRub(pk.final, pk.cur);
    if (price == null || price <= 0) continue;
    const cardGames = pk.apps.map((a) => sce.byId.get(a)).filter((g) => g && !owned.has(g.appid));
    if (!cardGames.length) continue;
    const rev = cardGames.reduce((sum, g) => sum + cardRevenueRub(g), 0);
    packs.push({ id, name: pk.name, price: r2(price), disc: pk.disc, items: pk.apps.length, cardGames: cardGames.length, names: cardGames.map((g) => g.name).join(', '), appids: cardGames.map((g) => g.appid), cards: cardGames.map((g) => ({ appid: g.appid, name: g.name, n: g.n, setRub: r2(g.setUsd * CFG.usdRub) })),
      rev: r2(rev), profit: r2(rev - price), perGame: r2(price / cardGames.length) });
  }
  packs.sort((a, b) => b.profit - a.profit);
  try { await loadRegionPacks(st, packs); } catch (e) { log('Сбой в ценах по регионам:', e.message); }
  try { await loadOfferEnds(st, packs); } catch (e) { log('Сбой в сроках скидок:', e.message); }
  for (const g of cand) {
    const own = (st.appPkgs[g.appid] ? st.appPkgs[g.appid].ids : []).map((id) => ({ id, pk: st.pkgs[id] }))
      .filter((x) => x.pk && x.pk.final != null && x.pk.apps.length === 1 && x.pk.apps[0] === g.appid).sort((a, b) => a.pk.final - b.pk.final)[0];
    if (own) g.subid = own.id;
  }
  saveState(st);
  log(`Скидки: игр с ценой ${games.length}, в плюс ${games.filter((g) => g.profit > 0).length}; наборов ${packs.length}, в плюс ${packs.filter((p) => p.profit > 0).length}`);
  try { extra.news = detectNews(st, packs, games.filter((g) => g.profit > -g.price * 0.5 || g.disc >= 75)); } catch (e) { log('Сбой в ленте изменений:', e.message); }
  const shown = games.slice(0, 150); { const wa = new Set(CFG.watchApps); for (const g of games) if (wa.has(g.appid) && !shown.includes(g)) shown.push(g); }
  for (const g of cand) if (g.subid && g.profit > -g.price * 0.5 && shown.length < 300 && !shown.includes(g)) shown.push(g);
  return { games: shown, gamesPlus: games.filter((g) => g.profit > 0).length, packs: (() => { const w = new Set(CFG.watchPackages), out = packs.slice(0, 80); for (const p of packs) if (w.has(p.id) && !out.includes(p)) out.push(p); return out; })() };
}

// ============ СТРАНИЦА ============
const unesc = (s) => String(s).replace(/&#0?39;|&apos;/g, "'").replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const dt = (t) => (t ? new Date(t).toISOString().slice(0, 16).replace('T', ' ') : '');
const fresh = (t) => (t && now() - t < 2 * DAY ? ' class="new"' : '');
const money = (x) => (x == null ? '' : x.toFixed(2).replace('.', ','));

function render(st, keys, sce, deals) {
  const all = Object.values(st.games);
  const strong = (g) => g.tags.includes('Trading') && g.tags.length > 1;     // метка Trading вместе с Idler/Clicker — как у Task Bar Hero
  const games = all.filter((g) => g.releasedTs <= now() && (g.marketItems > 0 || g.players >= 1000))
    .sort((a, b) => (b.marketItems > 0) - (a.marketItems > 0) || (b.players || 0) - (a.players || 0));
  const upcoming = all.filter((g) => g.releasedTs > now()).sort((a, b) => a.releasedTs - b.releasedTs);
  const days = (t) => Math.round(Math.abs(now() - t) / DAY);
  const growth = (g) => (g.growth == null ? '' : `<span class="${g.growth >= 0 ? 'pos' : 'neg'}">${g.growth > 0 ? '+' : ''}${g.growth}%</span>`);
  const star = (g) => (strong(g) ? ' <span class="star" title="Метка Trading вместе с Idler или Clicker">★</span>' : '');
  const watching = Object.values(st.games).length;
  const sets = st.newSets.slice(0, 100).map((s) => ({ ...s, nowUsd: sce.byId.get(s.appid) ? sce.byId.get(s.appid).setUsd : null }));
  const plus = keys.filter((k) => k.profit > 0), rest = keys.filter((k) => k.profit <= 0).slice(0, 40);
  const keyRow = (k) => `<tr${fresh(k.firstSeen)}><td><a href="https://store.steampowered.com/app/${k.appid}/">${esc(k.steamName)}</a></td><td><a href="${esc(k.link)}">${esc(k.shop)}</a></td>
<td class="n">${money(k.price)}</td><td class="n">${k.stock ?? ''}</td><td class="n">${k.n}</td><td class="n">${money(k.setRub)}</td><td class="n">${money(k.revMarket)}</td><td class="n">${money(k.revBots)}</td>
<td class="n ${k.profit > 0 ? 'pos' : 'neg'}">${money(k.profit)}</td><td>${esc(k.check)}</td></tr>`;
  const html = `<!doctype html><html lang="ru"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Слежка Steam</title><style>
:root{color-scheme:dark}body{margin:0;background:#12161c;color:#dfe6ee;font:14px/1.45 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}
main{max-width:1180px;margin:0 auto;padding:20px 16px 60px}h1{font-size:20px;margin:0 0 4px}h2{font-size:16px;margin:34px 0 4px}
.sub{color:#8b98a8;margin:0 0 10px}.wrap{overflow-x:auto;border:1px solid #263040;border-radius:8px}
table{border-collapse:collapse;width:100%;min-width:720px}th,td{padding:7px 10px;text-align:left;border-bottom:1px solid #1f2733;white-space:nowrap}
th{background:#19202a;color:#9aa8b9;font-weight:600;font-size:12px;position:sticky;top:0}td.n,th.n{text-align:right;font-variant-numeric:tabular-nums}
tr:last-child td{border-bottom:0}tr.new td:first-child{box-shadow:inset 3px 0 0 #4fb477}a{color:#7ab8ff;text-decoration:none}a:hover{text-decoration:underline}
.pos{color:#5fd08a}.neg{color:#e0787a}.ok{color:#5fd08a}.bad{color:#e0787a}.empty{padding:14px;color:#8b98a8}
td.wrapcell{white-space:normal;max-width:420px}.star{color:#f0c35a}</style></head><body><main>
<h1>Слежка Steam</h1><p class="sub">Обновлено ${dt(now())} UTC · зелёная полоска слева — появилось за последние двое суток</p>

<h2>Скидки Steam: наборы дешевле своих карточек</h2>
<p class="sub">Пакеты магазина, куда входят игры с карточками. Выручка — в кошелёк Steam с одного аккаунта при текущих минимальных ценах карточек; цены магазина — регион ${esc(CFG.storeCountry)}. Игры из списка «уже выбиты» не считаются.</p>
<div class="wrap">${deals.packs.length ? `<table><tr><th>Набор</th><th class="n">Цена, ₽</th><th class="n">Скидка</th><th class="n">Игр с карточками</th><th class="n">Цена за игру, ₽</th><th class="n">Выручка, ₽</th><th class="n">Прибыль, ₽</th><th>Игры с карточками</th></tr>
${deals.packs.map((p) => `<tr><td><a href="https://store.steampowered.com/sub/${p.id}/">${esc(p.name || 'пакет ' + p.id)}</a></td><td class="n">${money(p.price)}</td><td class="n">${p.disc ? '−' + p.disc + '%' : ''}</td><td class="n">${p.cardGames}</td>
<td class="n">${money(p.perGame)}</td><td class="n">${money(p.rev)}</td><td class="n ${p.profit > 0 ? 'pos' : 'neg'}">${money(p.profit)}</td><td class="wrapcell">${esc(p.names)}</td></tr>`).join('\n')}</table>` : '<div class="empty">Наборы пока не найдены — они ищутся у лучших одиночных игр, по нескольку десятков за проход.</div>'}</div>

<h2>Скидки Steam: игры дешевле своих карточек</h2>
<p class="sub">Игры, у которых выручка с карточек одного аккаунта выше текущей цены в магазине. В плюс сейчас: ${deals.gamesPlus}. Цена набора карточек — сумма минимальных лотов, при большом объёме она просядет.</p>
<div class="wrap">${deals.games.length ? `<table><tr><th>Игра</th><th class="n">Цена, ₽</th><th class="n">Скидка</th><th class="n">Карточек</th><th class="n">Набор карточек, ₽</th><th class="n">Выручка, ₽</th><th class="n">Прибыль, ₽</th><th></th></tr>
${deals.games.map((g) => `<tr><td><a href="https://store.steampowered.com/app/${g.appid}/">${esc(g.name)}</a></td><td class="n">${money(g.price)}</td><td class="n">${g.disc ? '−' + g.disc + '%' : ''}</td><td class="n">${g.n}</td>
<td class="n">${money(g.setRub)}</td><td class="n">${money(g.rev)}</td><td class="n ${g.profit > 0 ? 'pos' : 'neg'}">${money(g.profit)}</td><td><a href="https://www.steamcardexchange.net/index.php?gamepage-appid-${g.appid}">карточки</a></td></tr>`).join('\n')}</table>` : '<div class="empty">Цены магазина ещё не получены.</div>'}</div>

<h2>Новые игры: онлайн и предметы на площадке</h2>
<p class="sub">Бесплатные игры по меткам ${esc(Object.keys(CFG.storeTags).join(', '))}, вышедшие за ${CFG.newGameDays} дней: либо уже есть лоты на площадке, либо онлайн от 1000. ★ — метка Trading вместе с Idler или Clicker. В наблюдении игр: ${watching}.</p>
<div class="wrap">${games.length ? `<table><tr><th>Игра</th><th class="n">Дней с выхода</th><th>Метки</th><th class="n">Онлайн</th><th class="n">За сутки</th><th class="n">Предметов на площадке</th><th>Дроп за время</th><th></th></tr>
${games.map((g) => `<tr${fresh(g.marketSince || g.firstSeen)}><td><a href="https://store.steampowered.com/app/${g.appid}/">${esc(g.name)}</a>${star(g)}</td><td class="n">${days(g.releasedTs)}</td><td>${esc(g.tags.join(', '))}</td>
<td class="n">${g.players == null ? '' : g.players.toLocaleString('ru-RU')}</td><td class="n">${growth(g)}</td><td class="n">${g.marketItems == null ? 'не проверено' : g.marketItems}</td>
<td>${g.playtimeDrop == null ? 'не проверялось' : g.playtimeDrop ? 'да' : 'нет'}</td>
<td><a href="https://steamcommunity.com/market/search?appid=${g.appid}">площадка</a></td></tr>`).join('\n')}</table>` : '<div class="empty">Пока ничего не найдено.</div>'}</div>

<h2>Скоро выходят</h2>
<p class="sub">Игры с теми же метками и точной датой выхода в ближайшие ${CFG.upcomingDays} дней. Страница Task Bar Hero с метками Idler и Trading висела в Steam почти год до релиза — такие игры видно заранее.</p>
<div class="wrap">${upcoming.length ? `<table><tr><th>Игра</th><th>Выходит</th><th class="n">Через, дней</th><th>Метки</th><th>Замечена</th></tr>
${upcoming.map((g) => `<tr${fresh(g.firstSeen)}><td><a href="https://store.steampowered.com/app/${g.appid}/">${esc(g.name)}</a>${star(g)}</td><td>${esc(g.released)}</td><td class="n">${days(g.releasedTs)}</td><td>${esc(g.tags.join(', '))}</td><td>${dt(g.firstSeen)}</td></tr>`).join('\n')}</table>` : '<div class="empty">С точной датой в ближайшие дни ничего нет.</div>'}</div>

<h2>Новые наборы карточек</h2>
<p class="sub">Игры, которым добавили карточки после первого запуска слежки. Цена набора — сумма минимальных цен карточек.</p>
<div class="wrap">${sets.length ? `<table><tr><th>Игра</th><th class="n">Карточек</th><th class="n">Набор при появлении, ₽</th><th class="n">Набор сейчас, ₽</th><th>Замечен</th><th></th></tr>
${sets.map((s) => `<tr${fresh(s.firstSeen)}><td><a href="https://store.steampowered.com/app/${s.appid}/">${esc(s.name)}</a></td><td class="n">${s.n}</td>
<td class="n">${money(s.firstUsd * CFG.usdRub)}</td><td class="n">${s.nowUsd == null ? '' : money(s.nowUsd * CFG.usdRub)}</td><td>${dt(s.firstSeen)}</td>
<td><a href="https://www.steamcardexchange.net/index.php?gamepage-appid-${s.appid}">карточки</a></td></tr>`).join('\n')}</table>` : '<div class="empty">Новых наборов с первого запуска пока не было.</div>'}</div>

<h2>Ключи у оптовиков: где выходит плюс</h2>
<p class="sub">Прибыль с одного аккаунта: лучший из двух путей (площадка с выводом через ключи TF2 или сдача наборов ботам) минус цена ключа. Курс ${CFG.usdRub} ₽/$, ключ TF2 $${CFG.tf2KeyCashUsd}.</p>
<div class="wrap">${keys.length ? `<table><tr><th>Игра</th><th>Магазин</th><th class="n">Ключ, ₽</th><th class="n">Остаток</th><th class="n">Карточек</th><th class="n">Набор, ₽</th><th class="n">Через площадку</th><th class="n">Через ботов</th><th class="n">Прибыль</th><th>Сверка</th></tr>
${plus.map(keyRow).join('\n')}${rest.map(keyRow).join('\n')}</table>` : '<div class="empty">Совпадений нет.</div>'}</div>

<h2>Источники данных</h2>
<div class="wrap"><table><tr><th>Источник</th><th>Состояние</th><th>Подробности</th><th>Проверен</th></tr>
${Object.entries(sources).map(([k, v]) => `<tr><td>${esc(k)}</td><td class="${v.ok ? 'ok' : 'bad'}">${v.ok ? 'работает' : 'не работает'}</td><td class="wrapcell">${esc(v.note)}</td><td>${dt(v.at)}</td></tr>`).join('\n')}</table></div>
</main></body></html>`;
  fs.writeFileSync(path.join(PUB, 'index.html'), html);
  fs.writeFileSync(path.join(PUB, 'data.json'), JSON.stringify({ updated: now(), deals, games, upcoming, sets, keys, sources, bots: extra.bots, key: extra.key, ticket: extra.ticket, vol: extra.vol, steamFx: extra.steamFx || st.steamFx || {}, regions, news: (extra.news || st.news || []).slice(0, 60), cfg: { usdRub: CFG.usdRub } }));
}

// ============ ПРОХОД ============
let running = false;
const progress = { stage: '', detail: '', step: 0, steps: 8, startedAt: 0, finishedAt: 0, error: '' };
const stage = (n, t) => { progress.step = n; progress.stage = t; progress.detail = ''; };
const detail = (t) => { progress.detail = t; };
/** что сейчас делает сбор данных — для панели */
function status() { return { running, ...progress }; }
/** курсы ботов: «5/10 Sets/Key» — первое число бот продаёт, второе скупает */
function parseTradeBots(html) {
  const text = htmlToLines(html).join('\n'), out = [];
  const re = /(N\/A|\d+(?:[.,]\d+)?)\s*\/\s*(N\/A|\d+(?:[.,]\d+)?)\s*Sets\/Key/g;
  let m;
  while ((m = re.exec(text))) {
    const rate = parseFloat(String(m[2]).replace(',', '.')), sell = parseFloat(String(m[1]).replace(',', '.'));
    if (!rate || isNaN(rate) || rate >= 30) continue;      // 0, N/A, 50, 100 — бот фактически не скупает
    const before = text.slice(Math.max(0, m.index - 400), m.index).split('\n').reverse();
    const name = before.find((l) => l && !/^[-+]?[\d.,]+(k\+?|\+|%)?$/i.test(l) && !/^(View|Sets|Gems|N\/A|Online|Offline)/i.test(l) && l.length > 2) || '?';
    out.push({ bot: name.replace(/ - Verified Steam Card Bots.*/, '').slice(0, 60), rate, sell: isNaN(sell) ? null : sell });
  }
  return out;
}
async function loadBots() {
  const html = await get('https://www.steamtradebots.com/card-bots');
  const list = html ? parseTradeBots(html) : [];
  if (!list.length) { mark('Курсы ботов', false, 'сайт не ответил или изменил вёрстку — в расчёте запасной курс'); return { live: false, count: 0, list: [], at: now() }; }
  const rates = list.map((b) => b.rate).sort((a, b) => a - b);
  mark('Курсы ботов', true, `${list.length} ботов, лучший курс ${rates[0]}, средний ${rates[Math.floor(rates.length / 2)]} наборов за ключ`);
  return { live: true, count: list.length, best: rates[0], median: rates[Math.floor(rates.length / 2)], list: list.sort((a, b) => a.rate - b.rate).slice(0, 40), at: now() };
}
/** колебание цены набора по снимкам прошлых проходов: 0 — стоит на месте, 0.3 — гуляет на треть */
function trackSets(st, sce, ids) {
  st.setHist = st.setHist || {};
  const out = {};
  for (const id of ids) {
    const g = sce.byId.get(Number(id)); if (!g) continue;
    const h = st.setHist[id] || (st.setHist[id] = []);
    if (!h.length || now() - h[h.length - 1][0] > 5 * 3600e3) { h.push([now(), g.setUsd]); if (h.length > 40) h.shift(); }
    if (h.length >= 4) { const v = h.map((x) => x[1]), mean = v.reduce((a, b) => a + b, 0) / v.length, sd = Math.sqrt(v.reduce((a, b) => a + (b - mean) ** 2, 0) / v.length); out[id] = Math.round(sd / mean * 100) / 100; }
  }
  return out;
}
async function runOnce() {
  if (running) return;
  running = true; Object.assign(progress, { startedAt: now(), finishedAt: 0, error: '' });
  try {
    log('--- проход начат' + (proxyPool.length ? `, запросы к Steam через ${proxyPool.length} прокси` : ', без прокси'));
    Object.assign(proxyStat, { viaProxy: 0, direct: 0, limited: 0, dead: 0 });
    const st = loadState();
    stage(1, 'база наборов карточек');
    const sce = await loadSce();
    detectNewSets(st, sce);
    if (sce.byId.size) fs.writeFileSync(path.join(PUB, 'sets.json'), JSON.stringify(Object.fromEntries([...sce.byId.values()].map((g) => [g.appid, [g.n, r2(g.setUsd * CFG.usdRub), g.name]]))));
    stage(2, 'курсы ботов');
    const bots = await loadBots();
    // цены ключа и билета TF2 на площадке — от них зависит, во что обходится и во что превращается рубль кошелька
    for (const [field, item, label] of [['key', 'Mann Co. Supply Crate Key', 'Цена ключа TF2 на площадке'], ['ticket', 'Tour of Duty Ticket', 'Цена билета TF2 на площадке']]) {
      try {
        const k = await get('https://steamcommunity.com/market/priceoverview/?appid=440&currency=5&market_hash_name=' + encodeURIComponent(item), { json: true });
        const num = (t) => { const m = String(t || '').replace(/\s/g, '').match(/[\d.,]+/); return m ? parseFloat(m[0].replace(',', '.')) : null; };
        const low = k && k.success ? num(k.lowest_price) : null, med = k && k.success ? num(k.median_price) : null;
        if (low) { extra[field] = { marketRub: low, medianRub: med, volume: Number(String(k.volume || '').replace(/\D/g, '')) || null, at: now() }; mark(label, true, `${low} ₽, продаж за сутки ${extra[field].volume || '?'}`); }
        else mark(label, false, 'площадка не ответила — в расчёте запасная цена');
      } catch (e) { mark(label, false, e.message); }
      await sleep(1500);
    }
    try { extra.steamFx = await loadSteamFx(st, extra.key && extra.key.marketRub); } catch (e) { mark('Курсы валют Steam', false, e.message); }
    stage(3, 'магазины оптовиков');
    const shops = await loadShops();
    stage(4, 'сверка ключей оптовиков с играми');
    const keys = sce.byId.size ? await detectKeys(st, sce, shops) : [];
    saveState(st);
    let deals = { games: [], gamesPlus: 0, packs: [] };
    stage(5, 'цены и наборы магазина Steam — самый долгий шаг');
    try { if (sce.byId.size) deals = await loadDeals(st, sce); } catch (e) { log('Сбой в блоке скидок:', e.message); mark('Цены магазина Steam', false, e.message); }
    extra.bots = bots;
    extra.vol = trackSets(st, sce, [...deals.packs.flatMap((p) => p.appids || []), ...deals.games.map((g) => g.appid), ...keys.map((k) => k.appid), ...(CFG.ownedAppids || [])]);
    saveState(st);
    render(st, keys, sce, deals);          // главное уже есть — показываем, не дожидаясь второстепенных шагов
    log('  основные данные готовы, страница обновлена');
    stage(6, 'новые игры');
    await loadNewGames(st);
    stage(7, 'онлайн и предметы новых игр');
    await loadPlayers(st);
    await checkMarket(st);
    saveState(st);
    stage(8, 'сборка страницы');
    render(st, keys, sce, deals);
    progress.finishedAt = now();
    if (proxyPool.length) log(`  через прокси ${proxyStat.viaProxy} запросов, упёрлись в лимит ${proxyStat.limited}, не ответили ${proxyStat.dead}`);
    log('--- проход закончен, страница обновлена');
  } catch (e) { progress.error = e.message; log('СБОЙ ПРОХОДА:', e.stack || e.message); } finally { running = false; }
}

// ============ ВЕБ-СЕРВЕР ============
function serve() {
  const local = ['127.0.0.1', 'localhost', '::1'].includes(CFG.host);
  if (!local && !CFG.password) { log('ОТКАЗ: host открыт наружу, а пароль пустой. Задай "password" в config.json.'); process.exit(1); }
  const expected = 'Basic ' + Buffer.from(`${CFG.user}:${CFG.password}`).toString('base64');
  const same = (a, b) => a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
  http.createServer((req, res) => {
    if (CFG.password && !same(req.headers.authorization || '', expected)) {
      res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="watch"' }); return res.end('auth');
    }
    const name = req.url.split('?')[0] === '/data.json' ? 'data.json' : 'index.html';
    fs.readFile(path.join(PUB, name), (err, buf) => {
      if (err) { res.writeHead(503, { 'Content-Type': 'text/plain; charset=utf-8' }); return res.end('Страница ещё не собрана — идёт первый проход.'); }
      res.writeHead(200, { 'Content-Type': name.endsWith('.json') ? 'application/json' : 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(buf);
    });
  }).listen(CFG.port, CFG.host, () => log(`Страница: http://${CFG.host}:${CFG.port}/`));
}

const cmd = process.argv[2] || 'run';
if (require.main === module) {
  if (cmd === 'run') runOnce();
  else if (cmd === 'serve') serve();
  else if (cmd === 'loop') { serve(); runOnce(); setInterval(runOnce, CFG.runEveryHours * 3600e3); }
  else console.log('Команды: run | serve | loop');
}
module.exports = { status, setProxies, setRegions, setDemand, parseAmount, proxyStat, _test: { setProxyGet: (f) => { proxyGet = f; }, get, proxyCool }, parseTradeBots, parseStoreResults, parseMarketCount, parseSteamKeyStore, parseBaty, parseGamesForFarm, norm, sellerNet, runOnce };
