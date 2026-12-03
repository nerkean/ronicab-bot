// Сцены (чек об оплате, свои чаевые, готовый арт, скетч, срок) и сессии в Mongo.
const { Markup, Scenes, session } = require('telegraf');
const mongoose = require('mongoose');
const SessionModel = require('../models/Session');
const Order = require('../models/Order');
const { getUserT, getUserLang, escapeHtml } = require('../i18n');
const { notifyWaitlistMovement } = require('../services/queueService');
const { shortId, setActiveChat } = require('../services/chatService');
const { endOfDayAfter, formatDueDate } = require('../services/deadlineService');
const { MAX_DONATE_STARS, isAdmin, revisionsNote } = require('./common');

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
            { receiptSentAt: new Date(), paymentMethod: ctx.scene.session.paymentMethod || null },
            { returnDocument: 'after' }
        ) : null;
        if (!order) {
            await ctx.reply(ctx.t('cancelled'));
            return ctx.scene.leave();
        }

        const amount = order.paymentMethod === 'USDT' ? `${order.priceUsdt} USDT` : `${order.priceUah || order.price} грн`;
        await ctx.telegram.sendPhoto(process.env.ADMIN_ID, photoId, {
            caption: `💸 <b>ПРОВЕРКА ОПЛАТЫ</b>\n👤 Клиент: ${escapeHtml(order.username)}\n🎨 Арт: ${escapeHtml(order.format)} (${escapeHtml(order.color)})\n💳 Способ: ${escapeHtml(order.paymentMethod || '—')}\n💰 Сумма: ${escapeHtml(amount)}`,
            parse_mode: 'HTML',
            ...Markup.inlineKeyboard([[Markup.button.callback('✅ Подтвердить', `confirm_payment_${order.id}`)], [Markup.button.callback('❌ Отклонить', `reject_payment_${order.id}`)]])
        });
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
        const orderId = ctx.scene.session.currentOrderId;
        const photoId = ctx.message.photo[ctx.message.photo.length - 1].file_id;

        const order = mongoose.isValidObjectId(orderId) ? await Order.findOneAndUpdate(
            { _id: orderId, status: 'accepted' },
            { status: 'completed', finalImageFileId: photoId },
            { returnDocument: 'after' }
        ) : null;
        if (!order) {
            await ctx.reply('⚠️ Заказ не найден или уже не в работе.');
            return ctx.scene.leave();
        }

        const tClient = await getUserT(order.userId);
        const lang = await getUserLang(order.userId);
        await bot.telegram.sendPhoto(order.userId, photoId, {
            caption: tClient('art_ready'),
            parse_mode: 'HTML',
            ...Markup.inlineKeyboard([[Markup.button.webApp(tClient('btn_review_tip'), `${process.env.WEBAPP_URL}/review.html?orderId=${order.id}&lang=${lang}`)]])
        });

        await ctx.reply('✅ Арт успешно отправлен клиенту!');
        await ctx.scene.leave();
        await notifyWaitlistMovement(bot);
    });

    const uploadSketchScene = new Scenes.BaseScene('UPLOAD_SKETCH_SCENE');
    uploadSketchScene.enter((ctx) => ctx.reply('✏️ Отправьте скетч (ФОТО) — он уйдёт клиенту на согласование:', Markup.inlineKeyboard([[Markup.button.callback('❌ Отмена', 'cancel_sketch')]])));
    uploadSketchScene.action('cancel_sketch', (ctx) => { ctx.answerCbQuery().catch(() => {}); ctx.reply('Отправка скетча отменена.'); return ctx.scene.leave(); });
    uploadSketchScene.on('photo', async (ctx) => {
        if (!isAdmin(ctx)) return ctx.scene.leave();
        const orderId = ctx.scene.session.currentOrderId;
        const photoId = ctx.message.photo[ctx.message.photo.length - 1].file_id;

        const order = mongoose.isValidObjectId(orderId) ? await Order.findOneAndUpdate(
            { _id: orderId, status: 'accepted' },
            { sketchFileId: photoId, sketchStatus: 'sent', sketchSentAt: new Date() },
            { returnDocument: 'after' }
        ) : null;
        await ctx.scene.leave();
        if (!order) return ctx.reply('⚠️ Заказ не найден или уже не в работе.');

        const tClient = await getUserT(order.userId);
        try {
            await bot.telegram.sendPhoto(order.userId, photoId, {
                caption: tClient('sketch_sent', { orderId: shortId(order), revisionsNote: await revisionsNote(tClient, order) }),
                parse_mode: 'HTML',
                ...Markup.inlineKeyboard([
                    [Markup.button.callback(tClient('btn_sketch_approve'), `sketch_ok_${order.id}`)],
                    [Markup.button.callback(tClient('btn_sketch_fix'), `sketch_fix_${order.id}`)]
                ])
            });
        } catch (e) {
            console.error(`[Скетч] Не удалось отправить клиенту ${order.userId}:`, e.message);
            return ctx.reply('❌ Не удалось отправить скетч клиенту (возможно, он заблокировал бота).');
        }
        // Ответ клиента (правки) должен прийти именно по этому заказу
        await setActiveChat(order.userId, order.id);
        await ctx.reply(`✅ Скетч отправлен клиенту ${escapeHtml(order.username)} (#${shortId(order)}). Жду ответа.`, { parse_mode: 'HTML' });
    });

    const MAX_WORK_DAYS = 60;
    const dueDateScene = new Scenes.BaseScene('DUE_DATE_SCENE');
    dueDateScene.enter((ctx) => ctx.reply(`📅 Через сколько дней (считая от сегодня) арт будет готов? Отправьте число от 1 до ${MAX_WORK_DAYS}.`,
        Markup.inlineKeyboard([[Markup.button.callback('❌ Отмена', 'cancel_due')]])));
    dueDateScene.action('cancel_due', (ctx) => { ctx.answerCbQuery().catch(() => {}); ctx.reply('Срок не изменён.'); return ctx.scene.leave(); });
    dueDateScene.on('text', async (ctx) => {
        if (!isAdmin(ctx)) return ctx.scene.leave();
        const days = Number(ctx.message.text.trim());
        if (!Number.isInteger(days) || days < 1 || days > MAX_WORK_DAYS) return ctx.reply(`⚠️ Нужно целое число от 1 до ${MAX_WORK_DAYS}.`);

        const orderId = ctx.scene.session.currentOrderId;
        const dueDate = endOfDayAfter(days);
        const order = mongoose.isValidObjectId(orderId) ? await Order.findOneAndUpdate(
            { _id: orderId, status: 'accepted' },
            { dueDate, dueReminderSentAt: null, overdueNotifiedAt: null },
            { returnDocument: 'after' }
        ) : null;
        await ctx.scene.leave();
        if (!order) return ctx.reply('⚠️ Заказ не найден или уже не в работе.');

        try {
            const tClient = await getUserT(order.userId);
            await bot.telegram.sendMessage(order.userId, tClient('due_date_changed', { orderId: shortId(order), date: formatDueDate(tClient, dueDate) }), { parse_mode: 'HTML' });
        } catch (e) {
            console.error(`[Срок] Не удалось уведомить клиента ${order.userId}:`, e.message);
        }
        await ctx.reply(`✅ Новый срок по #${shortId(order)}: до ${dueDate.toLocaleDateString('ru-RU', { day: 'numeric', month: 'long' })}. Клиент уведомлён.`);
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
