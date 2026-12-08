// Режим отпуска: художница указывает в настройках, до какого дня её нет (vacation_until, по Киеву).
// Пока отпуск идёт, форма показывает плашку, а на сообщения в переписке клиент получает автоответ
// (не чаще раза в 12 часов). Сообщения всё равно доходят до художницы.
const User = require('../models/User');
const { getSetting } = require('./settingsService');
const { kyivNow } = require('./digestService');

const AUTOREPLY_EVERY_MS = 12 * 60 * 60 * 1000;

// { until: 'YYYY-MM-DD', note } или null, если отпуска нет / он закончился
async function getVacation(now = new Date()) {
    const until = await getSetting('vacation_until');
    if (!until || kyivNow(now).date > until) return null;
    return { until, note: await getSetting('vacation_note') };
}

// «до 10 января» на языке клиента (дату храним без времени — показываем как есть, без сдвига поясов)
function formatVacationDate(t, until) {
    const [y, m, d] = until.split('-').map(Number);
    return new Date(Date.UTC(y, m - 1, d)).toLocaleDateString(t('date_locale'), { day: 'numeric', month: 'long', timeZone: 'UTC' });
}

// Атомарно «занимает» автоответ для клиента: true — можно отправлять, false — недавно уже отвечали
async function claimAutoreply(userId, now = new Date()) {
    const since = new Date(now.getTime() - AUTOREPLY_EVERY_MS);
    try {
        // upsert: у клиента может ещё не быть записи User. Если запись есть, но автоответ был недавно,
        // фильтр не совпадёт и upsert попробует вставить дубль userId — это E11000, то есть «уже отвечали»
        const res = await User.updateOne(
            { userId, $or: [{ vacationRepliedAt: null }, { vacationRepliedAt: { $lt: since } }] },
            { $set: { vacationRepliedAt: now } },
            { upsert: true }
        );
        return res.modifiedCount === 1 || res.upsertedCount === 1;
    } catch (e) {
        if (e.code === 11000) return false;
        throw e;
    }
}

module.exports = { getVacation, formatVacationDate, claimAutoreply, AUTOREPLY_EVERY_MS };
