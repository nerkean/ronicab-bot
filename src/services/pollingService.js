// Long polling с переживанием «409 Conflict».
// При деплое хостинг часто запускает новую копию бота раньше, чем гасит старую: несколько секунд
// обе спрашивают у Telegram обновления, и одна получает «409: terminated by other getUpdates request».
// Telegraf в этом случае просто прекращает опрос навсегда — если не повезло новой копии, бот молчит
// до следующего перезапуска. Поэтому: при 409 тихо пробуем снова через RETRY_MS, а художнице пишем,
// только если конфликт тянется дольше ALERT_AFTER_MS — значит, действительно работают две копии.
const RETRY_MS = 10 * 1000;
const ALERT_AFTER_MS = 3 * 60 * 1000;
// Если опрос проработал дольше этого без ошибок — следующий конфликт считаем новым эпизодом
const HEALTHY_RUN_MS = 60 * 1000;

const isConflict = (e) => e?.response?.error_code === 409 || e?.code === 409;

function startPollingWithRetry(bot, {
    isStopping = () => false,
    onLaunch = () => {},
    reportError,
    retryMs = RETRY_MS,
    alertAfterMs = ALERT_AFTER_MS,
    now = () => Date.now(),
    schedule = (fn, ms) => setTimeout(fn, ms)
} = {}) {
    let conflictSince = null;
    let alerted = false;

    const run = () => {
        if (isStopping()) return;
        const startedAt = now();
        bot.launch(onLaunch).catch((e) => {
            if (isStopping()) return;
            if (!isConflict(e)) {
                reportError('bot.launch', e);
                return;
            }
            if (now() - startedAt > HEALTHY_RUN_MS) { conflictSince = null; alerted = false; }
            if (conflictSince === null) conflictSince = now();
            console.warn(`⚠️  409 Conflict: Telegram видит вторую копию бота. Повтор через ${Math.round(retryMs / 1000)} с`);
            if (!alerted && now() - conflictSince >= alertAfterMs) {
                alerted = true;
                reportError('Две копии бота', new Error(
                    'Уже несколько минут Telegram видит вторую копию бота с тем же токеном, и они мешают друг другу. ' +
                    'Проверьте, что запущена только одна (хостинг, pm2, тестовый запуск с боевым токеном).'));
            }
            schedule(run, retryMs);
        });
    };
    run();
}

module.exports = { startPollingWithRetry, isConflict };
