const path = require('path');
const crypto = require('crypto');
const { launchBrowser } = require('./helpers');
const { MongoMemoryServer } = require('mongodb-memory-server');
const { ROOT } = require('./helpers');
const P = (m) => require(path.join(ROOT, m));
process.env.BOT_TOKEN = '123456:TEST'; process.env.ADMIN_ID = '111';

let pass = 0, fail = 0;
const check = (n, c, x = '') => { c ? pass++ : fail++; console.log(`${c ? '✅' : '❌'} ${n}${!c && x ? '\n     → ' + x : ''}`); };

function initData(user) {
    const p = new URLSearchParams();
    p.set('auth_date', String(Math.floor(Date.now() / 1000)));
    p.set('user', JSON.stringify(user));
    const dcs = [...p.keys()].sort().map(k => `${k}=${p.get(k)}`).join('\n');
    const secret = crypto.createHmac('sha256', 'WebAppData').update(process.env.BOT_TOKEN).digest();
    p.set('hash', crypto.createHmac('sha256', secret).update(dcs).digest('hex'));
    return p.toString();
}
const tgHash = (user) => '#tgWebAppData=' + encodeURIComponent(initData(user)) + '&tgWebAppVersion=8.0&tgWebAppPlatform=tdesktop&tgWebAppThemeParams=%7B%7D';

(async () => {
    const { detectLang, makeT, normalizeLang } = P('src/i18n');
    check('detectLang: uk→uk, uk-UA→uk, ru→ru, be→ru, kk→ru, de→en, пусто→en',
        detectLang('uk') === 'uk' && detectLang('uk-UA') === 'uk' && detectLang('ru') === 'ru' && detectLang('be') === 'ru' && detectLang('kk') === 'ru' && detectLang('de') === 'en' && detectLang(undefined) === 'en');
    check('normalizeLang: мусор → ru', normalizeLang('xx') === 'ru' && normalizeLang(undefined) === 'ru' && normalizeLang('uk') === 'uk');
    check('makeT(uk) подставляет плейсхолдеры', makeT('uk')('thanks_tip', { amount: 50 }).includes('(50 ⭐️)') && makeT('uk')('btn_orders') === '📦 Мої замовлення');

    const mongo = await MongoMemoryServer.create();
    const mongoose = require(path.join(ROOT, 'node_modules/mongoose'));
    await mongoose.connect(mongo.getUri());
    const Order = P('src/models/Order'), User = P('src/models/User');

    const { Telegram } = require(path.join(ROOT, 'node_modules/telegraf'));
    const calls = [];
    Telegram.prototype.callApi = async function (method, payload) { calls.push({ method, payload }); return method.startsWith('send') ? { message_id: 1 } : true; };
    const bot = P('src/bot');
    bot.botInfo = { id: 999, is_bot: true, username: 'test_bot', first_name: 'T' };
    let uid = 0;
    const msg = (from, text) => bot.handleUpdate({ update_id: ++uid, message: { message_id: uid, from, chat: { id: from.id, type: 'private' }, date: 1, text, ...(text.startsWith('/') ? { entities: [{ type: 'bot_command', offset: 0, length: text.split(' ')[0].length }] } : {}) } });
    const cb = (from, data) => bot.handleUpdate({ update_id: ++uid, callback_query: { id: String(uid), from, chat_instance: '1', message: { message_id: 7, chat: { id: from.id, type: 'private' }, date: 1, text: 'x' }, data } });
    const sentTo = (id) => calls.filter(c => c.method.startsWith('send') && String(c.payload.chat_id) === String(id));

    const ua = { id: 501, is_bot: false, first_name: 'Оля', language_code: 'uk' };
    await msg(ua, '/start');
    check('Новый пользователь с language_code=uk получает украинский', (await User.findOne({ userId: 501 })).lang === 'uk');
    const start = sentTo(501).find(c => /Привіт/.test(c.payload.caption || c.payload.text || '')); // после приветствия идёт онбординг
    check('Приветствие и меню на украинском', start && JSON.stringify(start.payload.reply_markup).includes('Мої замовлення'));

    calls.length = 0;
    await msg(ua, '📦 Мої замовлення');
    check('Кнопка меню на украинском распознаётся', /немає замовлень/.test(sentTo(501).at(-1)?.payload.text || ''), JSON.stringify(sentTo(501)));

    await Order.create({ userId: 501, username: '@o', format: 'Avatar', color: 'Sketch', status: 'expired', priceUah: 250, description: '<b>x</b>' });
    calls.length = 0;
    await msg(ua, '📦 Мої замовлення');
    const expired = await Order.findOne({ userId: 501 });
    await cb(ua, `myo_${expired.id}`);
    const card = calls.filter(c => c.method === 'editMessageText').at(-1)?.payload.text || '';
    await cb(ua, `myo_d_${expired.id}`);
    const desc = calls.filter(c => c.method === 'editMessageText').at(-1)?.payload.text || '';
    check('«Мої замовлення»: статус, опції й дата українською, ТЗ екрановано',
        /Не сплачено вчасно/.test(card) && /Аватарка · Скетч/.test(card) && /замовлення від/.test(card) && /250 ₴/.test(card) && !/Price|Цена|заказ от/.test(card) && desc.includes('&lt;b&gt;x'), card + ' | ' + desc);

    // Антиспам бота: больше 5 апдейтов за 3 с отбрасываются — выше их уже много
    await new Promise(r => setTimeout(r, 3100));
    calls.length = 0;
    await msg(ua, '🌍 Мова');
    const picker = sentTo(501).at(-1);
    const kb = JSON.stringify(picker?.payload.reply_markup || {});
    check('Выбор языка: три кнопки, текущий отмечен', /Оберіть мову/.test(picker?.payload.text) && kb.includes('setlang_ru') && kb.includes('setlang_en') && kb.includes('✅ 🇺🇦'), kb);

    calls.length = 0;
    await cb(ua, 'setlang_en');
    const enMenu = JSON.stringify(sentTo(501).at(-1)?.payload.reply_markup || {});
    check("setlang_en: язык сохранён, новое меню на английском", (await User.findOne({ userId: 501 })).lang === "en" && enMenu.includes(P("locales/en.json").btn_orders), enMenu);
    const other = { id: 504, is_bot: false, first_name: "X", language_code: "uk" };
    await msg(other, "/help");
    await new Promise(r => setTimeout(r, 1100));
    calls.length = 0;
    await cb(other, "setlang_xx");
    check("setlang с неизвестным языком игнорируется", (await User.findOne({ userId: 504 })).lang === "uk" && calls.some(c => c.method === "answerCallbackQuery") && !sentTo(504).length, JSON.stringify(calls.map(c => c.method)));

    // Старая кнопка «Сменить язык (EN)» из клавиатуры прошлых версий всё ещё открывает выбор
    calls.length = 0;
    await msg({ id: 502, is_bot: false, first_name: 'R', language_code: 'ru' }, '🌍 Сменить язык (EN)');
    check('Старая кнопка смены языка открывает выбор', JSON.stringify(sentTo(502).at(-1)?.payload.reply_markup || {}).includes('setlang_uk'));

    // Пользователь с устаревшим значением языка в базе
    await User.create({ userId: 503, lang: 'de' });
    calls.length = 0;
    await msg({ id: 503, is_bot: false, first_name: 'D' }, '/help');
    check('Неизвестный язык в базе → русский, без падения', /Частые вопросы/.test(sentTo(503).at(-1)?.payload.text || ''));

    // --- Страницы Mini App ---
    const app = P('src/server')(bot);
    const srv = app.listen(0);
    const base = `http://127.0.0.1:${srv.address().port}`;
    const r = await fetch(base + '/api/locales/uk');
    check('/api/locales/uk отдаёт украинский', (await r.json()).web_title === 'Замовлення');
    check('/api/locales/../.env не выходит за пределы', (await (await fetch(base + '/api/locales/..%2F.env')).json()).web_title === 'Заказ');

    const browser = await launchBrowser();
    if (browser) {
    async function open(url) {
        const page = await browser.newPage();
        const problems = [];
        page.on('pageerror', e => problems.push(e.message));
        page.on('console', m => { if (/Refused|Uncaught|Error/i.test(m.text())) problems.push(m.text()); });
        await page.goto(url, { waitUntil: 'load' });
        await new Promise(r => setTimeout(r, 1500));
        return { page, problems };
    }

    let { page, problems } = await open(base + '/index.html' + tgHash({ id: 501, language_code: 'uk' }));
    let st = await page.evaluate(() => ({ title: document.querySelector('[data-i18n="web_title"]').innerText, label: document.getElementById('current-lang').innerText, htmlLang: document.documentElement.lang, urgent: document.querySelector('[data-i18n="web_urgent_desc"]').innerText }));
    check('Форма заказа: uk → украинский, метка UA, <html lang=uk>, проценты подставлены',
        st.title === 'Замовлення' && st.label === 'UA' && st.htmlLang === 'uk' && /\+50%/.test(st.urgent), JSON.stringify(st));
    const seq = [];
    for (let i = 0; i < 3; i++) {
        await page.evaluate(() => toggleLang());
        await new Promise(r => setTimeout(r, 700));
        seq.push(await page.evaluate(() => document.getElementById('current-lang').innerText + ':' + document.querySelector('[data-i18n="web_title"]').innerText));
    }
    check('Переключатель идёт по кругу UA → EN → RU → UA', seq[0].startsWith('EN:') && seq[1] === 'RU:Заказ' && seq[2] === 'UA:Замовлення', seq.join(' | '));
    check('Форма заказа без ошибок', problems.length === 0, problems.join('\n'));
    await page.close();

    ({ page, problems } = await open(base + '/index.html' + tgHash({ id: 9, language_code: 'kk' })));
    check('Форма заказа: kk → русский, без ошибок',
        (await page.evaluate(() => document.getElementById('current-lang').innerText)) === 'RU' && problems.length === 0, problems.join('\n'));
    await page.close();

    const done = await Order.create({ userId: 501, username: '@o', status: 'completed', priceUah: 100 });
    ({ page, problems } = await open(base + `/review.html?orderId=${done.id}&lang=uk` + tgHash({ id: 501 })));
    st = await page.evaluate(() => ({ title: document.querySelector('[data-i18n="review_title"]').innerText, label: document.getElementById('current-lang').innerText }));
    check('Отзыв: ?lang=uk из бота → украинский', st.title === 'Арт готовий' && st.label === 'UA', JSON.stringify(st));
    check('Отзыв без ошибок', problems.length === 0, problems.join('\n'));
    await page.close();

    ({ page, problems } = await open(base + '/privacy-policy?lang=uk'));
    st = await page.evaluate(() => document.querySelector('[data-i18n="privacy_title"]').innerText);
    await page.evaluate(() => toggleLang()); await new Promise(r => setTimeout(r, 700));
    const st2 = await page.evaluate(() => document.getElementById('current-lang').innerText);
    check('Политика: украинский, переключение UA → EN', st === 'Політика конфіденційності' && st2 === 'EN', st + ' ' + st2);
    check('Политика без ошибок', problems.length === 0, problems.join('\n'));
    await page.close();

    await browser.close();
    }
    srv.close();
    await mongoose.disconnect(); await mongo.stop();
    console.log(`\n${pass} passed, ${fail} failed`);
    process.exit(fail ? 1 : 0);
})().catch(e => { console.error('FATAL', e); process.exit(2); });
