// Страница отзыва (Mini App) в браузере: предпросмотр поста, подписи к оценке, клавиатура,
// защита от двойной отправки, экран «Спасибо», «отзыв уже оставлен», ошибка счёта на чаевые.
const path = require('path');
const { MongoMemoryServer } = require('mongodb-memory-server');
const { ROOT, createChecker, initData, tgHash, launchBrowser } = require('./helpers');
const P = (m) => require(path.join(ROOT, m));

process.env.BOT_TOKEN = '123456:TEST_TOKEN';
process.env.ADMIN_ID = '111';
process.env.WEBAPP_URL = 'https://example.test';
process.env.REVIEWS_CHANNEL_ID = '-100500';

const { check, finish } = createChecker();
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

const calls = [];
let failInvoice = false;
const { Telegram } = require(path.join(ROOT, 'node_modules/telegraf'));
Telegram.prototype.callApi = async function (method, payload = {}) {
    calls.push({ method, payload });
    if (method === 'createInvoiceLink') {
        if (failInvoice) throw new Error('Bad Request: STARS_INVOICE_INVALID');
        return 'https://t.me/$invoice';
    }
    if (method === 'sendMessage') return { message_id: calls.length };
    if (method === 'getFile') return { file_id: payload.file_id, file_path: `photos/${payload.file_id}.jpg` };
    return true;
};

// Готовый арт скачивается по ссылке Telegram — отдаём PNG 2×2
const ART = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAFklEQVR4nGP8z8DAwMDAxMDAwMDAAAANHQEDasKb6QAAAABJRU5ErkJggg==', 'base64');
const axios = require(path.join(ROOT, 'node_modules/axios'));
const artRequests = [];
axios.get = async (url) => { artRequests.push(url); return { data: ART }; };
const channelPosts = () => calls.filter(c => c.method === 'sendMessage' && String(c.payload.chat_id) === '-100500');

(async () => {
    const mongo = await MongoMemoryServer.create();
    const mongoose = require(path.join(ROOT, 'node_modules/mongoose'));
    await mongoose.connect(mongo.getUri());
    const Order = P('src/models/Order');
    const bot = P('src/bot');
    bot.botInfo = { id: 999, is_bot: true, username: 'test_bot', first_name: 'T' };
    const app = P('src/server')(bot);
    const srv = app.listen(0);
    const base = `http://127.0.0.1:${srv.address().port}`;

    const U = { id: 801, first_name: 'Rita', username: 'rita_art', language_code: 'ru' };
    const o1 = await Order.create({ userId: 801, username: '@rita_art', status: 'completed', format: 'Avatar', color: 'Sketch', priceUah: 100, finalImageFileId: 'FINAL_ART' });
    const o2 = await Order.create({ userId: 801, username: '@rita_art', status: 'completed', format: 'Avatar', color: 'Sketch', priceUah: 100 });

    // ---------- API ----------
    const status = (orderId, user) => fetch(base + '/api/review/status', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ orderId, initData: initData(user) }) });
    let res = await status(o1.id, U);
    const st0 = await res.json();
    check('/api/review/status: свой заказ без отзыва → reviewed=false, номер и наличие арта', res.status === 200 && st0.reviewed === false && st0.orderId === o1.id.slice(-6) && st0.hasArt === true, JSON.stringify(st0));
    const art = (orderId, user) => fetch(base + '/api/review/art', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ orderId, initData: initData(user) }) });
    res = await art(o1.id, U);
    check('/api/review/art: свой заказ → картинка из Telegram', res.status === 200 && Buffer.from(await res.arrayBuffer()).equals(ART) && artRequests.at(-1).endsWith('FINAL_ART.jpg'));
    check('/api/review/art: чужой заказ → 404, заказ без арта → 404', (await art(o1.id, { id: 802 })).status === 404 && (await art(o2.id, U)).status === 404);
    check('/api/review/status: чужой заказ → 404', (await status(o1.id, { id: 802 })).status === 404);
    res = await fetch(base + '/api/review/status', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ orderId: o1.id, initData: 'user=%7B%22id%22%3A801%7D&hash=bad' }) });
    check('/api/review/status: поддельная подпись → 403', res.status === 403);

    const browser = await launchBrowser();
    if (!browser) {
        console.log('⚠️ Chrome не найден — браузерные проверки отзыва пропущены');
    } else {
        const problems = [];
        const open = async (orderId, user, lang = 'ru') => {
            const page = await browser.newPage();
            page.on('pageerror', e => problems.push('pageerror: ' + e.message));
            page.on('console', m => { if (/Uncaught|TypeError|ReferenceError|Content Security Policy/i.test(m.text())) problems.push(m.text()); });
            await page.goto(base + `/review.html?orderId=${orderId}&lang=${lang}` + tgHash(user), { waitUntil: 'load' });
            await sleep(1500);
            // Окна Telegram в обычном браузере не показываются — перехватываем
            await page.evaluate(() => {
                window.alerts = [];
                window.invoices = [];
                Telegram.WebApp.showAlert = (m) => window.alerts.push(m);
                Telegram.WebApp.openInvoice = (url, cb) => window.invoices.push({ url, cb });
            });
            return page;
        };
        const pressMain = (page) => page.evaluate(() => Telegram.WebView.receiveEvent('main_button_pressed'));
        const state = (page) => page.evaluate(() => ({
            label: document.getElementById('rating-label').innerText,
            preview: document.getElementById('preview').classList.contains('show') ? document.getElementById('preview-bubble').innerText : null,
            previewHtml: document.getElementById('preview-bubble').innerHTML,
            main: Telegram.WebApp.MainButton.isVisible ? Telegram.WebApp.MainButton.text : null,
            thanks: getComputedStyle(document.getElementById('thanks-screen')).display,
            done: getComputedStyle(document.getElementById('done-screen')).display,
            alerts: window.alerts
        }));

        let page = await open(o1.id, U);
        let st = await state(page);
        check('До оценки: без предпросмотра и без кнопки отправки', st.preview === null && st.main === null && st.label === '', JSON.stringify(st));
        const artState = await page.evaluate(() => ({ loaded: document.getElementById('art-img').classList.contains('loaded'), badge: document.getElementById('art-badge').innerText }));
        check('Шапка: готовый арт загружен, плашка с номером заказа', artState.loaded && artState.badge === `✦ Ваш арт · #${o1.id.slice(-6)}`, JSON.stringify(artState));

        await page.click('.star[data-value="4"]');
        st = await state(page);
        check('4 звезды → «Хорошо», предпросмотр с ником и оценкой 4/5', st.label === 'Хорошо' && /@rita_art/.test(st.preview) && st.preview.includes('⭐️⭐️⭐️⭐️🌑 (4/5)') && /Без текста/.test(st.preview), JSON.stringify(st));
        check('Кнопка «Отправить отзыв»', st.main === 'Отправить отзыв', st.main);

        await page.type('#review-text', 'Супер <b>арт</b>!');
        await page.click('#anon-wrapper .slider');
        st = await state(page);
        check('Предпросмотр: текст экранирован, анонимно — без ника', st.preview.includes('«Супер <b>арт</b>!»') && !st.previewHtml.includes('<b>арт</b>') && /Анонимный клиент/.test(st.preview) && !/@rita_art/.test(st.preview), st.previewHtml);
        check('Счётчик символов', await page.$eval('#text-counter', el => el.innerText) === '17 / 1000');

        await page.click('.tip-card[data-amount="100"]');
        st = await state(page);
        check('Чаевые 100 → кнопка «Оплатить 100 ⭐️ и отправить», чаевые в предпросмотре', st.main === 'Оплатить 100 ⭐️ и отправить' && /Чаевые художнику: \+ 100/.test(st.preview), JSON.stringify(st));

        await page.focus('.star[data-value="4"]');
        await page.keyboard.press('ArrowRight');
        st = await page.evaluate(() => [...document.querySelectorAll('.star')].map(s => s.getAttribute('aria-checked')).join() + '|' + document.activeElement.dataset.value + '|' + document.querySelector('.star[data-value="5"]').getAttribute('aria-label'));
        check('Звёзды — радио-кнопки: стрелка → 5, у звезды подпись «Отлично!»', st === 'true,false,false,false,false|5|Отлично!', st);

        // Ошибка счёта на чаевые — отзыв не уходит молча
        failInvoice = true;
        await pressMain(page);
        await sleep(800);
        st = await state(page);
        check('Счёт на чаевые не создался → сообщение, отзыв не отправлен, кнопка снова активна',
            st.alerts.length === 1 && channelPosts().length === 0 && st.main === 'Оплатить 100 ⭐️ и отправить' && await page.evaluate(() => Telegram.WebApp.MainButton.isActive), JSON.stringify(st));
        failInvoice = false;

        // Оплата чаевых → отзыв; двойное нажатие игнорируется
        await pressMain(page);
        await pressMain(page);
        await sleep(800);
        const invoices = await page.evaluate(() => window.invoices.length);
        check('Двойное нажатие — один счёт', invoices === 1, invoices);
        await page.evaluate(() => window.invoices[0].cb('paid'));
        await sleep(800);
        st = await state(page);
        const posts = channelPosts();
        check('Оплачено → отзыв в канале (5/5, анонимно), экран «Спасибо» с благодарностью за чаевые',
            posts.length === 1 && /\(5\/5\)/.test(posts[0].payload.text) && /Анонимный клиент/.test(posts[0].payload.text) &&
            st.thanks === 'flex' && st.main === null && /спасибо за чаевые/i.test(await page.$eval('#thanks-text', el => el.innerText)), JSON.stringify(st));
        await page.close();

        // Повторное открытие — «уже оставлен»
        page = await open(o1.id, U);
        st = await state(page);
        check('Повторное открытие → «Отзыв уже оставлен», кнопки нет', st.done === 'flex' && st.main === null, JSON.stringify(st));
        await page.close();

        // Без чаевых, английский
        page = await open(o2.id, { ...U, language_code: 'en' }, 'en');
        await page.click('.star[data-value="5"]');
        st = await state(page);
        check('en: «Excellent!» и «How your review will look»', st.label === 'Excellent!' && /How your review will look/i.test(await page.$eval('#preview', el => el.innerText)), st.label);
        await pressMain(page);
        await pressMain(page);
        await sleep(1000);
        st = await state(page);
        check('Без чаевых: двойное нажатие → один пост, экран «Thanks»', channelPosts().length === 2 && st.thanks === 'flex' && (await Order.findById(o2.id)).rating === 5, channelPosts().length);
        await page.close();

        check('Страница отзыва без ошибок в консоли', problems.length === 0, problems.join('\n'));
        await browser.close();
    }

    srv.close();
    await mongoose.disconnect();
    await mongo.stop();
    finish();
})().catch(e => { console.error('FATAL', e); process.exit(2); });
