// SimpUp для Deno Deploy. Переменные: BOT_TOKEN, SECRET, ADMIN_ID, NFT_ACCOUNT, STAR_RATE.
const API = 'https://deltagram.lol/botapi/bot';
const env = k => Deno.env.get(k) || '';
const kv = await Deno.openKv();
const PAGE = await Deno.readTextFile(new URL('./index.html', import.meta.url));
const enc = new TextEncoder();
const now = () => Math.floor(Date.now() / 1000);

class Fail extends Error {
  constructor(message, status = 400) { super(message); this.status = status; }
}

function int(v, min, max) {
  const n = Number(v);
  if (!Number.isInteger(n) || n < min || n > max) throw new Fail('Нужно целое число от ' + min + ' до ' + max);
  return n;
}

async function tg(method, body) {
  const r = await fetch(API + env('BOT_TOKEN') + '/' + method, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
  });
  return r.json();
}

// повторяет транзакцию, если данные успели измениться
async function transaction(build) {
  for (let i = 0; i < 10; i++) {
    const op = kv.atomic();
    const result = await build(op);
    if ((await op.commit()).ok) return result;
  }
  throw new Fail('Сервер занят, попробуйте ещё раз', 503);
}

async function read(op, key) {
  const entry = await kv.get(key);
  op.check(entry);
  return entry.value;
}

function log(op, id, title, amount = 0) {
  op.set(['history', id, Date.now(), crypto.randomUUID()], { title, amount, created_at: now() });
}

async function list(prefix, options) {
  const out = [];
  for await (const e of kv.list({ prefix }, options)) out.push(e.value);
  return out;
}

async function hmac(key, data) {
  const k = await crypto.subtle.importKey('raw', key, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return new Uint8Array(await crypto.subtle.sign('HMAC', k, enc.encode(data)));
}

async function checkUser(initData) {
  const p = new URLSearchParams(initData);
  const hash = p.get('hash');
  if (!hash) throw new Fail('Нет данных входа. Откройте игру кнопкой из бота', 401);
  p.delete('hash');
  const str = [...p].map(([k, v]) => k + '=' + v).sort().join('\n');
  const sign = await hmac(await hmac(enc.encode('WebAppData'), env('BOT_TOKEN')), str);
  const hex = [...sign].map(b => b.toString(16).padStart(2, '0')).join('');
  if (hex !== hash) throw new Fail('Подпись входа не совпала (проверьте BOT_TOKEN)', 401);
  if (now() - Number(p.get('auth_date')) > 86400) throw new Fail('Сессия устарела, откройте игру заново', 401);
  return JSON.parse(p.get('user'));
}

async function profile(u) {
  const player = await transaction(async op => {
    let p = await read(op, ['players', u.id]);
    if (!p) {
      p = { tg_id: u.id, xp: 0, balance: 0, games: 0, wins: 0, vibration: 1, banned: 0 };
      log(op, u.id, 'Регистрация в SimpUp');
    }
    p = { ...p, first_name: u.first_name, username: u.username || null, photo_url: u.photo_url || null };
    op.set(['players', u.id], p);
    return p;
  });
  if (player.banned) throw new Fail('Ваш аккаунт заблокирован', 403);
  return { player, events: await list(['history', u.id], { reverse: true, limit: 10 }) };
}

// зачисляет монеты за один подарок только один раз
function creditNft(id, coins) {
  return transaction(async op => {
    const n = await read(op, ['nft', id]);
    if (!n || n.coins !== null) return false;
    const p = await read(op, ['players', n.tg_id]);
    if (!p) return false;
    op.set(['players', n.tg_id], { ...p, balance: p.balance + coins });
    op.set(['nft', id], { ...n, coins });
    log(op, n.tg_id, 'NFT ' + n.name + ': +' + coins, coins);
    return true;
  });
}

async function nftMessage(m) {
  const u = m.unique_gift;
  if (!u || u.origin !== 'transfer' || !u.owned_gift_id) return;
  if (!m.from || m.from.id !== m.chat.id || String(m.from.id) === env('ADMIN_ID')) return;
  // бота может подключить кто угодно: принимаем только аккаунт админа
  const c = await tg('getBusinessConnection', { business_connection_id: m.business_connection_id });
  if (!c.ok) throw new Error(c.description);
  if (String(c.result.user.id) !== env('ADMIN_ID')) return;

  const id = String(u.owned_gift_id);
  await kv.atomic().check({ key: ['nft', id], versionstamp: null })
    .set(['nft', id], { id, tg_id: m.from.id, name: u.gift.name, collection: u.gift.base_name, coins: null }).commit();
  const price = (await kv.get(['nftPrice', u.gift.base_name])).value;
  if (price && await creditNft(id, price)) {
    await tg('sendMessage', { chat_id: m.from.id, text: 'NFT принят, зачислено ' + price + ' монет ✅' }).catch(() => {});
  }
}

async function nftApi(user, name, body) {
  const admin = String(user.id) === env('ADMIN_ID');
  if (name === 'nft_info') return { account: env('NFT_ACCOUNT'), admin };
  if (!admin) throw new Fail('Нет доступа', 403);
  if (name === 'nft_list') return { items: (await list(['nft'])).filter(n => n.coins === null).slice(0, 30) };
  if (name === 'nft_credit') {
    if (!await creditNft(String(body.id), int(body.coins, 1, 100000000))) throw new Fail('Уже зачислено или игрок не открывал приложение');
    return { ok: true };
  }
  const collection = String(body.collection || '').trim();
  if (!collection) throw new Fail('Укажите коллекцию');
  await kv.set(['nftPrice', collection], int(body.coins, 1, 100000000));
  return { ok: true };
}

async function gifts() {
  const r = await tg('getAvailableGifts', {});
  if (!r.ok) throw new Fail('Не удалось получить список подарков: ' + r.description, 502);
  return r.result.gifts.filter(g => g.remaining_count !== 0 && !g.is_premium);
}
const emoji = g => (g.sticker && g.sticker.emoji) || '🎁';
// «отправляется» можно закрыть, только если зависла дольше 2 минут
const isOpen = w => w && (w.status === 'new' || w.status === 'check' || (w.status === 'sending' && w.sent_at < now() - 120));

async function withdraw(user, name, body) {
  const rate = int(env('STAR_RATE'), 1, 1000000);
  const admin = String(user.id) === env('ADMIN_ID');

  if (name === 'wd_info') {
    const available = await gifts().catch(() => []);
    const mine = (await list(['wd'], { reverse: true })).filter(w => w.tg_id === user.id).slice(0, 5);
    return { rate, admin, mine, gifts: available.map(g => ({ id: g.id, emoji: emoji(g), stars: g.star_count })) };
  }

  if (name === 'wd_create') {
    let stars, title, giftId = null;
    if (body.kind === 'gift') {
      const g = (await gifts()).find(x => x.id === String(body.gift));
      if (!g) throw new Fail('Подарок больше недоступен');
      stars = g.star_count;
      giftId = g.id;
      title = 'Подарок ' + emoji(g) + ' (' + stars + '⭐)';
    } else {
      if (!user.username) throw new Fail('Для вывода звёзд задайте @username');
      stars = int(body.stars, 50, 10000);
      title = stars + ' ⭐';
    }
    const cost = stars * rate;
    return transaction(async op => {
      const p = await read(op, ['players', user.id]);
      if (!p || p.banned) throw new Fail('Вывод недоступен', 403);
      if (p.balance < cost) throw new Fail('Не хватает монет: нужно ' + cost);
      const id = (await read(op, ['seq', 'wd']) || 0) + 1;
      op.set(['seq', 'wd'], id);
      op.set(['wd', id], { id, tg_id: user.id, username: user.username || null, kind: giftId ? 'gift' : 'stars', gift_id: giftId, stars, title, cost, status: 'new' });
      op.set(['players', user.id], { ...p, balance: p.balance - cost });
      log(op, user.id, 'Вывод: ' + title, -cost);
      return { balance: p.balance - cost };
    });
  }

  if (!admin) throw new Fail('Нет доступа', 403);
  if (name === 'wd_list') return { items: (await list(['wd'])).filter(w => ['new', 'check', 'sending'].includes(w.status)).slice(0, 30) };

  const id = int(body.id, 1, Number.MAX_SAFE_INTEGER);
  if (name === 'wd_reject') {
    return transaction(async op => {
      const w = await read(op, ['wd', id]);
      if (!isOpen(w)) throw new Fail('Заявка уже обработана');
      const p = await read(op, ['players', w.tg_id]);
      op.set(['players', w.tg_id], { ...p, balance: p.balance + w.cost });
      op.set(['wd', id], { ...w, status: 'rejected' });
      log(op, w.tg_id, 'Возврат: ' + w.title, w.cost);
      return { ok: true };
    });
  }

  // wd_done: сначала блокируем заявку, чтобы не отправить подарок дважды
  const w = await transaction(async op => {
    const current = await read(op, ['wd', id]);
    if (!isOpen(current)) throw new Fail('Заявка уже обработана');
    op.set(['wd', id], { ...current, status: 'sending', sent_at: now() });
    return current;
  });
  const setStatus = status => kv.set(['wd', id], { ...w, status });
  if (w.kind === 'gift' && w.status === 'new') {
    let r;
    try {
      r = await tg('sendGift', { user_id: w.tg_id, gift_id: w.gift_id });
    } catch {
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

Deno.serve(async request => {
  const url = new URL(request.url);
  try {
    if (!env('BOT_TOKEN') || !env('SECRET')) throw new Fail('Не настроены BOT_TOKEN или SECRET', 500);

    if (url.pathname === '/setup') {
      if (url.searchParams.get('key') !== env('SECRET')) return new Response('Нет доступа', { status: 403 });
      return Response.json(await tg('setWebhook', { url: 'https://' + url.host + '/hook', secret_token: env('SECRET'), allowed_updates: ['message', 'business_message'] }));
    }

    if (url.pathname === '/hook' && request.method === 'POST') {
      if (request.headers.get('X-Telegram-Bot-Api-Secret-Token') !== env('SECRET')) return new Response('Нет доступа', { status: 403 });
      const update = await request.json();
      if (update.business_message) await nftMessage(update.business_message);
      const msg = update.message;
      if (msg && msg.chat.type === 'private') {
        await tg('sendMessage', {
          chat_id: msg.chat.id,
          text: 'Добро пожаловать в SimpUp!',
          reply_markup: { inline_keyboard: [[{ text: 'Играть', web_app: { url: 'https://' + url.host + '/' }, style: 'success' }]] }
        });
      }
      return new Response('ok');
    }

    if (url.pathname.startsWith('/api/') && request.method === 'POST') {
      const body = await request.json();
      const user = await checkUser(String(body.initData || ''));
      const name = url.pathname.slice(5);
      if (name === 'profile') return Response.json(await profile(user));
      if (name === 'settings') {
        if (typeof body.vibration !== 'boolean') throw new Fail('Неверное значение');
        await transaction(async op => {
          const p = await read(op, ['players', user.id]);
          if (p) op.set(['players', user.id], { ...p, vibration: body.vibration ? 1 : 0 });
        });
        return Response.json({ vibration: body.vibration });
      }
      if (['nft_info', 'nft_list', 'nft_credit', 'nft_price'].includes(name)) return Response.json(await nftApi(user, name, body));
      if (['wd_info', 'wd_create', 'wd_list', 'wd_reject', 'wd_done'].includes(name)) return Response.json(await withdraw(user, name, body));
      return new Response('Не найдено', { status: 404 });
    }

    return new Response(PAGE, { headers: { 'Content-Type': 'text/html; charset=utf-8' } });
  } catch (e) {
    if (!(e instanceof Fail)) console.error(e);
    return Response.json({ error: e instanceof Fail ? e.message : 'Ошибка сервера' }, { status: e.status || 500 });
  }
});
