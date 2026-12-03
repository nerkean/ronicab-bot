// Сроки готовности заказов (ETA): ставятся при оплате, художнице приходят напоминания.
const { Markup } = require('telegraf');
const Order = require('../models/Order');
const { getSetting } = require('./settingsService');
const { escapeHtml } = require('../i18n');
const { reportError } = require('./alertService');

const DAY_MS = 24 * 60 * 60 * 1000;
const CHECK_INTERVAL_MS = 60 * 60 * 1000;
const REMIND_BEFORE_MS = DAY_MS;

// Срок — конец дня через N дней: «до 15 марта» включительно
function endOfDayAfter(days, from = new Date()) {
    const d = new Date(from.getTime() + days * DAY_MS);
    d.setHours(23, 59, 0, 0);
    return d;
}

async function dueDateFromNow() {
    return endOfDayAfter(await getSetting('work_days'));
}

// «15 марта» / «15 березня» / «March 15» — на языке клиента
function formatDueDate(t, date) {
    return new Date(date).toLocaleDateString(t('date_locale'), { day: 'numeric', month: 'long' });
}

function dueKeyboard(orderId) {
    return Markup.inlineKeyboard([
        [Markup.button.callback('📅 Изменить срок', `due_change_${orderId}`)],
        [Markup.button.callback('🏁 Арт готов!', `finish_${orderId}`)]
    ]);
}

const fmtAdmin = (date) => new Date(date).toLocaleDateString('ru-RU', { day: 'numeric', month: 'long' });

// Напоминания художнице: за сутки до срока и когда срок прошёл. Каждое — один раз (атомарная метка).
async function remindDueDates(bot) {
    const now = Date.now();

    const soon = await Order.find({
        status: 'accepted', dueReminderSentAt: null,
        dueDate: { $gt: new Date(now), $lte: new Date(now + REMIND_BEFORE_MS) }
    });
    for (const candidate of soon) {
        const order = await Order.findOneAndUpdate({ _id: candidate._id, dueReminderSentAt: null }, { dueReminderSentAt: new Date() });
        if (!order) continue;
        await bot.telegram.sendMessage(process.env.ADMIN_ID,
            `⏰ <b>Скоро срок</b> · #${order.id.slice(-6)} · ${escapeHtml(order.username)}\nОбещано до ${fmtAdmin(order.dueDate)}.`,
            { parse_mode: 'HTML', ...dueKeyboard(order.id) });
    }

    const overdue = await Order.find({ status: 'accepted', overdueNotifiedAt: null, dueDate: { $ne: null, $lt: new Date(now) } });
    for (const candidate of overdue) {
        const order = await Order.findOneAndUpdate({ _id: candidate._id, overdueNotifiedAt: null }, { overdueNotifiedAt: new Date() });
        if (!order) continue;
        await bot.telegram.sendMessage(process.env.ADMIN_ID,
            `⚠️ <b>Срок прошёл</b> · #${order.id.slice(-6)} · ${escapeHtml(order.username)}\nОбещано было до ${fmtAdmin(order.dueDate)}. ` +
            'Если нужно больше времени — измените срок, клиент получит уведомление.',
            { parse_mode: 'HTML', ...dueKeyboard(order.id) });
    }
}

function startDeadlineJob(bot) {
    const run = () => remindDueDates(bot).catch(e => reportError('Напоминания о сроках', e));
    run();
    return setInterval(run, CHECK_INTERVAL_MS);
}

module.exports = { endOfDayAfter, dueDateFromNow, formatDueDate, remindDueDates, startDeadlineJob, DAY_MS };
