// Устойчивость к сбоям связи:
// 1) long polling переживает «409 Conflict» (две копии бота во время деплоя): тихий повтор,
//    бот снова получает сообщения; алерт художнице — только если конфликт тянется долго;
// 2) короткий обрыв связи с MongoDB — без алерта; долгий — алерт и «восстановлено» (на настоящей базе).
const path = require('path');
const { ROOT, createChecker } = require('./helpers');
const P = (m) => require(path.join(ROOT, m));

const { check, finish } = createChecker();
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const { Telegraf, TelegramError } = require(path.join(ROOT, 'node_modules/telegraf'));
const { startPollingWithRetry, isConflict } = P('src/services/pollingService');

const conflict = () => new TelegramError({ error_code: 409, description: 'Conflict: terminated by other getUpdates request; make sure that only one bot instance is running' });

(async () => {
    // ---------- Настоящий Telegraf: первый getUpdates — 409, дальше Telegram отвечает нормально ----------
    const bot = new Telegraf('123456:TEST_TOKEN');
    let getUpdatesCalls = 0;
    let conflictsLeft = 2;
    bot.telegram.callApi = async (method) => {
        if (method === 'getMe') return { id: 1, is_bot: true, first_name: 'b', username: 'b' };
        if (method === 'deleteWebhook') return true;
        if (method === 'getUpdates') {
            getUpdatesCalls++;
            if (conflictsLeft > 0) { conflictsLeft--; throw conflict(); }
            if (getUpdatesCalls === 3) return [{ update_id: 10, message: { message_id: 1, date: 0, chat: { id: 5, type: 'private' }, from: { id: 5, is_bot: false, first_name: 'K' }, text: 'привет' } }];
            await sleep(30);
            return [];
        }
        return true;
    };
    const received = [];
    bot.on('message', (ctx) => { received.push(ctx.message.text); });
    const alerts = [];
    let stopping = false;
    startPollingWithRetry(bot, { isStopping: () => stopping, reportError: (where, e) => alerts.push(`${where}: ${e.message}`), retryMs: 50 });
    await sleep(500);
    check('После двух 409 опрос возобновился сам и сообщение дошло', received.includes('привет') && getUpdatesCalls > 3, `calls=${getUpdatesCalls} received=${received}`);
    check('Короткий конфликт (деплой) — художнице ничего не пишем', alerts.length === 0, alerts.join(' | '));
    stopping = true;
    bot.stop('test');
    await sleep(100);

    // ---------- Долгий конфликт: две копии работают постоянно ----------
    let clock = 0;
    const scheduled = [];
    const fake = { launch: async () => { throw conflict(); } };
    const longAlerts = [];
    startPollingWithRetry(fake, {
        reportError: (where, e) => longAlerts.push(`${where}: ${e.message}`),
        retryMs: 10000, alertAfterMs: 180000,
        now: () => clock, schedule: (fn, ms) => scheduled.push({ fn, ms })
    });
    for (let i = 0; i < 30; i++) {
        await sleep(0);
        const next = scheduled.shift();
        if (!next) break;
        clock += next.ms;
        next.fn();
    }
    await sleep(0);
    check('Конфликт дольше 3 минут — один понятный алерт «Две копии бота»',
        longAlerts.length === 1 && /Две копии бота/.test(longAlerts[0]) && /только одна/.test(longAlerts[0]), longAlerts.join(' | '));

    // ---------- Другие ошибки и остановка ----------
    const other = [];
    startPollingWithRetry({ launch: async () => { throw new TelegramError({ error_code: 401, description: 'Unauthorized' }); } },
        { reportError: (where) => other.push(where), schedule: () => other.push('retry') });
    await sleep(0);
    check('Другая ошибка (неверный токен) — сразу алерт, без бесконечных повторов', other.join() === 'bot.launch', other.join());
    const afterStop = [];
    startPollingWithRetry({ launch: async () => { throw conflict(); } },
        { isStopping: () => true, reportError: () => afterStop.push('alert'), schedule: () => afterStop.push('retry') });
    await sleep(0);
    check('Во время остановки (деплой гасит старую копию) — ни повторов, ни алертов', afterStop.length === 0);
    check('isConflict узнаёт 409', isConflict(conflict()) && !isConflict(new Error('x')));

    // ---------- Связь с MongoDB: настоящая база останавливается и запускается снова ----------
    const { MongoMemoryServer } = require('mongodb-memory-server');
    const mongoose = require(path.join(ROOT, 'node_modules/mongoose'));
    const { watchDbConnection } = P('src/services/dbWatchService');
    const mongo = await MongoMemoryServer.create();
    const dbAlerts = [];
    const dbNotes = [];
    let dbStopping = false;
    watchDbConnection(mongoose.connection, {
        reportError: (where, e) => dbAlerts.push(`${where}: ${e.message}`),
        notify: (text) => dbNotes.push(text),
        isStopping: () => dbStopping,
        graceMs: 2500
    });
    await mongoose.connect(mongo.getUri(), { serverSelectionTimeoutMS: 5000, heartbeatFrequencyMS: 500 });
    const outage = async (ms) => {
        await mongo.stop({ doCleanup: false, force: false });
        await sleep(ms);
        await mongo.start(true);
        for (let i = 0; i < 40 && mongoose.connection.readyState !== 1; i++) await sleep(250);
        await sleep(300);
    };
    await outage(1000);
    check('Короткий обрыв базы (1 с) - художнице ничего не пишем', dbAlerts.length === 0 && dbNotes.length === 0 && mongoose.connection.readyState === 1,
        `alerts=${dbAlerts} notes=${dbNotes} state=${mongoose.connection.readyState}`);
    await outage(4500);
    check('Долгий обрыв - один алерт о том, что базы нет, с подсказкой что проверить',
        dbAlerts.length === 1 && /Нет связи с базой/.test(dbAlerts[0]) && /пароль/.test(dbAlerts[0]), dbAlerts.join(' | '));
    check('После долгого обрыва связь вернулась - «восстановлена»', dbNotes.length === 1 && /восстановлена/.test(dbNotes[0]), dbNotes.join(' | '));
    dbStopping = true;
    await mongoose.disconnect();
    await sleep(3000);
    check('Остановка бота (отключение от базы) - без алерта', dbAlerts.length === 1);
    await mongo.stop();

    finish();
})().catch(e => { console.error('FATAL', e); process.exit(2); });
