// Очередь заказов: слоты, лист ожидания, таймаут неоплаченных заказов.
const { notifyAdminAboutOrderEvent } = require('./adminNotifyService');
const { Markup } = require('telegraf');
const Order = require('../models/Order');
const { getUserT } = require('../i18n');
const { getSetting } = require('./settingsService');
const { reportError } = require('./alertService');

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

// Сообщение «к оплате … выберите способ». localeKey: order_accepted | queue_reached | payment_menu | payment_reminder
async function buildPaymentRequest(t, order, localeKey, extraVars = {}) {
    const hours = await getSetting('payment_timeout_hours');
    const text = t(localeKey, {
        uah: order.priceUah || order.price,
        usdt: order.priceUsdt || '...',
        stars: order.priceStars || '...',
        hours,
        orderId: order.id.slice(-6),
        ...extraVars
    });
    return [text, { parse_mode: 'HTML', ...paymentMethodsKeyboard(t, order.id) }];
}

// Место в листе ожидания (1 — следующий). Очередь двигается по createdAt, как в promoteWaitlistUnlocked.
async function waitlistPosition(order) {
    return 1 + await Order.countDocuments({ status: 'waitlist', createdAt: { $lt: order.createdAt } });
}

// Очередь сдвинулась — каждому в листе ожидания его новое место
async function notifyWaitlistPositions(bot) {
    const waiting = await Order.find({ status: 'waitlist' }).sort({ createdAt: 1 }).select('userId createdAt');
    for (const [i, order] of waiting.entries()) {
        try {
            const tClient = await getUserT(order.userId);
            await bot.telegram.sendMessage(order.userId, tClient('waitlist_moved', { orderId: order.id.slice(-6), pos: i + 1 }), { parse_mode: 'HTML' });
        } catch (e) {
            console.error(`[Очередь] Не удалось сообщить место юзеру ${order.userId}:`, e.message);
        }
    }
}

// Без блокировки — вызывать только изнутри withQueueLock
async function promoteWaitlistUnlocked(bot) {
    const maxSlots = await getSetting('max_slots');
    let promoted = 0;
    try {
        while (await countActiveOrders() < maxSlots) {
            if (!await promoteNext(bot)) return;
            promoted++;
        }
    } finally {
        if (promoted) await notifyWaitlistPositions(bot);
    }
}

// Следующий из листа ожидания → к оплате. false — лист пуст.
async function promoteNext(bot) {
    const next = await Order.findOneAndUpdate(
        { status: 'waitlist' },
        { status: 'awaiting_payment', paymentDeadline: await paymentDeadlineFromNow(), receiptSentAt: null, paymentReminderSentAt: null },
        { sort: { createdAt: 1 }, returnDocument: 'after' }
    );
    if (!next) return false;

    try {
        const tClient = await getUserT(next.userId);
        await bot.telegram.sendMessage(next.userId, ...(await buildPaymentRequest(tClient, next, 'queue_reached')));
    } catch (e) {
        console.error(`[Очередь] Не удалось написать юзеру ${next.userId}:`, e.message);
    }
    await notifyAdminAboutOrderEvent(bot.telegram, next, '🚦 <b>Заказ из очереди перешёл к оплате</b>');
    return true;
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
            await notifyAdminAboutOrderEvent(bot.telegram, order, '⌛️ <b>Не оплачен вовремя и снят</b>');
        }

        if (overdue.length) await promoteWaitlistUnlocked(bot);
    });
}

// За сколько до конца срока напоминать: 6 ч, но не больше четверти срока
// (при сроке 4 ч напоминание придёт за час, а не сразу после принятия заказа)
const REMINDER_BEFORE_MS = 6 * 60 * 60 * 1000;
function reminderWindowMs(timeoutHours) {
    return Math.min(REMINDER_BEFORE_MS, timeoutHours * 60 * 60 * 1000 / 4);
}

// Напоминание клиентам, у которых скоро истечёт срок оплаты. Слоты не трогает, блокировка не нужна.
async function remindUnpaidOrders(bot) {
    const timeoutHours = await getSetting('payment_timeout_hours');
    const now = Date.now();
    const candidates = await Order.find({
        status: 'awaiting_payment',
        receiptSentAt: null,
        paymentReminderSentAt: null,
        paymentDeadline: { $gt: new Date(now), $lte: new Date(now + reminderWindowMs(timeoutHours)) }
    });

    for (const candidate of candidates) {
        // Атомарно помечаем, чтобы напоминание не ушло дважды
        const order = await Order.findOneAndUpdate(
            { _id: candidate._id, status: 'awaiting_payment', receiptSentAt: null, paymentReminderSentAt: null },
            { paymentReminderSentAt: new Date() },
            { returnDocument: 'after' }
        );
        if (!order) continue;

        const leftHours = Math.max(1, Math.round((order.paymentDeadline - Date.now()) / (60 * 60 * 1000)));
        try {
            const tClient = await getUserT(order.userId);
            await bot.telegram.sendMessage(order.userId, ...(await buildPaymentRequest(tClient, order, 'payment_reminder', { left: leftHours })));
        } catch (e) {
            console.error(`[Напоминание об оплате] Не удалось написать юзеру ${order.userId}:`, e.message);
        }
    }
}

// Бан: снимаем все неоплаченные заказы пользователя (оплаченные 'accepted' остаются — деньги уже получены)
// и двигаем очередь, если освободился слот.
async function declineUnpaidOrdersOf(bot, userId) {
    const freedSlot = await Order.exists({ userId, status: 'awaiting_payment' });
    await Order.updateMany({ userId, status: { $in: ['pending', 'waitlist', 'awaiting_payment'] } }, { status: 'declined' });
    if (freedSlot) await notifyWaitlistMovement(bot);
}

function startPaymentExpiryJob(bot) {
    const run = async () => {
        await remindUnpaidOrders(bot).catch(e => reportError('Напоминание об оплате', e));
        await expireUnpaidOrders(bot).catch(e => reportError('Таймаут оплаты', e));
    };
    run();
    setInterval(run, EXPIRY_CHECK_INTERVAL_MS);
}

module.exports = {
    ACTIVE_STATUSES,
    withQueueLock,
    countActiveOrders,
    waitlistPosition,
    paymentDeadlineFromNow,
    buildPaymentRequest,
    notifyWaitlistMovement,
    expireUnpaidOrders,
    remindUnpaidOrders,
    declineUnpaidOrdersOf,
    startPaymentExpiryJob
};
