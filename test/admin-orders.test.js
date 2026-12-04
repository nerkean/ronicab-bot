// Управление заказами из админки: короткие уведомления с «Открыть в админке», API действий
// (принять, оплата, скетч, арт, срок, возврат, переписка), чек об оплате, экран заказа в браузере.
const path = require('path');
const os = require('os');
const fs = require('fs');
const { MongoMemoryServer } = require('mongodb-memory-server');
const { ROOT, createChecker, initData, tgHash, launchBrowser } = require('./helpers');
const P = (m) => require(path.join(ROOT, m));

process.env.BOT_TOKEN = '123456:TEST_TOKEN';
process.env.ADMIN_ID = '111';
process.env.WEBAPP_URL = 'https://example.test';
process.env.STORAGE_CHANNEL_ID = '-100777';

const { check, finish } = createChecker();
const ADMIN = 111;

// Антиспам бота режет >5 апдейтов за 3 с — сдвигаем часы перед каждым апдейтом
const realNow = Date.now;
let clockOffset = 0;
Date.now = () => realNow() + clockOffset;

const calls = [];
let nextMessageId = 1000;
const { Telegram } = require(path.join(ROOT, 'node_modules/telegraf'));
Telegram.prototype.callApi = async function (method, payload = {}) {
    calls.push({ method, payload });
    if (payload.chat_id === 7777) throw new Error('Forbidden: bot was blocked by the user');
    if (method === 'sendPhoto') return { message_id: ++nextMessageId, photo: [{ file_id: 'small' }, { file_id: `UPLOADED_${nextMessageId}` }] };
    if (method === 'getFile') return { file_id: payload.file_id, file_path: `photos/${payload.file_id}.jpg` };
    if (['sendMessage', 'copyMessage'].includes(method)) return { message_id: ++nextMessageId };
    return true;
};
const to = (chatId, method) => calls.filter(c => (!method || c.method === method) && String(c.payload.chat_id) === String(chatId));
const lastTo = (chatId, method) => to(chatId, method).at(-1);
const textOf = (c) => c ? (c.payload.text || c.payload.caption || '') : '';
const kbOf = (c) => JSON.stringify(c?.payload.reply_markup || {});

// Картинки из Telegram (чек, скетч, арт) — PNG 2×2
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAFklEQVR4nGP8z8DAwMDAxMDAwMDAAAANHQEDasKb6QAAAABJRU5ErkJggg==', 'base64');
const axios = require(path.join(ROOT, 'node_modules/axios'));
const fileRequests = [];
axios.get = async (url) => { fileRequests.push(url); return { data: PNG }; };

(async () => {
    const mongo = await MongoMemoryServer.create();
    const mongoose = require(path.join(ROOT, 'node_modules/mongoose'));
    await mongoose.connect(mongo.getUri());
    const Order = P('src/models/Order');
    const User = P('src/models/User');
    const Settings = P('src/models/Settings');
    const bot = P('src/bot');
    bot.botInfo = { id: 999, is_bot: true, username: 'test_bot', first_name: 'T' };
    const app = P('src/server')(bot);
    const srv = app.listen(0);
    const base = `http://127.0.0.1:${srv.address().port}`;

    let uid = 1;
    const handle = (update) => { clockOffset += 4000; return bot.handleUpdate({ update_id: uid++, ...update }); };
    const from = (id) => ({ id, is_bot: false, first_name: 'U' + id, language_code: 'ru' });
    const msg = (fromId, fields) => handle({ message: { message_id: uid, date: 0, chat: { id: fromId, type: 'private' }, from: from(fromId), ...fields } });
    const cb = (fromId, data) => handle({ callback_query: { id: 'cq' + uid, from: from(fromId), chat_instance: '1', data,
        message: { message_id: 1, date: 0, chat: { id: fromId, type: 'private' }, text: 'old' } } });
    const mk = (o) => Order.create({ username: '@client', format: 'Full body', color: 'Flat Colors', characters: '3', priceUah: 870, priceUsdt: 21, priceStars: 967, ...o });

    const adminUser = { id: ADMIN, first_name: 'Roni', username: 'ronicab' };
    const json = (url, body, user = adminUser) => fetch(base + url, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...body, initData: initData(user) })
    });
    const action = (orderId, act, extra = {}, user) => json('/api/admin/order/action', { orderId, action: act, ...extra }, user);
    const upload = (orderId, kind, user = adminUser) => {
        const form = new FormData();
        form.append('initData', initData(user));
        form.append('orderId', orderId);
        form.append('kind', kind);
        form.append('image', new Blob([PNG], { type: 'image/png' }), 'art.png');
        return fetch(base + '/api/admin/order/upload', { method: 'POST', body: form });
    };

    await Settings.create({ key: 'payment_card', value: '4441 1111 2222 3333' });

    // ---------- Новый заказ: референс в хранилище, художнице — коротко + «Открыть в админке» ----------
    const fd = new FormData();
    for (const [k, v] of Object.entries({ format: 'Full body', color: 'Flat Colors', characters: '3', background: 'None', description: 'Длинное ТЗ '.repeat(100), isUrgent: 'true', initData: initData({ id: 501, first_name: 'Rita', username: 'rita_art' }) })) fd.append(k, v);
    fd.append('images', new Blob([PNG], { type: 'image/png' }), 'ref.png');
    let res = await fetch(base + '/api/order', { method: 'POST', body: fd });
    const fresh = await Order.findOne({ userId: 501 });
    const notice = lastTo(ADMIN, 'sendMessage');
    check('Новый заказ: референс тихо в канал-хранилище, file_id в заказе',
        res.status === 200 && lastTo('-100777', 'sendPhoto')?.payload.disable_notification === true && fresh.referenceFileId?.startsWith('UPLOADED_') && !to(ADMIN, 'sendPhoto').length);
    check('Новый заказ: художнице одно короткое сообщение — опции, сумма, срочность, без ТЗ',
        /Новый заказ/.test(textOf(notice)) && textOf(notice).includes('@rita_art · в полный рост, базовые цвета, 3 перс.') && /срочный/.test(textOf(notice)) &&
        !textOf(notice).includes('Длинное ТЗ') && textOf(notice).length < 300, textOf(notice));
    check('Новый заказ: кнопка «Открыть в админке» — Mini App сразу на этом заказе',
        notice?.payload.reply_markup.inline_keyboard[0][0].web_app?.url === `https://example.test/admin.html?order=${fresh.id}` && kbOf(notice).split('callback_data').length === 1, kbOf(notice));

    // ---------- Доступ ----------
    const stranger = { id: 502, first_name: 'X' };
    check('Чужой: действия, загрузка, просмотр заказа и файлов → 403',
        (await action(fresh.id, 'accept', {}, stranger)).status === 403 && (await upload(fresh.id, 'art', stranger)).status === 403 &&
        (await json('/api/admin/order', { orderId: fresh.id }, stranger)).status === 403 && (await json('/api/admin/order/file', { orderId: fresh.id, kind: 'receipt' }, stranger)).status === 403);
    check('Неизвестное действие → 400', (await action(fresh.id, 'drop_database')).status === 400);

    // ---------- Принять ----------
    res = await action(fresh.id, 'accept');
    let data = await res.json();
    check('Принять → «Ждёт оплату», клиенту — способы оплаты, в ответе обновлённый заказ',
        res.status === 200 && data.order.status === 'awaiting_payment' && /Принят/.test(data.message) && kbOf(lastTo(501)).includes(`method_uah_${fresh.id}`), JSON.stringify(data).slice(0, 200));
    res = await action(fresh.id, 'accept');
    check('Повторное «Принять» → 409 «уже обработан»', res.status === 409 && /уже обработан/.test(await res.text()));

    // ---------- Чек об оплате: клиент присылает в чате, художница видит в админке ----------
    await cb(501, `method_uah_${fresh.id}`);
    calls.length = 0;
    await msg(501, { photo: [{ file_id: 'small' }, { file_id: 'RECEIPT_501' }] });
    const receiptNotice = lastTo(ADMIN, 'sendMessage');
    check('Чек: художнице «Клиент прислал чек» с «Открыть в админке», без фото в чате',
        /прислал чек/.test(textOf(receiptNotice)) && kbOf(receiptNotice).includes(`admin.html?order=${fresh.id}`) && !to(ADMIN, 'sendPhoto').length, textOf(receiptNotice));
    res = await json('/api/admin/order', { orderId: fresh.id });
    data = await res.json();
    check('Экран заказа: есть чек, способ оплаты UAH', data.order.hasReceipt && data.order.receiptFileId === 'RECEIPT_501' && data.order.paymentMethod === 'UAH');
    res = await json('/api/admin/order/file', { orderId: fresh.id, kind: 'receipt' });
    check('Скрин чека отдаётся картинкой из Telegram', res.status === 200 && Buffer.from(await res.arrayBuffer()).equals(PNG) && fileRequests.at(-1).endsWith('RECEIPT_501.jpg'));

    res = await action(fresh.id, 'reject_payment');
    check('Отклонить чек → чек сброшен, клиенту «прислать снова»', res.status === 200 && !(await Order.findById(fresh.id)).receiptFileId && kbOf(lastTo(501)).includes(`pay_${fresh.id}`));

    res = await action(fresh.id, 'confirm_payment');
    data = await res.json();
    check('Подтвердить оплату → в работе, срок поставлен, клиенту дата', data.order.status === 'accepted' && data.order.dueDate && /готов примерно <b>до /.test(textOf(lastTo(501))), textOf(lastTo(501)));

    // ---------- Срок ----------
    res = await action(fresh.id, 'due_date', { days: 0 });
    check('Срок 0 дней → 409 с подсказкой', res.status === 409 && /от 1 до 60/.test(await res.text()));
    res = await action(fresh.id, 'due_date', { days: 10 });
    data = await res.json();
    const expected = new Date(Date.now() + 10 * 864e5);
    check('Срок 10 дней → дата обновлена, клиент уведомлён',
        new Date(data.order.dueDate).getDate() === expected.getDate() && /Клиент уведомлён/.test(data.message), data.message);

    // ---------- Скетч и арт с телефона ----------
    calls.length = 0;
    res = await upload(fresh.id, 'sketch');
    data = await res.json();
    const sketchMsg = lastTo(501, 'sendPhoto');
    check('Скетч из админки → клиенту фото с «Одобрить / Правки», статус «отправлен»',
        res.status === 200 && data.order.sketchStatus === 'sent' && data.order.sketchFileId?.startsWith('UPLOADED_') &&
        kbOf(sketchMsg).includes(`sketch_ok_${fresh.id}`) && kbOf(sketchMsg).includes(`sketch_fix_${fresh.id}`));
    check('После скетча ответ клиента пойдёт по этому заказу', (await User.findOne({ userId: 501 })).chatOrderId === fresh.id);

    res = await action(fresh.id, 'chat');
    check('«Написать клиенту» → художнице в чат подсказка, её диалог — с этим клиентом',
        res.status === 200 && /Пишите клиенту/.test(textOf(lastTo(ADMIN))) && (await User.findOne({ userId: ADMIN })).chatOrderId === fresh.id);

    res = await upload(fresh.id, 'art');
    data = await res.json();
    check('Арт из админки → клиенту фото с кнопкой отзыва, заказ завершён',
        res.status === 200 && data.order.status === 'completed' && data.order.finalImageFileId?.startsWith('UPLOADED_') && kbOf(lastTo(501, 'sendPhoto')).includes('review.html'));
    res = await upload(fresh.id, 'art');
    check('Повторная отправка арта → 409, клиенту второй раз не ушло', res.status === 409 && to(501, 'sendPhoto').length === 2);

    const blocked = await mk({ userId: 7777, status: 'accepted' });
    res = await upload(blocked.id, 'art');
    check('Клиент заблокировал бота → арт не ушёл, заказ остался в работе', res.status === 409 && (await Order.findById(blocked.id)).status === 'accepted');

    // ---------- Отклонить и возврат звёзд ----------
    const pend = await mk({ userId: 503, status: 'pending' });
    res = await action(pend.id, 'decline');
    check('Отклонить → declined, клиенту сообщение', res.status === 200 && (await Order.findById(pend.id)).status === 'declined' && to(503, 'sendMessage').length === 1);

    const stars = await mk({ userId: 504, status: 'accepted', paymentMethod: 'STARS', starsChargeId: 'CH_504' });
    res = await action(stars.id, 'refund');
    check('Возврат звёзд → refunded, refundStarPayment с ID платежа',
        res.status === 200 && (await Order.findById(stars.id)).status === 'refunded' && calls.some(c => c.method === 'refundStarPayment' && c.payload.telegram_payment_charge_id === 'CH_504'));
    res = await action(fresh.id, 'refund');
    check('Возврат у заказа, оплаченного картой → 409', res.status === 409);

    // ---------- Старые кнопки в чате продолжают работать ----------
    const old = await mk({ userId: 505, status: 'pending' });
    await cb(ADMIN, `accept_${old.id}`);
    check('Старая кнопка «Принять» из чата → тот же результат', (await Order.findById(old.id)).status === 'awaiting_payment' && kbOf(lastTo(505)).includes(`method_uah_${old.id}`));

    // ---------- Админка в браузере: ссылка из уведомления открывает заказ ----------
    const browser = await launchBrowser();
    if (!browser) {
        check('Браузерные проверки пропущены (нет Chrome)', true);
    } else {
        // 60 заказов новее — нужный не на первой странице списка, админка берёт его с сервера
        const target = await mk({ userId: 506, username: '@deep_link', status: 'pending', createdAt: new Date(Date.now() - 864e5) });
        await Order.insertMany(Array.from({ length: 60 }, (_, i) => ({ userId: 600 + i, username: '@filler' + i, status: 'declined', format: 'Avatar', color: 'Sketch', priceUah: 100 })));
        const artFile = path.join(os.tmpdir(), `roni-art-${process.pid}.png`);
        fs.writeFileSync(artFile, PNG);

        const page = await browser.newPage();
        await page.setViewport({ width: 400, height: 860 });
        page.on('pageerror', e => console.log('pageerror:', e.message));
        await page.goto(`${base}/admin.html?order=${target.id}` + tgHash(adminUser), { waitUntil: 'load' });
        await page.evaluate(() => {
            window.alerts = [];
            Telegram.WebApp.showAlert = (m, cb) => { window.alerts.push(m); if (cb) cb(); };
            Telegram.WebApp.showConfirm = (m, cb) => cb(true);
        });
        await page.waitForFunction(() => document.getElementById('order-sheet-overlay').classList.contains('show'), { timeout: 8000 }).catch(() => {});
        let st = await page.evaluate(() => ({
            shown: document.getElementById('order-sheet-overlay').classList.contains('show'),
            text: document.getElementById('sheet-content').innerText
        }));
        check('Ссылка ?order= открывает экран этого заказа (даже не с первой страницы)',
            st.shown && st.text.includes('@deep_link') && /Новая заявка/.test(st.text) && /Принять/.test(st.text), st.text.slice(0, 200));

        await page.evaluate(() => [...document.querySelectorAll('#work-box button')].find(b => /Принять/.test(b.innerText)).click());
        await page.waitForFunction(() => /Ждём оплату/.test(document.getElementById('sheet-content').innerText), { timeout: 5000 }).catch(() => {});
        st = await page.evaluate(() => ({ text: document.getElementById('sheet-content').innerText, alerts: window.alerts }));
        check('«Принять» в админке → экран сразу показывает «Ждём оплату» и сообщение',
            /Ждём оплату/.test(st.text) && st.alerts.some(a => /Принят/.test(a)) && (await Order.findById(target.id)).status === 'awaiting_payment', JSON.stringify(st.alerts));

        await page.evaluate(() => [...document.querySelectorAll('#work-box button')].find(b => /Подтвердить оплату/.test(b.innerText)).click());
        await page.waitForFunction(() => /В работе/.test(document.getElementById('sheet-content').innerText), { timeout: 5000 }).catch(() => {});
        st = await page.evaluate(() => document.getElementById('sheet-content').innerText);
        check('«Подтвердить оплату» → «В работе» с кнопками скетча, арта и срока', /В работе/.test(st) && /Отправить скетч/.test(st) && /Арт готов/.test(st) && /Срок: до/.test(st), st.slice(0, 300));

        const artButton = await page.evaluateHandle(() => [...document.querySelectorAll('#work-box button')].find(b => /Арт готов/.test(b.innerText)));
        const [chooser] = await Promise.all([page.waitForFileChooser({ timeout: 5000 }), artButton.click()]);
        await chooser.accept([artFile]);
        await page.waitForFunction(() => /Завершён/.test(document.getElementById('sheet-content').innerText) && document.querySelector('#work-box img.work-img'), { timeout: 8000 }).catch(() => {});
        st = await page.evaluate(() => ({ text: document.getElementById('sheet-content').innerText, img: !!document.querySelector('#work-box img.work-img') }));
        const done = await Order.findById(target.id);
        check('«Арт готов» → выбор картинки → клиенту арт, экран «Завершён» с артом',
            done.status === 'completed' && /Завершён/.test(st.text) && st.img && kbOf(lastTo(506, 'sendPhoto')).includes('review.html'), JSON.stringify(st).slice(0, 200));

        fs.rmSync(artFile, { force: true });
        await browser.close();
    }

    srv.close();
    await mongoose.disconnect();
    await mongo.stop();
    finish();
})().catch(e => { console.error('FATAL', e); process.exit(1); });
