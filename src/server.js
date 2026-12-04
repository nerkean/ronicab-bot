const express = require('express');
const axios = require('axios');
const FormData = require('form-data');
const path = require('path');

// Страницы Mini App (public/ лежит в корне проекта, рядом с src/)
const PUBLIC_DIR = path.join(__dirname, '..', 'public');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const crypto = require('crypto');
const multer = require('multer');
const mongoose = require('mongoose');

const {
    calculateOrderPrice, isValidOrderOptions, getPublicPrices, getEditablePrices, normalizePriceUpdates, updatePriceConfig
} = require('./services/priceService');
const { getSettings, getSetting, normalizeSettings, updateSettings } = require('./services/settingsService');
const { notifyWaitlistMovement, declineUnpaidOrdersOf, countActiveOrders, ACTIVE_STATUSES } = require('./services/queueService');
const { shortId, CHAT_STATUSES } = require('./services/chatService');
const { notifyAdminAboutOrderEvent, storeImages } = require('./services/adminNotifyService');
const actions = require('./services/orderActionsService');
const { getUserT, escapeHtml, normalizeLang } = require('./i18n');
const { isCommissionsOpen, subscribeToOpening, notifyOpenSubscribers } = require('./services/commissionsService');
const { reportError } = require('./services/alertService');
const { computeMetrics, buildOrdersCsv } = require('./services/analyticsService');
const { updateUsdtRate } = require('./services/ratesService');
const { getVacation } = require('./services/vacationService');
const { kyivNow } = require('./services/digestService');
const Order = require('./models/Order');
const BannedUser = require('./models/BannedUser');
const User = require('./models/User');

const upload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 10 * 1024 * 1024 },
    fileFilter: (req, file, cb) => {
        const allowedTypes = ['image/jpeg', 'image/png', 'image/webp'];
        if (allowedTypes.includes(file.mimetype)) {
            cb(null, true);
        } else {
            cb(new Error('Недопустимый формат файла. Загружайте только изображения.'), false);
        }
    }
});

// Сколько живёт initData Mini App. Дольше — считаем перехваченным/устаревшим.
const INIT_DATA_MAX_AGE_SEC = 24 * 60 * 60;
const MAX_REFERENCES = 3;

// Картинки формы заказа: поле images (до 3) и старое поле image (одна) — для старых версий формы.
// Ошибки multer (размер, формат, лишние файлы) превращаем в понятный ответ 400 вместо 500.
const uploadReferences = (req, res, next) => upload.fields([{ name: 'image', maxCount: 1 }, { name: 'images', maxCount: MAX_REFERENCES }])(req, res, (err) => {
    if (!err) return next();
    if (err.code === 'LIMIT_FILE_SIZE') return res.status(400).send('Файл больше 10 МБ');
    if (err.code === 'LIMIT_UNEXPECTED_FILE') return res.status(400).send(`Можно прикрепить не больше ${MAX_REFERENCES} картинок`);
    return res.status(400).send(err.message);
});
const MAX_DESCRIPTION_LENGTH = 2000;
const MAX_REVIEW_LENGTH = 1000;
const MAX_TIP_STARS = 10000;
const BROADCAST_DELAY_MS = 50; // ~20 сообщений/сек, ниже лимита Telegram (30/сек)

function verifyTelegramWebAppData(telegramInitData, botToken) {
    if (!telegramInitData || typeof telegramInitData !== 'string') return false;

    const urlParams = new URLSearchParams(telegramInitData);
    const hash = urlParams.get('hash');
    if (!hash || !/^[0-9a-f]{64}$/.test(hash)) return false;
    urlParams.delete('hash');

    const keys = Array.from(urlParams.keys()).sort();
    const dataCheckString = keys.map(key => `${key}=${urlParams.get(key)}`).join('\n');

    const secretKey = crypto.createHmac('sha256', 'WebAppData').update(botToken).digest();
    const calculatedHash = crypto.createHmac('sha256', secretKey).update(dataCheckString).digest();

    if (!crypto.timingSafeEqual(calculatedHash, Buffer.from(hash, 'hex'))) return false;

    const authDate = parseInt(urlParams.get('auth_date'), 10);
    if (!authDate || Date.now() / 1000 - authDate > INIT_DATA_MAX_AGE_SEC) return false;

    return true;
}

function getUserFromInitData(initData) {
    try {
        const urlParams = new URLSearchParams(initData);
        return JSON.parse(urlParams.get('user'));
    } catch (e) { return null; }
}

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

module.exports = function createServer(bot) {
    const app = express();

    app.set('trust proxy', 1);
    // CSP для Mini App. Скрипты на страницах inline (и onclick=…), поэтому 'unsafe-inline' нужен,
    // но политика всё равно режет главное при XSS: загрузку чужих скриптов и отправку данных
    // на сторонние адреса (connect-src / img-src / form-action).
    // Новый внешний ресурс на странице — добавь его домен сюда, иначе браузер его заблокирует.
    app.use(helmet({
        contentSecurityPolicy: {
            useDefaults: false,
            directives: {
                defaultSrc: ["'self'"],
                scriptSrc: ["'self'", "'unsafe-inline'", 'https://telegram.org', 'https://cdn.jsdelivr.net'],
                scriptSrcAttr: ["'unsafe-inline'"],
                styleSrc: ["'self'", "'unsafe-inline'", 'https://fonts.googleapis.com', 'https://cdnjs.cloudflare.com'],
                fontSrc: ["'self'", 'data:', 'https://fonts.gstatic.com', 'https://cdnjs.cloudflare.com'],
                imgSrc: ["'self'", 'data:', 'blob:', 'https://i.ibb.co'],
                connectSrc: ["'self'"],
                objectSrc: ["'none'"],
                baseUri: ["'self'"],
                formAction: ["'self'"],
                // Telegram Web (браузерная версия) открывает Mini App в iframe
                frameAncestors: ["'self'", 'https://web.telegram.org', 'https://webk.telegram.org', 'https://webz.telegram.org']
            }
        },
        // X-Frame-Options: SAMEORIGIN (дефолт helmet) не дал бы открыть Mini App в Telegram Web —
        // встраивание регулирует frame-ancestors выше
        frameguard: false
    }));
    // CORS не подключаем: Mini App и API живут на одном домене, чужим сайтам доступ к API не нужен
    app.use(express.static(PUBLIC_DIR));
    app.use(express.json({ limit: '10mb' }));

    const orderLimiter = rateLimit({ windowMs: 15 * 60 * 1000, max: 3, message: 'Слишком много попыток.' });
    const reviewLimiter = rateLimit({ windowMs: 15 * 60 * 1000, max: 5, message: 'Слишком много попыток.' });
    const notifyLimiter = rateLimit({ windowMs: 15 * 60 * 1000, max: 10, message: 'Слишком много попыток.' });
    // Проверка «отзыв уже оставлен» при каждом открытии страницы — свой лимит, чтобы не съедать попытки отправки
    const statusLimiter = rateLimit({ windowMs: 15 * 60 * 1000, max: 30, message: 'Слишком много попыток.' });

    // Для аптайм-монитора (UptimeRobot и т.п.): 200 — всё в порядке, 503 — нет связи с базой
    app.get('/healthz', (req, res) => {
        const dbOk = mongoose.connection.readyState === 1;
        res.status(dbOk ? 200 : 503).json({ status: dbOk ? 'ok' : 'db_unavailable', uptime: Math.round(process.uptime()) });
    });

    // Отзывы для формы заказа (галерея «Что говорят клиенты»): свежие с оценкой от 4 и текстом.
    // Имя — только если клиент сам не скрыл его (у старых отзывов это неизвестно — имя не показываем)
    const REVIEWS_IN_FORM = 6;
    app.get('/api/reviews', async (req, res) => {
        try {
            res.set('Cache-Control', 'public, max-age=300');
            const orders = await Order.find({ status: 'completed', rating: { $gte: 4 }, reviewText: { $nin: ['', null] } })
                .sort({ createdAt: -1 }).limit(REVIEWS_IN_FORM).select('rating reviewText reviewAnonymous username format').lean();
            res.json({ reviews: orders.map(o => ({
                rating: o.rating,
                text: o.reviewText.length > 280 ? o.reviewText.slice(0, 279) + '…' : o.reviewText,
                name: o.reviewAnonymous === false && o.username ? o.username : null,
                format: o.format || null
            })) });
        } catch (error) {
            reportError('API /api/reviews', error);
            res.status(500).json({ reviews: [] });
        }
    });

    // Ошибки JavaScript со страниц Mini App (public/error-report.js) → алерт художнице.
    // Только с подписанным initData (иначе любой мог бы слать художнице «алерты»), свой лимит в час,
    // чтобы ошибки страниц не вытеснили алерты о сбоях самого бота.
    const CLIENT_ERROR_PAGES = ['/', '/index.html', '/review.html', '/admin.html'];
    const CLIENT_ERRORS_PER_HOUR = 5;
    const clientErrorLimiter = rateLimit({ windowMs: 15 * 60 * 1000, max: 10, message: 'Слишком много попыток.' });
    let clientErrorWindow = 0, clientErrorCount = 0;
    app.post('/api/client-error', clientErrorLimiter, (req, res) => {
        const { page, message, source, initData } = req.body || {};
        if (!verifyTelegramWebAppData(initData, process.env.BOT_TOKEN)) return res.sendStatus(403);
        if (!CLIENT_ERROR_PAGES.includes(page) || typeof message !== 'string' || !message.trim()) return res.sendStatus(400);
        const now = Date.now();
        if (now - clientErrorWindow > 60 * 60 * 1000) { clientErrorWindow = now; clientErrorCount = 0; }
        if (clientErrorCount >= CLIENT_ERRORS_PER_HOUR) return res.sendStatus(204);
        clientErrorCount++;
        const user = getUserFromInitData(initData);
        const where = typeof source === 'string' && source ? ` (${source.slice(0, 200)})` : '';
        reportError(`Mini App ${page === '/' ? '/index.html' : page}`, new Error(`${message.slice(0, 300)}${where} · клиент ${user?.id ?? '?'}`));
        res.sendStatus(204);
    });

    app.get('/privacy-policy', (req, res) => res.sendFile(path.join(PUBLIC_DIR, 'privacy-policy.html')));
    app.get('/api/locales/:lang', (req, res) => {
        const lang = normalizeLang(req.params.lang);
        res.sendFile(path.join(__dirname, '..', 'locales', `${lang}.json`));
    });

    // Прайс для формы заказа: форма показывает цену по тем же числам, по которым считает сервер
    app.get('/api/prices', async (req, res) => {
        try {
            res.set('Cache-Control', 'no-cache');
            const [prices, commissionsOpen, maxSlots, workDays, active, vacation] = await Promise.all([
                getPublicPrices(), isCommissionsOpen(), getSetting('max_slots'), getSetting('work_days'), countActiveOrders(), getVacation()
            ]);
            // Очередь для формы: сколько мест свободно и примерный срок после оплаты
            const queue = { maxSlots, freeSlots: Math.max(maxSlots - active, 0), workDays, maxReferences: MAX_REFERENCES };
            res.json({ ...prices, commissionsOpen, queue, vacation });
        } catch (error) {
            console.error('[API /api/prices] ОШИБКА:', error);
            res.status(500).json({ error: 'Внутренняя ошибка сервера' });
        }
    });

    // NSFW-проверка референса через Sightengine: 'safe' | 'unsafe' | 'unchecked' (ключи не заданы или сервис недоступен)
    async function checkReferenceSafety(imageBuffer) {
        if (!process.env.SIGHTENGINE_USER || !process.env.SIGHTENGINE_SECRET) return 'unchecked';

        const form = new FormData();
        form.append('media', imageBuffer, { filename: 'reference.jpg' });
        form.append('models', 'nudity,gore');
        form.append('api_user', process.env.SIGHTENGINE_USER);
        form.append('api_secret', process.env.SIGHTENGINE_SECRET);

        try {
            const response = await axios.post('https://api.sightengine.com/1.0/check.json', form, { headers: form.getHeaders(), timeout: 15000 });
            if (response.data.status !== 'success') {
                console.error('⚠️ [Sightengine API] Проверка не выполнена:', response.data.error || response.data);
                return 'unchecked';
            }
            return (response.data.nudity.safe < 0.5 || response.data.gore.prob > 0.5) ? 'unsafe' : 'safe';
        } catch (err) {
            console.error('⚠️ [Sightengine API] Ошибка проверки фото:', err.response ? err.response.data : err.message);
            return 'unchecked';
        }
    }

    // «Уведомить, когда коммишки откроются» — кнопка в форме заказа в режиме «закрыто»
    app.post('/api/notify-open', notifyLimiter, async (req, res) => {
        try {
            const { initData } = req.body;
            if (!verifyTelegramWebAppData(initData, process.env.BOT_TOKEN)) return res.status(403).send('Невалидная подпись Telegram');
            const user = getUserFromInitData(initData);
            if (!user) return res.status(400).send('Ошибка пользователя');
            if (await BannedUser.exists({ userId: user.id })) return res.status(403).send('Forbidden');
            await subscribeToOpening(user.id);
            res.json({ success: true });
        } catch (error) {
            reportError('API /api/notify-open', error);
            res.status(500).send('Внутренняя ошибка сервера');
        }
    });

    // «📅 Нужно к 15 декабря» + предупреждение, если это раньше обычного срока работы
    async function neededByLine(order) {
        const [y, m, d] = order.neededBy.split('-').map(Number);
        const date = new Date(Date.UTC(y, m - 1, d));
        const human = date.toLocaleDateString('ru-RU', { day: 'numeric', month: 'long', timeZone: 'UTC' });
        const daysLeft = Math.round((date - Date.parse(kyivNow().date)) / 864e5);
        const workDays = await getSetting('work_days');
        return `📅 Нужно к <b>${human}</b>` + (daysLeft < workDays ? ` · ⚠️ это через ${daysLeft} дн., обычный срок - ${workDays}` : '');
    }

    // Уведомление админу о новом заказе. Возвращает file_id референсов (пустой массив, если их нет).
    // Новый заказ: референсы уходят в хранилище (file_id → заказ), художнице — коротко + «Открыть в админке»
    async function notifyAdminAboutOrder(order, imageBuffers, referenceUnchecked = false) {
        const fileIds = await storeImages(bot.telegram, imageBuffers, `🖼 Референсы · #${shortId(order)} · ${order.username}`);
        const refs = imageBuffers.length ? `🖼 Референсов: ${imageBuffers.length}` : '';
        // Постоянный клиент и заметка художницы о нём — сразу в уведомлении
        const [doneBefore, client] = await Promise.all([
            Order.countDocuments({ userId: order.userId, status: 'completed' }),
            User.findOne({ userId: order.userId }).select('adminNote').lean()
        ]);
        const note = client?.adminNote ? `📝 ${escapeHtml(client.adminNote.length > 120 ? client.adminNote.slice(0, 120) + '…' : client.adminNote)}` : '';
        await notifyAdminAboutOrderEvent(bot.telegram, order, '🆕 <b>Новый заказ</b>', [
            `💰 <b>${order.priceUah} ₴</b>${order.isUrgent ? ' · 🚨 <b>срочный</b>' : ''}${refs ? ' · ' + refs : ''}`,
            order.neededBy ? await neededByLine(order) : '',
            doneBefore ? `💜 Постоянный клиент: уже ${doneBefore} ${doneBefore === 1 ? 'заказ' : 'заказа(ов)'}` : '',
            note,
            referenceUnchecked ? '⚠️ <i>Референс не проверен NSFW-фильтром (сервис недоступен) - открывай осторожно</i>' : ''
        ]);
        return fileIds;
    }

    // Клиенты, чья заявка сейчас создаётся. Проверка «нет ли активной заявки» и создание заказа
    // разнесены во времени (NSFW-фильтр, отправка художнице), поэтому два одновременных запроса
    // иначе создали бы две заявки. Инстанс один (pm2), так что блокировки в памяти достаточно.
    const ordersInProgress = new Set();

    app.post('/api/order', orderLimiter, uploadReferences, async (req, res) => {
        let lockedUserId = null;
        try {
            const { format, color, characters, background, description, initData } = req.body;
            const isUrgent = req.body.isUrgent === 'true';

            if (!verifyTelegramWebAppData(initData, process.env.BOT_TOKEN)) {
                return res.status(403).send('Невалидная подпись Telegram');
            }

            const user = getUserFromInitData(initData);
            if (!user) return res.status(400).send('Ошибка пользователя');
            const tClient = await getUserT(user.id);

            if (await BannedUser.exists({ userId: user.id })) return res.status(403).send(tClient('msg_banned'));
            if (!(await isCommissionsOpen())) return res.status(403).send(tClient('commissions_closed'));

            if (!isValidOrderOptions({ format, color, characters, background })) {
                return res.status(400).send('Некорректные параметры заказа');
            }
            // «Нужно к дате» (необязательно): YYYY-MM-DD, от завтра до года вперёд по Киеву
            const neededBy = typeof req.body.neededBy === 'string' ? req.body.neededBy.trim() : '';
            if (neededBy) {
                const kyivIn = (days) => kyivNow(new Date(Date.now() + days * 864e5)).date;
                if (!/^\d{4}-\d{2}-\d{2}$/.test(neededBy) || isNaN(Date.parse(neededBy)) || neededBy < kyivIn(1) || neededBy > kyivIn(365)) {
                    return res.status(400).send(tClient('order_needed_by_invalid'));
                }
            }
            if (typeof description !== 'string' || description.length > MAX_DESCRIPTION_LENGTH) {
                return res.status(400).send(`Описание должно быть не длиннее ${MAX_DESCRIPTION_LENGTH} символов`);
            }

            if (ordersInProgress.has(user.id)) {
                return res.status(429).send('У вас уже есть активная заявка на рассмотрении или оплате. Пожалуйста, дождитесь ее обработки.');
            }
            ordersInProgress.add(user.id);
            lockedUserId = user.id;

            const existingActiveOrder = await Order.exists({
                userId: user.id,
                status: { $in: ['pending', 'awaiting_payment'] }
            });
            if (existingActiveOrder) {
                return res.status(429).send('У вас уже есть активная заявка на рассмотрении или оплате. Пожалуйста, дождитесь ее обработки.');
            }

            const prices = await calculateOrderPrice({ format, color, characters, background, isUrgent });

            const files = [...(req.files?.image || []), ...(req.files?.images || [])];
            if (files.length > MAX_REFERENCES) return res.status(400).send(`Можно прикрепить не больше ${MAX_REFERENCES} картинок`);
            const imageBuffers = files.map(f => f.buffer);
            // Хоть одна непристойная — отказ; хоть одна не проверена — пометка художнице
            const verdicts = await Promise.all(imageBuffers.map(checkReferenceSafety));
            const safety = verdicts.includes('unsafe') ? 'unsafe' : verdicts.includes('unchecked') ? 'unchecked' : 'safe';
            if (safety === 'unsafe') return res.status(400).send(tClient('msg_nsfw'));
            // 'unchecked' (сервис недоступен) — заказ принимаем, но художница увидит пометку в уведомлении

            const newOrder = await Order.create({
                userId: user.id,
                username: user.username ? `@${user.username}` : user.first_name,
                format, color, characters, background, description,
                price: prices.uah,
                priceUah: prices.uah,
                priceUsdt: prices.usdt,
                priceStars: prices.stars,
                isUrgent,
                neededBy: neededBy || null,
                status: 'pending'
            });

            // Если художница не получила заявку, заказ не должен висеть «на рассмотрении» и блокировать клиента
            try {
                const fileIds = await notifyAdminAboutOrder(newOrder, imageBuffers, safety === 'unchecked');
                if (fileIds.length) await Order.updateOne({ _id: newOrder._id }, { referenceFileId: fileIds[0], referenceFileIds: fileIds });
            } catch (notifyError) {
                console.error('[API /api/order] Не удалось уведомить админа, заказ откатывается:', notifyError.message);
                await Order.deleteOne({ _id: newOrder._id });
                return res.status(502).send(tClient('order_failed'));
            }

            try {
                await bot.telegram.sendMessage(user.id, tClient('msg_order_sent'));
            } catch (e) {
                console.error(`[API /api/order] Не удалось написать клиенту ${user.id}:`, e.message);
            }
            // Номер заказа — для экрана «Заявка отправлена» в форме
            res.json({ success: true, orderId: shortId(newOrder) });
        } catch (error) {
            console.error('[API /api/order] КРИТИЧЕСКАЯ ОШИБКА:', error);
            res.status(500).send('Внутренняя ошибка сервера. Пожалуйста, попробуйте позже');
        } finally {
            if (lockedUserId !== null) ordersInProgress.delete(lockedUserId);
        }
    });

    // Заказ, на который пользователь из initData может оставить отзыв/чаевые
    async function findOwnCompletedOrder(orderId, user) {
        if (!user || !mongoose.isValidObjectId(orderId)) return null;
        const order = await Order.findById(orderId).select('-imageBase64');
        if (!order || order.userId !== user.id || order.status !== 'completed') return null;
        return order;
    }

    app.post('/api/tip-invoice', reviewLimiter, async (req, res) => {
        try {
            const { orderId, initData } = req.body;
            if (!verifyTelegramWebAppData(initData, process.env.BOT_TOKEN)) return res.status(403).send('Запрещено');

            const amount = Number(req.body.amount);
            if (!Number.isInteger(amount) || amount < 1 || amount > MAX_TIP_STARS) {
                return res.status(400).json({ error: 'Некорректная сумма' });
            }

            const order = await findOwnCompletedOrder(orderId, getUserFromInitData(initData));
            if (!order) return res.status(404).json({ error: 'Заказ не найден' });

            const invoiceLink = await bot.telegram.createInvoiceLink({
                title: 'Чаевые 🎨',
                description: 'Спасибо за поддержку 💜',
                payload: `tip_${order.id}`,
                provider_token: '',
                currency: 'XTR',
                prices: [{ label: 'Чаевые', amount }]
            });
            res.json({ invoiceLink });
        } catch (error) {
            console.error('[API /api/tip-invoice] ОШИБКА:', error);
            res.status(500).json({ error: 'Внутренняя ошибка сервера' });
        }
    });

    // Страница отзыва при открытии: оставлен ли уже отзыв (чтобы не заполнять форму зря)
    app.post('/api/review/status', statusLimiter, async (req, res) => {
        try {
            const { orderId, initData } = req.body;
            if (!verifyTelegramWebAppData(initData, process.env.BOT_TOKEN)) return res.status(403).send('Запрещено');
            const order = await findOwnCompletedOrder(orderId, getUserFromInitData(initData));
            if (!order) return res.status(404).send('Заказ не найден');
            res.json({ reviewed: order.rating > 0, orderId: shortId(order), hasArt: !!order.finalImageFileId });
        } catch (e) {
            reportError('API /api/review/status', e);
            res.status(500).send('Внутренняя ошибка сервера');
        }
    });

    // Готовый арт для шапки страницы отзыва — только владельцу завершённого заказа
    app.post('/api/review/art', statusLimiter, async (req, res) => {
        try {
            const { orderId, initData } = req.body;
            if (!verifyTelegramWebAppData(initData, process.env.BOT_TOKEN)) return res.status(403).send('Запрещено');
            const order = await findOwnCompletedOrder(orderId, getUserFromInitData(initData));
            if (!order || !order.finalImageFileId) return res.sendStatus(404);
            const link = await bot.telegram.getFileLink(order.finalImageFileId);
            const file = await axios.get(link.href, { responseType: 'arraybuffer', timeout: 15000 });
            res.set('Content-Type', 'image/jpeg');
            res.set('Cache-Control', 'private, max-age=3600');
            res.send(Buffer.from(file.data));
        } catch (e) {
            // Не критично: страница покажет обычную шапку без арта
            console.error('[API /api/review/art] Не удалось отдать арт:', e.message);
            res.sendStatus(404);
        }
    });

    app.post('/api/review', reviewLimiter, async (req, res) => {
        try {
            const { orderId, isAnonymous, initData } = req.body;

            if (!verifyTelegramWebAppData(initData, process.env.BOT_TOKEN)) return res.status(403).send('Запрещено');

            const rating = Number(req.body.rating);
            if (!Number.isInteger(rating) || rating < 1 || rating > 5) return res.status(400).send('Некорректная оценка');
            const text = typeof req.body.text === 'string' ? req.body.text.trim() : '';
            if (text.length > MAX_REVIEW_LENGTH) return res.status(400).send(`Отзыв должен быть не длиннее ${MAX_REVIEW_LENGTH} символов`);

            const order = await findOwnCompletedOrder(orderId, getUserFromInitData(initData));
            if (!order) return res.status(404).send('Заказ не найден');

            // Атомарно: отзыв сохраняется только если его ещё не было (защита от двойной отправки)
            const updated = await Order.findOneAndUpdate(
                { _id: order._id, rating: { $in: [0, null] } },
                { rating, reviewText: text, reviewAnonymous: isAnonymous === true, artShareAllowed: req.body.shareArt === true && !!order.finalImageFileId },
                { returnDocument: 'after' }
            );
            if (!updated) return res.status(400).send('Вы уже оставили отзыв!');

            const activeStars = '⭐️'.repeat(rating);
            const inactiveStars = '🌑'.repeat(5 - rating);
            const reviewContent = text ? `<i>«${escapeHtml(text)}»</i>` : '<i>Без текста</i>';
            const tipSection = (updated.tipAmount && updated.tipAmount > 0)
                ? `\n💖 <b>Чаевые:</b> + ${updated.tipAmount} ⭐️ Stars\n`
                : '';

            // Если галочка нажата, прячем реальный юзернейм
            const displayName = isAnonymous === true ? '🤫 <i>Анонимный клиент</i>' : escapeHtml(order.username);

            const messageHtml = `
🌟 <b>Новый отзыв от клиента!</b>

👤 <b>Заказчик:</b> ${displayName}
✨ <b>Оценка:</b> ${activeStars}${inactiveStars} (${rating}/5)

💬 <b>Комментарий:</b>
${reviewContent}
${tipSection}
🎨 <b>Детали заказа:</b>
• Формат: ${escapeHtml(order.format)}
• Стиль: ${escapeHtml(order.color)}

#отзыв #заказ_${order._id.toString().slice(-4)}
            `.trim();

            const targetChatId = process.env.REVIEWS_CHANNEL_ID || process.env.ADMIN_ID;

            try {
                await bot.telegram.sendMessage(targetChatId, messageHtml, {
                    parse_mode: 'HTML'
                });
            } catch (sendError) {
                // Пост не ушёл — снимаем оценку, иначе клиент не сможет отправить отзыв повторно
                await Order.updateOne({ _id: order._id, rating }, { rating: 0, reviewText: '', reviewAnonymous: null, artShareAllowed: false });
                throw sendError;
            }

            // Клиент разрешил показать арт — художнице сигнал, публикация кнопкой в админке
            if (updated.artShareAllowed) {
                await notifyAdminAboutOrderEvent(bot.telegram, updated, '🖼 <b>Клиент разрешил показать арт</b>',
                    ['Опубликовать в канале - кнопкой в админке.']).catch(e => reportError('Уведомление «можно показать арт»', e));
            }

            res.status(200).send('OK');
        } catch (e) {
            reportError('API /api/review', e);
            res.status(500).send('Error');
        }
    });

    // ==========================================
    // АДМИНКА
    // ==========================================
    const checkAdmin = (req, res, next) => {
        const { initData } = req.body;
        if (!verifyTelegramWebAppData(initData, process.env.BOT_TOKEN)) {
            return res.status(403).send('Невалидная подпись');
        }
        const user = getUserFromInitData(initData);
        if (!user || user.id == null || String(user.id) !== process.env.ADMIN_ID) {
            return res.status(403).send('Доступ запрещен');
        }
        next();
    };

    // Сумма выручки по завершённым заказам (опционально — с фильтром по дате)
    async function revenueTotals(match = {}) {
        const [row] = await Order.aggregate([
            { $match: { ...match, status: 'completed' } },
            { $group: {
                _id: null,
                totalUah: { $sum: { $ifNull: ['$priceUah', { $ifNull: ['$price', 0] }] } },
                totalUsdt: { $sum: { $ifNull: ['$priceUsdt', 0] } },
                totalStars: { $sum: { $add: [{ $ifNull: ['$priceStars', 0] }, { $ifNull: ['$tipAmount', 0] }] } }
            } }
        ]);
        return { totalUah: row?.totalUah || 0, totalUsdt: row?.totalUsdt || 0, totalStars: row?.totalStars || 0 };
    }

    app.post('/api/admin/dashboard', checkAdmin, async (req, res) => {
        try {
            const page = Math.max(parseInt(req.body.page) || 1, 1);
            const limit = 50;
            const skip = (page - 1) * limit;

            // Картинки в список не грузим — админка запрашивает референс отдельно при открытии заказа
            const orders = await Order.find().select('-imageBase64').sort({ createdAt: -1 }).skip(skip).limit(limit).lean();
            const legacyWithImage = new Set((await Order.find({
                _id: { $in: orders.map(o => o._id) },
                imageBase64: { $nin: [null, ''] }
            }).select('_id').lean()).map(o => o._id.toString()));
            for (const o of orders) {
                o.hasReference = !!o.referenceFileId || legacyWithImage.has(o._id.toString());
                o.referenceCount = o.referenceFileIds?.length || (o.hasReference ? 1 : 0);
            }

            // Бан-лист + последний известный ник каждого — одним запросом вместо запроса на каждого
            const bannedDocs = await BannedUser.find({}).lean();
            const bannedUsersIds = bannedDocs.map(b => b.userId);
            const lastNames = await Order.aggregate([
                { $match: { userId: { $in: bannedUsersIds } } },
                { $sort: { createdAt: -1 } },
                { $group: { _id: '$userId', username: { $first: '$username' } } }
            ]);
            const nameById = new Map(lastNames.map(r => [r._id, r.username]));
            const bannedUsersList = bannedDocs.map(b => ({
                userId: b.userId,
                username: nameById.get(b.userId) || 'Неизвестный',
                bannedAt: b.bannedAt
            }));

            const [totalOrders, waitlistCount, activeCount, pendingCount, totals] = await Promise.all([
                Order.countDocuments(),
                Order.countDocuments({ status: 'waitlist' }),
                Order.countDocuments({ status: { $in: ACTIVE_STATUSES } }),
                Order.countDocuments({ status: 'pending' }),
                revenueTotals()
            ]);

            res.json({
                orders, bannedUsersIds, bannedUsersList,
                currentPage: page, totalPages: Math.ceil(totalOrders / limit),
                stats: { totalOrders, waitlistCount, activeCount, pendingCount, ...totals }
            });
        } catch (error) {
            console.error('[API /api/admin/dashboard] ОШИБКА:', error);
            res.status(500).send('Внутренняя ошибка сервера');
         }
    });

    // Референс заказа как картинка (новые — из Telegram по file_id, старые — из base64 в базе)
    app.post('/api/admin/order/reference', checkAdmin, async (req, res) => {
        try {
            const { orderId } = req.body;
            const index = Number(req.body.index) || 0;
            if (!mongoose.isValidObjectId(orderId) || !Number.isInteger(index) || index < 0 || index >= MAX_REFERENCES) return res.sendStatus(404);
            const order = await Order.findById(orderId).select('referenceFileId referenceFileIds imageBase64').lean();
            if (!order) return res.sendStatus(404);

            const fileIds = order.referenceFileIds?.length ? order.referenceFileIds : [order.referenceFileId].filter(Boolean);
            if (fileIds.length) {
                if (!fileIds[index]) return res.sendStatus(404);
                const link = await bot.telegram.getFileLink(fileIds[index]);
                const file = await axios.get(link.href, { responseType: 'arraybuffer', timeout: 15000 });
                res.set('Content-Type', 'image/jpeg');
                return res.send(Buffer.from(file.data));
            }
            const m = index === 0 && /^data:(image\/(?:jpeg|png|webp));base64,(.+)$/.exec(order.imageBase64 || '');
            if (m) {
                res.set('Content-Type', m[1]);
                return res.send(Buffer.from(m[2], 'base64'));
            }
            res.sendStatus(404);
        } catch (error) {
            console.error('[API /api/admin/order/reference] ОШИБКА:', error.message);
            res.status(500).send('Не удалось загрузить референс');
        }
    });

    app.post('/api/admin/statistics', checkAdmin, async (req, res) => {
        try {
            const period = req.body.period === 'all' ? 'all' : (['7', '30'].includes(String(req.body.period)) ? String(req.body.period) : '7');
            let dateQuery = {};
            let daysCount = 7;

            if (period !== 'all') {
                daysCount = parseInt(period);
                const startDate = new Date();
                startDate.setDate(startDate.getDate() - daysCount);
                dateQuery = { createdAt: { $gte: startDate } };
            }

            const allOrders = await Order.find(dateQuery, 'status format priceUah price createdAt tipAmount rating').lean();

            const statusCounts = {};
            const formatCounts = {};
            const revenueByDate = {};

            let datesLabel = [];

            if (period !== 'all') {
                datesLabel = [...Array(daysCount)].map((_, i) => {
                    const d = new Date();
                    d.setDate(d.getDate() - i);
                    return d.toISOString().split('T')[0];
                }).reverse();
                datesLabel.forEach(date => revenueByDate[date] = 0);
            }

            allOrders.forEach(o => {
                statusCounts[o.status] = (statusCounts[o.status] || 0) + 1;
                formatCounts[o.format] = (formatCounts[o.format] || 0) + 1;

                if (o.status === 'completed') {
                    const uah = o.priceUah || o.price || 0;
                    if (period !== 'all') {
                        const dateStr = new Date(o.createdAt).toISOString().split('T')[0];
                        if (revenueByDate[dateStr] !== undefined) revenueByDate[dateStr] += uah;
                    } else {
                        const monthStr = new Date(o.createdAt).toISOString().slice(0, 7);
                        revenueByDate[monthStr] = (revenueByDate[monthStr] || 0) + uah;
                    }
                }
            });

            if (period === 'all') {
                datesLabel = Object.keys(revenueByDate).sort();
            }

            res.json({
                totals: await revenueTotals(dateQuery),
                statusCounts,
                formatCounts,
                revenueByDate,
                dates: datesLabel,
                metrics: computeMetrics(allOrders)
            });
        } catch (error) {
            console.error('[API /api/admin/statistics] ОШИБКА:', error);
            res.status(500).send('Внутренняя ошибка сервера');
        }
    });

    app.post('/api/admin/order/delete', checkAdmin, async (req, res) => {
        try {
            if (!mongoose.isValidObjectId(req.body.orderId)) return res.status(400).send('Некорректный ID');
            const deleted = await Order.findByIdAndDelete(req.body.orderId).select('status');
            res.json({ success: true });
            // Удалили заказ, занимавший слот — двигаем очередь
            if (deleted && ACTIVE_STATUSES.includes(deleted.status)) await notifyWaitlistMovement(bot);
        } catch (error) {
            console.error('[API /api/admin/order/delete] ОШИБКА:', error);
            if (!res.headersSent) res.status(500).send('Внутренняя ошибка сервера. Пожалуйста, попробуйте позже');
        }
    });

    // ---------- Управление заказом из админки ----------
    // Заказ для экрана в админке (в т.ч. по ссылке из уведомления — он может быть не на первой странице)
    async function adminOrderView(id) {
        const order = await Order.findById(id).select('-imageBase64').lean();
        if (!order) return null;
        const legacyImage = !order.referenceFileId && await Order.exists({ _id: order._id, imageBase64: { $nin: [null, ''] } });
        order.hasReference = !!order.referenceFileId || !!legacyImage;
        order.referenceCount = order.referenceFileIds?.length || (order.hasReference ? 1 : 0);
        order.hasReceipt = !!order.receiptFileId;
        order.isBanned = !!(await BannedUser.exists({ userId: order.userId }));
        order.client = await clientSummary(order.userId, order._id);
        return order;
    }

    // Карточка клиента на экране заказа: сколько заказывал, сколько потратил, оценки, заметка, прошлые заказы
    const PAID_STATUSES = ['accepted', 'completed'];
    async function clientSummary(userId, currentId) {
        const [orders, user] = await Promise.all([
            Order.find({ userId }).select('status priceUah price createdAt rating tipAmount format').sort({ createdAt: -1 }).lean(),
            User.findOne({ userId }).select('adminNote').lean()
        ]);
        const paid = orders.filter(o => PAID_STATUSES.includes(o.status));
        const rated = orders.filter(o => o.rating > 0);
        return {
            totalOrders: orders.length,
            completed: orders.filter(o => o.status === 'completed').length,
            spentUah: paid.reduce((sum, o) => sum + (o.priceUah || o.price || 0), 0),
            tipsStars: orders.reduce((sum, o) => sum + (o.tipAmount || 0), 0),
            avgRating: rated.length ? Math.round(rated.reduce((s, o) => s + o.rating, 0) / rated.length * 10) / 10 : null,
            note: user?.adminNote || '',
            others: orders.filter(o => String(o._id) !== String(currentId)).slice(0, 5)
                .map(o => ({ _id: o._id, status: o.status, createdAt: o.createdAt, priceUah: o.priceUah || o.price || 0, format: o.format }))
        };
    }

    app.post('/api/admin/client/note', checkAdmin, async (req, res) => {
        try {
            const userId = Number(req.body.userId);
            const note = String(req.body.note ?? '').trim();
            if (!Number.isSafeInteger(userId) || userId <= 0) return res.status(400).send('Некорректный клиент');
            if (note.length > 1000) return res.status(400).send('Заметка длиннее 1000 символов');
            await User.updateOne({ userId }, { adminNote: note }, { upsert: true });
            res.json({ note });
        } catch (error) {
            reportError('API /api/admin/client/note', error);
            res.status(500).send('Внутренняя ошибка сервера');
        }
    });

    app.post('/api/admin/order', checkAdmin, async (req, res) => {
        try {
            if (!mongoose.isValidObjectId(req.body.orderId)) return res.status(404).send('Заказ не найден');
            const order = await adminOrderView(req.body.orderId);
            if (!order) return res.status(404).send('Заказ не найден');
            res.json({ order });
        } catch (error) {
            reportError('API /api/admin/order', error);
            res.status(500).send('Внутренняя ошибка сервера');
        }
    });

    // Кнопки на экране заказа. Каждое действие атомарно: двойное нажатие или устаревший экран не сработают дважды.
    const ORDER_ACTIONS = {
        accept: (o) => actions.acceptOrder(bot, o),
        decline: (o, body) => actions.declineOrder(bot, o, body.reason),
        confirm_payment: (o) => actions.confirmPayment(bot, o),
        reject_payment: (o) => actions.rejectPayment(bot, o),
        due_date: (o, body) => actions.changeDueDate(bot, o, body.days),
        refund: (o) => actions.refundStars(bot, o),
        publish_art: (o) => actions.publishArt(bot, o),
        chat: (o) => actions.openAdminChat(bot, o, CHAT_STATUSES)
    };
    app.post('/api/admin/order/action', checkAdmin, async (req, res) => {
        try {
            const { orderId, action } = req.body;
            const run = Object.hasOwn(ORDER_ACTIONS, action) ? ORDER_ACTIONS[action] : null;
            if (!run) return res.status(400).send('Неизвестное действие');
            if (!mongoose.isValidObjectId(orderId)) return res.status(404).send('Заказ не найден');
            const result = await run(orderId, req.body);
            if (!result.ok) return res.status(409).send(result.error);
            res.json({ success: true, message: result.message, order: await adminOrderView(orderId) });
        } catch (error) {
            reportError('API /api/admin/order/action', error);
            if (!res.headersSent) res.status(500).send('Внутренняя ошибка сервера');
        }
    });

    // Скетч или готовый арт с телефона художницы → клиенту. multer до checkAdmin: initData приходит в multipart
    const uploadOne = (req, res, next) => upload.single('image')(req, res, (err) => {
        if (!err) return next();
        if (err.code === 'LIMIT_FILE_SIZE') return res.status(400).send('Файл больше 10 МБ');
        return res.status(400).send(err.message);
    });
    app.post('/api/admin/order/upload', uploadOne, checkAdmin, async (req, res) => {
        try {
            const { orderId, kind } = req.body;
            if (!req.file) return res.status(400).send('Нет картинки');
            if (!['sketch', 'art'].includes(kind)) return res.status(400).send('Неизвестный тип');
            if (!mongoose.isValidObjectId(orderId)) return res.status(404).send('Заказ не найден');
            const result = kind === 'art'
                ? await actions.completeOrder(bot, orderId, req.file.buffer)
                : await actions.sendSketch(bot, orderId, req.file.buffer);
            if (!result.ok) return res.status(409).send(result.error);
            res.json({ success: true, message: result.message, order: await adminOrderView(orderId) });
        } catch (error) {
            reportError('API /api/admin/order/upload', error);
            if (!res.headersSent) res.status(500).send('Внутренняя ошибка сервера');
        }
    });

    // Чек, скетч или готовый арт заказа — картинкой из Telegram
    const ORDER_FILES = { receipt: 'receiptFileId', sketch: 'sketchFileId', art: 'finalImageFileId' };
    app.post('/api/admin/order/file', checkAdmin, async (req, res) => {
        try {
            const field = Object.hasOwn(ORDER_FILES, req.body.kind) ? ORDER_FILES[req.body.kind] : null;
            if (!field || !mongoose.isValidObjectId(req.body.orderId)) return res.sendStatus(404);
            const order = await Order.findById(req.body.orderId).select(field).lean();
            if (!order?.[field]) return res.sendStatus(404);
            const link = await bot.telegram.getFileLink(order[field]);
            const file = await axios.get(link.href, { responseType: 'arraybuffer', timeout: 15000 });
            res.set('Content-Type', 'image/jpeg');
            res.send(Buffer.from(file.data));
        } catch (error) {
            console.error('[API /api/admin/order/file] ОШИБКА:', error.message);
            res.status(500).send('Не удалось загрузить картинку');
        }
    });

    app.post('/api/admin/user/toggle-ban', checkAdmin, async (req, res) => {
        try {
            const targetUserId = Number(req.body.targetUserId);
            if (!Number.isInteger(targetUserId) || targetUserId <= 0) return res.status(400).send('Некорректный ID');

            if (req.body.ban === true) {
                await BannedUser.updateOne({ userId: targetUserId }, { userId: targetUserId }, { upsert: true });
                await declineUnpaidOrdersOf(bot, targetUserId);
            } else {
                await BannedUser.deleteOne({ userId: targetUserId });
            }
            res.json({ success: true });
        } catch (error) {
            console.error('[API /api/admin/user/toggle-ban] ОШИБКА:', error);
            res.status(500).send('Внутренняя ошибка сервера. Пожалуйста, попробуйте позже');
        }
    });

    app.post('/api/admin/broadcast', checkAdmin, async (req, res) => {
        try {
            const text = typeof req.body.text === 'string' ? req.body.text : '';
            const { imageBase64 } = req.body;
            let imageBuffer = null;
            if (typeof imageBase64 === 'string' && imageBase64.includes(',')) imageBuffer = Buffer.from(imageBase64.split(',')[1], 'base64');
            if (!text && !imageBuffer) return res.status(400).send('Пустая рассылка');

            // Рассылка с Markdown от админа: если разметка кривая, Telegram вернёт ошибку
            // «can't parse entities» — тогда отправляем то же самое без разметки
            const sendTo = async (uid, parseMode) => {
                const extra = parseMode ? { parse_mode: parseMode } : {};
                if (imageBuffer) return bot.telegram.sendPhoto(uid, { source: imageBuffer }, { caption: text, ...extra });
                return bot.telegram.sendMessage(uid, text, extra);
            };

            const uniqueUsers = await Order.distinct('userId');
            let successCount = 0;
            let failCount = 0;

            for (const uid of uniqueUsers) {
                try {
                    try {
                        await sendTo(uid, 'Markdown');
                    } catch (e) {
                        if (!/can't parse entities/i.test(e.description || e.message)) throw e;
                        await sendTo(uid, null);
                    }
                    successCount++;
                } catch(e) {
                    failCount++;
                    console.error(`[Рассылка] Ошибка отправки юзеру ${uid}:`, e.message);
                }
                await sleep(BROADCAST_DELAY_MS);
            }
            res.json({ success: true, count: successCount, failCount: failCount });
        } catch (error) {
            console.error('[API /api/admin/broadcast] ОШИБКА:', error);
            res.status(500).send('Внутренняя ошибка сервера. Пожалуйста, попробуйте позже');
        }
    });

    // Все заказы в CSV — файл приходит художнице в чат с ботом (из Mini App скачать файл надёжно нельзя)
    app.post('/api/admin/export', checkAdmin, async (req, res) => {
        try {
            const orders = await Order.find().select('-imageBase64').sort({ createdAt: -1 }).lean();
            const date = new Date().toISOString().slice(0, 10);
            await bot.telegram.sendDocument(process.env.ADMIN_ID,
                { source: Buffer.from(buildOrdersCsv(orders), 'utf-8'), filename: `orders_${date}.csv` },
                { caption: `📊 Экспорт заказов: ${orders.length} шт. (${date})` });
            res.json({ success: true, count: orders.length });
        } catch (error) {
            reportError('API /api/admin/export', error);
            res.status(500).send('Не удалось отправить файл. Попробуйте позже');
        }
    });

    app.post('/api/admin/settings', checkAdmin, async (req, res) => {
        try {
            res.json({ settings: await getSettings(), prices: await getEditablePrices() });
        } catch (error) {
            console.error('[API /api/admin/settings] ОШИБКА:', error);
            res.status(500).send('Внутренняя ошибка сервера. Пожалуйста, попробуйте позже');
        }
    });

    // { settings: { max_slots: 3, payment_card: '...' }, prices: { 'formats.avatar': 120, ... } }
    app.post('/api/admin/settings/update', checkAdmin, async (req, res) => {
        try {
            const { settings, prices } = req.body;
            // Сначала проверяем всё, и только потом сохраняем — чтобы не сохранить половину
            try {
                normalizePriceUpdates(prices);
                normalizeSettings(settings);
            } catch (validationError) {
                return res.status(400).send(validationError.message);
            }
            const wasOpen = await isCommissionsOpen();
            const wasAutoRate = await getSetting('auto_usdt_rate');
            if (prices) await updatePriceConfig(prices);
            if (settings) await updateSettings(settings);
            res.json({ success: true });
            // Открыли приём заказов — уведомляем подписавшихся
            if (!wasOpen && await isCommissionsOpen()) await notifyOpenSubscribers(bot);
            // Включили автокурс — сразу подтягиваем курс, не дожидаясь планового обновления
            if (!wasAutoRate && await getSetting('auto_usdt_rate')) await updateUsdtRate().catch(e => reportError('Автокурс USDT', e));
            // Могли увеличить число слотов — сразу двигаем очередь
            if (settings && 'max_slots' in settings) await notifyWaitlistMovement(bot);
        } catch (error) {
            console.error('[API /api/admin/settings/update] ОШИБКА:', error);
            if (!res.headersSent) res.status(500).send('Внутренняя ошибка сервера. Пожалуйста, попробуйте позже');
        }
    });

    return app;
};
