// Сроки готовности заказов (ETA): ставятся при оплате, художнице приходят напоминания.
const { notifyAdminAboutOrderEvent } = require('./adminNotifyService');
const Order = require('../models/Order');
const { getSetting } = require('./settingsService');
const { reportError } = require('./alertService');
const { getUserT } = require('../i18n');
const { getVacation } = require('./vacationService');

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
        await notifyAdminAboutOrderEvent(bot.telegram, order, '⏰ <b>Скоро срок</b>', [`Обещано до ${fmtAdmin(order.dueDate)}.`]);
    }

    const overdue = await Order.find({ status: 'accepted', overdueNotifiedAt: null, dueDate: { $ne: null, $lt: new Date(now) } });
    for (const candidate of overdue) {
        const order = await Order.findOneAndUpdate({ _id: candidate._id, overdueNotifiedAt: null }, { overdueNotifiedAt: new Date() });
        if (!order) continue;
        await notifyAdminAboutOrderEvent(bot.telegram, order, '⚠️ <b>Срок прошёл</b>',
            [`Обещано было до ${fmtAdmin(order.dueDate)}. Если нужно больше времени — измените срок в админке, клиент получит уведомление.`]);
    }
}

// «🖌 Работа идёт»: клиенту с заказом в работе раз в progress_ping_days дней — что всё в порядке и какой срок.
// Первый проход только запоминает время (заказ только что оплачен — клиент и так получил срок).
// Не пишем: во время отпуска, когда срок уже прошёл (художница решает сама) и когда клиент должен ответить на скетч.
async function sendProgressUpdates(bot, now = new Date()) {
    const everyDays = await getSetting('progress_ping_days');
    if (!everyDays || await getVacation(now)) return 0;

    await Order.updateMany({ status: 'accepted', progressPingAt: null }, { progressPingAt: now });
    const before = new Date(now.getTime() - everyDays * DAY_MS);
    const candidates = await Order.find({
        status: 'accepted', progressPingAt: { $lte: before },
        dueDate: { $gt: now }, sketchStatus: { $ne: 'sent' }
    }).select('_id');

    let sent = 0;
    for (const { _id } of candidates) {
        // Атомарно: два прохода подряд не отправят одно и то же дважды
        const order = await Order.findOneAndUpdate({ _id, progressPingAt: { $lte: before } }, { progressPingAt: now });
        if (!order) continue;
        const t = await getUserT(order.userId);
        try {
            await bot.telegram.sendMessage(order.userId,
                t('progress_ping', { orderId: String(order.id).slice(-6), date: formatDueDate(t, order.dueDate) }), { parse_mode: 'HTML' });
            sent++;
        } catch (e) {
            // Клиент заблокировал бота — не страшно, следующая попытка через тот же интервал
            console.error(`[Работа идёт] Не доставлено клиенту ${order.userId}:`, e.message);
        }
    }
    return sent;
}

function startDeadlineJob(bot) {
    const run = () => Promise.all([
        remindDueDates(bot).catch(e => reportError('Напоминания о сроках', e)),
        sendProgressUpdates(bot).catch(e => reportError('«Работа идёт» клиентам', e))
    ]);
    run();
    return setInterval(run, CHECK_INTERVAL_MS);
}

module.exports = { endOfDayAfter, dueDateFromNow, formatDueDate, remindDueDates, sendProgressUpdates, startDeadlineJob, DAY_MS };
