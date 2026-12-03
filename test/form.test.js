// Форма заказа (Mini App) в браузере: очередь, загрузка/ошибка, черновик, подсказки ТЗ,
// до 3 референсов, защита от двойной отправки, экран «Заявка отправлена», галерея, доступность.
const path = require('path');
const os = require('os');
const fs = require('fs');
const { MongoMemoryServer } = require('mongodb-memory-server');
const { ROOT, createChecker, initData, tgHash, launchBrowser } = require('./helpers');
const P = (m) => require(path.join(ROOT, m));

process.env.BOT_TOKEN = '123456:TEST_TOKEN';
process.env.ADMIN_ID = '111';
process.env.WEBAPP_URL = 'https://example.test';
delete process.env.SIGHTENGINE_USER;

const { check, finish } = createChecker();
const ADMIN = 111;
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

const calls = [];
let fileSeq = 0;
const { Telegram } = require(path.join(ROOT, 'node_modules/telegraf'));
Telegram.prototype.callApi = async function (method, payload = {}) {
    calls.push({ method, payload });
    if (method === 'sendMediaGroup') {
        return payload.media.map((m, i) => ({ message_id: 100 + i, photo: [{ file_id: `ALBUM_${++fileSeq}` }] }));
    }
    if (method === 'sendPhoto') return { message_id: calls.length, photo: [{ file_id: `PHOTO_${++fileSeq}` }] };
    if (method === 'getFile') return { file_id: payload.file_id, file_path: `photos/${payload.file_id}.jpg` };
    if (['sendMessage', 'copyMessage'].includes(method)) return { message_id: calls.length };
    return true;
};
const to = (chatId, method) => calls.filter(c => (!method || c.method === method) && String(c.payload.chat_id) === String(chatId));

// Референсы в админке скачиваются по ссылке Telegram — подменяем
const axios = require(path.join(ROOT, 'node_modules/axios'));
axios.get = async (url) => ({ data: Buffer.from('IMG:' + url.split('/').pop()) });

// Тестовые картинки (PNG 2×2)
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAFklEQVR4nGP8z8DAwMDAxMDAwMDAAAANHQEDasKb6QAAAABJRU5ErkJggg==', 'base64');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'roni-form-'));
const pics = [1, 2, 3, 4].map(i => { const p = path.join(tmp, `ref${i}.png`); fs.writeFileSync(p, PNG); return p; });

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

    await Settings.create([{ key: 'max_slots', value: 3 }, { key: 'work_days', value: 9 }]);
    await Order.create({ userId: 1, username: 'a', status: 'accepted', priceUah: 100 });

    // ---------- API ----------
    let res = await fetch(base + '/api/prices');
    const prices = await res.json();
    check('/api/prices: очередь (свободно 2 из 3, 9 дней, до 3 картинок)',
        prices.queue && prices.queue.freeSlots === 2 && prices.queue.maxSlots === 3 && prices.queue.workDays === 9 && prices.queue.maxReferences === 3, JSON.stringify(prices.queue));

    const form = (userId, files) => {
        const fd = new FormData();
        for (const [k, v] of Object.entries({ format: 'Avatar', color: 'Sketch', characters: '1', background: 'None', description: 'x', isUrgent: 'false', initData: initData({ id: userId, first_name: 'U' }) })) fd.append(k, v);
        files.forEach((f, i) => fd.append('images', new Blob([PNG], { type: 'image/png' }), `r${i}.png`));
        return fd;
    };
    res = await fetch(base + '/api/order', { method: 'POST', body: form(701, [1, 2, 3, 4]), headers: { 'X-Forwarded-For': '10.7.0.1' } });
    check('4 картинки → 400 с понятным текстом, заказ не создан', res.status === 400 && /не больше 3/.test(await res.text()) && !(await Order.exists({ userId: 701 })));
    const badType = new FormData();
    for (const [k, v] of Object.entries({ format: 'Avatar', color: 'Sketch', characters: '1', background: 'None', description: '', isUrgent: 'false', initData: initData({ id: 702 }) })) badType.append(k, v);
    badType.append('images', new Blob(['hi'], { type: 'text/plain' }), 'a.txt');
    res = await fetch(base + '/api/order', { method: 'POST', body: badType, headers: { 'X-Forwarded-For': '10.7.0.2' } });
    check('Не картинка → 400, а не 500', res.status === 400, res.status);

    // ---------- Браузер ----------
    const browser = await launchBrowser();
    if (!browser) {
        console.log('⚠️ Chrome не найден — браузерные проверки формы пропущены');
    } else {
        const problems = [];
        let failPrices = false;
        const open = async (user, { keepStorage = false } = {}) => {
            const page = await browser.newPage();
            await page.setRequestInterception(true);
            page.on('request', r => (failPrices && r.url().endsWith('/api/prices') ? r.respond({ status: 500, body: 'down' }) : r.continue()));
            page.on('pageerror', e => problems.push('pageerror: ' + e.message));
            page.on('console', m => { if (/Uncaught|TypeError|ReferenceError|Content Security Policy/i.test(m.text())) problems.push(m.text()); });
            page.on('dialog', d => { problems.push('dialog: ' + d.message()); d.dismiss(); });
            await page.goto(base + '/index.html' + tgHash(user), { waitUntil: 'load' });
            if (!keepStorage) { await page.evaluate(() => localStorage.clear()); await page.reload({ waitUntil: 'load' }); }
            await sleep(1800);
            return page;
        };
        const U = { id: 710, first_name: 'Form', language_code: 'ru' };

        // Ошибка загрузки и «Повторить»
        failPrices = true;
        let page = await open(U);
        let st = await page.evaluate(() => ({
            error: getComputedStyle(document.getElementById('error-screen')).display,
            text: document.getElementById('error-screen').innerText,
            main: Telegram.WebApp.MainButton.isVisible
        }));
        check('Прайс не загрузился → экран ошибки, кнопка отправки скрыта', st.error === 'flex' && /Не удалось загрузить/.test(st.text) && !st.main, JSON.stringify(st));
        failPrices = false;
        await page.click('#retry-btn');
        await sleep(1200);
        st = await page.evaluate(() => ({
            error: getComputedStyle(document.getElementById('error-screen')).display,
            loading: document.getElementById('price-container').classList.contains('is-loading'),
            price: document.getElementById('price-uah').innerText,
            main: Telegram.WebApp.MainButton.text
        }));
        check('«Повторить» → форма с ценой, плейсхолдеры убраны', st.error === 'none' && !st.loading && st.price === '250' && /Отправить заявку • 250 UAH/.test(st.main), JSON.stringify(st));
        problems.length = 0; // ошибки 500 от прайса здесь ожидаемы
        await page.close();

        // Очередь, подсказки, черновик
        page = await open(U);
        st = await page.evaluate(() => ({ q: document.getElementById('queue-card').innerText.replace(/\s+/g, ' '), full: document.getElementById('queue-card').classList.contains('full') }));
        check('Очередь: «Свободно мест: 2 из 3 · Готовность ≈ 9 дн.»', /Свободно мест: 2 из 3/.test(st.q) && /9 дн/.test(st.q) && !st.full, st.q);
        st = await page.evaluate(() => ({
            prices: [...document.querySelectorAll('.card-option .opt-price')].map(e => e.innerText).join(' '),
            from: [...document.querySelectorAll('.portfolio-item b')].map(e => e.innerText).join(' '),
            sticky: document.getElementById('sticky-sum').innerText,
            stickyShown: !document.getElementById('sticky-total').classList.contains('hidden')
        }));
        check('Цены на опциях из прайса: формат, +надбавки, ×множители', st.prices === '250 ₴ 150 ₴ 100 ₴ +0 ₴ +50 ₴ +150 ₴ ×1 ×1.9 ×2.9 +0 ₴ +50 ₴', st.prices);
        check('Портфолио: «от N ₴» = самый дешёвый формат + стиль', st.from === 'от 250 ₴ от 150 ₴ от 100 ₴', st.from);
        check('Плашка с итогом видна вверху страницы и показывает сумму', st.stickyShown && st.sticky === '250 ₴', JSON.stringify(st));
        await page.evaluate(() => document.getElementById('price-container').scrollIntoView({ block: 'center' }));
        await sleep(500);
        check('Когда чек на экране — плашка прячется', await page.evaluate(() => document.getElementById('sticky-total').classList.contains('hidden')));
        await page.evaluate(() => window.scrollTo(0, 0));
        await sleep(300);

        await page.click('.card-group[data-category="format"] .card-option[data-value="Avatar"]');
        await page.click('.chip[data-chip="web_chip_pose"]');
        await page.keyboard.type('сидит на облаке');
        await page.click('.chip[data-chip="web_chip_mood"]');
        await page.keyboard.type('радость');
        st = await page.evaluate(() => ({
            desc: document.getElementById('description').value,
            counter: document.getElementById('desc-counter').innerText,
            used: [...document.querySelectorAll('.chip.used')].map(c => c.dataset.chip)
        }));
        check('Подсказки вставляют «Поза: …», «Эмоция: …» с новой строки', st.desc === 'Поза: сидит на облаке\nЭмоция: радость', JSON.stringify(st.desc));
        check('Счётчик символов и отметка использованных подсказок', st.counter === `${st.desc.length} / 2000` && st.used.join() === 'web_chip_pose,web_chip_mood', JSON.stringify(st));
        await sleep(600); // черновик пишется с задержкой
        await page.reload({ waitUntil: 'load' });
        await sleep(1800);
        st = await page.evaluate(() => ({
            format: document.querySelector('.card-group[data-category="format"] .card-option.active').dataset.value,
            desc: document.getElementById('description').value,
            toast: document.getElementById('draft-toast').classList.contains('show'),
            price: document.getElementById('price-uah').innerText
        }));
        check('Черновик восстановлен после перезапуска: формат, ТЗ, цена, плашка', st.format === 'Avatar' && st.desc.startsWith('Поза:') && st.toast && st.price === '100', JSON.stringify(st));
        await page.click('#draft-clear');
        await sleep(300);
        st = await page.evaluate(() => ({
            format: document.querySelector('.card-group[data-category="format"] .card-option.active').dataset.value,
            desc: document.getElementById('description').value, saved: localStorage.getItem('order_draft_v1')
        }));
        check('«Очистить» сбрасывает форму и черновик', st.format === 'Full body' && st.desc === '' && st.saved === null, JSON.stringify(st));

        // Доступность: радио-кнопки и клавиатура
        await page.focus('.card-group[data-category="color"] .card-option.active');
        await page.keyboard.press('ArrowRight');
        st = await page.evaluate(() => [...document.querySelectorAll('.card-group[data-category="color"] .card-option')].map(c => `${c.getAttribute('role')}:${c.getAttribute('aria-checked')}:${c.tabIndex}`));
        check('Опции — радио-кнопки, стрелка выбирает следующую', st.join() === 'radio:false:-1,radio:true:0,radio:false:-1', st.join());

        // Галерея портфолио
        await page.click('.portfolio-item img');
        await sleep(200);
        st = await page.evaluate(() => ({ show: document.getElementById('image-modal').classList.contains('show'), n: document.getElementById('gallery-counter').innerText, back: Telegram.WebApp.BackButton.isVisible }));
        check('Портфолио открывается галереей «1 / 3» с кнопкой «Назад» Telegram', st.show && st.n === '1 / 3' && st.back, JSON.stringify(st));
        await page.keyboard.press('ArrowRight');
        await sleep(400);
        const src2 = await page.evaluate(() => [document.getElementById('gallery-counter').innerText, document.getElementById('modal-img').src.includes('Psrx6X7D')]);
        check('Листается: «2 / 3», вторая работа', src2[0] === '2 / 3' && src2[1], src2.join());
        await page.keyboard.press('Escape');
        st = await page.evaluate(() => ({ show: document.getElementById('image-modal').classList.contains('show'), back: Telegram.WebApp.BackButton.isVisible }));
        check('Esc закрывает галерею и прячет «Назад»', !st.show && !st.back, JSON.stringify(st));

        // Портфолио на компьютере (у puppeteer мышь): стрелки и перетаскивание
        const pf = () => page.evaluate(() => {
            const s = document.querySelector('.portfolio-slider');
            return { left: Math.round(s.scrollLeft), prev: document.querySelector('.portfolio-arrow.prev').disabled, next: document.querySelector('.portfolio-arrow.next').disabled,
                shown: getComputedStyle(document.querySelector('.portfolio-arrow.next')).display };
        });
        await page.evaluate(() => document.querySelector('.portfolio-slider').scrollIntoView({ block: 'center' }));
        // Headless Chrome без мыши (например, в контейнере) не проходит медиазапрос (hover: hover) and (pointer: fine),
        // а эмулировать его нельзя. Тогда показываем стрелки стилем — проверяем их логику, а не медиазапрос.
        if (!(await page.evaluate(() => matchMedia('(hover: hover) and (pointer: fine)').matches))) {
            await page.addStyleTag({ content: '.portfolio-arrow { display: flex !important; }' });
        }
        st = await pf();
        check('ПК: стрелки видны, «назад» в начале выключена', st.shown === 'flex' && st.prev && !st.next, JSON.stringify(st));
        await page.click('.portfolio-arrow.next');
        await sleep(700);
        const afterArrow = await pf();
        check('ПК: стрелка «вперёд» листает ленту', afterArrow.left > 100 && !afterArrow.prev, JSON.stringify(afterArrow));
        await page.click('.portfolio-arrow.prev');
        await sleep(700);
        const box = await page.$eval('.portfolio-item img', el => { const r = el.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; });
        await page.mouse.move(box.x, box.y);
        await page.mouse.down();
        for (let i = 1; i <= 15; i++) await page.mouse.move(box.x - i * 20, box.y);
        await page.mouse.up();
        await sleep(700);
        st = await pf();
        const opened = await page.evaluate(() => document.getElementById('image-modal').classList.contains('show'));
        check('ПК: ленту можно тянуть мышью, галерея при этом не открывается', st.left > 100 && !opened, JSON.stringify({ ...st, opened }));
        await page.evaluate(() => document.querySelector('.portfolio-slider').scrollTo({ left: 0 }));
        await sleep(300);
        await page.click('.portfolio-item img');
        await sleep(200);
        check('ПК: обычный клик по работе всё так же открывает галерею', await page.evaluate(() => document.getElementById('image-modal').classList.contains('show')));
        await page.keyboard.press('Escape');
        await page.evaluate(() => window.scrollTo(0, 0));

        // Референсы
        await page.evaluate(() => { window.alerts = []; Telegram.WebApp.showAlert = (m) => window.alerts.push(m); });
        const input = await page.$('#image');
        await input.uploadFile(pics[0], pics[1], pics[2], pics[3]);
        await sleep(800);
        st = await page.evaluate(() => ({
            thumbs: document.querySelectorAll('.ref-thumb').length,
            addHidden: getComputedStyle(document.getElementById('ref-add')).display === 'none',
            alerts: window.alerts
        }));
        check('4 картинки → прикреплены 3, предупреждение, кнопка «Добавить» скрыта', st.thumbs === 3 && st.addHidden && st.alerts.length === 1 && /не больше 3/.test(st.alerts[0]), JSON.stringify(st));
        await page.click('.ref-thumb:nth-child(2) .ref-remove');
        st = await page.evaluate(() => ({ thumbs: document.querySelectorAll('.ref-thumb').length, addHidden: getComputedStyle(document.getElementById('ref-add')).display === 'none' }));
        check('Картинку можно удалить, «Добавить» снова видна', st.thumbs === 2 && !st.addHidden, JSON.stringify(st));

        // Двойное нажатие → одна заявка; экран успеха
        await page.type('#description', 'двойное нажатие');
        calls.length = 0;
        await page.evaluate(() => { submitOrder(); submitOrder(); });
        await sleep(1500);
        const orders = await Order.find({ userId: 710 });
        check('Двойное нажатие — ровно одна заявка', orders.length === 1, orders.length);
        const o = orders[0];
        check('Обе картинки дошли: альбомом в хранилище, художнице — короткое «Новый заказ» с «Открыть в админке»',
            o && o.referenceFileIds?.length === 2 && o.referenceFileId === o.referenceFileIds[0] &&
            to(ADMIN, 'sendMediaGroup').length === 1 && to(ADMIN, 'sendMediaGroup')[0].payload.media.length === 2 &&
            to(ADMIN, 'sendMessage').some(c => /Новый заказ/.test(c.payload.text) && /Референсов: 2/.test(c.payload.text) && JSON.stringify(c.payload.reply_markup).includes(`admin.html?order=${o.id}`)),
            JSON.stringify(o?.referenceFileIds));
        st = await page.evaluate(() => ({
            success: getComputedStyle(document.getElementById('success-screen')).display,
            order: document.getElementById('success-order').innerText,
            main: Telegram.WebApp.MainButton.isVisible,
            closeBtn: document.getElementById('success-close').innerText,
            saved: localStorage.getItem('order_draft_v1')
        }));
        check('Экран «Заявка отправлена» с номером заказа, кнопка «Закрыть», черновик удалён',
            st.success === 'flex' && st.order === `Заказ #${o.id.slice(-6)}` && !st.main && st.closeBtn === 'Закрыть' && st.saved === null, JSON.stringify(st));
        await page.close();

        // Референсы в админке — по номеру
        const adminRef = (index) => fetch(base + '/api/admin/order/reference', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ orderId: o.id, index, initData: initData({ id: ADMIN }) }) });
        const r1 = await adminRef(1);
        check('Админка: второй референс отдаётся по index=1', r1.status === 200 && (await r1.text()) === 'IMG:' + o.referenceFileIds[1] + '.jpg');
        check('Админка: index вне диапазона → 404', (await adminRef(2)).status === 404 && (await adminRef(-1)).status === 404);
        const dash = await (await fetch(base + '/api/admin/dashboard', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ initData: initData({ id: ADMIN }) }) })).json();
        check('Админка: в списке заказов referenceCount = 2', dash.orders.find(x => x._id === o.id)?.referenceCount === 2);

        // Очередь заполнена → лист ожидания, срочный — вне очереди
        await Order.create([{ userId: 2, username: 'b', status: 'accepted', priceUah: 1 }, { userId: 3, username: 'c', status: 'awaiting_payment', priceUah: 1 }]);
        page = await open({ id: 711, first_name: 'Q', language_code: 'en' });
        st = await page.evaluate(() => ({ q: document.getElementById('queue-card').innerText.replace(/\s+/g, ' '), full: document.getElementById('queue-card').classList.contains('full') }));
        check('Мест нет → «All slots are taken» + лист ожидания (en)', /All slots are taken/.test(st.q) && /waitlist/.test(st.q) && st.full, st.q);
        await page.click('.switch .slider');
        st = await page.evaluate(() => ({ q: document.getElementById('queue-card').innerText.replace(/\s+/g, ' '), full: document.getElementById('queue-card').classList.contains('full') }));
        check('Срочный при полной очереди → «skip the queue»', /skip the queue/.test(st.q) && !st.full, st.q);
        await page.close();

        check('Форма без ошибок в консоли', problems.length === 0, problems.join('\n'));
        await browser.close();
    }

    fs.rmSync(tmp, { recursive: true, force: true });
    srv.close();
    await mongoose.disconnect();
    await mongo.stop();
    finish();
})().catch(e => { console.error('FATAL', e); process.exit(2); });
