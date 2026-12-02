require('dotenv').config();
const mongoose = require('mongoose');
const bot = require('./bot');
const createServer = require('./server');
const { startAutoBackups } = require('./backupService');
const { startPaymentExpiryJob } = require('./queueService');

const PORT = Number(process.env.PORT) || 3000;

mongoose.connect(process.env.MONGO_URI)
    .then(() => {
        console.log('✅ База данных MongoDB подключена');
        startAutoBackups(bot);
        startPaymentExpiryJob(bot);
    })
    .catch(err => console.error('❌ Ошибка подключения к БД:', err));

const app = createServer(bot);

if (process.env.WEBHOOK_DOMAIN) {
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
