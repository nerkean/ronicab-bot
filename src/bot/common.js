// Общие хелперы бота: проверки доступа, поиск своего заказа, клавиатуры.
const { Markup } = require('telegraf');
const mongoose = require('mongoose');
const Order = require('../models/Order');
const { escapeHtml } = require('../i18n');

// Примеры работ: используются в /portfolio и как баннер /start по умолчанию.
// Те же картинки показаны в форме заказа (public/index.html, блок portfolio-slider).
const PORTFOLIO = [
    { url: 'https://i.ibb.co/9HVr32m5/photo-2026-01-31-19-24-32.jpg', nameKey: 'web_opt_sketch' },
    { url: 'https://i.ibb.co/Psrx6X7D/photo-2026-04-05-12-17-18.jpg', nameKey: 'web_opt_flat' },
    { url: 'https://i.ibb.co/j9YvqX5R/photo-2026-06-26-01-34-36.jpg', nameKey: 'web_opt_render' }
];

const MAX_DONATE_STARS = 10000;

function isAdmin(ctx) {
    return !!ctx.from && ctx.from.id.toString() === process.env.ADMIN_ID;
}

// ==============================================
// ХЕЛПЕРЫ
// ==============================================

// Обёртка для админских кнопок: callback_data можно подделать модифицированным клиентом,
// поэтому кнопка сама по себе ничего не гарантирует — проверяем, кто нажал.
function adminOnly(handler) {
    return async (ctx) => {
        if (!isAdmin(ctx)) {
            console.warn(`[SECURITY] Попытка нажать админскую кнопку "${ctx.callbackQuery?.data}" юзером ${ctx.from?.id}`);
            return ctx.answerCbQuery('⛔', { show_alert: true }).catch(() => {});
        }
        return handler(ctx);
    };
}

// Заказ, принадлежащий текущему пользователю (и, опционально, в одном из статусов). Иначе null.
async function findOwnOrder(ctx, orderId, statuses) {
    if (!mongoose.isValidObjectId(orderId)) return null;
    const order = await Order.findById(orderId);
    if (!order || order.userId !== ctx.from.id) return null;
    if (statuses && !statuses.includes(order.status)) return null;
    return order;
}

// Дописывает пометку (HTML) к сообщению с кнопками и убирает кнопки.
// Исходный текст приходит без разметки, поэтому экранируем его целиком.
async function editMessageSafe(ctx, appendHtml) {
    try {
        const msg = ctx.callbackQuery.message;
        const extra = { parse_mode: 'HTML', ...Markup.inlineKeyboard([]) };
        if (msg.photo) {
            await ctx.editMessageCaption(escapeHtml(msg.caption || '') + appendHtml, extra);
        } else {
            await ctx.editMessageText(escapeHtml(msg.text || '') + appendHtml, extra);
        }
    } catch (e) { console.error('Ошибка редактирования сообщения:', e.message); }
}

function getMainMenu(ctx) {
    // «Сделать заказ» — обычная кнопка: бот отвечает инлайн-кнопкой формы. Web App прямо в нижней клавиатуре
    // не используем: так форма гарантированно получает подписанный initData, без которого заказ не примется
    return Markup.keyboard([
        [ctx.t('btn_order')],
        [ctx.t('btn_orders'), ctx.t('btn_queue')],
        [ctx.t('btn_portfolio'), ctx.t('btn_help')],
        [ctx.t('btn_socials'), ctx.t('btn_donate'), ctx.t('btn_lang')]
    ]).resize();
}

module.exports = { PORTFOLIO, MAX_DONATE_STARS, isAdmin, adminOnly, findOwnOrder, editMessageSafe, getMainMenu };
