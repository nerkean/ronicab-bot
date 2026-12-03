// Данные клиента: удаление по запросу (/delete_my_data).
const { Markup } = require('telegraf');
const SessionModel = require('../models/Session');
const Order = require('../models/Order');
const User = require('../models/User');
const ChatMessage = require('../models/ChatMessage');
const { escapeHtml } = require('../i18n');
const { CHAT_STATUSES } = require('../services/chatService');

module.exports = function register(bot) {
    // ==========================================
    // УДАЛЕНИЕ ДАННЫХ ПО ЗАПРОСУ (обещано в политике конфиденциальности)
    // ==========================================
    bot.command('delete_my_data', async (ctx) => {
        if (await Order.exists({ userId: ctx.from.id, status: { $in: CHAT_STATUSES } })) {
            return ctx.reply(ctx.t('delete_data_active'));
        }
        const count = await Order.countDocuments({ userId: ctx.from.id });
        await ctx.reply(ctx.t('delete_data_confirm', { count }), { parse_mode: 'HTML', ...Markup.inlineKeyboard([
            [Markup.button.callback(ctx.t('btn_delete_data_yes'), 'deldata_yes')],
            [Markup.button.callback(ctx.t('cancel'), 'deldata_no')]
        ]) });
    });

    bot.action('deldata_no', async (ctx) => {
        ctx.answerCbQuery().catch(() => {});
        await ctx.editMessageReplyMarkup({ inline_keyboard: [] }).catch(() => {});
        await ctx.reply(ctx.t('cancelled'));
    });

    bot.action('deldata_yes', async (ctx) => {
        ctx.answerCbQuery().catch(() => {});
        await ctx.editMessageReplyMarkup({ inline_keyboard: [] }).catch(() => {});
        const userId = ctx.from.id;
        // Пока клиент думал, мог появиться активный заказ — тогда ничего не удаляем
        if (await Order.exists({ userId, status: { $in: CHAT_STATUSES } })) return ctx.reply(ctx.t('delete_data_active'));

        const orders = await Order.find({ userId }).select('_id username').lean();
        const orderIds = orders.map(o => String(o._id));
        await Order.deleteMany({ userId, status: { $nin: CHAT_STATUSES } });
        await ChatMessage.deleteMany({ orderId: { $in: orderIds } });
        await SessionModel.deleteMany({ key: new RegExp(`^${userId}:`) });
        await User.deleteOne({ userId });
        // Бан (если есть) не снимаем: иначе удаление данных стало бы способом обойти блокировку

        await ctx.reply(ctx.t('delete_data_done', { count: orders.length }));
        const name = ctx.from.username ? '@' + ctx.from.username : (orders[0]?.username || String(userId));
        await bot.telegram.sendMessage(process.env.ADMIN_ID,
            `🗑 Клиент ${escapeHtml(name)} удалил свои данные (заказов: ${orders.length}).`, { parse_mode: 'HTML' }).catch(() => {});
    });
};
