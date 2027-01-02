#!/usr/bin/env node
/*
 * steamfarm — панель управления фермой аккаунтов Steam.
 *   импорт аккаунтов и прокси, проверка аккаунтов (баланс, ограничения, игры), рынок (слежка),
 *   фарм карточек (farm.js), тесты «купить — выбить — продать — отчёт» (steamops.js).
 *
 * Установка:  npm install
 * Запуск:     node app.js          → http://127.0.0.1:8790
 *
 * Что куда класть (папка import/):
 *   accounts.txt   login:password, по одному на строку
 *   maFiles/       *.maFile
 *   proxies.txt    http://user:pass@host:port | socks5://user:pass@host:port | host:port:user:pass | host:port
 */
'use strict';
const fs = require('fs');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const SteamUser = require('steam-user');
const SteamTotp = require('steam-totp');
const watcher = require('./watch.js');
const farm = require('./farm.js');
const ops = require('./steamops.js');
const model = require('./model.js');

const DIR = __dirname;
const DATA = path.join(DIR, 'data');
const IMPORT = path.join(DIR, 'import');
const ACC_FILE = path.join(DATA, 'accounts.json');
const PROXY_FILE = path.join(DATA, 'proxies.json');
const TESTS_FILE = path.join(DATA, 'tests.json');
const SALES_FILE = path.join(DATA, 'sales.json');
const COLLECT_FILE = path.join(DATA, 'collect.json');
const CFG_FILE = path.join(DIR, 'farm.config.json');
for (const d of [DATA, IMPORT, path.join(IMPORT, 'maFiles'), path.join(DATA, 'steam')]) fs.mkdirSync(d, { recursive: true });

const DEFAULTS = {
  port: 8790,
  host: '127.0.0.1',        // 0.0.0.0 — открыть наружу (тогда обязателен пароль)
  user: 'admin',
  password: '',
  concurrency: 20,          // сколько аккаунтов проверять одновременно (не больше числа прокси)
  perProxyDelaySec: 15,     // пауза между входами через один и тот же прокси
  loginTimeoutSec: 45,
  farmConcurrency: 30,      // сколько аккаунтов фармят одновременно
  farmPerProxy: 3,          // сколько аккаунтов одновременно держать на одном прокси при фарме
  farmCheckEveryMin: 10,    // как часто перечитывать значки во время фарма
  maxHoursPerGame: 8,       // если за столько часов игра не дала ни одной карточки — пропускаем её
  walletCurrency: 'RUB',    // в тестах участвуют аккаунты с кошельком в этой валюте…
  walletCurrencyId: 5,      // …и её номер в Steam (RUB — 5, USD — 1, KZT — 37, TRY — 17)
  maxOverpayPct: 10,        // покупка отменяется, если Steam насчитал больше ожидаемой цены на столько процентов
  // рынок и расчёт: цены ключа TF2 в рублях и ёмкость каналов сбыта
  keyBuyRub: 147,           // почём берёшь ключ TF2 у продавцов (за деньги)
  keySellRub: 134,          // за сколько ключ уходит в деньги
  ticketBuyRub: 64,         // почём берёшь билет TF2 (Tour of Duty Ticket); 0 — билетами не пользуешься
  ticketSellRub: 49,        // за сколько билет уходит в деньги
  ticketMarketRub: 0,       // цена билета на площадке; 0 — программа берёт её сама
  keyMarketRub: 0,          // цена ключа на площадке Steam для покупателя; 0 — программа берёт её с площадки сама
  botSetsPerKey: 0,         // сколько наборов боты берут за ключ; 0 — брать с сайта ботов
  botCapSets: 150,          // лимит одного бота на одну игру, наборов
  botDays: 75,              // за сколько дней готов сдавать наборы ботам, пока освобождаются их лимиты
  horizonDays: 14,          // за сколько дней хотим распродать карточки на площадке
  marketSharePct: 30,       // какую долю суточных продаж карточки можно занять без обвала цены
  updateRepo: 'EvgenyMalkov/steamfarm',   // откуда программа берёт свои обновления (репозиторий GitHub)
  updateBranch: 'main',
  cardScouts: 4,            // сколько аккаунтов одновременно спрашивают площадку при сборе цен карточек
  cardsEveryHours: 6,       // как часто самим собирать цены и продажи карточек с площадки; 0 — только по кнопке
  tgEvents: 1,              // 1 — слать в Telegram ленту событий (покупки, карточки, продажи, обмены), 0 — только скидки
  tgToken: '', tgChat: '',  // оповещения в Telegram: ключ своего бота и номер чата; пусто — не слать
  updateToken: '',          // ключ на чтение — нужен, только если репозиторий закрытый
  retryRounds: 2,           // сколько раз в конце задания повторять аккаунты, у которых Steam или прокси не ответили (каждый раз через другой прокси)
  marketUseProxies: 1,      // запросы рынка к Steam пускать через загруженные прокси (1 — да, 0 — напрямую)
  backgroundCollect: false, // фоновые сборы рынка и цен карточек по расписанию: выключены, пока идёт работа с площадкой — они расходуют тот же лимит запросов Steam (429)
  marketEveryHours: 6,      // как часто программа сама обновляет данные рынка (0 — только по кнопке)
  salesSyncEveryHours: 6,   // как часто программа сама обходит аккаунты с лотами и считает продажи (0 — только по кнопке)
  minCardPrice: 0.03,       // не выставлять карточку дешевле этой цены для покупателя (в валюте кошелька)
  // игры, наличие которых показывать в таблице аккаунтов
  trackedApps: { 357070: 'UBERMOSH', 515570: 'UBERMOSH Vol.3', 640380: 'UBERMOSH Vol.5', 586350: 'UBERMOSH:WRAITH', 444940: 'UBERMOSH:BLACK', 440: 'TF2' },
};
if (!fs.existsSync(CFG_FILE)) fs.writeFileSync(CFG_FILE, JSON.stringify(DEFAULTS, null, 2));
// Программа держит тысячи соединений через прокси, и любое из них может оборваться в любой момент.
// Обрыв одного соединения не должен останавливать всё: записываем и работаем дальше.
const netErr = { n: 0, last: '' };
function survive(kind, e) {
  const msg = String((e && (e.code || e.message)) || e);
  if (/ECONNRESET|ETIMEDOUT|EPIPE|ECONNREFUSED|EHOSTUNREACH|ENETUNREACH|ENOTFOUND|EAI_AGAIN|socket hang up|aborted|Proxy|proxy|TLS|SSL|ERR_STREAM|ERR_SOCKET|write after end|other side closed|UND_ERR/i.test(msg + ' ' + String((e && e.stack) || ''))) { netErr.n++; netErr.last = msg; return; }
  try { log(`Непредвиденная ошибка (${kind}), программа продолжает работать: ${(e && e.stack) || e}`); } catch { console.error(e); }
}
process.on('uncaughtException', (e) => survive('исключение', e));
process.on('unhandledRejection', (e) => survive('отказ', e));
setInterval(() => { if (netErr.n) { try { log(`Оборвалось соединений за минуту: ${netErr.n} (последнее: ${netErr.last}) — это обычные сбои прокси, работа продолжается`); } catch { /* */ } netErr.n = 0; } }, 60e3).unref();
const CFG = { ...DEFAULTS, ...JSON.parse(fs.readFileSync(CFG_FILE, 'utf8')) };
if (CFG.keyBuyRub === 155 && !CFG.ratesFromDealer) { CFG.keyBuyRub = 147; CFG.ratesFromDealer = 1; }   // 155 было прикидкой; 147 — цена продавца ключей от 30.12.2026
if (CFG.trackedApps && CFG.trackedApps['449680'] === 'UBERMOSH:BLACK') { delete CFG.trackedApps['449680']; CFG.trackedApps['444940'] = 'UBERMOSH:BLACK'; }   // раньше здесь стоял неверный номер игры

// ---------------- хранилище ----------------
const readJson = (f, def) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return def; } };
function writeJson(f, v) {
  fs.writeFileSync(f + '.tmp', JSON.stringify(v), { mode: 0o600 });
  fs.renameSync(f + '.tmp', f);
}
let accounts = readJson(ACC_FILE, []);   // [{login, password, shared_secret, identity_secret, proxy, ...состояние}]
let proxies = readJson(PROXY_FILE, []);  // ['http://…', 'socks5://…']
let tests = readJson(TESTS_FILE, []);
for (const t of tests) if (t.status === 'идёт') t.status = 'прерван';      // программа перезапускалась посреди теста — он уже не идёт, его аккаунты свободны    // тесты «купить — выбить — продать»
const saveTests = () => writeJson(TESTS_FILE, tests);
// учёт продаж: open[логин][appid] = {n, sum} — что висит на площадке; days['2026-12-29'][appid] = {n, sum} — что продалось в этот день
let sales = readJson(SALES_FILE, { open: {}, days: {}, syncAt: 0 });
const saveSales = () => writeJson(SALES_FILE, sales);
// ---------- курсы валют к рублю: кошельки аккаунтов бывают в разных валютах ----------
const FX_FILE = path.join(DATA, 'fx.json');
let fx = readJson(FX_FILE, { at: 0, rub: {}, source: '' });       // rub[код] — сколько рублей в одной единице валюты
// запасные курсы на случай, если источник не ответил (порядок величин, не точные значения)
const FX_FALLBACK = { RUB: 1, USD: 77, EUR: 90, GBP: 103, IDR: 0.0047, KZT: 0.15, TRY: 1.8, UAH: 1.85, CNY: 10.8, INR: 0.9, BRL: 14, ARS: 0.06, PLN: 21, VND: 0.003, PHP: 1.3, MYR: 18, THB: 2.3, KRW: 0.055, JPY: 0.5, CAD: 56, AUD: 51, MXN: 4.2, CLP: 0.08, COP: 0.019, PEN: 21, ZAR: 4.2, HKD: 9.9, TWD: 2.4, SGD: 59, SAR: 20.5, AED: 21, ILS: 21, QAR: 21, KWD: 250, CHF: 96, NOK: 7.5, NZD: 46, UYU: 1.9, CRC: 0.15 };
/** валюты кошельков Steam: код → [номер валюты в Steam, страна магазина] */
const WCUR = { RUB: [5, 'RU'], USD: [1, 'US'], GBP: [2, 'GB'], EUR: [3, 'DE'], CHF: [4, 'CH'], PLN: [6, 'PL'], BRL: [7, 'BR'], JPY: [8, 'JP'], NOK: [9, 'NO'], IDR: [10, 'ID'], MYR: [11, 'MY'], PHP: [12, 'PH'], SGD: [13, 'SG'], THB: [14, 'TH'], VND: [15, 'VN'], KRW: [16, 'KR'], TRY: [17, 'TR'], UAH: [18, 'UA'], MXN: [19, 'MX'], CAD: [20, 'CA'], AUD: [21, 'AU'], NZD: [22, 'NZ'], CNY: [23, 'CN'], INR: [24, 'IN'], CLP: [25, 'CL'], PEN: [26, 'PE'], COP: [27, 'CO'], ZAR: [28, 'ZA'], HKD: [29, 'HK'], TWD: [30, 'TW'], SAR: [31, 'SA'], AED: [32, 'AE'], ILS: [35, 'IL'], KZT: [37, 'KZ'], KWD: [38, 'KW'], QAR: [39, 'QA'], CRC: [40, 'CR'], UYU: [41, 'UY'] };
const WHOLE_ONLY = new Set(['IDR', 'JPY', 'KRW', 'VND', 'CLP', 'COP']);   // валюты без копеек
const refRate = (cur) => fx.rub[cur] ?? FX_FALLBACK[cur] ?? null;
/** курс самого Steam (по цене ключа на площадке в двух валютах); не старше 3 суток и не дальше 30% от обычного курса — иначе это сбой разбора */
function steamRate(cur) {
  const ref = refRate(cur), okv = (v) => v > 0 && !(ref && Math.abs(v / ref - 1) > 0.3);
  // 1) свой замер: цена ключа TF2 с площадки из-под аккаунтов с кошельками в разных валютах
  if (fx.steam && fx.steam[cur] && Date.now() - (fx.steamAt || 0) < 3 * 86400e3 && okv(fx.steam[cur])) return fx.steam[cur];
  // 2) запасной путь: свой замер по цене ключа TF2 в двух валютах
  const d = marketData().d, x = d && d.steamFx && d.steamFx[cur];
  return x && Date.now() - x.at < 3 * 86400e3 && okv(x.rub) ? x.rub : null;
}
if (fx.steam && fx.steamSrc !== 'own') { delete fx.steam; delete fx.steamAt; }   // курсы из стороннего сервиса больше не используются
const fxRate = (cur) => (cur === 'RUB' ? 1 : steamRate(cur) ?? refRate(cur));
/** валюты, в которых на аккаунтах лежат деньги, кроме рубля: по ним собираем цены регионов */
function walletRegions() {
  const by = {};
  for (const a of accounts) if (a.wallet && a.wallet.balance > 0 && a.wallet.currency && a.wallet.currency !== 'RUB' && WCUR[a.wallet.currency]) { const b = by[a.wallet.currency] || (by[a.wallet.currency] = { n: 0, rub: 0 }); b.n++; b.rub += a.wallet.balance * (refRate(a.wallet.currency) || 0); }
  return Object.entries(by).filter(([, v]) => v.n >= 20).sort((x, y) => y[1].rub - x[1].rub).slice(0, 5).map(([cur]) => ({ cur, id: WCUR[cur][0], cc: WCUR[cur][1].toLowerCase() }));
}
/** сумма в рублях; null — курс этой валюты неизвестен */
const toRub = (x, cur) => { const r = fxRate(cur || 'RUB'); return r == null || x == null ? null : x * r; };
const fxExact = (cur) => cur === 'RUB' || steamRate(cur) != null || fx.rub[cur] != null;
async function loadFx() {
  const rub = {};
  let source = '';
  try {   // курсы Банка России
    const j = await (await fetch('https://www.cbr-xml-daily.ru/daily_json.js', { signal: AbortSignal.timeout(20000) })).json();
    for (const [code, v] of Object.entries(j.Valute || {})) if (v.Value > 0 && v.Nominal > 0) rub[code] = v.Value / v.Nominal;
    if (Object.keys(rub).length) source = 'Банк России';
  } catch { /* пробуем второй источник */ }
  try {   // второй источник — добирает валюты, которых нет у Банка России
    const j = await (await fetch('https://open.er-api.com/v6/latest/RUB', { signal: AbortSignal.timeout(20000) })).json();
    let n = 0;
    for (const [code, v] of Object.entries(j.rates || {})) if (v > 0 && rub[code] == null) { rub[code] = 1 / v; n++; }
    if (n) source = source ? source + ' и open.er-api.com' : 'open.er-api.com';
  } catch { /* останутся запасные курсы */ }
  if (Object.keys(rub).length > 5) { fx = { ...fx, at: Date.now(), rub, source }; writeJson(FX_FILE, fx); log(`Курсы валют обновлены (${source}): ${Object.keys(rub).length} валют`); }
  else log('Курсы валют получить не удалось — в пересчёте запасные значения');
}
setTimeout(() => { if (!process.env.FARM_FAKE && Date.now() - (fx.at || 0) > 12 * 3600e3) loadFx(); }, 3000).unref();
setInterval(() => { if (!process.env.FARM_FAKE && Date.now() - (fx.at || 0) > 12 * 3600e3) loadFx(); }, 3600e3).unref();

// движение денег: каждое изменение баланса с причиной. {at, login, d — изменение, bal — баланс после, type: buy|sale|other, note}
const LEDGER_FILE = path.join(DATA, 'ledger.json');
let ledger = readJson(LEDGER_FILE, []);
let ledgerDirty = false;
setInterval(() => { if (ledgerDirty) { ledgerDirty = false; writeJson(LEDGER_FILE, ledger); } }, 5000).unref();
function addLedger(acc, d, bal, type, note) {
  d = Math.round(d * 100) / 100;
  if (!d) return;
  ledger.unshift({ at: Date.now(), login: acc.login, cur: acc.wallet && acc.wallet.currency ? acc.wallet.currency : CFG.walletCurrency, d, bal: bal == null ? null : Math.round(bal * 100) / 100, type, note: String(note || '').slice(0, 120) });
  if (ledger.length > 300000) ledger.length = 300000;
  ledgerDirty = true;
}
/** Увидели баланс аккаунта: прирост при открытых лотах — продажа, остальное — изменение вне программы */
function noteBalance(acc, bal, left = null) {
  if (bal == null) return 0;
  const prev = acc.wallet && acc.balSeen ? acc.wallet.balance : null;
  const sold = sales.open[acc.login] ? applySales(acc, bal, left) : 0;
  if (prev != null) addLedger(acc, bal - prev - sold, bal, 'other', bal - prev - sold > 0 ? 'пополнение или продажа вне программы' : 'списание вне программы');
  if (acc.wallet) acc.wallet.balance = bal;
  acc.balSeen = true;
  return sold;
}
// сбор карточек на один аккаунт: ссылка на обмен получателя, история запусков
let collect = readJson(COLLECT_FILE, { tradeUrl: '', runs: [] });
const saveCollect = () => writeJson(COLLECT_FILE, collect);
const dayKey = (t = Date.now()) => { const d = new Date(t); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
let dirty = false;
const save = () => { dirty = true; };
setInterval(() => { if (dirty) { dirty = false; writeJson(ACC_FILE, accounts); } }, 5000).unref();
function flush() { if (dirty) { dirty = false; writeJson(ACC_FILE, accounts); } }

const logLines = [];
function log(...a) {
  const line = new Date().toISOString().slice(0, 19).replace('T', ' ') + ' ' + a.join(' ');
  console.log(line);
  logLines.push(line); if (logLines.length > 500) logLines.shift();
  try { fs.appendFileSync(path.join(DATA, 'farm.log'), line + '\n'); } catch { /* */ }
  try { const t = a.join(' '); if (typeof FEED_LOG !== 'undefined' && FEED_LOG.some((re) => re.test(t))) notify('ℹ️ ' + t.replace(/(Хаб |хаба )(\S+)/g, (m, p, l) => p + maskLogin(l.replace(/:$/, '')) + (l.endsWith(':') ? ':' : '')).slice(0, 400)); } catch { /* лента не должна ломать журнал */ }
}

// ---------------- импорт ----------------
function normProxy(line) {
  let s = line.trim();
  if (!s || s.startsWith('#')) return null;
  if (/^(https?|socks5h?|socks4a?):\/\//i.test(s)) return s;
  const p = s.split(':');
  if (p.length === 2) return `http://${p[0]}:${p[1]}`;
  if (p.length === 4) return `http://${encodeURIComponent(p[2])}:${encodeURIComponent(p[3])}@${p[0]}:${p[1]}`;
  if (s.includes('@')) return 'http://' + s;
  return null;
}
/** то, что вставили в форму, дописываем в папку import — дальше обычный импорт */
function stashImport(body) {
  const clean = (t) => String(t || '').replace(/\r/g, '').trim();
  const add = (file, text) => { if (!text) return; const f = path.join(IMPORT, file), old = fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : ''; fs.writeFileSync(f, old + (old && !old.endsWith('\n') ? '\n' : '') + text + '\n', { mode: 0o600 }); };
  add('accounts.txt', clean(body.accountsText)); add('proxies.txt', clean(body.proxiesText));
  let n = 0;
  for (const m of Array.isArray(body.maFiles) ? body.maFiles : []) {
    const name = path.basename(String(m.name || '')).replace(/[^\w.-]/g, '_').replace(/\.(json|mafile)$/i, '') + '.maFile';
    if (name === '.maFile' || typeof m.text !== 'string' || m.text.length > 20000) continue;
    fs.writeFileSync(path.join(IMPORT, 'maFiles', name), m.text, { mode: 0o600 }); n++;
  }
  return n;
}
function importMsg(r) {
  const parts = [`новых аккаунтов ${nf(r.added)}`, r.updated ? `обновлено ${nf(r.updated)}` : '', `maFile прочитано ${nf(r.maFiles)}`, `новых прокси ${nf(r.proxies)}`].filter(Boolean);
  const tpl = proxies.filter(isTemplate).length;
  if (tpl) parts.push(`прокси с номером сессии: ${nf(tpl)} — каждому аккаунту подставлен свой номер, то есть свой адрес`);
  const warn = [r.noSecret ? `без maFile осталось ${nf(r.noSecret)}` : '', r.badProxies ? `непонятных строк прокси ${nf(r.badProxies)}` : ''].filter(Boolean);
  return 'Импорт: ' + parts.join(', ') + (warn.length ? '. Внимание: ' + warn.join(', ') : '') + '.';
}
function doImport() {
  const res = { added: 0, updated: 0, noSecret: 0, proxies: 0, badProxies: 0, maFiles: 0 };
  // секреты из maFile
  const secrets = new Map();
  const maDir = path.join(IMPORT, 'maFiles');
  for (const f of fs.readdirSync(maDir)) {
    if (!f.toLowerCase().endsWith('.mafile')) continue;
    try {
      const j = JSON.parse(fs.readFileSync(path.join(maDir, f), 'utf8').replace(/^\uFEFF/, ''));
      if (j.account_name && j.shared_secret) {
        secrets.set(j.account_name.toLowerCase(), { shared_secret: j.shared_secret, identity_secret: j.identity_secret || '', steamid: j.Session && j.Session.SteamID ? String(j.Session.SteamID) : '' });
        res.maFiles++;
      }
    } catch { /* зашифрованный или битый файл */ }
  }
  // прокси
  const pf = path.join(IMPORT, 'proxies.txt');
  if (fs.existsSync(pf)) {
    const set = new Set(proxies);
    for (const l of fs.readFileSync(pf, 'utf8').split(/\r?\n/)) {
      if (!l.trim() || l.trim().startsWith('#')) continue;
      const p = normProxy(l);
      if (!p) { res.badProxies++; continue; }
      if (!set.has(p)) { set.add(p); res.proxies++; }
    }
    proxies = [...set];
    writeJson(PROXY_FILE, proxies);
  }
  // аккаунты
  const af = path.join(IMPORT, 'accounts.txt');
  if (fs.existsSync(af)) {
    const byLogin = new Map(accounts.map((a) => [a.login.toLowerCase(), a]));
    for (const l of fs.readFileSync(af, 'utf8').replace(/^\uFEFF/, '').split(/\r?\n/)) {
      const s = l.trim();
      if (!s || s.startsWith('#')) continue;
      const i = s.indexOf(':');
      if (i < 1) continue;
      const login = s.slice(0, i).trim(), password = s.slice(i + 1);
      const sec = secrets.get(login.toLowerCase());
      let a = byLogin.get(login.toLowerCase());
      if (!a) { a = { login, status: 'new', addedAt: Date.now() }; accounts.push(a); byLogin.set(login.toLowerCase(), a); res.added++; } else res.updated++;
      a.password = password;
      if (sec) { a.shared_secret = sec.shared_secret; a.identity_secret = sec.identity_secret; if (sec.steamid && !a.steamid) a.steamid = sec.steamid; }
      if (!a.shared_secret) res.noSecret++;
    }
  }
  assignProxies(false);
  save(); flush();
  log(`Импорт: новых ${res.added}, обновлено ${res.updated}, без maFile ${res.noSecret}, maFile прочитано ${res.maFiles}, новых прокси ${res.proxies}, непонятных строк прокси ${res.badProxies}`);
  return res;
}
/** закрепляем за каждым аккаунтом свой прокси — равномерно; аккаунт всегда ходит с одного адреса */
// Прокси-шлюз с номером сессии в логине («…_s_987_…»): один адрес шлюза, а выходной IP зависит от номера сессии.
// Такой прокси — шаблон: каждому аккаунту подставляется свой номер, чтобы аккаунты не сидели на одном IP.
const SESSION_RE = /(_s(?:ession)?[_-])(\d+)(?=[_:@-])/i;
const hasSession = (p) => SESSION_RE.test(String(p).replace(/@[^@]*$/, ''));
// шаблоном считается только единственная такая строка: если их загружено много, у каждой уже свой номер и свой порт — берём как есть
const isTemplate = (p) => hasSession(p) && proxies.filter(hasSession).length === 1;
const withSession = (p, n) => { const at = p.lastIndexOf('@'); return p.slice(0, at).replace(SESSION_RE, (m, a) => a + n) + p.slice(at); };
/** прокси для сбора рынка: шаблон разворачивается в несколько отдельных сессий */
const marketProxies = () => proxies.flatMap((p) => (isTemplate(p) ? Array.from({ length: 8 }, (_, i) => withSession(p, 900001 + i)) : [p]));
// ---------- здоровье прокси: проверка каждого адреса запросом к Steam ----------
const PROXY_HEALTH_FILE = path.join(DATA, 'proxy-health.json');
let proxyHealth = readJson(PROXY_HEALTH_FILE, { at: 0, by: {} });        // by[прокси] = {ok, ms, err}
const proxyTest = { running: false, done: 0, total: 0, ok: 0, bad: 0, slow: 0, startedAt: 0, finishedAt: 0 };
const isBadProxy = (p) => { const h = proxyHealth.by[p]; return !!h && h.ok === false; };
/** проверить все прокси: маленький запрос к steamcommunity.com, две попытки по 15 с; мёртвым считается прокси, не ответивший оба раза */
function testProxies() {
  if (proxyTest.running) return { error: 'Проверка прокси уже идёт' };
  if (proxies.some(isTemplate)) return { error: 'Прокси задан шлюзом с номерами сессий — по отдельности его адреса не проверяются' };
  const list = proxies.slice(), by = {};
  Object.assign(proxyTest, { running: true, done: 0, total: list.length, ok: 0, bad: 0, slow: 0, startedAt: Date.now(), finishedAt: 0 });
  log(`Прокси: проверка начата — ${list.length} адресов`);
  const one = async (p) => {
    let last = '';
    for (let i = 0; i < 2; i++) {
      const t0 = Date.now();
      try { const r = await farm.httpRequest('https://steamcommunity.com/robots.txt', { proxy: p, timeout: 15000 }); if (r.status > 0 && r.status < 500) return { ok: true, ms: Date.now() - t0 }; last = 'HTTP ' + r.status; }
      catch (e) { last = String(e.message || e).slice(0, 60); }
    }
    return { ok: false, err: last };
  };
  (async () => {
    let i = 0;
    await Promise.all(Array.from({ length: Math.min(150, list.length) }, async () => {
      while (i < list.length) { const p = list[i++]; const h = await one(p); by[p] = h; proxyTest.done++; if (h.ok) { proxyTest.ok++; if (h.ms > 8000) proxyTest.slow++; } else proxyTest.bad++; }
    }));
    proxyHealth = { at: Date.now(), by }; writeJson(PROXY_HEALTH_FILE, proxyHealth);
    const ms = Object.values(by).filter((h) => h.ok).map((h) => h.ms).sort((a, b) => a - b), errs = {};
    for (const h of Object.values(by)) if (!h.ok) { const k = (h.err || '?').replace(/\d+\.\d+\.\d+\.\d+(:\d+)?/g, 'адрес'); errs[k] = (errs[k] || 0) + 1; }
    const onBad = accounts.filter((a) => isBadProxy(a.proxyBase || a.proxy)).length;
    Object.assign(proxyTest, { running: false, finishedAt: Date.now(), median: ms.length ? ms[ms.length >> 1] : null, p90: ms.length ? ms[Math.floor(ms.length * 0.9)] : null, onBad, errs });
    log(`Прокси: проверено ${list.length} — работают ${proxyTest.ok} (из них медленных, дольше 8 с: ${proxyTest.slow}), не отвечают ${proxyTest.bad}; середина ответа ${proxyTest.median} мс, 90% укладываются в ${proxyTest.p90} мс; на неотвечающих прокси аккаунтов: ${onBad}. Причины: ${Object.entries(errs).sort((a, b) => b[1] - a[1]).slice(0, 4).map(([k, n]) => `${k} — ${n}`).join('; ') || 'нет'}`);
  })().catch((e) => { proxyTest.running = false; proxyTest.finishedAt = Date.now(); log('Прокси: проверка упала — ' + (e.message || e)); });
  return { ok: true, msg: `Проверяю ${list.length} прокси` };
}
/**
 * Удалить из списка прокси, которые не ответили при проверке, и пересадить их аккаунты на оставшиеся.
 * Перед удалением каждый «мёртвый» адрес проверяется ещё раз; удалённые строки сохраняются в data/proxies-removed-….json.
 */
const proxyPrune = { running: false, done: 0, total: 0, removed: 0, revived: 0, moved: 0, finishedAt: 0, note: '' };
function pruneProxies() {
  if (running()) return { error: 'Идёт задание — удалить прокси можно после него' };
  if (proxyTest.running || proxyPrune.running) return { error: 'Проверка прокси ещё идёт' };
  const bad = proxies.filter(isBadProxy);
  if (!bad.length) return { ok: true, msg: 'Неотвечающих прокси нет (или проверка ещё не запускалась)' };
  Object.assign(proxyPrune, { running: true, done: 0, total: bad.length, removed: 0, revived: 0, moved: 0, finishedAt: 0, note: '' });
  log(`Прокси: перепроверяю ${bad.length} неотвечающих перед удалением`);
  (async () => {
    let i = 0; const dead = [];
    await Promise.all(Array.from({ length: Math.min(150, bad.length) }, async () => {
      while (i < bad.length) {
        const p = bad[i++]; let ok = false;
        try { const r = await farm.httpRequest('https://steamcommunity.com/robots.txt', { proxy: p, timeout: 15000 }); ok = r.status > 0 && r.status < 500; } catch { /* */ }
        if (ok) { proxyHealth.by[p] = { ok: true, ms: 0 }; proxyPrune.revived++; } else dead.push(p);
        proxyPrune.done++;
      }
    }));
    if (running()) { Object.assign(proxyPrune, { running: false, finishedAt: Date.now(), note: 'началось задание — удаление отменено' }); return; }
    const left = proxies.length - dead.length;
    if (left < 50) { Object.assign(proxyPrune, { running: false, finishedAt: Date.now(), note: `осталось бы только ${left} прокси — удаление отменено` }); log('Прокси: ' + proxyPrune.note); return; }
    const gone = new Set(dead), moved = accounts.filter((a) => gone.has(a.proxyBase || a.proxy)).length;
    writeJson(path.join(DATA, `proxies-removed-${new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-')}.json`), dead);
    proxies = proxies.filter((p) => !gone.has(p)); writeJson(PROXY_FILE, proxies);
    for (const p of dead) delete proxyHealth.by[p];
    writeJson(PROXY_HEALTH_FILE, proxyHealth);
    assignProxies(false); flush();
    Object.assign(proxyPrune, { running: false, finishedAt: Date.now(), removed: dead.length, moved });
    log(`Прокси: удалено ${dead.length} неотвечающих (ожили при перепроверке и оставлены: ${proxyPrune.revived}), осталось ${proxies.length}; пересажено аккаунтов ${moved}, теперь в среднем ${Math.round(accounts.length / proxies.length)} аккаунтов на прокси`);
  })().catch((e) => { Object.assign(proxyPrune, { running: false, finishedAt: Date.now(), note: String(e.message || e) }); log('Прокси: удаление упало — ' + (e.message || e)); });
  return { ok: true, msg: `Перепроверяю ${bad.length} неотвечающих прокси и удаляю те, что снова не ответят` };
}
/** пересадить аккаунты с неотвечающих прокси на рабочие (остальные аккаунты не трогаются) */
function fixProxies() {
  if (running()) return { error: 'Идёт задание — пересадить можно после него' };
  const bad = proxies.filter(isBadProxy);
  if (!bad.length) return { ok: true, msg: 'Неотвечающих прокси нет (или проверка ещё не запускалась)' };
  if (bad.length > proxies.length * 0.6) return { error: `Не отвечает ${bad.length} из ${proxies.length} прокси — это похоже на общий сбой, а не на плохие адреса; пересадка отменена` };
  const before = accounts.filter((a) => isBadProxy(a.proxyBase || a.proxy)).length;
  assignProxies(false); flush();
  log(`Прокси: ${before} аккаунтов пересажены с ${bad.length} неотвечающих прокси на рабочие`);
  return { ok: true, msg: `Пересажено аккаунтов: ${before}` };
}
/**
 * Самолечение после задания: прокси, которые в работе подряд не отвечали или не приняли пароль (407), перепроверяются маленьким запросом;
 * не ответившие помечаются плохими, их аккаунты пересаживаются на рабочие. Сами адреса из списка не удаляются — это делает «Удалить неотвечающие».
 */
const proxyHeal = { running: false, at: 0, tested: 0, bad: 0, moved: 0, note: '' };
function healProxies() {
  if (proxyHeal.running || proxyTest.running || proxyPrune.running || !proxies.length || proxies.some(isTemplate)) return;
  const known = new Set(proxies);
  const sus = [...farm.net.byProxy.entries()].filter(([p, v]) => known.has(p) && !isBadProxy(p) && (v.streak >= 3 || v.auth > 0)).map(([p]) => p).slice(0, 400);
  if (!sus.length) return;
  proxyHeal.running = true;
  (async () => {
    let i = 0; const dead = [];
    await Promise.all(Array.from({ length: Math.min(40, sus.length) }, async () => {
      while (i < sus.length) {
        const p = sus[i++]; let ok = false, err = '';
        for (let k = 0; k < 2 && !ok; k++) { try { const r = await farm.httpRequest('https://steamcommunity.com/robots.txt', { proxy: p, timeout: 12000, tries: 1 }); ok = r.status > 0 && r.status < 500 && r.status !== 407; if (!ok) err = 'HTTP ' + r.status; } catch (e) { err = String(e.message || e).slice(0, 60); } }
        farm.net.byProxy.delete(p);
        if (ok) proxyHealth.by[p] = { ok: true, ms: 0 }; else { proxyHealth.by[p] = { ok: false, err }; dead.push(p); }
      }
    }));
    let moved = 0, note = '';
    const allBad = proxies.filter(isBadProxy).length;
    if (dead.length && !running()) {
      if (allBad > proxies.length * 0.6) note = 'плохих больше 60% — похоже на общий сбой, аккаунты не трогаю';
      else { moved = accounts.filter((a) => isBadProxy(a.proxyBase || a.proxy)).length; assignProxies(false); flush(); }
    } else if (dead.length) note = 'идёт задание — пересажу после него';
    writeJson(PROXY_HEALTH_FILE, proxyHealth);
    Object.assign(proxyHeal, { running: false, at: Date.now(), tested: sus.length, bad: dead.length, moved, note });
    log(`Прокси: после задания перепроверено ${sus.length} подозрительных — не отвечают ${dead.length}, пересажено аккаунтов ${moved}${note ? '; ' + note : ''}`);
  })().catch((e) => { proxyHeal.running = false; log('Прокси: самолечение упало — ' + (e.message || e)); });
}
function assignProxies(all) {
  if (!proxies.length) return;
  const good = proxies.filter((p) => !isBadProxy(p));
  const count = new Map((good.length >= proxies.length * 0.4 ? good : proxies).map((p) => [p, 0]));
  const base = (a) => a.proxyBase || a.proxy;
  for (const a of accounts) if (!all && a.proxy && count.has(base(a))) count.set(base(a), count.get(base(a)) + 1);
  accounts.forEach((a, i) => {
    if (!all && a.proxy && count.has(base(a))) return;
    let best = null;
    for (const [p, c] of count) if (best == null || c < count.get(best)) best = p;
    count.set(best, count.get(best) + 1);
    if (isTemplate(best)) { a.proxyBase = best; a.proxy = withSession(best, 100001 + i); } else { delete a.proxyBase; a.proxy = best; }
  });
  save();
}

// ---------------- проверка одного аккаунта ----------------
const ERES = (e) => (e && e.eresult != null ? (SteamUser.EResult[e.eresult] || e.eresult) : (e && e.message) || String(e));
const CUR = (code) => SteamUser.ECurrencyCode[code] || String(code || '');

function checkAccount(acc, useToken = true) {
  if (process.env.FARM_FAKE) return fakeCheck(acc);
  return new Promise((resolve) => {
    const opts = { autoRelogin: false, dataDirectory: path.join(DATA, 'steam') };
    if (acc.proxy) opts[/^socks/i.test(acc.proxy) ? 'socksProxy' : 'httpProxy'] = acc.proxy;
    const user = new SteamUser(opts);
    const out = { vac: [] };
    let done = false, wrapTimer = null;
    const finish = (err) => {
      if (done) return; done = true;
      clearTimeout(timer); clearTimeout(wrapTimer);
      try { user.logOff(); } catch { /* */ }
      user.removeAllListeners(); user.on('error', () => {});
      resolve(err ? { ok: false, error: err } : { ok: true, data: out });
    };
    const timer = setTimeout(() => finish('timeout'), CFG.loginTimeoutSec * 1000);

    user.on('error', (e) => {
      const name = ERES(e);
      // сохранённый токен протух — один раз пробуем обычный вход
      if (useToken && acc.refreshToken && !done) {
        done = true; clearTimeout(timer); clearTimeout(wrapTimer);
        try { user.logOff(); } catch { /* */ }
        user.removeAllListeners(); user.on('error', () => {});
        acc.refreshToken = '';
        return checkAccount(acc, false).then(resolve);
      }
      finish(name);
    });
    user.on('refreshToken', (t) => { out.refreshToken = t; });
    user.on('wallet', (has, cur, bal) => { out.wallet = { has, currency: CUR(cur), currencyId: cur, balance: bal }; });
    user.on('accountLimitations', (limited, communityBanned, locked) => { out.limited = !!limited; out.communityBanned = !!communityBanned; out.locked = !!locked; });
    user.on('vacBans', (n, appids) => { out.vac = appids || []; });
    user.on('accountInfo', (name, country) => { out.country = country; });
    user.on('emailInfo', (addr, validated) => { out.emailValidated = !!validated; });
    user.on('loggedOn', () => {
      out.steamid = user.steamID.getSteamID64();
      // сведения о кошельке и ограничениях приходят сразу после входа — даём им пару секунд
      wrapTimer = setTimeout(async () => {
        try {
          const r = await user.getUserOwnedApps(user.steamID, { includePlayedFreeGames: true, includeFreeSub: false });
          const apps = (r && r.apps) || [];
          out.gamesCount = apps.length;
          const have = new Set(apps.map((x) => Number(x.appid)));
          out.owned = Object.keys(CFG.trackedApps).map(Number).filter((id) => have.has(id));
          out.apps = [...have].slice(0, 400);                 // все игры аккаунта — чтобы не покупать набор туда, где он уже есть
        } catch (e) { out.gamesError = ERES(e); }
        finish(null);
      }, 4000);
    });

    if (useToken && acc.refreshToken) user.logOn({ refreshToken: acc.refreshToken });
    else if (!acc.shared_secret) finish('нет maFile');
    else user.logOn({ accountName: acc.login, password: acc.password, twoFactorCode: SteamTotp.generateAuthCode(acc.shared_secret) });
  });
}
function fakeCheck(acc) { // для проверки интерфейса без сети: FARM_FAKE=1 node app.js
  return new Promise((r) => setTimeout(() => {
    const h = crypto.createHash('md5').update(acc.login).digest();
    if (h[0] < 20) { const kind = ['InvalidPassword', 'RateLimitExceeded', 'timeout'][h[1] % 3];
      // временный сбой зависит от прокси: через другой адрес может пройти
      if (kind === 'InvalidPassword' || crypto.createHash('md5').update(acc.login + acc.proxy).digest()[0] < 150) return r({ ok: false, error: kind }); }
    r({ ok: true, data: { steamid: (76561197960265728n + BigInt(h.readUInt32BE(2))).toString(), wallet: { has: true, currency: h[6] < 110 ? 'IDR' : 'RUB', balance: acc.balSeen && acc.wallet ? acc.wallet.balance : h[3] < 90 ? 0 : ((h[4] % 60) + h[5] / 100) * (h[6] < 110 ? 25 : 1) },
      limited: h[6] < 8, communityBanned: false, locked: false, vac: [730], gamesCount: 1 + (h[7] % 4), owned: h[8] < 235 ? [357070] : [], apps: [...(h[8] < 235 ? [357070] : []), ...(h[9] < 25 ? [515570, 640380, 444940, 586350] : h[9] < 50 ? [515570] : [])], country: 'RU', emailValidated: true } });
  }, 60 + Math.random() * 120));
}
function applyResult(acc, res) {
  acc.checkedAt = Date.now();
  if (!res.ok) { acc.status = 'error'; acc.error = String(res.error); return; }
  const d = res.data;
  if (d.wallet) noteBalance(acc, d.wallet.balance);
  Object.assign(acc, { status: 'ok', error: '', steamid: d.steamid, wallet: d.wallet || null, limited: d.limited, communityBanned: d.communityBanned, locked: d.locked,
    vac: d.vac, gamesCount: d.gamesCount, owned: d.owned || [], country: d.country, emailValidated: d.emailValidated });
  if (d.apps) { acc.apps = d.apps; acc.appsAt = Date.now(); } else if (process.env.FARM_FAKE) { acc.apps = d.owned || []; acc.appsAt = Date.now(); }
  if (d.refreshToken) acc.refreshToken = d.refreshToken;
}

// ---------------- очередь заданий ----------------
const JOBS_FILE = path.join(DATA, 'jobs.json');
let jobsHistory = readJson(JOBS_FILE, []);   // завершённые операции, новые сверху
const shortErr = (e) => String(e || '').replace(/^(вход|покупка|продажа|повторный вход|фармит[^:]*): /, (m) => m).slice(0, 140);
function hist(acc, op, ok, note) { (acc.history || (acc.history = [])).unshift({ at: Date.now(), op, ok: !!ok, note: ok ? '' : shortErr(note) }); if (acc.history.length > 6) acc.history.length = 6; }
let job = null; // {type, total, done, ok, fail, startedAt, stop, finishedAt, conc, active: Map, dropped}
/**
 * Общий исполнитель: раздаёт аккаунты работникам, следит, чтобы через один прокси
 * шло не больше perProxy аккаунтов сразу и входы не шли чаще, чем раз в perProxyDelaySec.
 */
// временные сбои: Steam или прокси не ответили. Такие аккаунты в конце задания прогоняются ещё раз через другой прокси
const TRANSIENT = /timeout|timed out|ECONN|ETIMEDOUT|EPIPE|EHOSTUNREACH|ENETUNREACH|ENOTFOUND|EAI_AGAIN|socket|proxy|RateLimit|Throttle|ServiceUnavailable|TryAnotherCM|NoConnection|Busy|aborted|HTTP 5\d\d|HTTP 429|нет ответа|не прислал/i;
const PERMANENT = /нет maFile|профиль сообщества не настроен|InvalidPassword|AccountDisabled|Banned|Suspended|TwoFactor|AccountLogonDenied|AccountLoginDenied(?!Throttle)/i;
const isTransient = (e) => TRANSIENT.test(String(e || '')) && !PERMANENT.test(String(e || ''));
/** другой прокси для повторной попытки: случайный адрес из списка, а у шлюза с номером сессии — новый номер */
function otherProxy(acc) {
  if (acc.proxyBase && isTemplate(acc.proxyBase)) return withSession(acc.proxyBase, 200000 + Math.floor(Math.random() * 700000));
  const pool = proxies.filter((p) => p !== acc.proxy);
  return pool.length ? pool[Math.floor(Math.random() * pool.length)] : acc.proxy;
}
function runJob({ type, list, conc, perProxy, worker, retry = true }) {
  if (job && !job.finishedAt) return { error: 'Уже идёт задание' };
  if (!list.length) return { error: 'Нет аккаунтов под это условие' };
  const slots = proxies.length ? proxies.length * perProxy : perProxy;
  conc = Math.max(1, Math.min(conc, slots));
  const rounds = retry ? Math.max(0, Math.min(5, CFG.retryRounds | 0)) : 0;
  const me = job = { id: Date.now().toString(36), type, total: list.length, done: 0, ok: 0, fail: 0, retried: 0, fixed: 0, startedAt: Date.now(), stop: false, finishedAt: 0, conc, active: new Map(), dropped: 0, errors: {}, errList: [] };
  const tries = new Map(), orig = new Map(), notBefore = new Map();     // сколько раз пробовали, исходный прокси, когда можно повторить
  const bad = (acc, e) => { me.fail++; const m = shortErr(e); me.errors[m] = (me.errors[m] || 0) + 1; if (me.errList.length < 60) me.errList.push({ login: acc.login, error: m }); hist(acc, type, false, m); };
  log(`${type}: ${list.length} аккаунтов, одновременно ${conc}` + (proxies.length ? '' : ' (прокси нет — всё идёт с одного адреса)'));
  const pending = list.slice();
  const busy = new Map(), lastStart = new Map();
  let active = 0;
  /** итог попытки: true — закончили с аккаунтом, false — поставили в конец очереди на повтор */
  const settle = (acc, ok, err) => {
    const n = tries.get(acc.login) || 0;
    if (ok) {
      if (n) { me.fixed++; hist(acc, type, true); acc.history[0].note = `со ${n + 1}-й попытки, через другой прокси`; } else hist(acc, type, true);
      me.ok++; return true;
    }
    if (n < rounds && !me.stop && isTransient(err)) {
      tries.set(acc.login, n + 1); me.retried++;
      if (!orig.has(acc.login)) orig.set(acc.login, { proxy: acc.proxy, base: acc.proxyBase });
      const p = otherProxy(acc);
      if (p !== acc.proxy) { acc.proxy = p; if (!(acc.proxyBase && isTemplate(acc.proxyBase))) delete acc.proxyBase; }
      notBefore.set(acc.login, Date.now() + (process.env.FARM_FAKE ? 300 : 20000));
      pending.push(acc);                                  // в конец очереди: сначала проходят остальные
      return false;
    }
    if (orig.has(acc.login)) { const o = orig.get(acc.login); acc.proxy = o.proxy; if (o.base) acc.proxyBase = o.base; else delete acc.proxyBase; }   // не помогло — возвращаем прежний прокси
    bad(acc, err);
    return true;
  };
  const pump = () => {
    if (me.stop) pending.length = 0;
    while (active < conc && pending.length) {
      const now = Date.now();
      const idx = pending.findIndex((a) => { const k = a.proxy || 'direct'; return (busy.get(k) || 0) < perProxy && now - (lastStart.get(k) || 0) >= CFG.perProxyDelaySec * 1000 && (notBefore.get(a.login) || 0) <= now; });
      if (idx < 0) break;
      const acc = pending.splice(idx, 1)[0], k = acc.proxy || 'direct';
      busy.set(k, (busy.get(k) || 0) + 1); lastStart.set(k, Date.now()); active++;
      me.active.set(acc.login, tries.get(acc.login) ? `повтор ${tries.get(acc.login)} через другой прокси` : 'запуск');
      let final = true;
      Promise.resolve().then(() => worker(acc, me)).then((ok) => { final = settle(acc, !!ok, ok ? '' : acc.error || 'не удалось'); }, (e) => { final = settle(acc, false, e.message || e); if (final) log(`  ${acc.login}: ${e.message || e}`); })
        .finally(() => { if (final) me.done++; me.active.delete(acc.login); busy.set(k, busy.get(k) - 1); active--; save(); });
    }
    if (!pending.length && !active) {
      me.finishedAt = Date.now(); flush(); setTimeout(healProxies, 3000);
      jobsHistory.unshift({ id: me.id, type, startedAt: me.startedAt, finishedAt: me.finishedAt, total: me.total, done: me.done, ok: me.ok, fail: me.fail, retried: me.retried, fixed: me.fixed, stopped: me.stop, dropped: me.dropped, errors: me.errors, errList: me.errList });
      jobsHistory = jobsHistory.slice(0, 100); writeJson(JOBS_FILE, jobsHistory);
      log(`${type} — завершено: успешно ${me.ok}, с ошибкой ${me.fail}` + (me.retried ? `; повторных попыток ${me.retried}, из них помогло ${me.fixed}` : '') + (me.stop ? ' (остановлено)' : ''));
      return;
    }
    setTimeout(pump, 250);
  };
  pump();
  return { ok: true };
}

function filterAccounts(f, find, e, g, c) {
  let list = accounts;
  if (f === 'ok') list = list.filter((a) => a.status === 'ok');
  else if (f === 'error') list = list.filter((a) => a.status === 'error');
  else if (f === 'new') list = list.filter((a) => a.status !== 'ok' && a.status !== 'error');
  else if (f === 'money') list = list.filter((a) => a.wallet && a.wallet.balance > 0);
  else if (f === 'drops') list = list.filter((a) => a.dropsLeft > 0);
  else if (f === 'inv') list = list.filter((a) => a.inv && a.inv.n > 0);
  else if (f === 'listed') list = list.filter((a) => sales.open[a.login]);
  else if (f === 'limited') list = list.filter((a) => a.limited);
  else if (f === 'blocked') list = list.filter((a) => a.communityBanned || a.locked);
  else if (f === 'nosecret') list = list.filter((a) => !a.shared_secret);
  else if (f === 'noproxy') list = list.filter((a) => !a.proxy);
  if (e) list = list.filter((a) => a.status === 'error' && a.error === e);
  if (g) list = list.filter((a) => (a.owned || []).includes(Number(g)));
  if (c) list = list.filter((a) => (c === '?' ? !a.wallet || !a.wallet.currency : a.wallet && a.wallet.currency === c));
  if (find) list = list.filter((a) => a.login.toLowerCase().includes(find) || (a.steamid || '').includes(find) || (a.proxy || '').replace(/\/\/[^@/]*@/, '//').toLowerCase().includes(find));
  return list;
}
const openLots = (a) => { const o = sales.open[a.login]; return o ? Object.values(o).reduce((n, x) => n + x.n, 0) : 0; };
const ACC_SORT = {
  login: (a) => a.login.toLowerCase(), state: (a) => (a.status === 'ok' ? 0 : a.status === 'error' ? 2 : 1) + (a.error || ''),
  money: (a) => (a.wallet ? toRub(a.wallet.balance, a.wallet.currency) ?? -1 : -1), region: (a) => (a.wallet && a.wallet.currency) || '~',
  drops: (a) => a.dropsLeft ?? -1, dropsv: (a) => (a.dropsLeft == null ? -1 : cardValue(a).drops), inv: (a) => (a.inv ? a.inv.n : -1), invv: (a) => (a.inv ? cardValue(a).inv : -1),
  lots: openLots, games: (a) => a.gamesCount ?? -1, proxy: (a) => a.proxy || '~', checked: (a) => a.checkedAt || 0,
};
function sortAccounts(list, s, o) {
  const key = ACC_SORT[s];
  if (!key) return list;
  const dir = o === 'asc' ? 1 : -1;
  const keyed = list.map((a) => [key(a), a]);
  keyed.sort((x, y) => (x[0] < y[0] ? -dir : x[0] > y[0] ? dir : 0));
  return keyed.map((x) => x[1]);
}
function startCheck(scope, limit, x = {}) {
  let list = scope === 'one' ? accounts.filter((a) => a.login === x.login) : scope === 'filter' ? filterAccounts(x.f || 'all', String(x.q || '').toLowerCase(), x.e || '', x.g || '', x.c || '').filter((a) => a.shared_secret)
    : accounts.filter((a) => (scope === 'all' ? true : scope === 'errors' ? a.status === 'error' : a.status !== 'ok'));
  if (limit > 0) list = list.slice(0, limit);
  return runJob({ type: 'Проверка аккаунтов', list, conc: CFG.concurrency, perProxy: 1, worker: async (acc) => {
    const res = await checkAccount(acc);
    applyResult(acc, res);
    if (!res.ok) log(`  ${acc.login}: ${res.error}`);
    return res.ok;
  } });
}

/** mode: 'scan' — только посчитать невыбитые карточки; 'farm' — выбивать */
function startFarm(mode, limit, login, appids, minRub = 0) {
  let list = accounts.filter((a) => a.shared_secret && (login ? a.login === login : !a.limited && a.status !== 'error'));
  if (login) { /* один аккаунт по кнопке — без отсева */ }
  else if (mode === 'farm') list = list.filter((a) => a.dropsLeft == null || a.dropsLeft > 0);   // где карточек точно нет — не трогаем
  else list = list.filter((a) => a.dropsAt == null || Date.now() - a.dropsAt > 6 * 3600e3);
  const balRub = (a) => (a.wallet && a.wallet.balance > 0 ? toRub(a.wallet.balance, a.wallet.currency) || 0 : 0);
  if (!login && minRub > 0) {      // проверка именно аккаунтов с деньгами: сначала те, кого ещё не смотрели на площадке, потом по убыванию баланса
    list = accounts.filter((a) => a.shared_secret && !a.limited && a.status === 'ok' && balRub(a) >= minRub && !(a.market && a.market.known && Date.now() - a.market.at < 12 * 3600e3))
      .sort((x, y) => balRub(y) - balRub(x));
    if (limit > 0) { const step = Math.max(1, Math.floor(list.length / limit)); list = list.filter((_, i) => i % step === 0); }     // равномерно по всем размерам баланса
  }
  if (limit > 0) list = list.slice(0, limit);
  const scanOnly = mode !== 'farm';
  return runJob({ type: scanOnly ? 'Подсчёт невыбитых карточек' : 'Фарм карточек', list, conc: CFG.farmConcurrency, perProxy: scanOnly ? 1 : CFG.farmPerProxy, worker: async (acc, me) => {
    const opts = { scanOnly, ...(login && appids && appids.length ? { onlyApps: appids, prime: true } : {}), checkEveryMin: Math.max(20, CFG.farmCheckEveryMin), maxHoursPerGame: CFG.maxHoursPerGame, dataDir: path.join(DATA, 'steam'), timeoutSec: CFG.loginTimeoutSec,
      onState: (t) => me.active.set(acc.login, t), shouldStop: () => me.stop };
    try {
      let r;
      if (process.env.FARM_FAKE) { r = await fakeFarm(acc, opts); if (scanOnly) { const h = crypto.createHash('md5').update(acc.login + 'inv').digest(); acc.market = { known: true, allowed: h[2] < 80, reason: h[2] < 80 ? 0 : 16, allowedAt: 0, cooldownDays: 0, at: Date.now() }; acc.inv = h[0] < 90 ? { n: 1 + h[1] % 6, apps: { 357070: 1 + h[1] % 6 }, at: Date.now() } : { n: 0, apps: {}, at: Date.now() }; } }
      else {
        opts.onState('вход');
        const s = await farm.login(acc, opts);
        if (s.refreshToken) acc.refreshToken = s.refreshToken;
        acc.steamid = s.steamid;
        try {
          r = await farm.farmSession(s, acc, opts);
          if (scanOnly || !r.stopped) {   // заодно смотрим, какие карточки уже лежат в инвентаре
            try { opts.onState('инвентарь'); const cards = await ops.getCards(s, acc); const apps = {}; for (const c of cards) apps[c.appid] = (apps[c.appid] || 0) + 1; acc.inv = { n: cards.length, apps, at: Date.now() }; acc.invError = ''; }
            catch (e) { acc.invError = String(e.message || e); }
            try { opts.onState('доступ к площадке'); acc.market = await ops.marketAccess(s, acc); } catch (e) { acc.market = { known: false, note: String(e.message || e).slice(0, 60), at: Date.now() }; }
            if (scanOnly && minRub > 0) { try { opts.onState('значок CS2'); const lv = await ops.badgeLevel(s, acc, 730); if (lv != null) acc.badge730 = { level: lv, at: Date.now() }; } catch { /* */ } }
          }
        } finally { farm.closeSession(s); }
      }
      acc.drops = r.drops; acc.dropsLeft = r.drops.reduce((n, g) => n + g.remaining, 0); acc.dropsAt = Date.now(); acc.farmError = '';
      acc.cardsFarmed = (acc.cardsFarmed || 0) + r.dropped; me.dropped += r.dropped;
      if (acc.status !== 'ok') { acc.status = 'ok'; acc.error = ''; }
      return true;
    } catch (e) { acc.farmError = String(e.message || e); acc.dropsAt = Date.now(); throw e; }
  } });
}
async function fakeFarm(acc, opts) { // FARM_FAKE=1: имитация без сети
  const h = crypto.createHash('md5').update(acc.login).digest();
  const sl = (ms) => new Promise((r) => setTimeout(r, ms));
  opts.onState('вход'); await sl(100 + Math.random() * 200);
  if (h[9] < 12) throw new Error('RateLimitExceeded');
  let drops = acc.drops || (h[8] < 235 && h[10] < 200 ? [{ appid: 357070, name: 'UBERMOSH', remaining: 3 }] : []).concat(h[11] < 40 ? [{ appid: 515570, name: 'UBERMOSH Vol.3', remaining: 3 }] : []);
  drops = drops.map((g) => ({ ...g }));
  let dropped = 0;
  if (opts.scanOnly) return { drops, dropped };
  while (drops.length) {
    if (opts.shouldStop()) break;
    opts.onState(`фармит ${drops[0].name}, осталось ${drops[0].remaining}`);
    await sl(400 + Math.random() * 600);
    drops[0].remaining--; dropped++;
    if (!drops[0].remaining) drops.shift();
  }
  return { drops, dropped };
}

// ---------------- тесты: купить — выбить — продать — отчёт ----------------
/** что можно попробовать: наборы и игры из «Рынка» плюс то, что уже лежит на аккаунтах */
function hotList() {
  const out = [];
  const d = readJson(path.join(DIR, 'public', 'data.json'), null);
  if (d && d.deals) {
    for (const p of d.deals.packs || []) if (p.profit > 0 && p.appids) out.push({ kind: 'sub', subid: p.id, name: p.name || 'набор ' + p.id, price: p.price, disc: p.disc, appids: p.appids, games: p.cardGames, profit: p.profit, rev: p.rev });
    for (const g of d.deals.games || []) if (g.profit > 0 && g.subid) out.push({ kind: 'sub', subid: g.subid, name: g.name, price: g.price, disc: g.disc, appids: [g.appid], games: 1, profit: g.profit, rev: g.rev });
  }
  out.sort((a, b) => b.profit - a.profit);
  const s = summary();
  const owned = Object.entries(s.games).map(([id, g]) => ({ kind: 'owned', name: g.name, price: 0, appids: [Number(id)], games: 1, accountsWith: g.accounts, cards: g.cards })).sort((a, b) => b.cards - a.cards);
  return { owned, buy: out.slice(0, 40), marketAt: d ? d.updated : 0 };
}
/** доступ к площадке: сколько аккаунтов и денег за ней */
function marketStats() {
  const o = { yes: 0, no: 0, unknown: 0, notChecked: 0, yesRub: 0, noRub: 0, yes21: 0, cooldown: 0 };
  for (const a of accounts) {
    if (a.status !== 'ok') continue;
    const r = a.wallet ? toRub(a.wallet.balance, a.wallet.currency) || 0 : 0, m = a.market;
    if (!m) o.notChecked++; else if (!m.known) o.unknown++; else if (m.allowed) { o.yes++; o.yesRub += r; if (r >= 21) o.yes21++; if (m.cooldownDays) o.cooldown++; } else { o.no++; o.noRub += r; }
  }
  return o;
}
const marketLine = () => { const o = marketStats(); if (!o.yes && !o.no && !o.unknown) return ''; return `<p class="sub" style="margin:8px 0 0"><b>Торговая площадка</b> (нужна, чтобы покупать и продавать карточки; наборы игр покупаются и без неё): открыта у <b class="ok">${nf(o.yes)}</b> акк. с ${money(o.yesRub, 'RUB')}${o.yes21 ? `, из них с балансом от 21 ₽ — ${nf(o.yes21)}` : ''}; закрыта у <b class="bad">${nf(o.no)}</b> акк. с ${money(o.noRub, 'RUB')}${o.unknown ? `; Steam не ответил понятно по ${nf(o.unknown)}` : ''}${o.notChecked ? `; ещё не смотрели ${nf(o.notChecked)}` : ''}.${o.cooldown ? ` У ${nf(o.cooldown)} действует задержка обменов из-за входа с нового устройства.` : ''}</p>`; };
/** по аккаунтам с подходящим кошельком: у скольких игры набора уже есть */
function ownStats(item) {
  const cur = item.cur || CFG.walletCurrency, ids = (item.appids || []).map(Number), o = { all: 0, part: 0, none: 0, unknown: 0 };
  for (const a of accounts) {
    if (a.status !== 'ok' || !a.wallet || a.wallet.currency !== cur || a.wallet.balance < item.price * 1.02) continue;
    if (!a.apps) { o.unknown++; continue; }
    const n = ids.filter((id) => a.apps.includes(id)).length;
    if (n === ids.length && n) o.all++; else if (n) o.part++; else o.none++;
  }
  return o;
}
const ownLine = (item) => { const o = ownStats(item), tot = o.all + o.part + o.none + o.unknown; if (!tot) return ''; return `Из ${nf(tot)} аккаунтов с деньгами на этот набор: ни одной игры набора нет у <b>${nf(o.none)}</b>${o.part ? `, часть уже есть у ${nf(o.part)} (карточек будет меньше)` : ''}${o.all ? `, все игры уже есть у <span class="bad">${nf(o.all)}</span> — им покупка не предлагается` : ''}${o.unknown ? `, список игр ещё не читали у <span class="warn">${nf(o.unknown)}</span> — он обновится при проверке аккаунтов, а перед покупкой программа сверит его сама` : ''}.`; };
const inRunningTest = () => new Set(tests.filter((t) => t.status === 'идёт').flatMap((t) => t.logins));
function eligible(item) {
  const busy = inRunningTest();
  const base = accounts.filter((a) => a.status === 'ok' && !a.limited && a.shared_secret && a.identity_secret && !busy.has(a.login));
  if (item.kind === 'owned') return base.filter((a) => (a.drops || []).some((g) => item.appids.includes(g.appid) && g.remaining > 0));
  const cur = item.cur || CFG.walletCurrency, ids = (item.appids || []).map(Number);
  const has = (a) => (a.apps ? ids.filter((id) => a.apps.includes(id)).length : -1);     // сколько игр набора уже на аккаунте; -1 — список игр ещё не читали
  const priceFor = (a) => (item.prices ? item.prices[a.wallet.currency] : a.wallet.currency === cur ? item.price : null);      // набор с ценами по регионам подходит кошельку в любой из этих валют
  const extra = (item.more || []).reduce((n, m) => n + (Number(m.price) || 0), 0);      // связка наборов: нужен баланс сразу на все, только рублёвые кошельки, и ни одной из игр на аккаунте
  if (item.more && item.more.length) return base.filter((a) => a.wallet && a.wallet.currency === 'RUB' && a.apps && has(a) === 0 && a.wallet.balance >= (item.price + extra) * 1.02 && a.market && a.market.allowed);
  return base.filter((a) => a.wallet && priceFor(a) > 0 && a.wallet.balance >= priceFor(a) * 1.02 && !(ids.length && has(a) === ids.length))
    .sort((x, y) => { const hx = has(x), hy = has(y); return (hx < 0 ? ids.length + 0.5 : hx) - (hy < 0 ? ids.length + 0.5 : hy); });
}
function startTest(item, count, alsoLogins = [], fastLogins = []) {
  if (job && !job.finishedAt) return { error: 'Уже идёт задание — дождись его окончания' };
  const also = accounts.filter((a) => alsoLogins.includes(a.login) && a.status === 'ok' && a.shared_secret && !inRunningTest().has(a.login));   // аккаунты, где набор уже куплен: им только фарм
  const pool = eligible(item).filter((a) => !also.includes(a));
  if (!pool.length && !also.length) return { error: item.kind === 'owned' ? 'Нет свободных аккаунтов с невыбитыми карточками этой игры' : `Нет свободных аккаунтов с балансом от ${nf(item.price * 1.02, 2)} ${item.cur || CFG.walletCurrency}. Сначала проверь аккаунты или заведи баланс.` };
  // Если просили только дофармить уже купившие аккаунты (count 0) — новых покупок не делаем ни при каком раскладе.
  // 01.01.2027 здесь была ошибка: список «уже купивших» оказался пустым, и программа купила набор на новом аккаунте.
  const onlyFarm = alsoLogins.length > 0 && !(count > 0);
  if (onlyFarm && !also.length) return { error: 'Ни один из указанных аккаунтов сейчас не доступен для фарма — новых покупок не делаю' };
  const list = onlyFarm ? also : [...also, ...pool.slice(0, Math.max(1, count))];
  const t = { id: Date.now().toString(36), name: item.name, kind: item.kind, subid: item.subid || 0, appids: item.appids, price: item.price || 0, prices: item.prices || null, cur: item.kind === 'owned' ? '' : (item.cur || CFG.walletCurrency), expectedProfit: item.profit ?? null,
    more: item.more || null, packAppids: item.packAppids || null, sell: item.sell !== 'keep', createdAt: Date.now(), status: 'идёт', logins: list.map((a) => a.login), also: also.map((a) => a.login), fast: fastLogins, results: {} };
  tests.unshift(t); saveTests();
  const r = runJob({ type: `Тест «${t.name}»`, list, conc: CFG.farmConcurrency, perProxy: CFG.farmPerProxy, retry: false, worker: (acc, me) => testWorker(t, acc, me) });
  if (r.error) { tests.shift(); saveTests(); return r; }
  const me = job;
  const fin = setInterval(() => { if (me.finishedAt) { clearInterval(fin); t.status = me.stop ? 'остановлен' : 'готово'; t.finishedAt = Date.now(); saveTests(); } }, 1000);
  return { ok: true, note: list.length < count ? `Подходящих аккаунтов нашлось только ${list.length}` : '' };
}
async function testWorker(t, acc, me) {
  const wc = (acc.wallet && acc.wallet.currency) || t.cur || CFG.walletCurrency;   // валюта кошелька этого аккаунта: в ней покупка, продажа и все суммы результата
  const res = t.results[acc.login] = { step: 'вход', spent: 0, dropped: 0, listed: 0, expected: 0, error: '', cur: wc };
  const state = (x) => { res.step = x; me.active.set(acc.login, x); };
  const opts = { dataDir: path.join(DATA, 'steam'), timeoutSec: CFG.loginTimeoutSec, checkEveryMin: Math.max(20, CFG.farmCheckEveryMin), maxHoursPerGame: CFG.maxHoursPerGame, onlyApps: t.appids, prime: t.kind === 'sub', onState: state, shouldStop: () => me.stop };
  if (process.env.FARM_FAKE) return fakeTest(t, acc, res, state, me);
  let s = null;
  try {
    state('вход');
    s = await farm.login(acc, opts);
    if (s.refreshToken) acc.refreshToken = s.refreshToken;
    for (let i = 0; i < 10 && !s.user.wallet; i++) await farm.sleep(500);             // баланс приходит чуть позже входа
    const bal = () => (s.user.wallet ? s.user.wallet.balance : null);
    res.balStart = bal(); noteBalance(acc, res.balStart);
    const justBought = new Set();
    if (t.kind === 'sub' && (t.also || []).includes(acc.login)) { res.owned = true; res.note = 'набор куплен раньше — только фарм'; }   // этим аккаунтам покупка запрещена при любом ответе Steam
    else if (t.kind === 'sub') {
      // перед покупкой сверяем вживую, нет ли игр набора на аккаунте: за уже купленное Steam деньги возьмёт, а карточек не даст
      state('сверка игр');
      const packs = [{ subid: t.subid, name: t.name, price: (t.prices && t.prices[wc]) || t.price, appids: t.packAppids || t.appids }, ...(t.more || [])];      // связка: несколько наборов подряд на один аккаунт
      let have = null;
      try {
        const r = await s.user.getUserOwnedApps(s.user.steamID, { includePlayedFreeGames: true, includeFreeSub: false });
        have = new Set(((r && r.apps) || []).map((x) => Number(x.appid)));
        acc.apps = [...have].slice(0, 400); acc.appsAt = Date.now();
      } catch (e) { res.note = 'список игр аккаунта получить не удалось — покупаю без сверки'; }
      if (t.more && !have) throw new Error('список игр не получен — связку наборов без сверки не покупаю');
      for (const pk of packs) {
        const got = have ? pk.appids.filter((id) => have.has(Number(id))).length : 0;
        if (got === pk.appids.length && got) { res.note = ((res.note ? res.note + '; ' : '') + `«${pk.name}»: все игры уже есть — не покупаю`); if (packs.length === 1) res.owned = true; saveTests(); continue; }
        if (got && t.more) { res.note = ((res.note ? res.note + '; ' : '') + `«${pk.name}»: часть игр уже есть — не покупаю`); continue; }
        if (got) res.note = `на аккаунте уже есть ${got} из ${pk.appids.length} игр набора — карточек будет меньше`;
        state(packs.length > 1 ? `покупка «${pk.name}»` : 'покупка');
        const buy = () => ops.buyPackage(s, acc, pk.subid, { country: (WCUR[wc] || WCUR.RUB)[1], maxTotal: Math.round(pk.price * 100 * (1 + CFG.maxOverpayPct / 100)) });
        let b;
        try { b = await buy(); } catch (e) {
          if (!e.needFreshLogin) throw e;
          farm.closeSession(s); acc.refreshToken = '';                                   // Steam просит свежий вход по паролю
          state('повторный вход'); s = await farm.login(acc, opts, false); b = await buy();
        }
        for (const id of pk.appids) justBought.add(Number(id));
        const paid = b.total / 100;
        res.spent = r2(res.spent + paid); res.bought = true; (res.packs = res.packs || []).push(pk.subid); saveTests();
        if (acc.wallet) acc.wallet.balance = r2(acc.wallet.balance - paid);
        if (acc.salesBal != null) acc.salesBal = r2(acc.salesBal - paid);
        addLedger(acc, -paid, acc.wallet ? acc.wallet.balance : null, 'buy', `покупка «${pk.name}»`);
        { const d = feedToday(); d.spent += paid; d.bought++; notify(`🛒 Куплен «${pk.name}» на ${maskLogin(acc.login)}: −${r2(paid)} ₽, на кошельке ${acc.wallet ? r2(acc.wallet.balance) : '—'} ${wc}`); }
        await farm.sleep(8000);                                                          // игре нужно несколько секунд, чтобы появиться на аккаунте
      }
    }
    // Связка наборов: у аккаунта может быть только часть игр задания. Фармим лишь те, что есть на нём (или только что куплены),
    // иначе программа два часа «набирает время» в играх, которых на аккаунте нет.
    if (t.kind === 'sub' && t.appids.length > 1) {
      let mine = null;
      try { const r = await s.user.getUserOwnedApps(s.user.steamID, { includePlayedFreeGames: true, includeFreeSub: false }); mine = new Set(((r && r.apps) || []).map((x) => Number(x.appid))); opts.played = new Map(((r && r.apps) || []).map((x) => [Number(x.appid), Number(x.playtime_forever) || 0])); } catch { /* список не получен — оставляем все игры задания */ }
      if (mine && mine.size) { const keep = t.appids.filter((id) => mine.has(Number(id)) || justBought.has(Number(id))); if (keep.length) opts.onlyApps = keep; }
    }
    opts.fast = (t.fast || []).includes(acc.login);      // опыт: «быстрый» режим фарма на части аккаунтов
    opts.onDrop = (n) => { const add = Math.max(0, n - (res.dropped || 0)); res.dropped = n; res.dropLog = (res.dropLog || []).concat(Date.now()).slice(-40); if (add) { feedDrops.cards += add; feedDrops.accs.add(acc.login); feedToday().drops += add; } };
    const f = await farm.farmSession(s, acc, opts);
    res.dropped = f.dropped; saveTests();
    acc.cardsFarmed = (acc.cardsFarmed || 0) + f.dropped;
    if (f.drops) { acc.drops = f.drops; acc.dropsLeft = f.drops.reduce((n, g) => n + g.remaining, 0); acc.dropsAt = Date.now(); acc.farmError = ''; }
    // Конвейер: аккаунт дофармил — карточки сразу уходят обменом на хаб, его сессия ещё открыта.
    if (convOn() && !f.stopped && t.sell === false && !isHub(acc.login)) {
      const hubAcc = hubFor(t.appids), to = hubAcc ? ops.parseTradeUrl(hubAcc.tradeUrl) : null;
      if (to) {
        state('отправляю карточки на хаб');
        try {
          const sent = await ops.sendCards(s, acc, to, { appids: t.appids });
          res.sentToHub = sent.cards; saveTests();
          if (sent.cards) { feedToday().collected += sent.cards; exitState.conv.pending = Date.now(); saveExit(); notify(`📦 ${maskLogin(acc.login)} дофармил: ${f.dropped} карточек выбито, ${sent.cards} отправлено на хаб`); }
        } catch (e) { res.note = ((res.note ? res.note + '; ' : '') + 'отправка на хаб: ' + String(e.message || e).slice(0, 100)); notify(`⚠️ ${maskLogin(acc.login)}: карточки на хаб не ушли — ${String(e.message || e).slice(0, 100)}`); }
      }
    }
    const curOk = !!WCUR[wc] && fxRate(wc) != null;
    const minLocal = Math.max(1, Math.round(CFG.minCardPrice / (fxRate(wc) || 1) * 100), Math.round(((mdb.minPrice || {})[wc] || 0) * 100));   // и не ниже минимальной цены лота Steam в этой валюте   // нижняя цена задана в рублях — переводим в валюту кошелька
    if (!f.stopped && t.sell !== false && !curOk) res.note = `кошелёк в ${wc}: курс этой валюты неизвестен, продажа пропущена, карточки остались на аккаунте`;
    if (!f.stopped && t.sell !== false && curOk) {
      state('продажа');
      const sold = await ops.sellCards(s, acc, t.appids, { currencyId: WCUR[wc][0], minBuyerPrice: minLocal, wholeOnly: WHOLE_ONLY.has(wc), onState: state, shouldStop: () => me.stop });
      saveLiq(sold.liq, wc);
      res.listed = sold.listed; res.expected = sold.expected / 100; res.found = sold.found; res.byApp = Object.fromEntries(Object.entries(sold.byApp).map(([id, b]) => [id, { n: b.n, sum: b.sum / 100 }]));
    }
    if (!f.stopped && t.sell === false) { state('замер цен'); try { saveLiq(await ops.measure(s, acc, t.appids, { currencyId: (WCUR[wc] || WCUR.RUB)[0] }), wc); } catch (e) { log(`  ${acc.login}: замер цен не удался — ${e.message}`); } }
    await farm.sleep(1500);
    res.balEnd = bal(); if (acc.wallet && res.balEnd != null) acc.wallet.balance = res.balEnd;
    if (res.byApp) { addListed(acc, res.byApp, res.balEnd); delete res.byApp; }
    res.step = f.stopped ? 'остановлен' : 'готово'; me.dropped += res.dropped; saveTests();
    return true;
  } catch (e) { res.error = `${res.step}: ${e.message || e}`; res.step = 'ошибка'; saveTests(); throw e; } finally { if (s) farm.closeSession(s); }
}
async function fakeTest(t, acc, res, state, me) {
  const h = crypto.createHash('md5').update(acc.login + t.id).digest(), sl = (ms) => new Promise((r) => setTimeout(r, ms));
  state('вход'); await sl(150);
  res.balStart = acc.wallet ? acc.wallet.balance : 0;
  if (h[0] < 14) { res.error = t.kind === 'sub' ? 'покупка: Steam не начал оплату (success=2)' : 'вход: нет ответа от Steam'; res.step = 'ошибка'; saveTests(); throw new Error(res.error); }
  if (t.kind === 'sub') { state('покупка'); await sl(250); res.spent = t.price; res.bought = true; acc.balSeen = true; addLedger(acc, -res.spent, res.balStart - res.spent, 'buy', `покупка «${t.name}»`); }
  const n = t.appids.length * 3;
  for (let i = 0; i < n && !me.stop; i++) { state(`фармит, осталось ${n - i}`); await sl(150 + Math.random() * 200); res.dropped++; }
  saveLiq(Object.fromEntries(t.appids.map((id, i) => [id, { cards: 3, avgLow: 500 + h[(i + 2) % 16] * 2, volPerCard: 5 + h[(i + 5) % 16] % 60 }])));
  acc.cardsFarmed = (acc.cardsFarmed || 0) + res.dropped; acc.drops = (acc.drops || []).filter((g) => !t.appids.includes(g.appid)); acc.dropsLeft = acc.drops.reduce((k, g) => k + g.remaining, 0);
  if (t.sell === false) { res.balEnd = Math.round((res.balStart - res.spent) * 100) / 100; if (acc.wallet) acc.wallet.balance = res.balEnd; res.step = 'готово'; me.dropped += res.dropped; saveTests(); return true; }
  state('продажа'); await sl(300);
  res.listed = res.dropped; res.expected = Math.round(res.dropped * (4 + h[1] / 60) * 100) / 100; res.found = res.dropped;
  res.balEnd = Math.round((res.balStart - res.spent) * 100) / 100; if (acc.wallet) acc.wallet.balance = res.balEnd;
  { const per = res.dropped / t.appids.length, by = {}; t.appids.forEach((id) => { by[id] = { n: per, sum: r2(res.expected / t.appids.length) }; }); addListed(acc, by, res.balEnd); }
  res.step = 'готово'; me.dropped += res.dropped; saveTests(); return true;
}
/** «Обновить отчёт»: заново читаем балансы аккаунтов теста — так видно, сколько карточек уже продалось */
function refreshTest(id) {
  const t = tests.find((x) => x.id === id);
  if (!t) return { error: 'Тест не найден' };
  const list = accounts.filter((a) => t.logins.includes(a.login) && t.results[a.login] && t.results[a.login].balStart != null);
  return runJob({ type: `Отчёт по тесту «${t.name}»`, list, conc: CFG.concurrency, perProxy: 1, worker: async (acc) => {
    const r = await checkAccount(acc);
    applyResult(acc, r);
    if (r.ok && acc.wallet) { t.results[acc.login].balNow = acc.wallet.balance; t.reportAt = Date.now(); saveTests(); }
    return r.ok;
  } });
}
function testTotals(t) {
  const r = Object.values(t.results || {});
  const rb = (v, x) => toRub(v, x.cur || CFG.walletCurrency) ?? v;       // суммы результатов лежат в валюте кошелька — складываем в рублях
  const sum = (k) => r.reduce((n, x) => n + (Number(x[k]) || 0), 0), sumR = (k) => r.reduce((n, x) => n + rb(Number(x[k]) || 0, x), 0);
  const o = { accounts: t.logins.length, done: r.filter((x) => x.step === 'готово').length, errors: r.filter((x) => x.step === 'ошибка').length, bought: r.filter((x) => x.bought).length,
    spent: sumR('spent'), dropped: sum('dropped'), listed: sum('listed'), expected: sumR('expected') };
  o.expectedProfit = o.expected - o.spent;
  const withNow = r.filter((x) => x.balNow != null && x.balStart != null);
  o.actualKnown = withNow.length;
  o.actualDelta = withNow.reduce((n, x) => n + rb(x.balNow - x.balStart, x), 0);                 // изменение кошельков: выручка минус траты
  o.actualRevenue = withNow.reduce((n, x) => n + rb(x.balNow - x.balStart + (x.spent || 0), x), 0);
  return o;
}

// ---------------- учёт продаж ----------------
/** запомнить выставленное: byApp = {appid: {n, sum}}, sum в валюте кошелька */
function addListed(acc, byApp, balance) {
  const o = sales.open[acc.login] || (sales.open[acc.login] = {});
  for (const [id, b] of Object.entries(byApp || {})) { const x = o[id] || (o[id] = { n: 0, sum: 0 }); x.n += b.n; x.sum = r2(x.sum + b.sum); }
  if (!Object.keys(o).length) delete sales.open[acc.login];
  if (balance != null) acc.salesBal = balance;
  saveSales();
}
const r2 = (x) => Math.round(x * 100) / 100;
/**
 * Разнести прирост кошелька по играм. Продажа — единственное, что пополняет кошелёк фермы, поэтому прирост = выручка.
 * left — сколько лотов ещё висит (если площадка ответила), иначе число проданных оценивается по средней цене лота.
 */
function applySales(acc, balance, left) {
  const o = sales.open[acc.login];
  if (!o || balance == null) return 0;
  const raw = r2(balance - (acc.salesBal ?? balance));
  acc.salesBal = balance;
  const ids = Object.keys(o), openSum = r2(ids.reduce((n, id) => n + o[id].sum, 0)), openN = ids.reduce((n, id) => n + o[id].n, 0);
  if (raw <= 0 || !openN) { if (left === 0) delete sales.open[acc.login]; return 0; }
  const delta = Math.min(raw, openSum);                 // продать можно не больше, чем выставлено; остальной прирост — не продажа
  const all = raw >= openSum - 0.01 || left === 0;
  const soldN = all ? openN : Math.max(1, Math.min(openN - 1, left != null && left < openN ? openN - left : Math.round(openN * delta / openSum)));
  const day = sales.days[dayKey()] || (sales.days[dayKey()] = {});
  let restN = soldN, restSum = delta;
  ids.forEach((id, i) => {
    const last = i === ids.length - 1, share = o[id].sum / openSum;
    const n = all ? o[id].n : last ? Math.min(o[id].n, restN) : Math.min(o[id].n, Math.round(soldN * share)), sum = last ? r2(restSum) : r2(delta * share);
    restN -= n; restSum -= sum;
    if (n || sum) { const d = day[id] || (day[id] = { n: 0, sum: 0 }); d.n += n; d.sum = r2(d.sum + (toRub(sum, (acc.wallet && acc.wallet.currency) || CFG.walletCurrency) ?? sum)); }   // сводка продаж — в рублях
    o[id].n -= n; o[id].sum = r2(Math.max(0, o[id].sum - sum));
    if (all || o[id].n <= 0) delete o[id];
  });
  if (!Object.keys(o).length) delete sales.open[acc.login];
  { const nm = gameNames(); addLedger(acc, delta, balance, 'sale', `продажа карточек: ${ids.map((id) => nm[id] || 'игра ' + id).slice(0, 4).join(', ')}${all ? '' : ` (≈${soldN} шт.)`}`); }
  if (acc.wallet) acc.wallet.balance = balance;
  acc.balSeen = true;
  return delta;
}
function startSalesSync(auto) {
  const list = accounts.filter((a) => sales.open[a.login]);
  if (!list.length) return { error: 'На площадке нет лотов, выставленных программой' };
  let total = 0;
  const r = runJob({ type: auto ? 'Подсчёт продаж (по расписанию)' : 'Подсчёт продаж', list, conc: CFG.concurrency, perProxy: 1, worker: async (acc, me) => {
    if (process.env.FARM_FAKE) {
      await new Promise((x) => setTimeout(x, 60));
      const o = sales.open[acc.login], sum = Object.values(o).reduce((n, x) => n + x.sum, 0), part = Math.random() < 0.3 ? 1 : 0.2 + Math.random() * 0.5;
      const bal = r2((acc.salesBal ?? 0) + sum * part);
      total += noteBalance(acc, bal, part === 1 ? 0 : null); return true;
    }
    let s = null;
    try {
      s = await farm.login(acc, { dataDir: path.join(DATA, 'steam'), timeoutSec: CFG.loginTimeoutSec });
      if (s.refreshToken) acc.refreshToken = s.refreshToken;
      for (let i = 0; i < 10 && !s.user.wallet; i++) await farm.sleep(500);
      if (!s.user.wallet) throw new Error('Steam не прислал баланс');
      const left = await ops.activeListingsCount(s, acc);
      total += noteBalance(acc, s.user.wallet.balance, left);
      return true;
    } finally { if (s) farm.closeSession(s); }
  } });
  if (r.error) return r;
  const me = job, fin = setInterval(() => { if (me.finishedAt) { clearInterval(fin); sales.syncAt = Date.now(); saveSales(); log(`Продажи: с прошлого подсчёта пришло ${nf(total, 2)} ${CFG.walletCurrency}`); } }, 1000);
  return { ok: true };
}
setInterval(() => {   // сам обходит аккаунты с лотами, когда панель свободна
  if (!CFG.salesSyncEveryHours || (job && !job.finishedAt) || !Object.keys(sales.open).length) return;
  if (Date.now() - (sales.syncAt || 0) >= CFG.salesSyncEveryHours * 3600e3) { sales.syncAt = Date.now(); startSalesSync(true); }
}, 60e3).unref();
let namesCache = null, namesAt = 0;
function gameNames() {
  if (namesCache && Date.now() - namesAt < 30000) return namesCache;
  const m = {};
  for (const [id, n] of Object.entries(CFG.trackedApps || {})) m[id] = n;
  const d = readJson(path.join(DIR, 'public', 'data.json'), null);
  if (d && d.deals) for (const g of d.deals.games || []) m[g.appid] = g.name;
  for (const [id, g] of Object.entries(summary().games)) m[id] = g.name;
  namesCache = m; namesAt = Date.now();
  return m;
}
function salesReport() {
  const today = dayKey(), yest = dayKey(Date.now() - 864e5), week = dayKey(Date.now() - 6 * 864e5), names = gameNames();
  const rows = {}, tot = { today: z(), yest: z(), week: z(), all: z(), open: z() };
  function z() { return { n: 0, sum: 0 }; }
  const row = (id) => rows[id] || (rows[id] = { appid: id, name: names[id] || 'игра ' + id, today: z(), yest: z(), week: z(), all: z(), open: z() });
  const add = (a, b) => { a.n += b.n; a.sum += b.sum; };
  for (const [day, apps] of Object.entries(sales.days)) for (const [id, v] of Object.entries(apps)) {
    const r = row(id);
    for (const k of ['all', ...(day === today ? ['today'] : []), ...(day === yest ? ['yest'] : []), ...(day >= week ? ['week'] : [])]) { add(r[k], v); add(tot[k], v); }
  }
  let accs = 0;
  for (const o of Object.values(sales.open)) { accs++; for (const [id, v] of Object.entries(o)) { add(row(id).open, v); add(tot.open, v); } }
  const days = Object.keys(sales.days).sort().reverse().slice(0, 14).map((d) => ({ day: d, ...Object.values(sales.days[d]).reduce((a, v) => (add(a, v), a), z()) }));
  return { rows: Object.values(rows).sort((a, b) => b.today.sum - a.today.sum || b.all.sum - a.all.sum), tot, days, accs };
}

// ---------------- сбор карточек на один аккаунт ----------------
function startCollect(tradeUrl, appid, limit, extra = {}) {
  const to = ops.parseTradeUrl(tradeUrl);
  if (!to) return { error: 'Не похоже на ссылку на обмен. Нужна вида https://steamcommunity.com/tradeoffer/new/?partner=…&token=…' };
  collect.tradeUrl = String(tradeUrl).trim();
  const main = accounts.find((a) => a.steamid === to.partner64) || null;      // получатель есть в списке — обмены примутся сами
  let list = accounts.filter((a) => a.status === 'ok' && a.identity_secret && a.shared_secret && a.steamid !== to.partner64 && !a.locked)
    .sort((a, b) => (a.collectedAt || 0) - (b.collectedAt || 0));               // сначала те, с кого давно не собирали
  if (extra.logins && extra.logins.length) list = list.filter((a) => extra.logins.includes(a.login));      // собрать только с этих аккаунтов
  if (limit > 0) list = list.slice(0, limit);
  const appids = extra.appids && extra.appids.length ? extra.appids.map(Number) : appid ? [Number(appid)] : [];
  const run = { id: Date.now().toString(36), at: Date.now(), appid: Number(appid) || 0, to: to.partner64, mainLogin: main ? main.login : '', accounts: list.length, senders: 0, cards: 0, offers: 0, accepted: 0, acceptErrors: 0, byApp: {}, status: 'идёт', lastError: '' };
  const queue = [];
  let mainSession = null, accepting = false, senders = true;
  const opts = { dataDir: path.join(DATA, 'steam'), timeoutSec: CFG.loginTimeoutSec };
  const acceptLoop = async () => {
    if (!main || accepting) return;
    accepting = true;
    try {
      while (queue.length) {
        const q = queue.shift();
        try {
          if (process.env.FARM_FAKE) await new Promise((x) => setTimeout(x, 15));
          else { if (!mainSession) mainSession = await farm.login(main, opts); await ops.acceptOffer(mainSession, main, q.id, q.from); await farm.sleep(700); }
          run.accepted++;
        } catch (e) { run.acceptErrors++; run.lastError = e.message || String(e); if (mainSession && /HTTP 40[13]/.test(run.lastError)) { farm.closeSession(mainSession); mainSession = null; } }
      }
    } finally { accepting = false; if (!senders && !queue.length) { if (mainSession) farm.closeSession(mainSession); mainSession = null; run.status = run.stopped ? 'остановлен' : 'готово'; saveCollect(); } }
  };
  const r = runJob({ type: 'Сбор карточек на один аккаунт', list, conc: CFG.concurrency, perProxy: 1, retry: false, worker: async (acc, me) => {
    let res;
    if (process.env.FARM_FAKE) {
      await new Promise((x) => setTimeout(x, 80));
      const h = crypto.createHash('md5').update(acc.login + run.id).digest(), ids = appids.length ? appids : Object.keys(CFG.trackedApps).slice(0, 3).map(Number);
      res = { cards: 0, byApp: {}, offers: h[0] < 60 ? [] : ['9' + h.readUInt32BE(1)] };
      if (res.offers.length) for (const id of ids) { const n = 1 + h[id % 12] % 3; res.byApp[id] = n; res.cards += n; }
    } else {
      let s = null;
      try {
        s = await farm.login(acc, opts);
        if (s.refreshToken) acc.refreshToken = s.refreshToken;
        res = await ops.sendCards(s, acc, to, { appids, onState: (x) => me.active.set(acc.login, x) });
      } finally { if (s) farm.closeSession(s); }
    }
    acc.collectedAt = Date.now();
    if (res.cards) { run.senders++; run.cards += res.cards; run.offers += res.offers.length; for (const [id, n] of Object.entries(res.byApp)) run.byApp[id] = (run.byApp[id] || 0) + n; }
    for (const id of res.offers) queue.push({ id, from: acc.steamid });
    acceptLoop();
    return true;
  } });
  if (r.error) return r;
  collect.runs.unshift(run); collect.runs = collect.runs.slice(0, 30); saveCollect();
  const me = job, fin = setInterval(() => { saveCollect(); if (me.finishedAt) { clearInterval(fin); senders = false; run.stopped = me.stop; if (!main) { run.status = me.stop ? 'остановлен' : 'готово'; saveCollect(); } else acceptLoop(); } }, 2000);
  return { ok: true, note: main ? '' : 'Получателя нет в списке аккаунтов — обмены придётся принять на нём вручную.' };
}

// ---------------- сводка ----------------
/** сколько получит продавец за одну карточку игры по базе наборов, в рублях; null — набора нет в базе */
function cardRub(appid) {
  const { sets, sane } = marketData(), v = sets[appid];
  if (!v || !v[0]) return null;
  const l = liqAll()[appid];                                     // свой замер, а без него — настоящие продажи за 30 дней
  const buyer = l && l.avgLow ? l.avgLow : Math.min(v[1] / v[0], sane ? sane.cap : Infinity);   // без замера не верим ценам мёртвых игр
  return model.sellerGets(Math.round(buyer * 100)) / 100;
}
/** стоимость карточек аккаунта: тех, что ещё выпадут, и тех, что уже лежат в инвентаре */
function cardValue(a) {
  let drops = 0, inv = 0, unknown = 0;
  for (const g of a.drops || []) { const c = cardRub(g.appid); if (c == null) unknown += g.remaining; else drops += g.remaining * c; }
  for (const [id, n] of Object.entries((a.inv && a.inv.apps) || {})) { const c = cardRub(id); if (c == null) unknown += n; else inv += n * c; }
  return { drops, inv, unknown };
}
function summary() {
  const s = { total: accounts.length, ok: 0, error: 0, fresh: 0, noSecret: 0, limited: 0, communityBanned: 0, locked: 0, withBalance: 0, wallet: {}, tracked: {}, errors: {}, proxies: proxies.length, noProxy: 0 };
  s.scanned = 0; s.withDrops = 0; s.dropsLeft = 0; s.cardsFarmed = 0; s.games = {};
  s.walletRub = 0; s.walletNoRate = 0; s.dropsRub = 0; s.invCards = 0; s.invRub = 0; s.invAccounts = 0;
  for (const id of Object.keys(CFG.trackedApps)) s.tracked[id] = 0;
  for (const a of accounts) {
    if (a.status === 'ok') s.ok++; else if (a.status === 'error') { s.error++; s.errors[a.error] = (s.errors[a.error] || 0) + 1; } else s.fresh++;
    if (!a.shared_secret) s.noSecret++;
    if (!a.proxy) s.noProxy++;
    if (a.limited) s.limited++;
    if (a.communityBanned) s.communityBanned++;
    if (a.locked) s.locked++;
    if (a.wallet && a.wallet.balance > 0) { s.withBalance++; s.wallet[a.wallet.currency] = (s.wallet[a.wallet.currency] || 0) + a.wallet.balance; const r = toRub(a.wallet.balance, a.wallet.currency); if (r == null) s.walletNoRate++; else s.walletRub += r; }
    if (a.drops && a.drops.length || a.inv) { const v = cardValue(a); s.dropsRub += v.drops; s.invRub += v.inv; }
    if (a.inv && a.inv.n) { s.invCards += a.inv.n; s.invAccounts++; }
    for (const id of a.owned || []) if (id in s.tracked) s.tracked[id]++;
    if (a.dropsLeft != null) { s.scanned++; if (a.dropsLeft > 0) s.withDrops++; s.dropsLeft += a.dropsLeft; }
    s.cardsFarmed += a.cardsFarmed || 0;
    for (const g of a.drops || []) { const x = s.games[g.appid] || (s.games[g.appid] = { name: g.name, accounts: 0, cards: 0, inv: 0 }); x.accounts++; x.cards += g.remaining; }
    for (const [id, n] of Object.entries((a.inv && a.inv.apps) || {})) { const x = s.games[id] || (s.games[id] = { name: '', accounts: 0, cards: 0, inv: 0 }); x.inv += n; }
  }
  return s;
}

// ---------------- страницы ----------------
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const p2 = (n) => String(n).padStart(2, '0');
/** дата и время по часам компьютера, на котором запущена программа */
const dt = (t) => { if (!t) return ''; const d = new Date(t), now = new Date(); return `${p2(d.getDate())}.${p2(d.getMonth() + 1)}${d.getFullYear() !== now.getFullYear() ? '.' + d.getFullYear() : ''} ${p2(d.getHours())}:${p2(d.getMinutes())}`; };
const ago = (t) => { if (!t) return 'никогда'; const m = Math.round((Date.now() - t) / 60000); return m < 1 ? 'только что' : m < 60 ? `${m} мин назад` : m < 48 * 60 ? `${Math.round(m / 60)} ч назад` : `${Math.round(m / 1440)} дн назад`; };
const dur = (ms) => { const s = Math.round(ms / 1000); return s < 60 ? `${s} с` : s < 3600 ? `${Math.floor(s / 60)} мин ${s % 60} с` : `${Math.floor(s / 3600)} ч ${Math.floor(s % 3600 / 60)} мин`; };
const nf = (x, d = 0) => Number(x || 0).toLocaleString('ru-RU', { minimumFractionDigits: d, maximumFractionDigits: d });
const SYM = { RUB: '₽', USD: '$', EUR: '€', KZT: '₸', TRY: '₺', UAH: '₴', GBP: '£', IDR: 'Rp', INR: '₹', CNY: '¥', JPY: '¥', KRW: '₩', VND: '₫', PHP: '₱', BRL: 'R$', PLN: 'zł', THB: '฿', ILS: '₪' };
const sym = (c = CFG.walletCurrency) => SYM[c] || c;
const money = (x, c) => `${nf(x, 2)} ${sym(c)}`;
const signed = (x, c) => `${x >= 0 ? '+' : '−'}${nf(Math.abs(x), 2)} ${sym(c)}`;
const CSS = fs.readFileSync(path.join(DIR, 'ui', 'style.css'), 'utf8');
const CLIENT = fs.readFileSync(path.join(DIR, 'ui', 'client.js'), 'utf8');
const card = (v, l, cls = '', href = '') => (href ? `<a class="card" href="${href}">` : '<div class="card">') + `<div class="v ${cls}">${v}</div><div class="l">${l}</div>` + (href ? '</a>' : '</div>');
const field = (label, control, cls = '') => `<label class="field ${cls}"><span>${label}</span>${control}</label>`;
const badge = (t, cls = '') => `<span class="badge ${cls}">${t}</span>`;
const accLink = (login) => `<a href="/account?login=${encodeURIComponent(login)}">${esc(login)}</a>`;
const running = () => !!(job && !job.finishedAt);
/** кнопка, запускающая задание: пока идёт другое задание, она выключена */
const jobBtn = (label, cls = 'pri', off = false, title = '') => `<button class="${cls}" data-job${off ? ' data-off' : ''}${title ? ` data-title="${esc(title)}"` : ''}${off || running() ? ' disabled' : ''}${off && title ? ` title="${esc(title)}"` : ''}>${label}</button>`;
const ERR_HINT = [
  [/InvalidPassword/i, 'неверный логин или пароль'], [/RateLimit|Throttle/i, 'Steam ограничил входы с этого адреса — подожди час или добавь прокси'],
  [/TwoFactorCodeMismatch|InvalidLoginAuthCode/i, 'код из maFile не подошёл — проверь, что maFile от этого аккаунта и часы на компьютере точные'],
  [/AccountLogonDenied|AccountLoginDenied/i, 'Steam просит код с почты — у аккаунта нет мобильного аутентификатора'], [/timeout|нет ответа/i, 'Steam или прокси не ответили вовремя — попробуй ещё раз'],
  [/ECONNREFUSED|ECONNRESET|ENOTFOUND|EHOSTUNREACH|proxy|socket/i, 'не работает прокси этого аккаунта'], [/Banned|Suspended|AccountDisabled/i, 'аккаунт заблокирован'], [/нет maFile/i, 'положи maFile и повтори импорт'],
];
const errHint = (e) => { const h = ERR_HINT.find(([re]) => re.test(String(e || ''))); return h ? h[1] : ''; };
function jobView() {
  if (!job) return null;
  const run = !job.finishedAt;
  return { type: job.type, total: job.total, done: job.done, ok: job.ok, fail: job.fail, stop: job.stop, finishedAt: job.finishedAt, startedAt: job.startedAt, active: job.active.size, conc: job.conc, dropped: job.dropped, retried: job.retried || 0, fixed: job.fixed || 0, waiting: run ? Math.max(0, job.total - job.done - job.active.size) : 0,
    eta: run && job.done > 5 ? Math.round((Date.now() - job.startedAt) / job.done * (job.total - job.done) / 60000) : null };
}
let VERSION = ''; try { VERSION = JSON.parse(fs.readFileSync(path.join(DIR, 'package.json'), 'utf8')).version; } catch { /* */ }
const TABS = [['/', 'Деньги'], ['/accounts', 'Аккаунты'], ['/collect', 'Сбор'], ['/proxies', 'Прокси'], ['/ops', 'Журнал'], ['/settings', 'Настройки'], ['/more', 'Остальное']];
function page(title, tab, body, { live = false } = {}) {
  return `<!doctype html><html lang="ru"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)} — steamfarm</title><style>${CSS}</style></head>
<body${live ? ' data-live' : ''}><nav><b>steamfarm</b>${updAvailable() ? `<a href="/settings#update" style="color:var(--warn)">обновление ${esc(upd.latest)}</a>` : ''}${TABS.map(([h, t]) => `<a href="${h}"${h === tab ? ' class="on" aria-current="page"' : ''}>${t}</a>`).join('')}</nav>
<div id="job"${running() ? ' class="show"' : ''}><div class="in"><span class="t">${running() ? esc(job.type) : ''}</span><span class="d"></span><a href="/ops">подробнее</a><button type="button" class="stop dng" onclick="stopJob()">Остановить</button><div class="bar"><i style="width:${job && job.total ? Math.round(job.done / job.total * 100) : 0}%"></i></div></div></div>
<main>${body}<p class="mut" style="margin:40px 0 0;font-size:12px;overflow-wrap:anywhere">steamfarm ${esc(VERSION)} · папка программы и данных: ${esc(DIR)} · <a href="/report.txt">скачать сводку для разбора</a> (без паролей и прокси)</p></main><div id="toasts" role="status" aria-live="polite"></div>
<script>${CLIENT}</script></body></html>`;
}
const emptyBox = (text, action = '') => `<div class="empty">${text}${action ? `<div>${action}</div>` : ''}</div>`;
const linkBtn = (href, label) => `<a href="${href}"><button type="button">${label}</button></a>`;
const limitField = (def, hint = 'аккаунтов, 0 — все') => field('Сколько', `<input name="limit" type="number" min="0" value="${def}">`) + `<span class="mut" style="padding-bottom:8px">${hint}</span>`;

// ---------- главная: схема «кошельки → значки → сбор» ----------
const SET_RUB = 19, CHEAP_RUB = 11;          // сколько стоит набор карточек CS2 и самый дешёвый набор (оценка по первым покупкам)
function tiersData() {
  const rub = (x) => (x.wallet && x.wallet.balance > 0 ? toRub(x.wallet.balance, x.wallet.currency) || 0 : 0), ok = accounts.filter((x) => x.status === 'ok' && rub(x) > 0);
  const rows = [['от 85 ₽', '5 значков CS2', 85, Infinity], ['51–85 ₽', '3–4 значка', 51, 85], ['34–51 ₽', '2 значка', 34, 51], ['17–34 ₽', '1 значок', SET_RUB, 34], ['11–17 ₽', 'дешёвый набор или самоцветы', CHEAP_RUB, SET_RUB], ['5–11 ₽', 'самоцветы', 5, CHEAP_RUB], ['меньше 5 ₽', 'ничего', 0.0001, 5]].map(([name, what, lo, hi]) => {
    const t = ok.filter((x) => rub(x) >= lo && rub(x) < hi), k = t.filter((x) => x.market && x.market.known);
    return { name, what, lo, n: t.length, sum: t.reduce((n, x) => n + rub(x), 0), open: k.filter((x) => x.market.allowed).length, closed: k.filter((x) => !x.market.allowed).length, unknown: t.length - k.length };
  });
  const ready = ok.filter((x) => rub(x) >= SET_RUB && x.market && x.market.known && x.market.allowed && (!x.badge730 || x.badge730.level < 5));
  const crafts = (arr) => arr.reduce((n, x) => n + Math.min(5 - ((x.badge730 && x.badge730.level) || 0), Math.floor(rub(x) / SET_RUB)), 0);
  const byCur = {}; for (const x of ready) { const c = x.wallet.currency, b = byCur[c] || (byCur[c] = { n: 0, crafts: 0 }); b.n++; b.crafts += Math.min(5, Math.floor(rub(x) / SET_RUB)); }
  return { rows, total: ok.reduce((n, x) => n + rub(x), 0), ready: ready.length, readyCrafts: crafts(ready), byCur, all: ok.filter((x) => rub(x) >= SET_RUB).length };
}
function craftTotals() {
  const done = craftLog.filter((c) => c.crafted), accs = new Set(done.map((c) => c.login));
  return { crafts: done.length, accounts: accs.size, spent: craftLog.reduce((n, c) => n + (Number(c.spent) || 0), 0), gems: craftLog.reduce((n, c) => n + (c.gems || 0), 0), failed: craftLog.filter((c) => c.error && !c.crafted).length };
}
// ---------- способы потратить кошелёк с выгодой: расчёт по текущим ценам площадки ----------
const SCHEME_FILE = path.join(DATA, 'schemes.json');
let schemeData = readJson(SCHEME_FILE, { at: 0, prices: {} });
// цены по умолчанию — ручной замер 31.12.2026–01.01.2027, в рублях для покупателя; заменяются свежими после «Обновить цены»
const SCHEME_DEFAULTS = { '730-SWAT': 4.2, '730-FBI': 2.7, '730-Balkan': 3.4, '730-Anarchist': 3.4, '730-IDF': 3.4, '753-Sack of Gems': 57, '5612210-Warm Lights': 13.4, '5612210-Snowdrift': 13.4 };
const SCHEME_FIXED = { cs2bg: 6.3, cheapSet: 11, nukPack: 21 };           // то, что историей продаж пока не меряется
const SALE_END = Date.UTC(2027, 0, 4, 18, 0);                             // конец зимней распродажи: после него значок не даёт карточку распродажи
/** свежая цена радара: самый дешёвый лот предмета в рублях за последние дни, иначе null */
function radarPrice(hash, appid = 753) {
  const days = Object.keys((typeof watch === 'undefined' ? { days: {} } : watch).days).sort().slice(-4).reverse();
  for (const d of days) { const v = watch.days[d][appid + '|' + hash]; if (v && v[0] > 0) return v[0]; }
  return null;
}
const sPrice = (k) => radarPrice(k) || ((schemeData.prices[k] || {}).median > 0 ? schemeData.prices[k].median : SCHEME_DEFAULTS[k]);
const sNet = (buyer) => buyer / 1.15;                                     // сколько получает продавец с цены покупателя (комиссия площадки ~13%)
const schemeRun = { running: false, note: '' };
// идеи, найденные разведкой, но ещё не проверенные на аккаунтах: [дата, название, суть, что проверить]
const SCHEME_IDEAS = [
  ['01.01.2027', 'Кликеры с выпадением предметов (Bongo Cat, Banana, Cats, Egg, Fish Idle 2)', 'Бесплатные игры, которые раз в 30 минут – 3 часа роняют предмет в инвентарь; предметы продаются на площадке.', 'Проверено 01.01 по площадке: рынки мёртвые. У Bongo Cat 428 из 565 предметов стоят на минимуме 0,03 $ (продавцу 0,01 $), на один обычный предмет 60–70 тысяч лотов при 10–200 продажах в неделю. У остальных то же. Тупик; смотреть только новые игры в первые дни после выхода.'],
  ['01.01.2027', 'Наборы карточек — ботам за ключи TF2', 'Боты уровней покупают полные наборы: в объявлениях от 9 до 23 наборов за ключ, то есть примерно 8–20 ₽ за набор при ключе около 178 ₽. Это прямой выход в ключи без площадки.', 'Карточки, купленные на площадке, неделю нельзя передать; с фарма — можно сразу. Узнать реальный курс и лимит на одну игру у 2–3 ботов.'],
  ['01.01.2027', 'Чулок TF2 (Smissmas, до 7 января)', 'Каждый, кто заходит в TF2 во время события, получает подарочный чулок с предметами.', 'Проверено 01.01: программа заходит в игру без клиента, чулок выдаётся, но на бесплатных аккаунтах чулок и всё из него непередаваемое и непродаваемое. Тупик; сам способ входа пригодится для других раздач.'],
  ['01.01.2027', 'Бесплатное дополнение к бесплатной игре', 'Раздача World of Warships давала карточки, потому что это дополнение к бесплатной игре. Обычные раздачи «навсегда» карточек не дают.', 'Проверено 01.01 на The Gloaming Hand — First Light Pack: игра и дополнение берутся бесплатно, но карточек у игры нет. Тупик; ждём раздачу у игры с карточками.'],
  ['01.01.2027', 'Самоцветы → наборы карточек → продажа', 'Из самоцветов можно собрать набор карточек игры, которая есть на аккаунте, и продать дороже затрат. Известная схема, выгодна не для всех игр.', 'Посчитать по играм, которые уже есть на аккаунтах (у всех есть CS2): цена набора из 3 карточек против цены самоцветов.'],
];
/** раз в сутки и по кнопке: несколько запросов истории продаж из-под одного рублёвого аккаунта */
async function refreshSchemes(why) {
  if (schemeRun.running) return { error: 'Цены уже обновляются' };
  schemeRun.running = true; schemeRun.note = '';
  (async () => {
    const sc = await scoutOpen('RUB');
    if (!sc) { schemeRun.note = 'нет свободного рублёвого аккаунта'; return; }
    let got = 0;
    try {
      for (const h of Object.keys(SCHEME_DEFAULTS)) {
        try { const x = await ops.priceHistory(sc.s, sc.acc, 753, h, 3); if (x && x.median > 0) { schemeData.prices[h] = { median: r2(x.median), day: x.day, at: Date.now() }; got++; } }
        catch (e) { schemeRun.note = String(e.message || e).slice(0, 80); if (/429/.test(schemeRun.note)) break; }
        await farm.sleep(4000);
      }
    } finally { farm.closeSession(sc.s); }
    if (got) { schemeData.at = Date.now(); writeJson(SCHEME_FILE, schemeData); }
    log(`Схемы: цены обновлены (${why}) — получено ${got} из ${Object.keys(SCHEME_DEFAULTS).length}${schemeRun.note ? '; ' + schemeRun.note : ''}`);
  })().catch((e) => { schemeRun.note = String(e.message || e); }).finally(() => { schemeRun.running = false; });
  return { ok: true, msg: 'Обновляю цены — около минуты' };
}
setInterval(() => { if (!process.env.FARM_FAKE && !schemeRun.running && Date.now() - (schemeData.at || 0) > 24 * 3600e3 && accounts.length) refreshSchemes('раз в сутки'); }, 30 * 60e3).unref();
/** список способов с расчётом; сортировка — по прибыли на потраченный рубль, сначала те, что уже работают */
function schemesList() {
  const t = tiersData(), okAcc = accounts.filter((x) => x.status === 'ok'), saleOn = Date.now() < SALE_END;
  const saleNames = ['Snow Pines', 'Snow Glow', 'Winter Retreat', 'Snow Dragon', 'Snowdrift', 'Frosty Fellows', 'Moonlit Cabin', 'Fir Friends', 'Warm Lights', 'Flurry Friends'].map((n) => radarPrice('5612210-' + n)).filter(Boolean);
  const gem = sNet(sPrice('753-Sack of Gems')) / 1000, sale = sNet(saleNames.length ? saleNames.reduce((a, b) => a + b, 0) / saleNames.length : (SCHEME_DEFAULTS['5612210-Warm Lights'] + SCHEME_DEFAULTS['5612210-Snowdrift']) / 2);
  const cs2Cost = Math.max(18.8, ['730-SWAT', '730-FBI', '730-Balkan', '730-Anarchist', '730-IDF'].reduce((n, h) => n + sPrice(h), 0));      // 18,8 ₽ — сколько набор стоил нам на деле 01.01
  // NukGames: 17 карточек с фарма; цена карточки игры — средний минимальный лот её карточек по радару
  let nukOut = 0, nukKnown = true;
  for (const [id, g] of Object.entries(NUK)) { const ps = g.cards.map((c) => radarPrice(id + '-' + c)).filter(Boolean); if (!ps.length) { nukKnown = false; continue; } nukOut += g.drops * sNet(ps.reduce((a, b) => a + b, 0) / ps.length); }
  if (!nukKnown) nukOut = 40;
  const rubAcc = okAcc.filter((x) => x.wallet && x.wallet.currency === 'RUB' && x.wallet.balance >= NUK_ITEM.price * 1.02);
  const nukHave = new Set(tests.filter((x) => x.subid === NUK_ITEM.subid).flatMap((x) => x.logins || []));
  const mk = (o) => ({ ...o, profit: o.out - o.cost, pct: o.cost ? Math.round((o.out / o.cost - 1) * 100) : null });
  const list = [
    mk({ id: 'nuk', name: 'Набор NukGames → фарм → продажа карточек', how: 'Купить набор из 4 игр за 21 ₽ → 2 часа прогрева и около 12 часов фарма → 17 карточек → продать на площадке. Карточки с фарма продаются и передаются сразу.', cost: NUK_ITEM.price, out: nukOut,
      fit: `${Object.entries(nukFit(nukHave)).map(([c, v]) => `${c}: ${nf(v.n)} акк. (набор ${nf(v.rub, 1)} ₽)`).join(' · ') || 'нет аккаунтов с нужным балансом'}; уже куплен на ${nf(nukHave.size)}`, time: '≈14 часов на аккаунт, аккаунты идут параллельно', traffic: '≈3 МБ на аккаунт', state: ['покупка и фарм работают; продажа ещё не проверена', 'warn'],
      note: 'Выход — по сегодняшним ценам радара; по истории цены этих карточек год почти не менялись. Продавать не больше 20–30 штук каждой карточки в день. Скидка 90 % на набор, вероятно, до конца распродажи.', action: '#nuk' }),
    mk({ id: 'cs2', name: 'Значок CS2', how: 'Купить на площадке 5 карточек CS2 → скрафтить значок → карточка распродажи, фон и смайлик (их — в 200 самоцветов).', cost: cs2Cost, out: (saleOn ? sale : 0) + 200 * gem,
      fit: `${nf(t.ready)} акк. с открытой площадкой, ${nf(t.readyCrafts)} значков; сейчас работает только на рублёвых кошельках`, time: 'минуты на аккаунт', traffic: '≈0,1 МБ на аккаунт', state: saleOn ? ['работает', 'ok'] : ['распродажа кончилась — в минус', 'bad'],
      note: saleOn ? 'Почти в ноль: смысл — достать деньги с аккаунта, а не заработать. Выпавшее нельзя передать и продать 7 дней. До 5 значков на аккаунт.' : 'Без карточки распродажи выходит в минус: ждём следующую распродажу.', action: '#craft' }),
    mk({ id: 'free', name: 'Бесплатные раздачи', how: 'Взять бесплатную лицензию на всех аккаунтах, при необходимости «зайти в игру» и забрать предмет или карточку.', cost: 0, out: 0,
      fit: `${nf(okAcc.length)} акк.`, time: 'минуты на аккаунт', traffic: '≈0,05 МБ на аккаунт', state: ['сейчас раздач нет — ждём разведку', ''], note: 'Массовая команда готова. Последняя подходящая раздача — World of Warships, закрылась 25 декабря.', action: '#claim' }),
  ];
  const fit = nukFit(nukHave);
  return { list, at: watch.at, saleOn, gem, sale, nukOut, nukKnown, rubAcc: rubAcc.length, nukHave: nukHave.size, nukFit: fit, nukAll: Object.values(fit).reduce((n, v) => n + v.n, 0) };
}
// ---------- радар цен: ежедневный снимок цен и продаж по нашим предметам и по всем играм, чьи карточки программа знает ----------
// Запросы идут из-под своих рублёвых аккаунтов через их прокси (адрес priceoverview, ответ — сотни байт), до 150 на аккаунт: домашний адрес не трогается.
// Цель — видеть тренд (сколько выставлять в день, чтобы не давить цену) и ловить всплески: игра, чьи карточки вдруг подорожали в разы.
const WATCH_FILE = path.join(DATA, 'price-watch.json');
let watch = readJson(WATCH_FILE, { days: {}, at: 0, note: '', v: 2 });
if (watch.v !== 2) watch = { days: {}, at: 0, note: '', v: 2 };      // прежний формат снимков (до стакана заявок) не годится      // days['2027-01-01']['753|hash'] = [мин. цена ₽, медиана ₽, продаж за сутки]
const watchRun = { running: false, done: 0, total: 0, ok: 0, note: '' };
const WATCH_CORE = [[753, '753-Sack of Gems', 'Мешок самоцветов'], [440, 'Mann Co. Supply Crate Key', 'Ключ TF2'], [440, 'Tour of Duty Ticket', 'Билет TF2'],
  ...['730-SWAT', '730-FBI', '730-Balkan', '730-Anarchist', '730-IDF'].map((h) => [753, h, 'Карточка CS2']), [753, '730-B', 'Фон CS2'], [753, '730-Guarded', 'Фон CS2'],
  ...['Snow Pines', 'Snow Glow', 'Winter Retreat', 'Snow Dragon', 'Snowdrift', 'Frosty Fellows', 'Moonlit Cabin', 'Fir Friends', 'Warm Lights', 'Flurry Friends'].map((n) => [753, '5612210-' + n, 'Карточка зимней распродажи'])];
// Набор NukGames: карточки каждой игры (названия сняты с площадки 01.01.2027) и сколько карточек игра отдаёт при фарме (половина набора, с округлением вверх).
const NUK = {
  438480: { drops: 3, cards: ['The Evil Rabbit', "Rock 'N' Roll Altar", 'The Cowboy', 'The DJ', 'The Popstar'] },
  539720: { drops: 5, cards: ['Turbo Blade', 'El Naranjo', 'The Taurus', 'Night Rider', 'Neo Storm', 'Furia', 'Black Knight', 'Speed Demon', 'X-1984', 'Green Devil'] },
  562360: { drops: 5, cards: ['Mikoyevich', 'Polikarnovich', 'VDK-697 (Trading Card)', 'Sukhonev', 'Yakolovski', 'Grigoseyev', 'Tupoleyev', 'Stenovich', 'Mikochkin'] },
  636150: { drops: 4, cards: ['The shooter ship', 'The ramming ship', "The huntress's car", 'The tank ship', 'The asteroids', 'The huntress', 'The cop ship', 'The follower ship'] },
};
// Цена набора по регионам на 01.01.2027 (скидка 90 %), из магазина Steam: в рублях по курсу площадки это 21–31 ₽.
const NUK_PRICES = { RUB: 21, IDR: 4899, UAH: 13, JPY: 60, VND: 7500 };
const NUK_ITEM = { kind: 'sub', subid: 96994, name: 'NukGames Pack', price: 21, prices: NUK_PRICES, cur: 'RUB', disc: 90, appids: [636150, 562360, 539720, 438480], games: 4, rev: 0, profit: 0 };
/** аккаунты, которым хватает на набор, по валютам: {RUB: {n, rub — цена набора в рублях}, ...} */
function nukFit(skip = new Set()) {
  const o = {};
  for (const a of accounts) { if (a.status !== 'ok' || !a.wallet || skip.has(a.login)) continue; const p = NUK_PRICES[a.wallet.currency]; if (p && a.wallet.balance >= p * 1.02) { const x = o[a.wallet.currency] || (o[a.wallet.currency] = { n: 0, rub: toRub(p, a.wallet.currency) || p }); x.n++; } }
  return o;
}
const WATCH_FULL = new Set(Object.keys(NUK).map(Number));      // игры набора NukGames: следим за каждой карточкой
// Большие распродажи: перед ними и в первые дни дешёвые карточки скупают под значки, а скины и ключи дешевеют — люди продают их ради денег на игры.
// Даты 2027 Valve ещё не объявляла: это окна по образцу 2026 года.
const SALES = [['Зимняя', Date.UTC(2026, 11, 17), Date.UTC(2027, 0, 4, 18)], ['Весенняя (оценка)', Date.UTC(2027, 2, 18), Date.UTC(2027, 2, 25)], ['Летняя (оценка)', Date.UTC(2027, 5, 24), Date.UTC(2027, 6, 8)], ['Осенняя (оценка)', Date.UTC(2027, 8, 30), Date.UTC(2027, 9, 7)], ['Зимняя (оценка)', Date.UTC(2027, 11, 16), Date.UTC(2028, 0, 3)]];
function watchItems(all = false) {
  const out = WATCH_CORE.filter((x) => !(x[1].startsWith('5612210-') && Date.now() > SALE_END + 35 * 864e5)).map(([appid, hash, label]) => ({ key: appid + '|' + hash, appid, hash, label, game: 0 }));
  for (const [id, g] of Object.entries(NUK)) for (const c of g.cards) out.push({ key: '753|' + id + '-' + c, appid: 753, hash: id + '-' + c, label: 'Карточка NukGames, игра ' + id, game: Number(id) });
  // Остальные игры (их больше 14 тысяч) — по одной карточке в день: запрос стакана весит около 2 КБ, весь обход — около 25 МБ.
  for (const [id, names] of Object.entries(cardNames)) {
    const n = Number(id); if (WATCH_FULL.has(n)) continue;
    const list = (names || []).filter((h) => h && !/\(Foil\)/i.test(h) && !/^\d+-:/.test(h));
    if (list.length) out.push({ key: '753|' + list[0], appid: 753, hash: list[0], label: 'Карточка игры ' + id, game: n });
  }
  return out;
}
function runWatch(why) {
  if (watchRun.running) return { error: 'Радар уже снимает цены' };
  const rank = (x) => (!x.game ? 0 : WATCH_FULL.has(x.game) ? 1 : 2), items = watchItems().sort((x, y) => rank(x) - rank(y)), day = new Date().toISOString().slice(0, 10), rec = watch.days[day] || (watch.days[day] = {});
  Object.assign(watchRun, { running: true, done: 0, total: items.length, ok: 0, note: '' });
  (async () => {
    // Без входа Steam на этот адрес отвечает 429 и с домашнего адреса, и через прокси (проверено 01.01.2027). Поэтому спрашиваем из-под своих аккаунтов:
    // берём рублёвые аккаунты с живой сохранённой веб-сессией (вход не нужен), при нехватке — входим ещё на несколько. На аккаунт до 150 запросов по одному соединению.
    const queue = items.filter((it) => !rec[it.key]); watchRun.done = items.length - queue.length; watchRun.ok = watchRun.done;
    const isRub = (a) => a.wallet && a.wallet.currency === 'RUB', busyNow = () => (job && !job.finishedAt ? new Set(job.active.keys()) : new Set());
    const need = Math.max(4, Math.min(40, Math.ceil(queue.length / 400)));
    let scouts = accounts.filter((a) => a.status === 'ok' && isRub(a) && !isBadProxy(a.proxyBase || a.proxy) && !busyNow().has(a.login) && farm.savedWeb(a, 20)).sort(() => Math.random() - 0.5).slice(0, need);
    if (scouts.length < need && queue.length) {
      const more = accounts.filter((a) => a.status === 'ok' && isRub(a) && a.shared_secret && !a.limited && !isBadProxy(a.proxyBase || a.proxy) && !busyNow().has(a.login) && !scouts.includes(a) && a.market && a.market.known && a.market.allowed).sort(() => Math.random() - 0.5).slice(0, need - scouts.length);
      for (const a of more) { try { const x = await farm.login(a, { dataDir: path.join(DATA, 'steam'), timeoutSec: CFG.loginTimeoutSec }); if (x.refreshToken) a.refreshToken = x.refreshToken; farm.closeSession(x); scouts.push(a); } catch { /* этот не вошёл — берём следующего */ } await farm.sleep(1500); }
      save();
    }
    watchRun.scouts = scouts.length;
    if (!scouts.length && queue.length) watchRun.note = 'нет аккаунтов для запросов';
    let limited = 0, stop = false;
    const one = async (it, acc) => {
      // Стакан заявок предмета: единственный адрес цен, который Steam отдаёт программе (проверено 01.01.2027: 200 напрямую, через прокси и под аккаунтом).
      // Под рублёвым аккаунтом цены приходят в рублях. В ответе: минимальный лот, лучшая заявка на покупку, число лотов и заявок, лестница цен.
      const w = farm.savedWeb(acc, 24);
      const r = await farm.httpRequest('https://steamcommunity.com/market/orderbook?q=Load&qp=' + encodeURIComponent(JSON.stringify([it.appid, it.hash])), { timeout: 15000, tries: 1, proxy: acc.proxy, cookie: w ? w.cookie : '' });
      if (r.status === 429) return 'limit';
      if (r.status !== 200) return 'bad';
      const j = JSON.parse(r.body || 'null'), d = j && j.data && j.data.data;
      if (j && j.data && j.data.success === false) return 'ok';      // такого предмета на площадке нет — не повторяем
      if (!d) return 'bad';
      if (Number(d.eCurrency) !== 5) return 'bad';                   // сессия не рублёвая или слетела — цены были бы в другой валюте
      const ladder = d.rgCompactSellOrders || [];
      rec[it.key] = [(Number(d.amtMinSellOrder) || 0) / 100, (Number(d.amtMaxBuyOrder) || 0) / 100, Number(d.cSellOrders) || 0, Number(d.cBuyOrders) || 0, Number(ladder[1]) || 0];
      watchRun.ok++;
      return 'ok';
    };
    const worker = async (acc) => {
      let strikes = 0;
      for (let k = 0; k < 400 && queue.length && !stop && strikes < 3; k++) {
        const it = queue.shift(); let res = 'bad';
        try { res = await one(it, acc); } catch (e) { res = 'bad'; }
        if (res === 'ok') { strikes = 0; watchRun.done++; }
        else { strikes++; if (res === 'limit') limited++; it.tries = (it.tries || 0) + 1; if (it.tries < 3) queue.push(it); else watchRun.done++; await farm.sleep(res === 'limit' ? 20000 : 4000); }
        if (watchRun.done % 300 === 0) writeJson(WATCH_FILE, watch);
        await farm.sleep(2000);
      }
    };
    await Promise.all(scouts.map(worker));
    if (queue.length && !watchRun.note) watchRun.note = limited > watchRun.ok ? 'Steam ограничивает запросы — продолжу позже' : `осталось ${queue.length} — доберу в следующий заход`;
    const keep = Object.keys(watch.days).sort().slice(-45); for (const d of Object.keys(watch.days)) if (!keep.includes(d)) delete watch.days[d];
    const good = watchRun.ok >= items.length * 0.5;
    watch.at = good ? Date.now() : Date.now() - 22 * 3600e3;      // неудачный снимок повторяем часа через два, а не через сутки
    watch.note = watchRun.note; writeJson(WATCH_FILE, watch);
    log(`Радар цен (${why}): снято ${watchRun.ok} из ${items.length}, отказов по частоте ${limited}${watchRun.note ? '; ' + watchRun.note : ''}`);
  })().catch((e) => { watchRun.note = String(e.message || e); }).finally(() => { watchRun.running = false; });
  return { ok: true, msg: `Снимаю цены: ${items.length} предметов` };
}
// Раз в сутки; источник — стакан заявок предмета (/market/orderbook), его Steam отдаёт программе.
const WATCH_AUTO = true;
setTimeout(() => { if (WATCH_AUTO && !process.env.FARM_FAKE && Date.now() - (watch.at || 0) > 20 * 3600e3) runWatch('при запуске'); }, 120000).unref();
setInterval(() => { if (WATCH_AUTO && !process.env.FARM_FAKE && Date.now() - (watch.at || 0) > 24 * 3600e3) runWatch('по расписанию'); }, 1800e3).unref();
/** разбор снимков: по каждому предмету цена сегодня, середина за прошлые дни, изменение, продажи; и сводка по играм */
function watchView() {
  const days = Object.keys(watch.days).sort(), today = days[days.length - 1];
  const medOf = (a) => { const x = a.filter((v) => v > 0).sort((p, q) => p - q); return x.length ? x[x.length >> 1] : 0; };
  const rows = [];
  if (today) for (const it of watchItems(true)) {
    const at = days.slice(-4).reverse().find((d) => watch.days[d][it.key]); if (!at) continue;      // свежая точка: сегодня или в последние дни обхода
    const t = watch.days[at][it.key], before = days.filter((d) => d < at).slice(-14);
    const price = t[0] || 0, base = medOf(before.map((d) => { const v = watch.days[d][it.key]; return v ? (v[0] || 0) : 0; })), vbase = medOf(before.map((d) => { const v = watch.days[d][it.key]; return v ? v[2] : 0; }));
    rows.push({ ...it, low: t[0], bid: t[1], price, vol: t[2], buy: t[3], atMin: t[4], base, ratio: base ? price / base : null, vratio: vbase ? t[2] / vbase : null });
  }
  const games = {};
  for (const r of rows.filter((x) => x.game)) { const g = games[r.game] || (games[r.game] = { game: r.game, n: 0, price: 0, base: 0, vol: 0 }); g.n++; g.price += r.price; g.base += r.base || 0; g.vol += r.vol; }
  const glist = Object.values(games).map((g) => ({ ...g, price: g.price / g.n, base: g.base / g.n, vol: Math.round(g.vol / g.n), ratio: g.base ? g.price / g.base : null }));
  const next = SALES.filter((x) => x[2] > Date.now())[0];
  return { days: days.length, today, rows, core: rows.filter((x) => !x.game), up: glist.filter((g) => g.ratio && g.ratio >= 1.5 && g.vol >= 5).sort((a, b) => b.ratio - a.ratio).slice(0, 15), down: glist.filter((g) => g.ratio && g.ratio <= 0.7).sort((a, b) => a.ratio - b.ratio).slice(0, 8), nuk: rows.filter((x) => WATCH_FULL.has(x.game)), games: glist.length, next };
}
function watchBlock() {
  const v = watchView(), pct = (r) => (r == null ? '<span class="mut">мало данных</span>' : `<span class="${r >= 1.15 ? 'ok' : r <= 0.87 ? 'bad' : 'mut'}">${r >= 1 ? '+' : ''}${Math.round((r - 1) * 100)}%</span>`);
  const sale = v.next ? (Date.now() >= v.next[1] ? `Сейчас идёт ${v.next[0].toLowerCase()} распродажа, до ${dt(v.next[2])}: дешёвые карточки скупают под значки — время продавать карточки; ключи и скины в эти дни дешевле обычного.` : `Следующая большая распродажа — ${v.next[0].toLowerCase()}, с ${dt(v.next[1])} (через ${Math.ceil((v.next[1] - Date.now()) / 864e5)} дн.). Карточки выгоднее продавать в её дни, ключи и скины в её дни дешевеют.`) : '';
  const nukSum = v.nuk.reduce((n, x) => n + x.price, 0), nukList = v.nuk.length ? Math.round(v.nuk.reduce((n, x) => n + x.vol, 0) / v.nuk.length) : 0, nukMin = v.nuk.length ? Math.round(v.nuk.reduce((n, x) => n + (x.atMin || 0), 0) / v.nuk.length) : 0;
  const coreRows = v.core.map((x) => `<tr><td>${esc(x.label)}<div class="mut" style="font-size:12px">${esc(x.hash)}</div></td><td class="num">${nf(x.price, 2)} ₽</td><td class="num">${nf(x.bid, 2)} ₽</td><td class="num">${pct(x.ratio)}</td><td class="num">${nf(x.vol)}</td><td class="num">${nf(x.buy)}</td></tr>`).join('');
  const upRows = v.up.map((g) => `<tr><td>Игра ${g.game}</td><td class="num">${nf(g.price, 2)} ₽</td><td class="num"><span class="ok">×${nf(g.ratio, 1)}</span></td><td class="num">${nf(g.vol)}</td></tr>`).join('');
  return `<div class="panel"><div class="head"><h3 style="margin:0">Радар цен</h3><form style="margin:0" onsubmit="post('/api/watch/run',{},{stay:true});return false"><button${watchRun.running ? ' disabled' : ''}>${watchRun.running ? `Снимаю: ${watchRun.done} из ${watchRun.total}` : 'Снять цены сейчас'}</button></form></div>
<p class="sub" style="margin:8px 0 12px">${v.today ? `Снимок за ${esc(v.today)}, дней в истории: ${v.days}, игр под наблюдением: ${nf(v.games)}.` : 'Снимков ещё нет.'} Цена — самый дешёвый лот на площадке в рублях, «изменение» — к середине за прошлые две недели (появится, когда накопится история). Свои предметы снимаются каждый день, остальные игры — по кругу за три дня. ${esc(sale)}</p>
${v.nuk.length ? `<p class="sub" style="margin:0 0 12px"><b>Карточки NukGames:</b> все ${v.nuk.length} карточек стоят ${nf(nukSum, 1)} ₽ по цене покупателя; в среднем ${nf(nukList)} лотов на карточку, из них по минимальной цене ${nf(nukMin)} — это очередь перед нами, если выставлять по той же цене. По истории продаётся 60–95 штук каждой карточки в сутки; чтобы не давить цену, выставлять не больше 20–30 штук каждой в день.</p>` : ''}
${upRows ? `<h3 style="margin:0 0 6px">Игры, где карточки подорожали в полтора раза и больше</h3><div class="wrap"><table><thead><tr><th>Игра</th><th class="num">Цена карточки</th><th class="num">К прошлым неделям</th><th class="num">Лотов</th></tr></thead><tbody>${upRows}</tbody></table></div>` : ''}
${coreRows ? `<details style="margin-top:10px"><summary>Наши основные предметы (${v.core.length})</summary><div class="wrap"><table><thead><tr><th>Предмет</th><th class="num">Мин. лот</th><th class="num">Лучшая заявка</th><th class="num">Изменение</th><th class="num">Лотов</th><th class="num">Заявок</th></tr></thead><tbody>${coreRows}</tbody></table></div></details>` : ''}
${watch.note ? `<p class="hint" style="margin:8px 0 0">${esc(watch.note)}</p>` : ''}</div>`;
}
function schemesBlock() {
  const s = schemesList();
  const rows = s.list.map((x, i) => `<tr><td><b>${i + 1}. ${esc(x.name)}</b><div class="mut" style="max-width:56ch;white-space:normal">${esc(x.how)}</div><div class="mut" style="max-width:56ch;white-space:normal;font-size:12px;margin-top:4px">${esc(x.note)}</div></td>
<td class="num">${x.cost ? nf(x.cost, 1) + ' ₽' : '0'}</td><td class="num">${x.out ? nf(x.out, 1) + ' ₽' : '—'}</td><td class="num ${x.pct == null ? '' : x.pct > 0 ? 'ok' : 'bad'}">${x.pct == null ? '—' : (x.pct > 0 ? '+' : '') + x.pct + '%'}</td>
<td style="white-space:normal;max-width:30ch">${esc(x.fit)}</td><td style="white-space:normal">${esc(x.time)}<div class="mut">${esc(x.traffic)}</div></td><td style="white-space:normal">${badge(esc(x.state[0]), x.state[1])}${x.action ? `<div style="margin-top:6px"><a href="${x.action}">Запустить</a></div>` : ''}</td></tr>`).join('');
  return `<div class="panel"><h3 style="margin:0">Схемы</h3>
<p class="sub" style="margin:8px 0 12px">«Затраты» и «выход» — на один аккаунт или один значок, в рублях. Выход — цена самого дешёвого лота минус комиссия площадки (в рублях она 13 % с любой цены). Цены берутся из радара${s.at ? ', снимок ' + ago(s.at) : ''}: карточка распродажи ${nf(s.sale, 1)} ₽ продавцу, тысяча самоцветов ${nf(s.gem * 1000, 1)} ₽.</p>
<div class="wrap"><table><thead><tr><th>Схема</th><th class="num">Затраты</th><th class="num">Выход</th><th class="num">Прибыль</th><th>Кому подходит</th><th>Время и трафик</th><th>Состояние</th></tr></thead><tbody>${rows}</tbody></table></div>
<details style="margin-top:12px"><summary>Идеи, которые проверяли (${SCHEME_IDEAS.length})</summary><div class="wrap"><table><thead><tr><th>Идея</th><th>Суть</th><th>Итог проверки</th></tr></thead><tbody>${SCHEME_IDEAS.map(([d, n, t, c]) => `<tr><td style="white-space:normal"><b>${esc(n)}</b><div class="mut">${esc(d)}</div></td><td style="white-space:normal;max-width:48ch">${esc(t)}</td><td style="white-space:normal;max-width:44ch">${esc(c)}</td></tr>`).join('')}</tbody></table></div></details></div>`;
}

function pageScheme() {
  const t = tiersData(), c = craftTotals(), sl = schemesList(), mb = (n) => (n / 1048576).toFixed(1), nt = farm.net, all = nt.ok + nt.fail, ms = nt.ms.slice().sort((a, b) => a - b);
  const run = (id, title, state, body) => `<a id="${id}"></a><div class="panel"><div class="head"><h3 style="margin:0">${title}</h3><span>${state}</span></div>${body}</div>`;
  const tierRows = t.rows.map((r) => `<tr><td>${r.name}</td><td class="num">${nf(r.n)}</td><td class="num">${nf(r.sum)} ₽</td><td>${r.lo >= 5 ? `${badge('открыта ' + nf(r.open), r.open ? 'ok' : '')}${r.closed ? badge('закрыта ' + nf(r.closed), 'bad') : ''}${r.unknown ? badge('не проверено ' + nf(r.unknown), 'warn') : ''}` : '<span class="mut">—</span>'}</td></tr>`).join('');
  const last = craftLog.slice(-6).reverse().map((r) => `<tr><td>${new Date(r.at).toLocaleString('ru-RU', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' })}</td><td><a href="/account?login=${encodeURIComponent(r.login)}">${esc(r.login)}</a></td><td>${r.crafted ? badge('скрафчен', 'ok') : badge(r.error ? 'ошибка' : 'идёт', r.error ? 'bad' : 'warn')}</td><td class="num">${r.spent != null ? nf(r.spent, 2) + ' ₽' : '—'}</td><td>${esc((r.got || r.drops || []).filter((x) => x && x.trim() && !/Slot Level/i.test(x)).join(', ') || (r.error || '').slice(0, 90) || '—')}</td></tr>`).join('');
  const unknown = t.rows.filter((r) => r.lo >= CHEAP_RUB).reduce((n, r) => n + r.unknown, 0);
  const nukItem = Buffer.from(JSON.stringify(NUK_ITEM)).toString('base64');
  const nukTests = tests.filter((x) => x.subid === NUK_ITEM.subid), nukDropped = nukTests.reduce((n, x) => n + Object.values(x.results || {}).reduce((m, r) => m + (r.dropped || 0), 0), 0);
  const cl = claimSummary(), clRows = Object.entries(cl).slice(-4).map(([k, b]) => `<tr><td>${esc(k)}</td><td class="num">${nf(b.n)}</td><td class="num">${nf(b.lic)}</td><td class="num">${nf(b.withItems)}</td><td style="white-space:normal">${esc(Object.entries(b.items).slice(0, 4).map(([i, n]) => i + ' ×' + n).join(', ') || '—')}</td></tr>`).join('');
  const key = radarPrice('Mann Co. Supply Crate Key', 440);
  const body = `<h1>Деньги</h1>
<p class="sub">На кошельках ${nf(t.total)} ₽. Задача — превращать их в товар, который можно собрать на один аккаунт и продать: карточки, самоцветы, ключи TF2.</p>
<div class="cards">${card(nf(t.total) + ' ₽', 'на кошельках всего')}${card(nf(sl.nukAll), `аккаунтов, которым хватает на NukGames · ${Object.entries(sl.nukFit).map(([c, v]) => c + ' ' + nf(v.n)).join(', ')}`)}${card(nf(sl.nukHave), `аккаунтов с набором NukGames · выбито карточек ${nf(nukDropped)}`, sl.nukHave ? 'ok' : '')}${card(nf(c.crafts), `значков CS2 скрафчено · потрачено ${nf(c.spent, 2)} ₽`, c.crafts ? 'ok' : '')}${card(key ? nf(key, 2) + ' ₽' : '—', 'ключ TF2 на площадке — в нём выводим')}</div>
${schemesBlock()}
${run('nuk', 'Запуск: NukGames', badge(`одновременно фармит ${nf(CFG.farmConcurrency)} акк.`, ''), `<p class="sub">Покупает набор на аккаунтах, которым хватает баланса, в валюте их кошелька (${Object.entries(sl.nukFit).map(([c, v]) => `${c}: ${nf(v.n)} акк., набор ${nf(NUK_PRICES[c])} ${c} ≈ ${nf(v.rub, 1)} ₽`).join(' · ') || 'сейчас таких нет'}) и фармит карточки. Карточки остаются на аккаунтах. Сколько аккаунтов фармит одновременно — в <a href="/settings">настройках</a> («Фарм и тесты: аккаунтов одновременно»).</p>
<div class="form"><form style="margin:0" class="form" onsubmit="return ask('Купить NukGames на '+this.count.value+' аккаунтах ('+this.cur.value+')? Это ТРАТИТ ДЕНЬГИ: примерно '+Math.round(this.count.value*(this.cur.selectedOptions[0].dataset.rub||25))+' ₽ с кошельков.',()=>post('/api/test',{item:'${nukItem}',count:+this.count.value,sell:'keep',cur:this.cur.value}))">${field('Новых аккаунтов', '<input name="count" type="number" min="1" value="1">')}${field('Валюта кошелька', `<select name="cur">${Object.entries(sl.nukFit).map(([c, v]) => `<option value="${c}" data-rub="${v.rub}">${c} — ${nf(v.n)} акк.</option>`).join('')}<option value="all" data-rub="25">все валюты</option></select>`)}${jobBtn('Купить и фармить', 'dng', !sl.nukAll, 'Нет аккаунтов с нужным балансом')}</form>
<form style="margin:0" onsubmit="post('/api/test',{item:'${nukItem}',count:0,sell:'keep',resume:true});return false">${jobBtn('Дофармить уже купленные', 'pri', !sl.nukHave, 'Набор ещё нигде не куплен')}</form></div>`)}
${run('craft', 'Запуск: значок CS2', t.ready ? badge('готово аккаунтов: ' + nf(t.ready), 'ok') : badge('сначала проверь площадку', 'warn'), `<p class="sub">Покупает недостающие из 5 карточек CS2 заявками не дороже потолка и крафтит значок. ${Object.entries(t.byCur).map(([cur, v]) => `${cur}: ${nf(v.n)} акк., ${nf(v.crafts)} значков`).join(' · ') || 'Готовых аккаунтов пока нет.'} Работает только валюта кошелька из настроек (${esc(CFG.walletCurrency || 'RUB')}).</p>
<form class="form" onsubmit="return ask('Запустить крафт? Это ТРАТИТ ДЕНЬГИ: до '+(this.count.value*this.maxRub.value)+' ₽ с кошельков.',()=>post('/api/craft',{appid:730,count:+this.count.value,maxRub:+this.maxRub.value,capRub:+this.capRub.value,grind:this.grind.checked}))">${field('Аккаунтов', '<input name="count" type="number" min="1" value="1">')}${field('Лимит на аккаунт, ₽', '<input name="maxRub" type="number" min="1" value="20">')}${field('Потолок за карточку, ₽', '<input name="capRub" type="number" min="1" step="0.5" value="6">')}<label class="field"><span>Фон и смайлик</span><span><input name="grind" type="checkbox" checked> сразу в самоцветы</span></label>${jobBtn('Скрафтить', 'dng', !t.ready, 'Нет аккаунтов с открытой площадкой')}</form>
${last ? `<div class="wrap" style="margin-top:12px"><table><thead><tr><th>Когда</th><th>Аккаунт</th><th>Итог</th><th class="num">Потрачено</th><th>Выпало или ошибка</th></tr></thead><tbody>${last}</tbody></table></div>` : ''}`)}
${run('claim', 'Запуск: забрать бесплатное', badge('денег не тратит', 'ok'), `<p class="sub">Берёт бесплатные лицензии на аккаунтах и, если нужно, «заходит в игру» без клиента: так выдаются подарки за вход и предметы за наигранное время. Номера игр — через запятую.</p>
<form class="form" onsubmit="post('/api/claim',{licenses:this.lic.value.split(',').map(Number).filter(Boolean),play:+this.play.value||0,minutes:+this.minutes.value||0,gc:this.gc.checked,consume:this.consume.checked,limit:+this.limit.value||0,name:this.nm.value});return false">${field('Название', '<input name="nm" placeholder="например, раздача X">')}${field('Лицензии (номера игр)', '<input name="lic" placeholder="440">')}${field('Зайти в игру №', '<input name="play" type="number" min="0" placeholder="0 — не заходить">')}${field('Минут в игре', '<input name="minutes" type="number" min="0" value="2">')}<label class="field"><span>Подарок за вход</span><span><input name="gc" type="checkbox"> поздороваться с сервером предметов</span></label><label class="field"><span>Предметы за время</span><span><input name="consume" type="checkbox"> забрать через инвентарь Steam</span></label>${field('Аккаунтов', '<input name="limit" type="number" min="0" value="1">')}${jobBtn('Забрать', 'pri')}<span class="hint">сначала на одном аккаунте; 0 — на всех</span></form>
${clRows ? `<div class="wrap" style="margin-top:12px"><table><thead><tr><th>Запуск</th><th class="num">Аккаунтов</th><th class="num">Лицензия</th><th class="num">С предметами</th><th>Предметы</th></tr></thead><tbody>${clRows}</tbody></table></div>` : ''}`)}
${watchBlock()}
${run('accounts', 'Аккаунты и площадка', unknown ? badge('площадка не проверена у ' + nf(unknown), 'warn') : badge('площадка проверена', 'ok'), `<div class="wrap"><table><thead><tr><th>Баланс</th><th class="num">Аккаунтов</th><th class="num">Сумма</th><th>Площадка</th></tr></thead><tbody>${tierRows}</tbody></table></div>
<form class="form" style="margin-top:12px" onsubmit="post('/api/marketcheck',{minRub:+this.minRub.value,limit:+this.limit.value,conc:+this.conc.value});return false">${field('Проверить площадку: баланс от, ₽', `<input name="minRub" type="number" min="1" value="${CHEAP_RUB}">`)}${field('Сколько аккаунтов', '<input name="limit" type="number" min="0" value="0">')}${field('Одновременно', '<input name="conc" type="number" min="1" max="300" value="60">')}${jobBtn('Проверить', 'pri')}<span class="hint">0 — все, у кого площадка ещё не проверена</span></form>`)}
${exitBlock()}
<div class="panel"><div class="head"><h3 style="margin:0">Сеть</h3><a href="/proxies">Прокси и трафик</a></div><p class="sub" style="margin:8px 0 0">Прокси ${nf(proxies.length)} · запросов с запуска ${nf(all)}, оборвалось ${all ? Math.round(nt.fail / all * 100) : 0}% · середина ответа ${ms.length ? nf(ms[ms.length >> 1]) + ' мс' : '—'} · трафик по проводу ${mb(farm.wireTotal())} МБ</p></div>`;
  return page('Деньги', '/', body, { live: true });
}
function pageProxies() {
  const mb = (n) => (n / 1048576).toFixed(1), nt = farm.net, all = nt.ok + nt.fail, ms = nt.ms.slice().sort((a, b) => a - b), tr = farm.traffic;
  const bad = [...nt.byProxy.values()].filter((p) => p.streak >= 4).length, flaky = [...nt.byProxy.values()].filter((p) => p.fail > 2 && p.fail > p.ok).length;
  const h = Object.values(proxyHealth.by || {}), hOk = h.filter((x) => x.ok).length;
  const per = accounts.length && proxies.length ? Math.round(accounts.length / proxies.length) : 0;
  const rows = Object.entries(tr.by).sort((a, b) => b[1].bytes - a[1].bytes).map(([k, v]) => `<tr><td>${esc(k)}</td><td class="num">${nf(v.n)}</td><td class="num">${mb(v.bytes)} МБ</td><td class="num">${v.n ? nf(v.bytes / v.n / 1024, 1) : 0} КБ</td></tr>`).join('');
  const body = `<h1>Прокси и трафик</h1>
<div class="cards">${card(nf(proxies.length), `прокси · в среднем ${nf(per)} акк. на каждом`)}${card(all ? Math.round(nt.fail / all * 100) + '%' : '—', `запросов оборвалось · из ${nf(all)} с запуска`, all && nt.fail / all > 0.15 ? 'bad' : 'ok')}${card(ms.length ? nf(ms[ms.length >> 1]) + ' мс' : '—', `середина ответа · 90% до ${ms.length ? nf(ms[Math.floor(ms.length * 0.9)]) : '—'} мс`)}${card(nf(bad), 'прокси не отвечают подряд 4+ раза', bad ? 'bad' : 'ok')}${card(mb(farm.wireTotal()) + ' МБ', `весь трафик по проводу с запуска · веб-запросы ${mb(tr.total)} МБ`)}</div>
<div class="panel"><h3>Проверка прокси</h3><p class="sub">${proxyHealth.at ? `Последняя проверка ${ago(proxyHealth.at)}: отвечают ${nf(hOk)} из ${nf(h.length)}.` : 'Ещё не запускалась.'}${proxyTest.running ? ` Идёт: ${nf(proxyTest.done)} из ${nf(proxyTest.total)}.` : ''} Каждый адрес получает маленький запрос к Steam, две попытки по 15 секунд.</p>
<div class="form"><form style="margin:0" onsubmit="post('/api/proxies/test',{},{stay:true});return false"><button class="pri"${proxyTest.running ? ' disabled' : ''}>Проверить все</button></form>
<form style="margin:0" onsubmit="return ask('Удалить из списка прокси, которые не ответили? Перед удалением каждый проверяется ещё раз, удалённые строки сохраняются в папке data. Их аккаунты пересядут на оставшиеся прокси.',()=>post('/api/proxies/prune',{},{stay:true}))"><button class="dng"${proxyTest.running || proxyPrune.running || !h.length ? ' disabled' : ''}>Удалить неотвечающие</button></form></div></div>
<div class="panel"><h3>Куда уходит трафик</h3>${rows ? `<div class="wrap"><table><thead><tr><th>Запросы</th><th class="num">Штук</th><th class="num">Всего</th><th class="num">На один</th></tr></thead><tbody>${rows}</tbody></table></div>` : emptyBox('С запуска программы запросов через прокси ещё не было.')}<p class="hint" style="margin:10px 0 0"><b>По проводу всего ${mb(farm.wireTotal())} МБ</b> за ${nf(farm.wire.conns)} соединений с прокси — это точный счёт всего, что прошло через прокси, вместе со входом аккаунтов и их связью со Steam. Таблица выше — только веб-запросы: всё, что реально ушло и пришло, плюс около 8 КБ на каждое новое соединение (их было ${nf(tr.conns || 0)}). Вход аккаунта и его постоянная связь со Steam во время фарма сюда не входят. ${proxyHeal.at ? `После последнего задания перепроверено ${nf(proxyHeal.tested)} подозрительных прокси: не отвечают ${nf(proxyHeal.bad)}, пересажено аккаунтов ${nf(proxyHeal.moved)}${proxyHeal.note ? ' (' + esc(proxyHeal.note) + ')' : ''}.` : 'После каждого задания прокси, которые подряд не отвечали, перепроверяются сами, их аккаунты пересаживаются.'} Повторов после обрыва: ${nf(nt.retried)}; таймаутов: ${nf(nt.timeouts)}; нестабильных прокси (ошибок больше, чем ответов): ${nf(flaky)}.</p></div>`;
  return page('Прокси и трафик', '/proxies', body, { live: true });
}
function pageArchive() {
  const items = [['/market', 'Рынок', 'наборы и игры магазина, расчёт выгоды по карточкам'], ['/tests', 'Тесты', 'купить набор — выбить — продать; отчёты по тестам NukGames'], ['/farm', 'Фарм', 'подсчёт и выбивание карточек'], ['/sales', 'Продажи', 'что выставлено и продано на площадке'], ['/money', 'Деньги', 'движение по кошелькам'], ['/home-old', 'Старый обзор', 'прежняя главная страница']];
  return page('Остальное', '/more', `<h1>Остальное</h1><p class="sub">Страницы прежних схем. Они работают, но для значков не нужны.</p><div class="panel"><dl class="kv">${items.map(([h, t, d]) => `<dt><a href="${h}">${t}</a></dt><dd class="mut">${d}</dd>`).join('')}</dl></div>`);
}

function pageHome() {
  const s = summary(), sr = salesReport();
  const market = readJson(path.join(DIR, 'public', 'data.json'), null);
  const steps = [
    { done: s.total > 0, t: 'Добавить аккаунты и прокси', d: s.total ? `${nf(s.total)} аккаунтов, ${nf(s.proxies)} прокси${s.noSecret ? `, без maFile ${nf(s.noSecret)}` : ''}` : 'логины с паролями, файлы maFile и список прокси', a: linkBtn('/accounts#add', s.total ? 'Добавить ещё' : 'Добавить') },
    { done: s.total > 0 && s.fresh === 0, t: 'Проверить аккаунты', d: s.total ? `проверено ${nf(s.ok)} из ${nf(s.total)}${s.error ? `, с ошибкой ${nf(s.error)}` : ''}` : 'программа зайдёт на каждый и узнает баланс, ограничения и игры', a: linkBtn('/accounts#check', 'К проверке') },
    { done: s.scanned > 0, t: 'Посчитать невыбитые карточки', d: s.scanned ? `просмотрено ${nf(s.scanned)}, осталось выбить ${nf(s.dropsLeft)} карточек` : 'какие игры уже лежат на аккаунтах и сколько карточек с них ещё не выпало', a: linkBtn('/farm', 'К фарму') },
    { done: !!market, t: 'Собрать данные рынка', d: market ? `обновлены ${ago(market.updated)}` : 'какие игры и наборы сейчас стоят дешевле своих карточек', a: linkBtn('/market', 'К рынку') },
    { done: tests.length > 0, t: 'Запустить тест на 1 аккаунте', d: tests.length ? `тестов запущено: ${nf(tests.length)}` : 'купить, выбить, продать и посмотреть отчёт', a: linkBtn('/tests', 'К тестам') },
  ];
  const wallet = (() => {
    const parts = Object.entries(s.wallet).sort((x, y) => (toRub(y[1], y[0]) || 0) - (toRub(x[1], x[0]) || 0));
    const other = parts.filter(([c]) => c !== 'RUB');
    const note = other.length ? ' · ' + parts.slice(0, 4).map(([c, v]) => money(v, c)).join(' + ') + (parts.length > 4 ? ' …' : '') : '';
    const approx = other.some(([c]) => !fxExact(c));
    return card(`${other.length ? '≈ ' : ''}${money(s.walletRub, 'RUB')}`, `на кошельках, в рублях · ${nf(s.withBalance)} акк.${note}${s.walletNoRate ? ` · без курса ${nf(s.walletNoRate)} акк.` : ''}${approx ? ' · часть по запасному курсу' : ''}`, '', '/accounts?f=money&s=money');
  })();
  const errs = Object.entries(s.errors).sort((a, b) => b[1] - a[1]);
  const last = jobsHistory.slice(0, 5);
  return page('Обзор', '/', `<h1>Обзор</h1>
${steps.every((x) => x.done) ? '' : `<p class="sub">Порядок работы — сверху вниз. Выполненные шаги отмечены.</p>
<ol class="steps">${steps.map((x, i) => `<li class="${x.done ? 'done' : ''}"><span class="num">${x.done ? '✓' : i + 1}</span><span class="tx"><b>${x.t}</b><div>${x.d}</div></span>${x.a}</li>`).join('')}</ol>`}

<h2>Аккаунты</h2>
<div class="cards">${card(nf(s.total), 'всего', '', '/accounts')}${card(nf(s.ok), 'в порядке', 'ok', '/accounts?f=ok')}${card(nf(s.error), 'с ошибкой', s.error ? 'bad' : '', '/accounts?f=error')}${card(nf(s.fresh), 'не проверялись', '', '/accounts?f=new')}
${card(nf(s.limited), 'с лимитом — без площадки', s.limited ? 'warn' : '', '/accounts?f=limited')}${card(nf(s.communityBanned + s.locked), 'бан сообщества или блокировка', s.communityBanned + s.locked ? 'bad' : '', '/accounts?f=blocked')}
${card(nf(s.noSecret), 'без maFile', s.noSecret ? 'warn' : '', '/accounts?f=nosecret')}${card(nf(s.proxies), s.noProxy ? `прокси · без прокси ${nf(s.noProxy)} акк.` : 'прокси', s.proxies ? '' : 'warn', '/accounts?f=noproxy')}</div>
${!s.proxies && s.total > 20 ? '<p class="warn">Прокси не загружены: всё пойдёт с одного адреса по одному аккаунту, и Steam быстро начнёт отказывать во входе.</p>' : ''}

${(() => { const m = {}; for (const a of accounts) if (a.status === 'ok') { const k = a.wallet && a.wallet.currency ? a.wallet.currency : '?'; m[k] = (m[k] || 0) + 1; } const e = Object.entries(m).sort((x, y) => y[1] - x[1]); return e.length ? `<p class="mut" style="margin:10px 0 0">Регионы кошельков: ${e.map(([k, n]) => `<a href="/accounts?c=${encodeURIComponent(k)}">${k === '?' ? 'неизвестен' : esc(k)}</a> — ${nf(n)}`).join(' · ')}</p>` : ''; })()}

<h2>Деньги и карточки</h2>
<div class="cards">${wallet}${card(money(sr.tot.today.sum), `продано сегодня · ${nf(sr.tot.today.n)} карточек`, sr.tot.today.sum ? 'ok' : '', '/sales')}${card(money(sr.tot.week.sum), 'продано за 7 дней', '', '/sales')}
${card(money(sr.tot.open.sum), `висит на площадке · ${nf(sr.tot.open.n)} лотов`, sr.tot.open.n ? 'warn' : '', '/sales')}${card(nf(s.dropsLeft), `карточек осталось выбить · ${nf(s.withDrops)} акк. · ≈ ${money(s.dropsRub, 'RUB')}`, s.dropsLeft ? 'ok' : '', '/accounts?f=drops&s=drops')}${card(nf(s.invCards), `карточек лежит в инвентарях · ${nf(s.invAccounts)} акк. · ≈ ${money(s.invRub, 'RUB')}`, s.invCards ? 'ok' : '', '/accounts?f=inv&s=inv')}${card(nf(s.cardsFarmed), 'карточек выбито программой', '', '/farm')}</div>

<h2>Последние операции</h2>
${last.length ? `<div class="wrap">${opsTable(last)}</div><p style="margin-top:10px"><a href="/ops">Все операции и журнал</a></p>` : `<div class="wrap">${emptyBox('Операций ещё не было.')}</div>`}

${errs.length ? `<h2>Ошибки проверки</h2><div class="wrap"><table><tr><th>Ошибка</th><th>Что это значит</th><th class="n">Аккаунтов</th><th></th></tr>${errs.map(([e, n]) => `<tr><td class="bad">${esc(e)}</td><td class="w mut">${esc(errHint(e))}</td><td class="n">${nf(n)}</td><td><a href="/accounts?f=error&e=${encodeURIComponent(e)}">показать</a></td></tr>`).join('')}</table></div>` : ''}`, { live: true });
}

function opsTable(list) {
  return `<table><tr><th>Операция</th><th>Начало</th><th class="n">Длилась</th><th class="n">Аккаунтов</th><th class="n">Успешно</th><th class="n">С ошибкой</th><th class="n">Повторов · помогло</th><th>Итог</th></tr>
${list.map((j) => `<tr><td>${esc(j.type)}</td><td class="mut">${dt(j.startedAt)}</td><td class="n">${dur(j.finishedAt - j.startedAt)}</td><td class="n">${nf(j.done)}${j.done < j.total ? ` из ${nf(j.total)}` : ''}</td><td class="n ok">${nf(j.ok)}</td><td class="n ${j.fail ? 'bad' : 'mut'}">${nf(j.fail)}</td><td class="n mut">${j.retried ? `${nf(j.retried)} · ${nf(j.fixed || 0)}` : ''}</td>
<td>${j.stopped ? badge('остановлена', 'warn') : j.fail && !j.ok ? badge('не удалась', 'bad') : badge('завершена', 'ok')}${j.dropped ? `<span class="mut">выбито ${nf(j.dropped)}</span>` : ''}</td></tr>`).join('')}</table>`;
}
function pageOps(q) {
  const act = running() ? [...job.active.entries()].slice(0, 300) : [];
  const only = q.get('errors') === '1';
  const lines = logLines.slice().reverse().filter((l) => !only || /ошиб|отказ|не удал|error|^\S+ \S+   /i.test(l));
  return page('Операции', '/ops', `<h1>Операции</h1>
<p class="sub">Всё, что программа делала с аккаунтами: что запускалось, сколько прошло, на чём споткнулось.</p>
${running() ? `<h2>Сейчас в работе</h2>
<div class="wrap">${act.length ? `<table><tr><th>Аккаунт</th><th>Что делает</th></tr>${act.map(([l, t]) => `<tr><td>${accLink(l)}</td><td class="w">${esc(t)}</td></tr>`).join('')}</table>` : emptyBox('Ждёт свободного прокси: между входами через один адрес выдерживается пауза.')}</div>` : ''}

<h2>История</h2>
${jobsHistory.length ? `<div class="wrap">${opsTable(jobsHistory.slice(0, 40))}</div>
${jobsHistory.slice(0, 40).filter((j) => j.fail).map((j) => `<details id="op${j.id}"><summary>${esc(j.type)} от ${dt(j.startedAt)} — ошибки (${nf(j.fail)})</summary>
<div class="wrap"><table><tr><th>Ошибка</th><th>Что это значит</th><th class="n">Аккаунтов</th></tr>${Object.entries(j.errors || {}).sort((a, b) => b[1] - a[1]).map(([e, n]) => `<tr><td class="w bad">${esc(e)}</td><td class="w mut">${esc(errHint(e))}</td><td class="n">${nf(n)}</td></tr>`).join('')}</table></div>
${(j.errList || []).length ? `<p class="mut" style="margin:8px 0 0">Аккаунты${j.fail > j.errList.length ? ` (первые ${j.errList.length})` : ''}: ${j.errList.map((x) => accLink(x.login)).join(', ')}</p>` : ''}</details>`).join('')}`
    : `<div class="wrap">${emptyBox('Операций ещё не было. Начни с проверки аккаунтов.', linkBtn('/accounts#check', 'К проверке'))}</div>`}

<h2>Журнал</h2>
<div class="chips"><a class="chip${only ? '' : ' on'}" href="/ops">все записи</a><a class="chip${only ? ' on' : ''}" href="/ops?errors=1">только ошибки</a></div>
<pre>${esc(lines.join('\n')) || 'пусто'}</pre>
<p class="mut" style="margin-top:8px">Последние 500 записей; полный журнал — в файле data/farm.log.</p>`, { live: true });
}

// прежние «с невыбитыми карточками» дополняем отбором по инвентарю
const FILTERS = [['all', 'все'], ['ok', 'в порядке'], ['error', 'с ошибкой'], ['new', 'не проверялись'], ['money', 'с деньгами'], ['drops', 'с невыбитыми карточками'], ['inv', 'с карточками в инвентаре'], ['listed', 'с лотами на площадке'], ['limited', 'с лимитом'], ['blocked', 'бан или блокировка'], ['nosecret', 'без maFile'], ['noproxy', 'без прокси']];
function pageAccounts(q) {
  const f = q.get('f') || 'all', find = (q.get('q') || '').trim().toLowerCase(), e = q.get('e') || '', g = q.get('g') || '', c = q.get('c') || '', sort = q.get('s') || (f === 'money' ? 'money' : f === 'drops' ? 'drops' : ''), ord = q.get('o') === 'asc' ? 'asc' : 'desc', per = [50, 100, 500].includes(+q.get('n')) ? +q.get('n') : 100;
  const list = sortAccounts(filterAccounts(f, find, e, g, c), sort, q.get('s') ? ord : 'desc');
  const curs = {}; for (const a of accounts) if (a.status === 'ok') { const k = a.wallet && a.wallet.currency ? a.wallet.currency : '?'; curs[k] = (curs[k] || 0) + 1; }
  const pages = Math.max(1, Math.ceil(list.length / per)), pg = Math.min(pages, Math.max(1, +q.get('p') || 1)), rows = list.slice((pg - 1) * per, pg * per);
  const qs = (o) => '/accounts?' + new URLSearchParams(Object.entries({ f, q: find, e, g, c, s: q.get('s') || '', o: q.get('s') && ord === 'asc' ? 'asc' : '', n: per === 100 ? '' : per, ...o }).filter(([, v]) => v !== '' && v != null)).toString();
  const s = summary(), cnt = { all: s.total, ok: s.ok, error: s.error, new: s.fresh, money: s.withBalance, drops: s.withDrops, inv: s.invAccounts, listed: Object.keys(sales.open).length, limited: s.limited, blocked: s.communityBanned + s.locked, nosecret: s.noSecret, noproxy: s.noProxy };
  const proxyHost = (p) => { try { return new URL(p).host; } catch { return p || ''; } };
  const filtered = f !== 'all' || find || e || g || c;
  const state = (a) => (a.status === 'ok' ? badge('в порядке', 'ok') : a.status === 'error' ? `${badge('ошибка', 'bad')}<span class="bad">${esc(a.error)}</span>${errHint(a.error) ? `<div class="mut">${esc(errHint(a.error))}</div>` : ''}` : a.shared_secret ? badge('не проверялся') : badge('нет maFile', 'warn'));
  const flags = (a) => [a.limited ? badge('лимит', 'warn') : '', a.market && a.market.known ? (a.market.allowed ? badge('площадка', 'ok') : badge('площадка закрыта', 'bad')) : '', a.communityBanned ? badge('бан сообщества', 'bad') : '', a.locked ? badge('блокировка', 'bad') : '', !a.identity_secret && a.shared_secret ? badge('нет identity_secret', 'warn') : '', a.farmError ? badge('ошибка фарма', 'bad') : ''].join('');
  const openN = openLots;
  // заголовок столбца: нажатие сортирует, повторное — меняет направление
  const th = (key, label, num, firstAsc) => { const on = q.get('s') === key, next = on ? (ord === 'asc' ? 'desc' : 'asc') : firstAsc ? 'asc' : 'desc';
    return `<th${num ? ' class="n"' : ''}><a href="${qs({ s: key, o: next === 'asc' ? 'asc' : '', p: '' })}" style="color:inherit;text-decoration:none" title="Сортировать">${label}${on ? (ord === 'asc' ? ' ▲' : ' ▼') : ''}</a></th>`; };
  const rubNote = (a) => { if (!a.wallet || a.wallet.currency === 'RUB' || !a.wallet.currency) return ''; const r = toRub(a.wallet.balance, a.wallet.currency); return r == null ? '<div class="mut" style="font-size:12px">курс неизвестен</div>' : `<div class="mut" style="font-size:12px">≈ ${nf(r, 2)} ₽</div>`; };
  const cardCell = (n, v) => (n == null ? '' : n ? `${nf(n)}<div class="mut" style="font-size:12px">≈ ${nf(v, 2)} ₽</div>` : '<span class="mut">0</span>');
  return page('Аккаунты', '/accounts', `<h1>Аккаунты</h1>
<p class="sub">${nf(s.total)} аккаунтов, ${nf(s.proxies)} прокси. Нажми на логин, чтобы увидеть всё по аккаунту.</p>

<details id="add"${s.total ? '' : ' open'}><summary><b>Добавить аккаунты и прокси</b></summary>
<form class="panel" onsubmit="sendImport(this);return false">
<div class="cols">${field('Аккаунты — по одному в строке, логин:пароль', '<textarea name="acc" placeholder="login1:password1&#10;login2:password2" spellcheck="false"></textarea>')}
${field('Прокси — по одному в строке', '<textarea name="prx" placeholder="http://user:pass@1.2.3.4:8080&#10;socks5://user:pass@1.2.3.4:1080&#10;1.2.3.4:8080:user:pass" spellcheck="false"></textarea>')}</div>
<div class="form">${field('Файлы maFile — можно выбрать сразу все', '<input name="ma" type="file" multiple accept=".maFile,.mafile,.json">', 'grow')}
<button class="pri">Импортировать</button>
<span class="hint">Файлы можно и просто положить в папку import (accounts.txt, proxies.txt, maFiles/) и нажать «Импортировать» с пустыми полями. Повторный импорт ничего не затирает: новые добавятся, у существующих обновится пароль и maFile. Каждому аккаунту закрепляется свой прокси. Пароли и секреты хранятся на этом компьютере в data/accounts.json в открытом виде — не выкладывай эту папку.</span></div></form></details>

<details id="check" open><summary><b>Проверка</b></summary>
<div class="panel"><form class="form" onsubmit="post('/api/check',{scope:this.scope.value,limit:+this.limit.value});return false">
${field('Кого проверять', `<select name="scope"><option value="new">непроверенные и с ошибкой (${nf(s.fresh + s.error)})</option><option value="errors">только с ошибкой (${nf(s.error)})</option><option value="all">все заново (${nf(s.total)})</option></select>`)}
${limitField(20)}${jobBtn('Проверить', 'pri', !s.total, 'Сначала добавь аккаунты')}
<span class="hint">Программа заходит на аккаунт и узнаёт баланс, ограничения, VAC и игры. Начни с 20, чтобы убедиться, что входы проходят.</span></form>
<form class="form" onsubmit="return ask('Раздать прокси по всем аккаунтам заново? У аккаунтов сменятся адреса.',()=>post('/api/reassign'))"><button>Перераспределить прокси</button><span class="mut" style="padding-bottom:8px">обычно не нужно: новым аккаунтам прокси назначается при импорте</span></form></div></details>

<h2>Список</h2>
<div class="chips">${FILTERS.filter(([v]) => v === 'all' || v === f || cnt[v]).map(([v, t]) => `<a class="chip${v === f ? ' on' : ''}" href="${qs({ f: v, p: '', e: '' })}">${t}<b>${nf(cnt[v])}</b></a>`).join('')}</div>
<form class="form" method="get" action="/accounts"><input type="hidden" name="f" value="${esc(f)}">${e ? `<input type="hidden" name="e" value="${esc(e)}">` : ''}
${field('Поиск', `<input name="q" placeholder="логин, SteamID или прокси" value="${esc(find)}">`, 'grow')}
${field('Есть игра', `<select name="g"><option value="">любая</option>${Object.entries(CFG.trackedApps).map(([id, n]) => `<option value="${id}"${g === id ? ' selected' : ''}>${esc(n)}</option>`).join('')}</select>`)}
${field('Регион кошелька', `<select name="c"><option value="">любой</option>${Object.entries(curs).sort((x, y) => y[1] - x[1]).map(([k, n]) => `<option value="${esc(k)}"${c === k ? ' selected' : ''}>${k === '?' ? 'неизвестен' : esc(k)} (${nf(n)})</option>`).join('')}</select>`)}
${q.get('s') ? `<input type="hidden" name="s" value="${esc(q.get('s'))}"><input type="hidden" name="o" value="${ord === 'asc' ? 'asc' : ''}">` : ''}
${field('На странице', `<select name="n">${[50, 100, 500].map((n) => `<option${n === per ? ' selected' : ''}>${n}</option>`).join('')}</select>`)}
<button>Показать</button>${filtered ? '<a href="/accounts" style="padding-bottom:8px">сбросить</a>' : ''}</form>
${e ? `<p class="sub">Только с ошибкой «${esc(e)}»${errHint(e) ? ' — ' + esc(errHint(e)) : ''}.</p>` : ''}
<div class="head"><span class="mut">Найдено ${nf(list.length)}${list.length > per ? `, показаны ${nf((pg - 1) * per + 1)}–${nf(Math.min(pg * per, list.length))}` : ''}</span>
<span style="display:flex;gap:10px;flex-wrap:wrap;align-items:center">${list.length && filtered ? `<form style="margin:0" onsubmit="post('/api/check',{scope:'filter',f:'${esc(f)}',q:'${esc(find)}',e:'${esc(e)}',g:'${esc(g)}',c:'${esc(c)}'});return false">${jobBtn(`Проверить найденные (${nf(list.length)})`, '')}</form>` : ''}<a href="/accounts.csv${filtered ? qs({}).slice(9) : ''}">выгрузить ${filtered ? 'найденные' : 'все'} в CSV</a></span></div>
<div class="wrap">${rows.length ? `<table><tr>${th('login', 'Логин', 0, 1)}${th('state', 'Состояние', 0, 1)}${th('money', 'Кошелёк', 1)}${th('region', 'Регион', 0, 1)}${th('drops', 'Осталось выбить', 1)}${th('inv', 'В инвентаре', 1)}${th('lots', 'Лотов', 1)}${th('games', 'Игр', 1)}<th>Отметки</th>${th('proxy', 'Прокси', 0, 1)}${th('checked', 'Проверен', 0)}</tr>
${rows.map((a) => { const v = a.dropsLeft != null || a.inv ? cardValue(a) : null; return `<tr><td>${accLink(a.login)}</td><td class="${a.status === 'error' ? 'w' : ''}">${state(a)}</td><td class="n">${a.wallet ? money(a.wallet.balance, a.wallet.currency) + rubNote(a) : ''}</td><td>${a.wallet && a.wallet.currency ? esc(a.wallet.currency) : a.status === 'ok' ? '<span class="mut">—</span>' : ''}</td>
<td class="n">${cardCell(a.dropsLeft, v ? v.drops : 0)}</td><td class="n">${cardCell(a.inv ? a.inv.n : null, v ? v.inv : 0)}</td><td class="n">${openN(a) || ''}</td><td class="n">${a.gamesCount ?? ''}</td>
<td>${flags(a)}</td><td class="mut">${esc(proxyHost(a.proxy)) || badge('нет', 'warn')}</td><td class="mut">${a.checkedAt ? dt(a.checkedAt) : ''}</td></tr>`; }).join('\n')}</table>`
    : emptyBox(s.total ? 'Под эти условия ничего не подошло.' : 'Аккаунтов пока нет. Раскрой «Добавить аккаунты и прокси» выше.', s.total ? linkBtn('/accounts', 'Сбросить условия') : '')}</div>
${pages > 1 ? `<div class="pager">${pg > 1 ? `<a href="${qs({ p: pg - 1 })}">← назад</a>` : ''}<span class="mut">страница ${pg} из ${nf(pages)}</span>${pg < pages ? `<a href="${qs({ p: pg + 1 })}">дальше →</a>` : ''}</div>` : ''}`);
}
function accountsCsv(q) {
  const ids = Object.keys(CFG.trackedApps).map(Number);
  const cell = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
  const head = ['login', 'steamid', 'status', 'error', 'wallet', 'currency', 'limited', 'community_banned', 'locked', 'vac_apps', 'games', 'cards_left', 'cards_farmed', 'market_lots', ...ids.map((i) => CFG.trackedApps[i]), 'proxy', 'checked'];
  const list = filterAccounts(q.get('f') || 'all', (q.get('q') || '').trim().toLowerCase(), q.get('e') || '', q.get('g') || '', q.get('c') || '');
  const rows = list.map((a) => [a.login, a.steamid, a.status, a.error, a.wallet ? a.wallet.balance : '', a.wallet ? a.wallet.currency : '', a.limited ?? '', a.communityBanned ?? '', a.locked ?? '', (a.vac || []).join(' '), a.gamesCount ?? '', a.dropsLeft ?? '', a.cardsFarmed ?? '',
    sales.open[a.login] ? Object.values(sales.open[a.login]).reduce((n, x) => n + x.n, 0) : '',
    ...ids.map((i) => (a.owned ? (a.owned.includes(i) ? 1 : 0) : '')), a.proxy ? a.proxy.replace(/\/\/[^@/]*@/, '//') : '', dt(a.checkedAt)]);
  return '\uFEFF' + [head, ...rows].map((r) => r.map(cell).join(';')).join('\n') + '\n';
}

function pageAccount(q) {
  const a = accounts.find((x) => x.login === q.get('login'));
  if (!a) return page('Аккаунт', '/accounts', `<h1>Аккаунт не найден</h1><div class="wrap">${emptyBox('Такого логина нет в списке.', linkBtn('/accounts', 'К списку аккаунтов'))}</div>`);
  const names = gameNames(), yes = badge('да', 'bad'), no = '<span class="mut">нет</span>';
  const open = sales.open[a.login] || {}, openList = Object.entries(open);
  const myTests = tests.filter((t) => t.results && t.results[a.login]).slice(0, 20);
  const proxyHost = (p) => { try { return new URL(p).host; } catch { return p || ''; } };
  const act = (body) => `post('/api/${body}')`;
  const login = esc(JSON.stringify(a.login));
  return page(a.login, '/accounts', `<p style="margin:0 0 10px"><a href="/accounts">← Аккаунты</a></p>
<div class="head"><h1 style="margin:0">${esc(a.login)}</h1><span>${a.status === 'ok' ? badge('в порядке', 'ok') : a.status === 'error' ? badge('ошибка', 'bad') : badge('не проверялся')}${a.limited ? badge('лимит', 'warn') : ''}${a.communityBanned ? badge('бан сообщества', 'bad') : ''}${a.locked ? badge('блокировка', 'bad') : ''}</span></div>
${a.status === 'error' ? `<p class="bad" style="margin:0 0 12px">${esc(a.error)}${errHint(a.error) ? ` <span class="mut">— ${esc(errHint(a.error))}</span>` : ''}</p>` : ''}
<div class="cards">${card(a.wallet ? money(a.wallet.balance, a.wallet.currency) : '—', a.wallet && a.wallet.currency && a.wallet.currency !== 'RUB' && toRub(a.wallet.balance, a.wallet.currency) != null ? `кошелёк · ≈ ${money(toRub(a.wallet.balance, a.wallet.currency), 'RUB')}` : 'кошелёк')}${card(a.dropsLeft ?? '—', 'карточек осталось выбить', a.dropsLeft ? 'ok' : '')}${card(nf(a.cardsFarmed || 0), 'выбито программой')}
${card(nf(openList.reduce((n, [, x]) => n + x.n, 0)), `лотов на площадке · ${money(openList.reduce((n, [, x]) => n + x.sum, 0))}`)}${card(a.gamesCount ?? '—', 'игр на аккаунте')}</div>

<div class="form"><form style="margin:0" onsubmit="post('/api/check',{scope:'one',login:${login}});return false">${jobBtn('Проверить аккаунт', 'pri', !a.shared_secret, 'Нет maFile — войти не получится')}</form>
<form style="margin:0" onsubmit="post('/api/farm',{mode:'scan',login:${login}});return false">${jobBtn('Посчитать карточки', '', !a.shared_secret, 'Нет maFile')}</form>
<button type="button" class="pri" ${a.shared_secret ? '' : 'disabled title="Нет maFile"'} onclick="openSteam(${login})">Войти в браузере</button>
<form style="margin:0" onsubmit="post('/api/farm',{mode:'farm',login:${login}});return false">${jobBtn('Выбить карточки', '', !a.shared_secret || a.limited || a.dropsLeft === 0, a.dropsLeft === 0 ? 'Карточек не осталось' : 'Недоступно для этого аккаунта')}</form>
${a.steamid ? `<a href="https://steamcommunity.com/profiles/${esc(a.steamid)}" target="_blank" rel="noopener">профиль в Steam</a><a href="https://steamcommunity.com/profiles/${esc(a.steamid)}/inventory/#753" target="_blank" rel="noopener">инвентарь</a>` : ''}</div>

<div class="cols" style="margin-top:14px">
<div class="panel"><h3>Сведения</h3><dl class="kv">
<dt>SteamID</dt><dd>${esc(a.steamid) || '<span class="mut">неизвестен до проверки</span>'}</dd>
<dt>Регион кошелька</dt><dd>${a.wallet && a.wallet.currency ? `${esc(a.wallet.currency)} <span class="mut">· в этой валюте аккаунт покупает и продаёт</span>` : '<span class="mut">неизвестен: кошелёк ещё не создан или аккаунт не проверен</span>'}</dd>
<dt>Страна входа</dt><dd>${esc(a.country) || '<span class="mut">—</span>'}${a.country ? ' <span class="mut">· по адресу прокси, это не регион магазина</span>' : ''}</dd>
<dt>Прокси</dt><dd>${esc(proxyHost(a.proxy)) || badge('не назначен', 'warn')}</dd>
<dt>maFile</dt><dd>${a.shared_secret ? (a.identity_secret ? badge('есть', 'ok') : badge('без identity_secret — подтверждать продажи и обмены нечем', 'warn')) : badge('нет — войти нельзя', 'bad')}</dd>
<dt>Торговая площадка</dt><dd>${!a.market ? '<span class="mut">не смотрели — «Посчитать карточки»</span>' : !a.market.known ? `<span class="warn">Steam ответил непонятно: ${esc(a.market.note || '')}</span>` : a.market.allowed ? badge('открыта', 'ok') + (a.market.cooldownDays ? ` <span class="warn">задержка обменов ${a.market.cooldownDays} дн.</span>` : '') : badge('закрыта', 'bad') + ` <span class="mut">причина Steam № ${a.market.reason}${a.market.allowedAt ? ', откроется ' + dt(a.market.allowedAt) : ''}</span>`}</dd>
<dt>Лимит</dt><dd>${a.limited == null ? '<span class="mut">—</span>' : a.limited ? badge('да — площадка недоступна', 'warn') : no}</dd>
<dt>Бан сообщества</dt><dd>${a.communityBanned ? yes : no}</dd><dt>Блокировка</dt><dd>${a.locked ? yes : no}</dd>
<dt>VAC</dt><dd>${(a.vac || []).length ? a.vac.map((id) => esc(id === 730 ? 'CS2' : names[id] || 'игра ' + id)).join(', ') : no}</dd>
<dt>Почта подтверждена</dt><dd>${a.emailValidated == null ? '<span class="mut">—</span>' : a.emailValidated ? 'да' : badge('нет', 'warn')}</dd>
<dt>Добавлен</dt><dd>${dt(a.addedAt) || '<span class="mut">—</span>'}</dd><dt>Проверен</dt><dd>${a.checkedAt ? `${dt(a.checkedAt)} <span class="mut">· ${ago(a.checkedAt)}</span>` : '<span class="mut">ещё нет</span>'}</dd>
<dt>${a.farmError ? 'Последний подсчёт карточек' : 'Карточки посчитаны'}</dt><dd>${a.dropsAt ? `${dt(a.dropsAt)} <span class="mut">· ${ago(a.dropsAt)}</span>` : '<span class="mut">ещё нет</span>'}${a.farmError ? `<div class="bad">не удался: ${esc(a.farmError)}${errHint(a.farmError) ? ` <span class="mut">— ${esc(errHint(a.farmError))}</span>` : ''}</div>` : ''}</dd>
<dt>Карточки собраны</dt><dd>${a.collectedAt ? dt(a.collectedAt) : '<span class="mut">ещё нет</span>'}</dd></dl></div>

<div class="panel"><h3>Игры</h3>
${(a.drops || []).length ? `<div class="wrap"><table><tr><th>Невыбитые карточки</th><th class="n">Осталось</th><th class="n">Стоят, ₽</th></tr>${a.drops.map((g) => `<tr><td>${esc(g.name || names[g.appid] || 'игра ' + g.appid)}</td><td class="n">${g.remaining}</td><td class="n">${cardRub(g.appid) == null ? '?' : nf(g.remaining * cardRub(g.appid), 2)}</td></tr>`).join('')}</table></div>` : `<p class="mut" style="margin:0 0 10px">${a.dropsLeft == null ? (a.farmError ? 'Посчитать карточки не получилось — см. ошибку слева.' : 'Карточки ещё не считались.') : 'Невыбитых карточек нет.'}</p>`}
${a.inv ? `<h3>Карточки в инвентаре</h3>${a.inv.n ? `<div class="wrap"><table><tr><th>Игра</th><th class="n">Карточек</th><th class="n">Стоят, ₽</th></tr>${Object.entries(a.inv.apps).map(([id, n]) => `<tr><td>${esc(names[id] || (marketData().sets[id] || [])[2] || 'игра ' + id)}</td><td class="n">${nf(n)}</td><td class="n">${cardRub(id) == null ? '?' : nf(n * cardRub(id), 2)}</td></tr>`).join('')}</table></div>` : '<p class="mut" style="margin:0 0 10px">Карточек в инвентаре нет.</p>'}` : a.invError ? `<p class="bad">Инвентарь прочитать не удалось: ${esc(a.invError)}</p>` : ''}
<h3>Отслеживаемые игры</h3><div>${a.owned ? Object.entries(CFG.trackedApps).map(([id, n]) => badge(esc(n) + (a.owned.includes(+id) ? ' — есть' : ' — нет'), a.owned.includes(+id) ? 'ok' : '')).join('') : '<span class="mut">станет известно после проверки</span>'}</div>
${openList.length ? `<h3>Лоты на площадке</h3><div class="wrap"><table><tr><th>Игра</th><th class="n">Лотов</th><th class="n">Придёт</th></tr>${openList.map(([id, x]) => `<tr><td>${esc(names[id] || 'игра ' + id)}</td><td class="n">${nf(x.n)}</td><td class="n">${money(x.sum)}</td></tr>`).join('')}</table></div>` : ''}</div></div>

<h2>Движение денег</h2>
<div class="wrap">${(() => { const my = ledger.filter((e) => e.login === a.login).slice(0, 30); return my.length ? ledgerTable(my, false) : emptyBox('Баланс этого аккаунта при программе не менялся.'); })()}</div>

<h2>Участие в тестах</h2>
<div class="wrap">${myTests.length ? `<table><tr><th>Тест</th><th>Когда</th><th>Шаг</th><th class="n">Потрачено</th><th class="n">Выбито</th><th class="n">Выставлено</th><th class="n">Придёт</th><th>Ошибка</th></tr>
${myTests.map((t) => { const r = t.results[a.login]; return `<tr><td>${esc(t.name)}</td><td class="mut">${dt(t.createdAt)}</td><td>${stepBadge(r.step)}</td><td class="n">${r.spent ? money(r.spent, r.cur) : ''}</td><td class="n">${r.dropped || ''}</td><td class="n">${r.listed || ''}</td><td class="n">${r.expected ? money(r.expected, r.cur) : ''}</td><td class="w bad">${esc(r.error)}</td></tr>`; }).join('')}</table>` : emptyBox('Этот аккаунт в тестах не участвовал.')}</div>

<h2>Последние операции</h2>
<div class="wrap">${(a.history || []).length ? `<table><tr><th>Когда</th><th>Операция</th><th>Итог</th></tr>${a.history.map((h) => `<tr><td class="mut">${dt(h.at)}</td><td>${esc(h.op)}</td><td class="w">${h.ok ? badge('успешно', 'ok') + (h.note ? `<span class="mut">${esc(h.note)}</span>` : '') : badge('ошибка', 'bad') + `<span class="bad">${esc(h.note)}</span>`}</td></tr>`).join('')}</table>` : emptyBox('С этим аккаунтом программа ещё ничего не делала.')}</div>`, { live: true });
}
const stepBadge = (s) => badge(esc(s), s === 'готово' ? 'ok' : s === 'ошибка' ? 'bad' : s === 'остановлен' || s === 'пропущен' ? 'warn' : '');

function pageTests() {
  const hot = hotList(), s = summary();
  const rowsOwned = hot.owned.map((it) => { const n = eligible(it).length; return `<tr><td>${esc(it.name)}</td><td class="n">${nf(it.accountsWith)}</td><td class="n">${nf(it.cards)}</td><td class="n">${nf(n)}</td><td>${startBtn(it, n)}</td></tr>`; }).join('');
  const rowsBuy = hot.buy.map((it) => { const n = eligible(it).length; return `<tr><td><a href="https://store.steampowered.com/sub/${it.subid}/" target="_blank" rel="noopener">${esc(it.name)}</a></td>
<td class="n">${money(it.price)}</td><td class="n">${it.disc ? '−' + it.disc + '%' : ''}</td><td class="n">${it.games}</td><td class="n">${money(it.rev)}</td><td class="n ok">${signed(it.profit)}</td><td class="n${n ? '' : ' warn'}">${nf(n)}</td><td>${startBtn(it, n)}</td></tr>`; }).join('');
  const cell = (v, l, cls = '') => card(v, l, cls);
  const testCards = tests.slice(0, 30).map((t) => {
    const o = testTotals(t), run = t.status === 'идёт', res = Object.entries(t.results || {});
    const steps = {}; for (const [, x] of res) { const k = /^фармит|^жду|^запуск/.test(x.step) ? 'фарм' : /^выставляю|^подтверждаю|^продажа/.test(x.step) ? 'продажа' : x.step; steps[k] = (steps[k] || 0) + 1; }
    const wait = t.logins.length - res.length;
    return `<div class="panel"><div class="head"><div><b>${esc(t.name)}</b> <span class="mut">· ${t.kind === 'owned' ? 'игра уже на аккаунтах' : 'покупка набора ' + t.subid}${t.sell === false ? ' · без продажи' : ''} · ${dt(t.createdAt)}</span></div>${badge(esc(t.status), run ? 'warn' : t.status === 'готово' ? 'ok' : '')}</div>
${run ? `<p class="mut" style="margin:0 0 10px">${Object.entries(steps).map(([k, n]) => `${esc(k)} — ${nf(n)}`).join(' · ')}${wait ? ` · в очереди — ${nf(wait)}` : ''}</p>` : ''}
<div class="cards">${cell(`${nf(o.done)} из ${nf(o.accounts)}`, 'аккаунтов прошло до конца')}${t.kind === 'sub' ? cell(money(o.spent), `потрачено · ${nf(o.bought)} покупок`) : ''}${cell(nf(o.dropped), 'карточек выбито')}
${t.sell === false ? '' : cell(nf(o.listed), 'выставлено на площадку') + cell(money(o.expected), 'придёт, когда всё продастся') + cell(signed(o.expectedProfit), 'ожидаемый итог', o.expectedProfit >= 0 ? 'ok' : 'bad')}
${o.actualKnown ? cell(money(o.actualRevenue), `уже получено с продаж · ${nf(o.actualKnown)} акк.`) + cell(signed(o.actualDelta), 'итог на кошельках сейчас', o.actualDelta >= 0 ? 'ok' : 'bad') : ''}
${o.done ? cell(signed(o.expectedProfit / o.done), 'на один аккаунт', o.expectedProfit >= 0 ? 'ok' : 'bad') : ''}${o.errors ? cell(nf(o.errors), 'с ошибкой', 'bad') : ''}</div>
${!run && o.listed ? `<form class="form" onsubmit="post('/api/test/refresh',{id:'${t.id}'});return false">${jobBtn('Обновить отчёт', '')}<span class="mut" style="padding-bottom:8px">перечитать кошельки и увидеть, сколько уже продалось${t.reportAt ? ' · обновлён ' + ago(t.reportAt) : ''}</span></form>` : ''}
<details id="t${t.id}"><summary>По аккаунтам (${nf(res.length)})</summary><div class="wrap"><table><tr><th>Аккаунт</th><th>Шаг</th><th class="n">Потрачено</th><th class="n">Выбито</th><th class="n">Выставлено</th><th class="n">Придёт</th><th class="n">Получено</th><th>Ошибка</th></tr>
${res.sort((x, y) => (y[1].step === 'ошибка') - (x[1].step === 'ошибка')).slice(0, 300).map(([l, r]) => `<tr><td>${accLink(l)}</td><td>${stepBadge(r.step)}</td><td class="n">${r.spent ? money(r.spent, r.cur) : ''}</td><td class="n">${r.dropped || ''}</td><td class="n">${r.listed || ''}</td><td class="n">${r.expected ? money(r.expected, r.cur) : ''}</td>
<td class="n">${r.balNow != null && r.balStart != null ? money(r.balNow - r.balStart + (r.spent || 0), r.cur) : ''}</td><td class="w"><span class="bad">${esc(r.error)}</span>${errHint(r.error) ? `<div class="mut">${esc(errHint(r.error))}</div>` : ''}${r.note ? `<div class="mut">${esc(r.note)}</div>` : ''}</td></tr>`).join('')}</table></div>${res.length > 300 ? '<p class="mut">Показаны первые 300, сначала с ошибкой.</p>' : ''}</details></div>`;
  }).join('');
  return page('Тесты', '/tests', `<h1>Тесты</h1>
<p class="sub">Выбери игру и нажми «Запустить…» — в окне укажешь число аккаунтов и что делать с карточками. Программа купит, выбьет карточки, выставит их по текущей минимальной цене и покажет отчёт.</p>

<h2>Уже на аккаунтах — покупать не нужно</h2>
<div class="wrap">${rowsOwned ? `<table><tr><th>Игра</th><th class="n">Аккаунтов с карточками</th><th class="n">Карточек осталось</th><th class="n">Свободно для теста</th><th></th></tr>${rowsOwned}</table>`
    : emptyBox(s.scanned ? 'На просмотренных аккаунтах невыбитых карточек нет.' : 'Сначала посчитай невыбитые карточки — здесь появятся игры, которые уже лежат на аккаунтах.', linkBtn('/farm', 'К фарму'))}</div>

<h2>Можно купить — карточки дороже игры</h2>
<p class="sub">Из вкладки «Рынок»${hot.marketAt ? ', данные обновлены ' + ago(hot.marketAt) : ''}. Прибыль — на один аккаунт при текущих ценах карточек. Подходят проверенные аккаунты без лимита, с maFile и балансом в ${esc(sym())} не меньше цены.</p>
<div class="wrap">${rowsBuy ? `<table><tr><th>Игра или набор</th><th class="n">Цена</th><th class="n">Скидка</th><th class="n">Игр с карточками</th><th class="n">Выручка</th><th class="n">Прибыль</th><th class="n">Подходит аккаунтов</th><th></th></tr>${rowsBuy}</table>`
    : emptyBox(hot.marketAt ? 'Сейчас нет игр и наборов, где карточки дороже покупки.' : 'Данных рынка ещё нет — собери их, и сюда попадут наборы и игры, где карточки стоят дороже покупки.', linkBtn('/market', 'К рынку'))}</div>

<h2>Отчёты</h2>${testCards || `<div class="wrap">${emptyBox('Тестов ещё не было.')}</div>`}

${TEST_DIALOG()}`, { live: true });
}

function pageFarm() {
  const s = summary();
  const games = Object.entries(s.games).sort((a, b) => (b[1].cards + (b[1].inv || 0)) * (cardRub(b[0]) || 0) - (a[1].cards + (a[1].inv || 0)) * (cardRub(a[0]) || 0) || b[1].cards - a[1].cards);
  const can = accounts.filter((a) => a.shared_secret && !a.limited && a.status !== 'error').length;
  return page('Фарм', '/farm', `<h1>Фарм карточек</h1>
<p class="sub">Программа запускает игры на аккаунтах и ждёт, пока выпадут карточки. Без покупок и продаж — только выбивание.</p>
<div class="cards">${card(`${nf(s.scanned)} из ${nf(can)}`, 'аккаунтов просмотрено')}${card(nf(s.dropsLeft), `карточек осталось выбить · ${nf(s.withDrops)} акк.`, s.dropsLeft ? 'ok' : '', '/accounts?f=drops&s=drops')}${card('≈ ' + money(s.dropsRub, 'RUB'), 'они стоят, если продать на площадке', s.dropsRub ? 'ok' : '')}${card(nf(s.invCards), `карточек уже лежит в инвентарях · ${nf(s.invAccounts)} акк.`, s.invCards ? 'ok' : '', '/accounts?f=inv&s=inv')}${card('≈ ' + money(s.invRub, 'RUB'), 'стоят карточки в инвентарях', s.invRub ? 'ok' : '')}${card(nf(s.cardsFarmed), 'выбито программой')}</div>

<div class="cols" style="margin-top:14px">
<form class="panel" onsubmit="post('/api/farm',{mode:'scan',limit:+this.limit.value});return false"><h3>1. Посчитать невыбитые карточки</h3>
<p class="mut" style="margin:0">Смотрит страницу значков, ничего не запускает. Аккаунты, просмотренные меньше 6 часов назад, пропускаются.</p>
<div class="form">${limitField(20)}${jobBtn('Посчитать', 'pri', !can, 'Нет аккаунтов с maFile')}</div></form>
<form class="panel" onsubmit="post('/api/farm',{mode:'farm',limit:+this.limit.value});return false"><h3>2. Выбить карточки</h3>
<p class="mut" style="margin:0">По одной игре за раз, до последней карточки. Одновременно ${nf(CFG.farmConcurrency)} аккаунтов, игра без карточек дольше ${nf(CFG.maxHoursPerGame)} ч пропускается.</p>
<div class="form">${limitField(10)}${jobBtn('Запустить фарм', 'pri', !can, 'Нет аккаунтов с maFile')}</div></form></div>

<h2>Игры с карточками</h2>
<p class="sub">Цена карточки — сколько придёт на кошелёк за одну штуку по базе наборов, уже без комиссии. Инвентарь читается тем же подсчётом, что и остаток.</p>
<div class="wrap">${games.length ? `<table><tr><th>Игра</th><th class="n">Аккаунтов с остатком</th><th class="n">Осталось выбить</th><th class="n">Уже в инвентарях</th><th class="n">Карточка, ₽</th><th class="n">Всего стоит, ₽</th></tr>
${games.map(([id, g]) => { const c = cardRub(id), nm = g.name || (marketData().sets[id] || [])[2] || 'игра ' + id; return `<tr><td><a href="https://store.steampowered.com/app/${id}/" target="_blank" rel="noopener">${esc(nm)}</a></td><td class="n">${nf(g.accounts)}</td><td class="n">${nf(g.cards)}</td><td class="n">${g.inv ? nf(g.inv) : ''}</td><td class="n">${c == null ? '<span class="mut" title="Набора нет в базе — обнови данные рынка">?</span>' : nf(c, 2)}</td><td class="n">${c == null ? '' : nf((g.cards + (g.inv || 0)) * c, 2)}</td></tr>`; }).join('')}</table>` : emptyBox(s.scanned ? 'Невыбитых карточек не осталось.' : 'Пока пусто — нажми «Посчитать».')}</div>
${running() ? '<p style="margin-top:12px"><a href="/ops">Что сейчас делает каждый аккаунт</a></p>' : ''}`, { live: true });
}

function pageCollect() {
  const names = gameNames(), to = ops.parseTradeUrl(collect.tradeUrl), main = to && accounts.find((a) => a.steamid === to.partner64);
  const ready = accounts.filter((a) => a.status === 'ok' && a.identity_secret && a.shared_secret && !a.locked).length;
  const opts = Object.entries(names).filter(([id]) => id !== '440').map(([id, n]) => `<option value="${id}">${esc(n)}</option>`).join('');
  const runs = collect.runs.map((r) => `<div class="panel"><div class="head"><div><b>${r.appid ? esc(names[r.appid] || 'игра ' + r.appid) : 'Все игры'}</b> <span class="mut">· ${dt(r.at)} · получатель ${r.mainLogin ? accLink(r.mainLogin) : esc(r.to)}</span></div>${badge(esc(r.status), r.status === 'идёт' ? 'warn' : r.status === 'готово' ? 'ok' : '')}</div>
<div class="cards">${card(`${nf(r.senders)} из ${nf(r.accounts)}`, 'аккаунтов отдали карточки')}${card(nf(r.cards), 'карточек отправлено')}${card(nf(r.offers), 'обменов отправлено')}
${r.mainLogin ? card(`${nf(r.accepted)} из ${nf(r.offers)}`, 'обменов принято', r.accepted === r.offers && r.offers ? 'ok' : '') : card('вручную', 'принять на получателе', 'warn')}${r.acceptErrors ? card(nf(r.acceptErrors), 'не принялись', 'bad') : ''}</div>
${Object.keys(r.byApp || {}).length ? `<p class="mut" style="margin:10px 0 0">${Object.entries(r.byApp).sort((a, b) => b[1] - a[1]).slice(0, 12).map(([id, n]) => `${esc(names[id] || 'игра ' + id)} — ${nf(n)}`).join(' · ')}</p>` : ''}
${r.lastError ? `<p class="bad" style="margin:8px 0 0">Последняя ошибка приёма: ${esc(r.lastError)}</p>` : ''}</div>`).join('');
  return page('Сбор', '/collect', `<h1>Сбор карточек на один аккаунт</h1>
<p class="sub">Каждый аккаунт отправляет свои карточки обменом на получателя и сам подтверждает обмен через maFile. С получателя наборы можно сдавать ботам за ключи.</p>
<form class="panel" onsubmit="const f=this;return ask('Отправить карточки на этот аккаунт?\\nАккаунтов: '+(+f.limit.value||'все ${nf(ready)}')+'\\nВернуть карточки можно только встречными обменами.',()=>post('/api/collect',{url:f.url.value,appid:f.appid.value,limit:+f.limit.value}))">
<div class="form" style="margin-top:0">${field('Ссылка на обмен получателя', `<input name="url" required placeholder="https://steamcommunity.com/tradeoffer/new/?partner=…&token=…" value="${esc(collect.tradeUrl)}">`, 'full')}
<span class="hint">${!to ? 'Где взять: на получателе открой Инвентарь → Предложения обмена → «Кто может отправлять мне предложения обмена».'
    : main ? `Получатель — ${accLink(main.login)} из твоего списка: программа сама примет обмены.` : 'Получателя нет в списке аккаунтов: обмены придут ему как входящие, принять их нужно вручную. Добавь его в аккаунты — и программа будет принимать сама.'}</span>
${field('Какие карточки', `<select name="appid"><option value="">всех игр</option>${opts}</select>`)}
${field('С каких аккаунтов', '<input name="limit" type="number" min="0" value="1">')}<span class="mut" style="padding-bottom:8px">0 — со всех ${nf(ready)}; сначала те, с кого давно не собирали</span>
${jobBtn('Собрать', 'pri', !ready, 'Нет проверенных аккаунтов с maFile')}</div></form>
<h2>Запуски</h2>${runs || `<div class="wrap">${emptyBox('Сборов ещё не было. Первый сделай с 1 аккаунта.')}</div>`}`, { live: true });
}

function pageSales() {
  const r = salesReport();
  const c2 = (x) => `<td class="n">${x.n ? nf(x.n) : ''}</td><td class="n">${x.sum ? nf(x.sum, 2) : ''}</td>`;
  const rows = r.rows.map((g) => `<tr><td><a href="https://steamcommunity.com/market/search?appid=753&category_753_Game[]=tag_app_${g.appid}" target="_blank" rel="noopener">${esc(g.name)}</a></td>${c2(g.today)}${c2(g.yest)}${c2(g.week)}${c2(g.all)}${c2(g.open)}</tr>`).join('');
  const days = r.days.map((d) => `<tr><td>${d.day.split('-').reverse().join('.')}</td><td class="n">${nf(d.n)}</td><td class="n">${nf(d.sum, 2)}</td></tr>`).join('');
  return page('Продажи', '/sales', `<h1>Продажи</h1>
<p class="sub">Сколько карточек продалось и сколько пришло на кошельки. Суммы в ${esc(sym())}, уже без комиссии Steam.</p>
<div class="cards">${card(money(r.tot.today.sum), `сегодня · ${nf(r.tot.today.n)} карточек`, r.tot.today.sum ? 'ok' : '')}${card(money(r.tot.yest.sum), `вчера · ${nf(r.tot.yest.n)} карточек`)}
${card(money(r.tot.week.sum), `за 7 дней · ${nf(r.tot.week.n)} карточек`)}${card(money(r.tot.all.sum), `за всё время · ${nf(r.tot.all.n)} карточек`)}
${card(money(r.tot.open.sum), `ещё висит на площадке · ${nf(r.tot.open.n)} лотов на ${nf(r.accs)} акк.`, r.tot.open.n ? 'warn' : '', '/accounts?f=listed')}</div>
<form class="form" onsubmit="post('/api/sales');return false">${jobBtn('Посчитать продажи сейчас', 'pri', !r.accs, 'На площадке нет лотов, выставленных программой')}
<span class="mut" style="padding-bottom:8px">${sales.syncAt ? 'последний подсчёт ' + ago(sales.syncAt) : 'подсчёта ещё не было'}${CFG.salesSyncEveryHours ? ` · сама считает каждые ${CFG.salesSyncEveryHours} ч` : ' · автоподсчёт выключен'}</span></form>
<h2>По играм</h2>
<div class="wrap">${rows ? `<table><tr><th rowspan="2">Игра</th><th colspan="2" class="n">Сегодня</th><th colspan="2" class="n">Вчера</th><th colspan="2" class="n">7 дней</th><th colspan="2" class="n">Всё время</th><th colspan="2" class="n">Ещё в продаже</th></tr>
<tr>${'<th class="n">шт.</th><th class="n">сумма</th>'.repeat(5)}</tr>${rows}
<tr class="total"><td>Итого</td>${c2(r.tot.today)}${c2(r.tot.yest)}${c2(r.tot.week)}${c2(r.tot.all)}${c2(r.tot.open)}</tr></table>`
    : emptyBox('Продаж пока нет. Они появятся после первого теста с продажей: программа запоминает, что выставила, и потом сверяет кошельки.', linkBtn('/tests', 'К тестам'))}</div>
${days ? `<h2>По дням</h2><div class="wrap"><table><tr><th>День</th><th class="n">Карточек</th><th class="n">Пришло, ${esc(sym())}</th></tr>${days}</table></div>` : ''}
<details id="salesHow"><summary>Как это считается</summary><p class="sub">Программа заходит на аккаунты с лотами и смотрит, насколько вырос кошелёк. Продажа записывается на день, когда её увидел подсчёт, а не на минуту самой сделки. Сумма точная; число карточек точное, если площадка отдала число оставшихся лотов, иначе оценка по средней цене. Учитываются только лоты, выставленные этой программой; наборы, сданные ботам за ключи, сюда не попадают.</p></details>`, { live: true });
}

const LTYPE = { buy: ['покупка', 'warn'], sale: ['продажа', 'ok'], other: ['вне программы', ''] };
const ledgerTable = (rows, withLogin) => `<table><tr><th>Когда</th>${withLogin ? '<th>Аккаунт</th>' : ''}<th class="n">Изменение</th><th class="n">Баланс после</th><th>Что</th><th>Почему</th></tr>
${rows.map((e) => `<tr><td class="mut">${dt(e.at)}</td>${withLogin ? `<td>${accLink(e.login)}</td>` : ''}<td class="n ${e.d > 0 ? 'ok' : 'bad'}">${signed(e.d, e.cur)}</td><td class="n">${e.bal == null ? '' : money(e.bal, e.cur)}</td><td>${badge(LTYPE[e.type][0], LTYPE[e.type][1])}</td><td class="w">${esc(e.note)}</td></tr>`).join('')}</table>`;
function pageMoney(q) {
  const type = q.get('t') || '', find = (q.get('q') || '').trim().toLowerCase(), day = q.get('d') || '', per = 100;
  const s = summary(), today = dayKey();
  const tot = { buy: { all: 0, today: 0, n: 0 }, sale: { all: 0, today: 0, n: 0 }, other: { all: 0, today: 0, n: 0 } };
  const rubOf = (e) => toRub(e.d, e.cur || 'RUB') || 0;                 // суммы по разным кошелькам складываем в рублях
  for (const e of ledger) { const x = tot[e.type], r = rubOf(e); x.all += r; x.n++; if (dayKey(e.at) === today) x.today += r; }
  let list = ledger;
  if (type) list = list.filter((e) => e.type === type);
  if (find) list = list.filter((e) => e.login.toLowerCase().includes(find) || e.note.toLowerCase().includes(find));
  if (day === 'today') list = list.filter((e) => dayKey(e.at) === today);
  const pages = Math.max(1, Math.ceil(list.length / per)), pg = Math.min(pages, Math.max(1, +q.get('p') || 1)), rows = list.slice((pg - 1) * per, pg * per);
  const qs = (o) => '/money?' + new URLSearchParams(Object.entries({ t: type, q: find, d: day, ...o }).filter(([, v]) => v !== '' && v != null)).toString();
  const sum = list.reduce((n, e) => n + rubOf(e), 0);
  const top = accounts.filter((a) => a.wallet && a.wallet.balance > 0).sort((a, b) => b.wallet.balance - a.wallet.balance).slice(0, 10);
  const wallets = (() => {
    const parts = Object.entries(s.wallet).sort((x, y) => (toRub(y[1], y[0]) || 0) - (toRub(x[1], x[0]) || 0));
    const other = parts.filter(([c]) => c !== 'RUB');
    const note = other.length ? ' · ' + parts.slice(0, 4).map(([c, v]) => money(v, c)).join(' + ') + (parts.length > 4 ? ' …' : '') : '';
    const approx = other.some(([c]) => !fxExact(c));
    return card(`${other.length ? '≈ ' : ''}${money(s.walletRub, 'RUB')}`, `сейчас на кошельках, в рублях · ${nf(s.withBalance)} акк.${note}${s.walletNoRate ? ` · без курса ${nf(s.walletNoRate)} акк.` : ''}${approx ? ' · часть по запасному курсу' : ''}`, '', '/accounts?f=money&s=money');
  })();
  return page('Деньги', '/money', `<h1>Деньги</h1>
<p class="sub">Сколько лежит на кошельках и каждое изменение баланса: когда, на каком аккаунте, на сколько и почему.</p>
<div class="cards">${wallets}${card(money(-tot.buy.all), `потрачено на покупки · сегодня ${money(-tot.buy.today)}`, tot.buy.all ? 'warn' : '', qs({ t: 'buy', p: '' }))}
${card(money(tot.sale.all), `получено с продаж · сегодня ${money(tot.sale.today)}`, tot.sale.all ? 'ok' : '', qs({ t: 'sale', p: '' }))}
${card(signed(tot.sale.all + tot.buy.all), 'продажи минус покупки', tot.sale.all + tot.buy.all >= 0 ? 'ok' : 'bad')}
${card(signed(tot.other.all), `изменения вне программы · ${nf(tot.other.n)}`, '', qs({ t: 'other', p: '' }))}</div>

<h2>Всё, что есть на аккаунтах</h2>
<p class="sub">Три разные суммы: деньги уже лежат, карточки в инвентаре надо продать, а невыбитые — сначала выбить. Карточки оценены по тому, что получит продавец после комиссии; цена — из замеров и настоящих продаж за 30 дней, а где их нет — из базы наборов.</p>
<div class="cards">${card(money(s.walletRub, 'RUB'), `1. деньги на кошельках · ${nf(s.withBalance)} акк.`, '', '/accounts?f=money&s=money')}
${card(s.scanned ? money(s.invRub, 'RUB') : '—', s.scanned ? `2. карточки в инвентаре · ${nf(s.invCards)} шт. на ${nf(s.invAccounts)} акк.` : '2. карточки в инвентаре · ещё не считались', '', '/accounts?s=inv')}
${card(s.scanned ? money(s.dropsRub, 'RUB') : '—', s.scanned ? `3. ещё можно выбить · ${nf(s.dropsLeft)} карточек на ${nf(s.withDrops)} акк.` : '3. ещё можно выбить · ещё не считались', '', '/farm')}
${card((s.scanned ? '' : '≥ ') + money(s.walletRub + s.invRub + s.dropsRub, 'RUB'), 'всего: деньги + карточки', 'ok')}</div>
${marketLine()}
${s.scanned < s.ok ? `<p class="${s.scanned ? 'mut' : 'warn'}" style="margin:8px 0 0">Карточки посчитаны на ${nf(s.scanned)} из ${nf(s.ok)} рабочих аккаунтов${s.scanned ? ' — суммы 2 и 3 неполные' : ''}. Чтобы посчитать: вкладка <a href="/farm">«Фарм»</a> → «1. Посчитать невыбитые карточки» → «Посчитать».</p>` : ''}

<h2>Как распределены балансы</h2>
<p class="sub">Сколько аккаунтов в каждой «весовой категории» и сколько там денег. Нужно, чтобы понять, какую часть реально достать: с балансом меньше минимальной цены лота на площадке (около 3 ₽) купить нельзя ничего.</p>
${(() => {
    const B = [[0, 1, 'меньше 1 ₽'], [1, 3, '1–3 ₽'], [3, 10, '3–10 ₽'], [10, 21, '10–21 ₽'], [21, 50, '21–50 ₽'], [50, 200, '50–200 ₽'], [200, Infinity, 'от 200 ₽']];
    const rows = B.map(() => ({ n: 0, sum: 0 })), byCur = {};
    let all = 0, allSum = 0;
    for (const a of accounts) {
      if (!a.wallet || !(a.wallet.balance > 0)) continue;
      const r = toRub(a.wallet.balance, a.wallet.currency); if (r == null) continue;
      const i = B.findIndex(([lo, hi]) => r >= lo && r < hi); rows[i].n++; rows[i].sum += r; all++; allSum += r;
      const c = byCur[a.wallet.currency] || (byCur[a.wallet.currency] = { n: 0, sum: 0, rub: 0, n3: 0, rub3: 0, n21: 0, rub21: 0 });
      c.n++; c.sum += a.wallet.balance; c.rub += r; if (r >= 3) { c.n3++; c.rub3 += r; } if (r >= 21) { c.n21++; c.rub21 += r; }
    }
    if (!all) return `<div class="wrap">${emptyBox('Балансы станут известны после проверки аккаунтов.')}</div>`;
    const pct = (x) => (allSum ? Math.round(x / allSum * 100) : 0) + '%';
    return `<div class="cols"><div class="wrap"><table><tr><th>Баланс аккаунта</th><th class="n">Аккаунтов</th><th class="n">Всего, ₽</th><th class="n">Доля денег</th></tr>
${B.map(([, , label], i) => `<tr><td>${label}</td><td class="n">${nf(rows[i].n)}</td><td class="n">${nf(rows[i].sum, 2)}</td><td class="n mut">${pct(rows[i].sum)}</td></tr>`).join('')}
<tr class="total"><td>Итого</td><td class="n">${nf(all)}</td><td class="n">${nf(allSum, 2)}</td><td class="n"></td></tr></table></div>
<div class="wrap"><table><tr><th>Валюта</th><th class="n">Аккаунтов</th><th class="n">В валюте</th><th class="n">В рублях</th><th class="n">От 3 ₽: акк. · ₽</th><th class="n">От 21 ₽: акк. · ₽</th></tr>
${Object.entries(byCur).sort((x, y) => y[1].rub - x[1].rub).map(([c, v]) => `<tr><td><a href="/accounts?f=money&c=${encodeURIComponent(c)}&s=money">${esc(c)}</a>${fxExact(c) ? '' : ' <span class="mut" title="Курс запасной, приблизительный">≈</span>'}</td><td class="n">${nf(v.n)}</td><td class="n">${money(v.sum, c)}</td><td class="n">${nf(v.rub, 2)}</td><td class="n">${nf(v.n3)} · ${nf(v.rub3, 2)}</td><td class="n">${nf(v.n21)} · ${nf(v.rub21, 2)}</td></tr>`).join('')}</table></div></div>`;
  })()}

<h2>Движение</h2>
<div class="chips">${[['', 'всё', ledger.length], ['buy', 'покупки', tot.buy.n], ['sale', 'продажи', tot.sale.n], ['other', 'вне программы', tot.other.n]].map(([v, t, n]) => `<a class="chip${v === type ? ' on' : ''}" href="${qs({ t: v, p: '' })}">${t}<b>${nf(n)}</b></a>`).join('')}
<a class="chip${day === 'today' ? ' on' : ''}" href="${qs({ d: day === 'today' ? '' : 'today', p: '' })}">только сегодня</a></div>
<form class="form" method="get" action="/money">${type ? `<input type="hidden" name="t" value="${esc(type)}">` : ''}${day ? `<input type="hidden" name="d" value="${esc(day)}">` : ''}
${field('Поиск', `<input name="q" placeholder="логин или название игры" value="${esc(find)}">`, 'grow')}<button>Показать</button>${type || find || day ? '<a href="/money" style="padding-bottom:8px">сбросить</a>' : ''}</form>
<div class="head"><span class="mut">Записей ${nf(list.length)} · в сумме <span class="${sum >= 0 ? 'ok' : 'bad'}">${signed(sum)}</span></span><a href="/money.csv${qs({}).slice(6)}">выгрузить в CSV</a></div>
<div class="wrap">${rows.length ? ledgerTable(rows, true) : emptyBox(ledger.length ? 'Под эти условия ничего не подошло.' : 'Движения пока нет. Записи появляются, когда программа покупает игру, видит продажу карточек или замечает, что баланс изменился между проверками.')}</div>
${pages > 1 ? `<div class="pager">${pg > 1 ? `<a href="${qs({ p: pg - 1 })}">← назад</a>` : ''}<span class="mut">страница ${pg} из ${nf(pages)}</span>${pg < pages ? `<a href="${qs({ p: pg + 1 })}">дальше →</a>` : ''}</div>` : ''}

<h2>Самые большие балансы</h2>
<div class="wrap">${top.length ? `<table><tr><th>Аккаунт</th><th class="n">Кошелёк</th><th class="n">Лотов на площадке</th><th>Проверен</th></tr>${top.map((a) => `<tr><td>${accLink(a.login)}</td><td class="n">${money(a.wallet.balance, a.wallet.currency)}</td><td class="n">${sales.open[a.login] ? nf(Object.values(sales.open[a.login]).reduce((n, x) => n + x.n, 0)) : ''}</td><td class="mut">${ago(a.checkedAt)}</td></tr>`).join('')}</table>` : emptyBox('Балансы станут известны после проверки аккаунтов.', linkBtn('/accounts#check', 'К проверке'))}</div>
${top.length ? '<p style="margin-top:10px"><a href="/accounts?f=money">Все аккаунты с деньгами</a></p>' : ''}
<details id="moneyHow"><summary>Откуда берутся записи</summary><p class="sub">Покупка записывается в момент списания. Продажа — когда программа зашла на аккаунт с лотами и увидела прирост кошелька; время записи — время этого захода, а не самой сделки. «Вне программы» — баланс изменился между двумя заходами, а программа ничего не покупала и лотов не держала: пополнение, продажа или покупка, сделанные вручную. Баланс на момент первой проверки записью не считается.</p></details>`, { live: true });
}
function moneyCsv(q) {
  const type = q.get('t') || '', find = (q.get('q') || '').trim().toLowerCase(), today = dayKey();
  const cell = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
  const list = ledger.filter((e) => (!type || e.type === type) && (!find || e.login.toLowerCase().includes(find) || e.note.toLowerCase().includes(find)) && (q.get('d') !== 'today' || dayKey(e.at) === today));
  return '\uFEFF' + [['when', 'login', 'change', 'balance_after', 'type', 'note'], ...list.map((e) => [dt(e.at), e.login, String(e.d).replace('.', ','), e.bal == null ? '' : String(e.bal).replace('.', ','), LTYPE[e.type][0], e.note])].map((r) => r.map(cell).join(';')).join('\n') + '\n';
}
// ---------------- рынок: что брать, куда сливать, с каким шансом ----------------
const LIQ_FILE = path.join(DATA, 'liquidity.json');
let liquidity = readJson(LIQ_FILE, {});   // appid → {at, cards, avgLow (₽ для покупателя), volPerCard (продаж карточки в сутки)}
/** замер с аккаунта: цены в минимальных единицах валюты кошелька */
function saveLiq(byApp, cur = 'RUB') {
  let n = 0;
  for (const [id, l] of Object.entries(byApp || {})) {
    if (!l || !l.cards) continue;
    liquidity[id] = { at: Date.now(), cards: l.cards, avgLow: toRub(l.avgLow / 100, cur), volPerCard: l.volPerCard };
    n++;
  }
  if (n) writeJson(LIQ_FILE, liquidity);
}
let marketCache = null, marketCacheAt = 0;
// ---------------- вход в аккаунт через браузер (один клик → уже внутри) ----------------
const openTokens = new Map();   // одноразовый токен → страница переноса сессии; живёт 2 минуты
function putOpen(login, html) {
  for (const [k, v] of openTokens) if (Date.now() - v.at > 120e3) openTokens.delete(k);
  const t = crypto.randomBytes(16).toString('hex'); openTokens.set(t, { html, at: Date.now(), login }); return t;
}
/** HTML, который сам переносит сессию Steam в браузер: по очереди отправляет POST-переходы и уходит в профиль */
function openSessionHtml(data) {
  const payload = JSON.stringify({ steamID: data.steamID, transfers: data.transfers });
  return `<!doctype html><meta charset="utf-8"><title>Вход в ${esc(data.login)}…</title>
<body style="font-family:system-ui,sans-serif;background:#0f1319;color:#cdd3dc;padding:48px">
<h2 style="font-weight:600">Открываю аккаунт ${esc(data.login)}…</h2>
<p id="s">Передаю сессию в браузер, это пара секунд.</p>
<iframe name="t" style="display:none"></iframe>
<script>
var D=${payload}, i=0;
function go(){
 if(i>=D.transfers.length){document.getElementById('s').textContent='Готово — открываю Steam…';location.replace('https://steamcommunity.com/my/');return;}
 var t=D.transfers[i++], f=document.createElement('form');
 f.method='POST';f.action=t.url;f.target='t';
 var p=t.params||{}; if(p.steamID===undefined||p.steamID==='')p.steamID=D.steamID;
 for(var k in p){var inp=document.createElement('input');inp.type='hidden';inp.name=k;inp.value=p[k];f.appendChild(inp);}
 document.body.appendChild(f);f.submit();
 setTimeout(go,500);
}
go();
</script></body>`;
}
/** получить данные переноса сессии: берём refresh-токен, при протухшем — заходим заново */
async function webSessionFor(a) {
  if (a.refreshToken) { try { return await ops.webLoginTransfer(a.refreshToken, a); } catch (e) { log(`  ${a.login}: сохранённый токен не подошёл (${e.message}) — вхожу заново`); } }
  const s = await farm.login(a, { dataDir: path.join(DATA, 'steam'), timeoutSec: CFG.loginTimeoutSec });
  if (s.refreshToken) a.refreshToken = s.refreshToken;
  a.steamid = s.steamid; save();
  try { return await ops.webLoginTransfer(a.refreshToken, a); } finally { farm.closeSession(s); }
}
/** запустить браузер в отдельном профиле, чтобы не затронуть основной браузер и его вход в Steam */
function launchBrowser(url) {
  const { spawn } = require('child_process');
  const prof = path.join(DATA, 'browser');
  const run = (cmd, args) => { try { const c = spawn(cmd, args, { detached: true, stdio: 'ignore' }); c.on('error', () => {}); c.unref(); return true; } catch { return false; } };
  const flags = ['--user-data-dir=' + prof, '--no-first-run', '--no-default-browser-check', '--new-window', url];
  if (process.platform === 'win32') {
    const dirs = [process.env.ProgramFiles, process.env['ProgramFiles(x86)'], process.env.LOCALAPPDATA].filter(Boolean);
    const exes = [...dirs.map((d) => path.join(d, 'Google', 'Chrome', 'Application', 'chrome.exe')), ...dirs.map((d) => path.join(d, 'Microsoft', 'Edge', 'Application', 'msedge.exe'))];
    for (const exe of exes) if (fs.existsSync(exe) && run(exe, flags)) return true;
    return false;
  }
  if (process.platform === 'darwin') return run('open', ['-na', 'Google Chrome', '--args', ...flags]);
  return run('google-chrome', flags) || run('chromium', flags);
}
async function openAccount(login) {
  const a = accounts.find((x) => x.login === login);
  if (!a) return { error: 'Аккаунт не найден' };
  if (!a.shared_secret) return { error: 'Нет maFile — войти в этот аккаунт нечем' };
  if (process.env.FARM_FAKE) { const tok = putOpen(login, `<body style="font-family:sans-serif;padding:40px;background:#0f1319;color:#cdd">Демо-режим: тут открылся бы аккаунт ${esc(login)}.</body>`); const url = `http://127.0.0.1:${CFG.port}/opensession?t=${tok}`; return { ok: true, url, launched: launchBrowser(url), msg: 'Демо: страница входа подготовлена' }; }
  let data; try { data = await webSessionFor(a); } catch (e) { return { error: 'Войти не удалось: ' + (e.message || e) }; }
  const tok = putOpen(login, openSessionHtml({ ...data, login }));
  const url = `http://127.0.0.1:${CFG.port}/opensession?t=${tok}`;
  const launched = launchBrowser(url);
  return { ok: true, url, launched, msg: launched ? `Открываю ${login} в отдельном окне браузера…` : 'Браузер не запустился сам — открой ссылку, которая появится' };
}
const NEWS_KIND = { new: ['новый', 'ok'], sale: ['скидка', 'ok'], cheaper: ['подешевел', 'ok'], plus: ['стал выгодным', 'ok'], over: ['скидка кончилась', 'warn'] };
async function tgSend(text) {
  if (!CFG.tgToken || !CFG.tgChat) return { error: 'Не заданы ключ бота и номер чата' };
  try {
    const r = await fetch(`https://api.telegram.org/bot${CFG.tgToken}/sendMessage`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ chat_id: CFG.tgChat, text: text.slice(0, 3900), disable_web_page_preview: true }), signal: AbortSignal.timeout(20000) });
    const j = await r.json().catch(() => null);
    return j && j.ok ? { ok: true } : { error: 'Telegram ответил: ' + ((j && j.description) || 'HTTP ' + r.status) };
  } catch (e) { return { error: 'Telegram недоступен: ' + (e.message || e) }; }
}
// ---------- лента событий в Telegram ----------
// Всё, что происходит с деньгами и карточками, копится в очередь и уходит одним сообщением раз в 20 секунд, чтобы не сыпать по строке.
const feedQ = []; let feedDrops = { cards: 0, accs: new Set(), since: Date.now() }, feedDay = { day: '', spent: 0, bought: 0, drops: 0, sold: 0, collected: 0 };
const maskLogin = (l) => { const t = String(l || ''); return t.length > 3 ? t.slice(0, 3) + '***' : '***'; };
const feedToday = () => { const d = new Date().toLocaleDateString('ru-RU'); if (feedDay.day !== d) feedDay = { day: d, spent: 0, bought: 0, drops: 0, sold: 0, collected: 0 }; return feedDay; };
function notify(text) {
  if (!CFG.tgToken || !CFG.tgChat || CFG.tgEvents === 0) return;
  if (feedQ.length < 60 && feedQ[feedQ.length - 1] !== text) feedQ.push(text);
}
setInterval(async () => {
  if (feedDrops.cards && Date.now() - feedDrops.since >= 30 * 60000) {      // выпавшие карточки — сводкой раз в полчаса
    notify(`🃏 Выбито карточек: ${feedDrops.cards} на ${feedDrops.accs.size} акк. за ${Math.round((Date.now() - feedDrops.since) / 60000)} мин`);
    feedDrops = { cards: 0, accs: new Set(), since: Date.now() };
  }
  if (!feedQ.length) return;
  const part = feedQ.splice(0, 25), r = await tgSend(part.join('\n'));
  if (r.error) console.log('Telegram: ' + r.error);
}, 20000);
setInterval(() => {      // итог дня в 21:00 по времени компьютера
  const now = new Date(), d = feedToday();
  if (now.getHours() !== 21 || now.getMinutes() > 1 || d.sent) return;
  d.sent = true;
  notify(`📊 Итог дня ${d.day}\nКуплено наборов: ${d.bought} на ${r2(d.spent)} ₽\nВыбито карточек: ${d.drops}\nСобрано на хаб: ${d.collected}\nПришло с продаж: ${r2(d.sold)} ₽\nБаланс хаба: ${exitState.hub ? ((accounts.find((a) => a.login === exitState.hub) || {}).wallet || {}).balance ?? '—' : '—'} ₽`);
}, 60000);
const FEED_LOG = [/^Площадка: /, /^Конвейер /, / — завершено: /, /^Хаб /, /^Бот /, /^Опрос ботов/, /^Обновлено до/, /остановлен/i];
/** после сбора рынка: отправить изменения, появившиеся с прошлой отправки */
async function notifyNews() {
  const d = readJson(path.join(DIR, 'public', 'data.json'), null), since = CFG.newsSentAt || 0;
  const fresh = ((d && d.news) || []).filter((n) => n.at > since && n.kind !== 'over');
  if (!fresh.length) return;
  CFG.newsSentAt = Date.now(); writeJson(CFG_FILE, { ...DEFAULTS, ...readJson(CFG_FILE, {}), newsSentAt: CFG.newsSentAt });
  log(`Рынок: новых изменений ${fresh.length} — ${fresh.slice(0, 3).map((n) => n.name).join(', ')}`);
  if (CFG.tgToken && CFG.tgChat) { const r = await tgSend('steamfarm: ' + fresh.length + ' изм.\n\n' + fresh.slice(0, 15).map((n) => `• ${n.name} — ${n.text}\n${n.link}`).join('\n')); if (r.error) log('  оповещение не ушло: ' + r.error); }
}
function newsPanel() {
  const { d } = marketData(), list = ((d && d.news) || []).slice(0, 12);
  if (!list.length) return '';
  return `<h2>Что изменилось</h2><div class="wrap"><table class="tight"><tr><th>Когда</th><th></th><th>Набор или игра</th><th>Что произошло</th></tr>
${list.map((n) => `<tr><td class="mut">${dt(n.at)}</td><td>${badge((NEWS_KIND[n.kind] || ['', ''])[0], (NEWS_KIND[n.kind] || ['', ''])[1])}</td><td><a href="${esc(n.link)}" target="_blank" rel="noopener">${esc(n.name)}</a></td><td class="w">${esc(n.text)}</td></tr>`).join('')}</table></div>
<p class="mut" style="margin:6px 0 0">${CFG.tgToken && CFG.tgChat ? 'Новые строки приходят и в Telegram.' : 'Чтобы это приходило в Telegram, задай ключ бота и номер чата <a href="/settings#tg">в настройках</a>.'}</p>`;
}
/** цена ключа/билета на площадке: свежий минимальный лот от сборщика, а если его нет — свой замер из-под аккаунта с рублёвым кошельком */
function tf2Price(live, k) {
  if (live && live.marketRub) return live;
  const m = mdb.tf2 && mdb.tf2[k];
  return m && Date.now() - m.at < 3 * 86400e3 ? { marketRub: m.rub, src: 'минимальный лот, свой замер с площадки' } : null;
}
const ratesNow = (d) => model.rates(CFG, d && d.bots, tf2Price(d && d.key, 'key'), tf2Price(d && d.ticket, 'ticket'));
// ---------- свои данные площадки: цена ключа и билета TF2, минимальная цена лота ----------
const MDB_FILE = path.join(DATA, 'market-own.json');
let mdb = readJson(MDB_FILE, { at: 0, apps: {}, tf2: {}, minPrice: {} });     // tf2.key = {rub, sales, at}; minPrice[код] — самая низкая цена лота, какую видели в этой валюте
let liqMerged = null;
// ---------- свой сбор с площадки Steam: названия карточек, цены, лоты, продажи за сутки и за 30 дней, курс Steam ----------
// Всё берётся запросами самой площадки из-под своих аккаунтов (steamops.js: marketSearch, priceHistory, dayVolume). Сторонних сервисов нет.
const NAMES_FILE = path.join(DATA, 'cardnames.json'), HIST_FILE = path.join(DATA, 'cardhist.json');
let cardNames = readJson(NAMES_FILE, null) || readJson(path.join(DATA, 'mdb-names.json'), {});     // appid → названия карточек на площадке
let cardHist = readJson(HIST_FILE, {});       // appid → [{at, low, vol}] — история по игре, до 200 точек
const cardsRun = { running: false, done: 0, total: 0, ok: 0, fail: 0, startedAt: 0, finishedAt: 0, games: 0, note: '', scouts: 0 };
const CUR_BY_ID = Object.fromEntries(Object.entries(WCUR).map(([c, v]) => [v[0], c]));
const SCOUT_PACE = 3500;                      // пауза между запросами одного аккаунта: площадка режет частые запросы
const scoutBad = new Set();                   // аккаунты, которым площадка не ответила в этом запуске программы
/** игры, по которым стоит знать цену: карточки наборов из таблицы регионов, верх списка рынка, отслеживаемые игры и то, что лежит в инвентарях */
function cardTargets() {
  const { d } = marketData(), ids = new Set(Object.keys(CFG.trackedApps).map(Number));
  for (const p of ((d && d.deals && d.deals.packs) || []).slice(0, 60)) for (const id of p.appids || []) ids.add(Number(id));
  for (const g of ((d && d.deals && d.deals.games) || []).slice(0, 60)) ids.add(Number(g.appid));
  for (const a of accounts) if (a.inv && a.inv.apps) for (const id of Object.keys(a.inv.apps)) ids.add(Number(id));
  ids.delete(440); ids.delete(730);
  return [...ids].filter((id) => id > 0 && cardNames[id] && cardNames[id].length);   // история продаж спрашивается по точному названию карточки
}
/** аккаунты-«разведчики» с кошельком в нужной валюте: сначала те, у кого площадка открыта и кто давно не ходил; занятые в задании не берём */
function scoutCandidates(cur) {
  const busyNow = job && !job.finishedAt && job.active ? job.active : null;
  const rank = (a) => (a.market && a.market.known ? (a.market.allowed ? 0 : 2) : 1);
  return accounts.filter((a) => a.status === 'ok' && a.shared_secret && !a.limited && a.wallet && a.wallet.currency === cur && !scoutBad.has(a.login) && !(busyNow && busyNow.has(a.login)))
    .sort((x, y) => rank(x) - rank(y) || (x.scoutAt || 0) - (y.scoutAt || 0));
}
/** открыть сессию одного разведчика; null — подходящих аккаунтов нет или ни один не вошёл */
async function scoutOpen(cur) {
  for (const acc of scoutCandidates(cur).slice(0, 4)) {
    acc.scoutAt = Date.now();
    try {
      const s = await farm.login(acc, { dataDir: path.join(DATA, 'steam'), timeoutSec: CFG.loginTimeoutSec });
      if (s.refreshToken) acc.refreshToken = s.refreshToken;
      acc.steamid = s.steamid;
      return { acc, s, cur };
    } catch (e) { scoutBad.add(acc.login); log(`  площадка: ${acc.login} не вошёл (${e.message || e}) — беру другой аккаунт`); }
  }
  return null;
}
/**
 * Курс Steam и цены ключа/билета TF2 по истории продаж: ключ за последние двое суток продавался в среднем за N рублей у аккаунта
 * с рублёвым кошельком и за M единиц у аккаунта с кошельком в другой валюте — отношение и есть внутренний курс площадки.
 * Поиск площадки и priceoverview сессиям фермы отвечают 429, история продаж — отвечает.
 */
async function measureSteamFx() {
  const KEY = 'Mann Co. Supply Crate Key', TICKET = 'Tour of Duty Ticket', q = {}, tf2 = { ...(mdb.tf2 || {}) };
  for (const cur of ['RUB', ...walletRegions().map((r) => r.cur)]) {
    let sc = await scoutOpen(cur);
    if (!sc) { log(`  курс Steam: нет свободного аккаунта с кошельком ${cur}`); continue; }
    try {
      let k = null;
      for (let attempt = 0; attempt < 3 && !k; attempt++) {          // прокси бывают медленные: при обрыве пробуем другой аккаунт
        try { k = await ops.priceHistory(sc.s, sc.acc, 440, KEY, 2); }
        catch (e) { if (attempt === 2 || /429/.test(String(e.message))) throw e; farm.closeSession(sc.s); const next = await scoutOpen(cur); if (!next) throw e; sc = next; }
      }
      if (k && k.median > 0 && k.sales >= 20) q[cur] = k.median;
      else log(`  курс Steam: история продаж ключа в ${cur} не получена`);
      if (cur === 'RUB' && q.RUB) {
        tf2.key = { rub: r2(q.RUB), sales: k.day, at: Date.now() };
        await farm.sleep(SCOUT_PACE);
        const t = await ops.priceHistory(sc.s, sc.acc, 440, TICKET, 2).catch(() => null);
        if (t && t.median > 0) tf2.ticket = { rub: r2(t.median), sales: t.day, at: Date.now() };
      }
    } catch (e) { log(`  курс Steam, ${cur}: ${e.message || e}`); if (/сессия не принята|429/.test(String(e.message))) scoutBad.add(sc.acc.login); }
    finally { farm.closeSession(sc.s); }
    await farm.sleep(1500);
  }
  mdb.tf2 = tf2; mdb.at = Date.now(); writeJson(MDB_FILE, mdb);
  if (!q.RUB) { log('Курс Steam: рублёвая цена ключа не получена — остаются прежние курсы'); return false; }
  const steam = {};
  for (const [cur, v] of Object.entries(q)) if (cur !== 'RUB' && v > 0) steam[cur] = q.RUB / v;
  if (Object.keys(steam).length) { fx.steam = { ...(fx.steam || {}), ...steam }; fx.steamAt = Date.now(); fx.steamSrc = 'own'; writeJson(FX_FILE, fx); }
  log(`Курс Steam (свой замер по продажам ключа TF2, ${r2(q.RUB)} ₽): ${Object.entries(steam).map(([c, v]) => `1 ${c} = ${+v.toPrecision(4)} ₽`).join(', ') || 'другие валюты не получены'}`);
  save();
  return true;
}
// ---------- крафт значка: купить недостающие карточки на площадке → скрафтить → фон и смайлик в самоцветы ----------
const CRAFT_FILE = path.join(DATA, 'craft.json');
let craftLog = readJson(CRAFT_FILE, []);        // [{at, login, appid, steps, spent, bought, crafted, drops, gems, error}]
function startCraft({ appid = 730, count = 1, maxRub = 30, grind = true, login = '', capRub = 0 } = {}) {
  const cur = CFG.walletCurrency || 'RUB', rate = fxRate(cur);
  const KNOWN = { 730: ['730-SWAT', '730-FBI', '730-Balkan', '730-Anarchist', '730-IDF'] };          // набор CS2 — 5 карточек (сверено с площадкой 31.12.2026)
  const names = KNOWN[appid] || (cardNames[appid] || []).filter((h) => h && !/\(Foil\)/i.test(h));
  if (names.length < 3) return { error: `Нет названий карточек игры ${appid}` };
  if (!rate) return { error: 'Нет курса валюты кошелька' };
  const maxLocal = maxRub / rate, skip = inRunningTest();
  const list = accounts.filter((a) => a.status === 'ok' && a.shared_secret && a.identity_secret && !a.limited && a.wallet && a.wallet.currency === cur && a.wallet.balance >= maxLocal && !skip.has(a.login)
    && (login ? a.login === login : a.market && a.market.known && a.market.allowed && (!a.badge730 || a.badge730.level < 5)))
    .sort((x, y) => x.wallet.balance - y.wallet.balance).slice(0, Math.max(1, count));
  if (!list.length) return { error: `Нет подходящих аккаунтов: кошелёк ${cur} от ${r2(maxLocal)}, площадка открыта (проверена), значок ниже 5 уровня` };
  const o = { appid, names, maxLocal, grind, cur, capLocal: capRub > 0 ? capRub / rate : 0 };
  const r = runJob({ type: `Крафт значка ${appid}`, list, conc: CFG.concurrency, perProxy: 1, retry: false, worker: (acc, me) => craftWorker(acc, me, o) });
  return r.error ? r : { ok: true, msg: `Крафт на ${list.length} акк., лимит ${maxRub} ₽ на аккаунт` };
}
async function craftWorker(acc, me, o) {
  const rec = { at: Date.now(), login: acc.login, appid: o.appid, steps: [], spent: 0, bought: 0, crafted: false, drops: [], gems: 0, error: '' };
  craftLog.push(rec); if (craftLog.length > 500) craftLog.splice(0, craftLog.length - 500);
  const step = (t) => { rec.steps.push(t); me.active.set(acc.login, t); writeJson(CRAFT_FILE, craftLog); };
  step('вход');
  const s = await farm.login(acc, { dataDir: path.join(DATA, 'steam'), timeoutSec: CFG.loginTimeoutSec });
  try {
    if (s.refreshToken) acc.refreshToken = s.refreshToken;
    acc.steamid = s.steamid;
    for (let i = 0; i < 20 && !s.user.wallet; i++) await farm.sleep(500);
    const bal = () => (s.user.wallet ? s.user.wallet.balance : null), balStart = bal();
    if (balStart == null) throw new Error('баланс кошелька не получен');
    rec.balStart = balStart;
    noteBalance(acc, balStart);
    const curId = WCUR[o.cur][0], budget = Math.round(o.maxLocal * 100);
    const again = async (fn, n = 3) => { for (let i = 0; ; i++) { try { return await fn(); } catch (e) { if (i >= n - 1 || !/timeout|ECONN|socket|HTTP 5/i.test(String(e.message))) throw e; await farm.sleep(4000); } } };
    step('инвентарь');
    const items = await again(() => ops.getCommunityItems(s, acc));
    const have = new Set(items.filter((i) => i.cls === 2 && !i.foil && i.appid === o.appid).map((i) => i.hash)), need = o.names.filter((h) => !have.has(h));
    const caps = {}; let total = 0;
    for (const h of need) {            // потолок цены: середина настоящих продаж за 3 дня плюс треть
      if (o.capLocal > 0) { caps[h] = Math.round(o.capLocal * 100); total += caps[h]; continue; }      // потолок цены задан вручную — историю не спрашиваем
      step('цена ' + h);
      const ph = await ops.priceHistory(s, acc, 753, h, 3);
      if (!ph || !(ph.median > 0)) throw new Error('цена не получена: ' + h);
      caps[h] = Math.ceil(ph.median * 100 * 1.35) + 1; total += caps[h];
      await farm.sleep(1500);
    }
    const manual = o.capLocal > 0;      // потолок задан вручную: он с запасом, поэтому лимит аккаунта сверяем по ходу покупок, а не по сумме потолков
    if (!manual && total > budget) throw new Error(`карточки стоят до ${total / 100}, лимит на аккаунт ${budget / 100}`);
    if (!manual && total > Math.round(balStart * 100)) throw new Error('на кошельке не хватает');
    for (const h of need) {
      if (manual) {
        let now = balStart; try { const v = await bal(); if (v != null && isFinite(v)) now = v; } catch { /* остаёмся на прежнем балансе */ }
        const spent = Math.max(0, Math.round((balStart - now) * 100)), room = Math.min(budget - spent, Math.round(now * 100));
        caps[h] = Math.min(caps[h], room);
        if (caps[h] < 100) throw new Error(`лимит аккаунта исчерпан: потрачено ${spent / 100} из ${budget / 100}`);
      }
      step(`покупаю ${h}, не дороже ${caps[h] / 100}`);
      const b = await ops.buyCommodity(s, acc, h, caps[h], curId, { onState: (t) => me.active.set(acc.login, t), getBalance: bal });
      if (!b.bought) {        // последняя проверка — сам инвентарь
        await farm.sleep(4000);
        const now = await again(() => ops.getCommunityItems(s, acc));
        if (!now.some((i) => i.cls === 2 && !i.foil && i.hash === h)) throw new Error(`не куплена ${h}: ${b.note}`);
      }
      rec.bought++; writeJson(CRAFT_FILE, craftLog);
      await farm.sleep(2000);
    }
    step('крафт'); await farm.sleep(5000);
    const c = await ops.craftBadge(s, acc, o.appid);
    rec.crafted = true; rec.drops = c.items; acc.badge730 = { level: c.level || ((acc.badge730 && acc.badge730.level) || 0) + 1, at: Date.now() };
    if (o.grind) {
      step('самоцветы'); await farm.sleep(5000);
      const old = new Set(items.map((i) => i.assetid)), fresh = (await again(() => ops.getCommunityItems(s, acc))).filter((i) => !old.has(i.assetid));
      rec.got = fresh.map((i) => i.name);
      for (const it of fresh.filter((i) => i.appid === o.appid && (i.cls === 3 || i.cls === 4))) { rec.gems += await ops.grindIntoGems(s, acc, it); await farm.sleep(1500); }
    }
    await farm.sleep(3000);
    const end = bal(); rec.spent = end != null ? r2(balStart - end) : null;
    if (end != null) { acc.wallet.balance = end; addLedger(acc, -(rec.spent || 0), end, 'buy', `карточки для значка ${o.appid}`); }
    step('готово');
    return true;
  } catch (e) {
    rec.error = String(e.message || e);
    const end = s.user.wallet ? s.user.wallet.balance : null; if (end != null && acc.wallet) { rec.spent = rec.balStart != null ? r2(rec.balStart - end) : null; acc.wallet.balance = end; }
    step('ошибка: ' + rec.error); throw e;
  } finally { farm.closeSession(s); writeJson(CRAFT_FILE, craftLog); save(); }
}
/**
 * Проба передачи: отправить предметы, выпавшие при последнем крафте, с того аккаунта на другой свой аккаунт и принять обмен.
 * Показывает, можно ли передавать и продавать их сразу после крафта.
 */
async function transferProbe(fromLogin, toLogin) {
  const rec = [...craftLog].reverse().find((c) => c.crafted && (!fromLogin || c.login === fromLogin));
  const from = accounts.find((a) => a.login === (fromLogin || (rec && rec.login)));
  if (!from) return { error: 'нет аккаунта с крафтом' };
  const busy = job && !job.finishedAt && job.active ? job.active : new Map();
  const to = toLogin ? accounts.find((a) => a.login === toLogin)
    : accounts.find((a) => a !== from && a.status === 'ok' && a.shared_secret && a.identity_secret && !a.limited && a.market && a.market.known && a.market.allowed && !busy.has(a.login) && !inRunningTest().has(a.login));
  if (!to) return { error: 'нет свободного принимающего аккаунта' };
  const out = { steps: [], items: [] }, step = (t) => { out.steps.push(t); };
  const open = async (acc) => { const s = await farm.login(acc, { dataDir: path.join(DATA, 'steam'), timeoutSec: CFG.loginTimeoutSec }); if (s.refreshToken) acc.refreshToken = s.refreshToken; acc.steamid = s.steamid; return s; };
  const again = async (fn, n = 3) => { for (let i = 0; ; i++) { try { return await fn(); } catch (e) { if (i >= n - 1 || !/timeout|ECONN|socket|HTTP 5/i.test(String(e.message))) throw e; await farm.sleep(4000); } } };
  let sf = null, st = null;
  try {
    step('вход отправителя'); sf = await open(from);
    const names = new Set([...(rec ? rec.drops || [] : []), ...(rec ? rec.got || [] : [])]);
    const inv = await again(() => ops.getCommunityItems(sf, from));
    const mine = inv.filter((i) => names.has(i.name) || (i.appid === 730 && (i.cls === 3 || i.cls === 4)) || i.cls === 7);
    out.items = mine.map((i) => ({ name: i.name, kind: { 2: 'карточка', 3: 'фон', 4: 'смайлик', 7: 'самоцветы' }[i.cls] || 'тип ' + i.cls, tradable: i.tradable, marketable: i.marketable, hold: i.hold }));
    const send = mine.filter((i) => i.tradable);
    if (!send.length) { step('передаваемых предметов нет'); return out; }
    step('вход получателя'); st = await open(to);
    const url = await again(() => ops.ownTradeUrl(st, to));
    if (!url) throw new Error('ссылка на обмен получателя не прочиталась');
    step(`отправляю обмен: ${send.length} предм.`);
    const o = await ops.sendItems(sf, from, url, send);
    out.offer = { needConf: o.needConf, confirmed: o.confirmed };
    step('принимаю обмен'); await farm.sleep(4000);
    await again(() => ops.acceptOffer(st, to, o.offer, sf.steamid));
    await farm.sleep(5000);
    const got = await again(() => ops.getCommunityItems(st, to));
    out.received = send.filter((i) => got.some((g) => g.name === i.name)).length + ' из ' + send.length;
    step('готово');
  } catch (e) { out.error = String(e.message || e); step('ошибка: ' + out.error); }
  finally { if (sf) farm.closeSession(sf); if (st) farm.closeSession(st); save(); }
  log(`Проба передачи ${from.login} → ${to.login}: ${out.items.map((i) => `${i.name} (${i.kind}; передать ${i.tradable ? 'можно' : 'нельзя'}, продать ${i.marketable ? 'можно' : 'нельзя'})`).join('; ') || 'предметов нет'}; ${out.error ? 'ошибка: ' + out.error : 'получено ' + (out.received || '—')}`);
  return out;
}
/**
 * Лёгкая проверка площадки на аккаунтах с деньгами: вход → страница площадки (в ней отметка о доступе) → уровень значка CS2.
 * Идёт медленно: мало аккаунтов сразу и по одному на прокси, чтобы не упираться в лимит запросов Steam.
 */
function startMarketCheck({ minRub = 11, limit = 0, conc = 60, recheck = false } = {}) {
  const balRub = (a) => (a.wallet && a.wallet.balance > 0 ? toRub(a.wallet.balance, a.wallet.currency) || 0 : 0);
  let list = accounts.filter((a) => a.shared_secret && !a.limited && a.status === 'ok' && balRub(a) >= minRub && (recheck || !(a.market && a.market.known && Date.now() - a.market.at < 24 * 3600e3)))
    .sort((x, y) => balRub(y) - balRub(x));
  if (limit > 0) { const step = Math.max(1, Math.floor(list.length / limit)); list = list.filter((_, i) => i % step === 0).slice(0, limit); }
  const mGate = { until: 0, hits: 0 };
  return runJob({ type: 'Проверка площадки', list, conc: Math.max(1, Math.min(300, conc)), perProxy: 1, retry: false, worker: async (acc, me) => {
    const fullLogin = async () => { me.active.set(acc.login, 'вход'); const x = await farm.login(acc, { dataDir: path.join(DATA, 'steam'), timeoutSec: CFG.loginTimeoutSec }); if (x.refreshToken) acc.refreshToken = x.refreshToken; acc.steamid = x.steamid; if (x.user.wallet) noteBalance(acc, x.user.wallet.balance); return x; };
    let s = farm.savedWeb(acc) || await fullLogin();      // свежая сохранённая веб-сессия — без входа: вход стоит 20–27 КБ трафика
    if (s.saved) mGate.saved = (mGate.saved || 0) + 1;
    try {
      while (Date.now() < mGate.until && !me.stop) { me.active.set(acc.login, 'Steam просит притормозить — жду'); await farm.sleep(3000); }
      if (me.stop) return true;
      // Порядок важен для трафика: сначала страница значка (открывает соединение), затем площадка по тому же соединению — новое соединение стоит около 8 КБ.
      // Уровень значка, известный меньше недели, не перечитываем.
      if (!(acc.badge730 && Date.now() - acc.badge730.at < 7 * 24 * 3600e3)) { me.active.set(acc.login, 'значок CS2'); try { const lv = await ops.badgeLevel(s, acc, 730); if (lv != null) acc.badge730 = { level: lv, at: Date.now() }; } catch { /* */ } }
      me.active.set(acc.login, 'площадка');
      acc.market = await ops.marketAccess(s, acc);
      if (s.saved && !acc.market.known && /^HTTP (200|30\d|401|403)/.test(acc.market.note || '')) {      // сохранённая сессия протухла — входим по-настоящему и спрашиваем ещё раз
        delete acc.web; s = await fullLogin(); acc.market = await ops.marketAccess(s, acc);
      }
      if (!acc.market.known && /HTTP 429/.test(acc.market.note || '')) {      // Steam ограничил частоту: все ждут, пауза растёт; если не отпускает — задание останавливается, а не жжёт трафик
        mGate.hits++; mGate.until = Date.now() + Math.min(600, 60 * mGate.hits) * 1000;
        if (mGate.hits >= 8) { me.stop = true; log('Проверка площадки: Steam восемь раз подряд ответил 429 — останавливаюсь, продолжить можно позже'); }
      } else if (acc.market.known) mGate.hits = 0;
      if (!acc.market.known) throw new Error('площадка: ' + acc.market.note);
      return true;
    } finally { farm.closeSession(s); }
  } });
}
/** проба самоцветов: перевести в самоцветы фон и смайлик, оставшиеся после последнего крафта (или на указанном аккаунте). Необратимо, но только для этих предметов. */
async function grindProbe(login, appid = 730) {
  const rec = [...craftLog].reverse().find((c) => c.crafted && (!login || c.login === login));
  const acc = accounts.find((a) => a.login === (login || (rec && rec.login)));
  if (!acc) return { error: 'нет аккаунта с крафтом' };
  const out = { items: [], gems: 0 };
  const s = await farm.login(acc, { dataDir: path.join(DATA, 'steam'), timeoutSec: CFG.loginTimeoutSec });
  try {
    if (s.refreshToken) acc.refreshToken = s.refreshToken;
    let inv = null; for (let i = 0; i < 3 && !inv; i++) { try { inv = await ops.getCommunityItems(s, acc); } catch (e) { out.invError = String(e.message || e); await farm.sleep(4000); } }
    if (!inv) return out;
    for (const it of inv.filter((i) => i.appid === appid && (i.cls === 3 || i.cls === 4))) {
      const r = { name: it.name };
      for (let i = 0; i < 3; i++) { try { r.gems = await ops.grindIntoGems(s, acc, it); delete r.error; break; } catch (e) { r.error = String(e.message || e); if (!/HTTP 0|timeout|HTTP 5/i.test(r.error)) break; await farm.sleep(4000); } }
      if (r.gems) { out.gems += r.gems; if (rec) rec.gems = (rec.gems || 0) + r.gems; }
      out.items.push(r); await farm.sleep(1500);
    }
    await farm.sleep(3000);
    try { out.gemsInInventory = (await ops.getCommunityItems(s, acc)).filter((i) => i.cls === 7).map((i) => ({ name: i.name, amount: i.amount, tradable: i.tradable, hold: i.hold })); } catch { /* */ }
  } finally { farm.closeSession(s); writeJson(CRAFT_FILE, craftLog); }
  log(`Проба самоцветов ${acc.login}: ${out.items.map((i) => `${i.name} — ${i.gems ? i.gems + ' самоцв.' : i.error}`).join('; ') || 'фонов и смайликов нет'}`);
  return out;
}
/**
 * Проба «бесплатного»: на одном аккаунте взять бесплатные лицензии, при желании запустить игру и поздороваться с её сервером предметов (как это делает клиент игры),
 * потом показать, что появилось в инвентаре игры и что Steam пишет про карточки. Денег не тратит.
 */
async function freeProbe(login, { licenses = [], play = 0, gc = false, minutes = 2, inv = null, cards = [], consume = false } = {}) {
  const acc = login ? accounts.find((a) => a.login === login) : accounts.find((a) => a.status === 'ok' && a.maFile !== false && !isBadProxy(a.proxyBase || a.proxy) && a.market && a.market.known && a.market.allowed);
  if (!acc) return { error: 'нет подходящего аккаунта' };
  if (job && !job.finishedAt) return { error: 'идёт задание' };
  const s = await farm.login(acc, { dataDir: path.join(DATA, 'steam'), timeoutSec: CFG.loginTimeoutSec });
  const out = { limited: !!acc.limited, licenses: null, gc: [], inv: null, cards: [] };
  const readInv = async () => {
    const r = await farm.httpRequest(`https://steamcommunity.com/inventory/${s.steamid}/${inv[0]}/${inv[1]}?l=english&count=200`, { cookie: s.cookie, proxy: acc.proxy });
    if (r.status !== 200) return { status: r.status, body: String(r.body || '').slice(0, 80) };
    const j = JSON.parse(r.body || 'null') || {};
    return { total: (j.assets || []).length, items: (j.descriptions || []).slice(0, 15).map((d) => ({ name: d.name, type: d.type, tradable: d.tradable, marketable: d.marketable, notes: (d.descriptions || []).map((x) => String(x.value || '').replace(/<[^>]+>/g, ' ')).filter((v) => /trad|market|gift|not usable|restricted/i.test(v)).join(' | ').slice(0, 200) })) };
  };
  try {
    if (s.refreshToken) acc.refreshToken = s.refreshToken;
    if (inv) { try { out.invBefore = await readInv(); } catch (e) { out.invBefore = { error: String(e.message || e) }; } }
    if (licenses.length) {
      try { const r = await s.user.requestFreeLicense(licenses); out.licenses = { packages: r.grantedPackageIds || [], apps: r.grantedAppIds || [] }; }
      catch (e) { out.licenses = { error: farm.eres(e) }; }
      await farm.sleep(3000);
    }
    if (play) {
      const onGc = (appid, type, payload) => { if (appid === play && out.gc.length < 12) out.gc.push({ type, bytes: payload ? payload.length : 0 }); };
      s.user.on('receivedFromGC', onGc);
      s.user.gamesPlayed([play]);
      await farm.sleep(6000);
      const end = Date.now() + Math.max(1, Math.min(20, minutes)) * 60000;
      while (Date.now() < end) {
        if (gc && !out.gc.some((m) => m.type === 4004)) { try { s.user.sendToGC(play, 4006, {}, Buffer.alloc(0)); } catch (e) { out.gcError = String(e.message || e); } }      // 4006 — приветствие клиента, 4004 — ответ сервера предметов
        await farm.sleep(10000);
      }
      if (consume) { try { out.consume = await ops.consumePlaytime(s, play); } catch (e) { out.consume = { error: String(e.message || e) }; } }
      s.user.gamesPlayed([]); s.user.removeListener('receivedFromGC', onGc);
      await farm.sleep(5000);
    }
    if (inv) { try { out.inv = await readInv(); } catch (e) { out.inv = { error: String(e.message || e) }; } }
    for (const id of cards) {
      try {
        const r = await ops.profileRequest(s, acc, `gamecards/${id}/?l=english`, {});
        const m = /progress_info_bold[^>]*>([^<]*)</.exec(r.body), h = /card_drop_info_header[^>]*>([^<]*)</.exec(r.body), b = /card_drop_info_body[^>]*>([\s\S]{0,400}?)<\/div>/.exec(r.body);
        out.cards.push({ appid: id, status: r.status, info: [m && m[1], h && h[1], b && b[1].replace(/<[^>]+>/g, ' ')].filter(Boolean).map((x) => x.replace(/\s+/g, ' ').trim()).join(' | ').slice(0, 400) || 'текста о карточках нет', cardsOnPage: (r.body.match(/badge_card_set_card/g) || []).length });
      } catch (e) { out.cards.push({ appid: id, error: String(e.message || e) }); }
      await farm.sleep(1500);
    }
  } finally { farm.closeSession(s); }
  log('Проба бесплатного: ' + JSON.stringify(out).slice(0, 700));
  return out;
}
/**
 * Массовое «забрать бесплатное»: на каждом аккаунте взять бесплатные лицензии, при необходимости «зайти в игру» на несколько минут,
 * поздороваться с её сервером предметов (так выдаются подарки за вход) и забрать предметы за наигранное время через инвентарь Steam.
 * Денег не тратит, ничего не продаёт и не передаёт. Итог по каждому аккаунту — в data/claim.json и в сводке.
 */
const CLAIM_FILE = path.join(DATA, 'claim.json');
let claimLog = readJson(CLAIM_FILE, []);      // [{at, name, login, licenses, welcome, items, error}]
function startClaim({ licenses = [], play = 0, gc = false, consume = false, minutes = 2, limit = 0, minRub = 0, conc = 100, name = '' } = {}) {
  if (!licenses.length && !play) return { error: 'не задано ни лицензий, ни игры' };
  const balRub = (a) => (a.wallet && a.wallet.balance > 0 ? toRub(a.wallet.balance, a.wallet.currency) || 0 : 0);
  let list = accounts.filter((a) => a.shared_secret && a.status === 'ok' && balRub(a) >= minRub).sort((x, y) => balRub(y) - balRub(x));
  if (limit > 0) list = list.slice(0, limit);
  const label = name || (play ? 'игра ' + play : 'лицензии ' + licenses.join(','));
  const mins = Math.max(0, Math.min(180, minutes));
  const r = runJob({ type: 'Забрать бесплатное: ' + label, list, conc: Math.max(1, Math.min(400, conc)), perProxy: 1, retry: false, worker: async (acc, me) => {
    const rec = { at: Date.now(), name: label, login: acc.login, licenses: null, welcome: false, items: [], error: '' };
    me.active.set(acc.login, 'вход');
    const s = await farm.login(acc, { dataDir: path.join(DATA, 'steam'), timeoutSec: CFG.loginTimeoutSec });
    try {
      if (s.refreshToken) acc.refreshToken = s.refreshToken;
      acc.steamid = s.steamid;
      if (licenses.length) {
        me.active.set(acc.login, 'лицензии');
        try { const g = await s.user.requestFreeLicense(licenses); rec.licenses = (g.grantedAppIds || []).length + (g.grantedPackageIds || []).length; } catch (e) { rec.licenses = 0; rec.error = 'лицензия: ' + farm.eres(e); }
        await farm.sleep(2000);
      }
      if (play) {
        const onGc = (appid, type) => { if (appid === play && type === 4004) rec.welcome = true; };
        s.user.on('receivedFromGC', onGc);
        s.user.gamesPlayed([play]);
        const end = Date.now() + mins * 60000 + 8000;
        while (Date.now() < end && !me.stop) {
          me.active.set(acc.login, `в игре, осталось ${Math.max(0, Math.ceil((end - Date.now()) / 60000))} мин`);
          if (gc && !rec.welcome) { try { s.user.sendToGC(play, 4006, {}, Buffer.alloc(0)); } catch { /* */ } }
          await farm.sleep(gc && !rec.welcome ? 8000 : 20000);
          if (gc && rec.welcome && !consume && !mins) break;
        }
        if (consume) { me.active.set(acc.login, 'забираю предметы'); try { const c = await ops.consumePlaytime(s, play); rec.items = c.granted.map((i) => i.name || i.itemdefid); if (c.errors.length && !rec.items.length) rec.error = 'предметы: ' + c.errors[0]; } catch (e) { rec.error = 'предметы: ' + String(e.message || e).slice(0, 80); } }
        s.user.gamesPlayed([]); s.user.removeListener('receivedFromGC', onGc);
        await farm.sleep(1500);
      }
    } finally { farm.closeSession(s); claimLog.push(rec); if (claimLog.length > 30000) claimLog.splice(0, claimLog.length - 30000); if (claimLog.length % 25 === 0) writeJson(CLAIM_FILE, claimLog); }
    if (rec.error && !rec.items.length && !rec.welcome && !rec.licenses) throw new Error(rec.error);
    return true;
  } });
  if (r.error) return r;
  const fin = setInterval(() => { if (!job || job.finishedAt) { clearInterval(fin); writeJson(CLAIM_FILE, claimLog); } }, 2000);
  return { ok: true, msg: `Забрать бесплатное (${label}): ${list.length} акк.` };
}
function claimSummary() {
  const by = {};
  for (const c of claimLog) { const k = c.name; const b = by[k] || (by[k] = { n: 0, lic: 0, welcome: 0, withItems: 0, items: {}, err: {}, last: 0 }); b.n++; if (c.licenses) b.lic++; if (c.welcome) b.welcome++; if (c.items.length) b.withItems++; for (const i of c.items) b.items[i] = (b.items[i] || 0) + 1; if (c.error) b.err[c.error.slice(0, 50)] = (b.err[c.error.slice(0, 50)] || 0) + 1; b.last = Math.max(b.last, c.at); }
  return by;
}
/** наборы из базы со свежими ценами радара: что даст каждый набор, если карточки сдать ботам или продать; сколько аккаунтов уже владеют играми */
function packsPlan() {
  const d = marketData().d, packs = ((d && d.deals && d.deals.packs) || []).filter((p) => p.appids && p.price > 0);
  const known = accounts.filter((a) => a.status === 'ok' && a.apps);
  return { accountsKnown: known.length, packs: packs.map((p) => {
    const games = (p.appids || []).map(Number).filter((id) => cardNames[id] && cardNames[id].length).map((id) => {
      const list = cardNames[id].filter((h) => h && !/\(Foil\)/i.test(h) && !/^\d+-:/.test(h)), size = list.length, drops = Math.ceil(size / 2);
      const days = Object.keys(watch.days).sort().slice(-4).reverse(); let v = null;
      for (const h of list) { for (const dd of days) { const x = watch.days[dd]['753|' + h]; if (x && x[0] > 0) { v = x; break; } } if (v) break; }
      return { appid: id, size, drops, price: v ? v[0] : null, bid: v ? v[1] : null, lots: v ? v[2] : null, have: known.filter((a) => a.apps.includes(id)).length };
    });
    const priced = games.filter((g) => g.price != null);
    return { id: p.id, name: p.name, rub: p.price, disc: p.disc, ends: p.ends || 0, regions: Object.fromEntries(Object.entries(p.regions || {}).map(([c, r]) => [c, r && r.local])),
      games, cards: games.reduce((n, g) => n + g.drops, 0), sets: r2(games.reduce((n, g) => n + g.drops / g.size, 0)), market: r2(priced.reduce((n, g) => n + g.drops * g.price / 1.15, 0)), unpriced: games.length - priced.length };
  }) };
}
// ---------- общий вход для хаба и разведчиков ----------
// Раньше каждая операция с хабом входила в аккаунт заново — десятки входов в час, а две операции сразу выбивали друг друга.
// Теперь вход один: операции встают в очередь и пользуются одной сессией; через три минуты простоя она закрывается.
const SESS = new Map();
async function sessOpen(acc) {
  let e = SESS.get(acc.login);
  if (!e) { e = { s: null, at: 0, lock: Promise.resolve(), idle: null }; SESS.set(acc.login, e); }
  let release; const prev = e.lock; e.lock = new Promise((r) => { release = r; });
  await prev;
  clearTimeout(e.idle);
  try {
    if (!(e.s && e.s.user && e.s.user.steamID && Date.now() - e.at < 15 * 60000)) {
      if (e.s) { try { farm.closeSession(e.s); } catch { /* */ } e.s = null; }
      e.s = await farm.login(acc, { dataDir: path.join(DATA, 'steam'), timeoutSec: CFG.loginTimeoutSec }); e.at = Date.now();
    }
  } catch (err) { e.s = null; release(); throw err; }
  try { e.s.user.chat.removeAllListeners('friendMessage'); } catch { /* */ }
  e.s._release = release; e.s._login = acc.login;
  return e.s;
}
function sessClose(s) {
  if (!s) return;
  if (!s._login) { farm.closeSession(s); return; }
  const e = SESS.get(s._login), rel = s._release; s._release = null;
  if (e) e.idle = setTimeout(() => { if (e.s === s && !s._release) { try { farm.closeSession(s); } catch { /* */ } e.s = null; } }, 3 * 60000);
  if (rel) rel();
}
// ---------- хабы и продажа наборов ботам ----------
// Хаб — свой аккаунт, на который обменами сводятся карточки с фермы. На хабе они складываются в полные наборы,
// наборы сдаются ботам уровней за ключи TF2 (или самоцветы), остаток продаётся на площадке с одного кошелька.
const BOTS_FILE = path.join(DATA, 'bot-sales.json');
let botSales = readJson(BOTS_FILE, []);      // [{at, hub, bot, kind, keys, sets, cards, offer, chat, error}]
const CARD_BOTS = [["76561198762727197", "Candy Level Up", 9.5, 10.5], ["76561198438196830", "levelupsteam.me BOT", 9.5, 10.0], ["76561199485900942", "Steam profile Level Up bot", 9.5, 10.0], ["76561198599648473", "lvlupbot.com - verylow #2", 9.5, 10.0], ["76561198405881328", "Luna - Very low", 9.5, 10.0], ["76561198400217484", "PABLO (Cheapest) Level Up", 9.4, 10.0], ["76561199487356453", "Fancy's Cheapest: Level up", 9.3, 10.0], ["76561199466773881", "grizzly level service", 9.3, 9.8], ["76561199519614420", "lvlupbot", 9.0, 10.0], ["76561198599778549", "lvlupbot.com - verylow", 9.0, 9.5], ["76561198716034448", "Rose Level Up", 9.0, 10.0], ["76561198416796725", "Gamezalevelup.com - Very Low", 9.0, 9.5], ["76561199028630452", "NW LevelBot 24/7", 9.0, 10.0], ["76561199135867159", "Disco Lite Level Up", 8.5, 10.0], ["76561199472542478", "Fancy Cheapest 2: Level up", 8.2, 9.5], ["76561199377951147", "lvlupbot.com - mid", 8.0, 8.5], ["76561199841739016", "[LION] VeryLow Level Up #2", 7.5, 8.5], ["76561199044302424", "Maya Mid level up", 7.5, 8.5], ["76561198399550749", "PABLO (Low) Level Up", 7.0, 8.0], ["76561199842121474", "[LION] VeryLow Level Up #1", 7.0, 8.0], ["76561199626698859", "Duobot.com - Overstock", 7.0, 8.0], ["76561199053605589", "Navid Low Level Up Bot", 7.0, 8.5], ["76561198602524182", "lvlupbot.com - veryhigh", 7.0, 7.5], ["76561198378700672", "SH (VeryLow) Level Up", 7.0, 8.0], ["76561199744740941", "grizzlylevels.com-bot 2", 7.0, 9.0], ["76561198413616068", "Sphinx | steamlevelforge.com", 6.6, 6.9], ["76561198357117142", "N!vq's Leveling (Low)", 6.5, 8.0], ["76561198764100852", "lvlupbot.com - ultrahigh", 6.5, 7.0], ["76561199842149973", "[LION] Low Level Up #2", 6.5, 8.0], ["76561199056005482", "Foxxie - Supreme", 6.5, 10.0], ["76561198400932631", "PABLO (Mid) Level Up", 6.0, 7.0], ["76561199136527347", "Duobot.com - VeryLow", 6.0, 7.0], ["76561198353004996", "SH (VeryLow) Level Up #2", 6.0, 7.0], ["76561199260630048", "Card Dragon (Buy/Sell)", 6.0, 7.0], ["76561199067620307", "rodotier LevelUp", 6.0, 8.0], ["76561198763093766", "lvlupbot.com - supreme", 6.0, 6.5], ["76561199842384082", "[LION] Low Level Up #1", 6.0, 8.0], ["76561198312643863", "-ARCH3R- Level Up", 6.0, 7.0], ["76561198357276960", "N!vq's Leveling (Mid)", 5.5, 7.0], ["76561199185634727", "Duobot.com - Low", 5.5, 6.5], ["76561199009188374", "nexit level up bot", 5.5, 7.0], ["76561198599077653", "lvlupbot.com - legendary", 5.5, 6.0], ["76561199861956560", "[LION] Medium Level Up #2", 5.5, 8.0], ["76561198398817968", "PABLO (High) Level Up", 5.0, 6.0], ["76561198368605227", "SH (Low) Level Up", 5.0, 6.0], ["76561199842125248", "[LION] Medium Level Up #1", 5.0, 8.0], ["76561198054044979", "Level Up Bot", 5.0, 10.0], ["76561198599827609", "lvlupbot.com - mythic", 5.0, 5.5], ["76561198331195803", "ENVOY HIGT BOT", 5.0, 8.5], ["76561198605062324", "lvlupbot.com - godlike", 4.5, 5.0], ["76561199164926339", "Duobot.com - Junior", 4.5, 5.5], ["76561199755791209", "[LION] High Level Up", 4.5, 8.0], ["76561198351092688", "SH (Junior) Level Up", 4.2, 5.2], ["76561198864468009", "Duobot.com - High", 4.0, 5.0], ["76561199842107326", "[LION] VeryHigh Level Up", 4.0, 8.0], ["76561199243254659", "Magebot (High) Level Up", 4.0, 5.0], ["76561198354981179", "Alice [BOT] LEVEL-UP RARE SETS", 3.5, 9.0], ["76561199152786475", "SH (High) Level Up", 3.5, 4.5], ["76561199136651298", "Duobot.com - VeryHigh", 3.5, 4.5], ["76561199841921752", "[LION] UltraHigh Level Up", 3.5, 8.0], ["76561199626766859", "Duobot.com - UltraHigh", 3.0, 4.0], ["76561199862112482", "[LION] ExtremeHigh Level Up", 3.0, 8.0], ["76561199845808714", "Duobot.com - Supreme", 2.5, 3.5], ["76561199406864042", "Card Supply #2", 1.0, 7.5], ["76561199485455307", "Fancy's Card Buying", 0.0, 0.0], ["76561197964608815", "Lurker | Buying Steam Cards and Sets", 0.0, 0.0], ["76561198799884281", "Eclipsebun", 0.0, 0.0]];      // [SteamID64, имя, бот продаёт наборов за ключ, бот покупает наборов за ключ] — из каталога steam.supply на 01.01.2027; 0 — скупщик россыпи, курса в каталоге нет
const SURVEY_FILE = path.join(DATA, 'bot-survey.json');
let survey = readJson(SURVEY_FILE, { at: 0, rows: [] }); survey.running = false;
const botName = (id) => (CARD_BOTS.find((b) => b[0] === String(id)) || [])[1] || LVLUP_BOTS[id] || String(id);
/**
 * Опрос ботов одним входом хаба: каждому пишем команды и записываем ответ. Ничего не отдаём и не принимаем.
 * bots — номера SteamID64; пусто — top лучших по курсу из каталога плюс скупщики россыпи.
 */
function startSurvey({ hub, bots = [], top = 15, commands = ['!sellcheck'], hubs = [], missed = false, perHub = 12 }) {
  const accs = (hubs.length ? hubs : [hub]).map((l) => accounts.find((a) => a.login === l)).filter(Boolean);
  if (!accs.length) return { error: 'нет такого хаба' };
  if (missed) bots = (survey.rows || []).filter((r) => /RateLimit|не принял|AccessDenied|Timeout/i.test(r.error || '')).map((r) => r.bot);
  if (survey.running) return { error: 'Опрос ботов уже идёт' };
  const list = bots.length ? bots.map(String).filter((x) => /^7656\d{13}$/.test(x)) : [...CARD_BOTS.filter((b) => b[3] > 0).sort((x, y) => x[3] - y[3]).slice(0, top), ...CARD_BOTS.filter((b) => !b[3])].map((b) => b[0]);
  if (!list.length) return { error: 'список ботов пуст' };
  survey.running = true; survey.startedAt = Date.now(); survey.total = list.length;
  const fresh = [];
  (async () => {
    let s = null;
    try {
     const todo = list.slice();
     for (const acc of accs) {
      if (!todo.length) break;
      if (s) { sessClose(s); s = null; }
      s = await sessOpen(acc);
      if (s.refreshToken) acc.refreshToken = s.refreshToken;
      const u = s.user, inbox = new Map();
      let invites = 0, limited = false;
      u.chat.on('friendMessage', (m) => { try { const id = String(m.steamid_friend); if (!inbox.has(id)) inbox.set(id, []); inbox.get(id).push(String(m.message_no_bbcode || m.message || '').replace(/\s+/g, ' ').slice(0, 400)); } catch { /* */ } });
      await farm.sleep(4000);
      const isFriend = (id) => u.myFriends && u.myFriends[id] === 3;
      for (const id of todo.slice()) {
        // заявок в друзья с одного хаба — не больше perHub за опрос и с шагом 20 секунд; упёрлись в лимит Steam — остальных ботов берёт следующий хаб
        if (!isFriend(id) && (limited || invites >= perHub)) continue;
        todo.splice(todo.indexOf(id), 1);
        const meta = CARD_BOTS.find((b) => b[0] === id) || [id, id, 0, 0], row = { bot: id, name: meta[1], buy: meta[3], at: Date.now(), reply: [], error: '', hub: maskLogin(acc.login) };
        try {
          if (!isFriend(id)) {
            if (invites) await farm.sleep(20000);
            invites++;
            try { await u.addFriend(id); } catch (e) { if (!/DuplicateName|already/i.test(String(e.message))) row.error = 'заявка: ' + farm.eres(e); }
            for (let i = 0; i < 12 && !isFriend(id); i++) await farm.sleep(2000);
            if (/RateLimit/i.test(row.error)) { limited = true; todo.push(id); continue; }
            if (!isFriend(id)) throw new Error(row.error || 'не принял заявку в друзья');
            row.error = '';
          }
          inbox.set(id, []);
          for (const c of commands.slice(0, 4)) { await u.chat.sendFriendMessage(id, String(c)); await farm.sleep(6000); }
          await farm.sleep(3000);
          row.reply = (inbox.get(id) || []).filter((x) => !/Processing your request|please hold|Welcome to/i.test(x)).slice(-5);
          const txt = row.reply.join(' ');
          row.no = !row.reply.length || /not enough|don't have|do not have|no sets|cannot|can't|unfortunately/i.test(txt);
          const k = /(\d+)\s*(?:TF2?\s*)?keys?/i.exec(txt), n = /(\d+)\s*(?:card\s*)?sets?/i.exec(txt);
          row.keys = !row.no && k ? Number(k[1]) : 0; row.sets = !row.no && n ? Number(n[1]) : 0;
        } catch (e) { row.error = String(e.message || e).slice(0, 120); }
        fresh.push(row); survey.rows = [...fresh, ...survey.rows.filter((r) => !fresh.some((f) => f.bot === r.bot))].slice(0, 120); survey.done = fresh.length; writeJson(SURVEY_FILE, { at: Date.now(), rows: survey.rows });
        await farm.sleep(2500);
      }
     }
     for (const id of todo) { const meta = CARD_BOTS.find((b) => b[0] === id) || [id, id, 0, 0]; fresh.push({ bot: id, name: meta[1], buy: meta[3], at: Date.now(), reply: [], error: 'RateLimit: хабов не хватило, в следующий опрос' }); }
     survey.rows = [...fresh, ...survey.rows.filter((r) => !fresh.some((f) => f.bot === r.bot))].slice(0, 120); writeJson(SURVEY_FILE, { at: Date.now(), rows: survey.rows });
    } catch (e) { survey.note = String(e.message || e).slice(0, 160); }
    finally { if (s) sessClose(s); survey.running = false; survey.at = Date.now(); log(`Опрос ботов: спрошено ${fresh.length}, готовы взять ${fresh.filter((r) => r.keys > 0 || (r.reply.length && !r.no)).length}`); }
  })();
  return { ok: true, bots: list.length };
}
/** таблица опроса для главной страницы */
function surveyBlock() {
  const rows = (survey.rows || []).slice().sort((a, b) => (a.no || a.error ? 1 : 0) - (b.no || b.error ? 1 : 0) || (a.buy || 99) - (b.buy || 99)).slice(0, 40);
  const when = (t) => new Date(t).toLocaleString('ru-RU', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
  const head = `<h4 style="margin:16px 0 6px">Опрос ботов ${survey.running ? badge(`идёт: ${nf(survey.done || 0)} из ${nf(survey.total || 0)}`, 'warn') : survey.at ? `<span class="mut">· ${when(survey.at)}</span>` : ''}</h4>`;
  if (!rows.length) return head + '<p class="mut" style="margin:0">Ещё не спрашивали. Опрос пишет каждому боту команду проверки и записывает ответ; карточки при этом никуда не уходят.</p>';
  return head + `<div class="wrap"><table><thead><tr><th>Бот</th><th class="num">Наборов за ключ по каталогу</th><th class="num">Набор, ₽</th><th>Ответ на наш инвентарь</th><th>Когда</th></tr></thead><tbody>
${rows.map((r) => `<tr><td>${esc(r.name)}</td><td class="num">${r.buy ? nf(r.buy, 1) : '—'}</td><td class="num">${r.buy ? nf(exitState.keyOut / r.buy, 1) : '—'}</td><td>${r.error ? `<span class="warn">${esc(r.error)}</span>` : r.no ? `<span class="mut">${esc((r.reply[0] || 'не ответил').slice(0, 110))}</span>` : `${badge(r.keys ? `берёт на ${r.keys} кл.` : 'ответил', 'ok')} ${esc(r.reply.join(' · ').slice(0, 160))}`}</td><td class="mut">${when(r.at)}</td></tr>`).join('')}</tbody></table></div>`;
}
const EXIT_FILE = path.join(DATA, 'exit.json');
let exitState = readJson(EXIT_FILE, { hub: '', info: null, rates: {}, keyOut: 134, ticketIn: 64 });      // хаб, что на нём лежит, последние курсы ботов, цена ключа и билета у скупщика
const saveExit = () => writeJson(EXIT_FILE, exitState);
/** все хабы: главный (на нём продавец) и дополнительные — чтобы заявки ботам и обмены не шли с одного аккаунта */
const hubList = () => [...new Set([exitState.hub, ...(exitState.hubs || [])].filter((l) => l && accounts.some((a) => a.login === l)))];
const isHub = (login) => hubList().includes(login);
/** на какой хаб слать карточки набора: одна игра всегда на один хаб, чтобы наборы не дробились */
const hubFor = (appids) => { const hs = hubList().map((l) => accounts.find((a) => a.login === l)).filter((a) => a && a.tradeUrl); if (!hs.length) return null; const k = Math.min(...(appids || []).map(Number).filter(Boolean), 1e12); return hs[(k === 1e12 ? 0 : k) % hs.length]; };
const LVLUP_BOTS = { '76561199377951147': 'lvlupbot mid', '76561198605167850': 'lvlupbot high', '76561198174138858': 'lvlupbot low' };
let planCache = null, planAt = 0;
const packsPlanCached = () => { if (!planCache || Date.now() - planAt > 10 * 60000) { planCache = packsPlan(); planAt = Date.now(); } return planCache; };
/** блок главной страницы: хаб, курс ботов, что купить на один билет */
function exitBlock() {
  const e = exitState, rate = Object.entries(e.rates || {}).sort((a, b) => b[1].at - a[1].at)[0], r = rate ? rate[1] : null, key = radarPrice('Mann Co. Supply Crate Key', 440), ticket = radarPrice('Tour of Duty Ticket', 440) || null;
  const setOut = r && r.setsPerKey ? e.keyOut / r.setsPerKey : null, when = (t) => new Date(t).toLocaleString('ru-RU', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
  const plan = packsPlanCached(), rows = plan.packs.filter((p) => p.sets > 0 && p.rub <= 80).map((p) => ({ ...p, have: Math.max(0, ...p.games.map((g) => g.have)), out: setOut ? r2(p.sets * setOut) : null }))
    .sort((a, b) => b.sets / b.rub - a.sets / a.rub).slice(0, 8);
  const sales = botSales.filter((x) => x.kind === 'sell').slice(-5).reverse();
  return `<a id="exit"></a><div class="panel"><div class="head"><h3 style="margin:0">Выход: хаб и боты</h3><span>${e.hub ? badge('хаб выбран', 'ok') : badge('хаб не выбран', 'warn')}</span></div>
<p class="sub" style="margin:8px 0 0">Карточки собираются обменами на хаб, полные наборы сдаются ботам за ключи TF2, ключи уходят скупщику. Кошелёк аккаунта при этом не нужен, поэтому валюта не важна.</p>
${convBlock()}
<div class="cards">${card(e.info ? nf(e.info.sets) : '—', e.info ? `полных наборов на хабе · карточек ${nf(e.info.tradable)} · ${when(e.info.at)}` : 'хаб ещё не читали')}${card(r ? nf(r.setsPerKey, 1) : '—', r ? `наборов за ключ у бота · ${r.gemsPerSet ? nf(r.gemsPerSet) + ' самоцветов за набор · ' : ''}${when(r.at)}` : 'курс бота не спрашивали')}${card(nf(e.keyOut) + ' ₽', `ключ у скупщика${key ? ` · в Steam ${nf(key, 2)} ₽` : ''}`)}${card(setOut ? nf(setOut, 1) + ' ₽' : '—', 'один набор настоящими деньгами')}</div>
<p class="mut" style="margin:10px 0 0">Хабов: ${hubList().length}. ${hubList().map((l) => { const i = (e.hubInfo || {})[l] || (l === e.hub ? e.info : null) || {}; return `${esc(maskLogin(l))}${l === e.hub ? ' (главный)' : ''} — карточек ${nf(i.cards || 0)}, наборов ${nf(i.sets || 0)}`; }).join(' · ')}. Карточки одной игры всегда идут на один хаб; заявки ботам делятся между хабами.</p>
<div class="form" style="margin-top:12px"><form style="margin:0" onsubmit="post('/api/hub/info',{login:'${esc(e.hub)}'});return false"><button ${e.hub ? '' : 'disabled'}>Перечитать хаб</button></form>
<form style="margin:0" onsubmit="post('/api/bot/talk',{hub:'${esc(e.hub)}',bot:'76561199377951147',commands:['!prices']});return false"><button ${e.hub ? '' : 'disabled'}>Спросить курс у бота</button></form>
<form style="margin:0" onsubmit="post('/api/bot/survey',{hub:'${esc(e.hub)}',top:15});return false"><button ${e.hub && !survey.running ? '' : 'disabled'}>Опросить 15 лучших ботов</button></form>
<form style="margin:0" onsubmit="return ask('Собрать карточки купленных наборов на хаб? Обмены необратимы.',()=>post('/api/hub/collect',{login:'${esc(e.hub)}',appids:[],subs:[${[...new Set(tests.filter((x) => x.kind === 'sub').map((x) => x.subid))].join(',')}]}))">${jobBtn('Собрать на хаб', '', !e.hub, 'Хаб не выбран')}</form>
<form style="margin:0" class="form" onsubmit="post('/api/exit/set',{keyOut:+this.k.value,ticketIn:+this.t.value});return false">${field('Ключ у скупщика, ₽', `<input name="k" type="number" step="1" value="${e.keyOut}" style="width:80px">`)}${field('Билет у скупщика, ₽', `<input name="t" type="number" step="1" value="${e.ticketIn}" style="width:80px">`)}<button>Сохранить</button></form></div>
${rows.length ? `<h4 style="margin:16px 0 6px">Что купить на один билет${ticket ? ` (даёт около ${nf(ticket / 1.15, 0)} ₽ на кошелёк)` : ''}</h4><div class="wrap"><table><thead><tr><th>Набор</th><th class="num">Цена</th><th class="num">Игр</th><th class="num">Наборов с аккаунта</th><th class="num">Ботам, настоящими</th><th class="num">Уже есть на аккаунтах</th></tr></thead><tbody>
${rows.map((p) => `<tr><td><a href="/deal?k=${encodeURIComponent('sub:' + p.id)}">${esc(p.name || 'набор ' + p.id)}</a></td><td class="num">${nf(p.rub)} ₽</td><td class="num">${p.games.length}</td><td class="num">${nf(p.sets, 2)}</td><td class="num">${p.out != null ? nf(p.out, 1) + ' ₽' : '—'}</td><td class="num">${nf(p.have)}</td></tr>`).join('')}</tbody></table></div>
<p class="mut" style="margin:6px 0 0">Число наборов — оценка: с игры падает половина набора. Аккаунтам, где игры уже есть, набор карточек не даст.</p>` : ''}
${sellerBlock()}
${surveyBlock()}
${sales.length ? `<h4 style="margin:16px 0 6px">Продажи ботам</h4><div class="wrap"><table><thead><tr><th>Когда</th><th>Бот</th><th class="num">Наборов</th><th class="num">Ключей</th><th class="num">Самоцветов</th><th>Итог</th></tr></thead><tbody>
${sales.map((x) => `<tr><td>${when(x.at)}</td><td>${esc(LVLUP_BOTS[x.bot] || x.bot)}</td><td class="num">${nf(x.sets)}</td><td class="num">${nf(x.keys)}</td><td class="num">${nf(x.gems || 0)}</td><td>${x.error ? `<span class="warn">${esc(x.error)}</span>` : x.accepted ? 'принято' : '—'}</td></tr>`).join('')}</tbody></table></div>` : ''}</div>`;
}
const NUK_SIZES = Object.fromEntries(Object.entries(NUK).map(([id, g]) => [id, g.cards.length]));
const hubOpts = () => ({ dataDir: path.join(DATA, 'steam'), timeoutSec: CFG.loginTimeoutSec });
/** ссылка на обмен хаба (узнаём один раз и запоминаем) и сколько на нём полных наборов */
async function hubInfo(login, opts = {}) {
  const acc = accounts.find((a) => a.login === login);
  if (!acc) return { error: 'нет такого аккаунта' };
  const s = await sessOpen(acc);
  try {
    if (s.refreshToken) acc.refreshToken = s.refreshToken;
    acc.steamid = s.steamid;
    if (!acc.tradeUrl) { const t = await ops.ownTradeUrl(s, acc); if (t) { acc.tradeUrl = `https://steamcommunity.com/tradeoffer/new/?partner=${t.partner}&token=${t.token}`; save(); } }
    const cards = (await ops.getCards(s, acc)).filter((c) => !c.foil), sets = ops.countSets(cards.filter((c) => c.tradable), NUK_SIZES);
    const pv = opts && opts.open ? await ops.openInventory(s, acc).catch((e) => ({ error: e.message })) : await ops.getPrivacy(s, acc).catch(() => null);
    const out = { login, privacy: pv, tradeUrl: acc.tradeUrl ? 'есть' : 'нет', cards: cards.length, tradable: cards.filter((c) => c.tradable).length, sets: sets.sets, byGame: sets.byGame, leftover: sets.leftover };
    if (acc.tradeUrl) {
      const info = { at: Date.now(), cards: out.cards, tradable: out.tradable, sets: out.sets, leftover: out.leftover };
      if (!exitState.hub) exitState.hub = login;
      if (exitState.hub === login) exitState.info = info;
      else if (opts.add) exitState.hubs = [...new Set([...(exitState.hubs || []), login])];
      exitState.hubInfo = { ...(exitState.hubInfo || {}), [login]: info }; saveExit();
    }
    out.role = exitState.hub === login ? 'главный' : isHub(login) ? 'дополнительный' : 'не хаб';
    return out;
  } finally { sessClose(s); }
}
// ---------- конвейер: фарм → хаб → площадка, без покупок ----------
// Включён — программа сама: после запуска (и после обновления) продолжает фарм купленных наборов; дофармивший аккаунт
// отправляет карточки на хаб; хаб принимает обмены от своих аккаунтов; продавец выставляет лишнее на площадку.
// Покупок конвейер не делает никаких.
const convCfg = () => { if (!exitState.conv) exitState.conv = { on: false, pending: 0, lastAccept: 0, accepted: 0, cards: 0 }; return exitState.conv; };
const convOn = () => !!(convCfg().on && exitState.hub);
/** хаб принимает входящие обмены — только от своих аккаунтов и только те, где от хаба ничего не уходит */
async function hubAccept() {
  const cv = convCfg(), hs = hubList().map((l) => accounts.find((a) => a.login === l)).filter(Boolean);
  if (!hs.length || sellerBusy) return { skipped: true };
  sellerBusy = true;
  const out = { offers: 0, cards: 0, foreign: 0 };
  let s = null, acc = hs[0];
  try {
   for (const h of hs) {
    acc = h; if (s) { sessClose(s); s = null; }
    s = await sessOpen(acc);
    if (s.refreshToken) acc.refreshToken = s.refreshToken;
    const own = new Set(accounts.map((a) => String(a.steamid || '')).filter(Boolean));
    for (const o of await ops.incomingOffers(s, acc)) {
      if (!own.has(o.partner64) || o.give.length) { out.foreign++; continue; }      // чужие обмены и обмены, где с хаба что-то просят, не трогаем
      try { await ops.acceptOffer(s, acc, o.id, o.partner64); out.offers++; out.cards += o.receive.length; } catch (e) { out.note = String(e.message || e).slice(0, 100); }
      await farm.sleep(800);
    }
   }
  } catch (e) { out.note = String(e.message || e).slice(0, 120); }
  finally { if (s) sessClose(s); sellerBusy = false; cv.lastAccept = Date.now(); if (!out.note) cv.pending = 0; cv.accepted += out.offers; cv.cards += out.cards; saveExit(); }
  if (out.offers) { log(`Хабы (${hs.length}): принято обменов ${out.offers}, карточек ${out.cards}`); sellerCfg().last = 0; }      // новые карточки — продавцу круг вне очереди
  else if (out.note) notify(`⚠️ Хаб не принял обмены: ${out.note}`);
  return out;
}
/** продолжить фарм купленных наборов: все аккаунты прошлых запусков, у которых ещё есть невыбитые карточки */
function convResume() {
  if (job && !job.finishedAt) return { skipped: 'идёт задание' };
  const subs = tests.filter((t) => t.kind === 'sub' && Date.now() - t.createdAt < 10 * 86400000);
  if (!subs.length) return { skipped: 'нет купленных наборов' };
  const t0 = subs[0], logins = [...new Set(subs.flatMap((t) => t.logins || []))].filter((l) => { const a = accounts.find((x) => x.login === l); return a && a.status === 'ok' && !(a.dropsLeft === 0 && a.dropsAt && Date.now() - a.dropsAt < 10 * 86400000); });
  if (!logins.length) return { skipped: 'всё выбито' };
  const item = { kind: 'sub', subid: t0.subid, name: t0.name, price: t0.price, cur: t0.cur || 'RUB', appids: [...new Set(subs.flatMap((t) => t.appids || []))], packAppids: t0.packAppids || null, more: t0.more || null, sell: 'keep', rev: 0, profit: 0 };
  const r = startTest(item, 0, logins, []);      // «быстрый» режим (несколько игр сразу) не используем: по данным ASF карточки при этом почти не падают
  if (!r.error) log(`Конвейер: фарм продолжен на ${logins.length} аккаунтах`);
  return r.error ? r : { ok: true, accounts: logins.length };
}
setTimeout(() => { if (convOn()) { const r = convResume(); if (r.ok) notify(`▶️ Программа запущена, фарм продолжен на ${r.accounts} акк.`); } }, 25000);
setInterval(() => {
  if (!convOn()) return;
  const cv = convCfg();
  if (!sellerBusy && ((cv.pending && Date.now() - cv.pending > 90000) || Date.now() - (cv.lastAccept || 0) > 30 * 60000)) hubAccept().catch(() => {});      // через полторы минуты после отправки, и раз в полчаса на всякий случай
  if (!job || job.finishedAt) { const day = new Date().toDateString(); if (cv.resumeDay !== day) { cv.resumeDay = day; cv.resumes = 0; } if (Date.now() - (cv.lastResume || 0) > 15 * 60000 && (cv.resumes || 0) < 12) { cv.lastResume = Date.now(); const r = convResume(); if (r.ok) cv.resumes = (cv.resumes || 0) + 1; } }      // задание закончилось или упало — проверяем, не осталось ли что фармить
}, 60000);
/** строка состояния конвейера для главной страницы */
function convBlock() {
  const cv = convCfg(), farming = job && !job.finishedAt ? job.total - job.done - job.fail : 0;
  return `<div class="form" style="margin-top:12px;align-items:center"><form style="margin:0" onsubmit="post('/api/conv/set',{on:${cv.on ? 'false' : 'true'}});return false"><button class="${cv.on ? '' : 'pri'}" ${exitState.hub ? '' : 'disabled'}>${cv.on ? 'Выключить конвейер' : 'Включить конвейер'}</button></form>
<span>${cv.on ? badge('конвейер включён', 'ok') : badge('конвейер выключен', 'warn')} фарм → хаб → площадка, без покупок · сейчас фармят ${nf(farming)} акк. · хаб принял ${nf(cv.accepted || 0)} обменов, ${nf(cv.cards || 0)} карточек${cv.pending ? ' · ждут приёма новые обмены' : ''}</span></div>`;
}
// ---------- браузер хаба ----------
// Выставление лотов Steam принимает из браузера и отклоняет от программы. Поэтому для одного аккаунта — хаба — программа
// открывает обычный Chrome с отдельным профилем; владелец один раз входит в нём в хаб сам, и лоты выставляются со страницы Steam
// в этом окне. Никакой подмены: это настоящий браузер с настоящим входом. Пароль и код программа в него не вводит.
const HB = { port: 9377, proc: null, ws: null, seq: 0, wait: new Map(), state: { open: false, steamid: '', at: 0, note: '' } };
function chromePath() {
  const env = process.env, c = [CFG.chromePath, path.join(env.PROGRAMFILES || 'C:\\Program Files', 'Google\\Chrome\\Application\\chrome.exe'), path.join(env['PROGRAMFILES(X86)'] || 'C:\\Program Files (x86)', 'Google\\Chrome\\Application\\chrome.exe'),
    path.join(env.LOCALAPPDATA || '', 'Google\\Chrome\\Application\\chrome.exe'), path.join(env['PROGRAMFILES(X86)'] || 'C:\\Program Files (x86)', 'Microsoft\\Edge\\Application\\msedge.exe'), '/usr/bin/google-chrome', '/usr/bin/chromium'];
  return c.find((x) => x && fs.existsSync(x)) || '';
}
async function hbTargets() { const r = await fetch(`http://127.0.0.1:${HB.port}/json`, { signal: AbortSignal.timeout(4000) }); return r.json(); }
async function hbOpen() {
  try { await hbTargets(); return { ok: true, note: 'браузер хаба уже открыт' }; } catch { /* не запущен — запускаем */ }
  const exe = chromePath();
  if (!exe) return { error: 'Chrome не найден — укажи путь в farm.config.json, поле chromePath' };
  const dir = path.join(DATA, 'chrome-hub');
  try { fs.mkdirSync(dir, { recursive: true }); } catch { /* */ }
  HB.proc = require('child_process').spawn(exe, [`--remote-debugging-port=${HB.port}`, '--remote-debugging-address=127.0.0.1', `--user-data-dir=${dir}`, '--no-first-run', '--no-default-browser-check', ...(process.env.FARM_CHROME_FLAGS ? process.env.FARM_CHROME_FLAGS.split(' ') : []), 'https://steamcommunity.com/login/home/?goto=market%2F'], { detached: true, stdio: 'ignore' });
  HB.proc.unref();
  for (let i = 0; i < 20; i++) { await farm.sleep(700); try { await hbTargets(); log('Браузер хаба открыт'); return { ok: true }; } catch { /* ещё стартует */ } }
  return { error: 'Chrome запущен, но не отвечает' };
}
async function hbSocket() {
  if (HB.ws && HB.ws.readyState === 1) return HB.ws;
  const list = await hbTargets();
  let t = list.find((x) => x.type === 'page' && /^https:\/\/steamcommunity\.com\//.test(x.url) && !/\/login/.test(x.url));
  if (!t) { const r = await fetch(`http://127.0.0.1:${HB.port}/json/new?${encodeURIComponent('https://steamcommunity.com/market/')}`, { method: 'PUT', signal: AbortSignal.timeout(6000) }); t = await r.json(); await farm.sleep(5000); }
  const ws = new WebSocket(t.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = () => rej(new Error('нет связи с браузером хаба')); setTimeout(() => rej(new Error('браузер хаба не отвечает')), 6000); });
  ws.onmessage = (ev) => { try { const m = JSON.parse(ev.data); const w = HB.wait.get(m.id); if (w) { HB.wait.delete(m.id); w(m); } } catch { /* */ } };
  ws.onclose = () => { if (HB.ws === ws) HB.ws = null; };
  HB.ws = ws;
  return ws;
}
/** выполнить выражение на странице Steam в браузере хаба и вернуть его значение */
async function hbEval(expression, timeout = 30000) {
  const ws = await hbSocket(), id = ++HB.seq;
  const m = await new Promise((res, rej) => { HB.wait.set(id, res); ws.send(JSON.stringify({ id, method: 'Runtime.evaluate', params: { expression, awaitPromise: true, returnByValue: true } })); setTimeout(() => { HB.wait.delete(id); rej(new Error('страница в браузере хаба не ответила')); }, timeout); });
  if (m.error || (m.result && m.result.exceptionDetails)) throw new Error('браузер хаба: ' + JSON.stringify(m.error || m.result.exceptionDetails.text || m.result.exceptionDetails).slice(0, 140));
  return m.result.result.value;
}
/** кто вошёл в браузере хаба: {open, steamid} — сверяем с хабом перед каждым использованием */
async function hbState() {
  const st = HB.state; st.at = Date.now(); st.note = '';
  try {
    await hbTargets(); st.open = true;
    const v = await hbEval("fetch('https://steamcommunity.com/chat/clientjstoken',{credentials:'include'}).then(r=>r.json()).then(j=>({in:!!j.logged_in,id:String(j.steamid||'')})).catch(e=>({in:false,id:'',e:String(e)}))", 15000);
    st.steamid = v && v.in ? v.id : '';
  } catch (e) { st.open = /ECONNREFUSED|fetch failed|timeout|aborted/i.test(String(e.message || e)) ? false : st.open; st.steamid = ''; st.note = String(e.message || e).slice(0, 100); }
  const hubAcc = accounts.find((a) => a.login === exitState.hub);
  st.ready = !!(st.steamid && hubAcc && String(hubAcc.steamid) === st.steamid);
  return { open: st.open, loggedIn: !!st.steamid, isHub: st.ready, note: st.note };
}
/** запрос формы со страницы Steam в браузере хаба; sessionid подставляется браузерный. Возвращает {status, body} как httpRequest */
async function hbPost(url, form) {
  if (!/^https:\/\/steamcommunity\.com\//.test(url)) throw new Error('браузер хаба ходит только на steamcommunity.com');
  const expr = `(async()=>{const f=${JSON.stringify(form)};f.sessionid=(document.cookie.match(/sessionid=([^;]+)/)||[])[1]||'';const r=await fetch(${JSON.stringify(url)},{method:'POST',credentials:'include',headers:{'Content-Type':'application/x-www-form-urlencoded; charset=UTF-8','X-Requested-With':'XMLHttpRequest'},body:new URLSearchParams(f)});return {status:r.status,body:await r.text()}})()`;
  return hbEval(expr, 30000);
}
function hbBlock() {
  const st = HB.state;
  return `<h4 style="margin:16px 0 6px">Браузер хаба ${st.ready ? badge('вошёл хаб — лоты выставляются через него', 'ok') : st.open ? badge(st.steamid ? 'вошёл другой аккаунт' : 'открыт, вход не выполнен', 'warn') : badge('закрыт', 'warn')}</h4>
<p class="mut" style="margin:0 0 8px">Steam принимает выставление лотов из браузера и отклоняет от программы. Открой окно, войди в нём в аккаунт хаба сам (логин, пароль, код) — один раз; дальше продавец выставляет лоты через это окно. Окно можно свернуть, закрывать нельзя.</p>
${!st.ready && exitState.hub ? (() => { const a = accounts.find((x) => x.login === exitState.hub); let code = ''; try { code = a && a.shared_secret ? SteamTotp.generateAuthCode(a.shared_secret) : ''; } catch { /* */ } return `<p style="margin:0 0 8px">Логин хаба: <b>${esc(exitState.hub)}</b> · код Steam Guard сейчас: <b>${esc(code || '—')}</b> <span class="mut">(живёт 30 секунд, обнови страницу за свежим; пароль — в твоём файле аккаунтов)</span></p>`; })() : ''}
<div class="form"><form style="margin:0" onsubmit="post('/api/hub/browser/open');return false"><button>Открыть браузер хаба</button></form><form style="margin:0" onsubmit="post('/api/hub/browser/state');return false"><button>Проверить вход</button></form></div>`;
}
// ---------- умный продавец: держит лоты хаба первыми в очереди ----------
// Раз в everyMin минут смотрит цену каждой выставленной карточки. Перебили — снимает лоты этого названия и ставит заново
// на undercutRub дешевле самого дешёвого чужого, но не ниже minRub и не чаще maxTries раз. Номера лотов ведёт сам (exit.json).
const SELLER_DEF = { on: false, everyMin: 10, minRub: 2, undercutRub: 0.01, maxTries: 6, appids: [], last: 0, keepSets: true };
let sellerBusy = false;
const sellerCfg = () => { if (!exitState.seller) exitState.seller = {}; for (const [k, v] of Object.entries(SELLER_DEF)) if (exitState.seller[k] === undefined) exitState.seller[k] = Array.isArray(v) ? [] : v; return exitState.seller; };      // один и тот же объект, иначе отметка о круге теряется
async function sellerRound(opt = {}) {
  const st = sellerCfg(), login = exitState.hub, acc = accounts.find((a) => a.login === login);
  if (!acc) return { error: 'хаб не выбран' };
  if (sellerBusy) return { error: 'продавец уже работает' };
  sellerBusy = true;
  const round = { at: Date.now(), checked: 0, held: 0, relisted: 0, listed: 0, sold: 0, floor: 0, removed: 0, balance: null, note: '' };
  let s = null;
  try {
    s = await sessOpen(acc);
    if (s.refreshToken) acc.refreshToken = s.refreshToken;
    const lots = exitState.lots || (exitState.lots = {}), want = new Set((st.appids || []).map(Number));
    const rule = { undercut: Math.max(0, Math.round(st.undercutRub * 100)), floor: Math.round(st.minRub * 100), maxTries: st.maxTries };
    if (opt.reset && !opt.dry) {      // начать с чистого листа: снять все лоты хаба (кругами — страница отдаёт их порциями) и забыть записи
      const seen = new Set();
      for (let i = 0; i < 12; i++) {
        const mine = (await ops.myListings(s, acc)).filter((l) => !seen.has(l.id));
        if (!mine.length) break;
        for (const l of mine) { seen.add(l.id); if (await ops.removeListing(s, acc, l.id).catch(() => false)) round.removed++; await farm.sleep(600); }
        await farm.sleep(3000);
      }
      for (const h of Object.keys(lots)) delete lots[h];
      await farm.sleep(4000);
    }
    // Лоты, зависшие без подтверждения (прошлый круг оборвался), снимаем: их номера известны из подтверждений, а названия — нет.
    let known = new Set();
    for (let i = 0; i < 3; i++) {
      try {
        const confs = await ops.confList(s, acc); known = new Set(confs.map((c) => String(c.id)));
        let stuck = 0;
        for (const c of confs) if (Number(c.type) === 3 && c.creator_id) { if (await ops.removeListing(s, acc, String(c.creator_id)).catch(() => false)) { stuck++; round.removed++; } await farm.sleep(500); }
        if (stuck) await farm.sleep(4000);
        break;
      } catch { await farm.sleep(9000); }
    }
    // Что продаём: игры из списка (пустой список — все). Полные наборы не трогаем — они идут ботам и скупщику; продаётся только лишнее сверх наборов.
    // Размер набора известен не для всех игр: где неизвестен, при «беречь наборы» не продаём ничего, чтобы не разбить набор.
    const sizes = { ...NUK_SIZES, ...(exitState.sizes || {}) };
    const group = (cards) => {
      const byApp = {}, g = {};
      for (const c of cards) if (c.marketable && !c.foil && (!want.size || want.has(c.appid))) ((byApp[c.appid] = byApp[c.appid] || {})[c.hash] = byApp[c.appid][c.hash] || []).push(c);
      for (const [id, m] of Object.entries(byApp)) {
        let keep = 0;
        if (st.keepSets) { const size = sizes[id]; if (!size) continue; keep = Object.keys(m).length >= size ? Math.min(...Object.values(m).map((x) => x.length)) : 0; }
        for (const [h, list] of Object.entries(m)) if (list.length > keep) g[h] = list.slice(keep);
      }
      return g;
    };
    let inv = group(await ops.getCards(s, acc));
    const hashes = [...new Set([...Object.keys(lots).filter((h) => !lots[h].done), ...Object.keys(inv)])], lows = new Map(), todo = new Map();
    let pulled = false;
    for (const h of hashes) {
      const low = await ops.lowestPrice(h, 5, acc, s).catch(() => null); lows.set(h, low); round.checked++;
      await farm.sleep(1200);
      const L = lots[h], d = ops.sellerDecision(low, L, rule);
      if (d.act === 'sold') {      // наших лотов по нашей цене не видно; верим только со второго круга подряд — цена могла моргнуть
        L.gone = (L.gone || 0) + 1;
        if (L.gone >= 2) { L.done = true; L.soldAt = Date.now(); round.sold += L.ids.length; } else round.held += L.ids.length;
      }
      else if (d.act === 'hold') { if (L && L.ids && L.ids.length && !L.done) { round.held += L.ids.length; L.gone = 0; } }
      else if (d.act === 'floor') { round.floor += L.ids.length; L.floor = true; }
      else if (d.act === 'relist' && L.at && Date.now() - L.at < 60 * 60000) { round.held += L.ids.length; }      // одно название перевыставляем не чаще раза в час: частые снятия и выставления Steam и закрыл
      else if (d.act === 'relist' && opt.dry) { round.wouldRelist = (round.wouldRelist || 0) + L.ids.length; }
      else if (d.act === 'relist') {
        for (const id of L.ids) { if (await ops.removeListing(s, acc, id).catch(() => false)) round.removed++; await farm.sleep(500); }
        L.ids = []; L.tries = (L.tries || 0) + 1; pulled = true; todo.set(h, d.price);
      }
      if (d.act === 'list' && inv[h]) todo.set(h, d.price);
      if ((d.act === 'hold' || d.act === 'floor') && inv[h] && L && L.price) todo.set(h, L.price);      // отставшие карточки этого названия (не подтвердились в прошлый раз) ставим по нашей же цене
    }
    if (pulled) { await farm.sleep(5000); inv = group(await ops.getCards(s, acc)); }      // снятые карточки возвращаются в инвентарь
    for (const [h, price] of todo) {
      const cards = inv[h] || [];
      if (!cards.length) continue;
      if (opt.dry) { round.wouldList = (round.wouldList || 0) + cards.length; round.wouldRub = r2((round.wouldRub || 0) + cards.length * ops.sellerGets(price) / 100); continue; }      // пробный круг: считаем, но ничего не выставляем
      const receive = ops.sellerGets(price);
      if (receive < 1) continue;
      let r;
      try { r = await ops.sellSame(s, acc, cards, receive, known); } catch (e) {
        round.note = String(e.message || e).slice(0, 120);
        if (/пауза после отказа Steam|лимит \d+ в час/.test(round.note)) break;      // предохранитель уже держит паузу — круг заканчиваем
        if (/429/.test(round.note)) { const m = exitState.market || (exitState.market = { open: null, at: 0, since: 0, checks: 0 }); if (m.open !== false) { m.open = false; m.since = Date.now(); } m.at = Date.now(); st.refused = Math.min(6, (st.refused || 0) + 1); const hrs = Math.min(12, 2 ** (st.refused - 1)); st.pauseUntil = Date.now() + hrs * 3600000; round.note += ` — Steam просит подождать, продавец на паузе на ${hrs} ч`; break; }      // отказ за отказом — ждём всё дольше: 1, 2, 4, 8, 12 часов      // дальше стучаться бессмысленно и вредно
        continue;      // одно название не удалось — остальные продолжаем
      }
      st.refused = 0;
      if (r.confirmed < r.listed) { round.unconfirmed = (round.unconfirmed || 0) + (r.listed - r.confirmed); round.note = `не подтверждено лотов: ${round.unconfirmed} — снимутся и встанут заново в следующем круге`; }
      const L = lots[h] || (lots[h] = { tries: 0 }), was = L.ids && !L.done ? L.ids : [];
      // Точную цену покупателя Steam считает сам; сверяемся со стаканом сразу после выставления, иначе следующая проверка примет округление за «ушло».
      await farm.sleep(1500);
      const calc = ops.buyerPays(receive), seen = await ops.lowestPrice(h, 5, acc, s).catch(() => null);
      L.price = seen != null && Math.abs(seen - calc) <= 2 ? seen : calc; L.receive = receive; L.ids = [...was, ...r.ids]; L.done = false; L.floor = false; L.gone = 0; L.at = Date.now(); L.n = L.ids.length;
      if (was.length || L.tries) round.relisted += r.listed; else round.listed += r.listed;
      if (r.ids.length < r.listed) round.note = 'не у всех лотов известен номер';
    }
    await farm.sleep(1500);
    round.balance = s.user.wallet ? s.user.wallet.balance : null;
    if (round.balance != null && acc.wallet) acc.wallet.balance = round.balance;
  } catch (e) { round.note = String(e.message || e).slice(0, 160); }
  finally {
    if (s) sessClose(s);
    sellerBusy = false; st.last = Date.now();
    const lots = exitState.lots || {};
    round.open = Object.values(lots).filter((l) => !l.done).reduce((n, l) => n + (l.ids ? l.ids.length : 0), 0);
    round.openRub = r2(Object.values(lots).filter((l) => !l.done).reduce((n, l) => n + (l.ids ? l.ids.length : 0) * (l.receive || 0), 0) / 100);
    (exitState.sellerLog = exitState.sellerLog || []).push(round); if (exitState.sellerLog.length > 300) exitState.sellerLog.splice(0, exitState.sellerLog.length - 300);
    saveExit();
    { const prev = (exitState.sellerLog || []).slice(-2)[0], was = prev && prev.balance != null ? prev.balance : null;
      if (round.balance != null && was != null && round.balance > was + 0.001) { feedToday().sold += round.balance - was; notify(`💰 Продано с хаба: +${r2(round.balance - was)} ₽, баланс ${r2(round.balance)} ₽, лотов осталось ${round.open}`); }
      if (round.relisted || round.listed) notify(`🏷 Хаб: выставлено ${round.listed}, перевыставлено ${round.relisted}, ждём ${round.openRub} ₽ за ${round.open} лотов`);
      if (round.note) notify(`⚠️ Продавец: ${round.note}`); }
    log(`Умный продавец: проверено ${round.checked}, стоят первыми ${round.held}, перевыставлено ${round.relisted}, выставлено ${round.listed}, ушло ${round.sold}, на полу ${round.floor}, баланс ${round.balance ?? '—'} ₽${round.note ? ' · ' + round.note : ''}`);
  }
  return round;
}
/**
 * Дозор площадки: принимает ли Steam выставление лотов от программы. Запрос безвредный — с номером предмета, которого нет:
 * открытая площадка отвечает «предмета нет в инвентаре», закрытая — отказом 429. Ничего не выставляется.
 */
async function marketProbe() {
  const acc = accounts.find((a) => a.login === exitState.hub);
  if (!acc) return { error: 'хаб не выбран' };
  const m = exitState.market || (exitState.market = { open: null, at: 0, since: 0, checks: 0 });
  let s = null, own = false;
  try {
    const w = farm.savedWeb(acc, 20);
    if (w) s = { cookie: w.cookie, steamid: w.steamid }; else { if (sellerBusy) return { skipped: true }; s = await sessOpen(acc); own = true; }
    const r = await farm.httpRequest('https://steamcommunity.com/market/sellitem/', { cookie: s.cookie, proxy: acc.proxy, timeout: 20000, tries: 1, probe: true,
      form: { sessionid: (/sessionid=([^;]+)/.exec(s.cookie) || [])[1] || '', appid: 753, contextid: 6, assetid: '1', amount: 1, price: 234 },
      headers: { Referer: `https://steamcommunity.com/profiles/${s.steamid}/inventory`, Origin: 'https://steamcommunity.com', 'X-Requested-With': 'XMLHttpRequest' } });
    const open = r.status === 200 && /success/.test(r.body || '') ? true : r.status === 429 ? false : null;      // null — ответ непонятный (сессия слетела, сеть), состояние не меняем
    m.at = Date.now(); m.checks++; m.last = r.status;
    if (open !== null && open !== m.open) {
      m.open = open; m.since = Date.now(); saveExit();
      log(`Площадка: выставление лотов от программы ${open ? 'снова принимается' : 'отклоняется'}`);
      if (open) { const st = sellerCfg(); st.pauseUntil = 0; st.refused = 0; st.last = 0; }      // открылась — продавцу круг вне очереди
    }
    saveExit();
    return { open: m.open, status: r.status };
  } catch (e) { return { error: String(e.message || e).slice(0, 120) }; }
  finally { if (own && s) sessClose(s); }
}
/**
 * Проверка догадки: Steam выдаёт посетителю свои служебные cookie (номер браузера, страна), а программа их не хранила и не возвращала.
 * Здесь программа ведёт себя как обычный веб-клиент: открывает страницу, запоминает то, что Steam сам велел запомнить, и с этим делает
 * ту же безвредную пробу выставления. Ничего не подделывается — возвращается только то, что выдал сам Steam.
 */
async function marketProbeJar(n = 3) {
  const pool = accounts.filter((a) => a.login !== exitState.hub && a.status === 'ok' && farm.savedWeb(a, 20)).sort(() => Math.random() - 0.5).slice(0, n), out = { tests: [] };
  for (const a of pool) {
    const w = farm.savedWeb(a, 20), t = { got: [], plain: null, jar: null };
    try {
      const jar = new Map();
      for (const kv of String(w.cookie).split(/;\s*/)) { const i = kv.indexOf('='); if (i > 0) jar.set(kv.slice(0, i), kv.slice(i + 1)); }
      const take = (r) => { for (const c of r.setCookie || []) { const kv = c.split(';')[0], i = kv.indexOf('='); if (i > 0 && !jar.has(kv.slice(0, i))) { jar.set(kv.slice(0, i), kv.slice(i + 1)); t.got.push(kv.slice(0, i)); } } };
      const str = () => [...jar].map(([k, v]) => `${k}=${v}`).join('; ');
      const post = (cookie) => farm.httpRequest('https://steamcommunity.com/market/sellitem/', { cookie, proxy: a.proxy, timeout: 20000, tries: 1, noGuard: true,
        form: { sessionid: jar.get('sessionid') || '', appid: 753, contextid: 6, assetid: '1', amount: 1, price: 234 },
        headers: { Referer: `https://steamcommunity.com/profiles/${w.steamid}/inventory`, Origin: 'https://steamcommunity.com', 'X-Requested-With': 'XMLHttpRequest' } });
      t.plain = (await post(w.cookie)).status; await farm.sleep(3000);
      take(await farm.httpRequest(`https://steamcommunity.com/profiles/${w.steamid}/inventory/`, { cookie: str(), proxy: a.proxy, timeout: 30000, tries: 1, noGuard: true })); await farm.sleep(1500);
      take(await farm.httpRequest('https://steamcommunity.com/market/', { cookie: str(), proxy: a.proxy, timeout: 40000, tries: 1, noGuard: true })); await farm.sleep(2000);
      const r = await post(str()); t.jar = r.status; t.body = String(r.body || '').slice(0, 60);
    } catch (e) { t.error = String(e.message || e).slice(0, 80); }
    out.tests.push(t); await farm.sleep(3000);
  }
  return out;
}
/** та же безвредная проверка на нескольких других аккаунтах: видно, закрыто ли выставление для всех или только для хаба */
async function marketProbeMany(n = 5) {
  const pool = accounts.filter((a) => a.login !== exitState.hub && a.status === 'ok' && farm.savedWeb(a, 20)).sort(() => Math.random() - 0.5).slice(0, n), out = { asked: 0, open: 0, closed: 0, other: 0, statuses: [] };
  for (const a of pool) {
    const w = farm.savedWeb(a, 20);
    try {
      const r = await farm.httpRequest('https://steamcommunity.com/market/sellitem/', { cookie: w.cookie, proxy: a.proxy, timeout: 20000, tries: 1, noGuard: true,
        form: { sessionid: (/sessionid=([^;]+)/.exec(w.cookie) || [])[1] || '', appid: 753, contextid: 6, assetid: '1', amount: 1, price: 234 },
        headers: { Referer: `https://steamcommunity.com/profiles/${w.steamid}/inventory`, Origin: 'https://steamcommunity.com', 'X-Requested-With': 'XMLHttpRequest' } });
      out.asked++; out.statuses.push(r.status);
      if (r.status === 200 && /success/.test(r.body || '')) out.open++; else if (r.status === 429) out.closed++; else out.other++;
    } catch (e) { out.other++; out.statuses.push(String(e.message || e).slice(0, 30)); }
    await farm.sleep(4000);
  }
  log(`Площадка: проверка на ${out.asked} других аккаунтах — принимает ${out.open}, отклоняет ${out.closed}, непонятно ${out.other}`);
  return out;
}
setInterval(() => { const st = sellerCfg(), m = exitState.market || {}; if (st.on && exitState.hub && (m.open === false || Date.now() < (st.pauseUntil || 0)) && Date.now() - (m.at || 0) >= 30 * 60000) marketProbe().catch(() => {}); }, 60000);
setInterval(() => { const st = sellerCfg(); if (st.on && exitState.hub && !sellerBusy && Date.now() >= (st.pauseUntil || 0) && Date.now() - (st.last || 0) >= st.everyMin * 60000) sellerRound().catch(() => {}); }, 60000);
/** блок «умный продавец» для главной страницы */
function sellerBlock() {
  const st = sellerCfg(), logs = (exitState.sellerLog || []).slice(-8).reverse(), lots = Object.values(exitState.lots || {});
  const when = (t) => new Date(t).toLocaleString('ru-RU', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
  const open = lots.filter((l) => !l.done).reduce((n, l) => n + (l.ids ? l.ids.length : 0), 0), sold = lots.filter((l) => l.done).reduce((n, l) => n + (l.n || 0), 0);
  return `<h4 style="margin:16px 0 6px">Умный продавец ${st.on ? badge('включён', 'ok') : badge('выключен', 'warn')} ${sellerBusy ? badge('идёт круг', 'warn') : ''}</h4>
<p class="mut" style="margin:0 0 8px">Держит лоты хаба первыми в очереди: раз в ${nf(st.everyMin)} мин проверяет цены и, если перебили, ставит заново на ${nf(st.undercutRub, 2)} ₽ дешевле, но не ниже ${nf(st.minRub, 2)} ₽. Лотов на площадке: ${nf(open)}, ушло: ${nf(sold)}.</p>
${(() => { const m = exitState.market || {}; return m.at ? `<p style="margin:0 0 8px">${m.open === false ? badge('Steam отклоняет выставление от программы', 'bad') : m.open ? badge('Steam принимает выставление', 'ok') : badge('состояние площадки неизвестно', 'warn')} <span class="mut">${m.since ? 'с ' + when(m.since) + ' · ' : ''}проверено ${when(m.at)}, проверка каждые полчаса безвредным запросом${st.pauseUntil > Date.now() ? ' · продавец на паузе до ' + when(st.pauseUntil) : ''}</span></p>` : ''; })()}
${(() => { const g = farm.guardState(), names = { sell: 'выставление', unlist: 'снятие лотов', buy: 'покупка', trade: 'обмены' }, p = Object.entries(g.paused); return `<p class="mut" style="margin:0 0 8px">Предохранители: лот не чаще раза в 6–8 с и не больше 90 в час на аккаунт, снятие — раз в 3 с, подтверждения — раз в 10 с, инвентарь — раз в 4 с. ${p.length ? `<span class="warn">Сейчас на паузе после отказа Steam: ${p.map(([k, t]) => `${names[k] || k} до ${when(t)}`).join(', ')}.</span>` : 'Сейчас пауз нет.'}</p>`; })()}
<form class="form" style="margin:0" onsubmit="post('/api/seller/set',{on:this.on.checked,everyMin:+this.e.value,minRub:+this.m.value,appids:this.a.value.split(/[ ,]+/).filter(Boolean).map(Number)});return false">
${field('Включён', `<input name="on" type="checkbox" ${st.on ? 'checked' : ''}>`)}${field('Круг, мин', `<input name="e" type="number" min="3" max="240" value="${st.everyMin}" style="width:70px">`)}${field('Пол цены, ₽', `<input name="m" type="number" step="0.01" min="0.1" value="${st.minRub}" style="width:80px">`)}${field('Игры (appid через запятую)', `<input name="a" value="${esc((st.appids || []).join(', '))}" style="width:220px">`)}<button>Сохранить</button></form>
${logs.length ? `<div class="wrap" style="margin-top:8px"><table><thead><tr><th>Круг</th><th class="num">Проверено</th><th class="num">Стоят первыми</th><th class="num">Перевыставлено</th><th class="num">Ушло</th><th class="num">На полу</th><th class="num">Лотов осталось</th><th class="num">Баланс хаба</th></tr></thead><tbody>
${logs.map((r) => `<tr><td>${when(r.at)}${r.note ? ` <span class="warn">${esc(r.note)}</span>` : ''}</td><td class="num">${nf(r.checked)}</td><td class="num">${nf(r.held)}</td><td class="num">${nf(r.relisted + r.listed)}</td><td class="num">${nf(r.sold)}</td><td class="num">${nf(r.floor)}</td><td class="num">${nf(r.open ?? 0)}</td><td class="num">${r.balance != null ? nf(r.balance, 2) + ' ₽' : '—'}</td></tr>`).join('')}</tbody></table></div>` : ''}`;
}
/** проба адреса Steam сессией хаба: статус, размер и куски текста вокруг искомых слов (для изучения страниц площадки) */
async function hubProbe(login, url, find = [], opt = {}) {
  const acc = accounts.find((a) => a.login === login);
  if (!acc) return { error: 'нет такого аккаунта' };
  if (!/^https:\/\/(steamcommunity\.com|store\.steampowered\.com|api\.steampowered\.com)\//.test(url)) return { error: 'только адреса Steam' };
  const s = await sessOpen(acc);
  try {
    const via = opt.direct ? '' : opt.proxyOf ? (accounts.find((a) => a.login === opt.proxyOf) || acc).proxy : acc.proxy;      // direct — с домашнего адреса, без прокси      // проба тем же аккаунтом, но через адрес другого своего аккаунта: так видно, режет Steam аккаунт или адрес
    const r = await farm.httpRequest(url, { cookie: s.cookie, proxy: via, timeout: 30000, tries: 1, headers: opt.headers || {}, ...(opt.form ? { form: { sessionid: (/sessionid=([^;]+)/.exec(s.cookie) || [])[1], ...opt.form } } : {}) });
    const body = String(r.body || ''), out = { status: r.status, bytes: body.length, found: {} };
    for (const f of find.slice(0, 8)) {
      const hits = []; let i = -1, n = 0;
      while ((i = body.indexOf(f, i + 1)) >= 0) { n++; if (hits.length < (opt.max || 2)) hits.push(body.slice(Math.max(0, i - (opt.before || 60)), i + (opt.after || 240))); }
      out.found[f] = { n, hits };
    }
    if (opt.head) out.head = body.slice(0, opt.head);
    return out;
  } finally { sessClose(s); }
}
/** продать карточки хаба на площадке по цене самого дешёвого лота (не ниже minRub); appids пуст — все карточки. keepSets — не трогать столько полных наборов NukGames */
async function hubSell(login, appids = [], minRub = 2, opt = {}) {
  const acc = accounts.find((a) => a.login === login);
  if (!acc) return { error: 'нет такого аккаунта' };
  const s = await sessOpen(acc);
  try {
    if (s.refreshToken) acc.refreshToken = s.refreshToken;
    let removed = 0, had = 0;
    if (opt.relist) {      // снять свои лоты и выставить заново: так лоты встают впереди очереди
      // страница площадки показывает лоты порциями, поэтому снимаем кругами, пока не останется ни одного
      const seen = new Set();
      for (let round = 0; round < 12; round++) {
        const mine = (await ops.myListings(s, acc)).filter((l) => !seen.has(l.id));
        if (!mine.length) break;
        had += mine.length;
        for (const l of mine) { seen.add(l.id); if (await ops.removeListing(s, acc, l.id).catch(() => false)) removed++; await farm.sleep(600); }
        await farm.sleep(3000);
      }
      await farm.sleep(4000);
    }
    const ids = appids.length ? appids : [...new Set((await ops.getCards(s, acc)).map((c) => c.appid))];
    const r = await ops.sellCards(s, acc, ids, { currencyId: 5, minBuyerPrice: Math.round(minRub * 100), undercut: Math.max(0, Math.round((opt.undercutRub || 0) * 100)) });
    const out = { hadLots: had, removed, listed: r.listed, expected: r2(r.expected / 100), skipped: r.skipped, confirmed: r.confirmed, found: r.found };
    exitState.sale = { at: Date.now(), ...out }; saveExit();
    log(`Хаб ${login}: выставлено карточек ${out.listed} на ${out.expected} ₽, пропущено ${out.skipped}`);
    return out;
  } finally { sessClose(s); }
}
/** состояние хаба на площадке: баланс кошелька и сколько лотов ещё висит */
async function hubMarket(login) {
  const acc = accounts.find((a) => a.login === login);
  if (!acc) return { error: 'нет такого аккаунта' };
  const s = await sessOpen(acc);
  try {
    await farm.sleep(2500);      // кошелёк приходит вскоре после входа
    const w = s.user.wallet || {}, lots = await ops.activeListingsCount(s, acc);
    if (w.balance != null && acc.wallet) acc.wallet.balance = w.balance;
    return { balance: w.balance, lots, sale: exitState.sale || null };
  } finally { sessClose(s); }
}
/** купить на кошелёк хаба товар площадки (мешок самоцветов, ключ TF2) не дороже maxRub за штуку, qty штук подряд */
async function hubBuy(login, appid, hash, maxRub, qty = 1) {
  const acc = accounts.find((a) => a.login === login);
  if (!acc) return { error: 'нет такого аккаунта' };
  if (!(maxRub > 0) || !(qty >= 1 && qty <= 10)) return { error: 'нужны maxRub и qty от 1 до 10' };
  if (Number(appid) !== 753) return { error: 'пока покупаются только предметы Steam (753): мешок самоцветов' };
  const s = await sessOpen(acc);
  const out = { bought: 0, notes: [] };
  try {
    for (let i = 0; i < qty; i++) {
      const b = await ops.buyCommodity(s, acc, hash, Math.round(maxRub * 100), 5, { getBalance: () => (s.user.wallet ? s.user.wallet.balance : null) });
      if (b.bought) out.bought++; else { out.notes.push(b.note || 'не куплено'); break; }
      await farm.sleep(2500);
    }
    log(`Хаб ${login}: куплено «${hash}» ${out.bought} из ${qty}, не дороже ${maxRub} ₽`);
    return out;
  } catch (e) { out.error = String(e.message || e).slice(0, 200); return out; }
  finally { sessClose(s); }
}
/** собрать карточки игр appids с аккаунтов logins (или со всех) на хаб */
async function hubCollect(login, appids, logins, limit, subs = []) {
  if (subs.length) logins = [...new Set([...(logins || []), ...tests.filter((x) => subs.includes(x.subid)).flatMap((x) => x.logins || [])])].filter((l) => l !== login);      // аккаунты прошлых запусков этих наборов
  const acc = accounts.find((a) => a.login === login);
  if (!acc) return { error: 'нет такого аккаунта' };
  if (!acc.tradeUrl) { const i = await hubInfo(login); if (i.error) return i; }
  if (!acc.tradeUrl) return { error: 'не удалось узнать ссылку на обмен хаба' };
  return startCollect(acc.tradeUrl, '', limit || 0, { appids, logins });
}
/**
 * Разговор с ботом уровней от имени хаба. sell=false — только спросить (команды check), ничего не отдаём.
 * sell=true — отправить команду продажи, дождаться встречного обмена и принять его, ТОЛЬКО если в обмене:
 * от нас — одни карточки, полных наборов не больше keys × maxSetsPerKey; нам — не меньше keys ключей TF2; без задержки обмена.
 */
async function botTalk({ hub, bot, commands = ['!sellcheck'], sell = false, keys = 0, maxSetsPerKey = 0, gemsPerSet = 0, minGems = 0, maxCards = 0, waitSec = 90 }) {
  const acc = accounts.find((a) => a.login === hub);
  if (!acc) return { error: 'нет такого хаба' };
  if (!/^7656\d{13}$/.test(String(bot))) return { error: 'бот задаётся номером SteamID64' };
  if (sell && !((keys > 0 && maxSetsPerKey > 0) || gemsPerSet > 0 || (minGems > 0 && maxCards > 0))) return { error: 'для продажи нужны keys и maxSetsPerKey, либо gemsPerSet, либо minGems и maxCards' };
  if (job && !job.finishedAt && job.active.has(hub)) return { error: 'хаб сейчас занят заданием' };
  const rec = { at: Date.now(), hub, bot: String(bot), kind: sell ? 'sell' : 'check', keys: 0, sets: 0, cards: 0, offer: '', chat: [], error: '' };
  const s = await sessOpen(acc);
  try {
    if (s.refreshToken) acc.refreshToken = s.refreshToken;
    const u = s.user, onMsg = (m) => { try { if (String(m.steamid_friend) === String(bot) && rec.chat.length < 40) rec.chat.push('бот: ' + String(m.message_no_bbcode || m.message || '').slice(0, 500)); } catch { /* */ } };
    u.chat.on('friendMessage', onMsg);
    await farm.sleep(4000);      // список друзей приходит вскоре после входа
    const isFriend = () => u.myFriends && u.myFriends[String(bot)] === 3;
    if (!isFriend()) {
      try { await u.addFriend(String(bot)); } catch (e) { if (!/DuplicateName|already/i.test(String(e.message))) rec.chat.push('заявка в друзья: ' + farm.eres(e)); }
      for (let i = 0; i < 30 && !isFriend(); i++) await farm.sleep(2000);
      if (!isFriend()) throw new Error('бот не принял заявку в друзья за минуту');
    }
    const say = async (text) => { rec.chat.push('мы: ' + text); await u.chat.sendFriendMessage(String(bot), text); await farm.sleep(7000); };
    for (const c of commands.slice(0, 6)) await say(String(c));
    if (sell) {
      const until = Date.now() + waitSec * 1000; let offer = null;
      while (Date.now() < until && !offer) { await farm.sleep(6000); const list = await ops.incomingOffers(s, acc).catch((e) => { rec.chat.push('список обменов: ' + (e.message || e)); return []; }); offer = list.find((o) => o.partner64 === String(bot)) || null; }
      if (!offer) throw new Error('бот не прислал обмен');
      rec.offer = offer.id;
      const keysIn = offer.receive.filter((x) => x.appid === 440 && x.hash === 'Mann Co. Supply Crate Key').reduce((n, x) => n + x.amount, 0), otherIn = offer.receive.length - offer.receive.filter((x) => x.appid === 440 && x.hash === 'Mann Co. Supply Crate Key').length;
      const notCards = offer.give.filter((x) => !(x.appid === 753 && /Trading Card/i.test(x.type) && !/Foil/i.test(x.type)));
      const sets = ops.countSets(offer.give.filter((x) => x.appid === 753).map((x) => ({ appid: Number(String(x.hash).split('-')[0]), hash: x.hash, amount: x.amount })), NUK_SIZES);
      rec.keys = keysIn; rec.sets = sets.sets; rec.cards = offer.give.length; rec.byGame = sets.byGame;
      const gemsIn = offer.receive.filter((x) => x.appid === 753 && x.hash === '753-Gems').reduce((n, x) => n + x.amount, 0); rec.gems = gemsIn;
      const why = offer.escrow ? 'обмен с задержкой' : notCards.length ? `бот просит не только карточки (${notCards.length} лишних предметов)` : minGems > 0 ? (offer.give.length > maxCards ? `бот просит ${offer.give.length} карточек, разрешено ${maxCards}` : gemsIn < minGems ? `самоцветов ${gemsIn}, ждали не меньше ${minGems}` : '') : gemsPerSet > 0 ? (sets.leftover ? `в обмене ${sets.leftover} карточек сверх полных наборов` : !sets.sets ? 'в обмене нет полных наборов' : gemsIn < sets.sets * gemsPerSet ? `самоцветов ${gemsIn} за ${sets.sets} наборов — меньше ${gemsPerSet} за набор` : '') : keysIn < keys ? `ключей в обмене ${keysIn}, ждали ${keys}` : sets.leftover ? `в обмене ${sets.leftover} карточек сверх полных наборов` : sets.sets > Math.ceil(keysIn * maxSetsPerKey) ? `бот берёт ${sets.sets} наборов за ${keysIn} ключей — хуже ${maxSetsPerKey} за ключ` : '';
      if (why) throw new Error('обмен не принят: ' + why);
      await ops.acceptOffer(s, acc, offer.id, offer.partner64);
      await farm.sleep(2500); const c = await ops.confirmAll(s, acc).catch(() => ({ done: 0 }));
      rec.accepted = true; rec.confirmed = c.done; rec.otherIn = otherIn;
      await farm.sleep(5000);
    }
    u.chat.removeListener('friendMessage', onMsg);
  } catch (e) { rec.error = String(e.message || e).slice(0, 200); }
  finally { sessClose(s); botSales.push(rec); if (botSales.length > 2000) botSales.splice(0, botSales.length - 2000); writeJson(BOTS_FILE, botSales); }
  { const txt = rec.chat.filter((x) => x.startsWith('бот')).join('\n'), part = txt.split(/You can sell/i)[1] || '', k = /([\d.]+)\s*sets? for 1 TF2 Key/i.exec(part), g = /1 set for (\d+)\s*GEMS/i.exec(part);
    if (k) { exitState.rates[String(bot)] = { at: Date.now(), setsPerKey: Number(k[1]), gemsPerSet: g ? Number(g[1]) : 0 }; saveExit(); } }
  log(`Бот ${bot} (${rec.kind}) с хаба ${hub}: ${rec.error || (sell ? `отдано наборов ${rec.sets}, получено ключей ${rec.keys}, самоцветов ${rec.gems || 0}` : 'ответов ' + rec.chat.filter((x) => x.startsWith('бот')).length)}`);
  return rec;
}
/** проба сети: какие адреса Steam отдают отметку о доступе к площадке и сколько байт по проводу стоит каждый запрос. Ничего не меняет. */
async function cookieProbe(login) {
  const acc = login ? accounts.find((a) => a.login === login) : accounts.find((a) => a.status === 'ok' && a.shared_secret && !isBadProxy(a.proxyBase || a.proxy) && a.market && a.market.known);
  if (!acc) return { error: 'нет подходящего аккаунта' };
  if (job && !job.finishedAt) return { error: 'идёт задание' };
  const w0 = farm.wireTotal();
  const s = await farm.login(acc, { dataDir: path.join(DATA, 'steam'), timeoutSec: CFG.loginTimeoutSec });
  const out = { loginBytes: 0, byToken: !!acc.refreshToken, tests: [] };
  try {
    await farm.sleep(4000); out.loginBytes = farm.wireTotal() - w0;
    const base = `https://steamcommunity.com/profiles/${s.steamid}`;
    const list = [['площадка, только заголовки', 'https://steamcommunity.com/market/', { headersOnly: true }], ['мои лоты (JSON)', 'https://steamcommunity.com/market/mylistings?start=0&count=1&norender=1', {}],
      ['страница игры 730, только заголовки', base + '/gamecards/730/?l=english', { headersOnly: true }], ['страница игры 730 целиком', base + '/gamecards/730/?l=english', {}],
      ['инвентарь Steam', `https://steamcommunity.com/inventory/${s.steamid}/753/6?l=english&count=75`, {}], ['значки', base + '/badges/?l=english', {}]];
    for (const [name, url0, o] of list) {
      const t = { name, hops: [] }; let url = url0; const b0 = farm.wireTotal(), t0 = Date.now();
      try {
        for (let hop = 0; hop < 3; hop++) {
          const r = await farm.httpRequest(url, { cookie: s.cookie, proxy: acc.proxy, tries: 1, ...o });
          t.hops.push({ status: r.status, body: (r.body || '').length, cookies: (r.setCookie || []).map((c) => c.split('=')[0]) });
          if (![301, 302, 303, 307].includes(r.status) || !r.location) break;
          const to = new URL(r.location, url); if (to.hostname !== 'steamcommunity.com' || /login/i.test(to.pathname)) break; url = to.toString();
        }
      } catch (e) { t.error = String(e.message || e); }
      await farm.sleep(1500);
      t.ms = Date.now() - t0 - 1500; t.wire = farm.wireTotal() - b0; t.eligibility = t.hops.some((h) => h.cookies.includes('webTradeEligibility'));
      out.tests.push(t);
    }
  } finally { farm.closeSession(s); }
  log('Проба сети: вход ' + out.loginBytes + ' байт; ' + out.tests.map((t) => `${t.name} — ${t.wire} байт${t.eligibility ? ', отметка есть' : ''}`).join('; '));
  return out;
}
/** проба карточек на одном аккаунте: есть ли игры, сколько наиграно, что Steam пишет про выпадение карточек. Ничего не меняет. */
async function dropsProbe(login, appids) {
  const acc = accounts.find((a) => a.login === login);
  if (!acc) return { error: 'нет такого аккаунта' };
  if (job && !job.finishedAt) return { error: 'идёт задание' };
  const s = await farm.login(acc, { dataDir: path.join(DATA, 'steam'), timeoutSec: CFG.loginTimeoutSec });
  const out = { limited: !!acc.limited, games: [] };
  try {
    if (s.refreshToken) acc.refreshToken = s.refreshToken;
    for (let i = 0; i < 10 && !s.user.wallet; i++) await farm.sleep(500);
    out.balance = s.user.wallet ? s.user.wallet.balance : null;
    let owned = new Map();
    try { const r = await s.user.getUserOwnedApps(s.user.steamID, { includePlayedFreeGames: true, includeFreeSub: false }); owned = new Map(((r && r.apps) || []).map((x) => [Number(x.appid), x.playtime_forever || 0])); out.ownedTotal = owned.size; } catch (e) { out.ownedError = String(e.message || e); }
    try { const d = await farm.fetchDrops(s.steamid, s.cookie, acc.proxy); out.badgeGames = d.length; out.badgeDrops = d.filter((g) => appids.includes(g.appid)).map((g) => ({ appid: g.appid, remaining: g.remaining })); } catch (e) { out.badgesError = String(e.message || e); }
    try { const it = await ops.getCommunityItems(s, acc); out.invTotal = it.length; out.inv = Object.fromEntries(appids.map((id) => [id, it.filter((i) => i.appid === id && i.cls === 2).length])); } catch (e) { out.invError = String(e.message || e); }
    for (const id of appids) {
      const g = { appid: id, owned: owned.has(id), playedMin: owned.get(id) ?? null };
      try {
        let url = `https://steamcommunity.com/profiles/${s.steamid}/gamecards/${id}/?l=english`, r = null;
        for (let hop = 0; hop < 4; hop++) { r = await farm.httpGet(url, { cookie: s.cookie, proxy: acc.proxy }); if (![301, 302, 303, 307].includes(r.status) || !r.location) break; const to = new URL(r.location, url); if (to.hostname !== 'steamcommunity.com') break; if (!to.searchParams.has('l')) to.searchParams.set('l', 'english'); url = to.toString(); }
        g.status = r.status;
        const m = /progress_info_bold[^>]*>([^<]*)</.exec(r.body), h = /card_drop_info_header[^>]*>([^<]*)</.exec(r.body), b = /card_drop_info_body[^>]*>([\s\S]{0,400}?)<\/div>/.exec(r.body);
        g.info = [m && m[1], h && h[1], b && b[1].replace(/<[^>]+>/g, ' ')].filter(Boolean).map((x) => x.replace(/\s+/g, ' ').trim()).join(' | ').slice(0, 400) || 'текста о карточках на странице нет';
        g.cardsOnPage = (r.body.match(/badge_card_set_card/g) || []).length;
      } catch (e) { g.error = String(e.message || e); }
      out.games.push(g);
      await farm.sleep(1500);
    }
  } finally { farm.closeSession(s); }
  log('Проба карточек: ' + out.games.map((g) => `${g.appid} — ${g.owned ? 'есть' : 'нет'}, ${g.info || g.error}`).join('; ').slice(0, 600));
  return out;
}
/** проба площадки из-под одного аккаунта: какие запросы Steam принимает от сессий фермы и через какие прокси. Ничего не меняет. */
/**
 * Проба адресов: какие адреса Steam и сторонних сайтов отвечают программе и что в ответе. Ничего не меняет.
 * tests: [{name, url, via: 'direct' — напрямую без входа | 'proxy' — через прокси без входа | 'session' — через прокси под аккаунтом, find: ['строка', ...], headers}]
 */
async function urlProbe(tests, cur = 'RUB') {
  const needAcc = tests.some((t) => t.via !== 'direct');
  const sc = needAcc ? await scoutOpen(cur) : null;
  if (needAcc && !sc) return { error: 'нет свободного аккаунта' };
  const out = [];
  try {
    for (const t of tests.slice(0, 20)) {
      const o = { name: t.name || t.url.slice(0, 60), via: t.via || 'direct' }, t0 = Date.now(), w0 = farm.wireTotal();
      try {
        const r = await farm.httpRequest(String(t.url).replace('{steamid}', sc ? sc.s.steamid : ''), { timeout: 30000, tries: 1, headers: t.headers || {}, ...(t.via === 'direct' ? {} : { proxy: sc.acc.proxy }), ...(t.via === 'session' ? { cookie: sc.s.cookie } : {}) });
        o.status = r.status; o.bytes = (r.body || '').length; o.location = (r.location || '').slice(0, 80);
        o.found = Object.fromEntries((t.find || []).map((f) => { const i = (r.body || '').indexOf(f); return [f, i < 0 ? null : (r.body || '').slice(Math.max(0, i - 20), i + 140).replace(/\s+/g, ' ')]; }));
        if (!(t.find || []).length) o.head = (r.body || '').slice(0, 200).replace(/\s+/g, ' ');
      } catch (e) { o.error = String(e.message || e).slice(0, 80); }
      o.ms = Date.now() - t0; o.wire = farm.wireTotal() - w0;
      out.push(o); await farm.sleep(1500);
    }
  } finally { if (sc) farm.closeSession(sc.s); }
  log('Проба адресов: ' + out.map((o) => `${o.name} [${o.via}] — ${o.error || o.status}${o.bytes ? ', ' + o.bytes + ' б' : ''}`).join('; ').slice(0, 900));
  return { tests: out };
}
async function marketProbe(cur) {
  const sc = await scoutOpen(cur);
  if (!sc) return { error: `нет свободного аккаунта с кошельком ${cur}` };
  const out = { cur, proxy: sc.acc.proxy ? 'есть' : 'нет', tests: [] }, KEY = 'Mann Co. Supply Crate Key';
  const qp = encodeURIComponent(JSON.stringify([{ appid: 440, strQuery: KEY, filters: {}, price: { eCurrency: WCUR[cur][0] }, accessoryFilters: {}, start: 0 }]));
  const SEARCH = `https://steamcommunity.com/market/actions?q=Search&qp=${qp}`;
  const one = async (name, url, opts) => {
    try { const r = await farm.httpRequest(url, { cookie: sc.s.cookie, proxy: sc.acc.proxy, ...opts }); out.tests.push({ name, status: r.status, cookie: (r.setCookie || []).some((c) => /^webTradeEligibility=/.test(c)), to: String(r.location || '').replace(/\d{17}/, '…').slice(0, 60), len: r.body.length, head: r.body.slice(0, 140).replace(/\s+/g, ' '), logged: /g_steamID = "7656|"steamid":"7656|logout/i.test(r.body) }); }
    catch (e) { out.tests.push({ name, error: String(e.message || e) }); }
    await farm.sleep(1500);
  };
  try {
    await one('проверка доступа к площадке', 'https://steamcommunity.com/market/eligibilitycheck/?goto=%2Fmarket%2F', {});
    await one('страница площадки', 'https://steamcommunity.com/market/', {});
    await one('поиск: с заголовком', SEARCH, { headers: { 'x-valve-request-type': 'queryAction', Referer: 'https://steamcommunity.com/market/' } });
    await one('поиск: без заголовка', SEARCH, {});
    await one('история продаж (только для вошедших)', `https://steamcommunity.com/market/pricehistory/?appid=440&market_hash_name=${encodeURIComponent(KEY)}`, {});
    await one('priceoverview', `https://steamcommunity.com/market/priceoverview/?appid=440&currency=${WCUR[cur][0]}&market_hash_name=${encodeURIComponent(KEY)}`, {});
    const pool = marketProxies().filter((p) => p !== sc.acc.proxy).sort(() => Math.random() - 0.5).slice(0, 3);
    for (let i = 0; i < pool.length; i++) await one(`поиск: другой прокси ${i + 1}`, SEARCH, { proxy: pool[i], headers: { 'x-valve-request-type': 'queryAction', Referer: 'https://steamcommunity.com/market/' } });
    for (let i = 0; i < pool.length; i++) await one(`priceoverview без входа: другой прокси ${i + 1}`, `https://steamcommunity.com/market/priceoverview/?appid=440&currency=5&market_hash_name=${encodeURIComponent(KEY)}`, { proxy: pool[i], cookie: '' });
  } finally { farm.closeSession(sc.s); }
  out.limited = !!sc.acc.limited; out.market = sc.acc.market ? { known: !!sc.acc.market.known, allowed: !!sc.acc.market.allowed } : null;
  log('Проба площадки: ' + out.tests.map((t) => `${t.name} — ${t.error || t.status}`).join('; '));
  return out;
}
/** одна игра из-под открытой сессии: история продаж двух карточек набора — продажи за сутки, за 30 дней и цена настоящих продаж */
async function scanGame(sc, id) {
  const names = cardNames[id] || [];
  if (!names.length) return { n: 0 };
  const soft = (e) => { if (/429|сессия не принята/.test(String(e.message))) throw e; return null; }, avg = (a) => a.reduce((x, y) => x + y, 0) / a.length, hs = [];
  for (const hash of [...new Set([names[0], names[Math.floor(names.length / 2)]])]) {
    if (hs.length || hash !== names[0]) await farm.sleep(SCOUT_PACE);
    const x = await ops.priceHistory(sc.s, sc.acc, 753, hash).catch(soft);
    if (x) hs.push(x);
  }
  if (!hs.length) throw new Error('история продаж не получена');
  const meds = hs.map((x) => x.median).filter((v) => v != null);
  return { n: names.length, cur: sc.cur, names, low: meds.length ? avg(meds) : null, minLow: null, sell: null, vol: avg(hs.map((x) => x.day)), sales30: Math.round(avg(hs.map((x) => x.sales))), med30: meds.length ? avg(meds) : null };
}
/**
 * Фоновый сбор: несколько аккаунтов с кошельком в основной валюте параллельно обходят нужные игры.
 * Результат ложится в ту же «измеренную ликвидность», что и замеры из тестов.
 */
async function collectCards(why) {
  if (cardsRun.running) return { error: 'Сбор цен карточек уже идёт' };
  const ids = cardTargets();
  if (!ids.length) return { error: 'Нет игр с известными названиями карточек — сначала обнови данные рынка' };
  const base = CFG.walletCurrency || 'RUB';
  if (!process.env.FARM_FAKE && !scoutCandidates(base).length) return { error: `Нет проверенного аккаунта с кошельком ${base}, из-под которого можно спросить площадку — сначала проверь аккаунты` };
  Object.assign(cardsRun, { running: true, done: 0, total: ids.length, ok: 0, fail: 0, startedAt: Date.now(), finishedAt: 0, games: ids.length, note: '', scouts: 0 });
  log(`Карточки: сбор с площадки начат (${why}) — игр ${ids.length}`);
  (async () => {
    const got = {}, queue = ids.slice(), tries = {}; let halted = '';
    if (process.env.FARM_FAKE) {
      for (const id of ids) { const h = crypto.createHash('md5').update('card' + id).digest(), n = 5 + h[2] % 6; got[id] = { n, cur: 'RUB', names: Array.from({ length: n }, (_, i) => `${id}-Card ${i + 1}`), low: 3 + h[0] / 50, minLow: 3, sell: 50 + h[3] * 4, vol: h[1] % 40, sales30: (h[1] % 40) * 28, med30: 3 + h[0] / 55 }; cardsRun.ok++; cardsRun.done++; }
    } else {
      try { await measureSteamFx(); } catch (e) { log('Курс Steam: замер не удался — ' + (e.message || e)); }
      const worker = async () => {
        let sc = null, bad = 0;
        try {
          while (queue.length && !halted) {
            if (!sc) { sc = await scoutOpen(base); if (!sc) { if (!cardsRun.scouts) halted = `нет аккаунта с кошельком ${base}, который вошёл бы на площадку`; break; } cardsRun.scouts++; }
            const id = queue.shift();
            let again = false;
            try { got[id] = await scanGame(sc, id); cardsRun.ok++; bad = 0; }
            catch (e) {
              const msg = String(e.message || e); cardsRun.fail++; bad++; cardsRun.note = msg.slice(0, 80);
              again = (tries[id] = (tries[id] || 0) + 1) < 2; if (again) queue.push(id);
              if (/сессия не принята/.test(msg)) { scoutBad.add(sc.acc.login); farm.closeSession(sc.s); sc = null; }
              else if (/429/.test(msg)) await farm.sleep(60000 * Math.min(bad, 3));
              if (bad >= 5) { halted = 'остановлено: площадка отвечает ошибками подряд — ' + msg.slice(0, 60); break; }
            }
            if (!again) cardsRun.done++;
            await farm.sleep(SCOUT_PACE);
          }
        } finally { if (sc) farm.closeSession(sc.s); }
      };
      await Promise.all(Array.from({ length: Math.max(1, Math.min(Number(CFG.cardScouts) || 4, Math.ceil(ids.length / 8))) }, (_, i) => farm.sleep(i * 1200).then(worker)));
    }
    let games = 0; const minSeen = {};
    for (const [id, g] of Object.entries(got)) {
      if (!g || !g.n) continue;
      if (g.minLow != null) minSeen[g.cur] = Math.min(minSeen[g.cur] ?? Infinity, g.minLow);
      if (g.low == null) continue;
      const perDay = g.vol != null ? g.vol : g.sales30 != null ? g.sales30 / 30 : 0;
      liquidity[id] = { at: Date.now(), src: 'own', cards: g.n, avgLow: r2(toRub(g.low, g.cur) ?? g.low), volPerCard: Math.round(perDay * 10) / 10, sell: g.sell,
        sales30: g.sales30, med30: g.med30 != null ? r2(toRub(g.med30, g.cur) ?? g.med30) : null };
      const h = cardHist[id] || (cardHist[id] = []); h.push({ at: Date.now(), low: liquidity[id].avgLow, vol: liquidity[id].volPerCard }); if (h.length > 200) h.splice(0, h.length - 200);
      games++;
    }
    mdb.minPrice = { ...(mdb.minPrice || {}) }; for (const [c, v] of Object.entries(minSeen)) mdb.minPrice[c] = games >= 20 ? v : Math.min(mdb.minPrice[c] ?? Infinity, v);
    mdb.at = Date.now(); writeJson(MDB_FILE, mdb);
    writeJson(NAMES_FILE, cardNames); writeJson(LIQ_FILE, liquidity); writeJson(HIST_FILE, cardHist); liqMerged = null; save();
    Object.assign(cardsRun, { running: false, finishedAt: Date.now(), note: halted || cardsRun.note });
    log(`Карточки: сбор с площадки закончен — игр с данными ${games} из ${ids.length}, аккаунтов-разведчиков ${cardsRun.scouts}, сбоев ${cardsRun.fail}${halted ? '; ' + halted : ''}`);
  })().catch((e) => { Object.assign(cardsRun, { running: false, finishedAt: Date.now(), note: String(e.message || e) }); log('Карточки: сбор с площадки упал — ' + (e.message || e)); });
  return { ok: true, msg: `Собираю с площадки историю продаж карточек по ${ids.length} играм — около ${Math.max(1, Math.round(ids.length * 2 * 4 / 60 / (Number(CFG.cardScouts) || 4)))} мин` };
}
const cardsDue = () => !process.env.FARM_FAKE && CFG.backgroundCollect && CFG.cardsEveryHours > 0 && !cardsRun.running && !marketRunning && Date.now() - (cardsRun.finishedAt || cardsRun.startedAt || Object.values(liquidity).filter((l) => l.src === 'own').reduce((m, l) => Math.max(m, l.at), 0)) > CFG.cardsEveryHours * 3600e3 && marketData().d;
setTimeout(() => { if (cardsDue()) collectCards('после запуска'); }, 120e3).unref();
setInterval(() => { if (cardsDue()) collectCards('по расписанию'); }, 10 * 60e3).unref();
function cardsPanel() {
  const own = Object.values(liquidity).filter((l) => l.src === 'own'), last = own.reduce((m, l) => Math.max(m, l.at), 0);
  const state = cardsRun.running ? `идёт: ${nf(cardsRun.done)} из ${nf(cardsRun.total)} игр${cardsRun.fail ? `, сбоев ${nf(cardsRun.fail)}` : ''}` : own.length ? `игр с ценами ${nf(own.length)}, обновлено ${ago(last)}` : 'ещё не собирались';
  return `<div class="panel" style="margin:12px 0"><div class="head"><div><b>Свои цены карточек</b> <span class="mut">· прямо с площадки Steam из-под своих аккаунтов: история продаж карточек — сколько купили за сутки и за 30 дней и по какой цене · ${state}</span></div>
<form style="margin:0" onsubmit="post('/api/cards');return false"><button ${cardsRun.running ? 'disabled' : ''}>${cardsRun.running ? 'Собираю…' : 'Обновить цены карточек'}</button></form></div>
${cardsRun.note && !cardsRun.running ? `<p class="warn" style="margin:6px 0 0">${esc(cardsRun.note)}</p>` : ''}<p class="mut" style="margin:6px 0 0">Собираются карточки наборов из таблицы ниже, верхних игр списка и того, что лежит в инвентарях. Обновляется само раз в ${CFG.cardsEveryHours} ч. Заодно меряется курс Steam по цене ключа TF2 в каждой валюте кошельков.</p></div>`;
}

/** Ликвидность для расчёта: только свои замеры — фоновый сбор с площадки и тесты. Игры без замера остаются «не измерено». */
function liqAll() { return liquidity; }
/** спрос для сборщика рынка: {appid: {s — продаж всех карточек игры за 30 дней, p — цена продажи ₽}} из своих замеров */
function ownDemand() {
  const out = {};
  for (const [id, l] of Object.entries(liquidity)) if (l && l.sales30 != null && l.cards) out[id] = { c: l.cards, s: l.sales30 * l.cards, p: l.med30 || l.avgLow };
  return out;
}
function marketData() {
  if (marketCache && Date.now() - marketCacheAt < (marketRunning ? 5000 : 20000)) return marketCache;
  const sets = readJson(path.join(DIR, 'public', 'sets.json'), {});
  // обычная цена карточки по всей базе: середина и граница, выше которой цене без замера не верим (9 из 10 наборов дешевле)
  const per = Object.values(sets).filter((v) => v[0] > 0 && v[1] > 0).map((v) => v[1] / v[0]).sort((a, b) => a - b);
  const sane = per.length > 200 ? { median: r2(per[Math.floor(per.length * 0.5)]), cap: r2(per[Math.floor(per.length * 0.9)]) } : null;
  marketCache = { d: readJson(path.join(DIR, 'public', 'data.json'), null), sets, sane };
  marketCacheAt = Date.now();
  return marketCache;
}
/** доля аккаунтов, прошедших путь до конца, по своим тестам; пока тестов мало — ближе к осторожному допущению */
function execRate(match) {
  let ok = 0, all = 0;
  for (const t of tests) {
    if (t.status === 'идёт' || (match && !match(t))) continue;
    for (const r of Object.values(t.results || {})) { all++; if (r.step === 'готово') ok++; }
  }
  return { p: (ok + model.PRIOR.execDefault * 4) / (all + 4), n: all };
}
function testEvidence(match) {
  let acc = 0, spent = 0, expected = 0, got = 0, known = 0;
  for (const t of tests) {
    if (!match(t)) continue;
    for (const r of Object.values(t.results || {})) { if (r.step !== 'готово') continue; const rb = (v) => toRub(v, r.cur || CFG.walletCurrency) ?? v; acc++; spent += rb(r.spent || 0); expected += rb(r.expected || 0); if (r.balNow != null && r.balStart != null) { known++; got += rb(r.balNow - r.balStart + (r.spent || 0)); } }
  }
  return acc ? { acc, perAcc: r2((expected - spent) / acc), known, gotPerAcc: known ? r2(got / known) : null } : null;
}
/** все варианты: игры на аккаунтах, наборы и игры магазина Steam, ключи оптовиков */
function marketItems() {
  const { d, sets } = marketData(), out = [];
  const s = summary();
  for (const [id, g] of Object.entries(s.games)) {
    const st = sets[id];
    out.push({ key: 'app:' + id, type: 'owned', name: g.name || (st && st[2]) || 'игра ' + id, cost: 0, costKind: 'none', accountsWith: g.accounts, maxN: g.accounts,
      cards: st ? [{ appid: Number(id), name: g.name, n: st[0], drops: r2(g.cards / Math.max(g.accounts, 1)), setRub: st[1] }] : [],
      test: { kind: 'owned', name: g.name, price: 0, appids: [Number(id)], games: 1 }, match: (t) => t.kind === 'owned' && t.appids.includes(Number(id)) });
  }
  if (d && d.deals) {
    for (const p of d.deals.packs || []) {
      if (!p.cards) continue;
      out.push({ key: 'sub:' + p.id, type: 'steam', name: p.name || 'набор ' + p.id, cost: p.price, costKind: 'wallet', disc: p.disc, link: `https://store.steampowered.com/sub/${p.id}/`,
        cards: p.cards.map((c) => ({ ...c, drops: Math.ceil(c.n / 2) })), test: { kind: 'sub', subid: p.id, name: p.name || 'набор ' + p.id, price: p.price, disc: p.disc, appids: p.appids, games: p.cardGames, profit: p.profit, rev: p.rev }, match: (t) => t.subid === p.id });
    }
    for (const g of d.deals.games || []) {
      out.push({ key: 'sub:' + (g.subid || 'a' + g.appid), type: 'steam', name: g.name, cost: g.price, costKind: 'wallet', disc: g.disc, link: `https://store.steampowered.com/app/${g.appid}/`,
        cards: [{ appid: g.appid, name: g.name, n: g.n, drops: Math.ceil(g.n / 2), setRub: g.setRub }], test: g.subid ? { kind: 'sub', subid: g.subid, name: g.name, price: g.price, disc: g.disc, appids: [g.appid], games: 1, profit: g.profit, rev: g.rev } : null, match: (t) => g.subid && t.subid === g.subid });
    }
  }
  for (const k of (d && d.keys) || []) {
    out.push({ key: `key:${k.shop}|${k.appid}`, type: 'key', name: k.steamName || k.game, cost: k.price, costKind: 'cash', shop: k.shop, link: k.link, stock: Number(k.stock) || null, maxN: Number(k.stock) || null, check: k.check,
      cards: [{ appid: k.appid, name: k.steamName, n: k.n, drops: Math.ceil(k.n / 2), setRub: k.setRub }], test: null, match: () => false });
  }
  return out;
}
function evalItem(it, N, R, glob) {
  const { d, sane } = marketData();
  const own = execRate(it.match), ex = own.n ? own : glob;
  const n = it.maxN ? Math.min(N, it.maxN) : N;
  return { ...model.evaluate(it, n, R, { liq: liqAll(), vol: (d && d.vol) || {}, exec: ex.p, sane }), execN: own.n, capped: n < N };
}
const CH = { market: 'площадка', bots: 'боты' };
const TYPE = { owned: ['уже на аккаунтах', 'ok'], steam: ['магазин Steam', ''], key: ['ключ оптовика', 'warn'] };
const chanceCell = (c) => (c == null ? '<span class="mut">—</span>' : `<span class="${c >= 70 ? 'ok' : c >= 45 ? 'warn' : 'bad'}">${c}%</span>`);
const item64 = (it) => Buffer.from(JSON.stringify(it)).toString('base64');
/** кнопка, открывающая окно запуска теста */
const startBtn = (it, n, label = 'Запустить…') => `<button type="button" class="pri" data-job${n ? '' : ' data-off'}${n && !running() ? '' : ' disabled'} data-item="${item64(it)}" data-name="${esc(it.name)}" data-price="${it.price || 0}" data-max="${n}" data-kind="${it.kind}" data-rev="${it.rev || 0}" data-over="${CFG.maxOverpayPct}" data-sym="${esc(sym(it.cur))}"${n ? '' : ` title="Нет подходящих аккаунтов" data-title="Нет подходящих аккаунтов"`} onclick="openTest(this)">${label}</button>`;
const TEST_DIALOG = () => `<dialog id="dlgTest"><form method="dialog" onsubmit="return submitTest()"><h3></h3>
<div class="form" style="margin:0">${field('Аккаунтов в тест', '<input name="n" type="number" min="1" value="1" oninput="calcTest()" required>')}<span class="mut avail" style="padding-bottom:8px"></span>
<div class="quick" style="padding-bottom:3px"><button type="button" onclick="setN(1)">1</button><button type="button" onclick="setN(10)">10</button><button type="button" onclick="setN(100)">100</button><button type="button" onclick="setN('all')">все</button></div></div>
${field('Что делать с карточками', '<select name="sell" onchange="calcTest()"><option value="market">продать на площадке</option><option value="keep">не продавать — оставить на аккаунтах</option></select>')}
<div class="sum"></div>
<div class="act"><button type="button" onclick="this.closest('dialog').close()">Отмена</button><button class="pri go">Запустить тест</button></div></form></dialog>`;

let marketRunning = false;
function startMarket(why) {
  if (marketRunning) return;
  marketRunning = true;
  if (watcher.setProxies) watcher.setProxies(CFG.marketUseProxies ? marketProxies() : []);
  if (watcher.setRegions) watcher.setRegions(walletRegions());
  if (watcher.setDemand) watcher.setDemand(ownDemand());
  log(`Рынок: сбор данных начат (${why})`); watcher.runOnce().finally(() => { marketRunning = false; marketCache = null; notifyNews().catch(() => {}); log('Рынок: сбор данных закончен'); if (!process.env.FARM_FAKE) setTimeout(() => collectCards('после сбора рынка'), 5000); });
}
// сам обновляет данные рынка: при запуске, если они устарели, и дальше по расписанию
setInterval(() => {
  if (!CFG.backgroundCollect || !CFG.marketEveryHours || marketRunning || process.env.FARM_FAKE || running()) return;   // пока идёт задание по аккаунтам, рынок сам не стартует — не делим с ним прокси
  const d = marketData().d;
  if (!d || Date.now() - d.updated > CFG.marketEveryHours * 3600e3) startMarket('по расписанию');
}, 60e3).unref();
function marketProgress() {
  const st = watcher.status ? watcher.status() : { running: marketRunning };
  if (!marketRunning && !st.running) return '';
  const pct = Math.round(((st.step || 0) - 0.5) / (st.steps || 8) * 100);
  return `<div class="panel"><div><b>Идёт сбор данных</b> — шаг ${st.step || 1} из ${st.steps || 8}: ${esc(st.stage || 'начало')}${st.detail ? ` · <span class="mut">${esc(st.detail)}</span>` : ''}</div><div class="bar"><i style="width:${Math.max(3, pct)}%"></i></div>
<div class="mut">${st.startedAt ? 'идёт ' + dur(Date.now() - st.startedAt) + ' · ' : ''}первый сбор занимает 25–30 минут, следующие быстрее. Страницу можно закрыть — сбор продолжится, список появится сам.</div></div><script>setTimeout(function(){if(!dirty)location.reload()},15000)</script>`;
}
function ratesPanel(R, d) {
  const b = d && d.bots;
  const way = (w) => (w === 'ticket' ? 'билетами' : 'ключами');
  const inTxt = R.fundWith === 'ticket' ? `билет у продавца ${nf(R.ticketBuy)} ₽ → на площадке ${nf(R.ticketMarket)} ₽ (${R.ticketMarketSource})` : `ключ у продавца ${nf(R.keyBuy)} ₽ → на площадке ${nf(R.keyMarket)} ₽ (${R.keyMarketSource})`;
  const outTxt = R.cashWith === 'ticket' ? `билет с площадки ${nf(R.ticketMarket)} ₽ → сдать за ${nf(R.ticketSell)} ₽` : `ключ с площадки ${nf(R.keyMarket)} ₽ → сдать за ${nf(R.keySell)} ₽`;
  const alt = (v) => (Number.isFinite(v) && v > 0 ? nf(v, 2) + ' ₽' : 'нет');
  return `<div class="cards">${card(`${nf(R.cashPerWallet, 2)} ₽`, `стоит 1 ₽ на кошельке, если заводить ${way(R.fundWith)} · ${inTxt} · ${R.fundWith === 'ticket' ? 'ключами' : 'билетами'} вышло бы ${alt(R.fundWith === 'ticket' ? R.inKey : R.inTicket)}`)}
${card(`${nf(R.walletToCash, 2)} ₽`, `даёт 1 ₽ кошелька, если выводить ${way(R.cashWith)} · ${outTxt} · ${R.cashWith === 'ticket' ? 'ключами' : 'билетами'} вышло бы ${alt(R.cashWith === 'ticket' ? R.outKey : R.outTicket)}`)}
${card(`${nf(R.botRate, 1)} наборов`, `боты берут за ключ · ${R.botRateSource}${b && b.live ? ` · ботов ${nf(b.count)}, лучший курс ${b.best}` : ''}`)}
${card(`${nf(R.botsCount * R.botCap * model.PRIOR.botShare)} наборов`, `одной игры боты возьмут сразу · за ${nf(R.botDays)} дней — около ${nf(R.botsCount * R.botCap * model.PRIOR.botShare * (1 + R.botDays / model.PRIOR.botRefillDays))}`)}</div>`;
}
/**
 * Сводка для разбора: всё, что нужно, чтобы понять состояние дел, одним текстом и без секретов —
 * ни паролей, ни maFile, ни прокси. Пишется в папку report/ раз в две минуты и отдаётся по /report.txt.
 */
function buildReport() {
  const L = [], s = summary(), { d } = marketData(), ln = (...a) => L.push(a.join(' '));
  const rub = (x) => nf(x, 2) + ' ₽';
  ln(`steamfarm ${VERSION} · ${new Date().toISOString().slice(0, 19).replace('T', ' ')} UTC · ${process.platform} · node ${process.version}`);
  ln(`\n== ЗАДАНИЕ ==`);
  if (job && !job.finishedAt) ln(`${job.type}: ${job.done} из ${job.total}, успешно ${job.ok}, с ошибкой ${job.fail}, повторов ${job.retried || 0}, помогло ${job.fixed || 0}, идёт ${dur(Date.now() - job.startedAt)}`); else ln('сейчас ничего не идёт');
  ln(`рынок: ${marketRunning ? 'идёт сбор — ' + JSON.stringify(watcher.status ? watcher.status() : {}) : d ? 'данные от ' + ago(d.updated) : 'данных нет'}`);
  ln(`\n== АККАУНТЫ ==`);
  ln(`всего ${s.total}, рабочих ${s.ok}, с ошибкой ${s.error}, не проверено ${s.fresh}, без maFile ${s.noSecret}, с ограничением ${s.limited}, прокси ${s.proxies}, без прокси ${s.noProxy}`);
  ln('ошибки проверки: ' + (Object.entries(s.errors).sort((a, b) => b[1] - a[1]).slice(0, 12).map(([e, n]) => `${e} — ${n}`).join('; ') || 'нет'));
  ln(`\n== ДЕНЬГИ И КАРТОЧКИ ==`);
  ln(`кошельки: ${rub(s.walletRub)} на ${s.withBalance} акк.`);
  ln(`карточки в инвентаре: ${s.invCards} шт. на ${s.invAccounts} акк., ${rub(s.invRub)}`);
  { const m = marketStats(); ln(`торговая площадка: открыта у ${m.yes} акк. (${rub(m.yesRub)}, с балансом от 21 ₽ — ${m.yes21}), закрыта у ${m.no} (${rub(m.noRub)}), непонятный ответ ${m.unknown}, не смотрели ${m.notChecked}, задержка обменов у ${m.cooldown}`); const un = accounts.find((a) => a.market && !a.market.known); if (un) ln('  пример непонятного ответа: ' + un.market.note); }
  { const f = accounts.filter((x) => x.wallet && (toRub(x.wallet.balance, x.wallet.currency) || 0) >= 21), k = f.filter((x) => x.market && x.market.known), b = f.filter((x) => x.badge730), lv = [0, 1, 2, 3, 4, 5].map((n) => b.filter((x) => Math.min(5, x.badge730.level) === n).length);
    const sum = (arr) => r2(arr.reduce((n, x) => n + (toRub(x.wallet.balance, x.wallet.currency) || 0), 0));
    ln(`аккаунты с балансом от 21 ₽ (${f.length}): площадка открыта у ${k.filter((x) => x.market.allowed).length} (${sum(k.filter((x) => x.market.allowed))} ₽), закрыта у ${k.filter((x) => !x.market.allowed).length} (${sum(k.filter((x) => !x.market.allowed))} ₽), ответ не разобран у ${f.filter((x) => x.market && !x.market.known).length}, не смотрели ${f.filter((x) => !x.market).length}; причины закрытия: ${Object.entries(k.filter((x) => !x.market.allowed).reduce((m, x) => { const r = String(x.market.reason ?? x.market.note ?? '?'); m[r] = (m[r] || 0) + 1; return m; }, {})).map(([r, n]) => `${r} — ${n}`).join(', ') || 'нет'}; значок CS2 по уровням 0–5: ${lv.join('/')} (смотрели ${b.length})`); }
  { // ступени баланса: сколько значков CS2 (около 17 ₽ за набор карточек) или дешёвых наборов (около 11 ₽) можно оплатить с кошелька
    const SET = 17, CHEAP = 11, rub = (x) => (x.wallet && x.wallet.balance > 0 ? toRub(x.wallet.balance, x.wallet.currency) || 0 : 0), ok = accounts.filter((x) => x.status === 'ok' && rub(x) > 0);
    const tier = (lo, hi) => ok.filter((x) => rub(x) >= lo && rub(x) < hi), mk = (arr) => { const k = arr.filter((x) => x.market && x.market.known); return `площадка: открыта ${k.filter((x) => x.market.allowed).length}, закрыта ${k.filter((x) => !x.market.allowed).length}, неизвестно ${arr.length - k.length}`; };
    const sumR = (arr) => Math.round(arr.reduce((n, x) => n + rub(x), 0)), byCur = (arr) => Object.entries(arr.reduce((m, x) => { m[x.wallet.currency] = (m[x.wallet.currency] || 0) + 1; return m; }, {})).sort((a, b) => b[1] - a[1]).map(([c, n]) => `${c} ${n}`).join(', ');
    ln(`\n== СТУПЕНИ БАЛАНСА (в рублях по курсу Steam) ==`);
    for (const [name, lo, hi] of [['от 85 ₽ (5 значков CS2)', 85, Infinity], ['51–85 ₽ (3–4 значка)', 51, 85], ['34–51 ₽ (2 значка)', 34, 51], ['17–34 ₽ (1 значок)', SET, 34], ['11–17 ₽ (только дешёвый набор)', CHEAP, SET], ['5–11 ₽', 5, CHEAP], ['меньше 5 ₽', 0.0001, 5]]) { const t = tier(lo, hi); ln(`  ${name}: ${t.length} акк., ${sumR(t)} ₽; ${byCur(t) || '—'}; ${mk(t)}`); }
    const can = ok.filter((x) => rub(x) >= SET), crafts = can.reduce((n, x) => n + Math.min(5, Math.floor(rub(x) / SET)), 0), cheap = tier(CHEAP, SET);
    ln(`  итого: значков CS2 можно оплатить ${crafts} (на ${crafts * SET} ₽) с ${can.length} акк.; дешёвых наборов — ещё ${cheap.length} (на ${cheap.length * CHEAP} ₽); останется мелочью около ${Math.round(sumR(ok) - crafts * SET - cheap.length * CHEAP)} ₽`);
    const unk = accounts.filter((x) => x.market && !x.market.known).reduce((m, x) => { const k = String(x.market.note || '?').replace(/\d{5,}/g, '#').slice(0, 40); m[k] = (m[k] || 0) + 1; return m; }, {});
    ln(`  площадка, непонятные ответы по видам: ${Object.entries(unk).sort((a, b) => b[1] - a[1]).slice(0, 6).map(([k, n]) => `${k} — ${n}`).join('; ') || 'нет'}`);
  }
  ln(`ещё можно выбить: ${s.dropsLeft} карточек на ${s.withDrops} акк., ${rub(s.dropsRub)}; просмотрено ${s.scanned} акк.`);
  const B = [0, 1, 3, 10, 21, 50, 200, Infinity], by = {};
  for (const a of accounts) {
    if (!a.wallet || !(a.wallet.balance > 0)) continue;
    const c = a.wallet.currency || '?', r = toRub(a.wallet.balance, c), o = by[c] || (by[c] = { n: 0, sum: 0, rub: 0, b: B.slice(1).map(() => [0, 0]) });
    o.n++; o.sum += a.wallet.balance; if (r == null) continue; o.rub += r;
    const i = B.findIndex((x, k) => k > 0 && r < x) - 1; o.b[i][0]++; o.b[i][1] += r;
  }
  ln('по валютам (аккаунтов; сумма; в рублях; курс; источник курса):');
  for (const [c, o] of Object.entries(by).sort((x, y) => y[1].rub - x[1].rub)) {
    ln(`  ${c}: ${o.n} акк.; ${nf(o.sum, 2)}; ${rub(o.rub)}; 1 ${c} = ${fxRate(c) == null ? '?' : +fxRate(c).toPrecision(5)} ₽; ${c === 'RUB' ? '—' : steamRate(c) != null ? 'Steam' : fx.rub[c] != null ? 'Банк России' : 'запасной'}`);
    ln('     по размеру баланса в ₽ [<1 | 1–3 | 3–10 | 10–21 | 21–50 | 50–200 | 200+]: ' + o.b.map(([n, r]) => `${n} акк./${nf(r)} ₽`).join(' | '));
  }
  ln(`\n== ИГРЫ НА АККАУНТАХ (невыбитые и в инвентаре) ==`);
  for (const [id, g] of Object.entries(s.games).sort((a, b) => (b[1].cards + b[1].inv) - (a[1].cards + a[1].inv)).slice(0, 25)) ln(`  ${id} ${g.name || (marketData().sets[id] || [])[2] || ''}: на ${g.accounts} акк. осталось ${g.cards}, в инвентаре ${g.inv}, карточка ≈ ${cardRub(id) == null ? '?' : cardRub(id)} ₽`);
  ln(`\n== НАБОРЫ ПО РЕГИОНАМ ==`);
  const packs = ((d && d.deals && d.deals.packs) || []).filter((p) => p.appids);
  for (const p of packs.slice(0, 25)) {
    const cells = [['RUB', { local: p.price }], ...Object.entries(p.regions || {})].map(([c, rg]) => {
      const rate = fxRate(c); if (!rg || rg.local == null || rate == null) return `${c}: ${(rg && rg.note) || 'нет'}`;
      const n = eligible({ kind: 'sub', price: rg.local, cur: c }).length;
      return `${c}: ${nf(rg.local, 2)} (≈${nf(rg.local * rate, 2)} ₽), могут купить ${n}`;
    });
    ln(`  sub/${p.id} ${p.name} · игр с карточками ${p.cardGames} · карточки дадут ${rub(p.rev)} · скидка ${p.disc}% · ${cells.join(' · ')}`);
    ln('     ' + (p.cards || []).map((c) => { const l = liqAll()[c.appid]; return `${c.appid} ${c.name}: набор ${c.n} шт./${c.setRub} ₽, ${l ? `замер: ${l.avgLow} ₽, ${l.volPerCard}/сут${l.sales30 != null ? `, за 30 дней ${l.sales30} продаж на карточку` : ''}${l.sell != null ? `, лотов ${l.sell}` : ''}` : 'продажи неизвестны'}`; }).join('; '));
  }
  if (!packs.length) ln('  данных о наборах нет');
  ln(`ключ TF2 (свой замер): ${mdb.tf2 && mdb.tf2.key ? mdb.tf2.key.rub + ' ₽, продаж за сутки ' + mdb.tf2.key.sales + ', ' + ago(mdb.tf2.key.at) : 'нет'}; билет: ${mdb.tf2 && mdb.tf2.ticket ? mdb.tf2.ticket.rub + ' ₽' : 'нет'}; минимальная цена лота (какую видели): ${['RUB', 'UAH', 'IDR', 'JPY'].map((c) => c + ' ' + ((mdb.minPrice || {})[c] ?? '?')).join(', ')}`);
  { const own = Object.values(liquidity).filter((l) => l.src === 'own'); ln(`свой сбор цен карточек: игр ${own.length}, последний ${own.length ? ago(own.reduce((m, l) => Math.max(m, l.at), 0)) : 'не было'}; сейчас ${cardsRun.running ? `идёт ${cardsRun.done}/${cardsRun.total}` : 'не идёт'}; удачных ${cardsRun.ok}, сбоев ${cardsRun.fail}${cardsRun.note ? '; ' + cardsRun.note : ''}; разведчиков ${cardsRun.scouts}; названий карточек по ${Object.keys(cardNames).length} играм`); }
  ln(`курсы Steam: ${fx.steam ? 'свой замер по ключу TF2, ' + ago(fx.steamAt) + ' — ' + Object.entries(fx.steam).map(([c, v]) => `${c} ${+v.toPrecision(4)}`).join(', ') : 'нет'}; продажи за 30 дней: игр ${Object.values(liquidity).filter((l) => l.sales30 != null).length}`);
  ln(`\n== ИСТОЧНИКИ ДАННЫХ РЫНКА ==`);
  for (const [k, v] of Object.entries((d && d.sources) || {})) ln(`  ${v.ok ? 'OK ' : 'НЕТ'} ${k}: ${v.note}`);
  { const t = farm.traffic, mb = (n) => (n / 1048576).toFixed(1); ln(`\n== ТРАФИК ЧЕРЕЗ ПРОКСИ (веб-запросы программы с ${new Date(t.since).toISOString().slice(5, 16).replace('T', ' ')} UTC) ==`); ln(`всего ${mb(t.total)} МБ; ${Object.entries(t.by).sort((a, b) => b[1].bytes - a[1].bytes).map(([k, v]) => `${k}: ${mb(v.bytes)} МБ за ${v.n} запр.`).join('; ') || 'запросов не было'}`); ln(`по проводу всего ${mb(farm.wireTotal())} МБ за ${farm.wire.conns} соединений с прокси (точный счёт: веб-запросы + вход аккаунтов + связь со Steam)`); ln(`новых соединений ${t.conns || 0} (по ~8 КБ каждое, уже в сумме); не учтено: вход аккаунтов и их постоянная связь со Steam во время фарма`); if (proxyHeal.at) ln(`самолечение прокси: перепроверено ${proxyHeal.tested}, не отвечают ${proxyHeal.bad}, пересажено аккаунтов ${proxyHeal.moved}${proxyHeal.note ? '; ' + proxyHeal.note : ''}`); }
  { const sl = schemesList(); ln(`\n== СПОСОБЫ (цены ${sl.at ? 'от ' + ago(sl.at) : 'ручной замер, не обновлялись'}) ==`); for (const x of sl.list) ln(`  ${x.name}: затраты ${r2(x.cost)} ₽, выход ${r2(x.out)} ₽, ${x.pct == null ? '—' : (x.pct > 0 ? '+' : '') + x.pct + '%'}; ${x.fit}; ${x.time}; ${x.traffic}; ${x.state[0]}`); }
  { const cs = claimSummary(); if (Object.keys(cs).length) { ln(`\n== ЗАБРАТЬ БЕСПЛАТНОЕ ==`); for (const [k, b] of Object.entries(cs)) ln(`  ${k}: аккаунтов ${b.n}, лицензия выдана ${b.lic}, сервер предметов ответил ${b.welcome}, с предметами ${b.withItems}; предметы: ${Object.entries(b.items).sort((x, y) => y[1] - x[1]).slice(0, 8).map(([i, n]) => i + ' ×' + n).join(', ') || '—'}; ошибки: ${Object.entries(b.err).sort((x, y) => y[1] - x[1]).slice(0, 4).map(([e, n]) => e + ' ×' + n).join('; ') || 'нет'}`); } }
  { const v = watchView(); ln(`\n== РАДАР ЦЕН ==`); if (!v.today) ln('снимков ещё нет'); else { ln(`снимок ${v.today}, дней истории ${v.days}, предметов ${v.rows.length}, игр ${v.games}${watch.note ? '; ' + watch.note : ''}${watchRun.running ? `; идёт съём: ${watchRun.done} из ${watchRun.total}, получено ${watchRun.ok}${watchRun.note ? ', ' + watchRun.note : ''}` : ''}`); for (const x of v.core) ln(`  ${x.label} (${x.hash}): мин. лот ${x.price} ₽, лучшая заявка ${x.bid} ₽, лотов ${x.vol} (по мин. цене ${x.atMin}), заявок ${x.buy}${x.ratio ? ', к прошлым неделям ×' + x.ratio.toFixed(2) : ''}`); if (v.nuk.length) ln(`  NukGames: ${v.nuk.length} карточек, сумма ${r2(v.nuk.reduce((n, x) => n + x.price, 0))} ₽, по играм: ${[...WATCH_FULL].map((id) => { const c = v.nuk.filter((x) => x.game === id); return id + ' — ' + (c.length ? r2(c.reduce((n, x) => n + x.price, 0) / c.length) + ' ₽ × ' + c.length + ', лотов ' + Math.round(c.reduce((n, x) => n + x.vol, 0) / c.length) + ', по мин. цене ' + Math.round(c.reduce((n, x) => n + (x.atMin || 0), 0) / c.length) : 'нет данных'); }).join('; ')}`); for (const g of v.up) ln(`  ВСПЛЕСК игра ${g.game}: ${r2(g.price)} ₽, ×${g.ratio.toFixed(1)} к прошлым неделям, лотов ${g.vol}`); for (const g of v.down) ln(`  падение игра ${g.game}: ${r2(g.price)} ₽, ×${g.ratio.toFixed(2)}`); } }
  ln(`\n== КРАФТ ЗНАЧКОВ ==`);
  if (!craftLog.length) ln('не запускался');
  for (const c of craftLog.slice(-12)) ln(`  ${new Date(c.at).toISOString().slice(5, 16).replace('T', ' ')} ${c.login}: игра ${c.appid}, куплено карточек ${c.bought}, потрачено ${c.spent ?? '?'}, значок ${c.crafted ? 'скрафчен' : 'нет'}, выпало: ${(c.got || c.drops || []).join(', ') || '—'}, самоцветов ${c.gems}; шаги: ${c.steps.slice(-4).join(' → ')}`);
  ln(`\n== ТЕСТЫ ==`);
  for (const t of tests.slice(0, 10)) { const o = testTotals(t); ln(`  ${dt(t.createdAt)} ${t.name} [${t.cur || 'свои игры'}] ${t.status}: прошло ${o.done} из ${o.accounts}, ошибок ${o.errors}, потрачено ${rub(o.spent)}, выбито ${o.dropped}, выставлено ${o.listed} на ${rub(o.expected)}, пришло ${o.actualKnown ? rub(o.actualRevenue) : '?'}`); for (const [l, r] of Object.entries(t.results || {}).filter(([, r]) => r.error).slice(0, 5)) ln(`      ${l}: ${r.error}`); }
  if (!tests.length) ln('  тестов не было');
  ln(`\n== ПОСЛЕДНИЕ ОПЕРАЦИИ ==`);
  for (const j of jobsHistory.slice(0, 8)) { ln(`  ${dt(j.startedAt)} ${j.type}: ${j.done} из ${j.total}, успешно ${j.ok}, с ошибкой ${j.fail}, повторов ${j.retried || 0}/${j.fixed || 0}${j.stopped ? ', остановлено' : ''}`); const e = Object.entries(j.errors || {}).sort((a, b) => b[1] - a[1]).slice(0, 8); if (e.length) ln('      ' + e.map(([k, n]) => `${k} — ${n}`).join('; ')); }
  ln(`\n== НАСТРОЙКИ ==`);
  ln('  ' + Object.entries(CFG).filter(([k]) => !/token|password|secret|proxy$|tgChat/i.test(k)).map(([k, v]) => `${k}=${typeof v === 'object' ? JSON.stringify(v) : v}`).join(', '));
  ln(`\n== ЖУРНАЛ (последние 200 строк) ==`);
  for (const x of logLines.slice(-200)) ln(x);
  // на всякий случай вычищаем всё, что похоже на данные входа в прокси
  return L.join('\n').replace(/[^\s:@\/]+:[^\s:@\/]+@(?=[\w.-]+:\d+)/g, '***:***@') + '\n';
}
const REPORT_DIR = path.join(DIR, 'report');
function writeReport() { try { fs.mkdirSync(REPORT_DIR, { recursive: true }); fs.writeFileSync(path.join(REPORT_DIR, 'report.txt'), buildReport()); } catch (e) { /* сводка не должна ронять программу */ } }
setTimeout(writeReport, 15000).unref(); setInterval(writeReport, 120e3).unref();

/** одни и те же наборы в разных регионах: цена в валюте кошелька, в рублях по курсу Steam, итог на кошельке и сколько аккаунтов могут купить */
function regionPanel() {
  const { d } = marketData();
  const packs = ((d && d.deals && d.deals.packs) || []).filter((p) => p.regions && Object.keys(p.regions).length && p.appids);
  const curs = [...new Set(packs.flatMap((p) => Object.keys(p.regions)))];
  if (!packs.length || !curs.length) return '';
  const cell = (p, cur) => {
    const ru = cur === 'RUB', rg = ru ? { local: p.price, disc: p.disc } : p.regions[cur], rate = fxRate(cur);
    if (!rg) return '<td class="mut">—</td>';
    if (rg.local == null || rate == null) return `<td class="mut">${esc(rg.note || 'курс неизвестен')}</td>`;
    const rub = rg.local * rate, profit = p.rev - rub, diff = ru ? 0 : Math.round((rub / p.price - 1) * 100);
    const it = { kind: 'sub', subid: p.id, name: ru ? p.name : `${p.name} · ${cur}`, price: rg.local, cur, disc: rg.disc, appids: p.appids, games: p.cardGames, rev: r2(p.rev / rate), profit: r2(profit / rate) };
    const n = eligible(it).length, os = ownStats(it);
    return `<td><div>${money(rg.local, cur)}${ru ? '' : ` <span class="mut">≈ ${nf(rub, 2)} ₽</span> <span class="${diff < -3 ? 'ok' : diff > 3 ? 'bad' : 'mut'}">${diff > 0 ? '+' : ''}${diff}%</span>`}</div>
<div class="${profit > 0 ? 'ok' : 'bad'}" style="font-size:12px">на кошельке ${signed(profit)}</div><div style="margin-top:4px"><span class="mut" style="font-size:12px" title="Аккаунты с деньгами на набор, у которых ещё не все его игры">могут купить: ${nf(n)}${os.all ? ` · <span class="bad" title="У этих аккаунтов все игры набора уже есть">уже есть у ${nf(os.all)}</span>` : ''}${os.unknown ? ` · <span class="warn" title="Список игр этих аккаунтов ещё не читали">не сверено ${nf(os.unknown)}</span>` : ''}</span> ${n ? startBtn(it, n, 'Тест…') : ''}</div></td>`;
  };
  const best = (p) => Math.max(...['RUB', ...curs].map((c) => { const rg = c === 'RUB' ? { local: p.price } : p.regions[c], rate = fxRate(c); return rg && rg.local != null && rate ? p.rev - rg.local * rate : -1e9; }));
  const rows = packs.slice().sort((a, b) => best(b) - best(a)).slice(0, 20);
  const fxLine = curs.map((c) => { const st = steamRate(c), ref = refRate(c); return st ? `1 ${c} = ${+st.toPrecision(4)} ₽ по курсу Steam${fx.steam && fx.steam[c] && steamRate(c) === fx.steam[c] ? ' <span class="mut">· свой замер</span>' : ' <span class="mut">· по цене ключа</span>'}${ref ? ` <span class="mut">(Банк России ${+ref.toPrecision(4)}, разница ${Math.round((st / ref - 1) * 100)}%)</span>` : ''}` : `1 ${c} ≈ ${ref ? +ref.toPrecision(4) : '?'} ₽ <span class="warn">курс Steam не получен, взят обычный</span>`; }).join(' · ');
  return `<h2>Наборы по регионам</h2>
<p class="sub">Один и тот же набор стоит в регионах по-разному: цену в каждой валюте издатель ставит сам. Рубли — по внутреннему курсу площадки Steam (его раз в сутки обновляет сам Steam; меряем сами: цена ключа TF2 у аккаунтов с кошельками в разных валютах). Процент — насколько набор дороже или дешевле российского. «На кошельке» — карточки по ценам базы минус набор, в рублях; сами деньги останутся в валюте аккаунта.</p>
<p style="margin:0 0 8px">${fxLine}</p>
<div class="wrap"><table class="tight"><tr><th>Набор</th><th class="n">Карточки дадут</th><th>RUB</th>${curs.map((c) => `<th>${esc(c)}</th>`).join('')}</tr>
${rows.map((p) => `<tr><td><a href="/deal?k=${encodeURIComponent('sub:' + p.id)}">${esc(p.name || 'набор ' + p.id)}</a> <span class="mut">· ${p.cardGames} игр</span>${p.ends ? `<div class="${p.ends - Date.now() < 86400e3 ? 'warn' : 'mut'}" style="font-size:12px">скидка до ${dt(p.ends)}</div>` : ''}</td><td class="n">${money(p.rev, 'RUB')}</td>${cell(p, 'RUB')}${curs.map((c) => cell(p, c)).join('')}</tr>`).join('')}</table></div>`;
}
function pageMarket(q) {
  const { d } = marketData(), R = ratesNow(d), glob = execRate(null);
  const N = Math.max(1, Math.min(1e6, Math.floor(+q.get('n') || 100)));
  const type = q.get('type') || '', ch = q.get('ch') || '', find = (q.get('q') || '').trim().toLowerCase(), sort = q.get('s') || 'total';
  const minp = +q.get('minp') || 0, minc = +q.get('minc') || 0, plus = q.get('plus') !== '0', meas = q.get('meas') === '1', sus = q.get('sus') === '1', dem = q.get('dem') === '1';
  const LQ = liqAll();
  /** спрос на самую слабую игру варианта: продаж одной карточки в сутки; null — неизвестно */
  const demand = (it) => { let m = null, tr = null; for (const c of it.cards) { const l = LQ[c.appid]; if (!l || l.volPerCard == null) return { v: null, tr: null }; if (m == null || l.volPerCard < m) { m = l.volPerCard; tr = l.sales7 != null && l.sales30 > 20 ? (l.sales7 / 7) / (l.sales30 / 30) : null; } } return { v: m, tr }; };
  const all = marketItems();
  let rows = all.filter((it) => it.cards.length).map((it) => { const e = evalItem(it, N, R, glob), c = ch ? e.channels.find((x) => x.id === ch) : e.best; return { it, e, c, dm: demand(it) }; });
  const cnt = { owned: 0, steam: 0, key: 0 }; for (const r of rows) cnt[r.it.type]++;
  if (type) rows = rows.filter((r) => r.it.type === type);
  if (find) rows = rows.filter((r) => r.it.name.toLowerCase().includes(find) || r.it.cards.some((c) => String(c.name || '').toLowerCase().includes(find)));
  if (plus) rows = rows.filter((r) => r.c.ev > 0);
  if (minp) rows = rows.filter((r) => r.c.ev >= minp);
  if (minc) rows = rows.filter((r) => (r.c.chance || 0) >= minc);
  if (meas) rows = rows.filter((r) => r.e.measured);
  if (dem) rows = rows.filter((r) => r.dm.v != null && r.dm.v >= 1);
  const susN = rows.filter((r) => r.e.suspect.length).length;
  if (!sus) rows = rows.filter((r) => !r.e.suspect.length || r.c.id !== 'market');
  const val = { total: (r) => r.c.ev * r.e.N, acc: (r) => r.c.ev, chance: (r) => r.c.chance || 0, roi: (r) => (r.c.roi == null ? 1e9 : r.c.roi), cap: (r) => (r.c.capAcc == null ? 1e12 : r.c.capAcc), demand: (r) => (r.dm.v == null ? -1 : r.dm.v) }[sort] || ((r) => r.c.ev * r.e.N);
  rows.sort((a, b) => val(b) - val(a));
  const shown = rows.slice(0, 200);
  const qs = (o) => '/market?' + new URLSearchParams(Object.entries({ n: N === 100 ? '' : N, type, ch, q: find, s: sort === 'total' ? '' : sort, minp: minp || '', minc: minc || '', plus: plus ? '' : '0', meas: meas ? '1' : '', sus: sus ? '1' : '', dem: dem ? '1' : '', ...o }).filter(([, v]) => v !== '' && v != null)).toString();
  const noSets = all.filter((it) => !it.cards.length).length;
  const chCell = (r, id) => { const c = r.e.channels.find((x) => x.id === id); return `<td class="n ${c.ev > 0 ? (c.id === r.c.id ? 'ok' : '') : 'mut'}"${c.id === r.c.id ? ' style="font-weight:600"' : ''}>${signed(c.ev)}${c.over ? ' <span class="warn" title="Столько аккаунтов этот канал не переварит — цена или объём просядут">▼</span>' : ''}</td>`; };
  const table = shown.length ? `<table class="tight"><tr><th>Игра или набор</th><th>Откуда</th><th class="n">Затраты</th><th class="n">Площадка</th><th class="n">Боты</th><th>Лучше сливать</th><th class="n">Шанс</th><th class="n" title="Сколько раз в сутки обычно покупают одну карточку самой слабой игры — среднее по настоящим продажам с октября 2025 по 3 декабря 2026. Свежее данных нет">Спрос, шт/сут</th><th class="n">Держит акк.</th><th class="n">Итого</th></tr>
${shown.map((r) => { const { it, e, c } = r; return `<tr><td><a href="/deal?k=${encodeURIComponent(it.key)}&n=${N}">${esc(it.name)}</a>${it.cards.length > 1 ? ` <span class="mut">· ${it.cards.length} игр</span>` : ''}${e.suspect.length ? ` <span class="warn" title="Цена карточки в базе ${nf(e.suspect[0].raw, 2)} ₽ при обычных ${nf(marketData().sane.median, 2)} ₽ — в расчёт взято ${nf(e.suspect[0].used, 2)} ₽">⚠</span>` : e.measured ? '' : ' <span class="mut" title="Ликвидность не измерена — оценка грубая">≈</span>'}</td>
<td>${badge(TYPE[it.type][0], TYPE[it.type][1])}${it.disc ? `<span class="mut">−${it.disc}%</span>` : ''}</td>
<td class="n">${e.cost ? money(e.cost) : '<span class="mut">0</span>'}</td>${chCell(r, 'market')}${chCell(r, 'bots')}
<td>${c.ev > 0 ? badge(CH[c.id], 'ok') + `<span class="mut">~${c.days} дн</span>` : badge('всё в минус', 'bad')}</td><td class="n">${chanceCell(c.chance)}</td><td class="n ${r.dm.v == null ? 'mut' : r.dm.v >= 1 ? 'ok' : r.dm.v > 0 ? 'warn' : 'bad'}">${r.dm.v == null ? '?' : nf(r.dm.v, r.dm.v < 10 ? 1 : 0)}${r.dm.tr == null ? '' : r.dm.tr > 1.3 ? ' <span class="ok" title="За последнюю неделю покупают чаще, чем в среднем за месяц">↑</span>' : r.dm.tr < 0.7 ? ' <span class="bad" title="За последнюю неделю покупают реже, чем в среднем за месяц">↓</span>' : ''}</td>
<td class="n ${c.over ? 'warn' : ''}">${c.capAcc == null ? '' : nf(c.capAcc)}</td><td class="n ${c.ev > 0 ? 'ok' : 'bad'}">${signed(c.ev * e.N)}${e.capped ? `<div class="mut" style="font-size:12px">есть только ${nf(e.N)}</div>` : ''}</td></tr>`; }).join('')}</table>` : '';
  return page('Рынок', '/market', `<h1>Рынок</h1>
<p class="sub">Что сейчас выгодно брать, каким путём сливать карточки и с каким шансом это сойдётся. Всё пересчитано в рубли «живыми деньгами» на один аккаунт.</p>
<form class="form" onsubmit="post('/api/market');return false"><button class="pri"${marketRunning ? ' disabled' : ''}>${marketRunning ? 'Идёт сбор данных…' : 'Обновить данные'}</button>
<span class="mut" style="padding-bottom:8px">${d ? 'обновлены ' + ago(d.updated) : 'данных ещё нет'}${marketRunning ? '' : CFG.marketEveryHours ? ` · сама обновляет каждые ${CFG.marketEveryHours} ч` : ' · автообновление выключено'}</span></form>
${marketProgress()}
<p class="${CFG.marketUseProxies && proxies.length ? 'mut' : 'warn'}" style="margin:8px 0 0">${CFG.marketUseProxies && proxies.length ? `Запросы к Steam идут через ${nf(marketProxies().length)} прокси по очереди: адрес, упёршийся в лимит, отдыхает 10 минут.` : proxies.length ? 'Рынок ходит в Steam напрямую с твоего адреса — прокси для него выключены в настройках.' : 'Прокси не загружены: рынок ходит в Steam с твоего адреса и будет упираться в лимиты. Добавь прокси во вкладке «Аккаунты».'}</p>

<h2>Курсы, на которых стоит расчёт</h2>
${ratesPanel(R, d)}
<p class="mut" style="margin:8px 0 0">Цену, по которой ты берёшь и сдаёшь ключ за деньги, программа узнать не может — она задаётся <a href="/settings#model">в настройках</a>. Остальное берётся из данных.</p>

${cardsPanel()}
${newsPanel()}
${regionPanel()}

<h2>Варианты</h2>
<div class="chips">${[['', 'все', cnt.owned + cnt.steam + cnt.key], ['owned', 'уже на аккаунтах', cnt.owned], ['steam', 'магазин Steam', cnt.steam], ['key', 'ключи оптовиков', cnt.key]].map(([v, t, n]) => `<a class="chip${v === type ? ' on' : ''}" href="${qs({ type: v })}">${t}<b>${nf(n)}</b></a>`).join('')}
<a class="chip${plus ? ' on' : ''}" href="${qs({ plus: plus ? '0' : '' })}">только в плюс</a><a class="chip${meas ? ' on' : ''}" href="${qs({ meas: meas ? '' : '1' })}">ликвидность известна</a><a class="chip${dem ? ' on' : ''}" href="${qs({ dem: dem ? '' : '1' })}" title="Каждую карточку обычно покупают хотя бы раз в сутки — среднее по продажам до 3 декабря 2026">есть спрос</a><a class="chip${sus ? ' on' : ''}" href="${qs({ sus: sus ? '' : '1' })}" title="Игры, где цена карточки в базе неправдоподобно высока и прибыль держится только на площадке">показывать сомнительные цены<b>${nf(susN)}</b></a></div>
<form class="form" method="get" action="/market">${type ? `<input type="hidden" name="type" value="${esc(type)}">` : ''}${plus ? '' : '<input type="hidden" name="plus" value="0">'}${meas ? '<input type="hidden" name="meas" value="1">' : ''}${dem ? '<input type="hidden" name="dem" value="1">' : ''}${sus ? '<input type="hidden" name="sus" value="1">' : ''}
${field('Считать для аккаунтов', `<input name="n" type="number" min="1" value="${N}" list="nlist"><datalist id="nlist"><option value="1"><option value="100"><option value="1000"><option value="5000"><option value="20000"></datalist>`)}
${field('Канал', `<select name="ch"><option value="">лучший для каждой игры</option>${Object.entries(CH).map(([k, v]) => `<option value="${k}"${ch === k ? ' selected' : ''}>только ${v}</option>`).join('')}</select>`)}
${field('Прибыль на акк. от, ₽', `<input name="minp" type="number" min="0" step="0.5" value="${minp || ''}" placeholder="любая">`)}
${field('Шанс от, %', `<input name="minc" type="number" min="0" max="100" step="5" value="${minc || ''}" placeholder="любой">`)}
${field('Порядок', `<select name="s">${[['total', 'по итогу на все аккаунты'], ['acc', 'по прибыли на аккаунт'], ['chance', 'по шансу'], ['roi', 'по отдаче на рубль'], ['cap', 'по ёмкости'], ['demand', 'по спросу на карточки']].map(([v, t]) => `<option value="${v}"${v === sort ? ' selected' : ''}>${t}</option>`).join('')}</select>`)}
${field('Поиск', `<input name="q" placeholder="название игры" value="${esc(find)}">`, 'grow')}<button>Пересчитать</button>${q.toString() ? '<a href="/market" style="padding-bottom:8px">сбросить</a>' : ''}</form>
<div class="head"><span class="mut">Подошло ${nf(rows.length)}${rows.length > shown.length ? `, показаны первые ${shown.length}` : ''} · расчёт на ${nf(N)} акк. · нажми на название — разбор и запуск теста</span></div>
<div class="wrap">${table || emptyBox(!d && !cnt.owned ? (marketRunning ? 'Идёт первый сбор данных — список появится, когда он закончится.' : 'Данных ещё нет. Нажми «Обновить данные».')
    : (() => {
      if (!plus || type || find || minp || minc || meas || dem || ch) return 'Под эти условия ничего не подошло.';
      const at = (n) => all.filter((it) => it.cards.length).filter((it) => { const e = evalItem(it, n, R, glob); return e.best.ev > 0 && !(e.suspect.length && e.best.id === 'market'); }).length;
      const n1 = N > 1 ? at(1) : 0, n10 = N > 10 ? at(10) : 0;
      return `На ${nf(N)} аккаунтах в плюс не выходит ни один вариант: каналы сбыта столько не переваривают.` + (n1 ? ` На 1 аккаунте в плюсе ${nf(n1)}${n10 ? `, на 10 — ${nf(n10)}` : ''}.` : ' На 1 аккаунте тоже.');
    })(), `${N > 1 ? linkBtn(qs({ n: 1 }), 'Посчитать на 1 аккаунт') + ' ' : ''}${linkBtn(qs({ plus: '0' }), 'Показать все, включая минус')}`)}</div>
${noSets ? `<p class="mut" style="margin-top:8px">Ещё ${nf(noSets)} игр на аккаунтах не оценены: нет данных о наборе — появятся после обновления данных.</p>` : ''}
<details id="mHow"><summary>Как читать таблицу</summary><div class="sub">
<p><b>Площадка и боты</b> — прибыль с одного аккаунта по каждому пути, уже за вычетом покупки и с поправкой на сбои. Жирным зелёным — лучший путь. ▼ значит, что столько аккаунтов этот путь не переварит.</p>
<p><b>⚠ у названия</b> — в базе наборов у карточек этой игры неправдоподобно высокая цена. Так бывает у мёртвых игр: висит пара лотов по сотням рублей, которые никто не покупает. Пока цена не измерена тестом, в расчёт берётся потолок обычной цены, а варианты, где прибыль держится только на такой цене, скрыты.</p>
<p><b>Шанс</b> — вероятность получить хотя бы половину расчётной прибыли. Складывается из доли аккаунтов, которые дойдут до конца (по твоим тестам), и разброса цены. Знак ≈ у названия: ликвидность не измерена, разброс взят с запасом.</p>
<p><b>Держит аккаунтов</b> — на скольких аккаунтах путь работает без просадки: для площадки это ${nf(CFG.marketSharePct)}% суточных продаж карточки за ${nf(CFG.horizonDays)} дней; для ботов — их лимиты на игру с учётом того, что за ${nf(CFG.botDays)} дней они несколько раз освободятся.</p>
<p>Ликвидность измеряется сама: при первом тесте на 1 аккаунте программа запоминает цены и продажи за сутки по карточкам игры. До этого расчёт по площадке грубый. Это оценка, а не гарантия.</p></div></details>
${d ? '<details id="mRaw"><summary>Сырые таблицы: новые игры, новые наборы, источники данных</summary><iframe src="/market/raw" title="Сырые таблицы"></iframe></details>' : ''}
${TEST_DIALOG()}`, { live: marketRunning });
}
function pageDeal(q) {
  const key = q.get('k') || '', it = marketItems().find((x) => x.key === key);
  if (!it || !it.cards.length) return page('Вариант', '/market', `<h1>Вариант не найден</h1><div class="wrap">${emptyBox('Его больше нет в данных рынка — возможно, скидка закончилась.', linkBtn('/market', 'К рынку'))}</div>`);
  const { d } = marketData(), R = ratesNow(d), glob = execRate(null);
  const N = Math.max(1, Math.min(1e6, Math.floor(+q.get('n') || 100)));
  const e = evalItem(it, N, R, glob), b = e.best, ev = testEvidence(it.match), nEl = it.test ? eligible(it.test).length : 0;
  const steps = [1, 10, 100, 1000, 5000, 20000].filter((n) => !it.maxN || n <= it.maxN).map((n) => ({ n, e: evalItem(it, n, R, glob) }));
  const why = [
    `<b>Дойдут до конца ${Math.round(e.exec * 100)}% аккаунтов</b> — ${e.execN ? `по ${nf(e.execN)} аккаунтам из твоих тестов этой игры` : glob.n ? `по ${nf(glob.n)} аккаунтам из всех твоих тестов; эту игру ещё не тестировали` : 'осторожное допущение: своих тестов ещё нет'}.`,
    e.measured ? '<b>Ликвидность известна</b>: цены и число продаж взяты из настоящих продаж на площадке — программа сама собирает их с площадки Steam из-под твоих аккаунтов.' : '<b>Ликвидность не измерена</b>: цена карточки взята из базы наборов, а продажи за сутки — допущение (4 на карточку). Запусти тест на 1 аккаунте — расчёт по площадке станет точнее.',
    e.suspect.length ? `<b>Цена карточки в базе неправдоподобна</b>: ${e.suspect.slice(0, 3).map((x) => `${esc(x.name || 'игра ' + x.appid)} — ${nf(x.raw, 2)} ₽`).join(', ')} при обычных ${nf(marketData().sane.median, 2)} ₽. Скорее всего, это лоты, которые никто не покупает. В расчёт взято ${nf(e.suspect[0].used, 2)} ₽ за карточку; настоящую цену покажет тест на 1 аккаунте.` : '',
    e.channels[0].over ? `<b>Площадка перегружена</b>: без просадки она держит около ${nf(e.channels[0].capAcc)} аккаунтов, а считаем на ${nf(e.N)} — цена упадёт примерно до ${Math.round(e.mWorst * 100)}% от нынешней.` : `Площадка держит около ${nf(e.channels[0].capAcc)} аккаунтов — ${nf(e.N)} укладываются.`,
    e.channels[1].over ? `<b>Ботам столько не сдать</b>: по лимитам на игру они возьмут наборы примерно с ${nf(e.channels[1].capAcc)} аккаунтов.` : '',
    e.capped ? `Больше ${nf(e.N)} аккаунтов взять нельзя: ${it.type === 'key' ? 'столько ключей на складе' : 'на стольких аккаунтах есть эта игра'}.` : '',
  ].filter(Boolean);
  return page(it.name, '/market', `<p style="margin:0 0 10px"><a href="/market?n=${N}">← Рынок</a></p>
<div class="head"><h1 style="margin:0">${esc(it.name)}</h1><span>${badge(TYPE[it.type][0], TYPE[it.type][1])}${it.disc ? badge('скидка ' + it.disc + '%') : ''}${it.shop ? badge(esc(it.shop)) : ''}</span></div>
<div class="cards">${card(signed(b.ev), `на один аккаунт · путь «${CH[b.id]}»`, b.ev > 0 ? 'ok' : 'bad')}${card(b.chance == null ? '—' : b.chance + '%', 'шанс получить хотя бы половину расчёта', b.chance >= 70 ? 'ok' : b.chance >= 45 ? 'warn' : 'bad')}
${card(signed(e.total), `итого на ${nf(e.N)} аккаунтов`, e.total > 0 ? 'ok' : 'bad')}${card(e.cost ? money(e.cost) : '0 ₽', it.costKind === 'wallet' ? `затраты на аккаунт · ${money(it.cost)} с кошелька` : it.costKind === 'cash' ? 'затраты на аккаунт · ключ за деньги' : 'затрат нет — игра уже есть')}
${card(b.capAcc == null ? '—' : nf(b.capAcc), `аккаунтов держит путь «${CH[b.id]}»`, b.over ? 'warn' : '')}</div>
<form class="form" method="get" action="/deal"><input type="hidden" name="k" value="${esc(key)}">${field('Считать для аккаунтов', `<input name="n" type="number" min="1" value="${N}">`)}<button>Пересчитать</button>
${it.test ? startBtn(it.test, nEl, 'Запустить тест…') : ''}${it.link ? `<a href="${esc(it.link)}" target="_blank" rel="noopener" style="padding-bottom:8px">${it.type === 'key' ? 'страница у оптовика' : 'страница в Steam'}</a>` : ''}</form>

${it.test && it.test.kind === 'sub' && ownLine(it.test) ? `<p class="sub" style="margin-top:10px">${ownLine(it.test)}</p>` : ''}

<h2>Куда сливать</h2>
<div class="wrap"><table><tr><th>Путь</th><th>Как это идёт</th><th class="n">Выручка на акк.</th><th class="n">Прибыль по плану</th><th class="n">С учётом сбоев</th><th class="n">Шанс</th><th class="n">Держит аккаунтов</th><th class="n">Срок</th></tr>
${e.channels.map((c) => `<tr><td>${c.id === b.id ? badge(CH[c.id], 'ok') : esc(CH[c.id])}</td><td class="w mut">${esc(c.how)}</td><td class="n">${money(c.rev)}</td><td class="n ${c.profit > 0 ? '' : 'bad'}">${signed(c.profit)}</td><td class="n ${c.ev > 0 ? 'ok' : 'bad'}">${signed(c.ev)}</td><td class="n">${chanceCell(c.chance)}</td><td class="n ${c.over ? 'warn' : ''}">${c.capAcc == null ? '' : nf(c.capAcc)}</td><td class="n mut">~${c.days} дн</td></tr>`).join('')}</table></div>
${it.costKind === 'wallet' ? `<p class="mut" style="margin-top:8px">Если деньги не выводить, а оставлять на кошельках под следующие покупки: площадка даёт ${money(e.walletRev)} на кошелёк при цене ${money(it.cost)}, то есть ${signed(e.walletProfit)} на аккаунт в деньгах кошелька.</p>` : ''}

<h2>Как меняется с числом аккаунтов</h2>
<div class="wrap"><table><tr><th class="n">Аккаунтов</th><th>Лучший путь</th><th class="n">На аккаунт</th><th class="n">Шанс</th><th class="n">Итого</th></tr>
${steps.map((s) => `<tr><td class="n"><a href="/deal?k=${encodeURIComponent(key)}&n=${s.n}">${nf(s.n)}</a></td><td>${s.e.best.ev > 0 ? badge(CH[s.e.best.id], 'ok') : badge('всё в минус', 'bad')}</td><td class="n ${s.e.best.ev > 0 ? 'ok' : 'bad'}">${signed(s.e.best.ev)}</td><td class="n">${chanceCell(s.e.best.chance)}</td><td class="n ${s.e.total > 0 ? 'ok' : 'bad'}">${signed(s.e.total)}</td></tr>`).join('')}</table></div>

<h2>Из чего складывается шанс</h2>
<div class="panel">${why.map((w) => `<p style="margin:0 0 8px">${w}</p>`).join('')}<p class="mut" style="margin:0">Это оценка по простой модели, а не гарантия: цены карточек и курс ключа могут сдвинуться, пока идёт фарм.</p></div>

<h2>Игры и карточки</h2>
<div class="wrap"><table><tr><th>Игра</th><th class="n">Карточек в наборе</th><th class="n">Выпадет на акк.</th><th class="n">Набор стоит</th><th class="n">Карточка</th><th class="n">Продаж карточки в сутки</th><th class="n">Колебание цены</th><th>Замер</th></tr>
${it.cards.map((c) => { const l = liqAll()[c.appid], v = d && d.vol ? d.vol[c.appid] : null; return `<tr><td><a href="https://steamcommunity.com/market/search?appid=753&category_753_Game[]=tag_app_${c.appid}" target="_blank" rel="noopener">${esc(c.name || 'игра ' + c.appid)}</a></td><td class="n">${c.n}</td><td class="n">${nf(c.drops, c.drops % 1 ? 1 : 0)}</td><td class="n">${money(c.setRub)}</td>
<td class="n">${money(l && l.avgLow ? l.avgLow : c.setRub / c.n)}</td><td class="n">${l && l.volPerCard != null ? nf(l.volPerCard, 1) : '<span class="mut">~4</span>'}</td><td class="n">${v == null ? '<span class="mut">мало снимков</span>' : Math.round(v * 100) + '%'}</td><td>${l ? badge((l.src === 'own' ? 'с площадки ' : 'измерено ') + ago(l.at) + (l.sales30 != null ? ` · ${nf(l.sales30)} продаж за 30 дн.` : ''), l.sales30 === 0 ? 'bad' : 'ok') : badge('не измерено')}</td></tr>`; }).join('')}</table></div>

<h2>Что показали тесты</h2>
<div class="wrap">${ev ? `<table><tr><th class="n">Аккаунтов прошло</th><th class="n">По выставленным ценам на акк.</th><th class="n">Уже пришло на акк.</th></tr><tr><td class="n">${nf(ev.acc)}</td><td class="n ${ev.perAcc >= 0 ? 'ok' : 'bad'}">${signed(ev.perAcc)}</td><td class="n">${ev.gotPerAcc == null ? '<span class="mut">обнови отчёт теста</span>' : money(ev.gotPerAcc)}</td></tr></table>`
    : emptyBox(it.test ? 'Эту игру ещё не тестировали. Тест на 1 аккаунте измерит ликвидность и покажет, сходится ли расчёт.' : 'Ключи оптовика программа сама не покупает: оплата у продавца вручную, активация ключей — через «Фарм».')}</div>
${TEST_DIALOG()}`);
}

const CURRENCIES = Object.fromEntries(Object.entries(WCUR).map(([c, v]) => [c, v[0]]));
const SETTINGS = [
  ['Скорость и прокси', [
    ['concurrency', 'Проверка: аккаунтов одновременно', 'не больше числа прокси', 1, 500],
    ['perProxyDelaySec', 'Пауза между входами через один прокси, с', 'меньше 10 — Steam начинает отказывать', 0, 600],
    ['loginTimeoutSec', 'Сколько ждать ответа при входе, с', '', 10, 300],
    ['retryRounds', 'Повторов при сбое связи', 'в конце задания, через другой прокси; 0 — не повторять', 0, 5],
    ['farmConcurrency', 'Фарм и тесты: аккаунтов одновременно', '', 1, 2000],
    ['farmPerProxy', 'Фарм: аккаунтов на одном прокси', '', 1, 50]]],
  ['Фарм', [
    ['farmCheckEveryMin', 'Как часто перечитывать значки, мин', '', 1, 120],
    ['maxHoursPerGame', 'Бросать игру, если нет карточек, ч', '', 1, 72]]],
  ['Деньги', [
    ['maxOverpayPct', 'Отменять покупку, если дороже ожидаемого на, %', '', 0, 100],
    ['minCardPrice', 'Не выставлять карточку дешевле', 'цена для покупателя, в валюте кошелька', 0, 1000, 0.01],
    ['salesSyncEveryHours', 'Считать продажи каждые, ч', '0 — только по кнопке', 0, 168]]],
  ['Рынок и расчёт', [
    ['keyBuyRub', 'Ключ TF2: почём берёшь, ₽', 'за деньги у продавцов', 1, 100000, 0.5],
    ['keySellRub', 'Ключ TF2: за сколько уходит, ₽', 'в деньги', 1, 100000, 0.5],
    ['keyMarketRub', 'Ключ TF2 на площадке, ₽', '0 — брать с площадки самой', 0, 100000, 0.5],
    ['ticketBuyRub', 'Билет TF2: почём берёшь, ₽', '0 — билетами не пользуюсь', 0, 100000, 0.5],
    ['ticketSellRub', 'Билет TF2: за сколько уходит, ₽', '', 0, 100000, 0.5],
    ['ticketMarketRub', 'Билет TF2 на площадке, ₽', '0 — брать с площадки самой', 0, 100000, 0.5],
    ['botSetsPerKey', 'Боты: наборов за ключ', '0 — брать с сайта ботов', 0, 100, 0.5],
    ['botCapSets', 'Лимит одного бота на игру, наборов', '', 1, 100000],
    ['botDays', 'Сдавать ботам не дольше, дней', 'лимиты ботов освобождаются постепенно', 3, 365],
    ['marketEveryHours', 'Обновлять данные рынка каждые, ч', '0 — только по кнопке', 0, 168],
    ['marketUseProxies', 'Рынок через прокси', '1 — да, 0 — напрямую со своего адреса', 0, 1],
    ['horizonDays', 'Срок распродажи на площадке, дней', '', 1, 365],
    ['marketSharePct', 'Доля суточных продаж карточки, %', 'сколько можно занять без обвала', 1, 100]]],
];
// ---------------- обновление программы ----------------
const upd = { latest: '', checkedAt: 0, error: '', busy: false };
const verCmp = (a, b) => { const x = String(a).split('.').map(Number), y = String(b).split('.').map(Number); for (let i = 0; i < 3; i++) if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) - (y[i] || 0); return 0; };
const updAvailable = () => !!upd.latest && verCmp(upd.latest, VERSION) > 0;
async function updFetch(file) {
  const headers = { 'User-Agent': 'steamfarm-updater', Accept: 'application/vnd.github.raw+json' };
  if (CFG.updateToken) headers.Authorization = 'Bearer ' + CFG.updateToken;
  const enc = file.split('/').map(encodeURIComponent).join('/');
  if (process.env.FARM_UPDATE_BASE) { const t = await fetch(`${process.env.FARM_UPDATE_BASE}/${enc}`); if (!t.ok) throw new Error(`${file}: HTTP ${t.status}`); return Buffer.from(await t.arrayBuffer()); }   // для проверки обновления на своём сервере
  let r = await fetch(`https://api.github.com/repos/${CFG.updateRepo}/contents/${enc}?ref=${encodeURIComponent(CFG.updateBranch)}`, { headers, signal: AbortSignal.timeout(30000) });
  // без ключа GitHub отдаёт не больше 60 запросов в час с одного адреса — тогда берём с запасного адреса (он отстаёт на несколько минут)
  if (!r.ok && !CFG.updateToken && [403, 429].includes(r.status)) r = await fetch(`https://raw.githubusercontent.com/${CFG.updateRepo}/${encodeURIComponent(CFG.updateBranch)}/${enc}`, { signal: AbortSignal.timeout(30000) });
  if (!r.ok) throw new Error(r.status === 404 ? `${file}: не найден в ${CFG.updateRepo}${CFG.updateToken ? '' : ' (если репозиторий закрытый, нужен ключ на чтение)'}` : `${file}: HTTP ${r.status}`);
  return Buffer.from(await r.arrayBuffer());
}
async function checkUpdate() {
  try {
    const pkg = JSON.parse((await updFetch('package.json')).toString('utf8'));
    upd.latest = String(pkg.version || ''); upd.error = '';
  } catch (e) { upd.error = e.message; }
  upd.checkedAt = Date.now();
  return upd;
}
setTimeout(() => { if (!process.env.FARM_FAKE) checkUpdate(); }, 5000).unref();
setInterval(() => { if (!process.env.FARM_FAKE) checkUpdate(); }, 3600e3).unref();
/** скачать новую версию во временную папку, проверить, подменить файлы и перезапуститься. Данные, импорт и настройки не трогаются */
async function applyUpdate() {
  if (upd.busy) return { error: 'Обновление уже идёт' };
  if (running()) return { error: 'Сейчас идёт задание — обновись, когда оно закончится' };       // сбор рынка и цен карточек только читает — его можно прервать, после перезапуска он начнётся заново
  upd.busy = true;
  const tmp = path.join(DATA, 'update-tmp');
  try {
    const man = JSON.parse((await updFetch('files.json')).toString('utf8'));
    const files = Array.isArray(man.files) ? man.files : [];
    const bad = files.find((f) => typeof f !== 'string' || !/^[\w.\- /]+$/.test(f) || f.includes('..') || f.startsWith('/') || /^(data|import|public|node_modules|node)\//.test(f) || /^(farm\.config|config)\.json$/.test(f));
    if (!files.length || bad) throw new Error('список файлов обновления пуст или содержит недопустимый путь');
    fs.rmSync(tmp, { recursive: true, force: true });
    for (const f of files) {
      const buf = await updFetch(f);
      if (!buf.length) throw new Error(`${f}: пришёл пустой файл`);
      const dst = path.join(tmp, f);
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.writeFileSync(dst, buf);
    }
    // новая версия не должна сломать запуск: проверяем синтаксис до подмены
    for (const f of files.filter((x) => x.endsWith('.js') && !x.startsWith('ui/'))) {
      const r = require('child_process').spawnSync(process.execPath, ['--check', path.join(tmp, f)], { encoding: 'utf8' });
      if (r.status !== 0) throw new Error(`${f} в новой версии не проходит проверку — обновление отменено`);
    }
    const oldDeps = JSON.stringify(JSON.parse(fs.readFileSync(path.join(DIR, 'package.json'), 'utf8')).dependencies || {});
    const backup = path.join(DATA, 'backup', VERSION || 'old');
    for (const f of files) {
      const cur = path.join(DIR, f);
      if (fs.existsSync(cur)) { fs.mkdirSync(path.dirname(path.join(backup, f)), { recursive: true }); fs.copyFileSync(cur, path.join(backup, f)); }
      fs.mkdirSync(path.dirname(cur), { recursive: true });
      fs.copyFileSync(path.join(tmp, f), cur);
    }
    fs.rmSync(tmp, { recursive: true, force: true });
    const newPkg = JSON.parse(fs.readFileSync(path.join(DIR, 'package.json'), 'utf8'));
    const depsChanged = JSON.stringify(newPkg.dependencies || {}) !== oldDeps;
    log(`Обновление: ${VERSION} → ${newPkg.version}, файлов ${files.length}; прежние лежат в data/backup/${VERSION}`);
    flush(); if (ledgerDirty) writeJson(LEDGER_FILE, ledger);
    setTimeout(() => process.exit(75), 700);          // код 75 — «перезапусти меня»: его ждут файлы запуска
    return { ok: true, version: newPkg.version, msg: `Обновлено до ${newPkg.version}, перезапускаюсь…` + (depsChanged ? ' Изменился набор библиотек: если панель не откроется, запусти файл запуска ещё раз.' : '') };
  } catch (e) {
    upd.busy = false;
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* */ }
    log('Обновление не удалось: ' + e.message);
    return { error: 'Обновление не удалось: ' + e.message + '. Программа осталась на прежней версии.' };
  }
}
function updatePanel() {
  const st = upd.error ? `<span class="bad">не удалось проверить: ${esc(upd.error)}</span>` : !upd.checkedAt ? '<span class="mut">ещё не проверялось</span>'
    : updAvailable() ? `<span class="ok">есть новая версия ${esc(upd.latest)}</span>` : `<span class="mut">новее нет · проверено ${ago(upd.checkedAt)}</span>`;
  return `<div class="panel" id="update"><h3>Обновление программы</h3>
<div class="form" style="margin:0"><span style="padding-bottom:8px">Сейчас версия <b>${esc(VERSION)}</b> · ${st}</span>
<button type="button" onclick="post('/api/update/check')">Проверить</button>
<button type="button" class="pri" data-job${updAvailable() ? '' : ' data-off'}${updAvailable() && !running() ? '' : ' disabled'} onclick="doUpdate()">Обновить программу</button>
<span class="hint">Скачивает новую версию из ${esc(CFG.updateRepo)} и перезапускает программу. Аккаунты, прокси, настройки и собранные данные не трогаются; прежние файлы программы сохраняются в data/backup.</span></div></div>`;
}

function pageSettings() {
  return page('Настройки', '/settings', `<h1>Настройки</h1>
${updatePanel()}
<p class="sub">Настройки действуют сразу после сохранения, уже идущее задание доработает со старыми.</p>
<form onsubmit="const d={};for(const e of this.elements)if(e.name)d[e.name]=e.value;post('/api/settings',d);return false">
${SETTINGS.map(([title, items]) => `<div class="panel"${title === 'Рынок и расчёт' ? ' id="model"' : ''}><h3>${title}</h3><div class="sgrid">${items.map(([k, label, hint, min, max, step]) => field(label, `<input name="${k}" type="number" min="${min}" max="${max}" step="${step || 1}" value="${esc(CFG[k])}" required>` + (hint ? `<small>${hint}</small>` : '')).replace('<label', '<label')).join('')}
${title === 'Деньги' ? field('Валюта кошельков', `<select name="walletCurrency">${Object.keys(CURRENCIES).map((c) => `<option${c === CFG.walletCurrency ? ' selected' : ''}>${c}</option>`).join('')}</select>`) : ''}</div></div>`).join('')}
<div class="panel" id="tg"><h3>Оповещения в Telegram</h3><p class="mut" style="margin:0 0 8px">Сюда же идёт лента событий: покупки наборов, выбитые карточки (сводкой раз в полчаса), сборы на хаб, выставление и продажи, обмены с ботами, ошибки и итог дня в 21:00. Когда набор уходит в скидку от 75%, дешевеет или впервые становится выгодным, программа пишет в Telegram. Создай бота у @BotFather, вставь его ключ и номер своего чата (его покажет @userinfobot), затем напиши боту любое сообщение. Ключ хранится только в файле настроек на этом компьютере.</p>
<div class="sgrid">${field('Ключ бота', `<input name="tgToken" type="password" autocomplete="off" placeholder="${CFG.tgToken ? 'задан — оставь пустым, чтобы не менять' : '123456:ABC…'}">`)}${field('Номер чата', `<input name="tgChat" inputmode="numeric" value="${esc(CFG.tgChat)}" placeholder="например 123456789">`)}</div>
<div class="form" style="margin-top:8px"><button type="button" onclick="post('/api/tg/test')">Отправить проверочное сообщение</button><span class="mut" style="padding-bottom:8px">сначала сохрани настройки</span></div></div>
<div class="panel"><h3>Отслеживаемые игры</h3><p class="mut" style="margin:0 0 8px">По ним видно, на скольких аккаунтах игра уже есть. Одна игра в строке: номер игры в Steam, пробел, название.</p>
<textarea name="trackedApps" spellcheck="false" rows="${Math.max(6, Object.keys(CFG.trackedApps).length + 2)}">${esc(Object.entries(CFG.trackedApps).map(([id, n]) => `${id} ${n}`).join('\n'))}</textarea></div>
<div class="form"><button class="pri">Сохранить</button></div></form>
<p class="sub">Адрес, порт и пароль панели меняются в файле farm.config.json, после этого программу нужно перезапустить. Сейчас панель ${local ? 'открыта только с этого компьютера' : 'открыта в сеть и закрыта паролем'}: ${esc(CFG.host)}:${esc(CFG.port)}.</p>`);
}
function saveSettings(body) {
  const upd = {};
  for (const [, items] of SETTINGS) for (const [k, label, , min, max] of items) {
    if (body[k] == null || body[k] === '') continue;
    const v = Number(body[k]);
    if (!Number.isFinite(v) || v < min || v > max) return { error: `«${label}»: нужно число от ${min} до ${max}` };
    upd[k] = v;
  }
  if (body.walletCurrency) { if (!CURRENCIES[body.walletCurrency]) return { error: 'Неизвестная валюта' }; upd.walletCurrency = body.walletCurrency; upd.walletCurrencyId = CURRENCIES[body.walletCurrency]; }
  if (typeof body.tgToken === 'string' && body.tgToken.trim()) { if (!/^\d+:[\w-]{20,}$/.test(body.tgToken.trim())) return { error: 'Ключ бота выглядит не так: должен быть вида 123456:ABC…' }; upd.tgToken = body.tgToken.trim(); }
  if (typeof body.tgChat === 'string' && body.tgChat.trim() !== String(CFG.tgChat || '')) { if (body.tgChat.trim() && !/^-?\d+$/.test(body.tgChat.trim())) return { error: 'Номер чата — это число' }; upd.tgChat = body.tgChat.trim(); }
  if (typeof body.trackedApps === 'string') {
    const t = {};
    for (const l of body.trackedApps.split(/\r?\n/)) { const m = l.trim().match(/^(\d+)[\s:;,-]+(.+)$/); if (m) t[m[1]] = m[2].trim().slice(0, 60); else if (l.trim()) return { error: `Не понял строку «${l.trim().slice(0, 40)}»: нужен номер игры, пробел и название` }; }
    upd.trackedApps = t;
  }
  Object.assign(CFG, upd); marketCache = null;
  const file = readJson(CFG_FILE, {});
  writeJson(CFG_FILE, { ...DEFAULTS, ...file, ...upd });
  log('Настройки сохранены: ' + Object.keys(upd).map((k) => (k === 'tgToken' ? 'tgToken (скрыт)' : k)).join(', '));
  return { ok: true, msg: 'Настройки сохранены' };
}

// ---------------- сервер ----------------
function readBody(req) {
  return new Promise((resolve) => { let b = ''; req.on('data', (c) => { b += c; if (b.length > 12e6) req.destroy(); }); req.on('end', () => { try { resolve(JSON.parse(b || '{}')); } catch { resolve({}); } }); });
}
const local = ['127.0.0.1', 'localhost', '::1'].includes(CFG.host);
if (!local && !CFG.password) { console.log('ОТКАЗ: host открыт наружу, а пароль пустой. Задай "password" в farm.config.json.'); process.exit(1); }
const expected = 'Basic ' + Buffer.from(`${CFG.user}:${CFG.password}`).toString('base64');
const same = (a, b) => a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));

const server = http.createServer(async (req, res) => {
  const send = (code, type, body) => { res.writeHead(code, { 'Content-Type': type, 'Cache-Control': 'no-store' }); res.end(body); };
  try {
    if (CFG.password && !same(req.headers.authorization || '', expected)) { res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="steamfarm"' }); return res.end('auth'); }
    const u = new URL(req.url, 'http://x');
    if (req.method === 'POST') {
      // запросы на изменение принимаем только со своей же страницы
      const origin = req.headers.origin;
      if (origin && new URL(origin).host !== req.headers.host) return send(403, 'application/json', '{"error":"чужой источник"}');
      const body = await readBody(req);
      let out = { ok: true };
      if (u.pathname === '/api/import') {
        if (running()) out = { error: 'Идёт задание — импорт после него' };
        else { stashImport(body); if (body.run !== false) { const r = doImport(); out = { ok: true, msg: importMsg(r) }; } }
      } else if (u.pathname === '/api/check') out = startCheck(String(body.scope || 'new'), Number(body.limit) || 0, body);
      else if (u.pathname === '/api/settings') out = saveSettings(body);
      else if (u.pathname === '/api/update/check') { await checkUpdate(); out = upd.error ? { error: 'Не удалось проверить обновление: ' + upd.error } : { ok: true, msg: updAvailable() ? `Есть новая версия ${upd.latest}` : `Новее версии ${VERSION} нет` }; }
      else if (u.pathname === '/api/update') out = await applyUpdate();
      else if (u.pathname === '/api/test') {
        let item = null; try { item = JSON.parse(Buffer.from(String(body.item || ''), 'base64').toString('utf8')); } catch { /* */ }
        if (item && item.prices && body.cur && body.cur !== 'all') { const c = String(body.cur); item.prices = item.prices[c] ? { [c]: item.prices[c] } : {}; }      // покупка только на кошельках выбранной валюты
        const alsoSubs = [...(body.resume && item ? [item.subid] : []), ...(Array.isArray(body.alsoSubs) ? body.alsoSubs.map(Number) : [])];      // «дофармить купленные»: все аккаунты прошлых запусков этих наборов
        const resumeList = alsoSubs.length && item ? [...new Set(tests.filter((x) => alsoSubs.includes(x.subid)).flatMap((x) => x.logins || []))] : null;      // «дофармить купленные»: все аккаунты прошлых запусков этого набора
        out = item && Array.isArray(item.appids) ? startTest({ ...item, sell: body.sell === 'keep' ? 'keep' : 'market' }, body.count != null ? Number(body.count) || 0 : 1, resumeList || (Array.isArray(body.also) ? body.also.map(String) : []), Array.isArray(body.fast) ? body.fast.map(String) : []) : { error: 'Не понял, что тестировать' };
      } else if (u.pathname === '/api/test/refresh') out = refreshTest(String(body.id || ''));
      else if (u.pathname === '/api/collect') out = startCollect(String(body.url || ''), String(body.appid || ''), Number(body.limit) || 0);
      else if (u.pathname === '/api/sales') out = startSalesSync(false);
      else if (u.pathname === '/api/farm') out = startFarm(String(body.mode || 'scan'), Number(body.limit) || 0, body.login ? String(body.login) : '', Array.isArray(body.appids) ? body.appids.map(Number).filter(Boolean) : null, Number(body.minRub) || 0);
      else if (u.pathname === '/api/tg/events') { CFG.tgEvents = body.on ? 1 : 0; writeJson(CFG_FILE, { ...DEFAULTS, ...readJson(CFG_FILE, {}), tgEvents: CFG.tgEvents }); if (body.test) notify('✅ Лента событий steamfarm подключена: сюда будут приходить покупки, выбитые карточки, сборы на хаб, продажи и обмены с ботами.'); out = { ok: true, tgEvents: CFG.tgEvents, ready: !!(CFG.tgToken && CFG.tgChat) }; }
      else if (u.pathname === '/api/tg/test') { const r = await tgSend('steamfarm: проверка связи. Оповещения о скидках будут приходить сюда.'); out = r.error ? r : { ok: true, msg: 'Сообщение отправлено — проверь Telegram' }; }
      else if (u.pathname === '/api/open') out = await openAccount(String(body.login || ''));
      else if (u.pathname === '/api/stop') { if (job) job.stop = true; }
      else if (u.pathname === '/api/reassign') { if (running()) out = { error: 'Идёт задание — прокси можно перераспределить после него' }; else { assignProxies(true); flush(); log('Прокси перераспределены'); out = { ok: true, msg: 'Прокси перераспределены' }; } }
      else if (u.pathname === '/api/cards') out = await collectCards('по кнопке');
      else if (u.pathname === '/api/proxies/test') out = testProxies();
      else if (u.pathname === '/api/proxies/fix') out = fixProxies();
      else if (u.pathname === '/api/proxies/prune') out = pruneProxies();
      else if (u.pathname === '/api/craft') out = startCraft({ appid: Number(body.appid) || 730, count: Number(body.count) || 1, maxRub: Number(body.maxRub) || 30, grind: body.grind !== false, login: body.login ? String(body.login) : '', capRub: Number(body.capRub) || 0 });
      else if (u.pathname === '/api/watch/run') out = runWatch('по кнопке');
      else if (u.pathname === '/api/watch/names') {      // названия карточек игры на площадке: {appid, names: [...]}; без names — показать, что известно
        const id = Number(body.appid) || 0, names = (body.names || []).map(String).filter((h) => h.startsWith(id + '-')).slice(0, 40);
        if (id && names.length) { cardNames[id] = names; writeJson(NAMES_FILE, cardNames); }
        out = { ok: true, games: Object.keys(cardNames).length, known: Object.fromEntries([...WATCH_FULL, ...(id ? [id] : [])].map((x) => [x, (cardNames[x] || []).length])) };
      }
      else if (u.pathname === '/api/schemes/refresh') out = await refreshSchemes('по кнопке');
      else if (u.pathname === '/api/marketcheck') out = startMarketCheck({ minRub: Number(body.minRub) || 11, limit: Number(body.limit) || 0, conc: Number(body.conc) || 60, recheck: !!body.recheck });
      else if (u.pathname === '/api/probe/grind') out = await grindProbe(String(body.login || ''), Number(body.appid) || 730);
      else if (u.pathname === '/api/probe/transfer') out = await transferProbe(String(body.from || ''), String(body.to || ''));
      else if (u.pathname === '/api/probe/free') out = await freeProbe(String(body.login || ''), { licenses: (body.licenses || []).map(Number), play: Number(body.play) || 0, gc: !!body.gc, minutes: Number(body.minutes) || 2, inv: Array.isArray(body.inv) ? body.inv.map(Number) : null, cards: (body.cards || []).map(Number), consume: !!body.consume });
      else if (u.pathname === '/api/claim') out = startClaim({ licenses: (body.licenses || []).map(Number), play: Number(body.play) || 0, gc: !!body.gc, consume: !!body.consume, minutes: Number(body.minutes) || 2, limit: Number(body.limit) || 0, minRub: Number(body.minRub) || 0, conc: Number(body.conc) || 100, name: String(body.name || '') });
      else if (u.pathname === '/api/probe/urls') out = await urlProbe(Array.isArray(body.tests) ? body.tests : [], String(body.cur || 'RUB'));
      else if (u.pathname === '/api/packs/plan') out = packsPlan();
      else if (u.pathname === '/api/bot/survey') out = startSurvey({ hubs: Array.isArray(body.hubs) ? body.hubs.map(String) : body.allHubs ? hubList() : [], missed: !!body.missed, hub: String(body.hub || exitState.hub || ''), bots: Array.isArray(body.bots) ? body.bots : [], top: Number(body.top) || 15, commands: Array.isArray(body.commands) && body.commands.length ? body.commands.map(String) : ['!sellcheck'] });
      else if (u.pathname === '/api/bot/survey/get') out = { running: survey.running, done: survey.done || 0, total: survey.total || 0, note: survey.note || '', rows: (survey.rows || []).map((r) => ({ name: r.name, bot: r.bot, buy: r.buy, no: !!r.no, keys: r.keys || 0, sets: r.sets || 0, error: r.error, reply: r.reply })) };
      else if (u.pathname === '/api/exit/set') { if (body.keyOut > 0) exitState.keyOut = Number(body.keyOut); if (body.ticketIn > 0) exitState.ticketIn = Number(body.ticketIn); if (body.hub && accounts.some((a) => a.login === body.hub)) exitState.hub = String(body.hub); saveExit(); }
      else if (u.pathname === '/api/seller/set') { const st = sellerCfg(); if (typeof body.on === 'boolean') st.on = body.on; if (body.everyMin >= 3) st.everyMin = Math.min(240, Number(body.everyMin)); if (body.minRub > 0) st.minRub = Number(body.minRub); if (body.undercutRub >= 0) st.undercutRub = Number(body.undercutRub); if (Array.isArray(body.appids)) st.appids = body.appids.map(Number).filter(Boolean); if (typeof body.keepSets === 'boolean') st.keepSets = body.keepSets; if (body.resume) st.pauseUntil = 0; saveExit(); out = { ...st }; }
      else if (u.pathname === '/api/conv/set') { const cv = convCfg(); cv.on = !!body.on; if (cv.on) { sellerCfg().on = true; cv.lastResume = 0; } saveExit(); log(`Конвейер ${cv.on ? 'включён' : 'выключен'}`); out = { ...cv, hub: !!exitState.hub }; }
      else if (u.pathname === '/api/conv/accept') out = await hubAccept();
      else if (u.pathname === '/api/seller/run') { if (body.dry) out = await sellerRound({ dry: true }); else { sellerRound({ reset: !!body.reset }).catch(() => {}); out = { ok: true }; } }
      else if (u.pathname === '/api/sellwatch/jar') out = await marketProbeJar(Math.min(5, Number(body.n) || 3));
      else if (u.pathname === '/api/sellwatch/many') out = await marketProbeMany(Math.min(10, Number(body.n) || 5));
      else if (u.pathname === '/api/seller/get') out = { cfg: sellerCfg(), busy: sellerBusy, log: (exitState.sellerLog || []).slice(-6), lots: Object.entries(exitState.lots || {}).map(([h, l]) => ({ h, price: l.price, n: l.ids ? l.ids.length : 0, done: !!l.done, tries: l.tries || 0, floor: !!l.floor })) };
      else if (u.pathname === '/api/hub/browser/open') { out = await hbOpen(); }
      else if (u.pathname === '/api/hub/browser/state') { out = await hbState(); if (out.isHub) { sellerCfg().pauseUntil = 0; saveExit(); } }
      else if (u.pathname === '/api/market/probe') out = await marketProbe();
      else if (u.pathname === '/api/hub/probe') out = await hubProbe(String(body.login || ''), String(body.url || ''), Array.isArray(body.find) ? body.find.map(String) : [], body.opt || {});
      else if (u.pathname === '/api/hub/sell') out = await hubSell(String(body.login || ''), (body.appids || []).map(Number), Number(body.minRub) || 2, { relist: !!body.relist, undercutRub: Number(body.undercutRub) || 0 });
      else if (u.pathname === '/api/hub/lots') { const a0 = accounts.find((a) => a.login === String(body.login || '')); if (!a0) out = { error: 'нет такого аккаунта' }; else { const s0 = await sessOpen(a0); try { const l = await ops.myListings(s0, a0); out = { lots: l.length, active: l.filter((x) => x.active).length, sum: r2(l.reduce((n, x) => n + x.price, 0) / 100), balance: s0.user.wallet ? s0.user.wallet.balance : null }; } finally { sessClose(s0); } } }
      else if (u.pathname === '/api/hub/market') out = await hubMarket(String(body.login || ''));
      else if (u.pathname === '/api/hub/buy') out = await hubBuy(String(body.login || ''), Number(body.appid) || 753, String(body.hash || ''), Number(body.maxRub) || 0, Number(body.qty) || 1);
      else if (u.pathname === '/api/hub/info') out = await hubInfo(String(body.login || ''), { open: !!body.open, add: !!body.add });
      else if (u.pathname === '/api/hub/collect') out = await hubCollect(String(body.login || ''), (body.appids || []).map(Number), (body.logins || []).map(String), Number(body.limit) || 0, (body.subs || []).map(Number));
      else if (u.pathname === '/api/bot/talk') out = await botTalk({ hub: String(body.hub || ''), bot: String(body.bot || ''), commands: Array.isArray(body.commands) ? body.commands.map(String) : ['!sellcheck'], sell: !!body.sell, keys: Number(body.keys) || 0, maxSetsPerKey: Number(body.maxSetsPerKey) || 0, gemsPerSet: Number(body.gemsPerSet) || 0, minGems: Number(body.minGems) || 0, maxCards: Number(body.maxCards) || 0, waitSec: Number(body.waitSec) || 90 });
      else if (u.pathname === '/api/probe/net') out = await cookieProbe(String(body.login || ''));
      else if (u.pathname === '/api/probe/drops') out = await dropsProbe(String(body.login || ''), (body.appids || []).map(Number));
      else if (u.pathname === '/api/probe') out = await marketProbe(String(body.cur || CFG.walletCurrency || 'RUB'));
      else if (u.pathname === '/api/market') {
        out = { ok: true, msg: 'Сбор данных рынка запущен' };
        startMarket('по кнопке');
      } else return send(404, 'application/json', '{"error":"нет такого действия"}');
      return send(200, 'application/json', JSON.stringify(out));
    }
    if (u.pathname === '/favicon.ico') { res.writeHead(204); return res.end(); }
    if (u.pathname === '/') return send(200, 'text/html; charset=utf-8', pageScheme());
    if (u.pathname === '/home-old') return send(200, 'text/html; charset=utf-8', pageHome());
    if (u.pathname === '/proxies') return send(200, 'text/html; charset=utf-8', pageProxies());
    if (u.pathname === '/more') return send(200, 'text/html; charset=utf-8', pageArchive());
    if (u.pathname === '/tests') return send(200, 'text/html; charset=utf-8', pageTests());
    if (u.pathname === '/collect') return send(200, 'text/html; charset=utf-8', pageCollect());
    if (u.pathname === '/money') return send(200, 'text/html; charset=utf-8', pageMoney(u.searchParams));
    if (u.pathname === '/opensession') { const t = openTokens.get(u.searchParams.get('t') || ''); if (!t) return send(410, 'text/plain; charset=utf-8', 'Ссылка устарела — нажми «Войти» ещё раз.'); openTokens.delete(u.searchParams.get('t')); return send(200, 'text/html; charset=utf-8', t.html); }
    if (u.pathname === '/report.txt') { res.setHeader('Content-Disposition', 'attachment; filename="report.txt"'); return send(200, 'text/plain; charset=utf-8', '\uFEFF' + buildReport()); }
    if (u.pathname === '/money.csv') { res.setHeader('Content-Disposition', 'attachment; filename="money.csv"'); return send(200, 'text/csv; charset=utf-8', moneyCsv(u.searchParams)); }
    if (u.pathname === '/sales') return send(200, 'text/html; charset=utf-8', pageSales());
    if (u.pathname === '/farm') return send(200, 'text/html; charset=utf-8', pageFarm());
    if (u.pathname === '/accounts') return send(200, 'text/html; charset=utf-8', pageAccounts(u.searchParams));
    if (u.pathname === '/accounts.csv') { res.setHeader('Content-Disposition', 'attachment; filename="accounts.csv"'); return send(200, 'text/csv; charset=utf-8', accountsCsv(u.searchParams)); }
    if (u.pathname === '/account') return send(200, 'text/html; charset=utf-8', pageAccount(u.searchParams));
    if (u.pathname === '/api/status') return send(200, 'application/json', JSON.stringify({ job: jobView(), market: marketRunning, cards: cardsRun.running ? { done: cardsRun.done, total: cardsRun.total, fail: cardsRun.fail, scouts: cardsRun.scouts } : false, proxies: proxyTest.startedAt ? { running: proxyTest.running, done: proxyTest.done, total: proxyTest.total, ok: proxyTest.ok, bad: proxyTest.bad, slow: proxyTest.slow, median: proxyTest.median, p90: proxyTest.p90, onBad: proxyTest.onBad } : false, prune: proxyPrune.total ? proxyPrune : false, proxyCount: proxies.length, version: VERSION }));
    if (u.pathname === '/ops' || u.pathname === '/log') return send(200, 'text/html; charset=utf-8', pageOps(u.searchParams));
    if (u.pathname === '/settings') return send(200, 'text/html; charset=utf-8', pageSettings());
    if (u.pathname === '/market') return send(200, 'text/html; charset=utf-8', pageMarket(u.searchParams));
    if (u.pathname === '/deal') return send(200, 'text/html; charset=utf-8', pageDeal(u.searchParams));
    if (u.pathname === '/market/raw') {
      const f = path.join(DIR, 'public', 'index.html');
      return fs.existsSync(f) ? send(200, 'text/html; charset=utf-8', fs.readFileSync(f)) : send(404, 'text/plain; charset=utf-8', 'нет данных');
    }
    send(404, 'text/plain; charset=utf-8', 'нет такой страницы');
  } catch (e) { log('Ошибка сервера:', e.message); send(500, 'text/plain; charset=utf-8', 'ошибка: ' + e.message); }
});

if (require.main === module) {
  server.listen(CFG.port, CFG.host, () => log(`steamfarm запущен: http://${CFG.host}:${CFG.port}/  (аккаунтов ${accounts.length}, прокси ${proxies.length})`));
  for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { flush(); if (ledgerDirty) writeJson(LEDGER_FILE, ledger); process.exit(0); });
}
module.exports = { normProxy };
