// Карточка клиента и заметки в админке, быстрые ответы в переписке, «Заказать ещё такой», пример ТЗ в форме.
const path = require('path');
const { MongoMemoryServer } = require('mongodb-memory-server');
const { ROOT, createChecker, initData, tgHash, launchBrowser } = require('./helpers');
const P = (m) => require(path.join(ROOT, m));

process.env.BOT_TOKEN = '123456:TEST_TOKEN';
process.env.ADMIN_ID = '111';
process.env.WEBAPP_URL = 'https://example.test';

const { check, finish } = createChecker();
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const ADMIN = 111;

// Антиспам бота режет >5 апдейтов за 3 с — сдвигаем часы перед каждым апдейтом
const realNow = Date.now;
let clockOffset = 0;
Date.now = () => realNow() + clockOffset;

const calls = [];
let nextMessageId = 1000;
const { Telegram } = require(path.join(ROOT, 'node_modules/telegraf'));
Telegram.prototype.callApi = async function (method, payload = {}) {
    if (payload.chat_id === 7777) throw new Error('Forbidden: bot was blocked by the user');
    calls.push({ method, payload });
    if (['sendMessage', 'sendPhoto', 'copyMessage'].includes(method)) return { message_id: ++nextMessageId };
    return true;
};
const to = (chatId, method) => calls.filter(c => (!method || c.method === method) && String(c.payload.chat_id) === String(chatId));
const lastTo = (chatId, method) => to(chatId, method).at(-1);
const textOf = (c) => c ? (c.payload.text || c.payload.caption || '') : '';
const kbOf = (c) => JSON.stringify(c?.payload.reply_markup || {});
const buttons = (c) => (c?.payload.reply_markup?.inline_keyboard || []).flat();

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
    const text = (fromId, t) => handle({ message: { message_id: uid, date: 0, chat: { id: fromId, type: 'private' }, from: from(fromId), text: t } });
    const cb = (fromId, data) => handle({ callback_query: { id: 'cq' + uid, from: from(fromId), chat_instance: '1', data,
        message: { message_id: 1, date: 0, chat: { id: fromId, type: 'private' }, text: 'old' } } });
    let minutes = 0;
    const mk = (o) => Order.create({ username: '@mila', format: 'Half body', color: 'Full Render', characters: '2', background: 'Simple', priceUah: 1000, createdAt: new Date(realNow() - 864e5 + (minutes++) * 60000), ...o });
    const adminUser = { id: ADMIN, first_name: 'Roni' };
    const json = (url, body, user = adminUser) => fetch(base + url, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...body, initData: initData(user) })
    });

    // ---------- Карточка клиента ----------
    const old1 = await mk({ userId: 801, status: 'completed', rating: 5, tipAmount: 50, priceUah: 800 });
    await mk({ userId: 801, status: 'completed', rating: 4, priceUah: 1200 });
    await mk({ userId: 801, status: 'declined' });
    await mk({ userId: 802, status: 'completed' }); // чужой — не считается
    const current = await mk({ userId: 801, status: 'accepted', priceUah: 1000 });

    let res = await json('/api/admin/order', { orderId: current.id });
    const client = (await res.json()).order.client;
    check('Карточка клиента: 4 заказа, 2 завершено, оплачено 3000 ₴ (завершённые + в работе), чаевые 50, оценка 4.5',
        client.totalOrders === 4 && client.completed === 2 && client.spentUah === 3000 && client.tipsStars === 50 && client.avgRating === 4.5, JSON.stringify(client));
    check('Прошлые заказы — без текущего, новые сверху', client.others.length === 3 && !client.others.some(o => o._id === current.id) && client.others[2]._id === old1.id);

    // ---------- Заметка ----------
    check('Заметка: чужой → 403', (await json('/api/admin/client/note', { userId: 801, note: 'x' }, { id: 5 })).status === 403);
    check('Заметка длиннее 1000 → 400', (await json('/api/admin/client/note', { userId: 801, note: 'x'.repeat(1001) })).status === 400);
    res = await json('/api/admin/client/note', { userId: 801, note: '  любит пастель, <платит> быстро  ' });
    check('Заметка сохранена (обрезаны пробелы) и видна в карточке',
        res.status === 200 && (await User.findOne({ userId: 801 })).adminNote === 'любит пастель, <платит> быстро' &&
        (await (await json('/api/admin/order', { orderId: current.id })).json()).order.client.note === 'любит пастель, <платит> быстро');

    // Новый заказ от постоянного клиента: в уведомлении — «постоянный» и заметка (экранированная)
    const fd = new FormData();
    for (const [k, v] of Object.entries({ format: 'Avatar', color: 'Sketch', characters: '1', background: 'None', description: 'ещё', initData: initData({ id: 801, first_name: 'Mila', username: 'mila' }) })) fd.append(k, v);
    calls.length = 0;
    res = await fetch(base + '/api/order', { method: 'POST', body: fd });
    const notice = textOf(lastTo(ADMIN, 'sendMessage'));
    check('Новый заказ постоянного клиента: «уже 2 заказа» и заметка', res.status === 200 && /Постоянный клиент: уже 2/.test(notice) && notice.includes('📝 любит пастель, &lt;платит&gt; быстро'), notice);
    fd.set('initData', initData({ id: 803, first_name: 'New' }));
    calls.length = 0;
    await fetch(base + '/api/order', { method: 'POST', body: fd });
    check('Новый клиент: без этих строк', !/Постоянный|📝/.test(textOf(lastTo(ADMIN, 'sendMessage'))));

    // ---------- Быстрые ответы ----------
    calls.length = 0;
    await cb(ADMIN, `chat_reply_${current.id}`);
    const hint = lastTo(ADMIN);
    const qr = buttons(hint).filter(b => b.callback_data?.startsWith('qr_'));
    check('«Ответить» → 4 шаблона по умолчанию кнопками + «Закончить диалог»',
        qr.length === 4 && qr[0].callback_data === `qr_0_${current.id}` && /Спасибо за заказ/.test(qr[0].text) && kbOf(hint).includes('chat_close'), kbOf(hint));

    await cb(ADMIN, `qr_2_${current.id}`);
    check('Шаблон ушёл клиенту с заголовком «Ответ по заказу #…»',
        /Ответ по заказу/.test(textOf(lastTo(801))) && textOf(lastTo(801)).endsWith('Оплату получила, спасибо!') && /Отправлено: «Оплату получила/.test(textOf(lastTo(ADMIN))), textOf(lastTo(801)));
    check('Ответ клиента вернётся по этому заказу', (await User.findOne({ userId: 801 })).chatOrderId === current.id);

    const before = to(801).length;
    await cb(802, `qr_0_${current.id}`);
    check('Клиент нажал подделанную кнопку → ничего не ушло', to(801).length === before);

    await Settings.findOneAndUpdate({ key: 'quick_replies' }, { value: 'Только один\n\n  ' }, { upsert: true });
    calls.length = 0;
    await cb(ADMIN, `qr_3_${current.id}`);
    check('Шаблона больше нет → всплывающая ошибка, клиенту ничего', calls.some(c => c.method === 'answerCallbackQuery' && /Шаблон не найден/.test(c.payload.text)) && !to(801).length);
    await cb(ADMIN, `chat_reply_${current.id}`);
    check('Пустые строки в настройке не дают пустых кнопок', buttons(lastTo(ADMIN)).filter(b => b.callback_data?.startsWith('qr_')).length === 1);

    const closed = await mk({ userId: 804, status: 'completed' });
    calls.length = 0;
    await cb(ADMIN, `qr_0_${closed.id}`);
    check('Заказ закрыт → «переписка недоступна»', calls.some(c => c.method === 'answerCallbackQuery' && /недоступна/.test(c.payload.text)) && !to(804).length);

    // ---------- «Заказать ещё такой» ----------
    calls.length = 0;
    await text(801, '📦 Мои заказы');
    await cb(801, `myo_${old1.id}`);
    const card = to(801, 'editMessageText').at(-1);
    const repeat = buttons(card).find(b => b.web_app?.url.includes('repeat=1'));
    check('Завершённый заказ: кнопка «Заказать ещё такой» с опциями прошлого заказа',
        repeat && /Заказать ещё такой/.test(repeat.text) && repeat.web_app.url === 'https://example.test/index.html?repeat=1&format=Half+body&color=Full+Render&characters=2&background=Simple', repeat?.web_app.url);
    await cb(801, `myo_${current.id}`);
    const activeCard = to(801, 'editMessageText').at(-1);
    check('У заказа в работе такой кнопки нет', !kbOf(activeCard).includes('repeat=1'));

    // ---------- Браузер ----------
    const browser = await launchBrowser();
    if (!browser) {
        check('Браузерные проверки пропущены (нет Chrome)', true);
    } else {
        const problems = [];
        const watch = (page) => {
            page.on('pageerror', e => problems.push('pageerror: ' + e.message));
            page.on('console', m => { if (/Uncaught|TypeError|ReferenceError|Content Security Policy/i.test(m.text())) problems.push(m.text()); });
        };
        const U = { id: 810, first_name: 'Form', language_code: 'ru' };

        // Форма: повтор заказа
        let page = await browser.newPage();
        watch(page);
        await page.goto(base + '/index.html' + tgHash(U), { waitUntil: 'load' });
        await page.evaluate(() => localStorage.clear());
        const repeatUrl = repeat.web_app.url.replace('https://example.test', base);
        await page.goto(repeatUrl + tgHash(U), { waitUntil: 'load' });
        await sleep(1800);
        const sel = (category) => `document.querySelector('.card-group[data-category="${category}"] .card-option.active')?.getAttribute('data-value')`;
        let st = await page.evaluate(`({ format: ${sel('format')}, color: ${sel('color')}, characters: ${sel('characters')}, background: ${sel('background')}, price: document.getElementById('price-uah').innerText })`);
        check('Форма по ссылке «ещё такой»: выбраны те же опции, цена пересчитана',
            st.format === 'Half body' && st.color === 'Full Render' && st.characters === '2' && st.background === 'Simple' && Number(st.price) > 250, JSON.stringify(st));
        await page.goto(base + '/index.html?repeat=1&format=Hacker&color=Sketch' + tgHash(U), { waitUntil: 'load' });
        await sleep(1500);
        st = await page.evaluate(`(${sel('format')})`);
        check('Неизвестное значение в ссылке игнорируется', st === 'Half body', st); // формат остался из черновика
        await page.close();

        // Форма: пример ТЗ
        page = await browser.newPage();
        watch(page);
        await page.goto(base + '/index.html' + tgHash(U), { waitUntil: 'load' });
        await page.evaluate(() => localStorage.clear());
        await page.reload({ waitUntil: 'load' });
        await sleep(1800);
        await page.type('#description', 'Хочу арт');
        await page.click('#example-toggle');
        st = await page.evaluate(() => ({ shown: !document.getElementById('example-box').hidden, text: document.getElementById('example-box').innerText, expanded: document.getElementById('example-toggle').getAttribute('aria-expanded') }));
        check('«Пример хорошего описания» раскрывает пример', st.shown && /Внешность: девушка/.test(st.text) && st.expanded === 'true', JSON.stringify(st));
        await page.click('#example-use');
        st = await page.evaluate(() => ({ value: document.getElementById('description').value, hidden: document.getElementById('example-box').hidden, used: document.querySelectorAll('.chip.used').length }));
        check('«Заполнить по этому плану» → свой текст сохранён, добавлены 4 строки-подсказки, пример скрыт',
            st.value === 'Хочу арт\nВнешность: \nПоза: \nЭмоция: \nДля чего арт: ' && st.hidden && st.used === 4, JSON.stringify(st));
        await page.click('#example-toggle');
        await page.click('#example-use');
        st = await page.evaluate(() => document.getElementById('description').value);
        check('Повторное нажатие не дублирует строки', st.split('Поза:').length === 2, st);
        await page.close();

        // Админка: карточка клиента при открытии из списка и заметка
        page = await browser.newPage();
        watch(page);
        await page.setViewport({ width: 400, height: 860 });
        await page.goto(base + '/admin.html' + tgHash(adminUser), { waitUntil: 'load' });
        await sleep(1500);
        await page.evaluate((id) => openSheet(id), current.id);
        await page.waitForFunction(() => document.getElementById('client-note'), { timeout: 5000 }).catch(() => {});
        st = await page.evaluate(() => ({ text: document.querySelector('.client-box')?.innerText || '', note: document.getElementById('client-note')?.value, others: document.querySelectorAll('.client-order').length }));
        check('Экран заказа из списка: карточка клиента догрузилась — «Постоянный», статистика, прошлые заказы, заметка',
            /Постоянный/.test(st.text) && /оплачено 3\s000 ₴/.test(st.text) && /оценка 4.5/.test(st.text) && st.others === 4 && st.note === 'любит пастель, <платит> быстро', JSON.stringify(st));

        await page.evaluate(() => { const el = document.getElementById('client-note'); el.focus(); el.value = ''; });
        await page.type('#client-note', 'постоянная, рисовала котов');
        await page.waitForFunction(() => /Сохранено/.test(document.getElementById('client-note-status').innerText), { timeout: 5000 }).catch(() => {});
        check('Заметка сохраняется сама после ввода', (await User.findOne({ userId: 801 })).adminNote === 'постоянная, рисовала котов');

        await page.evaluate(() => document.querySelector('.client-order').click());
        await page.waitForFunction((id) => !document.getElementById('sheet-content').innerText.includes('#' + id), { timeout: 5000 }, current.id.slice(-6)).catch(() => {});
        st = await page.evaluate(() => document.getElementById('sheet-content').innerText);
        check('Нажатие на прошлый заказ открывает его (самый новый — новая заявка)', /^🆕 Новая заявка/.test(st.trim()) && /Принять/.test(st), st.slice(0, 120));
        await page.close();

        check('Страницы без ошибок JS и CSP', problems.length === 0, problems.join(' | '));
        await browser.close();
    }

    srv.close();
    await mongoose.disconnect();
    await mongo.stop();
    finish();
})().catch(e => { console.error('FATAL', e); process.exit(1); });
