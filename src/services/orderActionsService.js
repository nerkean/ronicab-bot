// Действия художницы над заказом — общие для админки (Mini App) и старых кнопок в чате с ботом.
// Каждое возвращает { ok: true, order, message } или { ok: false, error } — текст для художницы.
// Правила те же, что везде: смена статуса атомарно, слоты и очередь — под withQueueLock.
const { Markup } = require('telegraf');
const axios = require('axios');
const mongoose = require('mongoose');
const Order = require('../models/Order');
const BannedUser = require('../models/BannedUser');
const { getUserT, getUserLang, escapeHtml } = require('../i18n');
const { getSetting } = require('./settingsService');
const { withQueueLock, countActiveOrders, paymentDeadlineFromNow, buildPaymentRequest, notifyWaitlistMovement, waitlistPosition, declineUnpaidOrdersOf } = require('./queueService');
const { shortId, setActiveChat } = require('./chatService');
const { dueDateFromNow, endOfDayAfter, formatDueDate } = require('./deadlineService');
const { addWatermark, watermarkText } = require('./watermarkService');
const { reportError } = require('./alertService');
const { optionName } = require('./adminNotifyService');

const fail = (error) => ({ ok: false, error });
const done = (order, message, extra = {}) => ({ ok: true, order, message, ...extra });
const NOT_IN_WORK = 'Заказ не найден или уже не в работе';
const MAX_DUE_DAYS = 60;
// Возвращать звёзды можно у заказа в работе или завершённого
const REFUNDABLE_STATUSES = ['accepted', 'completed'];

// file_id (строка) или загруженная картинка (Buffer)
const photoInput = (photo) => (Buffer.isBuffer(photo) ? { source: photo } : photo);
const fileIdOf = (photo, sent) => (Buffer.isBuffer(photo) ? sent.photo[sent.photo.length - 1].file_id : photo);

async function findOrder(orderId) {
    return mongoose.isValidObjectId(orderId) ? Order.findById(orderId) : null;
}

// Клиенту пишем «по возможности»: заблокировал бота — действие всё равно состоялось
async function tellClient(bot, userId, send) {
    try {
        await send(await getUserT(userId));
        return true;
    } catch (e) {
        console.error(`[Заказ] Не удалось написать клиенту ${userId}:`, e.message);
        return false;
    }
}
const clientWarning = (delivered) => (delivered ? '' : ' Клиенту написать не удалось - возможно, он заблокировал бота.');

// Текст «сколько бесплатных правок осталось» для подписи к скетчу
async function revisionsNote(t, order) {
    const total = await getSetting('free_revisions');
    const left = Math.max(0, total - (order.sketchRevisions || 0));
    return left > 0 ? t('sketch_revisions_left', { left, total }) : t('sketch_revisions_none');
}

// Принять: в оплату или, если слоты заняты, в лист ожидания (срочные обходят лимит)
async function acceptOrder(bot, orderId) {
    if (!mongoose.isValidObjectId(orderId)) return fail('Заказ не найден');
    const result = await withQueueLock(async () => {
        const order = await Order.findById(orderId);
        if (!order || order.status !== 'pending') return null;
        const goesToWaitlist = !order.isUrgent && await countActiveOrders() >= await getSetting('max_slots');
        const update = goesToWaitlist
            ? { status: 'waitlist' }
            : { status: 'awaiting_payment', paymentDeadline: await paymentDeadlineFromNow(), receiptSentAt: null, paymentReminderSentAt: null };
        const updated = await Order.findOneAndUpdate({ _id: order._id, status: 'pending' }, update, { returnDocument: 'after' });
        return updated && { order: updated, goesToWaitlist };
    });
    if (!result) return fail('Заказ уже обработан');

    const { order, goesToWaitlist } = result;
    const pos = goesToWaitlist ? await waitlistPosition(order) : null;
    const delivered = await tellClient(bot, order.userId, async (t) => {
        if (goesToWaitlist) await bot.telegram.sendMessage(order.userId, t('order_queued', { pos }), { parse_mode: 'HTML' });
        else await bot.telegram.sendMessage(order.userId, ...(await buildPaymentRequest(t, order, 'order_accepted')));
    });
    return done(order, (goesToWaitlist ? `Мест нет - заказ в листе ожидания (${pos}-й).` : 'Принят, клиенту отправлены способы оплаты.') + clientWarning(delivered), { goesToWaitlist, delivered });
}

// Причины отказа: клиент получает вежливое объяснение на своём языке (ключи decline_reason_* в локалях).
// Пустая причина — обычное «не может взять заказ».
const DECLINE_REASONS = ['style', 'complex', 'busy', 'content', 'references'];

async function declineOrder(bot, orderId, reason = '') {
    if (!mongoose.isValidObjectId(orderId)) return fail('Заказ не найден');
    reason = reason ? String(reason) : '';
    if (reason && !DECLINE_REASONS.includes(reason)) return fail('Неизвестная причина отказа');
    const order = await Order.findOneAndUpdate({ _id: orderId, status: 'pending' }, { status: 'declined', declineReason: reason || null }, { returnDocument: 'after' });
    if (!order) return fail('Заказ уже обработан');
    const delivered = await tellClient(bot, order.userId, (t) => bot.telegram.sendMessage(order.userId,
        reason ? `${t('order_declined_reason')}\n\n${t('decline_reason_' + reason)}` : t('order_declined'), { parse_mode: 'HTML' }));
    return done(order, 'Заказ отклонён.' + clientWarning(delivered), { delivered });
}

async function banUser(bot, userId) {
    userId = Number(userId);
    if (!Number.isInteger(userId) || userId <= 0) return fail('Некорректный ID');
    await BannedUser.updateOne({ userId }, { userId }, { upsert: true });
    await declineUnpaidOrdersOf(bot, userId);
    await tellClient(bot, userId, (t) => bot.telegram.sendMessage(userId, t('user_banned')));
    return done(null, 'Пользователь заблокирован, его неоплаченные заказы отклонены.');
}

// Оплата подтверждена: заказ в работе, ставится срок готовности
async function confirmPayment(bot, orderId) {
    if (!mongoose.isValidObjectId(orderId)) return fail('Заказ не найден');
    const dueDate = await dueDateFromNow();
    const order = await Order.findOneAndUpdate(
        { _id: orderId, status: 'awaiting_payment' },
        { status: 'accepted', dueDate, dueReminderSentAt: null, overdueNotifiedAt: null },
        { returnDocument: 'after' }
    );
    if (!order) return fail('Заказ уже обработан или не ждёт оплату');
    const delivered = await tellClient(bot, order.userId, async (t) => {
        await setActiveChat(order.userId, order.id);
        await bot.telegram.sendMessage(order.userId, t('payment_confirmed') + '\n\n' + t('due_date_info', { date: formatDueDate(t, dueDate) }), { parse_mode: 'HTML' });
    });
    return done(order, 'Оплата подтверждена, арт в работе.' + clientWarning(delivered), { delivered });
}

// Чек отклонён: клиент может прислать новый, таймер оплаты запускается заново
async function rejectPayment(bot, orderId) {
    if (!mongoose.isValidObjectId(orderId)) return fail('Заказ не найден');
    const order = await Order.findOneAndUpdate(
        { _id: orderId, status: 'awaiting_payment' },
        { receiptSentAt: null, receiptFileId: null, paymentDeadline: await paymentDeadlineFromNow(), paymentReminderSentAt: null },
        { returnDocument: 'after' }
    );
    if (!order) return fail('Заказ уже обработан');
    const delivered = await tellClient(bot, order.userId, (t) => bot.telegram.sendMessage(order.userId, t('payment_rejected'),
        { parse_mode: 'HTML', ...Markup.inlineKeyboard([[Markup.button.callback(t('btn_retry'), `pay_${order.id}`)]]) }));
    return done(order, 'Чек отклонён, клиент может прислать новый.' + clientWarning(delivered), { delivered });
}

// Скетч клиенту на согласование. photo — file_id или Buffer
// Скетч с водяным знаком (настройка sketch_watermark). photo — file_id (из чата) или Buffer (из админки).
// Не получилось — отправляем как есть, а художница получает алерт: скетч важнее знака.
async function watermarkSketch(bot, photo) {
    const text = await getSetting('sketch_watermark');
    if (!watermarkText(text)) return photo;
    try {
        let buffer = photo;
        if (!Buffer.isBuffer(photo)) {
            const link = await bot.telegram.getFileLink(photo);
            buffer = Buffer.from((await axios.get(link.href, { responseType: 'arraybuffer', timeout: 15000 })).data);
        }
        return await addWatermark(buffer, text);
    } catch (e) {
        reportError('Водяной знак на скетче (отправлен без знака)', e);
        return photo;
    }
}

async function sendSketch(bot, orderId, photo) {
    const current = await findOrder(orderId);
    if (!current || current.status !== 'accepted') return fail(NOT_IN_WORK);

    const tClient = await getUserT(current.userId);
    const marked = await watermarkSketch(bot, photo);
    let sent;
    try {
        sent = await bot.telegram.sendPhoto(current.userId, photoInput(marked), {
            caption: tClient('sketch_sent', { orderId: shortId(current), revisionsNote: await revisionsNote(tClient, current) }),
            parse_mode: 'HTML',
            ...Markup.inlineKeyboard([
                [Markup.button.callback(tClient('btn_sketch_approve'), `sketch_ok_${current.id}`)],
                [Markup.button.callback(tClient('btn_sketch_fix'), `sketch_fix_${current.id}`)]
            ])
        });
    } catch (e) {
        console.error(`[Скетч] Не удалось отправить клиенту ${current.userId}:`, e.message);
        return fail('Не удалось отправить скетч клиенту (возможно, он заблокировал бота).');
    }
    const order = await Order.findOneAndUpdate(
        { _id: current._id, status: 'accepted' },
        { sketchFileId: fileIdOf(marked, sent), sketchStatus: 'sent', sketchSentAt: new Date() },
        { returnDocument: 'after' }
    );
    if (!order) return fail(NOT_IN_WORK);
    // Ответ клиента (правки) должен прийти именно по этому заказу
    await setActiveChat(order.userId, order.id);
    return done(order, `Скетч отправлен клиенту ${order.username} (#${shortId(order)}). Жду ответа.`);
}

// Готовый арт в канал (REVIEWS_CHANNEL_ID) — только если клиент разрешил это в отзыве.
// Атомарно: двойное нажатие не опубликует арт дважды; не ушло — отметка снимается, можно повторить
async function publishArt(bot, orderId) {
    if (!mongoose.isValidObjectId(orderId)) return fail('Заказ не найден');
    const channel = process.env.REVIEWS_CHANNEL_ID;
    if (!channel) return fail('Канал не задан: нужен REVIEWS_CHANNEL_ID в .env');
    const order = await Order.findOneAndUpdate(
        { _id: orderId, status: 'completed', artShareAllowed: true, finalImageFileId: { $ne: null }, artPublishedAt: null },
        { artPublishedAt: new Date() },
        { returnDocument: 'after' }
    );
    if (!order) return fail('Арт уже опубликован или клиент не разрешал его показывать');

    const chars = Number(order.characters) > 1 ? `, ${order.characters} перс.` : '';
    const forWhom = order.reviewAnonymous === false && order.username ? ` для ${escapeHtml(order.username)}` : '';
    const botName = bot.botInfo?.username;
    const caption = [
        `🎨 <b>Новый арт${forWhom}</b>`,
        `${escapeHtml(optionName(order.format))}, ${escapeHtml(optionName(order.color))}${chars}`,
        order.rating > 0 ? `${'⭐️'.repeat(order.rating)} - оценка клиента` : '',
        botName ? `\n✨ Хотите такой же? Заказ - в @${escapeHtml(botName)}` : ''
    ].filter(Boolean).join('\n');
    try {
        await bot.telegram.sendPhoto(channel, order.finalImageFileId, { caption, parse_mode: 'HTML' });
    } catch (e) {
        await Order.updateOne({ _id: order._id }, { artPublishedAt: null });
        console.error(`[Публикация арта] #${shortId(order)}:`, e.message);
        return fail('Не удалось опубликовать: проверьте, что бот - админ канала');
    }
    return done(order, 'Арт опубликован в канале 🎨');
}

// Готовый арт клиенту: заказ завершён, слот освобождается. photo — file_id или Buffer
async function completeOrder(bot, orderId, photo) {
    if (!mongoose.isValidObjectId(orderId)) return fail(NOT_IN_WORK);
    // Сначала атомарно забираем заказ — двойная отправка не уйдёт клиенту дважды
    const order = await Order.findOneAndUpdate({ _id: orderId, status: 'accepted' }, { status: 'completed' }, { returnDocument: 'after' });
    if (!order) return fail(NOT_IN_WORK);

    const tClient = await getUserT(order.userId);
    const lang = await getUserLang(order.userId);
    // Подпись: «арт готов» + номер заказа и просьба отметить художницу при публикации (art_credit в настройках)
    const credit = await getSetting('art_credit');
    const caption = tClient('art_ready') + (credit ? '\n\n' + tClient('art_credit_line', { orderId: shortId(order), tag: escapeHtml(credit) }) : '');
    let sent;
    try {
        sent = await bot.telegram.sendPhoto(order.userId, photoInput(photo), {
            caption,
            parse_mode: 'HTML',
            ...Markup.inlineKeyboard([[Markup.button.webApp(tClient('btn_review_tip'), `${process.env.WEBAPP_URL}/review.html?orderId=${order.id}&lang=${lang}`)]])
        });
    } catch (e) {
        // Клиент не получил арт — заказ возвращается в работу
        await Order.updateOne({ _id: order._id, status: 'completed' }, { status: 'accepted' });
        console.error(`[Арт] Не удалось отправить клиенту ${order.userId}:`, e.message);
        return fail('Не удалось отправить арт клиенту (возможно, он заблокировал бота). Заказ остался в работе.');
    }
    order.finalImageFileId = fileIdOf(photo, sent);
    await Order.updateOne({ _id: order._id }, { finalImageFileId: order.finalImageFileId });
    await notifyWaitlistMovement(bot);
    return done(order, 'Арт отправлен клиенту, заказ завершён.');
}

// Новый срок: days дней от сегодня (1–60), клиент получает уведомление
async function changeDueDate(bot, orderId, days) {
    days = Number(days);
    if (!Number.isInteger(days) || days < 1 || days > MAX_DUE_DAYS) return fail(`Нужно целое число дней от 1 до ${MAX_DUE_DAYS}.`);
    if (!mongoose.isValidObjectId(orderId)) return fail(NOT_IN_WORK);
    const dueDate = endOfDayAfter(days);
    const order = await Order.findOneAndUpdate(
        { _id: orderId, status: 'accepted' },
        { dueDate, dueReminderSentAt: null, overdueNotifiedAt: null },
        { returnDocument: 'after' }
    );
    if (!order) return fail(NOT_IN_WORK);
    const delivered = await tellClient(bot, order.userId, (t) => bot.telegram.sendMessage(order.userId,
        t('due_date_changed', { orderId: shortId(order), date: formatDueDate(t, dueDate) }), { parse_mode: 'HTML' }));
    const date = dueDate.toLocaleDateString('ru-RU', { day: 'numeric', month: 'long' });
    return done(order, `Новый срок по #${shortId(order)}: до ${date}.` + (delivered ? ' Клиент уведомлён.' : clientWarning(false)), { delivered });
}

function canRefundStars(order) {
    return !!order && order.paymentMethod === 'STARS' && !!order.starsChargeId && REFUNDABLE_STATUSES.includes(order.status);
}

// Возврат звёзд: сначала атомарно помечаем заказ (двойное нажатие не вызовет два возврата), при отказе Telegram — откат
async function refundStars(bot, orderId) {
    if (!mongoose.isValidObjectId(orderId)) return fail('Заказ не найден');
    const before = await Order.findOneAndUpdate(
        { _id: orderId, status: { $in: REFUNDABLE_STATUSES }, paymentMethod: 'STARS', starsChargeId: { $ne: null } },
        { status: 'refunded' }
    );
    if (!before) return fail('Возврат недоступен: заказ не оплачен звёздами или уже обработан');

    try {
        await bot.telegram.callApi('refundStarPayment', { user_id: before.userId, telegram_payment_charge_id: before.starsChargeId });
    } catch (e) {
        await Order.updateOne({ _id: before._id, status: 'refunded' }, { status: before.status });
        console.error(`[Возврат Stars] Заказ ${before.id}:`, e.description || e.message);
        return fail(`Telegram не принял возврат: ${e.description || e.message}. Заказ остался в статусе «${before.status}».`);
    }
    await tellClient(bot, before.userId, (t) => bot.telegram.sendMessage(before.userId,
        t('order_refunded', { orderId: shortId(before), stars: before.priceStars }), { parse_mode: 'HTML' }));
    // Заказ был в работе — освободился слот
    if (before.status === 'accepted') await notifyWaitlistMovement(bot);
    before.status = 'refunded';
    return done(before, `Возвращено ${before.priceStars} ⭐️, заказ отменён.`);
}

// «Написать клиенту»: все следующие сообщения художницы в чате с ботом уйдут этому клиенту
async function openAdminChat(bot, orderId, chatStatuses) {
    const order = await findOrder(orderId);
    if (!order || !chatStatuses.includes(order.status)) return fail('Заказ закрыт, переписка недоступна');
    await setActiveChat(Number(process.env.ADMIN_ID), order.id);
    await bot.telegram.sendMessage(process.env.ADMIN_ID,
        `✍️ Пишите клиенту ${escapeHtml(order.username)} (#${shortId(order)}). Всё, что вы отправите, уйдёт ему от имени бота.\n` +
        'Ответ свайпом на сообщение другого клиента уйдёт тому клиенту. Выйти: кнопка ниже или /endchat',
        { parse_mode: 'HTML', ...Markup.inlineKeyboard([
            ...(await quickReplyRows(order)),
            [Markup.button.callback('✖️ Закончить диалог', 'chat_close')]
        ]) });
    return done(order, 'Откройте чат с ботом - сообщения уйдут клиенту.');
}

// ==========================================
// БЫСТРЫЕ ОТВЕТЫ: шаблоны из настройки quick_replies (по строке на шаблон)
// ==========================================
const MAX_QUICK_REPLIES = 6;
async function getQuickReplies() {
    const raw = await getSetting('quick_replies');
    return String(raw || '').split('\n').map(s => s.trim()).filter(Boolean).slice(0, MAX_QUICK_REPLIES);
}

async function quickReplyRows(order) {
    const replies = await getQuickReplies();
    return replies.map((text, i) => [Markup.button.callback('⚡️ ' + (text.length > 40 ? text.slice(0, 39) + '…' : text), `qr_${i}_${order.id}`)]);
}

// Отправить клиенту шаблон №index — так же, как обычное сообщение художницы (с заголовком «Художница · заказ #…»)
async function sendQuickReply(bot, orderId, index, chatStatuses) {
    const order = await findOrder(orderId);
    if (!order || !chatStatuses.includes(order.status)) return fail('Заказ закрыт, переписка недоступна');
    const text = (await getQuickReplies())[Number(index)];
    if (!text) return fail('Шаблон не найден - возможно, его изменили в настройках');
    const delivered = await tellClient(bot, order.userId, (t) => bot.telegram.sendMessage(order.userId,
        `${t('chat_from_artist', { orderId: shortId(order) })}\n${escapeHtml(text)}`, { parse_mode: 'HTML' }));
    if (!delivered) return fail('Не доставлено: возможно, клиент заблокировал бота.');
    // Ответ клиента вернётся по этому заказу
    await setActiveChat(order.userId, order.id);
    return done(order, `Отправлено: «${text}»`);
}

module.exports = {
    DECLINE_REASONS, publishArt,
    MAX_DUE_DAYS, REFUNDABLE_STATUSES, canRefundStars, revisionsNote,
    acceptOrder, declineOrder, banUser, confirmPayment, rejectPayment,
    sendSketch, completeOrder, changeDueDate, refundStars, openAdminChat,
    getQuickReplies, sendQuickReply
};
