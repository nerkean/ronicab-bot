// Сцены (чек об оплате, свои чаевые, готовый арт, скетч, срок) и сессии в Mongo.
const { Markup, Scenes, session } = require('telegraf');
const mongoose = require('mongoose');
const SessionModel = require('../models/Session');
const Order = require('../models/Order');
const { escapeHtml } = require('../i18n');
const { notifyAdminAboutOrderEvent } = require('../services/adminNotifyService');
const actions = require('../services/orderActionsService');
const { MAX_DONATE_STARS, isAdmin } = require('./common');

module.exports = function register(bot) {
    // ==============================================
    // СЦЕНЫ
    // ==============================================
    const paymentScene = new Scenes.BaseScene('PAYMENT_SCENE');
    paymentScene.enter((ctx) => ctx.reply(ctx.t('ask_receipt'), Markup.inlineKeyboard([[Markup.button.callback(ctx.t('cancel'), 'cancel_payment')]])));
    paymentScene.action('cancel_payment', (ctx) => { ctx.answerCbQuery().catch(() => {}); ctx.reply(ctx.t('cancelled')); return ctx.scene.leave(); });
    paymentScene.on('photo', async (ctx) => {
        const orderId = ctx.scene.session.currentOrderId;
        const photoId = ctx.message.photo[ctx.message.photo.length - 1].file_id;

        // Атомарно отмечаем, что чек прислан: с этого момента заказ не протухает по таймауту
        const order = mongoose.isValidObjectId(orderId) ? await Order.findOneAndUpdate(
            { _id: orderId, userId: ctx.from.id, status: 'awaiting_payment' },
            { receiptSentAt: new Date(), receiptFileId: photoId, paymentMethod: ctx.scene.session.paymentMethod || null },
            { returnDocument: 'after' }
        ) : null;
        if (!order) {
            await ctx.reply(ctx.t('cancelled'));
            return ctx.scene.leave();
        }

        const amount = order.paymentMethod === 'USDT' ? `${order.priceUsdt} USDT` : `${order.priceUah || order.price} ₴`;
        await notifyAdminAboutOrderEvent(ctx.telegram, order, '💸 <b>Клиент прислал чек</b>',
            [`💳 ${escapeHtml(order.paymentMethod || '—')} · ${escapeHtml(amount)}`, 'Проверьте поступление и подтвердите оплату в админке.']);
        await ctx.reply(ctx.t('receipt_sent'));
        return ctx.scene.leave();
    });

    const customTipScene = new Scenes.BaseScene('CUSTOM_TIP_SCENE');
    customTipScene.enter((ctx) => ctx.reply(ctx.t('enter_amount'), Markup.inlineKeyboard([[Markup.button.callback(ctx.t('cancel'), 'cancel_tip')]])));
    customTipScene.action('cancel_tip', (ctx) => { ctx.answerCbQuery().catch(() => {}); ctx.reply(ctx.t('cancelled')); return ctx.scene.leave(); });
    customTipScene.on('text', async (ctx) => {
        const amount = parseInt(ctx.message.text, 10);
        if (isNaN(amount) || amount < 1 || amount > MAX_DONATE_STARS) return ctx.reply('⚠️ ' + ctx.t('enter_amount'));
        await ctx.replyWithInvoice({ title: 'Поддержка 🎨', description: 'Thank you!', payload: `donate_${ctx.from.id}_${Date.now()}`, provider_token: '', currency: 'XTR', prices: [{ label: 'Donate', amount: amount }] });
        return ctx.scene.leave();
    });

    const uploadArtScene = new Scenes.BaseScene('UPLOAD_ART_SCENE');
    uploadArtScene.enter((ctx) => ctx.reply('📸 Пожалуйста, отправьте готовый арт (ФОТО) для передачи клиенту:', Markup.inlineKeyboard([[Markup.button.callback('❌ Отмена', 'cancel_upload')]])));
    uploadArtScene.action('cancel_upload', (ctx) => { ctx.answerCbQuery().catch(() => {}); ctx.reply('Загрузка арта отменена.'); return ctx.scene.leave(); });
    uploadArtScene.on('photo', async (ctx) => {
        if (!isAdmin(ctx)) return ctx.scene.leave();
        const photoId = ctx.message.photo[ctx.message.photo.length - 1].file_id;
        const orderId = ctx.scene.session.currentOrderId; // до leave(): при выходе сессия сцены очищается
        await ctx.scene.leave();
        const result = await actions.completeOrder(bot, orderId, photoId);
        await ctx.reply(result.ok ? '✅ Арт успешно отправлен клиенту!' : `⚠️ ${result.error}`);
    });

    const uploadSketchScene = new Scenes.BaseScene('UPLOAD_SKETCH_SCENE');
    uploadSketchScene.enter((ctx) => ctx.reply('✏️ Отправьте скетч (ФОТО) - он уйдёт клиенту на согласование:', Markup.inlineKeyboard([[Markup.button.callback('❌ Отмена', 'cancel_sketch')]])));
    uploadSketchScene.action('cancel_sketch', (ctx) => { ctx.answerCbQuery().catch(() => {}); ctx.reply('Отправка скетча отменена.'); return ctx.scene.leave(); });
    uploadSketchScene.on('photo', async (ctx) => {
        if (!isAdmin(ctx)) return ctx.scene.leave();
        const photoId = ctx.message.photo[ctx.message.photo.length - 1].file_id;
        const orderId = ctx.scene.session.currentOrderId; // до leave(): при выходе сессия сцены очищается
        await ctx.scene.leave();
        const result = await actions.sendSketch(bot, orderId, photoId);
        await ctx.reply(result.ok ? `✅ ${escapeHtml(result.message)}` : `❌ ${escapeHtml(result.error)}`, { parse_mode: 'HTML' });
    });

    const MAX_WORK_DAYS = actions.MAX_DUE_DAYS;
    const dueDateScene = new Scenes.BaseScene('DUE_DATE_SCENE');
    dueDateScene.enter((ctx) => ctx.reply(`📅 Через сколько дней (считая от сегодня) арт будет готов? Отправьте число от 1 до ${MAX_WORK_DAYS}.`,
        Markup.inlineKeyboard([[Markup.button.callback('❌ Отмена', 'cancel_due')]])));
    dueDateScene.action('cancel_due', (ctx) => { ctx.answerCbQuery().catch(() => {}); ctx.reply('Срок не изменён.'); return ctx.scene.leave(); });
    dueDateScene.on('text', async (ctx) => {
        if (!isAdmin(ctx)) return ctx.scene.leave();
        const days = Number(ctx.message.text.trim());
        if (!Number.isInteger(days) || days < 1 || days > MAX_WORK_DAYS) return ctx.reply(`⚠️ Нужно целое число от 1 до ${MAX_WORK_DAYS}.`);

        const orderId = ctx.scene.session.currentOrderId; // до leave(): при выходе сессия сцены очищается
        await ctx.scene.leave();
        const result = await actions.changeDueDate(bot, orderId, days);
        await ctx.reply(result.ok ? `✅ ${result.message}` : `⚠️ ${result.error}`);
    });

    const stage = new Scenes.Stage([paymentScene, customTipScene, uploadArtScene, uploadSketchScene, dueDateScene]);

    // Сессии в Mongo. Пишем в базу только если сессия реально изменилась за апдейт:
    // Telegraf вызывает set после каждого апдейта, даже когда ничего не поменялось.
    const sessionSnapshots = new Map();
    const store = {
        get: async (key) => {
            const sessionDoc = await SessionModel.findOne({ key });
            const data = sessionDoc ? sessionDoc.data : undefined;
            sessionSnapshots.set(key, JSON.stringify(data ?? null));
            return data;
        },
        set: async (key, value) => {
            const snapshot = sessionSnapshots.get(key);
            sessionSnapshots.delete(key);
            if (snapshot !== undefined && snapshot === JSON.stringify(value ?? null)) return;
            await SessionModel.updateOne({ key }, { data: value }, { upsert: true });
        },
        delete: async (key) => {
            sessionSnapshots.delete(key);
            await SessionModel.deleteOne({ key });
        }
    };

    bot.use(session({ store }));
    bot.use(stage.middleware());
};
