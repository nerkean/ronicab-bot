// Алерты об ошибках художнице (ADMIN_ID) в Telegram — чтобы о падениях узнавать сразу, а не из логов.
// Одинаковые ошибки не чаще раза в 10 минут, всего не больше 20 алертов в час: сбой в цикле не зальёт чат.
const { escapeHtml } = require('../i18n');

const SAME_ERROR_COOLDOWN_MS = 10 * 60 * 1000;
const HOURLY_LIMIT = 20;

let alertBot = null;
const lastSentByKey = new Map();
let windowStart = 0;
let sentInWindow = 0;

function setAlertBot(bot) {
    alertBot = bot;
}

function describe(err) {
    if (!err) return 'unknown error';
    return err.description || err.message || String(err);
}

// Логирует ошибку и (с ограничением частоты) шлёт алерт. Никогда не бросает исключений.
function reportError(where, err) {
    console.error(`[${where}]`, err);
    if (!alertBot || !process.env.ADMIN_ID) return;

    const message = describe(err);
    const key = `${where}|${message.slice(0, 200)}`;
    const now = Date.now();
    if (now - (lastSentByKey.get(key) || 0) < SAME_ERROR_COOLDOWN_MS) return;
    if (now - windowStart > 60 * 60 * 1000) { windowStart = now; sentInWindow = 0; }
    if (sentInWindow >= HOURLY_LIMIT) return;

    lastSentByKey.set(key, now);
    sentInWindow++;
    if (lastSentByKey.size > 500) lastSentByKey.clear();

    alertBot.telegram.sendMessage(process.env.ADMIN_ID,
        `🛠 <b>Ошибка в боте</b>\n<code>${escapeHtml(where)}</code>\n${escapeHtml(message.slice(0, 800))}`,
        { parse_mode: 'HTML' }
    ).catch(e => console.error('[alertService] Не удалось отправить алерт:', e.message));
}

// Для тестов
function resetAlertState() {
    lastSentByKey.clear();
    windowStart = 0;
    sentInWindow = 0;
}

module.exports = { setAlertBot, reportError, resetAlertState };
