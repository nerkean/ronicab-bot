// Настройки, которые художница меняет сама в админке (вкладка «Настройки»).
// Хранятся в коллекции Settings как пары key/value.
const Settings = require('../models/Settings');

const SETTINGS_SCHEMA = {
    commissions_open:      { type: 'bool', default: true },                // принимаются ли новые заказы
    max_slots:             { type: 'int', min: 1, max: 50, default: 3 },
    payment_timeout_hours: { type: 'int', min: 1, max: 720, default: 48 },
    work_days:             { type: 'int', min: 1, max: 60, default: 7 },     // срок работы после оплаты, дней
    auto_usdt_rate:        { type: 'bool', default: false },               // курс USDT по Монобанку
    free_revisions:        { type: 'int', min: 0, max: 10, default: 3 },   // бесплатных правок скетча
    payment_card:          { type: 'string', max: 64, default: '' },   // номер карты для UAH
    usdt_wallet:           { type: 'string', max: 128, default: '' },  // кошелёк USDT TRC-20
    social_telegram:       { type: 'url', default: '' },
    social_instagram:      { type: 'url', default: '' },
    reviews_channel_url:   { type: 'url', default: '' },               // ссылка на канал отзывов (кнопка в /post_rules)
    rules_channel:         { type: 'string', max: 64, default: '' },   // @канал или -100… id, куда /post_rules публикует пост
    banner_url:            { type: 'url', default: '' },               // картинка в /start (пусто = первая работа из портфолио)
    art_credit:            { type: 'string', max: 64, default: '@ronicab' }, // кого отметить при публикации арта (подпись к готовому арту; пусто = без строки)
    daily_digest:          { type: 'bool', default: true },            // утренняя сводка художнице
    digest_hour:           { type: 'int', min: 0, max: 23, default: 10 },  // во сколько (по Киеву) приходит сводка
    // Быстрые ответы в переписке: по шаблону на строку (до 6)
    progress_ping_days:    { type: 'int', min: 0, max: 30, default: 3 },   // раз в сколько дней клиенту «работа идёт» (0 — не писать)
    sketch_watermark:      { type: 'string', max: 32, default: '@ronicab' }, // водяной знак на скетче (латиница; пусто — без знака)
    // Отпуск: до какой даты (YYYY-MM-DD, включительно, по Киеву; пусто — не в отпуске) и пара слов для клиентов
    vacation_until:        { type: 'date', default: '' },
    vacation_note:         { type: 'string', max: 300, default: '' },
    quick_replies:         { type: 'string', max: 1000, default: 'Спасибо за заказ! Скоро приступлю 🎨\nПолучила, отвечу чуть позже 💜\nОплату получила, спасибо!\nСкетч будет в ближайшие дни ✏️' },
};

function normalizeValue(key, raw) {
    const spec = SETTINGS_SCHEMA[key];
    if (!spec) throw new Error(`Неизвестная настройка ${key}`);

    if (spec.type === 'bool') {
        if (raw === true || raw === 'true') return true;
        if (raw === false || raw === 'false') return false;
        throw new Error(`${key}: нужно true или false`);
    }

    if (spec.type === 'int') {
        const n = Number(raw);
        if (!Number.isInteger(n) || n < spec.min || n > spec.max) {
            throw new Error(`${key}: нужно целое число от ${spec.min} до ${spec.max}`);
        }
        return n;
    }

    const s = String(raw ?? '').trim();
    if (spec.type === 'date') {
        if (s === '') return '';
        const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
        const d = m && new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
        if (!d || d.getUTCMonth() !== +m[2] - 1 || d.getUTCDate() !== +m[3]) throw new Error(`${key}: дата в формате ГГГГ-ММ-ДД`);
        return s;
    }
    if (spec.type === 'url') {
        if (s === '') return '';
        let u;
        try { u = new URL(s); } catch { throw new Error(`${key}: некорректная ссылка`); }
        if (u.protocol !== 'https:') throw new Error(`${key}: ссылка должна начинаться с https://`);
        return s;
    }
    if (s.length > spec.max) throw new Error(`${key}: не длиннее ${spec.max} символов`);
    return s;
}

async function getSettings() {
    const docs = await Settings.find({ key: { $in: Object.keys(SETTINGS_SCHEMA) } });
    const result = {};
    for (const [key, spec] of Object.entries(SETTINGS_SCHEMA)) result[key] = spec.default;
    for (const doc of docs) result[doc.key] = doc.value;
    return result;
}

async function getSetting(key) {
    const doc = await Settings.findOne({ key });
    return doc ? doc.value : SETTINGS_SCHEMA[key].default;
}

// Проверяет объект { key: value } целиком; бросает Error с понятным текстом при первой ошибке
function normalizeSettings(updates) {
    const normalized = {};
    for (const [key, raw] of Object.entries(updates || {})) {
        normalized[key] = normalizeValue(key, raw);
    }
    return normalized;
}

// Сначала валидирует всё, потом сохраняет (всё или ничего).
async function updateSettings(updates) {
    const normalized = normalizeSettings(updates);
    for (const [key, value] of Object.entries(normalized)) {
        await Settings.findOneAndUpdate({ key }, { value }, { upsert: true });
    }
    return normalized;
}

module.exports = { SETTINGS_SCHEMA, getSettings, getSetting, normalizeSettings, updateSettings };
