// SimpUp. Нужны: привязка D1 с именем DB, секреты BOT_TOKEN, SECRET, ADMIN_ID
// и переменная NFT_ACCOUNT (username вашего аккаунта без @, куда передают NFT),
// STAR_RATE (сколько монет стоит 1 звезда).
const API = 'https://deltagram.lol/botapi/bot';
const enc = new TextEncoder();

async function hmac(key, data) {
  const k = await crypto.subtle.importKey('raw', key, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return new Uint8Array(await crypto.subtle.sign('HMAC', k, enc.encode(data)));
}

async function checkUser(initData, token) {
  const p = new URLSearchParams(initData);
  const hash = p.get('hash');
  if (!hash) throw new Fail('Нет данных входа. Откройте игру кнопкой из бота', 401);
  p.delete('hash');
  const str = [...p].map(([k, v]) => k + '=' + v).sort().join('\n');
  const sign = await hmac(await hmac(enc.encode('WebAppData'), token), str);
  const hex = [...sign].map(b => b.toString(16).padStart(2, '0')).join('');
  if (hex !== hash) throw new Fail('Подпись входа не совпала (проверьте BOT_TOKEN)', 401);
  if (Date.now() / 1000 - Number(p.get('auth_date')) > 86400) throw new Fail('Сессия устарела, откройте игру заново', 401);
  return JSON.parse(p.get('user'));
}

class Fail extends Error {
  constructor(message, status) { super(message); this.status = status; }
}

async function initDb(db) {
  await db.batch([
    db.prepare('CREATE TABLE IF NOT EXISTS players (tg_id INTEGER PRIMARY KEY, first_name TEXT NOT NULL, username TEXT, photo_url TEXT, xp INTEGER NOT NULL DEFAULT 0, balance INTEGER NOT NULL DEFAULT 0, games INTEGER NOT NULL DEFAULT 0, wins INTEGER NOT NULL DEFAULT 0, vibration INTEGER NOT NULL DEFAULT 1, banned INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL)'),
    db.prepare('CREATE TABLE IF NOT EXISTS history (id INTEGER PRIMARY KEY AUTOINCREMENT, tg_id INTEGER NOT NULL, title TEXT NOT NULL, amount INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL)'),
    db.prepare('CREATE INDEX IF NOT EXISTS history_player ON history (tg_id)'),
    db.prepare('CREATE TABLE IF NOT EXISTS nft_deposits (id TEXT PRIMARY KEY, tg_id INTEGER NOT NULL, name TEXT NOT NULL, collection TEXT NOT NULL, coins INTEGER)'),
    db.prepare('CREATE TABLE IF NOT EXISTS nft_prices (collection TEXT PRIMARY KEY, coins INTEGER NOT NULL)'),
    db.prepare("CREATE TABLE IF NOT EXISTS withdrawals (id INTEGER PRIMARY KEY AUTOINCREMENT, tg_id INTEGER NOT NULL, username TEXT, kind TEXT NOT NULL, gift_id TEXT, stars INTEGER NOT NULL, title TEXT NOT NULL, cost INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'new', sent_at INTEGER)")
  ]);
}

function int(v, min, max) {
  const n = Number(v);
  if (!Number.isInteger(n) || n < min || n > max) throw new Fail('Нужно целое число от ' + min + ' до ' + max, 400);
  return n;
}

// зачисляет монеты за один подарок только один раз
async function creditNft(env, id, coins) {
  const res = await env.DB.batch([
    env.DB.prepare('UPDATE players SET balance = balance + ?2 WHERE tg_id = (SELECT tg_id FROM nft_deposits WHERE id = ?1 AND coins IS NULL)').bind(id, coins),
    env.DB.prepare("INSERT INTO history (tg_id, title, amount, created_at) SELECT tg_id, 'NFT ' || name || ': +' || ?2, ?2, unixepoch() FROM nft_deposits WHERE id = ?1 AND coins IS NULL AND changes() > 0").bind(id, coins),
    env.DB.prepare('UPDATE nft_deposits SET coins = ?2 WHERE id = ?1 AND coins IS NULL AND changes() > 0').bind(id, coins)
  ]);
  return res[2].meta.changes > 0;
}

async function nftMessage(env, m) {
  const u = m.unique_gift;
  // только входящая передача от игрока
  if (!u || u.origin !== 'transfer' || !u.owned_gift_id) return;
  if (!m.from || m.from.id !== m.chat.id || String(m.from.id) === String(env.ADMIN_ID)) return;

  // бота может подключить кто угодно: принимаем только аккаунт админа
  const c = await tg(env, 'getBusinessConnection', { business_connection_id: m.business_connection_id });
  if (!c.ok) throw new Error(c.description);
  if (String(c.result.user.id) !== String(env.ADMIN_ID)) return;

  await env.DB.prepare('INSERT OR IGNORE INTO nft_deposits (id, tg_id, name, collection) VALUES (?, ?, ?, ?)')
    .bind(u.owned_gift_id, m.from.id, u.gift.name, u.gift.base_name).run();

  const price = await env.DB.prepare('SELECT coins FROM nft_prices WHERE collection = ?').bind(u.gift.base_name).first();
  if (price && await creditNft(env, u.owned_gift_id, price.coins)) {
    await tg(env, 'sendMessage', { chat_id: m.from.id, text: 'NFT принят, зачислено ' + price.coins + ' монет ✅' })
      .catch(() => {});
  }
}

async function nftApi(env, user, name, body) {
  const admin = String(user.id) === String(env.ADMIN_ID);
  if (name === 'nft_info') return { account: env.NFT_ACCOUNT || '', admin };
  if (!admin) throw new Fail('Нет доступа', 403);

  if (name === 'nft_list') {
    const r = await env.DB.prepare('SELECT * FROM nft_deposits WHERE coins IS NULL LIMIT 30').all();
    return { items: r.results };
  }
  if (name === 'nft_credit') {
    const ok = await creditNft(env, String(body.id), int(body.coins, 1, 100000000));
    if (!ok) throw new Fail('Уже зачислено или игрок не открывал приложение', 400);
    return { ok: true };
  }
  if (name === 'nft_price') {
    const collection = String(body.collection || '').trim();
    if (!collection) throw new Fail('Укажите коллекцию', 400);
    await env.DB.prepare('INSERT OR REPLACE INTO nft_prices (collection, coins) VALUES (?, ?)')
      .bind(collection, int(body.coins, 1, 100000000)).run();
    return { ok: true };
  }
  throw new Fail('Неизвестный метод', 404);
}

async function gifts(env) {
  const r = await tg(env, 'getAvailableGifts', {});
  if (!r.ok) throw new Fail('Не удалось получить список подарков: ' + r.description, 502);
  return r.result.gifts.filter(g => g.remaining_count !== 0 && !g.is_premium);
}
const emoji = g => (g.sticker && g.sticker.emoji) || '🎁';

async function withdraw(env, user, name, body) {
  const rate = int(env.STAR_RATE, 1, 1000000);
  const admin = String(user.id) === String(env.ADMIN_ID);

  if (name === 'wd_info') {
    // если подарки недоступны, вывод звёзд всё равно работает
    const list = await gifts(env).catch(() => []);
    const mine = await env.DB.prepare('SELECT id, title, status FROM withdrawals WHERE tg_id = ? ORDER BY id DESC LIMIT 5').bind(user.id).all();
    return { rate, admin, gifts: list.map(g => ({ id: g.id, emoji: emoji(g), stars: g.star_count })), mine: mine.results };
  }

  if (name === 'wd_create') {
    let stars, title, giftId = null;
    if (body.kind === 'gift') {
      // цену берём только с сервера, не от клиента
      const g = (await gifts(env)).find(x => x.id === String(body.gift));
      if (!g) throw new Fail('Подарок больше недоступен', 400);
      stars = g.star_count;
      giftId = g.id;
      title = 'Подарок ' + emoji(g) + ' (' + stars + '⭐)';
    } else {
      if (!user.username) throw new Fail('Для вывода звёзд задайте @username', 400);
      stars = int(body.stars, 50, 10000);
      title = stars + ' ⭐';
    }
    const cost = stars * rate;
    // заявка и списание выполняются одной транзакцией
    const res = await env.DB.batch([
      env.DB.prepare('INSERT INTO withdrawals (tg_id, username, kind, gift_id, stars, title, cost) SELECT tg_id, ?2, ?3, ?4, ?5, ?6, ?7 FROM players WHERE tg_id = ?1 AND balance >= ?7 AND banned = 0')
        .bind(user.id, user.username || null, giftId ? 'gift' : 'stars', giftId, stars, title, cost),
      env.DB.prepare('UPDATE players SET balance = balance - ?2 WHERE tg_id = ?1 AND changes() > 0').bind(user.id, cost),
      env.DB.prepare('INSERT INTO history (tg_id, title, amount, created_at) SELECT ?1, ?2, ?3, unixepoch() WHERE changes() > 0').bind(user.id, 'Вывод: ' + title, -cost)
    ]);
    if (!res[1].meta.changes) throw new Fail('Не хватает монет: нужно ' + cost, 400);
    const p = await env.DB.prepare('SELECT balance FROM players WHERE tg_id = ?').bind(user.id).first();
    return { balance: p.balance };
  }

  // дальше только админ
  if (!admin) throw new Fail('Нет доступа', 403);

  if (name === 'wd_list') {
    const r = await env.DB.prepare("SELECT * FROM withdrawals WHERE status IN ('new','check','sending') ORDER BY id LIMIT 30").all();
    return { items: r.results };
  }

  const id = int(body.id, 1, Number.MAX_SAFE_INTEGER);
  // 'sending' можно закрыть, только если зависла дольше 2 минут
  const open = "(status IN ('new','check') OR (status = 'sending' AND sent_at < unixepoch() - 120))";
  const setStatus = v => env.DB.prepare('UPDATE withdrawals SET status = ? WHERE id = ?').bind(v, id).run();

  if (name === 'wd_reject') {
    const res = await env.DB.batch([
      env.DB.prepare('UPDATE players SET balance = balance + (SELECT cost FROM withdrawals WHERE id = ?1) WHERE tg_id = (SELECT tg_id FROM withdrawals WHERE id = ?1 AND ' + open + ')').bind(id),
      env.DB.prepare("INSERT INTO history (tg_id, title, amount, created_at) SELECT tg_id, 'Возврат: ' || title, cost, unixepoch() FROM withdrawals WHERE id = ?1 AND changes() > 0").bind(id),
      env.DB.prepare("UPDATE withdrawals SET status = 'rejected' WHERE id = ?1 AND " + open).bind(id)
    ]);
    if (!res[2].meta.changes) throw new Fail('Заявка уже обработана', 400);
    return { ok: true };
  }

  if (name === 'wd_done') {
    const w = await env.DB.prepare('SELECT * FROM withdrawals WHERE id = ?').bind(id).first();
    const lock = await env.DB.prepare("UPDATE withdrawals SET status = 'sending', sent_at = unixepoch() WHERE id = ? AND " + open).bind(id).run();
    if (!w || !lock.meta.changes) throw new Fail('Заявка уже обработана', 400);

    // звёзды отправляются вручную; 'check' вы уже проверили: повторно не шлём
    if (w.kind === 'gift' && w.status === 'new') {
      let r;
      try {
        r = await tg(env, 'sendGift', { user_id: w.tg_id, gift_id: w.gift_id });
      } catch (e) {
        await setStatus('check');
        throw new Fail('Ответа нет. Проверьте, дошёл ли подарок, потом закройте или отклоните заявку', 502);
      }
      if (!r.ok) {
        await setStatus('new');
        throw new Fail('DeltaGram: ' + r.description, 502);
      }
    }
    await setStatus('done');
    return { ok: true };
  }

  throw new Fail('Неизвестный метод', 404);
}

async function profile(db, u) {
  const now = Math.floor(Date.now() / 1000);
  const known = await db.prepare('SELECT 1 FROM players WHERE tg_id = ?').bind(u.id).first();
  await db.prepare('INSERT INTO players (tg_id, first_name, username, photo_url, created_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(tg_id) DO UPDATE SET first_name = excluded.first_name, username = excluded.username, photo_url = excluded.photo_url')
    .bind(u.id, u.first_name, u.username || null, u.photo_url || null, now).run();
  if (!known) await db.prepare('INSERT INTO history (tg_id, title, created_at) VALUES (?, ?, ?)').bind(u.id, 'Регистрация в SimpUp', now).run();
  const player = await db.prepare('SELECT * FROM players WHERE tg_id = ?').bind(u.id).first();
  if (player.banned) throw new Fail('Ваш аккаунт заблокирован', 403);
  const events = (await db.prepare('SELECT title, created_at FROM history WHERE tg_id = ? ORDER BY id DESC LIMIT 10').bind(u.id).all()).results;
  return { player, events };
}

async function tg(env, method, body) {
  const r = await fetch(API + env.BOT_TOKEN + '/' + method, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
  });
  return r.json();
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    try {
      if (!env.DB || !env.BOT_TOKEN || !env.SECRET) throw new Fail('Не настроены DB, BOT_TOKEN или SECRET', 500);

      if (url.pathname === '/setup') {
        if (url.searchParams.get('key') !== env.SECRET) return new Response('Нет доступа', { status: 403 });
        await initDb(env.DB);
        return Response.json(await tg(env, 'setWebhook', { url: url.origin + '/hook', secret_token: env.SECRET, allowed_updates: ['message', 'business_message'] }));
      }

      if (url.pathname === '/hook' && request.method === 'POST') {
        if (request.headers.get('X-Telegram-Bot-Api-Secret-Token') !== env.SECRET) return new Response('Нет доступа', { status: 403 });
        const update = await request.json();
        if (update.business_message) await nftMessage(env, update.business_message);
        const msg = update.message;
        if (msg && msg.chat.type === 'private') {
          await tg(env, 'sendMessage', {
            chat_id: msg.chat.id,
            text: 'Добро пожаловать в SimpUp!',
            reply_markup: { inline_keyboard: [[{ text: 'Играть', web_app: { url: url.origin + '/' }, style: 'success' }]] }
          });
        }
        return new Response('ok');
      }

      if (url.pathname.startsWith('/api/') && request.method === 'POST') {
        const body = await request.json();
        const user = await checkUser(String(body.initData || ''), env.BOT_TOKEN);
        if (url.pathname === '/api/profile') return Response.json(await profile(env.DB, user));
        if (url.pathname === '/api/settings') {
          if (typeof body.vibration !== 'boolean') throw new Fail('Неверное значение', 400);
          await env.DB.prepare('UPDATE players SET vibration = ? WHERE tg_id = ? AND banned = 0').bind(body.vibration ? 1 : 0, user.id).run();
          return Response.json({ vibration: body.vibration });
        }
        const name = url.pathname.slice(5);
        if (['nft_info', 'nft_list', 'nft_credit', 'nft_price'].includes(name))
          return Response.json(await nftApi(env, user, name, body));
        if (['wd_info', 'wd_create', 'wd_list', 'wd_reject', 'wd_done'].includes(name))
          return Response.json(await withdraw(env, user, name, body));
        return new Response('Не найдено', { status: 404 });
      }

      return new Response(PAGE, { headers: { 'Content-Type': 'text/html; charset=utf-8' } });
    } catch (e) {
      if (!(e instanceof Fail)) console.error(e);
      return Response.json({ error: e instanceof Fail ? e.message : 'Ошибка сервера' }, { status: e.status || 500 });
    }
  }
};

const PAGE = `<!doctype html>
<html lang="ru">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<title>SimpUp</title>
<script src="https://telegram.org/js/telegram-web-app.js"></script>
<style>
:root{--bg:#1d1640;--card:#2b2259;--text:#fff6e9;--muted:#b9b0e0;--hot:#ff5d8f;--sun:#ffd23f}
*{box-sizing:border-box;margin:0}
body{background:var(--bg);color:var(--text);font:16px system-ui,sans-serif;padding:calc(16px + env(safe-area-inset-top)) 16px 100px}
header{display:flex;gap:14px;align-items:center;margin-bottom:20px}
.ava{width:64px;height:64px;border-radius:22px;background:var(--hot) center/cover;display:grid;place-items:center;font-size:28px;font-weight:800}
h1{font-size:22px;overflow-wrap:anywhere}small,.muted{color:var(--muted)}
.coins{font-size:52px;font-weight:900;color:var(--sun)}
.bar{height:10px;border-radius:9px;background:var(--card);overflow:hidden;margin:8px 0 20px}
.bar i{display:block;height:100%;width:0;background:var(--hot);transition:width .6s}
.row{display:flex;justify-content:space-between;gap:12px;padding:12px 0;border-bottom:1px solid var(--card)}
h2{font-size:17px;margin:20px 0 4px}
nav{position:fixed;left:0;right:0;bottom:0;display:flex;background:var(--card);padding:8px 8px calc(8px + env(safe-area-inset-bottom))}
button{font:inherit;color:var(--text);background:none;border:0;border-radius:14px;padding:12px;cursor:pointer}
nav button{flex:1}nav button.on,.act{background:var(--hot);color:#1d1640;font-weight:700}
[hidden]{display:none!important}
</style>
</head>
<body>
<p id="status">Загрузка…</p>
<button id="retry" class="act" hidden>Повторить</button>
<main id="profile" hidden>
  <header><div class="ava" id="ava"></div><div><h1 id="name"></h1><small id="user"></small></div></header>
  <div class="coins" id="balance"></div><div class="muted">монет на балансе</div>
  <h2 id="level"></h2><div class="bar"><i id="xp"></i></div>
  <div class="row"><span>Сыграно игр</span><b id="games"></b></div>
  <div class="row"><span>Побед</span><b id="wins"></b></div>
  <h2>История</h2><div id="events"></div>
</main>
<main id="settings" hidden>
  <h1>Настройки</h1>
  <div class="row"><span>Вибрация</span><button id="vib" class="act"></button></div>
  <div class="row"><span>Ваш ID</span><b id="tgid"></b></div>
</main>
<nav hidden><button data-tab="profile" class="on">Профиль</button><button data-tab="settings">Настройки</button></nav>
<script>
var app = window.Telegram && window.Telegram.WebApp;
var initData = (app && app.initData) || new URLSearchParams(location.hash.slice(1)).get('tgWebAppData') || '';
var $ = function (id) { return document.getElementById(id); };
var vibration = true;
if (app) { app.ready(); app.expand(); }

async function call(name, data) {
  var r = await fetch('/api/' + name, { method: 'POST', body: JSON.stringify(Object.assign({ initData: initData }, data)) });
  var json = await r.json();
  if (!r.ok) throw new Error(json.error);
  return json;
}
function showVib() { $('vib').textContent = vibration ? 'Включена' : 'Выключена'; }
function status(text) { $('status').hidden = !text; $('status').textContent = text; }

async function load() {
  status('Загрузка…'); $('retry').hidden = true;
  try {
    var data = await call('profile'), p = data.player;
    var level = Math.floor(Math.sqrt(p.xp / 100)) + 1;
    var from = 100 * (level - 1) * (level - 1), to = 100 * level * level;
    $('name').textContent = p.first_name;
    $('user').textContent = p.username ? '@' + p.username : 'без username';
    if (p.photo_url) $('ava').style.backgroundImage = 'url(' + JSON.stringify(p.photo_url) + ')';
    else $('ava').textContent = p.first_name.slice(0, 1);
    $('balance').textContent = p.balance.toLocaleString('ru');
    $('level').textContent = 'Уровень ' + level + ', опыт ' + p.xp + ' из ' + to;
    $('xp').style.width = (p.xp - from) / (to - from) * 100 + '%';
    $('games').textContent = p.games; $('wins').textContent = p.wins; $('tgid').textContent = p.tg_id;
    $('events').replaceChildren.apply($('events'), data.events.map(function (e) {
      var row = document.createElement('div'), a = document.createElement('span'), b = document.createElement('small');
      row.className = 'row'; a.textContent = e.title;
      b.textContent = new Date(e.created_at * 1000).toLocaleDateString('ru');
      row.append(a, b); return row;
    }));
    vibration = !!p.vibration; showVib(); status('');
    $('profile').hidden = false; document.querySelector('nav').hidden = false;
  } catch (e) {
    status(e.message); $('retry').hidden = false;
  }
}

document.querySelector('nav').onclick = function (e) {
  var tab = e.target.dataset.tab; if (!tab) return;
  document.querySelectorAll('nav button').forEach(function (b) { b.classList.toggle('on', b.dataset.tab === tab); });
  $('profile').hidden = tab !== 'profile'; $('settings').hidden = tab !== 'settings'; status('');
  if (vibration && app && app.HapticFeedback) app.HapticFeedback.selectionChanged();
};
$('vib').onclick = async function () {
  $('vib').disabled = true;
  try { vibration = (await call('settings', { vibration: !vibration })).vibration; showVib(); status(''); }
  catch (e) { status(e.message); }
  $('vib').disabled = false;
};
$('retry').onclick = load;

(function () {
  var root = document.createElement('div');
  root.style.marginTop = '20px';
  $('settings').append(root);

  function el(tag, text) {
    var e = document.createElement(tag);
    e.textContent = text || '';
    e.style.cssText = 'display:block;width:100%;margin-top:8px;font-size:16px' +
      (tag === 'button' || tag === 'input' ? ';padding:12px;border-radius:12px' : '');
    if (tag === 'button') e.className = 'act';
    root.append(e);
    return e;
  }
  function input(hint) { var i = el('input'); i.placeholder = hint; return i; }
  function button(text, action) {
    var b = el('button', text);
    b.onclick = async function () {
      b.disabled = true;
      try { await action(); }
      catch (e) { status(e.message); }
      b.disabled = false;
    };
  }

  async function render() {
    var info = await call('nft_info');
    var list = info.admin ? (await call('nft_list')).items : [];
    root.textContent = '';
    if (info.account) {
      el('b', 'Пополнить NFT-подарком');
      el('div', 'Передайте подарок аккаунту @' + info.account + ' со своего аккаунта');
      button('Открыть чат', function () {
        var link = 'https://deltagram.lol/' + info.account;
        if (app && app.openLink) app.openLink(link); else location.href = link;
      });
    }
    if (!info.admin) return;
    el('b', 'Цена коллекции');
    var col = input('Название коллекции (Plush Pepe)');
    var price = input('Монет');
    button('Сохранить цену', async function () {
      await call('nft_price', { collection: col.value, coins: price.value });
      status('Цена сохранена');
    });
    el('b', 'NFT без цены: ' + list.length);
    list.forEach(function (n) {
      el('div', n.name + ', игрок ' + n.tg_id);
      var coins = input('Сколько монет начислить');
      button('Начислить', async function () {
        await call('nft_credit', { id: n.id, coins: coins.value });
        await render();
      });
    });
  }
  render().catch(function (e) { status(e.message); });
})();

(function () {
  var names = { new: 'ждёт', sending: 'отправляется', check: 'проверяется', done: 'выполнено', rejected: 'отклонено, монеты возвращены' };
  var root = document.createElement('div');
  root.style.marginTop = '20px';
  $('settings').append(root);

  function el(tag, text) {
    var e = document.createElement(tag);
    e.textContent = text || '';
    e.style.cssText = 'display:block;width:100%;margin-top:8px;font-size:16px' +
      (tag === 'button' || tag === 'input' ? ';padding:12px;border-radius:12px' : '');
    if (tag === 'button') e.className = 'act';
    root.append(e);
    return e;
  }
  function button(text, action) {
    var b = el('button', text);
    b.onclick = async function () {
      b.disabled = true;
      try { await action(); }
      catch (e) { status(e.message); }
      b.disabled = false;
    };
  }
  async function create(data) {
    var r = await call('wd_create', data);
    $('balance').textContent = r.balance.toLocaleString('ru');
    await render();
    status('Заявка на вывод создана');
  }
  async function render() {
    var info = await call('wd_info');
    var list = info.admin ? (await call('wd_list')).items : [];
    root.textContent = '';
    el('b', 'Вывод звёзд');
    el('div', '1 ⭐ = ' + info.rate + ' монет, минимум 50 ⭐');
    var input = el('input');
    input.placeholder = 'Сколько звёзд';
    input.inputMode = 'numeric';
    button('Вывести звёзды', function () { return create({ kind: 'stars', stars: input.value.trim() }); });
    if (info.gifts.length) el('b', 'Подарки');
    info.gifts.forEach(function (g) {
      button(g.emoji + ' ' + g.stars + '⭐ за ' + (g.stars * info.rate).toLocaleString('ru') + ' монет', function () {
        return create({ kind: 'gift', gift: g.id });
      });
    });
    if (info.mine.length) el('b', 'Мои заявки');
    info.mine.forEach(function (w) { el('div', '№' + w.id + ' ' + w.title + ': ' + names[w.status]); });
    if (!info.admin) return;
    el('b', 'Заявки игроков: ' + list.length);
    list.forEach(function (w) {
      el('div', '№' + w.id + ' ' + w.title + ', ' + (w.username ? '@' + w.username : 'ID ' + w.tg_id) + ', ' + names[w.status]);
      var ok = w.kind === 'gift' && w.status === 'new' ? 'Отправить подарок №' : 'Отметить выполненной №';
      button(ok + w.id, async function () { await call('wd_done', { id: w.id }); await render(); });
      button('Отклонить №' + w.id, async function () { await call('wd_reject', { id: w.id }); await render(); });
    });
  }
  render().catch(function (e) { status(e.message); });
})();

load();
</script>
</body>
</html>`;
