const mongoose = require('mongoose');

// Связка «сообщение в чате художницы → заказ». Нужна, чтобы художница могла ответить клиенту
// свайпом (reply) на пересланное сообщение. Само содержимое переписки не храним — оно в Telegram.
const chatMessageSchema = new mongoose.Schema({
    adminMessageId: { type: Number, required: true, index: true },
    orderId: { type: String, required: true },
    // Через 90 дней связка не нужна: заказ давно закрыт, переписка по нему тоже
    createdAt: { type: Date, default: Date.now, expires: 60 * 60 * 24 * 90 }
});

module.exports = mongoose.model('ChatMessage', chatMessageSchema);
