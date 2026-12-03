// Уведомления художнице по заказу: коротко + кнопка «📋 Открыть в админке» (Mini App сразу на этом заказе).
// Все действия над заказом — в админке, в чате только сигнал «что-то случилось».
const { Markup } = require('telegraf');
const { escapeHtml } = require('../i18n');

// Названия опций для сообщений художнице (тексты админке — на русском)
const OPTION_NAMES = {
    'Full body': 'в полный рост', 'Half body': 'по пояс', 'Avatar': 'аватарка',
    'Sketch': 'скетч', 'Flat Colors': 'базовые цвета', 'Full Render': 'фулл рендер',
    'None': 'без фона', 'Simple': 'простой фон', 'Complex': 'сложный фон'
};
const optionName = (value) => OPTION_NAMES[value] || value || '—';

const shortId = (order) => String(order.id || order._id).slice(-6);

function adminOrderUrl(orderId) {
    return `${process.env.WEBAPP_URL}/admin.html?order=${orderId}`;
}

function openInAdminButton(orderId) {
    return Markup.button.webApp('📋 Открыть в админке', adminOrderUrl(orderId));
}

// extraRows — дополнительные ряды кнопок под «Открыть в админке» (например, «↩️ Ответить» в переписке)
function adminOrderKeyboard(orderId, extraRows = []) {
    return Markup.inlineKeyboard([[openInAdminButton(String(orderId))], ...extraRows]);
}

// Одна строка о заказе: «@ник · в полный рост, базовые цвета, 3 перс.»
function orderSummary(order) {
    const chars = Number(order.characters) > 1 ? `, ${order.characters} перс.` : '';
    return `${escapeHtml(order.username || '—')} · ${escapeHtml(optionName(order.format))}, ${escapeHtml(optionName(order.color))}${chars}`;
}

// title — уже HTML (например, «🆕 <b>Новый заказ</b>»), lines — дополнительные строки (HTML)
async function notifyAdminAboutOrderEvent(telegram, order, title, lines = [], { extraRows = [] } = {}) {
    const text = [`${title} · #${shortId(order)}`, orderSummary(order), ...lines.filter(Boolean)].join('\n');
    return telegram.sendMessage(process.env.ADMIN_ID, text, { parse_mode: 'HTML', ...adminOrderKeyboard(order.id || order._id, extraRows) });
}

// Картинки, которые нужно хранить (референсы), живут в Telegram: загружаем и запоминаем file_id.
// Куда: STORAGE_CHANNEL_ID, иначе BACKUP_CHANNEL_ID (приватный канал бэкапов), иначе — тихо в чат художницы.
async function storeImages(telegram, buffers, caption) {
    if (!buffers.length) return [];
    const chatId = process.env.STORAGE_CHANNEL_ID || process.env.BACKUP_CHANNEL_ID || process.env.ADMIN_ID;
    const silent = { disable_notification: true };
    const messages = buffers.length === 1
        ? [await telegram.sendPhoto(chatId, { source: buffers[0] }, { caption, ...silent })]
        : await telegram.sendMediaGroup(chatId, buffers.map((buffer, i) => ({ type: 'photo', media: { source: buffer }, ...(i === 0 ? { caption } : {}) })), silent);
    return messages.map(m => m.photo[m.photo.length - 1].file_id);
}

module.exports = { optionName, orderSummary, adminOrderUrl, openInAdminButton, adminOrderKeyboard, notifyAdminAboutOrderEvent, storeImages };
