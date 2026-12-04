// Четвёртая волна: галерея отзывов в форме (№40), конфетти «Арт готов» (№22),
// публикация арта в канал с согласия клиента (№47).
const path = require('path');
const { MongoMemoryServer } = require('mongodb-memory-server');
const { ROOT, createChecker, initData, tgHash, launchBrowser } = require('./helpers');
const P = (m) => require(path.join(ROOT, m));

process.env.BOT_TOKEN = '123456:TEST_TOKEN';
process.env.ADMIN_ID = '111';
process.env.WEBAPP_URL = 'https://example.test';
process.env.REVIEWS_CHANNEL_ID = '-100500';

const { check, finish } = createChecker();
const ADMIN = 111;
const CHANNEL = '-100500';
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

const calls = [];
let failChannelPhoto = false;
const { Telegram } = require(path.join(ROOT, 'node_modules/telegraf'));
Telegram.prototype.callApi = async function (method, payload = {}) {
    if (failChannelPhoto && method === 'sendPhoto' && String(payload.chat_id) === CHANNEL) throw new Error('Bad Request: not enough rights');
    calls.push({ method, payload });
    if (method === 'getFile') return { file_id: payload.file_id, file_path: `photos/${payload.file_id}.jpg` };
    if (['sendMessage', 'sendPhoto'].includes(method)) return { message_id: calls.length, photo: [{ file_id: 'x' }] };
    return true;
};
const to = (chatId, method) => calls.filter(c => (!method || c.method === method) && String(c.payload.chat_id) === String(chatId));
const textOf = (c) => c ? (c.payload.text || c.payload.caption || '') : '';

// Готовый арт скачивается по ссылке Telegram — отдаём PNG 2×2
const ART = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAFklEQVR4nGP8z8DAwMDAxMDAwMDAAAANHQEDasKb6QAAAABJRU5ErkJggg==', 'base64');
const axios = require(path.join(ROOT, 'node_modules/axios'));
axios.get = async () => ({ data: ART });

(async () => {
    const mongo = await MongoMemoryServer.create();
    const mongoose = require(path.join(ROOT, 'node_modules/mongoose'));
    await mongoose.connect(mongo.getUri());
    const Order = P('src/models/Order');
    const bot = P('src/bot');
    bot.botInfo = { id: 999, is_bot: true, username: 'ronicab_bot', first_name: 'T' };
    const app = P('src/server')(bot);
    const srv = app.listen(0);
    const base = `http://127.0.0.1:${srv.address().port}`;
    const post = (url, body) => fetch(base + url, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '10.8.0.' + (calls.length % 250) }, body: JSON.stringify(body) });
    const admin = (orderId, action) => post('/api/admin/order/action', { orderId, action, initData: initData({ id: ADMIN }) });

    // ---------- №40: /api/reviews ----------
    let minute = 0;
    const done = (o) => Order.create({ status: 'completed', format: 'Avatar', color: 'Sketch', createdAt: new Date(Date.now() - 864e5 + (minute++) * 60e3), ...o });
    await done({ userId: 1, username: '@old_anon', rating: 5, reviewText: 'Старый отзыв' }); // reviewAnonymous не сохранён
    await done({ userId: 2, username: '@open_name', rating: 5, reviewText: 'Обожаю!', reviewAnonymous: false });
    await done({ userId: 3, username: '@hidden', rating: 4, reviewText: 'Скрыла имя', reviewAnonymous: true });
    await done({ userId: 4, username: '@low', rating: 3, reviewText: 'Так себе', reviewAnonymous: false });
    await done({ userId: 5, username: '@empty', rating: 5, reviewText: '', reviewAnonymous: false });
    await done({ userId: 6, username: '@long', rating: 5, reviewText: 'а'.repeat(400), reviewAnonymous: false });
    await Order.create({ userId: 7, username: '@pending', status: 'accepted', rating: 5, reviewText: 'не завершён' });
    const reviews = (await (await fetch(base + '/api/reviews')).json()).reviews;
    const texts = reviews.map(r => r.text);
    check('/api/reviews: только завершённые с оценкой от 4 и текстом, свежие первыми',
        reviews.length === 4 && texts[1] === 'Скрыла имя' && texts.at(-1) === 'Старый отзыв' && !texts.includes('Так себе') && !texts.includes('не завершён'), JSON.stringify(texts));
    check('Имя — только если клиент не скрывал его (у старых отзывов — нет)',
        reviews.find(r => r.text === 'Обожаю!').name === '@open_name' && reviews.find(r => r.text === 'Скрыла имя').name === null && reviews.find(r => r.text === 'Старый отзыв').name === null);
    check('Длинный отзыв обрезан до 280 символов', reviews[0].text.length === 280 && reviews[0].text.endsWith('…'));
    check('В ответе нет ID клиентов и лишних полей', reviews.every(r => Object.keys(r).sort().join() === 'format,name,rating,text'));

    // ---------- №47: согласие на публикацию арта ----------
    const withArt = await Order.create({ userId: 801, username: '@rita', status: 'completed', format: 'Half body', color: 'Full Render', characters: '2', finalImageFileId: 'FINAL_ART' });
    const noArt = await Order.create({ userId: 801, username: '@rita', status: 'completed', format: 'Avatar', color: 'Sketch' });
    const U = { id: 801, first_name: 'Rita', username: 'rita' };
    calls.length = 0;
    let r = await post('/api/review', { orderId: withArt.id, rating: 5, text: 'Супер', isAnonymous: false, shareArt: true, initData: initData(U) });
    const saved = await Order.findById(withArt.id);
    check('Отзыв с галочкой «можно показать арт» → artShareAllowed, имя не скрыто', r.status === 200 && saved.artShareAllowed === true && saved.reviewAnonymous === false);
    check('Художнице: «Клиент разрешил показать арт» с кнопкой в админку',
        to(ADMIN).some(c => /разрешил показать арт/.test(textOf(c)) && JSON.stringify(c.payload.reply_markup).includes(`admin.html?order=${withArt.id}`)));
    r = await post('/api/review', { orderId: noArt.id, rating: 5, text: 'Ок', shareArt: true, initData: initData(U) });
    check('Без готового арта согласие не сохраняется', r.status === 200 && (await Order.findById(noArt.id)).artShareAllowed === false);

    calls.length = 0;
    r = await admin(noArt.id, 'publish_art');
    check('Публикация без согласия/арта → отказ, в канал ничего', r.status === 409 && !to(CHANNEL).length);

    failChannelPhoto = true;
    r = await admin(withArt.id, 'publish_art');
    failChannelPhoto = false;
    check('Бот не может писать в канал → понятная ошибка, отметка снята', r.status === 409 && /админ канала/.test(await r.text()) && !(await Order.findById(withArt.id)).artPublishedAt);

    calls.length = 0;
    r = await admin(withArt.id, 'publish_art');
    const postToChannel = to(CHANNEL, 'sendPhoto').at(-1);
    check('Публикация: арт в канал с подписью (формат, ник, оценка, ссылка на бота)',
        r.status === 200 && postToChannel?.payload.photo === 'FINAL_ART' && /Новый арт для @rita/.test(textOf(postToChannel)) &&
        /по пояс, фулл рендер, 2 перс\./.test(textOf(postToChannel)) && /⭐️⭐️⭐️⭐️⭐️/.test(textOf(postToChannel)) && /@ronicab_bot/.test(textOf(postToChannel)), textOf(postToChannel));
    check('Повторно не публикуется', (await admin(withArt.id, 'publish_art')).status === 409 && to(CHANNEL, 'sendPhoto').length === 1);

    // ---------- Браузер ----------
    const browser = await launchBrowser();
    if (!browser) {
        console.log('⚠️ Chrome не найден — браузерные проверки пропущены');
    } else {
        const problems = [];
        const open = async (url, user, { reducedMotion = false, fresh = false } = {}) => {
            // fresh: чистый контекст — /api/reviews браузер кеширует на 5 минут
            const page = fresh ? await (await browser.createBrowserContext()).newPage() : await browser.newPage();
            page.on('pageerror', e => problems.push('pageerror: ' + e.message));
            page.on('console', m => { if (/Uncaught|TypeError|ReferenceError|Content Security Policy/i.test(m.text())) problems.push(m.text()); });
            if (reducedMotion) await page.emulateMediaFeatures([{ name: 'prefers-reduced-motion', value: 'reduce' }]);
            // Следим, появлялся ли холст конфетти (он удаляет себя через 2 с)
            await page.evaluateOnNewDocument(() => {
                window.__confetti = 0;
                new MutationObserver(() => { if (document.getElementById('confetti')) window.__confetti++; }).observe(document, { childList: true, subtree: true });
            });
            await page.goto(base + url + tgHash(user), { waitUntil: 'load' });
            await sleep(1800);
            return page;
        };

        // Галерея отзывов в форме
        await Order.updateOne({ username: '@open_name' }, { reviewText: '<img src=x onerror=alert(1)> Обожаю!' });
        let page = await open('/index.html', { id: 990, first_name: 'F', language_code: 'ru' });
        let st = await page.evaluate(() => ({
            hidden: document.getElementById('reviews-block').hidden,
            cards: document.querySelectorAll('.review-card').length,
            names: [...document.querySelectorAll('.review-name')].map(n => n.textContent),
            injected: !!document.querySelector('.review-card img'),
            title: document.querySelector('[data-i18n="web_reviews_title"]').textContent
        }));
        check('Форма: «Что говорят клиенты» с карточками отзывов', !st.hidden && st.cards === 6 && st.title === 'Что говорят клиенты', JSON.stringify(st));
        check('Имена: ник или «Клиент»; HTML из отзыва не выполняется', st.names.includes('@open_name') && st.names.includes('Клиент') && !st.injected, JSON.stringify(st));
        await page.close();

        await Order.updateMany({}, { reviewText: '' });
        page = await open('/index.html', { id: 991, first_name: 'F', language_code: 'en' }, { fresh: true });
        st = await page.evaluate(() => document.getElementById('reviews-block').hidden);
        check('Нет отзывов — блок скрыт', st === true);
        await page.close();

        // Страница отзыва: конфетти и галочка «можно показать арт»
        const fresh = await Order.create({ userId: 802, username: '@ann', status: 'completed', format: 'Avatar', color: 'Sketch', finalImageFileId: 'ART2' });
        const plain = await Order.create({ userId: 802, username: '@ann', status: 'completed', format: 'Avatar', color: 'Sketch' });
        const A = { id: 802, first_name: 'Ann', username: 'ann', language_code: 'ru' };
        page = await open(`/review.html?orderId=${fresh.id}&lang=ru`, A);
        st = await page.evaluate(() => ({ confetti: window.__confetti, share: !document.getElementById('share-wrapper').hidden, label: document.querySelector('label[for="is-share-art"]').textContent }));
        check('Первое открытие: конфетти; есть арт — галочка «Можно показать арт»', st.confetti > 0 && st.share && st.label === 'Можно показать арт', JSON.stringify(st));
        await page.reload({ waitUntil: 'load' });
        await sleep(1800);
        st = await page.evaluate(() => window.__confetti);
        check('Повторное открытие — без конфетти', st === 0, String(st));
        await page.close();

        page = await open(`/review.html?orderId=${plain.id}&lang=ru`, A, { reducedMotion: true });
        st = await page.evaluate(() => ({ confetti: window.__confetti, share: !document.getElementById('share-wrapper').hidden }));
        check('«Уменьшить движение» — без конфетти; нет арта — галочки нет', st.confetti === 0 && !st.share, JSON.stringify(st));
        await page.close();

        check('Страницы без ошибок в консоли', problems.length === 0, problems.join(' | '));
        await browser.close();
    }

    srv.close();
    await mongoose.disconnect();
    await mongo.stop();
    finish();
})().catch(e => { console.error('FATAL', e); process.exit(2); });
