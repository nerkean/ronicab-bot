// Анонимная переписка клиент ↔ художница через бота.
// Сообщения копируются (copyMessage), а не пересылаются: клиент не видит аккаунт художницы.
const { adminOrderKeyboard } = require('./adminNotifyService');
const mongoose = require('mongoose');
const { Markup } = require('telegraf');
const Order = require('../models/Order');
const User = require('../models/User');
const ChatMessage = require('../models/ChatMessage');
const { escapeHtml } = require('../i18n');

// По каким заказам можно переписываться: от заявки до готового арта
const CHAT_STATUSES = ['pending', 'waitlist', 'awaiting_payment', 'accepted'];

// Типы сообщений, которые пересылаем (у всех есть подпись, куда встаёт заголовок)
const RELAYABLE_KINDS = ['text', 'photo', 'document', 'video', 'voice', 'audio', 'animation'];
const TEXT_LIMIT = 4096;
const CAPTION_LIMIT = 1024;

const shortId = (order) => order.id.slice(-6);

function messageKind(msg) {
    return RELAYABLE_KINDS.find(kind => msg[kind]) || null;
}

// Копирует сообщение в другой чат, добавив сверху заголовок (HTML).
// Если с заголовком не влезает в лимит Telegram — заголовок уходит отдельным сообщением.
// Возвращает id всех отправленных сообщений.
async function relayMessage(telegram, msg, targetChatId, headerHtml, extra = {}) {
    const kind = messageKind(msg);
    if (!kind) return null;

    if (kind === 'text') {
        const combined = `${headerHtml}\n${escapeHtml(msg.text)}`;
        if (combined.length <= TEXT_LIMIT) {
            const sent = await telegram.sendMessage(targetChatId, combined, { parse_mode: 'HTML', ...extra });
            return [sent.message_id];
        }
    } else {
        const caption = msg.caption ? `${headerHtml}\n${escapeHtml(msg.caption)}` : headerHtml;
        if (caption.length <= CAPTION_LIMIT) {
            const sent = await telegram.copyMessage(targetChatId, msg.chat.id, msg.message_id, { caption, parse_mode: 'HTML', ...extra });
            return [sent.message_id];
        }
    }

    const header = await telegram.sendMessage(targetChatId, headerHtml, { parse_mode: 'HTML', ...extra });
    const body = await telegram.copyMessage(targetChatId, msg.chat.id, msg.message_id);
    return [header.message_id, body.message_id];
}

async function rememberAdminMessages(orderId, messageIds) {
    if (!messageIds || !messageIds.length) return;
    await ChatMessage.insertMany(messageIds.map(adminMessageId => ({ adminMessageId, orderId: String(orderId) })));
}

async function findOrderByAdminMessage(adminMessageId) {
    const link = await ChatMessage.findOne({ adminMessageId }).sort({ createdAt: -1 });
    if (!link || !mongoose.isValidObjectId(link.orderId)) return null;
    return Order.findById(link.orderId);
}

async function setActiveChat(userId, orderId) {
    await User.updateOne({ userId }, { chatOrderId: orderId ? String(orderId) : null }, { upsert: true });
}

async function getActiveChat(userId) {
    const user = await User.findOne({ userId }).select('chatOrderId');
    return user?.chatOrderId || null;
}

// Кнопка «Ответить» под сообщениями художнице
function adminReplyKeyboard(order) {
    return Markup.inlineKeyboard([[Markup.button.callback('↩️ Ответить', `chat_reply_${order.id}`)]]);
}

function adminHeader(order, label = '💬') {
    return `${label} <b>#${shortId(order)}</b> · ${escapeHtml(order.username)}`;
}

// Служебное сообщение художнице по заказу: «Открыть в админке» + «Ответить». Ответ на него свайпом тоже уйдёт клиенту.
async function sendAdminOrderMessage(telegram, order, html) {
    const keyboard = adminOrderKeyboard(order.id, [[Markup.button.callback('↩️ Ответить', `chat_reply_${order.id}`)]]);
    const sent = await telegram.sendMessage(process.env.ADMIN_ID, html, { parse_mode: 'HTML', ...keyboard });
    await rememberAdminMessages(order.id, [sent.message_id]);
    return sent;
}

// Реакция 👌 = «доставлено». Не критично, ошибки игнорируем.
function markDelivered(telegram, chatId, messageId) {
    return telegram.callApi('setMessageReaction', {
        chat_id: chatId, message_id: messageId, reaction: [{ type: 'emoji', emoji: '👌' }]
    }).catch(() => {});
}

module.exports = {
    CHAT_STATUSES,
    shortId,
    messageKind,
    relayMessage,
    rememberAdminMessages,
    findOrderByAdminMessage,
    setActiveChat,
    getActiveChat,
    adminReplyKeyboard,
    adminHeader,
    sendAdminOrderMessage,
    markDelivered
};
