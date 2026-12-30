/*
 * model.js — расчёт «куда сливать карточки и что из этого выйдет».
 *
 * Два канала на один аккаунт:
 *   market — выставить на площадке → деньги на кошельке → купить на них ключи TF2 → продать ключи за деньги;
 *   bots   — собрать наборы на один аккаунт и сдавать ботам по их курсу (наборов за ключ) → ключи → деньги.
 *            У ботов лимит на игру, поэтому большой объём уходит не сразу, а по мере того как лимиты освобождаются.
 *
 * Все суммы — в рублях «живыми деньгами», чтобы каналы можно было сравнивать.
 * Числа, помеченные ниже как ДОПУЩЕНИЕ, взяты не из замеров: они задают осторожность модели и уточняются тестами.
 */
'use strict';

const r2 = (x) => Math.round(x * 100) / 100;
/** комиссия площадки: сколько получит продавец при цене для покупателя (в копейках/центах) */
function sellerGets(buyer) {
  const pays = (s) => s + Math.max(1, Math.floor(s * 0.05)) + Math.max(1, Math.floor(s * 0.10));
  let s = Math.max(0, Math.floor(buyer / 1.15) + 2);
  while (s > 0 && pays(s) > buyer) s--;
  return s;
}
/** функция нормального распределения */
function phi(x) {
  const t = 1 / (1 + 0.2316419 * Math.abs(x)), d = 0.3989423 * Math.exp(-x * x / 2);
  const p = d * t * (0.3193815 + t * (-0.3565638 + t * (1.781478 + t * (-1.821256 + t * 1.330274))));
  return x > 0 ? 1 - p : p;
}

const PRIOR = {
  marketVolPerCard: 4,    // ДОПУЩЕНИЕ: пока ликвидность не измерена, считаем, что одна карточка игры продаётся 4 раза в сутки
  undercut: 0.95,         // ДОПУЩЕНИЕ: чтобы продать, приходится стоять чуть ниже минимального лота
  pool: 0.9,              // ДОПУЩЕНИЕ: из россыпи карточек складывается 90% наборов — карточки выпадают неравномерно
  sigmaMeasured: 0.25,    // ДОПУЩЕНИЕ: разброс итоговой выручки, когда ликвидность измерена
  sigmaUnknown: 0.6,      // ДОПУЩЕНИЕ: то же, когда не измерена
  sigmaBots: 0.2,         // ДОПУЩЕНИЕ: курс ботов меняется медленно
  sigmaBotsSlow: 0.15,    // ДОПУЩЕНИЕ: добавка к разбросу, когда сдача ботам растягивается на месяцы — курс и цена ключа успевают сдвинуться
  botRefillDays: 30,      // ДОПУЩЕНИЕ: лимит бота на игру освобождается примерно раз в месяц
  botShare: 0.3,          // ДОПУЩЕНИЕ: реально удаётся занять 30% суммарного лимита ботов на игру
  sigmaSuspect: 0.4,      // ДОПУЩЕНИЕ: добавка к разбросу, когда цена карточки неправдоподобно высока и взята с потолком
  execDefault: 0.85,      // ДОПУЩЕНИЕ: доля аккаунтов, которые пройдут путь до конца, пока своих тестов нет
};

/** курсы обмена из настроек и данных о ботах */
function rates(cfg, bots, key, ticket) {
  // цены на площадке программа берёт сама; число из настроек — только если задано вручную или площадка не ответила
  const pick = (manual, live, fallback) => (manual > 0 ? [manual, 'из настроек'] : live && live.marketRub ? [live.marketRub, live.src || 'с площадки'] : [fallback, 'запасное значение']);
  const [keyMarket, keyMarketSource] = pick(cfg.keyMarketRub, key, 178);
  const [ticketMarket, ticketMarketSource] = pick(cfg.ticketMarketRub, ticket, 87);
  const net = (rub) => sellerGets(Math.round(rub * 100)) / 100;
  // завести кошелёк: купить предмет у продавца за деньги и продать на площадке. Берём то, что выходит дешевле
  const inKey = cfg.keyBuyRub / net(keyMarket), inTicket = cfg.ticketBuyRub > 0 ? cfg.ticketBuyRub / net(ticketMarket) : Infinity;
  // вывести кошелёк: купить предмет на площадке и сдать за деньги. Берём то, что даёт больше
  const outKey = cfg.keySellRub / keyMarket, outTicket = cfg.ticketSellRub > 0 ? cfg.ticketSellRub / ticketMarket : 0;
  // дешёвые наборы боты берут по худшему тарифу, поэтому берём не середину, а три четверти списка курсов
  const list = bots && bots.live && Array.isArray(bots.list) ? bots.list.map((b) => b.rate).filter((x) => x > 0).sort((a, b) => a - b) : [];
  const live = list.length ? list[Math.min(list.length - 1, Math.floor(list.length * 0.75))] : bots && bots.live && bots.median ? bots.median : null;
  const botRate = cfg.botSetsPerKey > 0 ? cfg.botSetsPerKey : live || 9.5;
  return {
    keyBuy: cfg.keyBuyRub, keySell: cfg.keySellRub, keyMarket, keyMarketSource,
    ticketBuy: cfg.ticketBuyRub, ticketSell: cfg.ticketSellRub, ticketMarket, ticketMarketSource,
    inKey, inTicket, outKey, outTicket,
    cashPerWallet: Math.min(inKey, inTicket), fundWith: inTicket < inKey ? 'ticket' : 'key',       // 1 ₽ кошелька стоит столько ₽ деньгами
    walletToCash: Math.max(outKey, outTicket), cashWith: outTicket > outKey ? 'ticket' : 'key',     // 1 ₽ кошелька → столько ₽ деньгами
    botRate, botRateSource: cfg.botSetsPerKey > 0 ? 'из настроек' : live ? 'с сайта ботов' : 'запасное значение',
    botsCount: bots && bots.count ? bots.count : 20, botCap: cfg.botCapSets,
    botDays: cfg.botDays,
    horizon: cfg.horizonDays, share: cfg.marketSharePct / 100,
  };
}

/**
 * item: { cost — цена на один аккаунт в ₽, costKind: 'wallet' | 'cash' | 'none',
 *         cards: [{ appid, name, n — карточек в наборе, drops — выпадет на аккаунт, setRub — цена набора для покупателя }] }
 * N — число аккаунтов; R — rates(); ctx: { liq: {appid: {volPerCard, avgLow}}, vol: {appid: колебание цены 0..1}, exec: 0..1 | null }
 */
function evaluate(item, N, R, ctx = {}) {
  N = Math.max(1, Math.floor(N));
  const liq = ctx.liq || {}, vols = ctx.vol || {};
  const exec = ctx.exec == null ? PRIOR.execDefault : ctx.exec;
  const cost = item.costKind === 'wallet' ? item.cost * R.cashPerWallet : item.costKind === 'cash' ? item.cost : 0;
  const measured = item.cards.length > 0 && item.cards.every((c) => liq[c.appid] && liq[c.appid].volPerCard != null);
  const volat = Math.max(0, ...item.cards.map((c) => vols[c.appid] || 0));

  // --- площадка ---
  let mWallet = 0, mCapAcc = Infinity, mWorst = 1;
  const sane = ctx.sane || null, suspect = [];
  for (const c of item.cards) {
    const l = liq[c.appid];
    const raw = l && l.avgLow ? l.avgLow : c.setRub / c.n;                             // цена одной карточки для покупателя
    // пока цена не измерена на площадке, не верим ценам далеко за пределами обычных: у мёртвых игр висят лоты, которые никто не покупает
    const odd = !(l && l.avgLow) && sane && raw > sane.cap;
    const buyer = odd ? sane.cap : raw;
    if (odd) suspect.push({ appid: c.appid, name: c.name, raw: r2(raw), used: r2(buyer) });
    const net = sellerGets(Math.round(buyer * 100)) / 100;
    // чем дороже карточка относительно обычной, тем реже её покупают
    const priorVol = PRIOR.marketVolPerCard * (sane ? Math.min(1, (sane.median / Math.max(buyer, 0.01)) ** 2) : 1);
    const perDay = (l && l.volPerCard != null ? l.volPerCard : priorVol) * c.n;
    const cap = perDay * R.horizon * R.share, q = N * c.drops;                          // сколько карточек рынок съест за срок без обвала, и сколько несём мы
    let f = PRIOR.undercut * (q <= cap ? 1 : Math.sqrt(cap / Math.max(q, 1)));
    f = Math.max(f, net > 0 ? 0.01 / net : 0);                                          // ниже одной копейки продавцу цена не упадёт
    mWallet += c.drops * net * Math.min(1, f);
    mCapAcc = Math.min(mCapAcc, c.drops ? cap / c.drops : Infinity);
    mWorst = Math.min(mWorst, f);
  }
  const mOver = mCapAcc < Infinity ? Math.min(1, N / Math.max(mCapAcc, 1e-9)) : 0;
  const mSigma = Math.hypot(measured ? PRIOR.sigmaMeasured : PRIOR.sigmaUnknown, volat, N > mCapAcc ? 0.3 : 0, suspect.length ? PRIOR.sigmaSuspect : 0);

  // --- боты: наборы ---
  const setsAcc = item.cards.reduce((s, c) => s + c.drops / c.n, 0) * PRIOR.pool;       // наборов с одного аккаунта
  const botNow = R.botsCount * R.botCap * PRIOR.botShare;                               // столько наборов одной игры боты возьмут сразу
  const botAll = botNow * (1 + R.botDays / PRIOR.botRefillDays);                        // и столько — за весь срок, пока лимиты освобождаются
  let bSets = 0, bCapAcc = Infinity, bDays = 3;
  for (const c of item.cards) {
    const perAcc = c.drops / c.n * PRIOR.pool, need = N * perAcc;
    bSets += perAcc * Math.min(1, botAll / Math.max(need, 1e-9));
    bCapAcc = Math.min(bCapAcc, perAcc ? botAll / perAcc : Infinity);
    if (need > botNow) bDays = Math.max(bDays, Math.min(R.botDays, Math.ceil((need / botNow - 1) * PRIOR.botRefillDays)));
  }
  const bSigma = PRIOR.sigmaBots + PRIOR.sigmaBotsSlow * Math.min(1, bDays / Math.max(R.botDays, 1));

  const mk = (id, label, rev, sigma, capAcc, how, days) => {
    const ev = exec * rev - cost, plan = rev - cost;
    // шанс получить не меньше половины расчётной прибыли: выручка распределена логнормально вокруг расчётной
    let chance = null;
    if (plan > 0 && rev > 0) chance = exec * phi(Math.log(rev / (cost + plan / 2)) / Math.max(sigma, 0.05));
    return { id, label, rev: r2(rev), cost: r2(cost), profit: r2(plan), ev: r2(ev), roi: cost > 0 ? Math.round(plan / cost * 100) : null,
      chance: chance == null ? null : Math.round(chance * 100), sigma: r2(sigma), capAcc: capAcc === Infinity ? null : Math.floor(capAcc), over: capAcc !== Infinity && N > capAcc, how, days };
  };
  const channels = [
    mk('market', 'Площадка', mWallet * R.walletToCash, mSigma, mCapAcc,
      `карточки на площадку → ${r2(mWallet)} ₽ на кошелёк → ${R.cashWith === 'ticket' ? 'билеты' : 'ключи'} TF2 → деньги (1 ₽ кошелька = ${r2(R.walletToCash)} ₽)`, R.horizon),
    mk('bots', 'Боты', bSets * R.keySell / R.botRate, bSigma, bCapAcc,
      `собрать на один аккаунт → ${r2(setsAcc)} набора с аккаунта → ботам по ${R.botRate} наборов за ключ → ключ за ${R.keySell} ₽`, bDays),
  ];
  const best = channels.slice().sort((a, b) => b.ev - a.ev)[0];
  return { N, channels, best, cost: r2(cost), costWallet: item.costKind === 'wallet' ? item.cost : null, measured, exec: r2(exec), walletRev: r2(mWallet), walletProfit: item.costKind === 'wallet' ? r2(mWallet - item.cost) : null,
    total: r2(best.ev * N), suspect, mOver: r2(mOver), mWorst: r2(mWorst), setsAcc: r2(setsAcc) };
}

module.exports = { evaluate, rates, sellerGets, phi, PRIOR };
