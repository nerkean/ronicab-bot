// Возврат Stars, режим «коммишки закрыты», удаление данных, уборка, /healthz, алерты, проверка .env
const path = require('path');
const fs = require('fs');
const os = require('os');
const { spawnSync } = require('child_process');
const { MongoMemoryServer } = require('mongodb-memory-server');
const { ROOT, createChecker, initData, tgHash, launchBrowser } = require('./helpers');
const P = (m) => require(path.join(ROOT, m));

process.env.BOT_TOKEN = '123456:TEST_TOKEN';
process.env.ADMIN_ID = '111';
process.env.WEBAPP_URL = 'https://example.test';

const { check, finish } = createChecker();
const ADMIN = 111;

const realNow = Date.now;
let clockOffset = 0;
Date.now = () => realNow() + clockOffset;

const calls = [];
let failMethod = null; // имя метода Telegram, который должен упасть
const { Telegram } = require(path.join(ROOT, 'node_modules/telegraf'));
Telegram.prototype.callApi = async function (method, payload = {}) {
    calls.push({ method, payload });
    if (method === failMethod) { const e = new Error('Bad Request: CHARGE_NOT_FOUND'); e.description = 'Bad Request: CHARGE_NOT_FOUND'; throw e; }
    if (['sendMessage', 'sendPhoto', 'copyMessage'].includes(method)) return { message_id: calls.length };
    return true;
};
const to = (chatId, method) => calls.filter(c => (!method || c.method === method) && String(c.payload.chat_id) === String(chatId));
const lastTo = (chatId, method) => to(chatId, method).at(-1);
const textOf = (c) => c ? (c.payload.text || c.payload.caption || '') : '';
const kbOf = (c) => JSON.stringify(c?.payload.reply_markup || {});

function runIndex(env) {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'roni-env-'));   // без .env внутри
    const r = spawnSync(process.execPath, [path.join(ROOT, 'index.js')], {
        cwd, encoding: 'utf8', timeout: 20000,
        env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, ...env }
    });
    fs.rmSync(cwd, { recursive: true, force: true });
    return { code: r.status, out: (r.stdout || '') + (r.stderr || '') };
}

(async () => {
    // ---------- Проверка .env при старте (отдельный процесс, без базы) ----------
    let r = runIndex({});
    check('Пустое окружение: бот не стартует и перечисляет, чего не хватает',
        r.code === 1 && /BOT_TOKEN/.test(r.out) && /MONGO_URI/.test(r.out) && /ADMIN_ID/.test(r.out) && /WEBAPP_URL/.test(r.out), r.out);
    r = runIndex({ BOT_TOKEN: '1:a', MONGO_URI: 'mongodb://x', ADMIN_ID: '1', WEBAPP_URL: 'http://insecure.test' });
    check('WEBAPP_URL без https — понятная ошибка', r.code === 1 && /WEBAPP_URL/.test(r.out) && !/BOT_TOKEN —/.test(r.out), r.out);
    r = runIndex({ BOT_TOKEN: '1:a', MONGO_URI: 'mongodb://x', ADMIN_ID: 'ronicab', WEBAPP_URL: 'https://ok.test' });
    check('ADMIN_ID не числом — понятная ошибка', r.code === 1 && /ADMIN_ID/.test(r.out), r.out);

    const mongo = await MongoMemoryServer.create();
    const mongoose = require(path.join(ROOT, 'node_modules/mongoose'));
    await mongoose.connect(mongo.getUri());
    const Order = P('src/models/Order');
    const User = P('src/models/User');
    const Settings = P('src/models/Settings');
    const BannedUser = P('src/models/BannedUser');
    const ChatMessage = P('src/models/ChatMessage');
    const bot = P('src/bot');
    bot.botInfo = { id: 999, is_bot: true, username: 'test_bot', first_name: 'T' };
    const app = P('src/server')(bot);
    const srv = app.listen(0);
    const base = `http://127.0.0.1:${srv.address().port}`;

    let uid = 1;
    const handle = (update) => { clockOffset += 4000; return bot.handleUpdate({ update_id: uid++, ...update }); };
    const from = (id) => ({ id, is_bot: false, first_name: 'U' + id, language_code: 'ru' });
    const text = (fromId, t) => handle({ message: { message_id: uid, date: 0, chat: { id: fromId, type: 'private' }, from: from(fromId), text: t,
        ...(t.startsWith('/') ? { entities: [{ type: 'bot_command', offset: 0, length: t.split(' ')[0].length }] } : {}) } });
    const cb = (fromId, data) => handle({ callback_query: { id: 'cq' + uid, from: from(fromId), chat_instance: '1', data,
        message: { message_id: 1, date: 0, chat: { id: fromId, type: 'private' }, text: 'old' } } });
    const pay = (fromId, payload, amount, chargeId) => handle({ message: { message_id: uid, date: 0, chat: { id: fromId, type: 'private' }, from: from(fromId),
        successful_payment: { currency: 'XTR', total_amount: amount, invoice_payload: payload, telegram_payment_charge_id: chargeId, provider_payment_charge_id: '' } } });
    const mk = (o) => Order.create({ username: '@client', format: 'Avatar', color: 'Sketch', priceUah: 300, priceStars: 350, ...o });

    // ---------- №15 Возврат Stars ----------
    await Settings.create({ key: 'max_slots', value: 1 });
    const starsOrder = await mk({ userId: 301, status: 'awaiting_payment' });
    const waiting = await mk({ userId: 302, status: 'waitlist' });
    calls.length = 0;
    await pay(301, `payorder_${starsOrder.id}`, 350, 'CHARGE_301');
    check('Оплата звёздами сохраняет ID платежа', (await Order.findById(starsOrder.id)).starsChargeId === 'CHARGE_301');
    check('Художнице «Оплачено звёздами» с «Открыть в админке» (возврат — там)', /Оплачено звёздами/.test(textOf(lastTo(ADMIN))) && kbOf(lastTo(ADMIN)).includes(`admin.html?order=${starsOrder.id}`));

    calls.length = 0;
    await cb(303, `refund_yes_${starsOrder.id}`);
    check('Возврат не от админа — отказ, Telegram не вызван', !calls.some(c => c.method === 'refundStarPayment') && (await Order.findById(starsOrder.id)).status === 'accepted');

    await cb(ADMIN, `refund_ask_${starsOrder.id}`);
    check('Сначала подтверждение с суммой', /Вернуть <b>350 ⭐️<\/b>/.test(textOf(lastTo(ADMIN))) && kbOf(lastTo(ADMIN)).includes(`refund_yes_${starsOrder.id}`));

    failMethod = 'refundStarPayment';
    calls.length = 0;
    await cb(ADMIN, `refund_yes_${starsOrder.id}`);
    failMethod = null;
    check('Telegram отказал — заказ остаётся в работе, художнице текст ошибки',
        (await Order.findById(starsOrder.id)).status === 'accepted' && /не принял возврат.*CHARGE_NOT_FOUND/s.test(textOf(lastTo(ADMIN))), textOf(lastTo(ADMIN)));

    calls.length = 0;
    await Promise.all([cb(ADMIN, `refund_yes_${starsOrder.id}`), cb(ADMIN, `refund_yes_${starsOrder.id}`)]);
    const refundCalls = calls.filter(c => c.method === 'refundStarPayment');
    check('Двойное нажатие — ровно один возврат с правильными параметрами',
        refundCalls.length === 1 && refundCalls[0].payload.user_id === 301 && refundCalls[0].payload.telegram_payment_charge_id === 'CHARGE_301', JSON.stringify(refundCalls));
    check('Статус refunded, клиенту сообщение о возврате',
        (await Order.findById(starsOrder.id)).status === 'refunded' && /350 ⭐️ вернулись/.test(textOf(lastTo(301))));
    await new Promise(r => setTimeout(r, 200));
    check('Освободился слот — следующий из очереди переходит к оплате', (await Order.findById(waiting.id)).status === 'awaiting_payment');

    const uahOrder = await mk({ userId: 304, status: 'accepted', paymentMethod: 'UAH' });
    calls.length = 0;
    await cb(ADMIN, `refund_ask_${uahOrder.id}`);
    check('Заказ, оплаченный картой, вернуть звёздами нельзя', calls.some(c => c.method === 'answerCallbackQuery' && /Возврат недоступен/.test(c.payload.text)));

    // ---------- №7 Коммишки закрыты ----------
    await text(305, '/close');
    check('/close не от админа ничего не меняет', !(await Settings.findOne({ key: 'commissions_open' })));
    await text(ADMIN, '/close');
    check('/close от админа закрывает приём', (await Settings.findOne({ key: 'commissions_open' })).value === false);

    let res = await fetch(base + '/api/prices');
    check('/api/prices сообщает форме, что приём закрыт', (await res.json()).commissionsOpen === false);

    const fd = new FormData();
    for (const [k, v] of Object.entries({ format: 'Avatar', color: 'Sketch', characters: '1', background: 'None', description: '', isUrgent: 'false', initData: initData(from(306)) })) fd.append(k, v);
    res = await fetch(base + '/api/order', { method: 'POST', body: fd });
    check('Заказ при закрытом приёме — 403 с понятным текстом', res.status === 403 && /не беру новые заказы/.test(await res.text()));
    check('Заказ не создан', !(await Order.exists({ userId: 306 })));

    const notify = (body) => fetch(base + '/api/notify-open', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    check('Подписка с поддельной подписью — 403', (await notify({ initData: 'user=%7B%22id%22%3A1%7D&hash=bad' })).status === 403);
    check('Подписка с настоящим initData — ок', (await notify({ initData: initData(from(306)) })).status === 200 && (await User.findOne({ userId: 306 })).notifyOnOpen === true);
    await notify({ initData: initData(from(307)) });
    await BannedUser.create({ userId: 308 });
    check('Забаненный подписаться не может', (await notify({ initData: initData(from(308)) })).status === 403);

    calls.length = 0;
    await text(ADMIN, '/open');
    check('/open: подписчики уведомлены с кнопкой формы',
        /снова открыты/.test(textOf(lastTo(306))) && /снова открыты/.test(textOf(lastTo(307))) && kbOf(lastTo(306)).includes('example.test/index.html'));
    check('Художнице — сколько уведомлено', /Уведомлено: 2/.test(textOf(lastTo(ADMIN))));
    check('Подписка снята', !(await User.exists({ notifyOnOpen: true })));
    calls.length = 0;
    await text(ADMIN, '/open');
    check('Повторный /open — никого не уведомляет', /и так открыт/.test(textOf(lastTo(ADMIN))) && !to(306).length);

    // То же через настройки админки
    await Settings.updateOne({ key: 'commissions_open' }, { value: false });
    await User.updateOne({ userId: 306 }, { notifyOnOpen: true });
    calls.length = 0;
    res = await fetch(base + '/api/admin/settings/update', { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ initData: initData({ id: ADMIN }), settings: { commissions_open: true } }) });
    await new Promise(r => setTimeout(r, 300));
    check('Включение в админке тоже уведомляет подписчиков', res.status === 200 && /снова открыты/.test(textOf(lastTo(306))));
    res = await fetch(base + '/api/admin/settings/update', { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ initData: initData({ id: ADMIN }), settings: { commissions_open: 'yes' } }) });
    check('Мусор вместо true/false — 400', res.status === 400);

    // ---------- №18 Удаление данных ----------
    const active = await mk({ userId: 310, status: 'pending' });
    calls.length = 0;
    await text(310, '/delete_my_data');
    check('С активным заказом удалить данные нельзя', /активный заказ/.test(textOf(lastTo(310))));
    await Order.updateOne({ _id: active._id }, { status: 'cancelled_by_client' });
    const done = await mk({ userId: 310, status: 'completed', rating: 5 });
    await ChatMessage.create({ adminMessageId: 77, orderId: done.id });
    const other = await mk({ userId: 311, status: 'completed' });

    calls.length = 0;
    await text(310, '/delete_my_data');
    check('Подтверждение с числом заказов', /Удалить ваши данные/.test(textOf(lastTo(310))) && /\(2 шт\.\)/.test(textOf(lastTo(310))) && kbOf(lastTo(310)).includes('deldata_yes'));
    await cb(310, 'deldata_yes');
    check('Заказы, связки переписки и профиль удалены',
        !(await Order.exists({ userId: 310 })) && !(await ChatMessage.exists({ orderId: done.id })) && !(await User.exists({ userId: 310 })));
    check('Чужие заказы не тронуты', await Order.exists({ _id: other._id }));
    check('Клиенту подтверждение, художнице уведомление',
        /Данные удалены \(заказов: 2\)/.test(textOf(to(310).filter(c => c.method === 'sendMessage').at(-1))) && /удалил свои данные/.test(textOf(lastTo(ADMIN))));

    await BannedUser.create({ userId: 312 });
    await mk({ userId: 312, status: 'declined' });
    await handle({ callback_query: { id: 'x', from: from(312), chat_instance: '1', data: 'deldata_yes', message: { message_id: 1, date: 0, chat: { id: 312, type: 'private' }, text: 'x' } } });
    check('Забаненный не может удалить данные (и бан не снимается)', await Order.exists({ userId: 312 }) && await BannedUser.exists({ userId: 312 }));

    // ---------- Уборка старых референсов ----------
    const { purgeOldReferences } = P('src/services/maintenanceService');
    const old = new Date(realNow() - 100 * 86400e3);
    const oldClosed = await mk({ userId: 320, status: 'completed', imageBase64: 'data:x', createdAt: old });
    const oldOpen = await mk({ userId: 321, status: 'accepted', imageBase64: 'data:x', createdAt: old });
    const freshClosed = await mk({ userId: 322, status: 'completed', imageBase64: 'data:x' });
    await purgeOldReferences();
    check('Удалены только референсы закрытых заказов старше 90 дней',
        !(await Order.findById(oldClosed.id)).imageBase64 && (await Order.findById(oldOpen.id)).imageBase64 && (await Order.findById(freshClosed.id)).imageBase64);

    // ---------- Алерты ----------
    const { setAlertBot, reportError, resetAlertState } = P('src/services/alertService');
    setAlertBot(bot);
    resetAlertState();
    calls.length = 0;
    const origErr = console.error; console.error = () => {};
    reportError('тест', new Error('<script>boom</script>'));
    reportError('тест', new Error('<script>boom</script>'));
    reportError('тест', new Error('другая ошибка'));
    await new Promise(r => setTimeout(r, 50));
    let alerts = to(ADMIN).filter(c => /Ошибка в боте/.test(textOf(c)));
    check('Алерт приходит художнице, текст экранирован', alerts.length === 2 && textOf(alerts[0]).includes('&lt;script&gt;boom'), alerts.map(textOf).join(' | '));
    check('Одинаковая ошибка подряд не дублируется', alerts.filter(c => /boom/.test(textOf(c))).length === 1);
    for (let i = 0; i < 40; i++) reportError('шторм', new Error('ошибка ' + i));
    await new Promise(r => setTimeout(r, 50));
    alerts = to(ADMIN).filter(c => /Ошибка в боте/.test(textOf(c)));
    check('Шторм ошибок: не больше 20 алертов в час', alerts.length === 20, alerts.length);

    resetAlertState();
    const origCall = Telegram.prototype.callApi;
    Telegram.prototype.callApi = async function (method, payload) {
        if (method === 'sendMessage' && String(payload.chat_id) === '330') throw new Error('Internal: something broke');
        return origCall.call(this, method, payload);
    };
    calls.length = 0;
    await text(330, '/help');
    await new Promise(r => setTimeout(r, 50));
    console.error = origErr;
    Telegram.prototype.callApi = origCall;
    failMethod = null;
    check('Ошибка в обработчике бота → алерт художнице', to(ADMIN).some(c => /Ошибка в боте/.test(textOf(c)) && /something broke/.test(textOf(c))));

    // ---------- Форма и админка в браузере ----------
    const browser = await launchBrowser();
    if (browser) {
        await Settings.updateOne({ key: 'commissions_open' }, { value: false });
        const page = await browser.newPage();
        const problems = [];
        page.on('pageerror', e => problems.push(e.message));
        await page.goto(base + '/index.html' + tgHash({ id: 340, language_code: 'ru' }), { waitUntil: 'load' });
        await new Promise(r => setTimeout(r, 1500));
        const st = await page.evaluate(() => ({
            banner: getComputedStyle(document.getElementById('closed-banner')).display,
            bannerText: document.getElementById('closed-banner').innerText,
            button: window.Telegram.WebApp.MainButton.text
        }));
        check('Форма при закрытом приёме: баннер и кнопка «Уведомить меня»',
            st.banner !== 'none' && /Приём заказов закрыт/.test(st.bannerText) && /Уведомить меня/.test(st.button), JSON.stringify(st));
        await page.evaluate(() => subscribeToOpening());
        await new Promise(r => setTimeout(r, 800));
        check('Кнопка подписывает на уведомление', (await User.findOne({ userId: 340 }))?.notifyOnOpen === true);
        check('Форма без ошибок', problems.length === 0, problems.join('\n'));
        await page.close();

        const admin = await browser.newPage();
        admin.on('dialog', d => d.dismiss());
        await admin.goto(base + '/admin.html' + tgHash({ id: ADMIN }), { waitUntil: 'load' });
        await new Promise(r => setTimeout(r, 1500));
        await admin.evaluate(() => switchTab('settings', 'Настройки', document.querySelectorAll('.nav-item')[4]));
        await new Promise(r => setTimeout(r, 1000));
        const box = await admin.$('#set-settings-commissions_open');
        check('В настройках админки переключатель приёма (сейчас выключен)', box && !(await admin.evaluate(el => el.checked, box)));
        calls.length = 0;
        await admin.evaluate(() => { document.getElementById('set-settings-commissions_open').checked = true; return saveSettings(); });
        await new Promise(r => setTimeout(r, 1000));
        check('Включение галочкой: приём открыт, подписчик уведомлён',
            (await Settings.findOne({ key: 'commissions_open' })).value === true && /снова открыты/.test(textOf(lastTo(340))));
        await admin.close();
        await browser.close();
    }

    // ---------- /healthz ----------
    res = await fetch(base + '/healthz');
    const health = await res.json();
    check('/healthz: 200 и статус ok при живой базе', res.status === 200 && health.status === 'ok' && typeof health.uptime === 'number');
    await mongoose.disconnect();
    res = await fetch(base + '/healthz');
    check('/healthz: 503 без базы', res.status === 503);

    srv.close();
    await mongo.stop();
    finish();
})().catch(e => { console.error('FATAL', e); process.exit(2); });
