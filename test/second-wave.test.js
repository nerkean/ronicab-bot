// Вторая волна идей: отпуск и автоответ, «работа идёт», причины отказа, «нужно к дате», водяной знак на скетче.
// Плюс браузер: плашка отпуска и поле даты в форме.
const path = require('path');
const { MongoMemoryServer } = require('mongodb-memory-server');
const { ROOT, createChecker, initData, tgHash, launchBrowser } = require('./helpers');
const P = (m) => require(path.join(ROOT, m));

process.env.BOT_TOKEN = '123456:TEST_TOKEN';
process.env.ADMIN_ID = '111';
process.env.WEBAPP_URL = 'https://example.test';
delete process.env.SIGHTENGINE_USER;

const { check, finish } = createChecker();
const ADMIN = 111;
const DAY = 864e5;
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

// Антиспам бота режет >5 апдейтов за 3 с — сдвигаем часы перед каждым апдейтом
const realNow = Date.now;
let clockOffset = 0;
Date.now = () => realNow() + clockOffset;

const calls = [];
let nextId = 1000;
const { Telegram } = require(path.join(ROOT, 'node_modules/telegraf'));
Telegram.prototype.callApi = async function (method, payload = {}) {
    calls.push({ method, payload });
    if (method === 'sendPhoto') return { message_id: ++nextId, photo: [{ file_id: 'small' }, { file_id: 'PHOTO_' + nextId }] };
    if (method === 'getFile') return { file_id: payload.file_id, file_path: `photos/${payload.file_id}.jpg` };
    if (['sendMessage', 'copyMessage'].includes(method)) return { message_id: ++nextId };
    return true;
};
const to = (chatId, method) => calls.filter(c => (!method || c.method === method) && String(c.payload.chat_id) === String(chatId));
const textOf = (c) => c ? (c.payload.text || c.payload.caption || '') : '';

(async () => {
    const mongo = await MongoMemoryServer.create();
    const mongoose = require(path.join(ROOT, 'node_modules/mongoose'));
    await mongoose.connect(mongo.getUri());
    const Order = P('src/models/Order');
    const User = P('src/models/User');
    const Settings = P('src/models/Settings');
    const bot = P('src/bot');
    bot.botInfo = { id: 999, is_bot: true, username: 'test_bot', first_name: 'T' };
    const actions = P('src/services/orderActionsService');
    const { normalizeSettings } = P('src/services/settingsService');
    const { sendProgressUpdates } = P('src/services/deadlineService');
    const { kyivNow } = P('src/services/digestService');
    const { addWatermark, watermarkText } = P('src/services/watermarkService');
    const { Jimp } = require(require.resolve('jimp', { paths: [ROOT] }));
    P('src/services/alertService').setAlertBot(bot);
    const app = P('src/server')(bot);
    const srv = app.listen(0);
    const base = `http://127.0.0.1:${srv.address().port}`;

    let uid = 1;
    const handle = (update) => { clockOffset += 4000; return bot.handleUpdate({ update_id: uid++, ...update }); };
    const from = (id, lang = 'ru') => ({ id, is_bot: false, first_name: 'U' + id, language_code: lang });
    const say = (fromId, text) => handle({ message: { message_id: uid, date: 0, chat: { id: fromId, type: 'private' }, from: from(fromId), text } });
    const setSetting = (key, value) => Settings.findOneAndUpdate({ key }, { value }, { upsert: true });
    const kyivIn = (days) => kyivNow(new Date(Date.now() + days * DAY)).date;
    const mk = (o) => Order.create({ username: '@client', format: 'Avatar', color: 'Sketch', priceUah: 300, ...o });
    const adminPost = (url, body) => fetch(base + url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...body, initData: initData({ id: ADMIN }) }) });

    // ---------- Настройки ----------
    const bad = (key, value) => { try { normalizeSettings({ [key]: value }); return false; } catch { return true; } };
    check('Дата отпуска: только ГГГГ-ММ-ДД и реальная дата', bad('vacation_until', '10.01.2027') && bad('vacation_until', '2027-02-30') &&
        normalizeSettings({ vacation_until: '' }).vacation_until === '' && normalizeSettings({ vacation_until: '2027-01-10' }).vacation_until === '2027-01-10');
    check('«Работа идёт»: 0–30 дней', bad('progress_ping_days', 31) && normalizeSettings({ progress_ping_days: 0 }).progress_ping_days === 0);

    // ---------- Отпуск ----------
    const until = kyivIn(5);
    await setSetting('vacation_until', until);
    await setSetting('vacation_note', 'Уехала на <море>');
    let prices = await (await fetch(base + '/api/prices')).json();
    check('/api/prices: отпуск с датой и заметкой', prices.vacation?.until === until && prices.vacation?.note === 'Уехала на <море>', JSON.stringify(prices.vacation));

    const client = 501;
    await mk({ userId: client, status: 'accepted', dueDate: new Date(Date.now() + 5 * DAY) });
    calls.length = 0;
    await say(client, 'Привет! Как дела с артом?');
    const reply = to(client, 'sendMessage').find(c => textOf(c).includes('в отпуске'));
    check('Отпуск: сообщение клиента дошло до художницы', to(ADMIN).some(c => c.method === 'copyMessage' || /Как дела/.test(textOf(c))));
    check('Отпуск: клиенту автоответ с датой и заметкой (заметка экранирована)',
        reply && textOf(reply).includes('<b>') && textOf(reply).includes('Уехала на &lt;море&gt;'), textOf(reply));
    calls.length = 0;
    await say(client, 'И ещё вопрос');
    check('Отпуск: второй автоответ сразу не приходит', !to(client, 'sendMessage').some(c => textOf(c).includes('в отпуске')));
    await User.updateOne({ userId: client }, { vacationRepliedAt: new Date(realNow() - 13 * 3600e3) });
    calls.length = 0;
    await say(client, 'Прошло полдня');
    check('Отпуск: через 12 ч автоответ снова', to(client, 'sendMessage').some(c => textOf(c).includes('в отпуске')));

    await setSetting('vacation_until', kyivIn(-1));
    prices = await (await fetch(base + '/api/prices')).json();
    calls.length = 0;
    await User.updateOne({ userId: client }, { vacationRepliedAt: null });
    await say(client, 'Уже вернулась?');
    check('Отпуск закончился: в /api/prices нет, автоответа нет',
        prices.vacation === null && !to(client, 'sendMessage').some(c => textOf(c).includes('в отпуске')));

    // ---------- «Работа идёт» ----------
    await Order.deleteMany({});
    const t0 = new Date();
    const work = await mk({ userId: 601, status: 'accepted', dueDate: new Date(t0.getTime() + 7 * DAY) });
    const sketching = await mk({ userId: 602, status: 'accepted', dueDate: new Date(t0.getTime() + 7 * DAY), sketchStatus: 'sent' });
    const late = await mk({ userId: 603, status: 'accepted', dueDate: new Date(t0.getTime() + 1 * DAY) });
    calls.length = 0;
    let sent = await sendProgressUpdates(bot, t0);
    check('«Работа идёт»: первый проход только запоминает время', sent === 0 && (await Order.findById(work.id)).progressPingAt !== null);
    const t3 = new Date(t0.getTime() + 3 * DAY + 60e3);
    sent = await sendProgressUpdates(bot, t3);
    const ping = to(601, 'sendMessage').at(-1);
    check('Через 3 дня: клиенту «работа идёт» с номером заказа и сроком',
        sent === 1 && /Работаю над заказом/.test(textOf(ping)) && textOf(ping).includes(work.id.slice(-6)), `sent=${sent} ${textOf(ping)}`);
    check('Не пишем, пока клиент должен ответить на скетч, и когда срок уже прошёл',
        !to(602).length && !to(603).length && sketching && late);
    check('Повторный проход сразу — без дублей', (await sendProgressUpdates(bot, t3)) === 0);
    await setSetting('vacation_until', kyivIn(3));
    check('В отпуске «работа идёт» не пишем', (await sendProgressUpdates(bot, new Date(t3.getTime() + 4 * DAY))) === 0);
    await setSetting('vacation_until', '');
    await setSetting('progress_ping_days', 0);
    check('progress_ping_days = 0 — выключено', (await sendProgressUpdates(bot, new Date(t3.getTime() + 4 * DAY))) === 0);
    await setSetting('progress_ping_days', 3);

    // ---------- Причины отказа ----------
    const pend = await mk({ userId: 701, status: 'pending' });
    let r = await actions.declineOrder(bot, pend.id, 'hack');
    check('Неизвестная причина отказа — отказ, заказ не тронут', !r.ok && (await Order.findById(pend.id)).status === 'pending');
    await User.create({ userId: 701, lang: 'en' });
    calls.length = 0;
    r = await adminPost('/api/admin/order/action', { orderId: pend.id, action: 'decline', reason: 'busy' });
    const declined = await Order.findById(pend.id);
    const declineMsg = to(701, 'sendMessage').at(-1);
    check('Отклонение с причиной из админки: статус, причина в заказе', r.status === 200 && declined.status === 'declined' && declined.declineReason === 'busy');
    check('Клиенту — причина на его языке (en)', /can't take this order/.test(textOf(declineMsg)) && /don't have time/.test(textOf(declineMsg)), textOf(declineMsg));
    const pend2 = await mk({ userId: 702, status: 'pending' });
    calls.length = 0;
    r = await actions.declineOrder(bot, pend2.id);
    check('Без причины — прежний текст', r.ok && /не могу взять этот заказ/.test(textOf(to(702, 'sendMessage').at(-1))));

    // ---------- «Нужно к дате» ----------
    await setSetting('work_days', 7);
    const order = (userId, neededBy) => {
        const fd = new FormData();
        const data = { format: 'Avatar', color: 'Sketch', characters: '1', background: 'None', description: 'тз', isUrgent: 'false', initData: initData({ id: userId, first_name: 'U' }) };
        if (neededBy !== undefined) data.neededBy = neededBy;
        for (const [k, v] of Object.entries(data)) fd.append(k, v);
        return fetch(base + '/api/order', { method: 'POST', body: fd, headers: { 'X-Forwarded-For': `10.5.0.${userId % 250}` } });
    };
    check('Дата в прошлом → 400', (await order(801, '2020-01-01')).status === 400);
    check('Мусор вместо даты → 400', (await order(802, 'завтра')).status === 400);
    check('Дальше года → 400', (await order(803, kyivIn(400))).status === 400);
    calls.length = 0;
    const soon = kyivIn(3);
    r = await order(804, soon);
    const saved = await Order.findOne({ userId: 804 });
    const note = to(ADMIN, 'sendMessage').map(textOf).find(t => t.includes('Новый заказ'));
    check('Дата через 3 дня: заказ принят, дата сохранена', r.status === 200 && saved?.neededBy === soon, `status=${r.status} ${saved?.neededBy}`);
    check('Художнице: «Нужно к …» и предупреждение, что раньше обычного срока', /📅 Нужно к <b>/.test(note) && /⚠️ это через 3 дн\., обычный срок - 7/.test(note), note);
    r = await order(805);
    check('Без даты — как раньше', r.status === 200 && (await Order.findOne({ userId: 805 })).neededBy === null);
    const view = await (await adminPost('/api/admin/order', { orderId: saved.id })).json();
    check('Админка получает neededBy в заказе', view.order?.neededBy === soon);

    // ---------- Водяной знак ----------
    check('Текст знака: только латиница', watermarkText('Рони @ronicab ✨') === '@ronicab' && watermarkText('Рони') === '');
    const white = await new Jimp({ width: 800, height: 600, color: 0xffffffff }).getBuffer('image/png');
    const marked = await addWatermark(white, '@ronicab');
    const markedImg = await Jimp.read(marked);
    let darker = 0;
    for (let i = 0; i < markedImg.bitmap.data.length; i += 4) if (markedImg.bitmap.data[i] < 235) darker++;
    check('На белой картинке появился полупрозрачный знак', darker > 500 && markedImg.width === 800, `darker=${darker}`);
    check('Пустой текст — картинка без изменений', (await addWatermark(white, '')) === white);
    // Скетч в WebP (из админки с телефона): стандартный jimp его не читал — «Mime type image/webp does not support decoding»
    const { createJimp } = require(require.resolve('@jimp/core', { paths: [ROOT] }));
    const jimpPkg = require(require.resolve('jimp', { paths: [ROOT] }));
    const webpCodec = (await import('@jimp/wasm-webp')).default; // пакет только ESM — через import()
    const JimpWebp = createJimp({ formats: [...jimpPkg.defaultFormats, webpCodec], plugins: jimpPkg.defaultPlugins });
    const whiteWebp = await new JimpWebp({ width: 800, height: 600, color: 0xffffffff }).getBuffer('image/webp');
    const markedWebp = await Jimp.read(await addWatermark(whiteWebp, '@ronicab'));
    let darkerWebp = 0;
    for (let i = 0; i < markedWebp.bitmap.data.length; i += 4) if (markedWebp.bitmap.data[i] < 235) darkerWebp++;
    check('WebP-скетч тоже получает знак (на выходе JPEG того же размера)', darkerWebp > 500 && markedWebp.width === 800, `darker=${darkerWebp}`);

    const inWork = await mk({ userId: 901, status: 'accepted', dueDate: new Date(Date.now() + 5 * DAY) });
    await setSetting('sketch_watermark', '@ronicab');
    calls.length = 0;
    r = await actions.sendSketch(bot, inWork.id, white);
    let photo = to(901, 'sendPhoto').at(-1)?.payload.photo;
    check('Скетч из админки уходит со знаком', r.ok && photo?.source && Buffer.isBuffer(photo.source) && !photo.source.equals(white));
    check('В заказе — file_id отправленного (со знаком) скетча', (await Order.findById(inWork.id)).sketchFileId?.startsWith('PHOTO_'));

    // Скетч из чата (file_id): качаем из Telegram, ставим знак
    const axios = require(require.resolve('axios', { paths: [ROOT] }));
    const realGet = axios.get;
    axios.get = async () => ({ data: white });
    await Order.updateOne({ _id: inWork.id }, { sketchStatus: 'revision_requested' });
    calls.length = 0;
    r = await actions.sendSketch(bot, inWork.id, 'CHAT_FILE_ID');
    photo = to(901, 'sendPhoto').at(-1)?.payload.photo;
    check('Скетч из чата (file_id) тоже со знаком', r.ok && Buffer.isBuffer(photo?.source));

    // Сбой знака — скетч всё равно уходит, художнице алерт
    axios.get = async () => { throw new Error('telegram file down'); };
    calls.length = 0;
    r = await actions.sendSketch(bot, inWork.id, 'CHAT_FILE_ID_2');
    check('Знак не получился — скетч ушёл как есть, художнице алерт',
        r.ok && to(901, 'sendPhoto').at(-1)?.payload.photo === 'CHAT_FILE_ID_2' && to(ADMIN, 'sendMessage').some(c => /Водяной знак/.test(textOf(c))));
    axios.get = realGet;

    await setSetting('sketch_watermark', '');
    calls.length = 0;
    r = await actions.sendSketch(bot, inWork.id, 'PLAIN_ID');
    check('Знак выключен — скетч как есть', r.ok && to(901, 'sendPhoto').at(-1)?.payload.photo === 'PLAIN_ID');

    // ---------- Браузер: форма ----------
    const browser = await launchBrowser();
    if (!browser) {
        console.log('⚠️ Chrome не найден — браузерные проверки пропущены');
    } else {
        await setSetting('vacation_until', kyivIn(10));
        await setSetting('vacation_note', '<b>Море</b> 🌊');
        const problems = [];
        const page = await browser.newPage();
        page.on('pageerror', e => problems.push('pageerror: ' + e.message));
        page.on('console', m => { if (/Uncaught|TypeError|ReferenceError|Content Security Policy/i.test(m.text())) problems.push(m.text()); });
        await page.goto(base + '/index.html' + tgHash({ id: 990, first_name: 'B', language_code: 'uk' }), { waitUntil: 'load' });
        await sleep(2000);
        let st = await page.evaluate(() => ({
            shown: getComputedStyle(document.getElementById('vacation-banner')).display,
            title: document.getElementById('vacation-title').textContent,
            note: document.getElementById('vacation-note').innerHTML,
            min: document.getElementById('needed-by').min,
            tomorrow: (() => { const d = new Date(); d.setDate(d.getDate() + 1); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; })(),
            label: document.querySelector('label[for="needed-by"]').textContent
        }));
        check('Форма (uk): плашка отпуска с датой по-украински', st.shown === 'block' && /відпустці до \d+ \S+/.test(st.title), JSON.stringify(st));
        check('Заметка в плашке — текстом, не HTML', st.note.includes('&lt;b&gt;Море&lt;/b&gt;'), st.note);
        check('Поле «Потрібно до дати»: не раньше завтра', st.label === 'Потрібно до дати' && st.min === st.tomorrow, JSON.stringify(st));

        await page.evaluate((d) => { const el = document.getElementById('needed-by'); el.value = d; el.dispatchEvent(new Event('change')); }, kyivIn(2));
        st = await page.evaluate(() => document.getElementById('needed-by-warn').textContent);
        check('Дата раньше обычного срока → подсказка про срочный заказ', /Термінове замовлення/.test(st), st);
        await page.evaluate(() => { const u = document.getElementById('urgent'); u.checked = true; u.dispatchEvent(new Event('change')); });
        st = await page.evaluate(() => document.getElementById('needed-by-warn').textContent);
        check('Включили «Срочный» — подсказка пропала', st === '', st);
        check('Форма без ошибок в консоли', problems.length === 0, problems.join(' | '));

        // Кнопка Telegram с суммой: на телефоне клиент Telegram может рисовать её с опозданием на одно событие.
        // Последнее событие, ушедшее в Telegram, должно нести сумму ТЕКУЩЕГО выбора
        await setSetting('vacation_until', '');
        const phone = await browser.newPage();
        await phone.evaluateOnNewDocument(() => {
            window.__btn = [];
            window.TelegramWebviewProxy = { postEvent: (type, data) => { if (type === 'web_app_setup_main_button') window.__btn.push(JSON.parse(data)); } };
        });
        await phone.goto(base + '/index.html' + tgHash({ id: 991, first_name: 'P', language_code: 'ru' }), { waitUntil: 'load' });
        await sleep(2000);
        const afterClick = async (value) => {
            const before = await phone.evaluate(() => window.__btn.length);
            await phone.click(`.card-option[data-value="${value}"]`);
            await sleep(400);
            return phone.evaluate((from) => ({ sent: window.__btn.slice(from), receipt: document.getElementById('price-uah').textContent }), before);
        };
        for (const value of ['Half body', 'Avatar', 'Full body']) {
            const { sent, receipt } = await afterClick(value);
            const last = sent.at(-1);
            check(`Кнопка Telegram после «${value}»: два события, оба и последнее — с суммой ${receipt} UAH`,
                sent.length === 2 && sent.every(e => e.text === `Отправить заявку • ${receipt} UAH`) && last.is_visible && sent[0].color !== last.color,
                JSON.stringify(sent));
        }
        await browser.close();
    }

    srv.close();
    await mongoose.disconnect();
    await mongo.stop();
    finish();
})().catch(e => { console.error('FATAL', e); process.exit(2); });
