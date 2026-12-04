// Третья волна: ошибки Mini App → алерт художнице (№48), онбординг при первом /start (№25),
// калькулятор цены /price (№27).
const path = require('path');
const { MongoMemoryServer } = require('mongodb-memory-server');
const { ROOT, createChecker, initData, tgHash, launchBrowser } = require('./helpers');
const P = (m) => require(path.join(ROOT, m));

process.env.BOT_TOKEN = '123456:TEST_TOKEN';
process.env.ADMIN_ID = '111';
process.env.WEBAPP_URL = 'https://example.test';

const { check, finish } = createChecker();
const ADMIN = 111;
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
    if (method === 'sendPhoto') return { message_id: ++nextId, photo: [{ file_id: 'small' }, { file_id: 'P' + nextId }] };
    if (['sendMessage', 'copyMessage'].includes(method)) return { message_id: ++nextId };
    return true;
};
const to = (chatId, method) => calls.filter(c => (!method || c.method === method) && String(c.payload.chat_id) === String(chatId));
const textOf = (c) => c ? (c.payload.text || c.payload.caption || '') : '';
const kbOf = (c) => JSON.stringify(c?.payload.reply_markup || {});

(async () => {
    const mongo = await MongoMemoryServer.create();
    const mongoose = require(path.join(ROOT, 'node_modules/mongoose'));
    await mongoose.connect(mongo.getUri());
    const Order = P('src/models/Order');
    const User = P('src/models/User');
    const bot = P('src/bot');
    bot.botInfo = { id: 999, is_bot: true, username: 'test_bot', first_name: 'T' };
    const alerts = P('src/services/alertService');
    alerts.setAlertBot(bot);
    const { calculateOrderPrice } = P('src/services/priceService');
    const { CLIENT_COMMANDS } = P('src/bot/commands');
    const app = P('src/server')(bot);
    const srv = app.listen(0);
    const base = `http://127.0.0.1:${srv.address().port}`;

    let uid = 1;
    const handle = (update) => { clockOffset += 4000; return bot.handleUpdate({ update_id: uid++, ...update }); };
    const from = (id, lang = 'ru') => ({ id, is_bot: false, first_name: 'U' + id, language_code: lang });
    const command = (fromId, text, lang) => handle({ message: { message_id: uid, date: 0, chat: { id: fromId, type: 'private' }, from: from(fromId, lang), text,
        entities: [{ type: 'bot_command', offset: 0, length: text.split(' ')[0].length }] } });
    const press = (fromId, data) => handle({ callback_query: { id: 'cq' + uid, from: from(fromId), chat_instance: '1', data,
        message: { message_id: 77, date: 0, chat: { id: fromId, type: 'private' }, text: 'old' } } });

    // ---------- №48: ошибки Mini App ----------
    const report = (body, ip = '10.4.0.1') => fetch(base + '/api/client-error', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': ip },
        body: JSON.stringify(body) });
    const err = (extra = {}) => ({ page: '/index.html', message: 'TypeError: x is undefined', source: 'index.html:120', initData: initData({ id: 321, first_name: 'C' }), ...extra });
    alerts.resetAlertState();
    calls.length = 0;
    check('Без подписи Telegram → 403, алерта нет', (await report({ ...err(), initData: 'user=%7B%7D&hash=' + 'a'.repeat(64) })).status === 403 && !to(ADMIN).length);
    check('Неизвестная страница → 400', (await report(err({ page: '/evil.html' }))).status === 400);
    const r = await report(err());
    const alert = textOf(to(ADMIN).at(-1));
    check('Ошибка со страницы → художнице алерт: страница, текст, место, клиент',
        r.status === 204 && /Mini App \/index\.html/.test(alert) && alert.includes('TypeError: x is undefined') && alert.includes('index.html:120') && alert.includes('клиент 321'), alert);
    check('HTML в тексте ошибки экранирован', (await report(err({ message: '<b>boom</b>' }), '10.4.0.2')).status === 204 &&
        textOf(to(ADMIN).at(-1)).includes('&lt;b&gt;boom&lt;/b&gt;'));
    for (let i = 0; i < 6; i++) await report(err({ message: 'spam ' + i }), '10.4.1.' + i);
    const spam = to(ADMIN).filter(c => /spam/.test(textOf(c))).length;
    check('Не больше 5 алертов со страниц в час (не вытесняют алерты бота)', spam === 3, `spam=${spam}`);

    // ---------- №25: онбординг ----------
    calls.length = 0;
    await command(601, '/start');
    const msgs = to(601);
    const onboarding = msgs.find(c => /Как всё устроено/.test(textOf(c)));
    check('Первый /start: приветствие + «Как всё устроено» с кнопкой формы',
        msgs.length === 2 && onboarding && kbOf(onboarding).includes('web_app') && kbOf(onboarding).includes('/index.html'), msgs.map(textOf).join(' | '));
    calls.length = 0;
    await command(601, '/start');
    check('Второй /start — без онбординга', to(601).length === 1 && !to(601).some(c => /Как всё устроено/.test(textOf(c))));
    await Order.create({ userId: 602, username: '@old', status: 'completed', format: 'Avatar', color: 'Sketch' });
    calls.length = 0;
    await command(602, '/start');
    check('Клиент с заказами (был до обновления) — без онбординга', to(602).length === 1 && (await User.findOne({ userId: 602 }))?.onboardedAt);
    calls.length = 0;
    await command(603, '/start', 'en');
    check('Онбординг на языке клиента (en)', to(603).some(c => /How it works/.test(textOf(c))));

    // ---------- №27: калькулятор ----------
    check('/price есть в подсказках команд', CLIENT_COMMANDS.includes('price'));
    calls.length = 0;
    await command(701, '/price');
    let m = to(701).at(-1);
    check('/price: первый шаг — формат, три кнопки', /Калькулятор цены/.test(textOf(m)) && /Какой формат/.test(textOf(m)) &&
        ['calc_0', 'calc_1', 'calc_2'].every(d => kbOf(m).includes(`"${d}"`)), textOf(m));
    calls.length = 0;
    await press(701, 'calc_1');
    m = calls.find(c => c.method === 'editMessageText');
    check('Выбрали «По пояс» → шаг покраса, выбор виден в заголовке', m && /По пояс/.test(textOf(m)) && /Какой покрас/.test(textOf(m)) && kbOf(m).includes('"calc_12"'), textOf(m));
    calls.length = 0;
    await press(701, 'calc_1220');
    m = calls.find(c => c.method === 'editMessageText');
    const price = await calculateOrderPrice({ format: 'Half body', color: 'Full Render', characters: '3', background: 'None', isUrgent: false });
    const urgent = await calculateOrderPrice({ format: 'Half body', color: 'Full Render', characters: '3', background: 'None', isUrgent: true });
    check('Итог: цена как у сервера, во всех валютах, со срочной',
        m && textOf(m).includes(`<b>${price.uah} ₴</b> · ${price.usdt} USDT · ${price.stars} ⭐️`) && textOf(m).includes(`Срочно: ${urgent.uah} ₴`), textOf(m));
    const order = m && m.payload.reply_markup.inline_keyboard[0][0];
    check('Кнопка «Оформить такой заказ» открывает форму с этими опциями',
        order?.web_app?.url === 'https://example.test/index.html?repeat=1&format=Half+body&color=Full+Render&characters=3&background=None', JSON.stringify(order));
    calls.length = 0;
    await press(701, 'calc_9');
    await press(701, 'calc_12345');
    check('Подделанные данные кнопки — ничего не меняется', !calls.some(c => c.method === 'editMessageText'));

    // ---------- Браузер: error-report.js на настоящей странице ----------
    const browser = await launchBrowser();
    if (!browser) {
        console.log('⚠️ Chrome не найден — браузерные проверки пропущены');
    } else {
        alerts.resetAlertState();
        srv.close();
        // свежий сервер — свой счётчик ошибок в час
        const srv2 = P('src/server')(bot).listen(0);
        const base2 = `http://127.0.0.1:${srv2.address().port}`;
        const page = await browser.newPage();
        await page.goto(base2 + '/index.html' + tgHash({ id: 444, first_name: 'B', language_code: 'ru' }), { waitUntil: 'load' });
        await sleep(1500);
        calls.length = 0;
        // Ошибки из page.evaluate браузер прячет как «Script error.» — бросаем из обычного <script> страницы
        await page.addScriptTag({ content: "setTimeout(function () { throw new Error('Сломалась кнопка'); }, 0); Promise.reject(new Error('Промис упал'));" });
        await sleep(800);
        const texts = to(ADMIN).map(textOf).join(' | ');
        check('Страница сама сообщила об ошибке и об упавшем промисе', /Сломалась кнопка/.test(texts) && /Промис упал/.test(texts) && /клиент 444/.test(texts), texts);
        for (let i = 0; i < 5; i++) await page.addScriptTag({ content: `setTimeout(function () { throw new Error('ещё ${i}'); }, 0);` });
        await sleep(800);
        const more = to(ADMIN).filter(c => /ещё/.test(textOf(c))).length;
        check('Со страницы — не больше 3 ошибок за открытие', more === 1, `more=${more}`);
        await browser.close();
        srv2.close();
    }

    srv.close();
    await mongoose.disconnect();
    await mongo.stop();
    finish();
})().catch(e => { console.error('FATAL', e); process.exit(2); });
