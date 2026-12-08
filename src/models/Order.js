const mongoose = require('mongoose');

const orderSchema = new mongoose.Schema({
    userId: Number,
    username: String,
    format: String,
    color: String,
    characters: { type: String, default: "1" },
    background: { type: String, default: "None" },
    description: String,
    // Референс хранится в Telegram (file_id фото, отправленного админу).
    referenceFileId: { type: String, default: null },
    // Все референсы заказа (до 3), первый совпадает с referenceFileId. У старых заказов поля нет.
    referenceFileIds: { type: [String], default: undefined },
    // Устаревшее: старые заказы хранили картинку целиком. Новые сюда не пишут.
    imageBase64: String,
    status: { type: String, default: 'pending' },
    price: { type: Number, default: 0 },
    priceUah: Number,
    priceUsdt: Number,
    priceStars: Number,
    paymentMethod: String,
    // ID платежа Telegram Stars — нужен для возврата звёзд (refundStarPayment)
    starsChargeId: { type: String, default: null },
    // До какого момента ждём оплату (ставится при переходе в awaiting_payment)
    paymentDeadline: { type: Date, default: null },
    // Когда клиент прислал чек (пока админ проверяет — заказ не протухает)
    receiptSentAt: { type: Date, default: null },
    // Скрин чека (file_id) — художница смотрит его в админке
    receiptFileId: { type: String, default: null },
    // Когда отправили напоминание «срок оплаты скоро истечёт» (сбрасывается при каждом новом дедлайне)
    paymentReminderSentAt: { type: Date, default: null },
    isUrgent: { type: Boolean, default: false },
    neededBy: { type: String, default: null },          // «нужно к дате» от клиента, YYYY-MM-DD (необязательно)
    // Срок готовности: ставится при оплате (work_days), художница может изменить
    dueDate: { type: Date, default: null },
    dueReminderSentAt: { type: Date, default: null },   // напоминание художнице «завтра срок»
    overdueNotifiedAt: { type: Date, default: null },   // напоминание «срок прошёл»
    declineReason: { type: String, default: null },    // причина отказа (DECLINE_REASONS), если художница её выбрала
    progressPingAt: { type: Date, default: null },      // последнее «работа идёт» клиенту (первый раз — отсчёт без сообщения)
    // Этап скетча: художница присылает скетч, клиент одобряет или просит правки
    sketchFileId: { type: String, default: null },
    sketchStatus: { type: String, default: null },      // null | 'sent' | 'revision_requested' | 'approved'
    sketchSentAt: { type: Date, default: null },
    sketchRevisions: { type: Number, default: 0 },      // сколько раз клиент просил правки
    finalImageFileId: { type: String, default: null },
    rating: { type: Number, default: 0 },
    reviewText: { type: String, default: '' },
    // Клиент скрыл имя в отзыве. null — отзыв оставлен до того, как это стали сохранять (в галерее имя не показываем)
    reviewAnonymous: { type: Boolean, default: null },
    // Клиент разрешил показать готовый арт (галочка в отзыве) и когда художница опубликовала его в канале
    artShareAllowed: { type: Boolean, default: false },
    artPublishedAt: { type: Date, default: null },
    tipAmount: { type: Number, default: 0 },
    createdAt: { type: Date, default: Date.now }
});

orderSchema.index({ status: 1, createdAt: 1 });
orderSchema.index({ userId: 1, createdAt: -1 });

module.exports = mongoose.model('Order', orderSchema);
