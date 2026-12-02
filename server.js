const express = require('express');
const { Markup } = require('telegraf');
const axios = require('axios');
const FormData = require('form-data');
const path = require('path');
const cors = require('cors');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const crypto = require('crypto');
const multer = require('multer');
const mongoose = require('mongoose');

const { calculateOrderPrice, isValidOrderOptions } = require('./priceService');
const Order = require('./models/Order');
const BannedUser = require('./models/BannedUser');
const User = require('./models/User'); 
const Settings = require('./models/Settings');
const ru = require('./locales/ru.json');
const en = require('./locales/en.json');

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

async function getUserT(userId) {
    const user = await User.findOne({ userId });
    const lang = user ? user.lang : 'ru';
    return (key, params = {}) => {
        let text = (lang === 'en' ? en : ru)[key] || ru[key] || key;
        for (const [k, v] of Object.entries(params)) text = text.replace(`{${k}}`, v);
        return text;
    };
}

// Сколько живёт initData Mini App. Дольше — считаем перехваченным/устаревшим.
const INIT_DATA_MAX_AGE_SEC = 24 * 60 * 60;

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

function escapeHtml(str) {
    return String(str ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
}

const MAX_DESCRIPTION_LENGTH = 2000;
const MAX_REVIEW_LENGTH = 1000;
const MAX_TIP_STARS = 10000;

function getUserFromInitData(initData) {
    try {
        const urlParams = new URLSearchParams(initData);
        return JSON.parse(urlParams.get('user'));
    } catch (e) { return null; }
}

module.exports = function createServer(bot) {
    const app = express();

    app.set('trust proxy', 1);
    app.use(helmet({ contentSecurityPolicy: false }));
    app.use(cors());
    app.use(express.static('public'));
    app.use(express.json({ limit: '10mb' }));

    const orderLimiter = rateLimit({ windowMs: 15 * 60 * 1000, max: 3, message: 'Слишком много попыток.' });
    const reviewLimiter = rateLimit({ windowMs: 15 * 60 * 1000, max: 5, message: 'Слишком много попыток.' });

    app.get('/privacy-policy', (req, res) => res.sendFile(path.join(__dirname, 'public', 'privacy-policy.html')));
    app.get('/api/locales/:lang', (req, res) => {
        const lang = req.params.lang === 'en' ? 'en' : 'ru';
        res.sendFile(path.join(__dirname, 'locales', `${lang}.json`));
    });

    app.post('/api/order', orderLimiter, upload.single('image'), async (req, res) => {
        try {
            const { format, color, characters, background, description, initData } = req.body;
            const isUrgent = req.body.isUrgent === 'true'; 
            
            if (!verifyTelegramWebAppData(initData, process.env.BOT_TOKEN)) {
                return res.status(403).send('Невалидная подпись Telegram');
            }
            
            const user = getUserFromInitData(initData);
            if (!user) return res.status(400).send('Ошибка пользователя');

            if (!isValidOrderOptions({ format, color, characters, background })) {
                return res.status(400).send('Некорректные параметры заказа');
            }
            if (typeof description !== 'string' || description.length > MAX_DESCRIPTION_LENGTH) {
                return res.status(400).send(`Описание должно быть не длиннее ${MAX_DESCRIPTION_LENGTH} символов`);
            }

            const existingActiveOrder = await Order.findOne({ 
                userId: user.id, 
                status: { $in: ['pending', 'awaiting_payment'] } 
            });
            if (existingActiveOrder) {
                return res.status(429).send('У вас уже есть активная заявка на рассмотрении или оплате. Пожалуйста, дождитесь ее обработки.');
            }

            const prices = await calculateOrderPrice({ format, color, characters, background, isUrgent });
            const tClient = await getUserT(user.id);
            const isBanned = await BannedUser.findOne({ userId: user.id });
            if (isBanned) return res.status(403).send(tClient('msg_banned'));

            let imageBuffer = null;
            let imageBase64 = null;
            let isSafeContent = true;

            if (req.file) {
                imageBuffer = req.file.buffer;
                imageBase64 = `data:${req.file.mimetype};base64,${imageBuffer.toString('base64')}`;

                const form = new FormData();
                form.append('media', imageBuffer, { filename: 'reference.jpg' });
                form.append('models', 'nudity,gore'); 
                form.append('api_user', process.env.SIGHTENGINE_USER);
                form.append('api_secret', process.env.SIGHTENGINE_SECRET);

                try {
                    const response = await axios.post('https://api.sightengine.com/1.0/check.json', form, { headers: form.getHeaders() });
                    if (response.data.status === 'success' && (response.data.nudity.safe < 0.5 || response.data.gore.prob > 0.5)) {
                        isSafeContent = false;
                    }
                } catch (err) { 
                    console.error("⚠️ [Sightengine API] Ошибка проверки фото:", err.response ? err.response.data : err.message); 
                }
            }

            if (!isSafeContent) return res.status(400).send(tClient('msg_nsfw'));

            const newOrder = new Order({
                userId: user.id,
                username: user.username ? `@${user.username}` : user.first_name,
                format: format,
                color: color,
                characters: characters,
                background: background,
                description: description,
                imageBase64: imageBase64,
                price: prices.uah,
                priceUah: prices.uah,
                priceUsdt: prices.usdt,
                priceStars: prices.stars,
                isUrgent: isUrgent,
                status: 'pending'
            });
            await newOrder.save();

            const urgentText = isUrgent ? `\n🚨 **СРОЧНЫЙ ЗАКАЗ (ВНЕ ОЧЕРЕДИ)** 🚨` : '';
            const adminText = `🚨 **НОВЫЙ ЗАКАЗ!**${urgentText}\n👤 Клиент: ${newOrder.username}\n📐 Формат: ${format}\n🎨 Цвет: ${color}\n👥 Персонажей: ${characters}\n🏞 Фон: ${background}\n💰 Итоговая сумма: **${prices.uah} UAH / ${prices.usdt} USDT**\n📝 Описание: ${description}`;
            
            const keyboard = Markup.inlineKeyboard([
                [Markup.button.callback('✅ Принять заказ', `accept_${newOrder._id}`)],
                [Markup.button.callback('❌ Отклонить', `decline_${newOrder._id}`)],
                [Markup.button.callback('⛔ ЗАБЛОКИРОВАТЬ ЮЗЕРА', `ban_${user.id}_${newOrder._id}`)]
            ]);

            if (imageBuffer) {
                await bot.telegram.sendPhoto(process.env.ADMIN_ID, { source: imageBuffer }, { caption: adminText, ...keyboard });
            } else {
                await bot.telegram.sendMessage(process.env.ADMIN_ID, adminText, keyboard);
            }

            await bot.telegram.sendMessage(user.id, tClient('msg_order_sent'));
            res.sendStatus(200);
        } catch (error) { 
            console.error('[API /api/order] КРИТИЧЕСКАЯ ОШИБКА:', error);
            res.status(500).send('Внутренняя ошибка сервера. Пожалуйста, попробуйте позже'); 
        }
    });

    // Заказ, на который пользователь из initData может оставить отзыв/чаевые
    async function findOwnCompletedOrder(orderId, user) {
        if (!user || !mongoose.isValidObjectId(orderId)) return null;
        const order = await Order.findById(orderId);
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
                title: 'Чаевые художнику 🎨',
                description: 'Благодарность за работу',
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

    // --- ОБНОВЛЕННАЯ ЛОГИКА ОТЗЫВА С КРАСИВЫМ ТЕКСТОМ ---
    app.post('/api/review', reviewLimiter, async (req, res) => {
        try {
            // Добавили получение isAnonymous из req.body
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
                { rating, reviewText: text }
            );
            if (!updated) return res.status(400).send('Вы уже оставили отзыв!');

            const activeStars = '⭐️'.repeat(rating);
            const inactiveStars = '🌑'.repeat(5 - rating);
            const reviewContent = text ? `<i>«${escapeHtml(text)}»</i>` : '<i>Без текста</i>';
            const tipSection = (order.tipAmount && order.tipAmount > 0) 
                ? `\n💖 <b>Чаевые художнику:</b> + ${order.tipAmount} ⭐️ Stars\n` 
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
            
            await bot.telegram.sendMessage(targetChatId, messageHtml, { 
                parse_mode: 'HTML'
            });

            res.status(200).send('OK');
        } catch (e) {
            console.error('Ошибка отзыва:', e);
            res.status(500).send('Error');
        }
    });

    const checkAdmin = (req, res, next) => {
        const { initData } = req.body;
        if (!verifyTelegramWebAppData(initData, process.env.BOT_TOKEN)) {
            return res.status(403).send('Невалидная подпись');
        }
        const user = getUserFromInitData(initData);
        if (!user || user.id.toString() !== process.env.ADMIN_ID) {
            return res.status(403).send('Доступ запрещен');
        }
        next();
    };

    app.post('/api/admin/dashboard', checkAdmin, async (req, res) => {
        try {
            const page = parseInt(req.body.page) || 1;
            const limit = 50;
            const skip = (page - 1) * limit;

            const orders = await Order.find().sort({ createdAt: -1 }).skip(skip).limit(limit);
            const bannedDocs = await BannedUser.find({});
            const bannedUsersList = [];
            const bannedUsersIds = [];
            
            for (const b of bannedDocs) {
                bannedUsersIds.push(b.userId);
                const lastOrder = await Order.findOne({ userId: b.userId }).sort({ createdAt: -1 });
                bannedUsersList.push({
                    userId: b.userId,
                    username: lastOrder ? lastOrder.username : 'Неизвестный',
                    bannedAt: b.bannedAt
                });
            }

            const totalOrders = await Order.countDocuments();
            const totalPages = Math.ceil(totalOrders / limit);
            const waitlistCount = await Order.countDocuments({ status: 'waitlist' });
            const activeCount = await Order.countDocuments({ status: { $in: ['accepted', 'awaiting_payment'] } });
            const pendingCount = await Order.countDocuments({ status: 'pending' });

            const completedOrders = await Order.find({ status: 'completed' });
            let totalUah = 0;
            let totalUsdt = 0;
            let totalStars = 0;
            
            completedOrders.forEach(o => {
                totalUah += (o.priceUah || o.price || 0);
                totalUsdt += parseFloat(o.priceUsdt || 0);
                totalStars += (o.priceStars || 0) + (o.tipAmount || 0);
            });

            res.json({ 
                orders, bannedUsersIds, bannedUsersList, 
                currentPage: page, totalPages: totalPages, 
                stats: { totalOrders, waitlistCount, activeCount, pendingCount, totalUah, totalUsdt, totalStars } 
            });
        } catch (error) { 
            console.error('[API /api/admin/dashboard] ОШИБКА:', error);
            res.status(500).send('Внутренняя ошибка сервера'); 
         }
    });

    app.post('/api/admin/statistics', checkAdmin, async (req, res) => {
        try {
            const period = req.body.period || '7';
            let dateQuery = {};
            let daysCount = 7;
            
            if (period !== 'all') {
                daysCount = parseInt(period);
                const startDate = new Date();
                startDate.setDate(startDate.getDate() - daysCount);
                dateQuery = { createdAt: { $gte: startDate } };
            }

            const allOrders = await Order.find(dateQuery, 'status format color priceUah price priceUsdt priceStars tipAmount createdAt');
            
            let totalUah = 0, totalUsdt = 0, totalStars = 0;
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
                    totalUah += (o.priceUah || o.price || 0);
                    totalUsdt += parseFloat(o.priceUsdt || 0);
                    totalStars += (o.priceStars || 0) + (o.tipAmount || 0);

                    if (period !== 'all') {
                        const dateObj = new Date(o.createdAt);
                        const dateStr = dateObj.toISOString().split('T')[0];
                        if (revenueByDate[dateStr] !== undefined) {
                            revenueByDate[dateStr] += (o.priceUah || o.price || 0);
                        }
                    } else {
                        const dateObj = new Date(o.createdAt);
                        const monthStr = dateObj.toISOString().slice(0, 7); 
                        revenueByDate[monthStr] = (revenueByDate[monthStr] || 0) + (o.priceUah || o.price || 0);
                    }
                }
            });

            if (period === 'all') {
                datesLabel = Object.keys(revenueByDate).sort();
            }

            res.json({
                totals: { totalUah, totalUsdt, totalStars },
                statusCounts,
                formatCounts,
                revenueByDate,
                dates: datesLabel
            });
        } catch (error) { 
            console.error('[API /api/admin/statistics] ОШИБКА:', error);
            res.status(500).send('Внутренняя ошибка сервера'); 
        }
    });

    app.post('/api/admin/order/delete', checkAdmin, async (req, res) => {
        try { await Order.findByIdAndDelete(req.body.orderId); res.json({ success: true }); } 
        catch (error) { 
            console.error('[API /api/admin/order/delete] ОШИБКА:', error);
            res.status(500).send('Внутренняя ошибка сервера. Пожалуйста, попробуйте позже'); 
        }
    });

    app.post('/api/admin/user/toggle-ban', checkAdmin, async (req, res) => {
        try {
            const { targetUserId, ban } = req.body;
            if (ban) await BannedUser.updateOne({ userId: targetUserId }, { userId: targetUserId }, { upsert: true });
            else await BannedUser.deleteOne({ userId: targetUserId });
            res.json({ success: true });
        } catch (error) { 
            console.error('[API /api/admin/user/toggle-ban] ОШИБКА:', error);
            res.status(500).send('Внутренняя ошибка сервера. Пожалуйста, попробуйте позже'); 
        }
    });

    app.post('/api/admin/broadcast', checkAdmin, async (req, res) => {
        try {
            const { text, imageBase64 } = req.body;
            let imageBuffer = null;
            if (imageBase64) imageBuffer = Buffer.from(imageBase64.split(',')[1], 'base64');

            const uniqueUsers = await Order.distinct('userId');
            let successCount = 0;
            let failCount = 0; 
            
            for (const uid of uniqueUsers) {
                try {
                    if (imageBuffer) await bot.telegram.sendPhoto(uid, { source: imageBuffer }, { caption: text, parse_mode: 'Markdown' });
                    else await bot.telegram.sendMessage(uid, text, { parse_mode: 'Markdown' });
                    successCount++;
                } catch(e) {
                    failCount++;
                    console.error(`[Рассылка] Ошибка отправки юзеру ${uid}:`, e.message);
                }
            }
            res.json({ success: true, count: successCount, failCount: failCount });
        } catch (error) { 
            console.error('[API /api/admin/broadcast] ОШИБКА:', error);
            res.status(500).send('Внутренняя ошибка сервера. Пожалуйста, попробуйте позже'); 
        }
    });

    app.post('/api/admin/settings', checkAdmin, async (req, res) => {
        try {
            let setting = await Settings.findOne({ key: 'max_slots' });
            res.json({ maxSlots: setting ? setting.value : 3 });
        } catch (error) {
            console.error('[API /api/admin/settings] ОШИБКА:', error);
            res.status(500).send('Внутренняя ошибка сервера. Пожалуйста, попробуйте позже'); 
        }
    });

    app.post('/api/admin/settings/update', checkAdmin, async (req, res) => {
        try {
            const { maxSlots } = req.body;
            await Settings.findOneAndUpdate({ key: 'max_slots' }, { value: parseInt(maxSlots) }, { upsert: true });
            res.json({ success: true });
        } catch (error) { 
            console.error('[API /api/admin/settings/update] ОШИБКА:', error);
            res.status(500).send('Внутренняя ошибка сервера. Пожалуйста, попробуйте позже'); 
        }
    });

    return app;
};