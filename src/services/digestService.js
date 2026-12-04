// Утренняя сводка художнице: раз в день в digest_hour (по Киеву) — что ждёт её действий.
// Если ничего не ждёт и в работе пусто, сводка не приходит. Перезапуски не плодят дублей:
// дата последней сводки — служебный ключ в Settings.
const { Markup } = require('telegraf');
const Order = require('../models/Order');
const Settings = require('../models/Settings');
const { getSetting } = require('./settingsService');
const { reportError } = require('./alertService');
const { escapeHtml } = require('../i18n');

const TIME_ZONE = 'Europe/Kyiv';
const CHECK_INTERVAL_MS = 10 * 60 * 1000;
const LAST_DIGEST_KEY = 'last_digest_date'; // служебный ключ в Settings (не показывается в админке)
const DAY_MS = 24 * 60 * 60 * 1000;

// Дата (YYYY-MM-DD) и час по Киеву
function kyivNow(now = new Date()) {
    const parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
        timeZone: TIME_ZONE, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23'
    }).formatToParts(now).map(p => [p.type, p.value]));
    return { date: `${parts.year}-${parts.month}-${parts.day}`, hour: Number(parts.hour) };
}

const short = (o) => `#${o.id.slice(-6)}`;
const who = (o) => `${short(o)} ${escapeHtml(o.username || '')}`.trim();
const fmtDate = (d) => new Date(d).toLocaleDateString('ru-RU', { day: 'numeric', month: 'long', timeZone: TIME_ZONE });

// Текст сводки или null, если писать не о чем
async function buildDigest(now = new Date()) {
    const [pending, receipts, waitlist, work] = await Promise.all([
        Order.find({ status: 'pending' }).sort({ createdAt: 1 }).select('username isUrgent'),
        Order.find({ status: 'awaiting_payment', receiptSentAt: { $ne: null } }).sort({ receiptSentAt: 1 }).select('username paymentMethod'),
        Order.countDocuments({ status: 'waitlist' }),
        Order.find({ status: 'accepted' }).sort({ dueDate: 1 }).select('username dueDate sketchStatus')
    ]);
    const awaitingPayment = await Order.countDocuments({ status: 'awaiting_payment', receiptSentAt: null });
    if (!pending.length && !receipts.length && !work.length) return null;

    const list = (orders, fmt = who) => orders.slice(0, 5).map(fmt).join(', ') + (orders.length > 5 ? ` и ещё ${orders.length - 5}` : '');
    const overdue = work.filter(o => o.dueDate && o.dueDate < now);
    const soon = work.filter(o => o.dueDate && o.dueDate >= now && o.dueDate - now <= 2 * DAY_MS);
    const fixes = work.filter(o => o.sketchStatus === 'revision_requested');

    const lines = ['☀️ <b>Доброе утро! Сводка на сегодня</b>', ''];
    const todo = [];
    if (pending.length) todo.push(`🆕 Новых заявок: <b>${pending.length}</b> - ${list(pending, o => who(o) + (o.isUrgent ? ' 🚨' : ''))}`);
    if (receipts.length) todo.push(`💸 Чеков ждут проверки: <b>${receipts.length}</b> - ${list(receipts)}`);
    if (overdue.length) todo.push(`🔥 Срок прошёл: ${list(overdue, o => `${who(o)} (до ${fmtDate(o.dueDate)})`)}`);
    if (soon.length) todo.push(`⏰ Скоро срок: ${list(soon, o => `${who(o)} (до ${fmtDate(o.dueDate)})`)}`);
    if (fixes.length) todo.push(`✏️ Ждут правок скетча: ${list(fixes)}`);
    if (todo.length) lines.push('<b>Нужно сделать:</b>', ...todo, '');
    else lines.push('✅ Срочных дел нет.', '');

    lines.push(`🎨 В работе: ${work.length} · 🟣 ждут оплату: ${awaitingPayment} · 🟠 в листе ожидания: ${waitlist}`);
    return lines.join('\n');
}

let running = false;

// Пора ли слать: включено, наступил digest_hour, сегодня ещё не отправляли
async function sendDailyDigest(bot, now = new Date()) {
    if (running || !process.env.ADMIN_ID) return false;
    running = true;
    try {
        if (!await getSetting('daily_digest')) return false;
        const { date, hour } = kyivNow(now);
        if (hour < await getSetting('digest_hour')) return false;

        // Атомарно «забираем» сегодняшний день — вторая проверка в этот день ничего не отправит
        const claimed = await Settings.findOneAndUpdate(
            { key: LAST_DIGEST_KEY, value: { $ne: date } },
            { value: date },
            { upsert: true, returnDocument: 'before' }
        ).catch(e => (e.code === 11000 ? 'taken' : Promise.reject(e)));
        if (claimed === 'taken') return false;

        const text = await buildDigest(now);
        if (!text) return false;
        try {
            await bot.telegram.sendMessage(process.env.ADMIN_ID, text, {
                parse_mode: 'HTML',
                ...Markup.inlineKeyboard([[Markup.button.webApp('📋 Открыть админку', `${process.env.WEBAPP_URL}/admin.html`)]])
            });
        } catch (e) {
            // Не дошла — вернём прошлую дату, следующая проверка попробует снова
            await Settings.updateOne({ key: LAST_DIGEST_KEY, value: date }, { value: claimed?.value ?? '' });
            throw e;
        }
        return true;
    } finally {
        running = false;
    }
}

function startDigestJob(bot) {
    const run = () => sendDailyDigest(bot).catch(e => reportError('Утренняя сводка', e));
    run();
    return setInterval(run, CHECK_INTERVAL_MS);
}

module.exports = { buildDigest, sendDailyDigest, startDigestJob, kyivNow, LAST_DIGEST_KEY };
