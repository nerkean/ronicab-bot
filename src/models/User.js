const mongoose = require('mongoose');

const userSchema = new mongoose.Schema({
    userId: { type: Number, required: true, unique: true },
    lang: { type: String, default: 'ru' },
    // Заказ, по которому сейчас идёт переписка с художницей (у админа — с каким клиентом)
    chatOrderId: { type: String, default: null },
    // Ждёт уведомления «коммишки открыты» (подписался, пока приём был закрыт)
    notifyOnOpen: { type: Boolean, default: false },
    // Заметка художницы о клиенте (видна только в админке; удаляется вместе с данными по /delete_my_data)
    adminNote: { type: String, default: '', maxlength: 1000 },
    // Когда клиенту последний раз ушёл автоответ «художница в отпуске» (не чаще раза в 12 ч)
    vacationRepliedAt: { type: Date, default: null },
    // Когда показали онбординг «как всё устроено» (один раз, при первом /start)
    onboardedAt: { type: Date, default: null }
});

module.exports = mongoose.model('User', userSchema);