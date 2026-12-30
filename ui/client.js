var dirty = false, wasRunning = null, lastReload = Date.now();
document.addEventListener('input', function () { dirty = true; });
function $(s, r) { return (r || document).querySelector(s); }
function fmt(n, d) { return Number(n || 0).toLocaleString('ru-RU', { minimumFractionDigits: d || 0, maximumFractionDigits: d || 0 }); }
function toast(text, kind, keep) {
  var t = document.createElement('div'); t.className = 'toast ' + (kind || '');
  var d = document.createElement('div'); d.textContent = text; t.appendChild(d);
  var b = document.createElement('button'); b.type = 'button'; b.textContent = '×'; b.setAttribute('aria-label', 'Закрыть'); b.onclick = function () { t.remove(); }; t.appendChild(b);
  $('#toasts').appendChild(t);
  if (!keep && kind !== 'bad') setTimeout(function () { t.remove(); }, 9000);
  return t;
}
async function openSteam(login) {
  toast('Вхожу в аккаунт ' + login + '…', 'ok');
  var j = await post('/api/open', { login: login }, { stay: true });
  if (j && j.url && !j.launched) window.open(j.url, '_blank');
}
async function post(url, data, opt) {
  var j;
  try { var r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data || {}) }); j = await r.json(); }
  catch (e) { toast('Нет связи с программой. Проверь, что окно с ней не закрыто.', 'bad'); return null; }
  if (j.error) { toast(j.error, 'bad'); return null; }
  if (opt && opt.stay) { if (j.msg) toast(j.msg, 'ok'); return j; }
  if (j.msg || j.note) try { sessionStorage.setItem('toast', JSON.stringify([j.msg || j.note, j.note ? 'warn' : 'ok'])); } catch (e) {}
  location.reload();
  return j;
}
function ask(text, fn) { if (confirm(text)) fn(); return false; }
function renderJob(j) {
  var el = $('#job'); if (!el) return;
  var run = j && !j.finishedAt;
  el.classList.toggle('show', !!run);
  document.querySelectorAll('[data-job]').forEach(function (b) { b.disabled = !!run || b.hasAttribute('data-off'); b.title = run ? 'Дождись окончания текущего задания или останови его' : (b.getAttribute('data-title') || ''); });
  if (!run) return;
  var pct = j.total ? Math.round(j.done / j.total * 100) : 0;
  $('.t', el).textContent = j.type + (j.stop ? ' — останавливается…' : '');
  $('.d', el).textContent = fmt(j.done) + ' из ' + fmt(j.total) + ' · в работе ' + j.active + (j.fail ? ' · с ошибкой ' + fmt(j.fail) : '') + (j.retried ? ' · повторов ' + fmt(j.retried) + ', помогло ' + fmt(j.fixed) : '') + (j.dropped ? ' · выбито карточек ' + fmt(j.dropped) : '') + (j.eta != null ? ' · осталось ~' + (j.eta < 1 ? 'меньше минуты' : fmt(j.eta) + ' мин') : '');
  $('.bar i', el).style.width = pct + '%';
  $('.stop', el).style.display = j.stop ? 'none' : '';
}
async function poll() {
  var s;
  try { s = await (await fetch('/api/status')).json(); } catch (e) { return; }
  var run = !!(s.job && !s.job.finishedAt);
  renderJob(s.job);
  var typing = document.activeElement && /INPUT|TEXTAREA|SELECT/.test(document.activeElement.tagName), dlg = $('dialog[open]');
  if (wasRunning === true && !run) {
    if (!dirty && !dlg) return location.reload();
    toast('Задание завершено: ' + s.job.type + '. Обнови страницу, чтобы увидеть результат.', 'ok', true);
  } else if (run && document.body.hasAttribute('data-live') && !dirty && !typing && !dlg && Date.now() - lastReload > 9000) return location.reload();
  wasRunning = run;
}
function stopJob() { post('/api/stop', {}, { stay: true }).then(function (j) { if (j) toast('Останавливаю: аккаунты, которые уже в работе, доделают текущий шаг.', 'warn'); poll(); }); }
// раскрытые блоки переживают обновление страницы
function keepDetails() {
  document.querySelectorAll('details[id]').forEach(function (d) {
    try { if (sessionStorage.getItem('d:' + d.id) === '1') d.open = true; } catch (e) {}
    d.addEventListener('toggle', function () { try { sessionStorage.setItem('d:' + d.id, d.open ? '1' : '0'); } catch (e) {} });
  });
}
// окно запуска теста
var cur = null;
function openTest(btn) {
  cur = { item: btn.dataset.item, name: btn.dataset.name, price: +btn.dataset.price, max: +btn.dataset.max, kind: btn.dataset.kind, rev: +btn.dataset.rev || 0, over: +btn.dataset.over || 0, sym: btn.dataset.sym };
  var d = $('#dlgTest'), f = $('form', d);
  $('h3', d).textContent = cur.name;
  f.n.max = cur.max; f.n.value = Math.min(cur.max, cur.kind === 'owned' ? 10 : 1);
  $('.avail', d).textContent = 'подходит ' + fmt(cur.max);
  f.sell.value = 'market';
  calcTest(); d.showModal(); f.n.select();
}
function setN(v) { var f = $('#dlgTest form'); f.n.value = Math.max(1, Math.min(cur.max, v === 'all' ? cur.max : v)); calcTest(); }
function calcTest() {
  var f = $('#dlgTest form'), n = Math.max(0, Math.min(cur.max, Math.floor(+f.n.value || 0))), s = $('#dlgTest .sum'), rows = [];
  if (cur.kind === 'owned') rows.push('Покупка не нужна: игра уже на аккаунтах.');
  else rows.push('Спишется с кошельков: ~' + fmt(n * cur.price, 2) + ' ' + cur.sym + ' (' + fmt(n) + ' × ' + fmt(cur.price, 2) + '), предел ' + fmt(n * cur.price * (1 + cur.over / 100), 2) + ' ' + cur.sym);
  if (f.sell.value === 'market') { if (cur.rev) rows.push('Ожидаемая выручка с карточек: ~' + fmt(n * cur.rev, 2) + ' ' + cur.sym + ', итог ~' + fmt(n * (cur.rev - cur.price), 2) + ' ' + cur.sym); else rows.push('Карточки будут выставлены по текущей минимальной цене.'); }
  else rows.push('Карточки останутся на аккаунтах — потом их можно собрать на один во вкладке «Сбор».');
  s.innerHTML = ''; rows.forEach(function (t) { var e = document.createElement('div'); e.textContent = t; s.appendChild(e); });
  $('#dlgTest .go').disabled = n < 1;
}
function submitTest() {
  var f = $('#dlgTest form'), n = Math.max(1, Math.min(cur.max, Math.floor(+f.n.value || 1)));
  $('#dlgTest').close(); dirty = false;
  post('/api/test', { item: cur.item, count: n, sell: f.sell.value });
  return false;
}
// импорт: вставленный текст и выбранные файлы maFile
async function sendImport(f) {
  var el = f.elements, files = Array.prototype.slice.call(el.ma.files || []), btn = f.querySelector('button.pri'), old = btn.textContent;
  btn.disabled = true;
  try {
    for (var i = 0; i < files.length; i += 200) {
      btn.textContent = 'Загружаю maFile: ' + Math.min(i + 200, files.length) + ' из ' + files.length;
      var part = await Promise.all(files.slice(i, i + 200).map(function (x) { return x.text().then(function (t) { return { name: x.name, text: t }; }); }));
      var r = await post('/api/import', { maFiles: part, run: false }, { stay: true });
      if (!r) { btn.disabled = false; btn.textContent = old; return false; }
    }
    btn.textContent = 'Импортирую…'; dirty = false;
    var j = await post('/api/import', { accountsText: el.acc.value, proxiesText: el.prx.value });
    if (!j) { btn.disabled = false; btn.textContent = old; }
  } catch (e) { toast('Не получилось прочитать файлы: ' + e.message, 'bad'); btn.disabled = false; btn.textContent = old; }
  return false;
}
document.addEventListener('DOMContentLoaded', function () {
  try { var t = sessionStorage.getItem('toast'); if (t) { sessionStorage.removeItem('toast'); t = JSON.parse(t); toast(t[0], t[1], t[1] === 'warn'); } } catch (e) {}
  keepDetails(); poll(); setInterval(poll, 3000);
});

// обновление программы: после ответа сервер перезапускается — ждём, пока вернётся, и перезагружаем страницу
async function doUpdate() {
  if (!confirm('Обновить программу? Она перезапустится, это займёт несколько секунд.')) return;
  var j = await post('/api/update', {}, { stay: true });
  if (!j) return;
  var t = toast(j.msg || 'Обновляюсь…', 'ok', true), n = 0;
  var timer = setInterval(async function () {
    n++;
    try { var s = await (await fetch('/api/status', { cache: 'no-store' })).json(); if (s.version === j.version) { clearInterval(timer); location.reload(); } } catch (e) {}
    if (n === 30) { clearInterval(timer); t.remove(); toast('Программа не вернулась за минуту. Запусти её заново файлом запуска — обновление уже установлено.', 'warn', true); }
  }, 2000);
}
