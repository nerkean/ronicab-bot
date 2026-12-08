// Сроки готовности (ETA), аналитика и экспорт CSV, автокурс USDT
const path = require('path');
const { MongoMemoryServer } = require('mongodb-memory-server');
const { ROOT, createChecker, initData, tgHash, launchBrowser } = require('./helpers');
const P = (m) => require(path.join(ROOT, m));

process.env.BOT_TOKEN = '123456:TEST_TOKEN';
process.env.ADMIN_ID = '111';
process.env.WEBAPP_URL = 'https://example.test';

const { check, finish } = createChecker();
const ADMIN = 111;
const DAY = 86400e3;

const realNow = Date.now;
let clockOffset = 0;
Date.now = () => realNow() + clockOffset;

const calls = [];
const { Telegram } = require(path.join(ROOT, 'node_modules/telegraf'));
Telegram.prototype.callApi = async function (method, payload = {}) {
    calls.push({ method, payload });
    if (['sendMessage', 'sendPhoto', 'copyMessage', 'sendDocument'].includes(method)) return { message_id: calls.length };
    return true;
};
const to = (chatId, method) => calls.filter(c => (!method || c.method === method) && String(c.payload.chat_id) === String(chatId));
const lastTo = (chatId, method) => to(chatId, method).at(-1);
const textOf = (c) => c ? (c.payload.text || c.payload.caption || '') : '';
const kbOf = (c) => JSON.stringify(c?.payload.reply_markup || {});

// Заглушка Монобанка
const axios = require(path.join(ROOT, 'node_modules/axios'));
let monoResponse = null;
let monoRequests = 0;
axios.get = async (url) => {
    if (!url.includes('monobank')) throw new Error('unexpected url ' + url);
    monoRequests++;
    if (monoResponse instanceof Error) throw monoResponse;
    return { data: monoResponse };
};

(async () => {
    const mongo = await MongoMemoryServer.create();
    const mongoose = require(path.join(ROOT, 'node_modules/mongoose'));
    await mongoose.connect(mongo.getUri());
    const Order = P('src/models/Order');
    const Settings = P('src/models/Settings');
    const bot = P('src/bot');
    bot.botInfo = { id: 999, is_bot: true, username: 'test_bot', first_name: 'T' };
    const app = P('src/server')(bot);
    const srv = app.listen(0);
    const base = `http://127.0.0.1:${srv.address().port}`;
    const adminPost = (url, body = {}) => fetch(base + url, { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...body, initData: initData({ id: ADMIN }) }) });

    let uid = 1;
    const handle = (update) => { clockOffset += 4000; return bot.handleUpdate({ update_id: uid++, ...update }); };
    const from = (id, lang = 'ru') => ({ id, is_bot: false, first_name: 'U' + id, language_code: lang });
    const text = (fromId, t) => handle({ message: { message_id: uid, date: 0, chat: { id: fromId, type: 'private' }, from: from(fromId), text: t,
        ...(t.startsWith('/') ? { entities: [{ type: 'bot_command', offset: 0, length: t.split(' ')[0].length }] } : {}) } });
    const cb = (fromId, data) => handle({ callback_query: { id: 'cq' + uid, from: from(fromId), chat_instance: '1', data,
        message: { message_id: 1, date: 0, chat: { id: fromId, type: 'private' }, text: 'old' } } });
    const mk = (o) => Order.create({ username: '@client', format: 'Avatar', color: 'Sketch', priceUah: 300, priceStars: 350, ...o });

    // ---------- №4 Сроки ----------
    await Settings.create({ key: 'work_days', value: 5 });
    const o1 = await mk({ userId: 401, status: 'awaiting_payment' });
    calls.length = 0;
    await cb(ADMIN, `confirm_payment_${o1.id}`);
    let ord = await Order.findById(o1.id);
    const expectedDay = new Date(Date.now() + 5 * DAY);
    check('Оплата подтверждена — срок через work_days (5) дней, конец дня',
        ord.dueDate && ord.dueDate.getDate() === expectedDay.getDate() && ord.dueDate.getHours() === 23, String(ord.dueDate));
    const dueRu = ord.dueDate.toLocaleDateString('ru-RU', { day: 'numeric', month: 'long' });
    check('Клиенту сообщён срок', textOf(lastTo(401)).includes(`до ${dueRu}`), textOf(lastTo(401)));
    check('У художницы «Открыть в админке» (срок меняется там)', kbOf(to(ADMIN).find(c => /Арт в работе/.test(textOf(c)))).includes(`admin.html?order=${o1.id}`));

    calls.length = 0;
    await text(401, '📦 Мои заказы');
    await cb(401, `myo_${o1.id}`);
    check('«Мои заказы» → карточка: строка «Готов до»', /Готов до:<\/b> /.test(textOf(lastTo(401, 'editMessageText'))) && textOf(lastTo(401, 'editMessageText')).includes(dueRu), textOf(lastTo(401, 'editMessageText')));

    // Битый file_id готового арта (чужой бот / сменился токен) не должен ронять «Мои заказы»
    const broken = await mk({ userId: 401, status: 'completed', finalImageFileId: 'BROKEN_FILE_ID', createdAt: new Date(Date.now() - DAY) });
    const realCallApi = Telegram.prototype.callApi;
    Telegram.prototype.callApi = async function (method, payload = {}) {
        if (method === 'sendPhoto' && payload.photo === 'BROKEN_FILE_ID') {
            const err = new Error('400: Bad Request: wrong file identifier/HTTP URL specified');
            err.code = 400;
            throw err;
        }
        return realCallApi.call(this, method, payload);
    };
    calls.length = 0;
    await cb(401, `myo_a_${broken.id}`);
    Telegram.prototype.callApi = realCallApi;
    check('Битое фото арта — «Мой арт» отвечает понятным текстом, бот не падает',
        /Не получилось показать арт/.test(textOf(lastTo(401, 'sendMessage'))), textOf(lastTo(401, 'sendMessage')));

    // Английский клиент, оплата звёздами
    const o2 = await mk({ userId: 402, status: 'awaiting_payment' });
    await text(402, '/start'); // создаёт пользователя
    await P('src/models/User').updateOne({ userId: 402 }, { lang: 'en' });
    calls.length = 0;
    await handle({ message: { message_id: uid, date: 0, chat: { id: 402, type: 'private' }, from: from(402, 'en'),
        successful_payment: { currency: 'XTR', total_amount: 350, invoice_payload: `payorder_${o2.id}`, telegram_payment_charge_id: 'CH', provider_payment_charge_id: '' } } });
    ord = await Order.findById(o2.id);
    const dueEn = ord.dueDate.toLocaleDateString('en-US', { day: 'numeric', month: 'long' });
    check('Оплата звёздами — срок ставится, клиенту на его языке', ord.dueDate && textOf(lastTo(402)).includes(dueEn), textOf(lastTo(402)));

    // Изменение срока
    calls.length = 0;
    await cb(403, `due_change_${o1.id}`);
    check('due_change_ не от админа — отказ', !to(403).some(c => /Через сколько дней/.test(textOf(c))));
    await cb(ADMIN, `due_change_${o1.id}`);
    await text(ADMIN, 'завтра');
    check('Не число — просьба ввести число', /целое число/.test(textOf(lastTo(ADMIN))));
    await text(ADMIN, '61');
    check('Больше 60 — тоже отказ', /целое число/.test(textOf(lastTo(ADMIN))));
    await Order.updateOne({ _id: o1.id }, { dueReminderSentAt: new Date(), overdueNotifiedAt: new Date() });
    calls.length = 0;
    await text(ADMIN, '10');
    ord = await Order.findById(o1.id);
    const newDue = ord.dueDate.toLocaleDateString('ru-RU', { day: 'numeric', month: 'long' });
    check('Новый срок сохранён, метки напоминаний сброшены',
        // Сравниваем календарные даты: срок — конец дня, поэтому разница в сутках зависит от текущего часа
        ord.dueDate.toDateString() === new Date(new Date().getTime() + 10 * DAY).toDateString() && !ord.dueReminderSentAt && !ord.overdueNotifiedAt, String(ord.dueDate));
    check('Клиент уведомлён о новом сроке', /Новый срок для заказа #\w+: <b>до /.test(textOf(lastTo(401))) && textOf(lastTo(401)).includes(newDue));

    // Напоминания художнице
    const { remindDueDates } = P('src/services/deadlineService');
    const soon = await mk({ userId: 404, status: 'accepted', dueDate: new Date(Date.now() + 10 * 3600e3) });
    const late = await mk({ userId: 405, status: 'accepted', dueDate: new Date(Date.now() - 3600e3) });
    await mk({ userId: 406, status: 'completed', dueDate: new Date(Date.now() - 3600e3) });
    await mk({ userId: 407, status: 'accepted', dueDate: new Date(Date.now() + 3 * DAY) });
    calls.length = 0;
    await remindDueDates(bot);
    const reminders = to(ADMIN).map(textOf);
    check('«Скоро срок» — за сутки, с «Открыть в админке»',
        reminders.some(t => /Скоро срок/.test(t) && t.includes(soon.id.slice(-6))) && kbOf(to(ADMIN).find(c => /Скоро срок/.test(textOf(c)))).includes(`admin.html?order=${soon.id}`));
    check('«Срок прошёл» — для просроченного в работе', reminders.some(t => /Срок прошёл/.test(t) && t.includes(late.id.slice(-6))));
    check('Завершённые и далёкие сроки — без напоминаний', reminders.length === 2, reminders.join(' | '));
    calls.length = 0;
    await Promise.all([remindDueDates(bot), remindDueDates(bot)]);
    check('Повторно (и параллельно) не напоминает', to(ADMIN).length === 0);

    // ---------- №12 Аналитика ----------
    const { computeMetrics, buildOrdersCsv, csvCell } = P('src/services/analyticsService');
    const m = computeMetrics([
        { status: 'completed', priceUah: 300, rating: 5, tipAmount: 50 },
        { status: 'completed', priceUah: 500, rating: 4 },
        { status: 'accepted', priceUah: 200 },
        { status: 'expired', priceUah: 100 },
        { status: 'cancelled_by_client' },
        { status: 'declined' },
        { status: 'pending' },
        { status: 'refunded', priceUah: 100 }
    ]);
    check('Средний чек по завершённым', m.avgCheckUah === 400, JSON.stringify(m));
    check('Конверсия: 4 оплаченных из 8 заявок', m.conversion === 0.5);
    check('Не оплатили вовремя: 1 из 5, кому выставили оплату', m.expiredShare === 0.2);
    check('Отмены и отказы, чаевые, средняя оценка',
        m.cancelledShare === 1 / 8 && m.declinedShare === 1 / 8 && m.tipsStars === 50 && m.avgRating === 4.5);
    check('Пустой период — null, а не NaN', computeMetrics([]).conversion === null && computeMetrics([]).avgCheckUah === null);

    check('CSV: формулы экранируются', csvCell('=HYPERLINK("x")') === '"\'=HYPERLINK(""x"")"' && csvCell('+380') === "'+380" && csvCell('-5') === "'-5");
    check('CSV: «;» и переносы в кавычках', csvCell('a;b') === '"a;b"' && csvCell('a\nb') === '"a\nb"');
    const csv = buildOrdersCsv([{ _id: 'abc', status: 'completed', username: '@x', description: 'тз; с точкой с запятой', isUrgent: true }]);
    check('CSV: BOM, заголовок, одна строка данных', csv.startsWith('﻿ID;Дата;Статус') && csv.trim().split('\r\n').length === 2 && csv.includes('"тз; с точкой с запятой"'));

    let res = await adminPost('/api/admin/statistics', { period: 'all' });
    const stats = await res.json();
    check('/api/admin/statistics отдаёт показатели', res.status === 200 && stats.metrics && typeof stats.metrics.submitted === 'number', JSON.stringify(stats.metrics));

    calls.length = 0;
    res = await adminPost('/api/admin/export');
    const doc = lastTo(ADMIN, 'sendDocument');
    check('Экспорт: CSV пришёл художнице в чат', res.status === 200 && doc && /Экспорт заказов: \d+ шт/.test(doc.payload.caption || ''), JSON.stringify(doc?.payload).slice(0, 200));
    res = await fetch(base + '/api/admin/export', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ initData: initData({ id: 999 }) }) });
    check('Экспорт не от админа — 403', res.status === 403);

    // ---------- №13 Автокурс ----------
    const { updateUsdtRate } = P('src/services/ratesService');
    const { getPriceConfig } = P('src/services/priceService');
    monoResponse = [{ currencyCodeA: 978, currencyCodeB: 980, rateSell: 48.1 }, { currencyCodeA: 840, currencyCodeB: 980, rateBuy: 41.2, rateSell: 41.7654 }];
    monoRequests = 0;
    check('Автокурс выключен — Монобанк не запрашивается', (await updateUsdtRate()) === null && monoRequests === 0);

    res = await adminPost('/api/admin/settings/update', { settings: { auto_usdt_rate: true } });
    await new Promise(r => setTimeout(r, 300));
    check('Включение автокурса в админке — курс сразу обновлён (продажа USD, 2 знака)',
        res.status === 200 && (await getPriceConfig()).rates.uahToUsdt === 41.77, (await getPriceConfig()).rates.uahToUsdt);

    monoResponse = [{ currencyCodeA: 840, currencyCodeB: 980, rateSell: 0.5 }];
    let threw = false;
    try { await updateUsdtRate(); } catch { threw = true; }
    check('Неправдоподобный курс не применяется', threw && (await getPriceConfig()).rates.uahToUsdt === 41.77);
    monoResponse = new Error('Too many requests');
    threw = false;
    try { await updateUsdtRate(); } catch { threw = true; }
    check('Монобанк недоступен — курс прежний, ошибка наружу (уйдёт в алерт)', threw && (await getPriceConfig()).rates.uahToUsdt === 41.77);

    monoResponse = [{ currencyCodeA: 840, currencyCodeB: 980, rateCross: 42 }];
    await updateUsdtRate();
    const fd = new FormData();
    for (const [k, v] of Object.entries({ format: 'Avatar', color: 'Sketch', characters: '1', background: 'None', description: '', isUrgent: 'false', initData: initData(from(410)) })) fd.append(k, v);
    res = await fetch(base + '/api/order', { method: 'POST', body: fd });
    const newOrder = await Order.findOne({ userId: 410 });
    check('Новый заказ считается по новому курсу', res.status === 200 && newOrder && newOrder.priceUsdt === Number((newOrder.priceUah / 42).toFixed(2)), JSON.stringify(newOrder && { uah: newOrder.priceUah, usdt: newOrder.priceUsdt }));

    // ---------- Админка в браузере ----------
    const browser = await launchBrowser();
    if (browser) {
        const page = await browser.newPage();
        const problems = [];
        page.on('pageerror', e => problems.push(e.message));
        page.on('dialog', d => d.dismiss());
        await page.goto(base + '/admin.html' + tgHash({ id: ADMIN }), { waitUntil: 'load' });
        await new Promise(r => setTimeout(r, 1500));
        await page.evaluate(() => switchTab('statistics', 'Аналитика', document.querySelectorAll('.nav-item')[1]));
        await new Promise(r => setTimeout(r, 1500));
        const cards = await page.$$eval('#stats-metrics .stat-card', els => els.map(e => e.innerText.replace(/\s+/g, ' ')));
        check('Вкладка аналитики: 6 карточек показателей', cards.length === 6 && cards.some(t => /Средний чек/i.test(t)), cards.join(' | '));
        calls.length = 0;
        await page.evaluate(() => exportCsv());
        await new Promise(r => setTimeout(r, 800));
        check('Кнопка экспорта отправляет CSV в чат', !!lastTo(ADMIN, 'sendDocument'));
        await page.evaluate(() => switchTab('settings', 'Настройки', document.querySelectorAll('.nav-item')[4]));
        await new Promise(r => setTimeout(r, 1000));
        check('В настройках «Дней на работу» = 5 и галочка автокурса включена',
            await page.$eval('#set-settings-work_days', el => el.value) === '5' && await page.$eval('#set-settings-auto_usdt_rate', el => el.checked));
        await page.evaluate(id => openSheet(id), o1.id);
        await new Promise(r => setTimeout(r, 800));
        const sheetText = await page.$eval('#sheet-content', el => el.innerText);
        check('Карточка заказа показывает срок', /Срок\s*до /i.test(sheetText), sheetText.slice(0, 300));
        check('Админка без ошибок', problems.length === 0, problems.join('\n'));
        await browser.close();
    }

    srv.close();
    await mongoose.disconnect();
    await mongo.stop();
    finish();
})().catch(e => { console.error('FATAL', e); process.exit(2); });
