// Оплата: кнопки способов оплаты у клиента, Telegram Stars (pre_checkout_query, successful_payment).
const mongoose = require('mongoose');
const Order = require('../models/Order');
const { escapeHtml } = require('../i18n');
const { getSetting } = require('../services/settingsService');
const { buildPaymentRequest } = require('../services/queueService');
const { setActiveChat } = require('../services/chatService');
const { dueDateFromNow, formatDueDate } = require('../services/deadlineService');
const { findOwnOrder, workKeyboard } = require('./common');

module.exports = function register(bot) {
    // ==========================================
    // КЛИЕНТСКИЕ КНОПКИ ОПЛАТЫ (только свой заказ в статусе awaiting_payment)
    // ==========================================
    bot.action(/^method_uah_(.+)$/, async (ctx) => {
        const order = await findOwnOrder(ctx, ctx.match[1], ['awaiting_payment']);
        if (!order) return ctx.answerCbQuery(ctx.t('cancelled'), { show_alert: true });
        const card = await getSetting('payment_card');
        if (!card) return ctx.answerCbQuery(ctx.t('pay_details_missing'), { show_alert: true });
        ctx.answerCbQuery().catch(() => {});

        ctx.scene.session.currentOrderId = order.id;
        ctx.scene.session.paymentMethod = 'UAH';
        await ctx.reply(ctx.t('pay_uah_details', { uah: order.priceUah || order.price, card: escapeHtml(card) }), { parse_mode: 'HTML' });
        return ctx.scene.enter('PAYMENT_SCENE');
    });

    bot.action(/^method_usdt_(.+)$/, async (ctx) => {
        const order = await findOwnOrder(ctx, ctx.match[1], ['awaiting_payment']);
        if (!order) return ctx.answerCbQuery(ctx.t('cancelled'), { show_alert: true });
        const wallet = await getSetting('usdt_wallet');
        if (!wallet) return ctx.answerCbQuery(ctx.t('pay_details_missing'), { show_alert: true });
        ctx.answerCbQuery().catch(() => {});

        ctx.scene.session.currentOrderId = order.id;
        ctx.scene.session.paymentMethod = 'USDT';
        await ctx.reply(ctx.t('pay_usdt_details', { usdt: order.priceUsdt, wallet: escapeHtml(wallet) }), { parse_mode: 'HTML' });
        return ctx.scene.enter('PAYMENT_SCENE');
    });

    bot.action(/^method_stars_(.+)$/, async (ctx) => {
        const order = await findOwnOrder(ctx, ctx.match[1], ['awaiting_payment']);
        if (!order || !order.priceStars) return ctx.answerCbQuery(ctx.t('cancelled'), { show_alert: true });
        ctx.answerCbQuery().catch(() => {});

        await ctx.replyWithInvoice({
            title: ctx.t('pay_stars_title'),
            description: ctx.t('pay_stars_desc', { orderId: order.id.slice(-6) }),
            payload: `payorder_${order.id}`,
            provider_token: '',
            currency: 'XTR',
            prices: [{ label: ctx.t('pay_stars_label'), amount: order.priceStars }]
        });
    });

    bot.action(/^pay_(.+)$/, async (ctx) => {
        const order = await findOwnOrder(ctx, ctx.match[1], ['awaiting_payment']);
        if (!order) return ctx.answerCbQuery(ctx.t('cancelled'), { show_alert: true });
        ctx.answerCbQuery().catch(() => {});
        await ctx.reply(...(await buildPaymentRequest(ctx.t, order, 'payment_menu')));
    });

    // ==========================================
    // TELEGRAM STARS
    // ==========================================
    // Последний шанс отказать до списания звёзд: проверяем, что заказ ещё ждёт оплату и сумма совпадает.
    bot.on('pre_checkout_query', async (ctx) => {
        const q = ctx.preCheckoutQuery;
        try {
            if (q.invoice_payload.startsWith('payorder_')) {
                const orderId = q.invoice_payload.slice('payorder_'.length);
                const order = mongoose.isValidObjectId(orderId) ? await Order.findById(orderId) : null;
                const ok = order
                    && order.userId === q.from.id
                    && order.status === 'awaiting_payment'
                    && q.currency === 'XTR'
                    && q.total_amount === order.priceStars;
                if (!ok) return ctx.answerPreCheckoutQuery(false, 'Заказ уже оплачен, отменён или сумма изменилась / Order is no longer awaiting payment');
            }
            return ctx.answerPreCheckoutQuery(true);
        } catch (e) {
            console.error('[pre_checkout_query] Ошибка:', e);
            return ctx.answerPreCheckoutQuery(false, 'Ошибка сервера, попробуйте позже / Server error');
        }
    });

    bot.on('successful_payment', async (ctx) => {
        const payment = ctx.message.successful_payment;
        const pl = payment.invoice_payload;
        const amt = payment.total_amount;
        const payer = ctx.from.username ? '@' + ctx.from.username : String(ctx.from.id);

        if (pl.startsWith('tip_')) {
            const orderId = pl.slice('tip_'.length);
            if (mongoose.isValidObjectId(orderId)) await Order.findByIdAndUpdate(orderId, { $inc: { tipAmount: amt } });
            await ctx.reply(ctx.t('thanks_tip', { amount: amt }));
            await bot.telegram.sendMessage(process.env.ADMIN_ID, `💸 <b>ЧАЕВЫЕ!</b> ${amt} ⭐️ от ${escapeHtml(payer)}`, { parse_mode: 'HTML' });
        } else if (pl.startsWith('donate_')) {
            await ctx.reply(ctx.t('thanks_donate', { amount: amt }));
            await bot.telegram.sendMessage(process.env.ADMIN_ID, `💸 <b>ДОНАТ!</b> ${amt} ⭐️ от ${escapeHtml(payer)}`, { parse_mode: 'HTML' });
        } else if (pl.startsWith('payorder_')) {
            const orderId = pl.slice('payorder_'.length);
            // 'expired' тоже принимаем: заказ мог протухнуть в те секунды, пока клиент платил — деньги уже списаны
            const dueDate = await dueDateFromNow();
            const order = mongoose.isValidObjectId(orderId) ? await Order.findOneAndUpdate(
                { _id: orderId, userId: ctx.from.id, status: { $in: ['awaiting_payment', 'expired'] } },
                { status: 'accepted', paymentMethod: 'STARS', starsChargeId: payment.telegram_payment_charge_id, dueDate, dueReminderSentAt: null, overdueNotifiedAt: null }
            ) : null;

            if (!order) {
                // Звёзды уже списаны, но заказ не в нужном статусе — разбираться вручную
                await bot.telegram.sendMessage(process.env.ADMIN_ID,
                    `⚠️ <b>ОПЛАТА ЗВЕЗДАМИ ТРЕБУЕТ ПРОВЕРКИ!</b>\nЗаказ #${escapeHtml(orderId.slice(-6))} не ждал оплату, но пришло ${amt} XTR от ${escapeHtml(payer)}.\nCharge ID: <code>${escapeHtml(payment.telegram_payment_charge_id)}</code>`,
                    { parse_mode: 'HTML' });
                return;
            }

            await setActiveChat(order.userId, order.id);
            await ctx.reply(ctx.t('stars_success') + '\n\n' + ctx.t('due_date_info', { date: formatDueDate(ctx.t, dueDate) }), { parse_mode: 'HTML' });
            await bot.telegram.sendMessage(process.env.ADMIN_ID, `⭐️ <b>ОПЛАТА ЗВЕЗДАМИ!</b>\nЗаказ #${order.id.slice(-6)} (${escapeHtml(order.username)}) автоматически подтвержден (${amt} XTR). Арт в работе.`,
                { parse_mode: 'HTML', ...workKeyboard(order.id, { paidWithStars: true }) }
            );
        }
    });
};
