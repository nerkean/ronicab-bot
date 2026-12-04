// «Мои заказы» — один экран вместо стены сообщений: список активных заказов кнопками → карточка заказа
// (этапы, «что дальше», опции на языке клиента) → назад к списку. Завершённые и отменённые — в «Истории»
// с листанием. Переходы редактируют то же сообщение, чат не засоряется.
// Кнопки: myo_list, myo_h_<страница>, myo_<id> (карточка), myo_d_<id> (описание), myo_a_<id> (арт).
const { Markup } = require('telegraf');
const mongoose = require('mongoose');
const Order = require('../models/Order');
const { escapeHtml, allTranslations } = require('../i18n');
const { waitlistPosition } = require('../services/queueService');
const { CHAT_STATUSES } = require('../services/chatService');
const { formatDueDate } = require('../services/deadlineService');

const ACTIVE_STATUSES = ['pending', 'waitlist', 'awaiting_payment', 'accepted'];
const REPEATABLE_STATUSES = ['completed', 'declined', 'cancelled_by_client', 'expired', 'refunded'];
const ACTIVE_LIMIT = 10;
const HISTORY_PAGE = 5;
const MAX_DESC = 3500;

// Значения опций в базе → подписи из формы на языке клиента
const OPTION_KEYS = {
    format: { 'Full body': 'web_opt_full', 'Half body': 'web_opt_half', 'Avatar': 'web_opt_avatar' },
    color: { 'Sketch': 'web_opt_sketch', 'Flat Colors': 'web_opt_flat', 'Full Render': 'web_opt_render' },
    characters: { '1': 'web_opt_char1', '2': 'web_opt_char2', '3': 'web_opt_char3' },
    background: { 'None': 'web_opt_bg_none', 'Simple': 'web_opt_bg_simple' }
};
const optionLabel = (t, field, value) => (OPTION_KEYS[field][value] ? t(OPTION_KEYS[field][value]) : escapeHtml(value || '—'));

const shortId = (order) => String(order._id).slice(-6);
const price = (order) => order.priceUah || order.price || 0;
const statusText = (t, order) => {
    const key = `status_${order.status}`;
    return t(key) !== key ? t(key) : escapeHtml(order.status);
};

// Этапы заказа: Заявка › Оплата › Скетч › Покрас › Готово. У отменённых и отклонённых — без этапов
const STAGES = ['stage_request', 'stage_payment', 'stage_sketch', 'stage_color', 'stage_done'];
function currentStage(order) {
    switch (order.status) {
        case 'pending': case 'waitlist': return 0;
        case 'awaiting_payment': return 1;
        case 'accepted': return order.sketchStatus === 'approved' ? 3 : 2;
        case 'completed': return STAGES.length;
        default: return null;
    }
}
function progressLine(t, order) {
    const current = currentStage(order);
    if (current === null) return '';
    return STAGES.map((key, i) => (i < current ? `${t(key)} ✓` : i === current ? `<b>${t(key)}</b>` : t(key))).join(' › ');
}

// «Что дальше» по заказу — одна строка, чтобы клиенту не нужно было спрашивать
async function nextStepText(t, order) {
    switch (order.status) {
        case 'pending': return t('next_pending');
        case 'waitlist': return t('next_waitlist', { pos: await waitlistPosition(order) });
        case 'awaiting_payment': return t(order.receiptSentAt ? 'next_awaiting_receipt' : 'next_awaiting_payment');
        case 'accepted': return t({ sent: 'next_sketch_sent', revision_requested: 'next_sketch_fix', approved: 'next_sketch_ok' }[order.sketchStatus] || 'next_accepted');
        case 'completed': return order.rating > 0 ? null : t('next_completed');
        default: return null;
    }
}

// Заказ в списке — одна кнопка: «🟢 В работе · По пояс · 450 ₴» (номер и детали — в карточке)
const orderButton = (t, order) => [Markup.button.callback(`${statusText(t, order)} · ${optionLabel(t, 'format', order.format)} · ${price(order)} ₴`, `myo_${order._id}`)];
const formButton = (t) => [Markup.button.webApp(t('btn_order'), `${process.env.WEBAPP_URL}/index.html`)];

// Показ: при нажатии кнопки — правим то же сообщение, иначе (или если править нельзя) — новое
async function show(ctx, text, keyboard) {
    const extra = { parse_mode: 'HTML', ...Markup.inlineKeyboard(keyboard) };
    if (ctx.callbackQuery) {
        ctx.answerCbQuery().catch(() => {});
        try {
            await ctx.editMessageText(text, extra);
            return;
        } catch (e) {
            if (/message is not modified/.test(e.description || e.message || '')) return;
            // Старая карточка-фото или слишком старое сообщение — присылаем новое
        }
    }
    await ctx.reply(text, extra);
}

async function renderList(ctx) {
    const t = ctx.t;
    const [active, historyCount] = await Promise.all([
        Order.find({ userId: ctx.from.id, status: { $in: ACTIVE_STATUSES } }).select('-imageBase64').sort({ createdAt: -1 }).limit(ACTIVE_LIMIT),
        Order.countDocuments({ userId: ctx.from.id, status: { $nin: ACTIVE_STATUSES } })
    ]);
    if (!active.length && !historyCount) return show(ctx, t('no_orders'), [formButton(t)]);

    const text = `${t('orders_title')}\n\n${active.length ? t('orders_hint') : t('orders_none_active')}`;
    const keyboard = active.map(o => orderButton(t, o));
    if (historyCount) keyboard.push([Markup.button.callback(t('btn_history', { count: historyCount }), 'myo_h_0')]);
    if (!active.length) keyboard.push(formButton(t));
    return show(ctx, text, keyboard);
}

async function renderHistory(ctx, page) {
    const t = ctx.t;
    const filter = { userId: ctx.from.id, status: { $nin: ACTIVE_STATUSES } };
    const total = await Order.countDocuments(filter);
    const pages = Math.max(Math.ceil(total / HISTORY_PAGE), 1);
    page = Math.min(Math.max(page, 0), pages - 1);
    const orders = await Order.find(filter).select('-imageBase64').sort({ createdAt: -1 }).skip(page * HISTORY_PAGE).limit(HISTORY_PAGE);

    const text = t('orders_history_title') + (pages > 1 ? ` · ${t('orders_page', { page: page + 1, pages })}` : '') +
        `\n\n${orders.length ? t('orders_hint') : t('no_orders')}`;
    const keyboard = orders.map(o => orderButton(t, o));
    const nav = [];
    if (page > 0) nav.push(Markup.button.callback('‹', `myo_h_${page - 1}`));
    if (page < pages - 1) nav.push(Markup.button.callback('›', `myo_h_${page + 1}`));
    if (nav.length) keyboard.push(nav);
    keyboard.push([Markup.button.callback(t('btn_back_orders'), 'myo_list')]);
    return show(ctx, text, keyboard);
}

async function findOwn(ctx, id) {
    if (!mongoose.isValidObjectId(id)) return null;
    return Order.findOne({ _id: id, userId: ctx.from.id }).select('-imageBase64');
}

async function renderCard(ctx, order) {
    const t = ctx.t;
    const next = await nextStepText(t, order);
    const progress = progressLine(t, order);
    const created = new Date(order.createdAt).toLocaleDateString(t('date_locale'), { day: 'numeric', month: 'long' });
    const options = [optionLabel(t, 'format', order.format), optionLabel(t, 'color', order.color),
        optionLabel(t, 'characters', String(order.characters || 1)), optionLabel(t, 'background', order.background)].join(' · ');

    const lines = [`<b>${statusText(t, order)}</b> · <code>#${shortId(order)}</code>`];
    if (progress) lines.push(progress);
    const details = [];
    if (next) details.push(`➡️ <i>${next}</i>`);
    if (order.status === 'accepted' && order.dueDate) details.push(`📅 <b>${t('order_label_due')}:</b> ${formatDueDate(t, order.dueDate)}`);
    if (details.length) lines.push('', ...details);
    lines.push('', `🎨 ${options}`, `💰 ${price(order)} ₴ · ${t('order_from', { date: created })}`);

    const keyboard = [];
    if (order.status === 'awaiting_payment' && !order.receiptSentAt) keyboard.push([Markup.button.callback(t('btn_pay'), `pay_${order._id}`)]);
    if (CHAT_STATUSES.includes(order.status)) keyboard.push([Markup.button.callback(t('btn_chat'), `chat_open_${order._id}`)]);
    if (order.status === 'completed' && !(order.rating > 0)) {
        keyboard.push([Markup.button.webApp(t('btn_review_tip'), `${process.env.WEBAPP_URL}/review.html?orderId=${order._id}&lang=${ctx.userLang}`)]);
    }
    const extras = [];
    if (order.finalImageFileId) extras.push(Markup.button.callback(t('btn_my_art'), `myo_a_${order._id}`));
    if (order.description) extras.push(Markup.button.callback(t('btn_my_desc'), `myo_d_${order._id}`));
    if (extras.length) keyboard.push(extras);
    if (order.status === 'pending' || order.status === 'waitlist') keyboard.push([Markup.button.callback(t('cancel'), `client_cancel_${order._id}`)]);
    // Закрытый заказ можно повторить: форма откроется с теми же опциями
    if (REPEATABLE_STATUSES.includes(order.status)) {
        const params = new URLSearchParams({ repeat: '1', format: order.format || '', color: order.color || '', characters: String(order.characters || 1), background: order.background || '' });
        keyboard.push([Markup.button.webApp(t('btn_repeat'), `${process.env.WEBAPP_URL}/index.html?${params}`)]);
    }
    keyboard.push([ACTIVE_STATUSES.includes(order.status)
        ? Markup.button.callback(t('btn_back_orders'), 'myo_list')
        : Markup.button.callback(t('btn_back_history'), 'myo_h_0')]);
    return show(ctx, lines.join('\n'), keyboard);
}

module.exports = function register(bot) {
    const ordersHandler = (ctx) => renderList(ctx);
    bot.hears(allTranslations('btn_orders'), ordersHandler);
    bot.command('orders', ordersHandler);

    bot.action('myo_list', (ctx) => renderList(ctx));
    bot.action(/^myo_h_(\d{1,4})$/, (ctx) => renderHistory(ctx, Number(ctx.match[1])));

    // Описание (ТЗ) — по кнопке: в карточке оно только мешало
    bot.action(/^myo_d_([a-f\d]{24})$/, async (ctx) => {
        const order = await findOwn(ctx, ctx.match[1]);
        if (!order) return ctx.answerCbQuery(ctx.t('cancelled')).catch(() => {});
        const desc = order.description || ctx.t('order_no_details');
        const text = `${ctx.t('order_desc_title')} · <code>#${shortId(order)}</code>\n\n${escapeHtml(desc.length > MAX_DESC ? desc.slice(0, MAX_DESC) + '…' : desc)}`;
        return show(ctx, text, [[Markup.button.callback(ctx.t('btn_back_order'), `myo_${order._id}`)]]);
    });

    // Готовый арт — отдельным фото: сообщение с текстом нельзя превратить в фото
    bot.action(/^myo_a_([a-f\d]{24})$/, async (ctx) => {
        const order = await findOwn(ctx, ctx.match[1]);
        if (!order?.finalImageFileId) return ctx.answerCbQuery(ctx.t('cancelled')).catch(() => {});
        ctx.answerCbQuery().catch(() => {});
        try {
            await ctx.replyWithPhoto(order.finalImageFileId, { caption: `🎨 <code>#${shortId(order)}</code>`, parse_mode: 'HTML' });
        } catch (e) {
            // file_id привязан к боту: после смены токена Telegram его не примет
            console.warn(`[Мои заказы] Фото арта #${shortId(order)} не отправилось: ${e.message}`);
            await ctx.reply(ctx.t('order_art_unavailable'));
        }
    });

    bot.action(/^myo_([a-f\d]{24})$/, async (ctx) => {
        const order = await findOwn(ctx, ctx.match[1]);
        if (!order) return ctx.answerCbQuery(ctx.t('cancelled')).catch(() => {});
        return renderCard(ctx, order);
    });
};

module.exports.optionLabel = optionLabel;
module.exports.progressLine = progressLine;
