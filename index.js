const fs = require('fs');
const path = require('path');
const dotenv = require('dotenv');

// `npm run dev` запускает с флагом --dev: отдельный .env.dev (тестовый бот + тестовая база),
// всегда long polling, бэкапы — только если явно задан BACKUP_CHANNEL_ID в .env.dev
const IS_DEV = process.argv.includes('--dev');
loadEnv();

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

const mongoose = require('mongoose');
const bot = require('./bot');
const createServer = require('./server');
const { startAutoBackups } = require('./backupService');
const { startPaymentExpiryJob } = require('./queueService');

const PORT = Number(process.env.PORT) || 3000;

if (IS_DEV) {
    console.log('🧪 DEV-режим: настройки из .env.dev, long polling' +
        (process.env.BACKUP_CHANNEL_ID ? '' : ', бэкапы выключены'));
}

mongoose.connect(process.env.MONGO_URI)
    .then(() => {
        console.log('✅ База данных MongoDB подключена');
        startAutoBackups(bot);
        startPaymentExpiryJob(bot);
    })
    .catch(err => console.error('❌ Ошибка подключения к БД:', err));

const app = createServer(bot);

// В dev всегда polling: webhook требует публичный HTTPS-домен
if (process.env.WEBHOOK_DOMAIN && !IS_DEV) {
    const webhookPath = `/telegraf/${bot.secretPathComponent()}`;

    app.use(bot.webhookCallback(webhookPath));

    app.listen(PORT, async () => {
        console.log(`✅ Веб-сервер запущен на порту ${PORT}`);
        try {
            await bot.telegram.setWebhook(`${process.env.WEBHOOK_DOMAIN}${webhookPath}`);
            console.log(`🚀 Бот работает в режиме WEBHOOKS`);
        } catch (e) {
            console.error('❌ Не удалось установить webhook:', e.message);
        }
    });
} else {
    app.listen(PORT, () => {
        console.log(`✅ Веб-сервер запущен на порту ${PORT}`);

        // В Telegraf 4.16 промис launch() резолвится только при остановке бота,
        // поэтому «запущен» логируем в колбэке onLaunch
        bot.launch(() => console.log('🤖 Бот успешно запущен (long polling)'))
            .catch(e => console.error('❌ Бот остановился с ошибкой:', e.message));
    });
}

// Страховка: незаawait'енный промис (например ctx.answerCbQuery() на протухшую кнопку)
// без этого обработчика роняет весь процесс в Node 15+
process.on('unhandledRejection', (reason) => {
    console.error('[unhandledRejection]', reason?.description || reason?.message || reason);
});

process.once('SIGINT', () => bot.stop('SIGINT'));
process.once('SIGTERM', () => bot.stop('SIGTERM'));
