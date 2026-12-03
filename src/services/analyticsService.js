// Показатели для вкладки «Аналитика» и экспорт заказов в CSV.

const PAID_STATUSES = ['accepted', 'completed', 'refunded'];
const REACHED_PAYMENT_STATUSES = ['awaiting_payment', 'expired', ...PAID_STATUSES];

const share = (part, total) => (total ? part / total : null);

// orders: [{ status, priceUah, price, tipAmount, rating }]
function computeMetrics(orders) {
    const count = (statuses) => orders.filter(o => statuses.includes(o.status)).length;
    const completed = orders.filter(o => o.status === 'completed');
    const revenue = completed.reduce((sum, o) => sum + (o.priceUah || o.price || 0), 0);
    const rated = orders.filter(o => o.rating > 0);

    return {
        submitted: orders.length,
        paid: count(PAID_STATUSES),
        completed: completed.length,
        avgCheckUah: completed.length ? Math.round(revenue / completed.length) : null,
        // Доля заявок, которые дошли до оплаты
        conversion: share(count(PAID_STATUSES), orders.length),
        // Из тех, кому выставили оплату, — сколько не оплатили вовремя
        expiredShare: share(count(['expired']), count(REACHED_PAYMENT_STATUSES)),
        cancelledShare: share(count(['cancelled_by_client']), orders.length),
        declinedShare: share(count(['declined']), orders.length),
        tipsStars: orders.reduce((sum, o) => sum + (o.tipAmount || 0), 0),
        avgRating: rated.length ? Math.round(rated.reduce((s, o) => s + o.rating, 0) / rated.length * 10) / 10 : null
    };
}

const CSV_COLUMNS = [
    ['ID', o => String(o._id)],
    ['Дата', o => o.createdAt ? new Date(o.createdAt).toISOString().replace('T', ' ').slice(0, 16) : ''],
    ['Статус', o => o.status],
    ['Клиент', o => o.username],
    ['Telegram ID', o => o.userId],
    ['Формат', o => o.format],
    ['Покрас', o => o.color],
    ['Персонажей', o => o.characters],
    ['Фон', o => o.background],
    ['Срочный', o => (o.isUrgent ? 'да' : 'нет')],
    ['Цена UAH', o => o.priceUah ?? o.price],
    ['Цена USDT', o => o.priceUsdt],
    ['Цена Stars', o => o.priceStars],
    ['Способ оплаты', o => o.paymentMethod],
    ['Срок', o => (o.dueDate ? new Date(o.dueDate).toISOString().slice(0, 10) : '')],
    ['Правок скетча', o => o.sketchRevisions || 0],
    ['Оценка', o => o.rating || ''],
    ['Чаевые Stars', o => o.tipAmount || 0],
    ['Отзыв', o => o.reviewText],
    ['Описание', o => o.description]
];

// Ячейка CSV: кавычки удваиваются; значения, начинающиеся с = + - @ (формулы в Excel),
// экранируются апострофом — иначе текст клиента мог бы выполниться как формула.
function csvCell(value) {
    let s = value === null || value === undefined ? '' : String(value);
    if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;
    return /[";\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

// Разделитель «;» и BOM — так файл сразу правильно открывается в Excel с русской/украинской локалью
function buildOrdersCsv(orders) {
    const lines = [CSV_COLUMNS.map(([title]) => csvCell(title)).join(';')];
    for (const o of orders) lines.push(CSV_COLUMNS.map(([, get]) => csvCell(get(o))).join(';'));
    return '﻿' + lines.join('\r\n') + '\r\n';
}

module.exports = { computeMetrics, buildOrdersCsv, csvCell, PAID_STATUSES };
