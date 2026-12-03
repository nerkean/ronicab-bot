// Жизненный цикл заказа в чате: отмена клиентом и кнопки художницы.
// Сама логика — в services/orderActionsService.js (её же вызывает админка). Новые уведомления художнице
// приходят с кнопкой «Открыть в админке»; эти кнопки нужны для сообщений, отправленных раньше.
const { Markup } = require('telegraf');
const Order = require('../models/Order');
const { escapeHtml } = require('../i18n');
const { shortId } = require('../services/chatService');
const { notifyAdminAboutOrderEvent } = require('../services/adminNotifyService');
const actions = require('../services/orderActionsService');
const { adminOnly, findOwnOrder, editMessageSafe } = require('./common');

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

        await notifyAdminAboutOrderEvent(bot.telegram, order, '⚠️ <b>Клиент отменил заказ</b>');
        await editMessageSafe(ctx, '\n\n<b>[ ❌ ]</b>');
        ctx.answerCbQuery(ctx.t('cancelled')).catch(() => {});
    });

    // ==========================================
    // АДМИНСКИЕ КНОПКИ (все через adminOnly)
    // ==========================================
    // Кнопка → действие сервиса → пометка на сообщении (или всплывающая ошибка)
    const adminButton = (run, mark) => adminOnly(async (ctx) => {
        const result = await run(ctx);
        if (!result.ok) return ctx.answerCbQuery(result.error, { show_alert: true }).catch(() => {});
        ctx.answerCbQuery(result.message.slice(0, 190)).catch(() => {});
        await editMessageSafe(ctx, `\n\n<b>[ ${typeof mark === 'function' ? mark(result) : mark} ]</b>`);
        return result;
    });

    bot.action(/^accept_(.+)$/, adminButton((ctx) => actions.acceptOrder(bot, ctx.match[1]),
        (r) => (r.goesToWaitlist ? 'В ОЧЕРЕДЬ 🟠' : 'ОЖИДАЕТ ОПЛАТУ 🟡')));
    bot.action(/^decline_(.+)$/, adminButton((ctx) => actions.declineOrder(bot, ctx.match[1]), 'ОТКЛОНЁН 🔴'));
    bot.action(/^ban_(\d+)_(.+)$/, adminButton((ctx) => actions.banUser(bot, ctx.match[1]), 'ЗАБАНЕН ⛔'));
    bot.action(/^reject_payment_(.+)$/, adminButton((ctx) => actions.rejectPayment(bot, ctx.match[1]), 'ЧЕК ОТКЛОНЕН ❌'));

    bot.action(/^confirm_payment_(.+)$/, adminOnly(async (ctx) => {
        const result = await adminButton((c) => actions.confirmPayment(bot, c.match[1]), 'ОПЛАТА ПОДТВЕРЖДЕНА ✅')(ctx);
        if (result?.ok) await notifyAdminAboutOrderEvent(bot.telegram, result.order, '🎨 <b>Арт в работе</b>');
    }));

    // Загрузка арта/скетча и смена срока через чат: сцены (в админке — кнопками на странице заказа)
    const enterScene = (scene) => adminOnly(async (ctx) => {
        const order = await Order.findById(ctx.match[1]).catch(() => null);
        if (!order || order.status !== 'accepted') return ctx.answerCbQuery('Заказ не в работе', { show_alert: true });
        ctx.answerCbQuery().catch(() => {});
        ctx.scene.session.currentOrderId = order.id;
        return ctx.scene.enter(scene);
    });
    bot.action(/^finish_(.+)$/, enterScene('UPLOAD_ART_SCENE'));
    bot.action(/^due_change_(.+)$/, enterScene('DUE_DATE_SCENE'));

    // ==========================================
    // ВОЗВРАТ ЗВЁЗД (Telegram Stars)
    // ==========================================
    bot.action(/^refund_ask_(.+)$/, adminOnly(async (ctx) => {
        const order = await Order.findById(ctx.match[1]).catch(() => null);
        if (!actions.canRefundStars(order)) {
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
        const result = await actions.refundStars(bot, ctx.match[1]);
        ctx.answerCbQuery(result.ok ? undefined : result.error, result.ok ? undefined : { show_alert: true }).catch(() => {});
        if (!result.ok) {
            // Отказ Telegram — сообщением, чтобы художница видела причину
            if (/Telegram не принял/.test(result.error)) await ctx.reply(`❌ ${escapeHtml(result.error)}`, { parse_mode: 'HTML' });
            return;
        }
        await editMessageSafe(ctx, '\n\n<b>[ ЗВЁЗДЫ ВОЗВРАЩЕНЫ ↩️ ]</b>');
    }));
};
