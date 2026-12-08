const fs = require('fs');
const path = require('path');
const dotenv = require('dotenv');

// `npm run dev` запускает с флагом --dev: отдельный .env.dev (тестовый бот + тестовая база),
// всегда long polling, бэкапы — только если явно задан BACKUP_CHANNEL_ID в .env.dev
const IS_DEV = process.argv.includes('--dev');
loadEnv();
validateEnv();

function loadEnv() {
    if (!IS_DEV) {
        dotenv.config({ quiet: true });
        return;
    }

    const devPath = path.join(__dirname, '.env.dev');
    if (!fs.existsSync(devPath)) {
        console.error('❌ Для dev-режима нужен файл .env.dev.\n' +
            '   Скопируй .env.dev.example в .env.dev и впиши токен ТЕСТОВОГО бота и ТЕСТОВУЮ базу.');
        process.exit(1);
    }
    dotenv.config({ path: devPath, quiet: true });

    // Защита боевого бота: при старте polling Telegraf снимает webhook, и с боевым токеном
    // прод перестал бы получать сообщения. С боевой базой тесты испортили бы реальные заказы.
    const prodPath = path.join(__dirname, '.env');
    if (fs.existsSync(prodPath)) {
        const prod = dotenv.parse(fs.readFileSync(prodPath));
        const clashes = ['BOT_TOKEN', 'MONGO_URI'].filter(key => prod[key] && prod[key] === process.env[key]);
        if (clashes.length) {
            console.error(`❌ В .env.dev ${clashes.join(' и ')} ${clashes.length > 1 ? 'совпадают' : 'совпадает'} с боевым .env. Dev-режим не запущен.\n` +
                '   Создай тестового бота через @BotFather и отдельную базу (или другое имя базы в MONGO_URI).');
            process.exit(1);
        }
    }
}

// Понятная ошибка при старте вместо падения где-то в глубине при первом заказе
function validateEnv() {
    const errors = [];
    const env = process.env;
    if (!env.BOT_TOKEN || !/^\d+:[\w-]+$/.test(env.BOT_TOKEN)) errors.push('BOT_TOKEN - токен от @BotFather вида 123456:ABC…');
    if (!env.MONGO_URI || !/^mongodb(\+srv)?:\/\//.test(env.MONGO_URI)) errors.push('MONGO_URI - строка подключения mongodb:// или mongodb+srv://');
    if (!env.ADMIN_ID || !/^\d+$/.test(env.ADMIN_ID)) errors.push('ADMIN_ID - числовой Telegram ID художницы');
    if (!env.WEBAPP_URL || !/^https:\/\//.test(env.WEBAPP_URL)) errors.push('WEBAPP_URL - адрес Mini App, обязательно https://');
    if (env.PORT && !/^\d+$/.test(env.PORT)) errors.push('PORT - число');

    if (errors.length) {
        console.error(`❌ Не хватает или неверно заданы переменные окружения (${IS_DEV ? '.env.dev' : '.env'}):\n` +
            errors.map(e => '   • ' + e).join('\n'));
        process.exit(1);
    }

    const optional = {
        REVIEWS_CHANNEL_ID: 'отзывы не будут публиковаться в канал',
        SIGHTENGINE_USER: 'референсы не проверяются NSFW-фильтром',
        SIGHTENGINE_SECRET: 'референсы не проверяются NSFW-фильтром'
    };
    for (const [key, effect] of Object.entries(optional)) {
        if (!env[key]) console.warn(`⚠️  ${key} не задан - ${effect}`);
    }
}

const mongoose = require('mongoose');
const bot = require('./src/bot');
const createServer = require('./src/server');
const { startAutoBackups } = require('./src/services/backupService');
const { startPaymentExpiryJob } = require('./src/services/queueService');
const { startMaintenanceJobs } = require('./src/services/maintenanceService');
const { startRatesJob } = require('./src/services/ratesService');
const { startDeadlineJob } = require('./src/services/deadlineService');
const { startDigestJob } = require('./src/services/digestService');
const { setupBotCommands } = require('./src/bot/commands');
const { setAlertBot, reportError } = require('./src/services/alertService');
const { startPollingWithRetry } = require('./src/services/pollingService');
const { watchDbConnection } = require('./src/services/dbWatchService');

const PORT = Number(process.env.PORT) || 3000;
setAlertBot(bot);

if (IS_DEV) {
    console.log('🧪 DEV-режим: настройки из .env.dev, long polling' +
        (process.env.BACKUP_CHANNEL_ID ? '' : ', бэкапы выключены'));
}

mongoose.connect(process.env.MONGO_URI)
    .then(() => {
        console.log('✅ База данных MongoDB подключена');
        startAutoBackups(bot);
        startPaymentExpiryJob(bot);
        startMaintenanceJobs();
        startRatesJob();
        startDeadlineJob(bot);
        startDigestJob(bot);
    })
    .catch(err => reportError('MongoDB connect', err));

// Пропала связь с базой: короткие обрывы mongoose переживает сам — алерт, только если базы нет дольше 2 минут
watchDbConnection(mongoose.connection, {
    reportError,
    isStopping: () => shuttingDown,
    notify: (text) => bot.telegram.sendMessage(process.env.ADMIN_ID, text).catch(e => console.error('[MongoDB] Не удалось сообщить о восстановлении:', e.message))
});

// Подсказки команд при вводе «/» (на языке клиента, у художницы — плюс админские)
setupBotCommands(bot.telegram).catch(e => reportError('setMyCommands', e));

const app = createServer(bot);
let server;
let pollingStarted = false;
let shuttingDown = false;

// В dev всегда polling: webhook требует публичный HTTPS-домен
if (process.env.WEBHOOK_DOMAIN && !IS_DEV) {
    const webhookPath = `/telegraf/${bot.secretPathComponent()}`;

    app.use(bot.webhookCallback(webhookPath));

    server = app.listen(PORT, async () => {
        console.log(`✅ Веб-сервер запущен на порту ${PORT}`);
        try {
            await bot.telegram.setWebhook(`${process.env.WEBHOOK_DOMAIN}${webhookPath}`);
            console.log(`🚀 Бот работает в режиме WEBHOOKS`);
        } catch (e) {
            reportError('setWebhook', e);
        }
    });
} else {
    server = app.listen(PORT, () => {
        console.log(`✅ Веб-сервер запущен на порту ${PORT}`);

        // В Telegraf 4.16 промис launch() резолвится только при остановке бота,
        // поэтому «запущен» логируем в колбэке onLaunch
        // 409 Conflict при деплое (старая копия ещё не погасла) — тихий повтор, а не остановка опроса
        pollingStarted = true;
        startPollingWithRetry(bot, {
            isStopping: () => shuttingDown,
            onLaunch: () => console.log('🤖 Бот успешно запущен (long polling)'),
            reportError
        });
    });
}

// Страховка: незаawait'енный промис (например ctx.answerCbQuery() на протухшую кнопку)
// без этого обработчика роняет весь процесс в Node 15+
process.on('unhandledRejection', (reason) => {
    reportError('unhandledRejection', reason);
});

// Корректное завершение (pm2 restart / Ctrl+C): перестать принимать апдейты и запросы,
// дождаться текущих, закрыть базу. Если что-то зависло — выходим принудительно через 10 с.
async function shutdown(signal) {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`⏹  Получен ${signal}, останавливаюсь…`);
    setTimeout(() => process.exit(1), 10000).unref();

    try { if (pollingStarted) bot.stop(signal); } catch { /* бот уже остановлен */ }
    await new Promise(resolve => (server ? server.close(() => resolve()) : resolve()));
    await mongoose.disconnect().catch(() => {});
    console.log('👋 Остановлен');
    process.exit(0);
}

process.once('SIGINT', () => shutdown('SIGINT'));
process.once('SIGTERM', () => shutdown('SIGTERM'));
