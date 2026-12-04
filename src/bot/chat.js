// Скетч и анонимная переписка клиент ↔ художница. registerRelay подключать ПОСЛЕДНИМ.
const { Markup } = require('telegraf');
const mongoose = require('mongoose');
const Order = require('../models/Order');
const { getUserT, escapeHtml } = require('../i18n');
const { getSetting } = require('../services/settingsService');
const { CHAT_STATUSES, shortId, messageKind, relayMessage, rememberAdminMessages, findOrderByAdminMessage, setActiveChat, getActiveChat, adminReplyKeyboard, adminHeader, sendAdminOrderMessage, markDelivered } = require('../services/chatService');
const { openAdminChat, sendQuickReply } = require('../services/orderActionsService');
const { isAdmin, adminOnly, findOwnOrder } = require('./common');
const { getVacation, formatVacationDate, claimAutoreply } = require('../services/vacationService');

// Художница в отпуске — клиенту автоответ (не чаще раза в 12 ч). Сообщение до неё всё равно дошло.
async function vacationAutoreply(ctx) {
    const vacation = await getVacation();
    if (!vacation || !(await claimAutoreply(ctx.from.id))) return;
    const lines = [ctx.t('vacation_autoreply', { date: formatVacationDate(ctx.t, vacation.until) })];
    if (vacation.note) lines.push(`<i>${escapeHtml(vacation.note)}</i>`);
    await ctx.reply(lines.join('\n\n'), { parse_mode: 'HTML' });
}

// Клиент → художница
async function relayFromClient(ctx) {
    const msg = ctx.message;
    let order = null;
    const activeId = await getActiveChat(ctx.from.id);
    if (activeId) order = await findOwnOrder(ctx, activeId, CHAT_STATUSES);

    if (!order) {
        const open = await Order.find({ userId: ctx.from.id, status: { $in: CHAT_STATUSES } }).sort({ createdAt: -1 }).limit(10);
        if (!open.length) {
            if (activeId) await setActiveChat(ctx.from.id, null);
            return ctx.reply(ctx.t('chat_no_orders'));
        }
        if (open.length > 1) {
            const buttons = open.map(o => [Markup.button.callback(`#${shortId(o)} · ${o.format || ''}`, `chat_open_${o.id}`)]);
            return ctx.reply(ctx.t('chat_choose_order'), Markup.inlineKeyboard(buttons));
        }
        order = open[0];
        await setActiveChat(ctx.from.id, order.id);
    }

    if (!messageKind(msg)) return ctx.reply(ctx.t('chat_unsupported'));

    const label = order.sketchStatus === 'revision_requested' ? '✏️ Правки' : '💬';
    const ids = await relayMessage(ctx.telegram, msg, process.env.ADMIN_ID, adminHeader(order, label), adminReplyKeyboard(order));
    await rememberAdminMessages(order.id, ids);
    await markDelivered(ctx.telegram, ctx.chat.id, msg.message_id);
    await vacationAutoreply(ctx);
}

// Художница → клиент
async function relayFromAdmin(ctx) {
    const msg = ctx.message;
    let order = null;
    if (msg.reply_to_message) order = await findOrderByAdminMessage(msg.reply_to_message.message_id);
    if (!order) {
        const activeId = await getActiveChat(ctx.from.id);
        if (activeId && mongoose.isValidObjectId(activeId)) order = await Order.findById(activeId);
    }
    if (!order) {
        return ctx.reply('ℹ️ Чтобы написать клиенту, ответьте свайпом на его сообщение или нажмите «💬 Написать клиенту» / «↩️ Ответить».');
    }
    if (!CHAT_STATUSES.includes(order.status)) {
        return ctx.reply(`⚠️ Заказ #${shortId(order)} уже закрыт (${escapeHtml(order.status)}) - сообщение не отправлено.`);
    }
    if (!messageKind(msg)) return ctx.reply('⚠️ Такой тип сообщения не пересылается. Отправьте текст, фото, файл, голосовое или видео.');

    const tClient = await getUserT(order.userId);
    try {
        await relayMessage(ctx.telegram, msg, order.userId, tClient('chat_from_artist', { orderId: shortId(order) }));
    } catch (e) {
        console.error(`[Чат] Не удалось доставить клиенту ${order.userId}:`, e.message);
        return ctx.reply('❌ Не доставлено: возможно, клиент заблокировал бота.');
    }
    // Ответ клиента должен вернуться по этому же заказу
    await setActiveChat(order.userId, order.id);
    await markDelivered(ctx.telegram, ctx.chat.id, msg.message_id);
}

module.exports = function register(bot) {
    // ==========================================
    // СКЕТЧ (клиент одобряет или просит правки)
    // ==========================================
    bot.action(/^sketch_upload_(.+)$/, adminOnly(async (ctx) => {
        const order = mongoose.isValidObjectId(ctx.match[1]) ? await Order.findById(ctx.match[1]) : null;
        if (!order || order.status !== 'accepted') return ctx.answerCbQuery('Заказ не в работе', { show_alert: true });
        ctx.answerCbQuery().catch(() => {});
        ctx.scene.session.currentOrderId = order.id;
        return ctx.scene.enter('UPLOAD_SKETCH_SCENE');
    }));

    bot.action(/^sketch_ok_(.+)$/, async (ctx) => {
        const own = await findOwnOrder(ctx, ctx.match[1], ['accepted']);
        // Атомарно: одобрить можно только скетч, который ждёт ответа (защита от двойного нажатия)
        const order = own && await Order.findOneAndUpdate(
            { _id: own._id, status: 'accepted', sketchStatus: 'sent' },
            { sketchStatus: 'approved' },
            { returnDocument: 'after' }
        );
        if (!order) return ctx.answerCbQuery(ctx.t('cancelled'));

        ctx.answerCbQuery().catch(() => {});
        await ctx.editMessageReplyMarkup({ inline_keyboard: [] }).catch(() => {});
        await ctx.reply(ctx.t('sketch_approved'));
        await sendAdminOrderMessage(bot.telegram, order, `✅ <b>Скетч одобрен</b> · #${shortId(order)} · ${escapeHtml(order.username)}\nМожно переходить к покрасу 🎨`);
    });

    bot.action(/^sketch_fix_(.+)$/, async (ctx) => {
        const own = await findOwnOrder(ctx, ctx.match[1], ['accepted']);
        const order = own && await Order.findOneAndUpdate(
            { _id: own._id, status: 'accepted', sketchStatus: 'sent' },
            { sketchStatus: 'revision_requested', $inc: { sketchRevisions: 1 } },
            { returnDocument: 'after' }
        );
        if (!order) return ctx.answerCbQuery(ctx.t('cancelled'));

        const free = await getSetting('free_revisions');
        const paid = order.sketchRevisions > free;
        ctx.answerCbQuery().catch(() => {});
        await ctx.editMessageReplyMarkup({ inline_keyboard: [] }).catch(() => {});
        // Следующее сообщение клиента (описание правок) уйдёт художнице по этому заказу
        await setActiveChat(ctx.from.id, order.id);
        await ctx.reply(ctx.t(paid ? 'sketch_fix_paid' : 'sketch_fix_ask'));

        const counter = paid
            ? `⚠️ Бесплатные правки исчерпаны: это ${order.sketchRevisions}-я (бесплатных ${free}) - обсудите доплату`
            : `Правка ${order.sketchRevisions} из ${free} бесплатных`;
        await sendAdminOrderMessage(bot.telegram, order,
            `✏️ <b>Клиент просит правки скетча</b> · #${shortId(order)} · ${escapeHtml(order.username)}\n${counter}\nОписание придёт следующим сообщением. Новый скетч - кнопкой «✏️ Отправить скетч».`);
    });

    // ==========================================
    // ПЕРЕПИСКА КЛИЕНТ ↔ ХУДОЖНИЦА (анонимно, через бота)
    // ==========================================
    const clientChatKeyboard = (t) => Markup.inlineKeyboard([[Markup.button.callback(t('btn_chat_close'), 'chat_close')]]);

    bot.action(/^chat_open_(.+)$/, async (ctx) => {
        const order = await findOwnOrder(ctx, ctx.match[1], CHAT_STATUSES);
        if (!order) return ctx.answerCbQuery(ctx.t('chat_no_orders'), { show_alert: true });
        ctx.answerCbQuery().catch(() => {});
        await setActiveChat(ctx.from.id, order.id);
        await ctx.reply(ctx.t('chat_opened', { orderId: shortId(order) }), { parse_mode: 'HTML', ...clientChatKeyboard(ctx.t) });
    });

    // Художница выбирает, кому пишет: дальше все её сообщения (кроме ответов свайпом) уходят этому клиенту
    bot.action(/^chat_reply_(.+)$/, adminOnly(async (ctx) => {
        const result = await openAdminChat(bot, ctx.match[1], CHAT_STATUSES);
        if (!result.ok) return ctx.answerCbQuery(result.error, { show_alert: true });
        ctx.answerCbQuery().catch(() => {});
    }));

    // Быстрый ответ: шаблон из настроек уходит клиенту одной кнопкой
    bot.action(/^qr_(\d+)_(.+)$/, adminOnly(async (ctx) => {
        const result = await sendQuickReply(bot, ctx.match[2], ctx.match[1], CHAT_STATUSES);
        ctx.answerCbQuery(result.ok ? '✅ Отправлено' : result.error, result.ok ? undefined : { show_alert: true }).catch(() => {});
        if (result.ok) await ctx.reply(`✅ ${escapeHtml(result.message)}`, { parse_mode: 'HTML' });
    }));

    const closeChatHandler = async (ctx) => {
        if (ctx.callbackQuery) {
            ctx.answerCbQuery().catch(() => {});
            await ctx.editMessageReplyMarkup({ inline_keyboard: [] }).catch(() => {});
        }
        await setActiveChat(ctx.from.id, null);
        await ctx.reply(isAdmin(ctx) ? 'Диалог закрыт. Ответить клиенту можно свайпом на его сообщение.' : ctx.t('chat_closed'));
    };
    bot.action('chat_close', closeChatHandler);
    bot.command('endchat', closeChatHandler);
};

// Ловит все сообщения, которые не обработали команды, кнопки меню и сцены, — поэтому регистрируется последним
module.exports.registerRelay = function registerRelay(bot) {
    // Всё, что не поймали команды, кнопки меню и сцены, — переписка по заказу
    bot.on('message', async (ctx, next) => {
        if (ctx.chat?.type !== 'private' || ctx.scene?.current) return next();
        if (ctx.message.text?.startsWith('/')) return next();
        return isAdmin(ctx) ? relayFromAdmin(ctx) : relayFromClient(ctx);
    });
};
