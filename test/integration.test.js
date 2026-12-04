// Интеграционный тест: настоящая MongoDB (in-memory), Telegram API — заглушка.
const path = require('path');
const crypto = require('crypto');
const { MongoMemoryServer } = require('mongodb-memory-server');

const { ROOT } = require('./helpers');
const P = (m) => require(path.join(ROOT, m));
process.env.BOT_TOKEN = '123456:TEST_TOKEN';
process.env.ADMIN_ID = '111';
process.env.WEBAPP_URL = 'https://example.test';
process.env.BACKUP_CHANNEL_ID = '-1001';

// Антиспам бота режет >5 апдейтов за 3 сек — сдвигаем часы на 4 сек перед каждым апдейтом
const realNow = Date.now;
let clockOffset = 0;
Date.now = () => realNow() + clockOffset;

let pass = 0, fail = 0;
const check = (name, cond, extra = '') => { cond ? pass++ : fail++; console.log(`${cond ? '✅' : '❌'} ${name}${!cond && extra ? '  → ' + extra : ''}`); };

// --- заглушка Telegram API ---
const calls = [];
let failNext = null; // (method, payload) => Error | null
const { Telegram } = require(path.join(ROOT, 'node_modules/telegraf'));
Telegram.prototype.callApi = async function (method, payload = {}) {
    if (failNext) { const err = failNext(method, payload); if (err) { throw err; } }
    calls.push({ method, payload });
    if (method === 'getMe') return { id: 1, is_bot: true, first_name: 'bot', username: 'testbot' };
    if (method === 'sendPhoto') return { message_id: calls.length, photo: [{ file_id: 'small' }, { file_id: 'REF_FILE_ID' }] };
    if (method === 'createInvoiceLink') return 'https://t.me/invoice/x';
    return { message_id: calls.length };
};
const callsTo = (chatId, method) => calls.filter(c => (!method || c.method === method) && String(c.payload.chat_id) === String(chatId));
const lastTo = (chatId, method) => callsTo(chatId, method).at(-1);

function initData(user) {
    const p = new URLSearchParams();
    p.set('auth_date', String(Math.floor(Date.now() / 1000)));
    p.set('user', JSON.stringify(user));
    const dcs = [...p.keys()].sort().map(k => `${k}=${p.get(k)}`).join('\n');
    const secret = crypto.createHmac('sha256', 'WebAppData').update(process.env.BOT_TOKEN).digest();
    p.set('hash', crypto.createHmac('sha256', secret).update(dcs).digest('hex'));
    return p.toString();
}

(async () => {
    const mongo = await MongoMemoryServer.create();
    const mongoose = require(path.join(ROOT, 'node_modules/mongoose'));
    await mongoose.connect(mongo.getUri());

    const Order = P('src/models/Order');
    const Session = P('src/models/Session');
    const BannedUser = P('src/models/BannedUser');
    const bot = P('src/bot');
    const queue = P('src/services/queueService');
    const { makeT } = P('src/i18n');
    const app = P('src/server')(bot);
    const srv = app.listen(0);
    const base = `http://127.0.0.1:${srv.address().port}`;

    let uid = 1;
    const handle = (update) => { clockOffset += 4000; return bot.handleUpdate({ update_id: uid++, ...update }); };
    const from = (id, extra = {}) => ({ id, is_bot: false, first_name: 'U' + id, language_code: 'ru', ...extra });
    const cb = (fromId, data) => handle({ callback_query: { id: 'cq' + uid, from: from(fromId), chat_instance: '1', data,
        message: { message_id: 1, date: 0, chat: { id: fromId, type: 'private' }, text: 'old <msg> text' } } });
    const msg = (fromId, text) => handle({ message: { message_id: uid, date: 0, chat: { id: fromId, type: 'private' }, from: from(fromId), text,
        ...(text.startsWith('/') ? { entities: [{ type: 'bot_command', offset: 0, length: text.split(' ')[0].length }] } : {}) } });
    const adminPost = (url, body = {}) => fetch(base + url, { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...body, initData: initData({ id: 111 }) }) });
    const placeOrder = async (user, fields = {}) => {
        const fd = new FormData();
        const data = { format: 'Half body', color: 'Full Render', characters: '1', background: 'Simple', description: 'тз', isUrgent: 'false', ...fields, initData: initData(user) };
        for (const [k, v] of Object.entries(data)) fd.append(k, v);
        return fetch(base + '/api/order', { method: 'POST', body: fd, headers: { 'X-Forwarded-For': `10.0.0.${user.id % 250}` } });
    };

    // ---------- 1. Прайс ----------
    let prices = await (await fetch(base + '/api/prices')).json();
    check('GET /api/prices отдаёт прайс в терминах формы', prices.formats['Half body'] === 150 && prices.colors['Full Render'] === 150 && prices.characters['2'] === 1.9);

    let r = await adminPost('/api/admin/settings/update', { prices: { 'formats.halfBody': 200 }, settings: { max_slots: 0 } });
    prices = await (await fetch(base + '/api/prices')).json();
    check('Невалидные настройки → 400, прайс из того же запроса НЕ сохранён', r.status === 400 && prices.formats['Half body'] === 150, `${r.status} ${prices.formats['Half body']}`);

    r = await adminPost('/api/admin/settings/update', { settings: { social_telegram: 'http://evil' } });
    check('Ссылка не https → 400', r.status === 400);

    r = await adminPost('/api/admin/settings/update', {
        prices: { 'formats.halfBody': 200, 'urgentMultiplier': 2 },
        settings: { max_slots: 1, payment_card: '4441 1111 2222 3333', social_telegram: 'https://t.me/art' }
    });
    prices = await (await fetch(base + '/api/prices')).json();
    check('Админ меняет прайс и настройки', r.status === 200 && prices.formats['Half body'] === 200 && prices.urgentMultiplier === 2);
    const s = await (await adminPost('/api/admin/settings')).json();
    check('GET настроек отдаёт сохранённое', s.settings.payment_card === '4441 1111 2222 3333' && s.prices['formats.halfBody'] === 200 && s.settings.payment_timeout_hours === 48);

    // ---------- 2. Заказ ----------
    const A = from(201, { first_name: '<b>Хакер</b>', username: undefined });
    r = await placeOrder(A);
    const orderA = await Order.findOne({ userId: 201 });
    check('Заказ создан с ценой по новому прайсу (200+150+50=400)', r.status === 200 && orderA?.priceUah === 400, `${r.status} ${orderA?.priceUah}`);
    const adminMsg = lastTo(111, 'sendMessage');
    check('Уведомление админу в HTML, имя экранировано', adminMsg?.payload.parse_mode === 'HTML' && adminMsg.payload.text.includes('&lt;b&gt;Хакер&lt;/b&gt;'));
    check('В заказе нет base64 картинки', !orderA.imageBase64);

    failNext = (m, p) => (m === 'sendMessage' && String(p.chat_id) === '111') ? new Error('Telegram down') : null;
    const B0 = from(299);
    r = await placeOrder(B0);
    failNext = null;
    check('Админ не получил заявку → 502 и заказ откатился', r.status === 502 && !(await Order.exists({ userId: 299 })));

    const longDesc = 'х'.repeat(1500);
    const fdImg = new FormData();
    for (const [k, v] of Object.entries({ format: 'Avatar', color: 'Sketch', characters: '1', background: 'None', description: longDesc, isUrgent: 'false', initData: initData(from(298)) })) fdImg.append(k, v);
    fdImg.append('image', new Blob([Buffer.from([0xff, 0xd8, 0xff, 0xd9])], { type: 'image/jpeg' }), 'ref.jpg');
    r = await fetch(base + '/api/order', { method: 'POST', body: fdImg, headers: { 'X-Forwarded-For': '10.0.1.1' } });
    const orderImg = await Order.findOne({ userId: 298 });
    const photoCall = lastTo('-1001', 'sendPhoto'); // хранилище: STORAGE_CHANNEL_ID не задан → канал бэкапов
    const notice = lastTo(111, 'sendMessage');
    check('Длинное ТЗ + фото: референс тихо в хранилище, file_id сохранён, уведомление короткое с «Открыть в админке»',
        r.status === 200 && orderImg?.referenceFileId === 'REF_FILE_ID' && photoCall?.payload.disable_notification === true && !lastTo(111, 'sendPhoto') &&
        notice.payload.text.length < 400 && JSON.stringify(notice.payload.reply_markup).includes(`admin.html?order=${orderImg.id}`),
        `${r.status} ${orderImg?.referenceFileId} ${notice?.payload.text}`);
    await Order.deleteOne({ userId: 298 });

    // ---------- 3. Очередь и таймаут ----------
    const B = from(202);
    await placeOrder(B);
    const orderB = await Order.findOne({ userId: 202 });
    await cb(111, `accept_${orderA.id}`);
    await cb(111, `accept_${orderB.id}`);
    let a = await Order.findById(orderA.id), b = await Order.findById(orderB.id);
    check('max_slots=1: первый ждёт оплату с дедлайном, второй в очереди', a.status === 'awaiting_payment' && a.paymentDeadline && b.status === 'waitlist', `${a.status} ${b.status}`);
    check('Сообщение об оплате в HTML с часами', /48 ч/.test(lastTo(201, 'sendMessage')?.payload.text) && lastTo(201, 'sendMessage').payload.parse_mode === 'HTML');

    await Order.updateOne({ _id: orderA._id }, { paymentDeadline: new Date(realNow() - 1000) });
    await queue.expireUnpaidOrders(bot);
    a = await Order.findById(orderA.id); b = await Order.findById(orderB.id);
    check('Просроченный заказ → expired, очередь сдвинулась', a.status === 'expired' && b.status === 'awaiting_payment', `${a.status} ${b.status}`);
    check('Клиенту ушло уведомление о просрочке', /вышло/.test(callsTo(201, 'sendMessage').at(-1)?.payload.text || ''));

    // Чек прислан → не протухает
    await cb(202, `method_uah_${orderB.id}`);
    check('Реквизиты карты из настроек подставлены', (lastTo(202, 'sendMessage')?.payload.text || '').includes('4441 1111 2222 3333') || calls.some(c => String(c.payload.chat_id) === '202' && /4441/.test(c.payload.text || '')));
    await handle({ message: { message_id: 9, date: 0, chat: { id: 202, type: 'private' }, from: B, photo: [{ file_id: 'receipt', width: 1, height: 1, file_unique_id: 'u' }] } });
    b = await Order.findById(orderB.id);
    check('Чек: receiptSentAt и paymentMethod=UAH сохранены', !!b.receiptSentAt && b.paymentMethod === 'UAH');
    await Order.updateOne({ _id: orderB._id }, { paymentDeadline: new Date(realNow() - 1000) });
    await queue.expireUnpaidOrders(bot);
    check('Заказ с присланным чеком не протухает', (await Order.findById(orderB.id)).status === 'awaiting_payment');

    // Stars: оплата пришла в момент просрочки → всё равно принимаем
    await Order.updateOne({ _id: orderA._id }, { status: 'expired' });
    await handle({ message: { message_id: 10, date: 0, chat: { id: 201, type: 'private' }, from: A,
        successful_payment: { currency: 'XTR', total_amount: a.priceStars, invoice_payload: `payorder_${orderA.id}`, telegram_payment_charge_id: 'ch' } } });
    check('Оплата звёздами по только что просроченному заказу принимается', (await Order.findById(orderA.id)).status === 'accepted');

    // ---------- 4. Гонка при accept ----------
    await Order.deleteMany({});
    await adminPost('/api/admin/settings/update', { settings: { max_slots: 1 } });
    for (const id of [203, 204, 205]) await placeOrder(from(id));
    const pend = await Order.find({ status: 'pending' });
    await Promise.all(pend.map(o => cb(111, `accept_${o.id}`)));
    const statuses = (await Order.find()).map(o => o.status).sort();
    check('Три одновременных accept при 1 слоте: 1 к оплате, 2 в очередь', JSON.stringify(statuses) === JSON.stringify(['awaiting_payment', 'waitlist', 'waitlist']), JSON.stringify(statuses));

    // Удаление активного заказа двигает очередь
    const active = await Order.findOne({ status: 'awaiting_payment' });
    await adminPost('/api/admin/order/delete', { orderId: active.id });
    await new Promise(res => setTimeout(res, 300));
    check('Удаление активного заказа продвигает очередь', (await Order.countDocuments({ status: 'awaiting_payment' })) === 1);

    // Увеличение слотов сразу продвигает очередь
    await adminPost('/api/admin/settings/update', { settings: { max_slots: 3 } });
    await new Promise(res => setTimeout(res, 300));
    check('Увеличение max_slots сразу продвигает очередь', (await Order.countDocuments({ status: 'waitlist' })) === 0);

    // ---------- 5. Бан ----------
    await BannedUser.create({ userId: 206 });
    calls.length = 0;
    await msg(206, '/start');
    check('Забаненный получает отказ на /start', /заблокирован/.test(lastTo(206, 'sendMessage')?.payload.text || '') && !callsTo(206, 'sendPhoto').length);
    await cb(206, 'donate_50');
    check('Забаненный не может нажимать кнопки', calls.some(c => c.method === 'answerCallbackQuery' && c.payload.show_alert) && !calls.some(c => c.method === 'sendInvoice'));

    const banTarget = await Order.findOne({ status: 'awaiting_payment' });
    await adminPost('/api/admin/user/toggle-ban', { targetUserId: banTarget.userId, ban: true });
    check('Бан из админки снимает неоплаченные заказы', (await Order.findById(banTarget.id)).status === 'declined');

    // ---------- 6. HTML в «Мои заказы» ----------
    await Order.create({ userId: 207, username: 'x', format: 'Avatar', color: 'Sketch', description: '<script>alert(1)</script> _*', status: 'pending', price: 1 });
    calls.length = 0;
    await msg(207, '/orders');
    const own = await Order.findOne({ userId: 207 });
    await cb(207, `myo_d_${own.id}`);
    const ordersMsg = lastTo(207, 'editMessageText');
    check('«Мои заказы» → «Моё описание»: HTML, пользовательский текст экранирован', ordersMsg?.payload.parse_mode === 'HTML' && ordersMsg.payload.text.includes('&lt;script&gt;'));

    // ---------- 7. Сессии ----------
    await msg(208, '/help');
    let writes = 0;
    const origUpdateOne = Session.updateOne.bind(Session);
    Session.updateOne = (...args) => { writes++; return origUpdateOne(...args); };
    await msg(208, '/help');
    await msg(208, '/help');
    Session.updateOne = origUpdateOne;
    check('Сессия без изменений не перезаписывается в базу', writes === 0, `writes=${writes}`);
    await cb(208, 'faq_3');
    const faqQueue = lastTo(208, 'editMessageText')?.payload.text || '';
    await cb(208, 'faq_2');
    check('FAQ по темам подставляет слоты и часы', /не больше 3 заказ/.test(faqQueue) && /48 ч/.test(lastTo(208, 'editMessageText')?.payload.text || ''), faqQueue);

    // ---------- 8. i18n ----------
    const t = makeT('ru');
    check('t() заменяет все вхождения плейсхолдера', !t('faq_a4', { days: 7 }).includes('{') && !t('faq_a2', { hours: 48 }).includes('{'));

    // ---------- 9. Админка: dashboard и референсы ----------
    const legacy = await Order.create({ userId: 209, username: 'old', status: 'completed', imageBase64: 'data:image/png;base64,' + Buffer.from('PNGDATA').toString('base64') });
    const dash = await (await adminPost('/api/admin/dashboard', { page: 1 })).json();
    const legacyRow = dash.orders.find(o => o._id === legacy.id);
    check('Dashboard: без base64, но с флагом hasReference', legacyRow && legacyRow.hasReference === true && !('imageBase64' in legacyRow));
    check('Dashboard: в бан-листе есть ник', dash.bannedUsersList.some(u => u.userId === banTarget.userId && u.username !== 'Неизвестный'));
    const ref = await adminPost('/api/admin/order/reference', { orderId: legacy.id });
    check('Старый референс отдаётся картинкой', ref.status === 200 && ref.headers.get('content-type') === 'image/png' && Buffer.from(await ref.arrayBuffer()).toString() === 'PNGDATA');

    // ---------- 10. Рассылка: кривой Markdown → без разметки ----------
    failNext = (m, p) => (m === 'sendMessage' && p.parse_mode === 'Markdown') ? Object.assign(new Error("400: Bad Request: can't parse entities"), { description: "Bad Request: can't parse entities" }) : null;
    const bc = await (await adminPost('/api/admin/broadcast', { text: 'Привет_мир *' })).json();
    failNext = null;
    check('Рассылка с кривым Markdown доходит без разметки', bc.count > 0 && bc.failCount === 0, JSON.stringify(bc));

    // ---------- 11. Портфолио и соцсети ----------
    calls.length = 0;
    await msg(210, '/portfolio');
    const media = calls.find(c => c.method === 'sendMediaGroup');
    check('Портфолио: реальные фото и прайс из базы в подписи', media && media.payload.media[0].caption.includes('200 ₴') && !JSON.stringify(media.payload).includes('placehold'));
    await msg(210, '/socials');
    const soc = lastTo(210, 'sendMessage');
    check('Соцсети: только заполненные ссылки', JSON.stringify(soc.payload.reply_markup).includes('https://t.me/art') && !JSON.stringify(soc.payload.reply_markup).includes('instagram'));
    calls.length = 0;
    await msg(111, '/post_rules');
    check('/post_rules без канала в настройках не публикует, а подсказывает', /Не указан канал/.test(lastTo(111, 'sendMessage')?.payload.text || ''));

    // ---------- 12. Бэкап ----------
    calls.length = 0;
    P('src/services/backupService').startAutoBackups(bot);
    await new Promise(res => setTimeout(res, 500));
    const doc = calls.find(c => c.method === 'sendDocument');
    let backupJson = null;
    if (doc) {
        const src = doc.payload.document.source;
        backupJson = JSON.parse(Buffer.isBuffer(src) ? src.toString() : String(src));
    }
    check('Бэкап без картинок, но с настройками и прайсом', backupJson && !JSON.stringify(backupJson).includes('PNGDATA') && backupJson.settings.length > 0 && backupJson.priceConfig.length === 1);

    // ---------- 13. Регрессия: уязвимости из прошлого коммита ----------
    await Order.deleteMany({});
    const victim = await Order.create({ userId: 300, username: 'v', format: 'Avatar', color: 'Sketch', status: 'awaiting_payment', priceStars: 111, price: 100, paymentDeadline: new Date(realNow() + 3600e3) });
    await cb(300, `confirm_payment_${victim.id}`);
    check('Не-админ не может подтвердить оплату', (await Order.findById(victim.id)).status === 'awaiting_payment');
    await cb(301, `ban_300_${victim.id}`);
    check('Не-админ не может забанить', !(await BannedUser.exists({ userId: 300 })));
    calls.length = 0;
    await cb(301, `method_stars_${victim.id}`);
    check('Чужой заказ: инвойс не выставляется', !calls.some(c => c.method === 'sendInvoice'));
    await cb(300, `method_stars_${victim.id}`);
    check('Свой заказ: инвойс выставляется', calls.some(c => c.method === 'sendInvoice' && c.payload.prices[0].amount === 111));
    const pcq = (amount) => handle({ pre_checkout_query: { id: 'p' + uid, from: from(300), currency: 'XTR', total_amount: amount, invoice_payload: `payorder_${victim.id}` } });
    calls.length = 0; await pcq(1);
    check('pre_checkout: неверная сумма отклонена', calls.some(c => c.method === 'answerPreCheckoutQuery' && c.payload.ok === false));
    calls.length = 0; await pcq(111);
    check('pre_checkout: верная сумма принята', calls.some(c => c.method === 'answerPreCheckoutQuery' && c.payload.ok === true));

    const forged = initData({ id: 111 }).replace(/hash=[0-9a-f]+/, 'hash=' + 'a'.repeat(64));
    r = await fetch(base + '/api/admin/settings', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ initData: forged }) });
    check('Подделанная подпись → 403', r.status === 403);
    clockOffset -= 2 * 86400e3; const oldInit = initData({ id: 111 }); clockOffset += 2 * 86400e3;
    r = await fetch(base + '/api/admin/settings', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ initData: oldInit }) });
    check('initData старше 24ч → 403', r.status === 403);
    const done = await Order.create({ userId: 302, username: 'd', status: 'completed', format: 'Avatar', color: 'Sketch' });
    const rev = (body) => fetch(base + '/api/review', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '10.9.9.' + uid }, body: JSON.stringify(body) });
    check('Отзыв с rating=7 → 400', (await rev({ orderId: done.id, rating: 7, initData: initData(from(302)) })).status === 400);
    check('Отзыв на чужой заказ → 404', (await rev({ orderId: done.id, rating: 5, initData: initData(from(303)) })).status === 404);
    check('Свой отзыв → 200, повторный → 400',
        (await rev({ orderId: done.id, rating: 5, text: '<i>ok</i>', initData: initData(from(302)) })).status === 200 &&
        (await rev({ orderId: done.id, rating: 4, initData: initData(from(302)) })).status === 400);
    check('Текст отзыва в канале экранирован', calls.some(c => c.method === 'sendMessage' && /&lt;i&gt;ok&lt;\/i&gt;/.test(c.payload.text || '')));
    r = await fetch(base + '/api/tip-invoice', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '10.9.8.1' }, body: JSON.stringify({ orderId: done.id, amount: -5, initData: initData(from(302)) }) });
    check('Чаевые -5 → 400', r.status === 400);
    r = await placeOrder(from(304), { format: 'Hacked' });
    check('Заказ с невалидным форматом → 400', r.status === 400);

    // Пост с отзывом не ушёл в канал — оценка снимается, клиент может отправить отзыв ещё раз
    const done2 = await Order.create({ userId: 306, username: 'e', status: 'completed', format: 'Avatar', color: 'Sketch' });
    failNext = (method) => method === 'sendMessage' ? new Error('channel down') : null;
    uid++; // свой IP для лимита отзывов
    r = await rev({ orderId: done2.id, rating: 5, text: 'супер', initData: initData(from(306)) });
    failNext = null;
    check('Сбой отправки отзыва → 500 и оценка снята', r.status === 500 && (await Order.findById(done2.id)).rating === 0, `status=${r.status}`);
    uid++;
    r = await rev({ orderId: done2.id, rating: 5, text: 'супер', initData: initData(from(306)) });
    check('После сбоя отзыв можно отправить повторно', r.status === 200 && (await Order.findById(done2.id)).rating === 5, `status=${r.status}`);

    // Две заявки одновременно от одного клиента — создаётся только одна
    const twin = from(305);
    const [o1, o2] = await Promise.all([placeOrder(twin), placeOrder(twin)]);
    const twinCount = await Order.countDocuments({ userId: 305 });
    check('Две одновременные заявки → одна создана, вторая 429',
        twinCount === 1 && [o1.status, o2.status].sort().join() === '200,429', `orders=${twinCount} statuses=${o1.status},${o2.status}`);

    // initData без id пользователя в админке → 403, а не 500
    r = await fetch(base + '/api/admin/settings', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ initData: initData({ first_name: 'x' }) }) });
    check('Админка: initData без id → 403', r.status === 403, `status=${r.status}`);

    srv.close();
    await mongoose.disconnect();
    await mongo.stop();
    console.log(`\n${pass} passed, ${fail} failed`);
    process.exit(fail ? 1 : 0);
})().catch(e => { console.error('FATAL', e); process.exit(2); });
