const mongoose = require('mongoose');

const userSchema = new mongoose.Schema({
    userId: { type: Number, required: true, unique: true },
    lang: { type: String, default: 'ru' },
    // Заказ, по которому сейчас идёт переписка с художницей (у админа — с каким клиентом)
    chatOrderId: { type: String, default: null },
    // Ждёт уведомления «коммишки открыты» (подписался, пока приём был закрыт)
    notifyOnOpen: { type: Boolean, default: false }
});

module.exports = mongoose.model('User', userSchema);