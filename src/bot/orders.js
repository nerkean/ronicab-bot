// Жизненный цикл заказа: отмена клиентом, кнопки художницы (принять/отклонить/бан/оплата/готово), срок, возврат Stars.
const { Markup } = require('telegraf');
const mongoose = require('mongoose');
const Order = require('../models/Order');
const BannedUser = require('../models/BannedUser');
const { getUserT, escapeHtml } = require('../i18n');
const { getSetting } = require('../services/settingsService');
const { withQueueLock, countActiveOrders, paymentDeadlineFromNow, buildPaymentRequest, notifyWaitlistMovement, declineUnpaidOrdersOf } = require('../services/queueService');
const { shortId, setActiveChat } = require('../services/chatService');
const { dueDateFromNow, formatDueDate } = require('../services/deadlineService');
const { adminOnly, findOwnOrder, editMessageSafe, workKeyboard } = require('./common');

module.exports = function register(bot) {
    // ==========================================
    // КЛИЕНТ: ОТМЕНА ЗАКАЗА
    // ==========================================
    bot.action(/^client_cancel_(.+)$/, async (ctx) => {
        const order = await findOwnOrder(ctx, ctx.match[1], ['pending', 'waitlist']);
        if (!order) return ctx.answerCbQuery();

        const updated = await Order.findOneAndUpdate(
            { _id: order._id, status: { $in: ['pending', 'waitlist'] } },
            { status: 'cancelled_by_client' }
        );
        if (!updated) return ctx.answerCbQuery();

        await bot.telegram.sendMessage(process.env.ADMIN_ID, `⚠️ <b>ОТМЕНА ЗАКАЗА</b>\nКлиент ${escapeHtml(order.username)} отменил заказ.`, { parse_mode: 'HTML' });
        await editMessageSafe(ctx, '\n\n<b>[ ❌ ]</b>');
        ctx.answerCbQuery(ctx.t('cancelled')).catch(() => {});
    });

    // ==========================================
    // АДМИНСКИЕ КНОПКИ (все через adminOnly)
    // ==========================================
    bot.action(/^accept_(.+)$/, adminOnly(async (ctx) => {
        try {
            // Под блокировкой очереди: подсчёт слотов и смена статуса не пересекаются с другими операциями
            const result = await withQueueLock(async () => {
                const order = await Order.findById(ctx.match[1]);
                if (!order || order.status !== 'pending') return null;

                const maxSlots = await getSetting('max_slots');
                const goesToWaitlist = !order.isUrgent && await countActiveOrders() >= maxSlots;
                const update = goesToWaitlist
                    ? { status: 'waitlist' }
                    : { status: 'awaiting_payment', paymentDeadline: await paymentDeadlineFromNow(), receiptSentAt: null, paymentReminderSentAt: null };

                const updated = await Order.findOneAndUpdate({ _id: order._id, status: 'pending' }, update, { returnDocument: 'after' });
                return updated && { order: updated, goesToWaitlist };
            });
            if (!result) return ctx.answerCbQuery('Обработан!', { show_alert: true });

            const { order, goesToWaitlist } = result;
            const tClient = await getUserT(order.userId);
            if (goesToWaitlist) {
                await editMessageSafe(ctx, '\n\n<b>[ В ОЧЕРЕДЬ 🟠 ]</b>');
                await bot.telegram.sendMessage(order.userId, tClient('order_queued'), { parse_mode: 'HTML' });
            } else {
                await editMessageSafe(ctx, '\n\n<b>[ ОЖИДАЕТ ОПЛАТУ 🟡 ]</b>');
                await bot.telegram.sendMessage(order.userId, ...(await buildPaymentRequest(tClient, order, 'order_accepted')));
            }
            ctx.answerCbQuery('Принят!').catch(() => {});
        } catch (error) {
            console.error('Ошибка в action accept:', error.message);
            ctx.answerCbQuery('Ошибка! Возможно, юзер заблокировал бота.', { show_alert: true }).catch(() => {});
        }
    }));

    bot.action(/^decline_(.+)$/, adminOnly(async (ctx) => {
        const order = await Order.findOneAndUpdate({ _id: ctx.match[1], status: 'pending' }, { status: 'declined' });
        if (!order) return ctx.answerCbQuery('Обработан!', { show_alert: true });

        ctx.answerCbQuery('Отклонен').catch(() => {});
        try {
            const tClient = await getUserT(order.userId);
            await bot.telegram.sendMessage(order.userId, tClient('order_declined'));
            await editMessageSafe(ctx, '\n\n<b>[ ОТКЛОНЁН 🔴 ]</b>');
        } catch (error) {
            console.error('Ошибка в action decline:', error.message);
            await editMessageSafe(ctx, '\n\n<b>[ ОТКЛОНЁН 🔴 (Бот заблокирован юзером) ]</b>');
        }
    }));

    bot.action(/^ban_(\d+)_(.+)$/, adminOnly(async (ctx) => {
        const userId = Number(ctx.match[1]);
        await BannedUser.updateOne({ userId }, { userId }, { upsert: true });
        await declineUnpaidOrdersOf(bot, userId);
        try {
            const tClient = await getUserT(userId);
            await bot.telegram.sendMessage(userId, tClient('user_banned'));
        } catch (e) {
            console.error(`[Бан] Не удалось уведомить юзера ${userId}:`, e.message);
        }
        await editMessageSafe(ctx, '\n\n<b>[ ЗАБАНЕН ⛔ ]</b>');
        ctx.answerCbQuery('Забанен').catch(() => {});
    }));

    bot.action(/^confirm_payment_(.+)$/, adminOnly(async (ctx) => {
        // Атомарно: подтверждаем только неоплаченный заказ (защита от двойного нажатия)
        const dueDate = await dueDateFromNow();
        const order = await Order.findOneAndUpdate(
            { _id: ctx.match[1], status: 'awaiting_payment' },
            { status: 'accepted', dueDate, dueReminderSentAt: null, overdueNotifiedAt: null }
        );
        if (!order) return ctx.answerCbQuery('Заказ уже обработан или не ждёт оплату', { show_alert: true });

        ctx.answerCbQuery('Оплата подтверждена').catch(() => {});
        await editMessageSafe(ctx, '\n\n<b>[ ОПЛАТА ПОДТВЕРЖДЕНА ✅ ]</b>');
        await ctx.telegram.sendMessage(process.env.ADMIN_ID, `🎨 Арт в работе! ${escapeHtml(order.username)} · #${shortId(order)}`, { parse_mode: 'HTML', ...workKeyboard(order.id) });
        try {
            const tClient = await getUserT(order.userId);
            await setActiveChat(order.userId, order.id);
            await bot.telegram.sendMessage(order.userId,
                tClient('payment_confirmed') + '\n\n' + tClient('due_date_info', { date: formatDueDate(tClient, dueDate) }), { parse_mode: 'HTML' });
        } catch (e) {
            console.error(`[Оплата] Не удалось уведомить юзера ${order.userId}:`, e.message);
        }
    }));

    bot.action(/^reject_payment_(.+)$/, adminOnly(async (ctx) => {
        // Чек отклонён: клиент может прислать новый, таймер оплаты запускается заново
        const order = await Order.findOneAndUpdate(
            { _id: ctx.match[1], status: 'awaiting_payment' },
            { receiptSentAt: null, paymentDeadline: await paymentDeadlineFromNow(), paymentReminderSentAt: null },
            { returnDocument: 'after' }
        );
        if (!order) return ctx.answerCbQuery('Заказ уже обработан', { show_alert: true });

        ctx.answerCbQuery('Чек отклонён').catch(() => {});
        await editMessageSafe(ctx, '\n\n<b>[ ЧЕК ОТКЛОНЕН ❌ ]</b>');
        const tClient = await getUserT(order.userId);
        await bot.telegram.sendMessage(order.userId, tClient('payment_rejected'), { parse_mode: 'HTML', ...Markup.inlineKeyboard([[Markup.button.callback(tClient('btn_retry'), `pay_${order.id}`)]]) });
    }));

    bot.action(/^finish_(.+)$/, adminOnly(async (ctx) => {
        const order = await Order.findById(ctx.match[1]);
        if (!order || order.status !== 'accepted') return ctx.answerCbQuery('Заказ не в работе', { show_alert: true });

        ctx.answerCbQuery().catch(() => {});
        ctx.scene.session.currentOrderId = order.id;
        await editMessageSafe(ctx, '\n\n<b>[ ОЖИДАЕМ ЗАГРУЗКУ АРТА ⏳ ]</b>');
        return ctx.scene.enter('UPLOAD_ART_SCENE');
    }));

    bot.action(/^due_change_(.+)$/, adminOnly(async (ctx) => {
        const order = mongoose.isValidObjectId(ctx.match[1]) ? await Order.findById(ctx.match[1]) : null;
        if (!order || order.status !== 'accepted') return ctx.answerCbQuery('Заказ не в работе', { show_alert: true });
        ctx.answerCbQuery().catch(() => {});
        ctx.scene.session.currentOrderId = order.id;
        return ctx.scene.enter('DUE_DATE_SCENE');
    }));

    // ==========================================
    // ВОЗВРАТ ЗВЁЗД (Telegram Stars)
    // ==========================================
    // Возвращать можно заказ в работе или завершённый, оплаченный звёздами, у которого сохранён ID платежа
    const REFUNDABLE_STATUSES = ['accepted', 'completed'];

    bot.action(/^refund_ask_(.+)$/, adminOnly(async (ctx) => {
        const order = mongoose.isValidObjectId(ctx.match[1]) ? await Order.findById(ctx.match[1]) : null;
        if (!order || order.paymentMethod !== 'STARS' || !order.starsChargeId || !REFUNDABLE_STATUSES.includes(order.status)) {
            return ctx.answerCbQuery('Возврат недоступен: заказ не оплачен звёздами или уже закрыт', { show_alert: true });
        }
        ctx.answerCbQuery().catch(() => {});
        await ctx.reply(
            `⚠️ Вернуть <b>${order.priceStars} ⭐️</b> клиенту ${escapeHtml(order.username)} и отменить заказ #${shortId(order)}?`,
            { parse_mode: 'HTML', ...Markup.inlineKeyboard([
                [Markup.button.callback('✅ Да, вернуть звёзды', `refund_yes_${order.id}`)],
                [Markup.button.callback('Отмена', 'refund_no')]
            ]) });
    }));

    bot.action('refund_no', adminOnly(async (ctx) => {
        ctx.answerCbQuery().catch(() => {});
        await editMessageSafe(ctx, '\n\n<b>[ ВОЗВРАТ ОТМЕНЁН ]</b>');
    }));

    bot.action(/^refund_yes_(.+)$/, adminOnly(async (ctx) => {
        if (!mongoose.isValidObjectId(ctx.match[1])) return ctx.answerCbQuery();
        // Сначала атомарно помечаем заказ, чтобы двойное нажатие не вызвало два возврата
        const before = await Order.findOneAndUpdate(
            { _id: ctx.match[1], status: { $in: REFUNDABLE_STATUSES }, paymentMethod: 'STARS', starsChargeId: { $ne: null } },
            { status: 'refunded' }
        );
        if (!before) return ctx.answerCbQuery('Заказ уже обработан', { show_alert: true });
        ctx.answerCbQuery().catch(() => {});

        try {
            await ctx.telegram.callApi('refundStarPayment', { user_id: before.userId, telegram_payment_charge_id: before.starsChargeId });
        } catch (e) {
            // Telegram отказал — возвращаем заказ в прежний статус
            await Order.updateOne({ _id: before._id, status: 'refunded' }, { status: before.status });
            console.error(`[Возврат Stars] Заказ ${before.id}:`, e.description || e.message);
            return ctx.reply(`❌ Telegram не принял возврат: ${escapeHtml(e.description || e.message)}\nЗаказ остался в статусе «${escapeHtml(before.status)}».`, { parse_mode: 'HTML' });
        }

        await editMessageSafe(ctx, '\n\n<b>[ ЗВЁЗДЫ ВОЗВРАЩЕНЫ ↩️ ]</b>');
        try {
            const tClient = await getUserT(before.userId);
            await bot.telegram.sendMessage(before.userId, tClient('order_refunded', { orderId: shortId(before), stars: before.priceStars }), { parse_mode: 'HTML' });
        } catch (e) {
            console.error(`[Возврат Stars] Не удалось уведомить клиента ${before.userId}:`, e.message);
        }
        // Заказ был в работе — освободился слот
        if (before.status === 'accepted') await notifyWaitlistMovement(bot);
    }));
};
