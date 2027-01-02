// Проверки чистых функций: node --test (или npm test). Сеть и аккаунты не трогаются.
const test = require('node:test'), assert = require('node:assert');
const ops = require('./steamops.js');

test('комиссия площадки: продавец получает и покупатель платит', () => {
  assert.strictEqual(ops.sellerGets(300), 261);
  assert.strictEqual(ops.buyerPays(261), 300);
  assert.strictEqual(ops.sellerGets(3), 1);            // лот на дне цены: из трёх единиц продавцу одна
});
test('разбор цен в разных записях', () => {
  assert.strictEqual(ops.parsePrice('12,34 pуб.'), 1234);
  assert.strictEqual(ops.parsePrice('$0.03 USD'), 3);
});
test('ссылка на обмен', () => {
  const t = ops.parseTradeUrl('https://steamcommunity.com/tradeoffer/new/?partner=123&token=AbC-_12x');
  assert.deepStrictEqual(t, { partner: '123', partner64: '76561197960265851', token: 'AbC-_12x' });
  assert.strictEqual(ops.parseTradeUrl('https://example.com/'), null);
});
test('подсчёт полных наборов', () => {
  const cards = [{ appid: 1, hash: '1-a' }, { appid: 1, hash: '1-b' }, { appid: 1, hash: '1-a' }, { appid: 2, hash: '2-x' }, { appid: 1, hash: '1-c (Foil)', foil: true }];
  const r = ops.countSets(cards, { 1: 2, 2: 3 });
  assert.strictEqual(r.sets, 1);
  assert.strictEqual(r.byGame[1].sets, 1);
  assert.strictEqual(r.byGame[2].sets, 0);             // набор из трёх карточек, а есть одна
  assert.strictEqual(r.leftover, 2);
});
test('инвентарь: берутся только карточки', () => {
  const inv = { assets: [{ assetid: '1', classid: '10', instanceid: '0' }, { assetid: '2', classid: '11', instanceid: '0' }],
    descriptions: [{ classid: '10', instanceid: '0', market_hash_name: '440-Card', name: 'Card', market_fee_app: 440, tradable: 1, marketable: 1, tags: [{ category: 'item_class', internal_name: 'item_class_2' }] },
      { classid: '11', instanceid: '0', market_hash_name: '440-Bg', name: 'Bg', tradable: 1, marketable: 1, tags: [{ category: 'item_class', internal_name: 'item_class_3' }] }] };
  const r = ops.parseInventory(inv);
  assert.strictEqual(r.length, 1);
  assert.strictEqual(r[0].appid, 440);
});

test('всё, что app.js вызывает из steamops, действительно экспортировано', () => {
  const src = require('node:fs').readFileSync(require('node:path').join(__dirname, 'app.js'), 'utf8');
  const used = new Set([...src.matchAll(/\bops\.([A-Za-z_]\w*)\s*\(/g)].map((m) => m[1]));
  const missing = [...used].filter((n) => typeof ops[n] !== 'function');
  assert.deepStrictEqual(missing, []);
});
