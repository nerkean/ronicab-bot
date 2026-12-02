// Очередь заказов: слоты, лист ожидания, таймаут неоплаченных заказов.
const { Markup } = require('telegraf');
const Order = require('./models/Order');
const { getUserT, escapeHtml } = require('./i18n');
const { getSetting } = require('./settingsService');

// Статусы, которые занимают слот
const ACTIVE_STATUSES = ['accepted', 'awaiting_payment'];
const EXPIRY_CHECK_INTERVAL_MS = 10 * 60 * 1000;

// Все операции, которые считают слоты и меняют статусы очереди, выполняются строго по одной,
// иначе два одновременных «Принять» могут занять больше слотов, чем max_slots.
// Работает в рамках одного процесса (pm2 запускает бота одним инстансом).
let queueLock = Promise.resolve();
function withQueueLock(fn) {
    const run = queueLock.then(fn, fn);
    queueLock = run.catch(() => {});
    return run;
}

async function countActiveOrders() {
    return Order.countDocuments({ status: { $in: ACTIVE_STATUSES } });
}

async function paymentDeadlineFromNow() {
    const hours = await getSetting('payment_timeout_hours');
    return new Date(Date.now() + hours * 60 * 60 * 1000);
}

function paymentMethodsKeyboard(t, orderId) {
    return Markup.inlineKeyboard([
        [Markup.button.callback(t('btn_method_uah'), `method_uah_${orderId}`)],
        [Markup.button.callback(t('btn_method_usdt'), `method_usdt_${orderId}`)],
        [Markup.button.callback(t('btn_method_stars'), `method_stars_${orderId}`)]
    ]);
}

// Сообщение «к оплате … выберите способ». localeKey: order_accepted | queue_reached | payment_menu
async function buildPaymentRequest(t, order, localeKey) {
    const hours = await getSetting('payment_timeout_hours');
    const text = t(localeKey, {
        uah: order.priceUah || order.price,
        usdt: order.priceUsdt || '...',
        stars: order.priceStars || '...',
        hours
    });
    return [text, { parse_mode: 'HTML', ...paymentMethodsKeyboard(t, order.id) }];
}

// Без блокировки — вызывать только изнутри withQueueLock
async function promoteWaitlistUnlocked(bot) {
    const maxSlots = await getSetting('max_slots');
    while (await countActiveOrders() < maxSlots) {
        const next = await Order.findOneAndUpdate(
            { status: 'waitlist' },
            { status: 'awaiting_payment', paymentDeadline: await paymentDeadlineFromNow(), receiptSentAt: null },
            { sort: { createdAt: 1 }, returnDocument: 'after' }
        );
        if (!next) return;

        try {
            const tClient = await getUserT(next.userId);
            await bot.telegram.sendMessage(next.userId, ...(await buildPaymentRequest(tClient, next, 'queue_reached')));
        } catch (e) {
            console.error(`[Очередь] Не удалось написать юзеру ${next.userId}:`, e.message);
        }
        await bot.telegram.sendMessage(process.env.ADMIN_ID,
            `🚨 <b>ЗАКАЗ ИЗ ОЧЕРЕДИ ПЕРЕШЕЛ К ОПЛАТЕ!</b>\n👤 ${escapeHtml(next.username)}`, { parse_mode: 'HTML' });
    }
}

// Освободился слот (заказ завершён/отменён/удалён/просрочен) — двигаем очередь
function notifyWaitlistMovement(bot) {
    return withQueueLock(() => promoteWaitlistUnlocked(bot));
}

// Заказы, не оплаченные за payment_timeout_hours, освобождают слот.
// Если клиент уже прислал чек (receiptSentAt), заказ ждёт решения админа и не протухает.
function expireUnpaidOrders(bot) {
    return withQueueLock(async () => {
        const overdue = await Order.find({
            status: 'awaiting_payment',
            receiptSentAt: null,
            paymentDeadline: { $ne: null, $lt: new Date() }
        });

        for (const candidate of overdue) {
            const order = await Order.findOneAndUpdate(
                { _id: candidate._id, status: 'awaiting_payment', receiptSentAt: null },
                { status: 'expired' },
                { returnDocument: 'after' }
            );
            if (!order) continue;

            try {
                const tClient = await getUserT(order.userId);
                await bot.telegram.sendMessage(order.userId, tClient('order_expired', { orderId: order.id.slice(-6) }), { parse_mode: 'HTML' });
            } catch (e) {
                console.error(`[Таймаут оплаты] Не удалось написать юзеру ${order.userId}:`, e.message);
            }
            await bot.telegram.sendMessage(process.env.ADMIN_ID,
                `⌛️ <b>Заказ не оплачен вовремя и снят</b>\n👤 ${escapeHtml(order.username)} · #${order.id.slice(-6)}`, { parse_mode: 'HTML' });
        }

        if (overdue.length) await promoteWaitlistUnlocked(bot);
    });
}

// Бан: снимаем все неоплаченные заказы пользователя (оплаченные 'accepted' остаются — деньги уже получены)
// и двигаем очередь, если освободился слот.
async function declineUnpaidOrdersOf(bot, userId) {
    const freedSlot = await Order.exists({ userId, status: 'awaiting_payment' });
    await Order.updateMany({ userId, status: { $in: ['pending', 'waitlist', 'awaiting_payment'] } }, { status: 'declined' });
    if (freedSlot) await notifyWaitlistMovement(bot);
}

function startPaymentExpiryJob(bot) {
    const run = () => expireUnpaidOrders(bot).catch(e => console.error('[Таймаут оплаты] Ошибка:', e));
    run();
    setInterval(run, EXPIRY_CHECK_INTERVAL_MS);
}

module.exports = {
    ACTIVE_STATUSES,
    withQueueLock,
    countActiveOrders,
    paymentDeadlineFromNow,
    buildPaymentRequest,
    notifyWaitlistMovement,
    expireUnpaidOrders,
    declineUnpaidOrdersOf,
    startPaymentExpiryJob
};
