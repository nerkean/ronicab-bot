// Открывает Mini App страницы в настоящем Chrome под CSP и ловит блокировки/ошибки.
const path = require('path');
const crypto = require('crypto');
const { launchBrowser } = require('./helpers');
const { MongoMemoryServer } = require('mongodb-memory-server');

const { ROOT } = require('./helpers');
const P = (m) => require(path.join(ROOT, m));
process.env.BOT_TOKEN = '123456:TEST_TOKEN';
process.env.ADMIN_ID = '111';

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
    const mongo = await MongoMemoryServer.create();
    const mongoose = require(path.join(ROOT, 'node_modules/mongoose'));
    await mongoose.connect(mongo.getUri());
    const Order = P('src/models/Order');
    const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
    const legacy = await Order.create({ userId: 5, username: '<img src=x onerror=alert(1)>', format: 'Avatar', color: 'Sketch', status: 'completed', priceUah: 100, imageBase64: 'data:image/png;base64,' + png });

    const { Telegram } = require(path.join(ROOT, 'node_modules/telegraf'));
    Telegram.prototype.callApi = async () => ({ message_id: 1 });
    const app = P('src/server')(P('src/bot'));
    const srv = app.listen(0);
    const base = `http://127.0.0.1:${srv.address().port}`;

    const browser = await launchBrowser();
    if (browser) {

    async function openPage(url) {
        const page = await browser.newPage();
        const problems = [];
        page.on('console', m => { const t = m.text(); if (/Content Security Policy|Refused to|integrity|Uncaught|SyntaxError|TypeError|ReferenceError/i.test(t)) problems.push(t); });
        page.on('pageerror', e => problems.push('pageerror: ' + e.message));
        page.on('requestfailed', r => problems.push(`requestfailed: ${r.url().slice(0, 90)} ${r.failure()?.errorText}`));
        page.on('dialog', d => { problems.push('dialog: ' + d.message()); d.dismiss(); });
        const pending = new Set();
        page.on('request', r => pending.add(r)); page.on('requestfinished', r => pending.delete(r)); page.on('requestfailed', r => pending.delete(r));
        let resp;
        try { resp = await page.goto(url, { waitUntil: 'load', timeout: 20000 }); }
        catch (e) { console.log('   TIMEOUT', url.slice(0, 60), 'pending:', [...pending].map(r => r.url().slice(0, 80)), problems); throw e; }
        await new Promise(r => setTimeout(r, 2500));
        return { page, problems, resp };
    }
    const fmt = (arr) => arr.join('\n       ');

    // Заголовки
    const h = (await fetch(base + '/index.html')).headers;
    check('CSP-заголовок отдаётся, frame-ancestors пускает Telegram Web', /frame-ancestors[^;]*web\.telegram\.org/.test(h.get('content-security-policy') || ''));
    check('X-Frame-Options не мешает Telegram Web', !h.get('x-frame-options'));
    check('CORS-заголовков нет', !h.get('access-control-allow-origin'));

    // Форма заказа
    let { page, problems } = await openPage(base + '/index.html' + tgHash({ id: 5, language_code: 'ru' }));
    const formState = await page.evaluate(() => ({
        price: document.getElementById('price-uah').innerText,
        fa: getComputedStyle(document.querySelector('.fa-solid'), '::before').content,
        font: document.fonts.check('16px Inter'),
        urgentDesc: document.querySelector('[data-i18n="web_urgent_desc"]').innerText
    }));
    check('index.html: без нарушений CSP и ошибок', problems.length === 0, fmt(problems));
    check('index.html: цена посчитана по прайсу с сервера (250 ₴)', formState.price === '250', formState.price);
    check('index.html: иконки Font Awesome загрузились (SRI ок)', formState.fa && formState.fa !== 'none' && formState.fa !== 'normal', formState.fa);
    check('index.html: процент срочности подставлен из прайса', /\+50%/.test(formState.urgentDesc) && !formState.urgentDesc.includes('{'), formState.urgentDesc);
    await page.close();

    // Отзыв
    ({ page, problems } = await openPage(base + `/review.html?orderId=${legacy.id}&lang=ru` + tgHash({ id: 5 })));
    check('review.html: без нарушений CSP и ошибок', problems.length === 0, fmt(problems));
    await page.close();

    // Политика конфиденциальности
    ({ page, problems } = await openPage(base + '/privacy-policy'));
    check('privacy-policy: без нарушений CSP и ошибок', problems.length === 0, fmt(problems));
    await page.close();

    // Админка
    ({ page, problems } = await openPage(base + '/admin.html' + tgHash({ id: 111 })));
    const cards = await page.$$eval('.order-card', els => els.length);
    check('admin.html: заказы загрузились', cards >= 1, `cards=${cards}`);
    check('admin.html: XSS в нике не выполняется (экранирован)', await page.evaluate(() => !document.querySelector('.order-card img')));
    await page.evaluate(() => switchTab('statistics', 'Аналитика', document.querySelectorAll('.nav-item')[1]));
    await new Promise(r => setTimeout(r, 1500));
    check('admin.html: Chart.js 4.6.2 загрузился и нарисовал графики', await page.evaluate(() => typeof Chart !== 'undefined' && Chart.version === '4.6.2' && !!revChartInstance));
    await page.evaluate(() => switchTab('settings', 'Настройки', document.querySelectorAll('.nav-item')[4]));
    await new Promise(r => setTimeout(r, 1000));
    check('admin.html: настройки отрисовались', await page.$$eval('#settings-sections input', els => els.length) > 10);
    await page.evaluate(id => openSheet(id), legacy.id);
    await new Promise(r => setTimeout(r, 1500));
    const refImg = await page.evaluate(() => { const i = document.querySelector('#sheet-content img.sheet-img'); return i ? { src: i.src.slice(0, 5), ok: i.complete && i.naturalWidth > 0 } : null; });
    check('admin.html: референс отрисовался через blob: (img-src blob разрешён)', refImg && refImg.src === 'blob:' && refImg.ok, JSON.stringify(refImg));
    check('admin.html: без нарушений CSP и ошибок', problems.length === 0, fmt(problems));
    await page.close();

    await browser.close();
    }
    srv.close();
    await mongoose.disconnect(); await mongo.stop();
    console.log(`\n${pass} passed, ${fail} failed`);
    process.exit(fail ? 1 : 0);
})().catch(e => { console.error('FATAL', e); process.exit(2); });
