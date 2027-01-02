/*
 * steamops.js — действия с деньгами и предметами в уже открытой сессии аккаунта:
 *   покупка пакета с кошелька, список карточек в инвентаре, выставление на площадке,
 *   мобильные подтверждения.
 *
 * ВАЖНО: эти запросы собраны по описаниям и открытым проектам и до первого живого прогона
 * не проверены. Каждый ответ Steam, который не удалось разобрать, сохраняется в data/debug/.
 */
'use strict';
const fs = require('fs');
const path = require('path');
const SteamTotp = require('steam-totp');
const crypto = require('crypto');
const { httpRequest, sleep } = require('./farm.js');

const DEBUG_DIR = path.join(__dirname, 'data', 'debug');
function dump(name, text) {
  try { fs.mkdirSync(DEBUG_DIR, { recursive: true }); fs.writeFileSync(path.join(DEBUG_DIR, `${Date.now()}_${name}.txt`), String(text).slice(0, 200000)); } catch { /* */ }
}
const cookieVal = (cookie, name) => { const m = cookie.match(new RegExp('(?:^|;\\s*)' + name + '=([^;]*)')); return m ? decodeURIComponent(m[1]) : ''; };
const tryJson = (s) => { try { return JSON.parse(s); } catch { return null; } };

// ---------- цены и комиссия ----------
/** «$0.09», «5,67 pуб.», «1 234,5 ₸» → минимальные единицы валюты (центы, копейки) */
function parsePrice(text) {
  const t = String(text || '').replace(/[^\d.,]/g, '').replace(/[.,]$/, '');
  if (!t) return null;
  const m = t.match(/^(.*?)[.,](\d{1,2})$/);
  const whole = (m ? m[1] : t).replace(/[.,]/g, ''), frac = m ? m[2].padEnd(2, '0') : '00';
  return Number(whole || 0) * 100 + Number(frac);
}
/** сколько заплатит покупатель, если продавец хочет получить received (минимальные единицы) */
function buyerPays(received) {
  return received + Math.max(1, Math.floor(received * 0.05)) + Math.max(1, Math.floor(received * 0.10));
}
/** сколько получит продавец при цене для покупателя buyer */
function sellerGets(buyer) {
  for (let s = Math.floor(buyer); s > 0; s--) if (buyerPays(s) <= buyer) return s;
  return 0;
}

// ---------- инвентарь ----------
/** Карточки (не фольга по умолчанию) в инвентаре Steam: [{assetid, appid, name, hash, foil, marketable}] */
function parseInventory(j) {
  const desc = new Map((j.descriptions || []).map((d) => [`${d.classid}_${d.instanceid}`, d]));
  const out = [];
  for (const a of j.assets || []) {
    const d = desc.get(`${a.classid}_${a.instanceid}`);
    if (!d) continue;
    const tags = d.tags || [];
    if (!tags.some((t) => t.category === 'item_class' && t.internal_name === 'item_class_2')) continue;   // только карточки
    out.push({ assetid: a.assetid, appid: Number(d.market_fee_app) || Number(String(d.market_hash_name).split('-')[0]), name: d.name, hash: d.market_hash_name,
      foil: tags.some((t) => t.category === 'cardborder' && t.internal_name === 'cardborder_1'), marketable: d.marketable == 1, tradable: d.tradable == 1 });
  }
  return out;
}
async function getCards(s, acc) {
  const r = await httpRequest(`https://steamcommunity.com/inventory/${s.steamid}/753/6?l=english&count=2000`, { cookie: s.cookie, proxy: acc.proxy,
    headers: { Referer: `https://steamcommunity.com/profiles/${s.steamid}/inventory` } });
  if (r.status !== 200) throw new Error('инвентарь: HTTP ' + r.status);
  const j = tryJson(r.body);
  if (j === null && r.body.trim() === 'null') return [];      // пустой инвентарь
  if (!j) { dump('inventory', r.body); throw new Error('инвентарь: ответ не разобран'); }
  return parseInventory(j);
}

/** Минимальная цена лота для покупателя, в минимальных единицах валюты currencyId; null — лотов нет */
async function lowestPrice(hash, currencyId, acc, s = null) {
  // С сессией аккаунта спрашиваем стакан заявок: его Steam программе отдаёт, а прежний адрес цены отвечает 429. Цены — в валюте кошелька.
  if (s && s.cookie) {
    try {
      const r = await httpRequest('https://steamcommunity.com/market/orderbook?q=Load&qp=' + encodeURIComponent(JSON.stringify([753, hash])), { cookie: s.cookie, proxy: acc.proxy, timeout: 15000 });
      const j = tryJson(r.body), d = j && j.data && j.data.data;
      if (r.status === 200 && d && Number(d.eCurrency) === Number(currencyId)) {
        const low = Number(d.amtMinSellOrder) || 0;
        lastInfo.set(hash, { low: low || null, median: null, volume: 0, lots: Number(d.cSellOrders) || 0, bid: Number(d.amtMaxBuyOrder) || 0 });
        return low || null;
      }
    } catch { /* ниже — прежний способ */ }
  }
  const r = await httpRequest(`https://steamcommunity.com/market/priceoverview/?appid=753&currency=${currencyId}&market_hash_name=${encodeURIComponent(hash)}`, { proxy: acc.proxy });
  if (r.status === 429) throw new Error('площадка: слишком частые запросы (429)');
  const j = tryJson(r.body);
  if (!j || !j.success) { if (r.status !== 200) throw new Error('цена: HTTP ' + r.status); return null; }
  lastInfo.set(hash, { low: parsePrice(j.lowest_price), median: parsePrice(j.median_price), volume: Number(String(j.volume || '0').replace(/\D/g, '')) || 0 });
  return parsePrice(j.lowest_price);
}
const lastInfo = new Map();   // последние ответы площадки по карточке: минимальная цена, медиана, продаж за сутки
/** сводка ликвидности по играм из уже запрошенных цен: {appid: {cards, avgLow (мин. единицы), volPerCard}} */
function liquidity(cards) {
  const by = {};
  const seen = new Set();
  for (const c of cards) {
    const i = lastInfo.get(c.hash);
    if (!i || i.low == null || seen.has(c.hash)) continue;
    seen.add(c.hash);
    const b = by[c.appid] || (by[c.appid] = { cards: 0, low: 0, vol: 0 });
    b.cards++; b.low += i.low; b.vol += i.volume;
  }
  return Object.fromEntries(Object.entries(by).map(([id, b]) => [id, { cards: b.cards, avgLow: Math.round(b.low / b.cards), volPerCard: Math.round(b.vol / b.cards * 10) / 10 }]));
}
/** только замер: цены и продажи за сутки по карточкам игр appids, ничего не выставляя */
async function measure(s, acc, appids, { currencyId } = {}) {
  const want = new Set(appids.map(Number));
  const cards = (await getCards(s, acc)).filter((c) => want.has(c.appid));
  const done = new Set();
  for (const c of cards) { if (done.has(c.hash)) continue; done.add(c.hash); await lowestPrice(c.hash, currencyId, acc); await sleep(3500); }
  return liquidity(cards);
}

// ---------- продажа ----------
/** Выставить предмет: receive — сколько получит продавец (минимальные единицы валюты кошелька) */
async function sellItem(s, acc, assetid, receive) {
  // s.viaBrowser — выставление идёт из настоящего браузера, где в этот аккаунт вошёл сам владелец: программе Steam выставление отклоняет
  const form = { sessionid: cookieVal(s.cookie, 'sessionid'), appid: 753, contextid: 6, assetid, amount: 1, price: receive };
  const r = s.viaBrowser ? await s.viaBrowser('https://steamcommunity.com/market/sellitem/', form)
    : await httpRequest('https://steamcommunity.com/market/sellitem/', { cookie: s.cookie, proxy: acc.proxy, form,
      headers: { Referer: `https://steamcommunity.com/profiles/${s.steamid}/inventory`, Origin: 'https://steamcommunity.com', 'X-Requested-With': 'XMLHttpRequest' } });
  const j = tryJson(r.body);
  if (!j) { dump('sellitem', `HTTP ${r.status}\n${r.body}`); throw new Error('продажа: HTTP ' + r.status); }
  if (!j.success) throw new Error('продажа: ' + (j.message || JSON.stringify(j).slice(0, 120)));
  return { needsConfirmation: !!(j.requires_confirmation || j.needs_mobile_confirmation) };
}

const confQuery = (s, acc, tag) => {
  const time = Math.floor(Date.now() / 1000);
  return new URLSearchParams({ p: SteamTotp.getDeviceID(s.steamid), a: s.steamid, k: SteamTotp.getConfirmationKey(acc.identity_secret, time, tag), t: String(time), m: 'react', tag }).toString();
};
/** список ожидающих мобильных подтверждений: [{id, nonce, type, creator_id, ...}]; type 3 — лот площадки, creator_id — номер лота */
const confLast = new Map();      // когда у аккаунта последний раз спрашивали список подтверждений
async function confList(s, acc) {
  if (!acc.identity_secret) throw new Error('нет identity_secret в maFile — подтвердить нечем');
  // Как в ASF (ConfirmationsLimiterDelay): между двумя запросами списка подтверждений одного аккаунта — не меньше 10 секунд, иначе Steam перестаёт его отдавать.
  const gap = 10000 - (Date.now() - (confLast.get(s.steamid) || 0));
  if (gap > 0) await sleep(gap);
  confLast.set(s.steamid, Date.now());
  const r = await httpRequest('https://steamcommunity.com/mobileconf/getlist?' + confQuery(s, acc, 'list'), { cookie: s.cookie, proxy: acc.proxy });
  const j = tryJson(r.body);
  if (!j || !j.success) throw new Error('подтверждения: список не получен' + (j && j.message ? ' — ' + j.message : ''));
  return j.conf || [];
}
async function confAccept(s, acc, c) {
  const a = await httpRequest(`https://steamcommunity.com/mobileconf/ajaxop?op=allow&${confQuery(s, acc, 'accept')}&cid=${c.id}&ck=${c.nonce}`, { cookie: s.cookie, proxy: acc.proxy });
  const aj = tryJson(a.body);
  return !!(aj && aj.success);
}
/**
 * Выставить несколько одинаковых карточек по одной цене и вернуть номера получившихся лотов.
 * Номер лота Steam при выставлении не сообщает, но он есть в подтверждении: выставляем одно название за раз,
 * и все новые подтверждения «лот площадки» — это наши лоты. Возвращает {listed, ids, confirmed}.
 */
async function sellSame(s, acc, cards, receive, known = null) {
  // known — номера подтверждений, уже виденных в этом круге: список подтверждений Steam отдаёт неохотно, лишний раз его не спрашиваем
  const before = known || new Set((await confList(s, acc).catch(() => [])).map((c) => String(c.id)));
  let listed = 0, need = false;
  for (const c of cards) { const r = await sellItem(s, acc, c.assetid, receive); listed++; need = need || r.needsConfirmation; await sleep(1200); }
  const ids = []; let confirmed = 0;
  if (need) {
    for (let round = 0; round < 4 && confirmed < listed; round++) {
      await sleep(round ? 9000 : 2500);      // отказ списка — признак частых запросов, ждём дольше
      let list = null;
      try { list = await confList(s, acc); } catch { continue; }
      const fresh = list.filter((c) => !before.has(String(c.id)) && Number(c.type) === 3);
      for (const c of fresh) { before.add(String(c.id)); if (c.creator_id) ids.push(String(c.creator_id)); if (await confAccept(s, acc, c)) confirmed++; await sleep(350); }
    }
  }
  return { listed, ids, confirmed };
}
/**
 * Решение «умного продавца» по одному названию. low — самый дешёвый лот на площадке, lot — наша запись {price, ids, tries}.
 * Все цены — цена покупателя в минимальных единицах. Возвращает {act: 'hold'|'sold'|'floor'|'relist'|'list', price}.
 */
function sellerDecision(low, lot, { undercut = 1, floor = 200, maxTries = 6 } = {}) {
  if (low == null) return { act: 'hold' };
  const target = Math.max(low - undercut, floor);
  if (!lot || !lot.ids || !lot.ids.length || lot.done) return { act: 'list', price: target };
  if (low > lot.price) return { act: 'sold' };                       // наших лотов по нашей цене на площадке уже нет — ушли
  if (low === lot.price) return { act: 'hold' };                     // мы в числе самых дешёвых
  if (target >= lot.price) return { act: 'floor' };                  // нас перебили, но ниже пола не идём
  if ((lot.tries || 0) >= maxTries) return { act: 'floor' };         // слишком много перевыставлений — не гонимся вниз
  return { act: 'relist', price: target };
}
/** Подтвердить все ожидающие мобильные подтверждения (листинги площадки и обмены) */
async function confirmAll(s, acc) {
  if (!acc.identity_secret) throw new Error('нет identity_secret в maFile — подтвердить нечем');
  const q = (tag) => {
    const time = Math.floor(Date.now() / 1000);
    return new URLSearchParams({ p: SteamTotp.getDeviceID(s.steamid), a: s.steamid, k: SteamTotp.getConfirmationKey(acc.identity_secret, time, tag), t: String(time), m: 'react', tag }).toString();
  };
  const r = await httpRequest('https://steamcommunity.com/mobileconf/getlist?' + q('list'), { cookie: s.cookie, proxy: acc.proxy });
  const j = tryJson(r.body);
  if (!j || !j.success) { dump('mobileconf_list', `HTTP ${r.status}\n${r.body}`); throw new Error('подтверждения: список не получен' + (j && j.message ? ' — ' + j.message : '')); }
  const list = j.conf || [];
  let done = 0;
  for (const c of list) {
    const a = await httpRequest(`https://steamcommunity.com/mobileconf/ajaxop?op=allow&${q('accept')}&cid=${c.id}&ck=${c.nonce}`, { cookie: s.cookie, proxy: acc.proxy });
    const aj = tryJson(a.body);
    if (aj && aj.success) done++; else dump('mobileconf_accept', `HTTP ${a.status}\n${a.body}`);
    await sleep(400);
  }
  return { total: list.length, done };
}

/**
 * Продать карточки игр appids. Цена — текущий минимальный лот, но не ниже minBuyerPrice.
 * Возвращает {listed, expected (сколько придёт на кошелёк, мин. единицы), skipped, confirmed}
 */
async function sellCards(s, acc, appids, { currencyId, minBuyerPrice = 3, wholeOnly = false, undercut = 0, onState, shouldStop } = {}) {
  const want = new Set(appids.map(Number));
  const cards = (await getCards(s, acc)).filter((c) => want.has(c.appid) && c.marketable);
  const prices = new Map();
  let listed = 0, expected = 0, skipped = 0, needConf = false;
  const byApp = {};   // appid → {n, sum}: что выставлено, для учёта продаж
  for (const c of cards) {
    if (shouldStop && shouldStop()) break;
    if (!prices.has(c.hash)) { prices.set(c.hash, await lowestPrice(c.hash, currencyId, acc, s)); await sleep(2000); }   // площадка режет частые запросы цены
    const low = prices.get(c.hash);
    if (low == null) { skipped++; continue; }                 // лотов нет — цену взять неоткуда, не продаём вслепую
    const buyer = Math.max(low - undercut, minBuyerPrice);      // undercut — на сколько дешевле самого дешёвого лота встать, чтобы уйти первым
    let receive = sellerGets(buyer);
    if (wholeOnly) receive = Math.floor(receive / 100) * 100;      // валюта без копеек: Steam принимает только целые суммы
    if (receive < 1) { skipped++; continue; }
    if (onState) onState(`выставляю ${c.name} (${listed + 1} из ${cards.length})`);
    const r = await sellItem(s, acc, c.assetid, receive);
    listed++; expected += receive; needConf = needConf || r.needsConfirmation;
    const b = byApp[c.appid] || (byApp[c.appid] = { n: 0, sum: 0 }); b.n++; b.sum += receive;
    await sleep(1500);
  }
  let confirmed = 0;
  if (needConf) {
    if (onState) onState('подтверждаю лоты'); await sleep(2000);
    for (let i = 0; i < 4 && confirmed < listed; i++) { const c = await confirmAll(s, acc); confirmed += c.done; if (!c.total) break; await sleep(2500); }      // список подтверждений приходит порциями
  }
  return { listed, expected, skipped, confirmed, found: cards.length, byApp, liq: liquidity(cards) };
}

/**
 * Свои лоты на площадке. Отдельные адреса списка лотов программе отвечают 429, но главная страница площадки открывается
 * и несёт в себе те же данные — читаем их оттуда. Возвращает [{id, assetid, classid, price (продавцу, мин. единицы), status, active}].
 */
async function myListings(s, acc) {
  const r = await httpRequest('https://steamcommunity.com/market/', { cookie: s.cookie, proxy: acc.proxy, timeout: 40000 });
  if (r.status !== 200) throw new Error('страница площадки: HTTP ' + r.status);
  const text = String(r.body || '').replace(/\\+"/g, '"'), out = new Map();
  const re = /"listing":\{"listingid":"(\d+)"[\s\S]{0,200}?"asset":\{[^}]{0,200}?"id":"(\d+)"[^}]{0,120}?"classid":"(\d+)"[\s\S]{0,400}?"price":"(\d+)"[\s\S]{0,400}?"status":(\d+),"active":(true|false)/g;
  let m;
  while ((m = re.exec(text))) if (!out.has(m[1])) out.set(m[1], { id: m[1], assetid: m[2], classid: m[3], price: Number(m[4]), status: Number(m[5]), active: m[6] === 'true' });
  return [...out.values()];
}
/** снять свой лот с площадки */
async function removeListing(s, acc, id) {
  const r = await httpRequest('https://steamcommunity.com/market/removelisting/' + id, { cookie: s.cookie, proxy: acc.proxy, timeout: 20000,
    headers: { Referer: 'https://steamcommunity.com/market/', Origin: 'https://steamcommunity.com', 'X-Requested-With': 'XMLHttpRequest' }, form: { sessionid: cookieVal(s.cookie, 'sessionid') } });
  return r.status === 200;
}
/** Сколько лотов аккаунта ещё висит на площадке (новый протокол площадки); null — не удалось узнать */
async function activeListingsCount(s, acc) {
  try {
    const qp = encodeURIComponent(JSON.stringify([0, 1, { bGetAllData: false, category: 'active' }]));
    const r = await httpRequest(`https://steamcommunity.com/market/actions?q=QueryMyListings&qp=${qp}`, { cookie: s.cookie, proxy: acc.proxy, headers: { 'x-valve-request-type': 'queryAction', Referer: 'https://steamcommunity.com/market/' } });
    const j = tryJson(r.body), d = j && (j.data || j);
    if (d && Number.isFinite(Number(d.cTotal))) return Number(d.cTotal);
    dump('mylistings', `HTTP ${r.status}\n${r.body}`);
  } catch { /* */ }
  return null;
}

// ---------- обмены: сбор карточек на один аккаунт ----------
/** «https://steamcommunity.com/tradeoffer/new/?partner=123&token=AbC» → {partner, partner64, token} или null */
function parseTradeUrl(url) {
  const m = String(url || '').match(/partner=(\d+)/), t = String(url || '').match(/token=([\w-]+)/);
  if (!m || !t) return null;
  return { partner: m[1], partner64: (76561197960265728n + BigInt(m[1])).toString(), token: t[1] };
}
/**
 * Отправить получателю to = {partner, partner64, token} все обмениваемые карточки (игр appids, либо все, если appids пуст).
 * Возвращает {cards, byApp: {appid: n}, offers: [id], confirmed}
 */
async function sendCards(s, acc, to, { appids, perOffer = 200, onState } = {}) {
  const want = appids && appids.length ? new Set(appids.map(Number)) : null;
  const cards = (await getCards(s, acc)).filter((c) => c.tradable && (!want || want.has(c.appid)));
  const out = { cards: 0, byApp: {}, offers: [], confirmed: 0 };
  if (!cards.length) return out;
  await ackTrade(s, acc);
  const referer = `https://steamcommunity.com/tradeoffer/new/?partner=${to.partner}&token=${to.token}`;
  let needConf = false;
  for (let i = 0; i < cards.length; i += perOffer) {
    const part = cards.slice(i, i + perOffer);
    if (onState) onState(`отправляю обмен: ${part.length} карточек`);
    const r = await httpRequest('https://steamcommunity.com/tradeoffer/new/send', { cookie: s.cookie, proxy: acc.proxy, headers: { Referer: referer, Origin: 'https://steamcommunity.com' },
      form: { sessionid: cookieVal(s.cookie, 'sessionid'), serverid: 1, partner: to.partner64, tradeoffermessage: '', captcha: '',
        json_tradeoffer: JSON.stringify({ newversion: true, version: 2, me: { assets: part.map((c) => ({ appid: 753, contextid: '6', amount: 1, assetid: c.assetid })), currency: [], ready: false }, them: { assets: [], currency: [], ready: false } }),
        trade_offer_create_params: JSON.stringify({ trade_offer_access_token: to.token }) } });
    const j = tryJson(r.body);
    if (!j || !j.tradeofferid) { dump('tradeoffer_send', `HTTP ${r.status}\n${r.body}`); throw new Error('обмен не отправлен: ' + (j && j.strError ? j.strError : 'HTTP ' + r.status)); }
    out.offers.push(String(j.tradeofferid)); out.cards += part.length;
    for (const c of part) out.byApp[c.appid] = (out.byApp[c.appid] || 0) + 1;
    needConf = needConf || !!j.needs_mobile_confirmation;
    await sleep(1500);
  }
  if (needConf) { if (onState) onState('подтверждаю обмен'); await sleep(2000); out.confirmed = (await confirmAll(s, acc)).done; }
  return out;
}
/** Принять входящий обмен id от отправителя partner64 (сессия получателя) */
async function acceptOffer(s, acc, id, partner64) {
  await ackTrade(s, acc);
  const r = await httpRequest(`https://steamcommunity.com/tradeoffer/${id}/accept`, { cookie: s.cookie, proxy: acc.proxy, headers: { Referer: `https://steamcommunity.com/tradeoffer/${id}/`, Origin: 'https://steamcommunity.com' },
    form: { sessionid: cookieVal(s.cookie, 'sessionid'), serverid: 1, tradeofferid: id, partner: partner64, captcha: '' } });
  const j = tryJson(r.body);
  if (!j || !j.tradeid) { dump('tradeoffer_accept', `HTTP ${r.status}\n${r.body}`); throw new Error('обмен не принят: ' + (j && j.strError ? j.strError : 'HTTP ' + r.status)); }
  return true;
}

// ---------- покупка с кошелька ----------
/**
 * Купить пакет (subid) на этот аккаунт за деньги кошелька.
 * maxTotal — предел итоговой суммы в минимальных единицах: если Steam насчитал больше, покупка отменяется.
 * Возвращает {total} — списанная сумма в минимальных единицах.
 */
async function buyPackage(s, acc, subid, { country, maxTotal }) {
  const base = { cookie: s.cookie, proxy: acc.proxy };
  const sessionid = cookieVal(s.cookie, 'sessionid');
  const token = (cookieVal(s.cookie, 'steamLoginSecure').split('||')[1]) || '';
  if (!token) throw new Error('покупка: в сессии нет токена доступа');
  // 0. корзина могла остаться от прошлой оборвавшейся попытки — чистим, чтобы набор не лёг в неё дважды (ошибка очистки не мешает покупке)
  try { await httpRequest(`https://api.steampowered.com/IAccountCartService/DeleteCart/v1/?access_token=${encodeURIComponent(token)}`, { proxy: acc.proxy, form: { input_json: '{}' } }); } catch { /* */ }
  // 1. в корзину
  const add = await httpRequest(`https://api.steampowered.com/IAccountCartService/AddItemsToCart/v1/?access_token=${encodeURIComponent(token)}`, { proxy: acc.proxy,
    form: { input_json: JSON.stringify({ user_country: country, items: [{ packageid: Number(subid) }], navdata: { domain: 'store.steampowered.com', controller: 'default', method: 'default', submethod: '', feature: '', depth: 1, countrycode: country, webkey: 0, is_client: false, curator_data: { clanid: 0, listid: 0 }, is_likely_bot: false, is_utm: false } }) } });
  const addJ = tryJson(add.body);
  if (add.status !== 200 || !addJ || !addJ.response) { dump('cart_add', `HTTP ${add.status}\n${add.body}`); throw new Error('покупка: не добавилось в корзину (HTTP ' + add.status + ')'); }
  // 2. начало оплаты
  const init = await httpRequest('https://checkout.steampowered.com/checkout/inittransaction/', { ...base, headers: { Referer: 'https://checkout.steampowered.com/checkout/?accountcart=1', Origin: 'https://checkout.steampowered.com' },
    form: { gidShoppingCart: -1, gidReplayOfTransID: -1, bUseAccountCart: 1, PaymentMethod: 'steamaccount', abortPendingTransactions: 1, bHasCardInfo: 0, CardNumber: '', CardExpirationYear: '', CardExpirationMonth: '',
      FirstName: '', LastName: '', Address: '', AddressTwo: '', Country: country, City: '', State: '', PostalCode: '', Phone: '', ShippingFirstName: '', ShippingLastName: '', ShippingAddress: '', ShippingAddressTwo: '',
      ShippingCountry: country, ShippingCity: '', ShippingState: '', ShippingPostalCode: '', ShippingPhone: '', bIsGift: 0, GifteeAccountID: 0, GifteeEmail: '', GifteeName: '', GiftMessage: '', Sentiment: '', Signature: '',
      ScheduledSendOnDate: 0, BankAccount: '', BankCode: '', BankIBAN: '', BankBIC: '', TPBankID: '', BankAccountID: '', bSaveBillingAddress: 1, gidPaymentID: '', bUseRemainingSteamAccount: 1, bPreAuthOnly: 0, sessionid } });
  const initJ = tryJson(init.body);
  if (!initJ || initJ.success !== 1 || !initJ.transid) {
    dump('checkout_init', `HTTP ${init.status}\n${init.body}`);
    const e = new Error('покупка: Steam не начал оплату' + (initJ ? ` (success=${initJ.success}, detail=${initJ.purchaseresultdetail}${initJ.errorText || initJ.strErrorMessage ? ', ' + String(initJ.errorText || initJ.strErrorMessage).replace(/<[^>]+>/g, ' ').slice(0, 120) : ''}; поля: ${Object.keys(initJ).join(',').slice(0, 120)})` : ` (HTTP ${init.status})`));
    e.needFreshLogin = !!initJ && initJ.success === 2;   // Steam требует свежий вход по паролю
    throw e;
  }
  const transid = initJ.transid;
  // 3. итоговая сумма — сверяем с пределом до списания
  const fin = await httpRequest(`https://checkout.steampowered.com/checkout/getfinalprice/?count=1&transid=${transid}&purchasetype=self&microtxnid=-1&cart=-1&gidReplayOfTransID=-1`, base);
  const finJ = tryJson(fin.body);
  if (!finJ || finJ.success !== 1) { dump('checkout_final', `HTTP ${fin.status}\n${fin.body}`); throw new Error('покупка: не получена итоговая сумма'); }
  const total = Number(finJ.total);
  if (!(total >= 0) || total > maxTotal) throw new Error(`покупка отменена: Steam насчитал ${total / 100}, предел ${maxTotal / 100}`);
  // 4. списание
  const done = await httpRequest('https://checkout.steampowered.com/checkout/finalizetransaction/', { ...base, headers: { Referer: 'https://checkout.steampowered.com/checkout/?accountcart=1', Origin: 'https://checkout.steampowered.com' },
    form: { transid, CardCVV2: '', browserInfo: JSON.stringify({ language: 'en-US', javaEnabled: 'false', colorDepth: 24, screenHeight: 1080, screenWidth: 1920 }) } });
  const doneJ = tryJson(done.body);
  if (!doneJ || ![1, 22].includes(doneJ.success)) { dump('checkout_finalize', `HTTP ${done.status}\n${done.body}`); throw new Error('покупка: списание не прошло' + (doneJ ? ` (success=${doneJ.success}, detail=${doneJ.purchaseresultdetail})` : '')); }
  // 5. ждём завершения
  for (let i = 0; i < 12; i++) {
    await sleep(2500);
    const st = await httpRequest(`https://checkout.steampowered.com/checkout/transactionstatus/?count=${i + 1}&transid=${transid}`, base);
    const stJ = tryJson(st.body);
    if (stJ && stJ.success === 1) return { total };
    if (stJ && ![22, 1].includes(stJ.success)) { dump('checkout_status', st.body); throw new Error(`покупка: Steam отклонил (success=${stJ.success}, detail=${stJ.purchaseresultdetail})`); }
  }
  throw new Error('покупка: Steam не подтвердил завершение за 30 секунд — проверь аккаунт вручную');
}

/**
 * Открыть веб-сессию аккаунта в браузере. По refresh-токену Steam через свой же механизм переноса сессии
 * (login.steampowered.com/jwt/finalizelogin → settoken на каждом домене) ставит кукис входа — тот же путь,
 * которым работает обычная кнопка входа на сайте Steam. Пароль при этом нигде не печатается.
 * ВАЖНО: до первого живого запуска не проверено; каждый непонятный ответ Steam падает в data/debug/.
 * Возвращает { sessionid, steamID, transfers } — список POST-переходов, которые должен выполнить сам браузер.
 */
async function webLoginTransfer(refreshToken, acc) {
  if (!refreshToken) throw new Error('нет refresh-токена — сначала проверь аккаунт');
  const sessionid = crypto.randomBytes(12).toString('hex');
  const r = await httpRequest('https://login.steampowered.com/jwt/finalizelogin', {
    proxy: acc && acc.proxy,
    form: { nonce: refreshToken, sessionid, redir: 'https://steamcommunity.com/login/home/?goto=' },
    headers: { Referer: 'https://steamcommunity.com/', Origin: 'https://steamcommunity.com', 'X-Requested-With': 'XMLHttpRequest' },
  });
  const j = tryJson(r.body);
  if (!j || !Array.isArray(j.transfer_info)) { dump('finalizelogin', `HTTP ${r.status}\n${r.body}`); throw new Error('вход в браузере: Steam не отдал сессию' + (j && j.error ? ` (код ${j.error})` : ` (HTTP ${r.status})`)); }
  return { sessionid, steamID: j.steamID || (acc && acc.steamid) || '', transfers: j.transfer_info };
}

/**
 * Открыта ли аккаунту торговая площадка. Steam отвечает на /market/eligibilitycheck/ кукисом webTradeEligibility
 * с полями allowed, reason, allowed_at_time, new_device_cooldown_days. После переделки площадки адрес мог измениться,
 * поэтому всё непонятное возвращается как «неизвестно» и не считается ошибкой аккаунта.
 */
async function marketAccess(s, acc) {
  let r = null, raw = null, err = '';
  for (let i = 0; i < 2 && !raw; i++) {          // прокси моргают: две попытки
    // Отметку о доступе Steam кладёт в cookie при открытии страницы площадки (на HEAD её не отдаёт, отдельный адрес eligibilitycheck отвечает 429).
    // Берём только заголовки ответа и сразу рвём соединение: сама страница (650 КБ, сжатая ~130 КБ) не скачивается.
    try { r = await httpRequest('https://steamcommunity.com/market/', { cookie: s.cookie, proxy: acc.proxy, timeout: 25000, headersOnly: true, tries: 1 }); }
    catch (e) { err = String(e.message || e).slice(0, 40); r = null; await sleep(3000); continue; }
    if (r.status === 429 || r.status === 407) break;      // 429 — Steam просит притормозить, 407 — прокси не принял пароль: повтор только сожжёт трафик
    raw = (r.setCookie || []).map((c) => /^webTradeEligibility=([^;]+)/.exec(c)).filter(Boolean).map((m) => m[1])[0];
    if (!raw) await sleep(2500);
  }
  if (!r) return { known: false, note: err || 'нет ответа', at: Date.now() };
  let j = null; if (raw) { try { j = JSON.parse(decodeURIComponent(raw)); } catch { j = null; } }
  if (!j || typeof j.allowed === 'undefined') return { known: false, note: 'HTTP ' + r.status + (r.location ? ' → ' + String(r.location).replace(/\d{17}/, '…').slice(0, 50) : ''), at: Date.now() };
  return { known: true, allowed: !!Number(j.allowed), reason: Number(j.reason) || 0, allowedAt: Number(j.allowed_at_time) ? Number(j.allowed_at_time) * 1000 : 0, cooldownDays: Number(j.new_device_cooldown_days) || 0, at: Date.now() };
}

const lastVolume = (hash) => (lastInfo.get(hash) || {}).volume || 0;

// ---------- площадка Steam после переделки (декабрь 2026): запросы самой страницы поиска ----------
// Старый /market/search/render отдаёт 404. Страница ходит на /market/actions?q=Search с заголовком x-valve-request-type
// и принимает только вошедших (без входа — 429). Цены приходят в валюте кошелька того, кто спрашивает.
const MARKET_HEAD = { 'x-valve-request-type': 'queryAction', Referer: 'https://steamcommunity.com/market/' };
/** одна страница поиска (30 строк): {total, items: [{hash, name, type, sell, buy, low, cur}]}; low — минимальные единицы валюты № cur */
async function marketSearch(s, acc, { appid = 753, query = '', filters = {}, start = 0, currencyId = 0 } = {}) {
  const qp = encodeURIComponent(JSON.stringify([{ appid, strQuery: query, filters, price: currencyId ? { eCurrency: currencyId } : {}, accessoryFilters: {}, start }]));
  const r = await httpRequest(`https://steamcommunity.com/market/actions?q=Search&qp=${qp}`, { cookie: s.cookie, proxy: acc.proxy, headers: MARKET_HEAD });
  if (r.status === 429) throw new Error('площадка: слишком частые запросы (429)');
  if (r.status === 401 || r.status === 403) throw new Error('площадка: сессия не принята (HTTP ' + r.status + ')');
  const j = tryJson(r.body), d = j && (j.data || j);
  if (!d || !Array.isArray(d.results)) { dump('marketsearch', `HTTP ${r.status}\n${r.body}`); throw new Error('поиск площадки: непонятный ответ (HTTP ' + r.status + ')'); }
  return { total: Number(d.total_count) || 0, items: d.results.map((x) => ({ hash: x.strHash, name: (x.asset_description || {}).name || '', type: (x.asset_description || {}).type || '',
    sell: Number(x.cSellOrders) || 0, buy: Number(x.cBuyOrders) || 0, low: parsePrice(x.strMinSellSubtotal), cur: Number(x.eCurrency) || 0 })).filter((x) => x.hash) };
}
/** все обычные (не металлические) карточки игры одним-двумя запросами */
async function gameCards(s, acc, gameId, currencyId = 0) {
  const filters = { Game: ['app_' + gameId], item_class: ['item_class_2'], cardborder: ['cardborder_0'] }, out = [];
  for (let start = 0; start < 90; start += 30) {
    const p = await marketSearch(s, acc, { appid: 753, filters, start, currencyId });
    out.push(...p.items.filter((x) => x.hash.startsWith(gameId + '-')));
    if (!p.items.length || start + 30 >= p.total) break;
    await sleep(1500);
  }
  return out;
}
/** один предмет по точному названию (ключ и билет TF2): {low, sell, cur} или null */
async function itemQuote(s, acc, appid, hash, currencyId = 0) {
  const p = await marketSearch(s, acc, { appid, query: hash, currencyId });
  return p.items.find((x) => x.hash === hash) || null;
}
/** настоящие продажи предмета за последние days суток: {sales, median} — median в единицах валюты кошелька (не в минимальных) */
function parseHistory(j, days = 30, nowMs = Date.now()) {
  const from = nowMs - days * 86400e3, pr = []; let sales = 0, day = 0;
  for (const row of (j && j.prices) || []) {
    const t = Date.parse(String(row[0]).slice(0, 11) + ' UTC'), n = Number(row[2]) || 0;
    if (!(t >= from) || !n) continue;
    sales += n; pr.push([Number(row[1]) || 0, n]);
    const th = Date.parse(String(row[0]).slice(0, 11) + ' ' + (String(row[0]).slice(12, 14) || '00') + ':00 UTC');
    if (th >= nowMs - 86400e3) day += n;          // последние сутки отдаются по часам
  }
  pr.sort((a, b) => a[0] - b[0]);
  let acc2 = 0, median = null; for (const [p, n] of pr) { acc2 += n; if (acc2 * 2 >= sales) { median = p; break; } }
  return { sales, median, day };
}
async function priceHistory(s, acc, appid, hash, days = 30) {
  const r = await httpRequest(`https://steamcommunity.com/market/pricehistory/?appid=${appid}&market_hash_name=${encodeURIComponent(hash)}`, { cookie: s.cookie, proxy: acc.proxy, timeout: 75000, headers: { Referer: 'https://steamcommunity.com/market/' } });
  if (r.status === 429) throw new Error('площадка: слишком частые запросы (429)');
  const j = tryJson(r.body);
  if (!j || !j.success || !Array.isArray(j.prices)) { if (r.status !== 200) throw new Error('история продаж: HTTP ' + r.status); return null; }
  return parseHistory(j, days);
}
// ---------- покупка на площадке, крафт значка, перевод в самоцветы ----------
const AJAX_HEAD = (s, ref) => ({ Referer: ref || 'https://steamcommunity.com/market/', Origin: 'https://steamcommunity.com', 'X-Requested-With': 'XMLHttpRequest' });
/** запрос к странице профиля: Steam может перенаправить /profiles/<id>/… на /id/<имя>/… — повторяем туда же */
async function profileRequest(s, acc, suffix, opts = {}) {
  let url = `https://steamcommunity.com/profiles/${s.steamid}/${suffix}`, r = null;
  for (let hop = 0; hop < 3; hop++) {
    r = await httpRequest(url, { cookie: s.cookie, proxy: acc.proxy, ...opts });
    if (![301, 302, 303, 307, 308].includes(r.status) || !r.location) break;
    const to = new URL(r.location, url);
    if (to.hostname !== 'steamcommunity.com' || /\/login/i.test(to.pathname)) throw new Error('профиль: сессия не принята');
    url = to.toString();
  }
  return r;
}
/** весь инвентарь Steam (карточки, фоны, смайлики, самоцветы): [{assetid, appid, hash, name, cls, amount}]; cls: 2 карточка, 3 фон, 4 смайлик, 7 самоцветы */
async function getCommunityItems(s, acc) {
  const r = await httpRequest(`https://steamcommunity.com/inventory/${s.steamid}/753/6?l=english&count=2000`, { cookie: s.cookie, proxy: acc.proxy, headers: { Referer: `https://steamcommunity.com/profiles/${s.steamid}/inventory` } });
  if (r.status !== 200) throw new Error('инвентарь: HTTP ' + r.status);
  const j = tryJson(r.body);
  if (j === null && r.body.trim() === 'null') return [];
  if (!j) throw new Error('инвентарь: ответ не разобран');
  const desc = new Map((j.descriptions || []).map((d) => [`${d.classid}_${d.instanceid}`, d])), out = [];
  for (const a of j.assets || []) {
    const d = desc.get(`${a.classid}_${a.instanceid}`); if (!d) continue;
    const t = (d.tags || []).find((x) => x.category === 'item_class');
    out.push({ assetid: a.assetid, amount: Number(a.amount) || 1, appid: Number(d.market_fee_app) || Number(String(d.market_hash_name).split('-')[0]) || 0, hash: d.market_hash_name, name: d.name,
      cls: t ? Number(String(t.internal_name).replace('item_class_', '')) : 0, foil: (d.tags || []).some((x) => x.category === 'cardborder' && x.internal_name === 'cardborder_1'), tradable: d.tradable == 1, marketable: d.marketable == 1,
      hold: [d.cache_expiration || '', ...(d.owner_descriptions || []).map((x) => String(x.value || '').replace(/<[^>]+>/g, ' ')), ...(d.descriptions || []).map((x) => String(x.value || '').replace(/<[^>]+>/g, ' ')).filter((v) => /tradable|marketable|expire|after|until/i.test(v))].filter(Boolean).join(' | ').replace(/\s+/g, ' ').slice(0, 300) });
  }
  return out;
}
/**
 * Купить один товар площадки заявкой на покупку по цене не выше maxPrice (минимальные единицы валюты кошелька).
 * Заявка выше текущего минимального лота исполняется сразу по цене лота. Не исполнилась за waitSec — снимаем.
 * Возвращает {bought, orderid, note}. Адреса — прежние, не из новой страницы площадки: её /market/actions сессиям программы отвечает 429.
 */
async function buyCommodity(s, acc, hash, maxPrice, currencyId, { waitSec = 45, onState, getBalance } = {}) {
  const sid = cookieVal(s.cookie, 'sessionid'), ref = `https://steamcommunity.com/market/listings/753/${encodeURIComponent(hash)}`;
  const place = (confirmation) => httpRequest('https://steamcommunity.com/market/createbuyorder/', { cookie: s.cookie, proxy: acc.proxy, headers: AJAX_HEAD(s, ref),
    form: { sessionid: sid, currency: currencyId, appid: 753, market_hash_name: hash, price_total: maxPrice, tradefee_tax: 0, quantity: 1, billing_state: '', save_my_address: 0, ...(confirmation ? { confirmation } : {}) } });
  let r, j;
  try { r = await place(); j = tryJson(r.body); }
  catch (e) { throw new Error('заявка на покупку: ' + (e.message || e) + ' — могла встать, проверь инвентарь перед повтором'); }
  for (let i = 0; i < 2 && j && !j.buy_orderid && (j.need_confirmation || j.confirmation); i++) {       // заявку надо подтвердить в мобильном приложении
    const cid = (j.confirmation && j.confirmation.confirmation_id) || j.confirmation_id || '';
    if (onState) onState('подтверждаю заявку');
    await sleep(2500); await confirmAll(s, acc); await sleep(2500);
    r = await place(cid); j = tryJson(r.body);
  }
  if (!j) { dump('createbuyorder', `HTTP ${r.status}\n${r.body}`); throw new Error(`заявка на покупку: HTTP ${r.status}${r.status === 404 ? ' — адрес закрыт' : r.status === 429 ? ' — Steam режет запросы' : ''}`); }
  if (!j.buy_orderid) throw new Error('заявка на покупку: ' + String(j.message || JSON.stringify(j)).replace(/<[^>]+>/g, ' ').slice(0, 160));
  const orderid = String(j.buy_orderid), bal0 = getBalance ? getBalance() : null; let lastSt = '';
  const until = Date.now() + waitSec * 1000;      // ждём по часам: на медленном прокси каждый опрос сам тянулся до двух минут, и «45 секунд» превращались в 15 минут
  while (Date.now() < until) {
    await sleep(5000);
    let st = null;
    try { st = tryJson((await httpRequest(`https://steamcommunity.com/market/getbuyorderstatus/?sessionid=${encodeURIComponent(sid)}&buy_orderid=${orderid}`, { cookie: s.cookie, proxy: acc.proxy, headers: AJAX_HEAD(s, ref), timeout: 10000, tries: 1 })).body); }
    catch { /* прокси моргнул — заявка уже стоит, просто спросим ещё раз */ }
    if (st) lastSt = JSON.stringify(st).slice(0, 160);
    // надёжнее всего — кошелёк: Steam сам присылает новый баланс, как только заявка исполнилась (проверено 01.01.2027: статус заявки «исполнена» не показал, а деньги списались)
    if (getBalance && bal0 != null && getBalance() != null && getBalance() < bal0 - 0.0001) return { bought: true, orderid, paid: Math.round((bal0 - getBalance()) * 100) };
    if (st && st.success == 1 && (st.purchased == 1 || Number(st.quantity_remaining) === 0 || (st.purchases || []).length)) return { bought: true, orderid, paid: (st.purchases || []).reduce((n, x) => n + (Number(x.price_total) || 0), 0) || null };
  }
  let c = null;
  for (let i = 0; i < 3 && !(c && c.success == 1); i++) { try { c = tryJson((await httpRequest('https://steamcommunity.com/market/cancelbuyorder/', { cookie: s.cookie, proxy: acc.proxy, headers: AJAX_HEAD(s, ref), form: { sessionid: sid, buy_orderid: orderid }, timeout: 15000 })).body); } catch { await sleep(3000); } }
  if (getBalance && bal0 != null && getBalance() != null && getBalance() < bal0 - 0.0001) return { bought: true, orderid, paid: Math.round((bal0 - getBalance()) * 100) };
  return { bought: false, orderid, note: 'не исполнилась за ' + waitSec + ' с — ' + (c && c.success == 1 ? 'снята' : 'снять не удалось (заявка могла исполниться или висит)') + (lastSt ? '; статус: ' + lastSt : '') };
}
// ---------- инвентарь Steam для игр: выпадение предметов за наигранное время ----------
// Игры, которые «роняют» предметы через сам Steam (а не через свой сервер), делают это двумя вызовами службы инвентаря:
// GetItemDefMeta — узнать версию списка предметов игры, ConsumePlaytime — «обменять наигранное время на предмет». Клиент игры делает ровно то же.
const SteamUserLib = require('steam-user');
const PSchema = require('steam-user/protobufs/generated/_load.js');
function unified(user, method, Req, Res, data, ms = 20000) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('timeout')), ms);
    try {
      user._send({ msg: SteamUserLib.EMsg.ServiceMethodCallFromClient, proto: { target_job_name: method } }, PSchema[Req].encode(PSchema[Req].create(data)).finish(), (body, hdr) => {
        clearTimeout(t);
        try { const buf = Buffer.isBuffer(body) ? body : body && typeof body.toBuffer === 'function' ? body.toBuffer() : null; const o = buf ? PSchema[Res].toObject(PSchema[Res].decode(buf), { longs: String }) : (body || {}); resolve({ eresult: hdr && hdr.proto ? hdr.proto.eresult : null, rawBytes: buf ? buf.length : -1, ...o }); } catch (e) { reject(e); }
      });
    } catch (e) { clearTimeout(t); reject(e); }
  });
}
const itemDefCache = new Map();      // appid → {at, defs}
/** список предметов игры (общий для всех аккаунтов, качается один раз напрямую, без прокси): [{itemdefid, type, name, ...}] */
async function itemDefs(s, appid) {
  const c = itemDefCache.get(appid);
  if (c && Date.now() - c.at < 6 * 3600e3) return c.defs;
  const meta = await unified(s.user, 'Inventory.GetItemDefMeta#1', 'CInventory_GetItemDefMeta_Request', 'CInventory_GetItemDefMeta_Response', { appid });
  if (!meta.digest) throw new Error('у игры нет инвентаря Steam (код ' + meta.eresult + ', байт ' + meta.rawBytes + ', поля ' + Object.keys(meta).join(',') + ')');
  const r = await httpRequest(`https://api.steampowered.com/IGameInventory/GetItemDefArchive/v1/?appid=${appid}&digest=${encodeURIComponent(meta.digest)}`, { timeout: 60000 });
  const defs = tryJson(String(r.body || '').replace(/\u0000+$/, '').replace(/\0+$/, ''));
  if (!Array.isArray(defs)) throw new Error('список предметов игры не разобран (HTTP ' + r.status + ')');
  itemDefCache.set(appid, { at: Date.now(), defs });
  return defs;
}
/** забрать всё, что игра должна за наигранное время: {generators, granted: [{itemdefid, name, quantity}], errors} */
async function consumePlaytime(s, appid) {
  const defs = await itemDefs(s, appid), byId = new Map(defs.map((d) => [String(d.itemdefid), d]));
  const gens = defs.filter((d) => d.type === 'playtimegenerator');
  const out = { generators: gens.length, defs: defs.length, types: defs.reduce((m, d) => { m[d.type || '?'] = (m[d.type || '?'] || 0) + 1; return m; }, {}), gen: gens.slice(0, 6).map((g) => ({ id: String(g.itemdefid), name: g.name, bundle: String(g.bundle || '').slice(0, 80), interval: g.drop_interval, window: g.drop_window, max: g.drop_max_per_window })), granted: [], errors: [] };
  for (const g of gens.slice(0, 12)) {
    try {
      const r = await unified(s.user, 'Inventory.ConsumePlaytime#1', 'CInventory_ConsumePlaytime_Request', 'CInventory_Response', { appid, itemdefid: String(g.itemdefid) });
      for (const it of tryJson(r.item_json || '[]') || []) { const d = byId.get(String(it.itemdefid)) || {}; out.granted.push({ itemdefid: String(it.itemdefid), name: d.name || d.market_hash_name || '', quantity: Number(it.quantity) || 1, tradable: d.tradable, marketable: d.marketable }); }
      if (r.eresult && r.eresult !== 1 && out.errors.length < 3) out.errors.push('код ' + r.eresult);
    } catch (e) { if (out.errors.length < 3) out.errors.push(String(e.message || e).slice(0, 60)); }
    await sleep(800);
  }
  return out;
}
/** входящие активные обмены аккаунта через веб-API Steam (ключ сессии из cookie): [{id, partner64, give: [...], receive: [...], escrow}] с описаниями предметов */
async function incomingOffers(s, acc) {
  const token = cookieVal(s.cookie, 'steamLoginSecure').split('||')[1] || '';
  if (!token) throw new Error('нет ключа веб-сессии');
  const r = await httpRequest(`https://api.steampowered.com/IEconService/GetTradeOffers/v1/?access_token=${encodeURIComponent(token)}&get_received_offers=1&active_only=1&get_descriptions=1&language=english`, { proxy: acc.proxy, timeout: 30000 });
  const j = tryJson(r.body);
  if (r.status !== 200 || !j || !j.response) throw new Error('список обменов: HTTP ' + r.status);
  const desc = new Map((j.response.descriptions || []).map((d) => [`${d.appid}_${d.classid}_${d.instanceid}`, d]));
  const item = (x) => { const d = desc.get(`${x.appid}_${x.classid}_${x.instanceid}`) || {}; return { appid: Number(x.appid), contextid: String(x.contextid), assetid: String(x.assetid), amount: Number(x.amount) || 1, hash: d.market_hash_name || '', name: d.name || '', type: d.type || '' }; };
  return (j.response.trade_offers_received || []).filter((o) => o.trade_offer_state === 2).map((o) => ({ id: String(o.tradeofferid), partner64: (BigInt(o.accountid_other) + 76561197960265728n).toString(),
    give: (o.items_to_give || []).map(item), receive: (o.items_to_receive || []).map(item), escrow: Number(o.escrow_end_date) || 0, message: o.message || '' }));
}
/** полные наборы карточек в списке: {sets, byGame: {appid: {sets, size, cards}}, leftover} — размер набора из sizes[appid], иначе по числу разных карточек */
function countSets(cards, sizes = {}) {
  const g = {};
  for (const c of cards) { const id = Number(c.appid) || Number(String(c.hash).split('-')[0]); if (c.foil) continue; const x = g[id] || (g[id] = {}); x[c.hash] = (x[c.hash] || 0) + (c.amount || 1); }
  const out = { sets: 0, byGame: {}, leftover: 0 };
  for (const [id, m] of Object.entries(g)) {
    const size = sizes[id] || Object.keys(m).length, counts = Object.values(m), n = Object.keys(m).length >= size ? Math.min(...counts) : 0, total = counts.reduce((a, b) => a + b, 0);
    out.byGame[id] = { sets: n, size, cards: total }; out.sets += n; out.leftover += total - n * size;
  }
  return out;
}
/** своя ссылка на обмен аккаунта: {partner, partner64, token} или null */
async function ownTradeUrl(s, acc) {
  const r = await profileRequest(s, acc, 'tradeoffers/privacy', {});
  const m = /tradeoffer\/new\/\?partner=(\d+)&(?:amp;)?token=([\w-]+)/.exec(r.body || '');
  if (m) return parseTradeUrl(`partner=${m[1]}&token=${m[2]}`);
  // страница не отдала ссылку (профиль не настроен, переадресация) — спрашиваем ключ обмена через само подключение Steam, как это делает Standard
  if (!s.user) return null;
  const t = await unified(s.user, 'Econ.GetTradeOfferAccessToken#1', 'CEcon_GetTradeOfferAccessToken_Request', 'CEcon_GetTradeOfferAccessToken_Response', { generate_new_token: false }).catch(() => null);
  if (!t || !t.trade_offer_access_token) return null;
  return parseTradeUrl(`partner=${(BigInt(s.steamid) - 76561197960265728n).toString()}&token=${t.trade_offer_access_token}`);
}
/** настройки приватности аккаунта: {PrivacyProfile, PrivacyInventory, ...}; 1 — скрыто, 2 — друзьям, 3 — всем. null — не прочиталось */
async function getPrivacy(s, acc) {
  const r = await profileRequest(s, acc, 'edit/settings', {});
  const m = /PrivacySettings(?:&quot;|")\s*:\s*(\{[^}]*\})/.exec(r.body || '');
  if (!m) return null;
  return tryJson(m[1].replace(/&quot;/g, '"'));
}
/** открыть инвентарь (и профиль) аккаунта всем — без этого боты не видят карточки; подарки остаются скрытыми */
async function openInventory(s, acc) {
  const cur = (await getPrivacy(s, acc)) || {};
  const Privacy = { PrivacyProfile: 3, PrivacyInventory: 3, PrivacyInventoryGifts: 1, PrivacyOwnedGames: cur.PrivacyOwnedGames || 1, PrivacyPlaytime: cur.PrivacyPlaytime || 1, PrivacyFriendsList: cur.PrivacyFriendsList || 1 };
  const r = await httpRequest(`https://steamcommunity.com/profiles/${s.steamid}/ajaxsetprivacy/`, { cookie: s.cookie, proxy: acc.proxy, headers: { Referer: `https://steamcommunity.com/profiles/${s.steamid}/edit/settings`, Origin: 'https://steamcommunity.com' },
    form: { sessionid: cookieVal(s.cookie, 'sessionid'), Privacy: JSON.stringify(Privacy), eCommentPermission: 0 }, timeout: 20000 });
  const j = tryJson(r.body);
  if (!j || j.success !== 1) throw new Error('приватность не изменена: HTTP ' + r.status);
  return j.Privacy && j.Privacy.PrivacySettings ? j.Privacy.PrivacySettings : Privacy;
}
/** один раз на аккаунт подтвердить предупреждение Steam о защите обменов — без этого новые обмены не отправляются и не принимаются */
async function ackTrade(s, acc) {
  if (acc.tradeAck) return;
  const r = await httpRequest('https://steamcommunity.com/trade/new/acknowledge', { cookie: s.cookie, proxy: acc.proxy, headers: { Referer: 'https://steamcommunity.com/', Origin: 'https://steamcommunity.com' }, form: { sessionid: cookieVal(s.cookie, 'sessionid'), message: 1 }, timeout: 20000 }).catch(() => null);
  if (r && r.status === 200) acc.tradeAck = Date.now();
}
/** отправить получателю to конкретные предметы инвентаря Steam [{assetid, amount}] одним обменом; возвращает {offer, confirmed} */
async function sendItems(s, acc, to, items) {
  const referer = `https://steamcommunity.com/tradeoffer/new/?partner=${to.partner}&token=${to.token}`;
  const r = await httpRequest('https://steamcommunity.com/tradeoffer/new/send', { cookie: s.cookie, proxy: acc.proxy, headers: { Referer: referer, Origin: 'https://steamcommunity.com' },
    form: { sessionid: cookieVal(s.cookie, 'sessionid'), serverid: 1, partner: to.partner64, tradeoffermessage: '', captcha: '',
      json_tradeoffer: JSON.stringify({ newversion: true, version: 2, me: { assets: items.map((c) => ({ appid: 753, contextid: '6', amount: c.amount || 1, assetid: c.assetid })), currency: [], ready: false }, them: { assets: [], currency: [], ready: false } }),
      trade_offer_create_params: JSON.stringify({ trade_offer_access_token: to.token }) } });
  const j = tryJson(r.body);
  if (!j || !j.tradeofferid) { dump('tradeoffer_send', `HTTP ${r.status}\n${r.body}`); throw new Error('обмен не отправлен: ' + (j && j.strError ? String(j.strError).replace(/<[^>]+>/g, ' ').slice(0, 200) : 'HTTP ' + r.status)); }
  let confirmed = 0;
  if (j.needs_mobile_confirmation) { await sleep(2500); confirmed = (await confirmAll(s, acc)).done; }
  return { offer: String(j.tradeofferid), needConf: !!j.needs_mobile_confirmation, confirmed };
}
/** скрафтить значок игры на один уровень; возвращает {level, items: [названия выпавшего]} */
async function craftBadge(s, acc, appid) {
  const r = await profileRequest(s, acc, 'ajaxcraftbadge/', { headers: AJAX_HEAD(s, `https://steamcommunity.com/profiles/${s.steamid}/gamecards/${appid}/`),
    form: { appid, series: 1, border_color: 0, levels: 1, sessionid: cookieVal(s.cookie, 'sessionid') } });
  const j = tryJson(r.body);
  if (!j) { dump('craftbadge', `HTTP ${r.status}\n${r.body}`); throw new Error('крафт: HTTP ' + r.status); }
  if (j.success != 1) throw new Error('крафт: ' + String(j.message || JSON.stringify(j)).slice(0, 160));
  return { level: j.Badge ? Number(j.Badge.level) || null : null, items: (j.rgDroppedItems || []).map((x) => x.title || x.label || x.name || '?') };
}
/** перевести предмет в самоцветы; возвращает число самоцветов */
async function grindIntoGems(s, acc, item) {
  const sid = cookieVal(s.cookie, 'sessionid'), head = AJAX_HEAD(s, `https://steamcommunity.com/profiles/${s.steamid}/inventory/`);
  const gr = await profileRequest(s, acc, `ajaxgetgoovalue/?sessionid=${encodeURIComponent(sid)}&appid=${item.appid}&assetid=${item.assetid}&contextid=6`, { headers: head }).catch((e) => ({ status: 0, body: String(e.message || e) }));
  const g = tryJson(gr.body);
  // Steam отвечает без поля success: {strTitle, strHTML: «… is worth 100 Gems …», goo_value}
  if (g && !(Number(g.goo_value) > 0)) { const m = /worth\s+([\d,]+)\s+Gems?/i.exec(String(g.strHTML || '')); if (m) g.goo_value = Number(m[1].replace(/,/g, '')); }
  if (!g || !(Number(g.goo_value) > 0)) throw new Error(`самоцветы: цена предмета не получена (HTTP ${gr.status}: ${String(gr.body || '').replace(/\s+/g, ' ').slice(0, 120)})`);
  const r = await profileRequest(s, acc, 'ajaxgrindintogoo/', { headers: head, form: { sessionid: sid, appid: item.appid, assetid: item.assetid, contextid: 6, goo_value_expected: g.goo_value } });
  const j = tryJson(r.body);
  if (!j || j.success != 1) throw new Error('самоцветы: ' + (j ? String(j.message || JSON.stringify(j)).slice(0, 120) : 'HTTP ' + r.status));
  return Number(j['goo_value_received '] || j.goo_value_received || g.goo_value) || 0;
}
/** уровень значка игры на аккаунте (0 — не скрафчен); null — страница не прочиталась */
async function badgeLevel(s, acc, appid) {
  let url = `https://steamcommunity.com/profiles/${s.steamid}/gamecards/${appid}/?l=english`, r = null;
  for (let hop = 0; hop < 4; hop++) {
    r = await httpRequest(url, { cookie: s.cookie, proxy: acc.proxy });
    if (![301, 302, 303, 307].includes(r.status) || !r.location) break;
    const to = new URL(r.location, url);
    if (to.hostname !== 'steamcommunity.com' || /\/login/i.test(to.pathname)) return null;
    if (!to.searchParams.has('l')) to.searchParams.set('l', 'english');
    url = to.toString();
  }
  if (!r || r.status !== 200 || !/badge_detail|gamecard/i.test(r.body)) return null;
  const m = /Level\s+(\d+),\s*[\d,]+\s*XP/i.exec(r.body);
  return m ? Number(m[1]) : 0;
}
/** продаж за сутки и минимальная цена по priceoverview из открытой сессии; null — площадка не ответила по этому предмету */
async function dayVolume(s, acc, appid, hash, currencyId) {
  const r = await httpRequest(`https://steamcommunity.com/market/priceoverview/?appid=${appid}&currency=${currencyId}&market_hash_name=${encodeURIComponent(hash)}`, { cookie: s.cookie, proxy: acc.proxy });
  if (r.status === 429) throw new Error('площадка: слишком частые запросы (429)');
  const j = tryJson(r.body);
  if (!j || !j.success) return null;
  return { volume: Number(String(j.volume || '0').replace(/\D/g, '')) || 0, low: parsePrice(j.lowest_price), median: parsePrice(j.median_price) };
}
module.exports = { confList, confAccept, sellSame, sellerDecision, lowestPrice, sellerGets, buyerPays, myListings, removeListing, profileRequest, consumePlaytime, itemDefs, incomingOffers, countSets, ackTrade, getPrivacy, openInventory, ownTradeUrl, sendItems, getCommunityItems, buyCommodity, craftBadge, grindIntoGems, badgeLevel, marketSearch, gameCards, itemQuote, priceHistory, parseHistory, dayVolume, webLoginTransfer, marketAccess, lastVolume, parsePrice, buyerPays, sellerGets, parseInventory, getCards, lowestPrice, sellItem, confirmAll, sellCards, measure, liquidity, activeListingsCount, parseTradeUrl, sendCards, acceptOffer, buyPackage };
