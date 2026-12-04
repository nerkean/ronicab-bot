// Сборка бота из модулей. Порядок регистрации важен:
// middleware (антиспам → язык → бан) → сцены и сессии → обработчики → пересылка переписки (ловит всё остальное) → catch.
const { Telegraf } = require('telegraf');
const { reportError } = require('../services/alertService');

const bot = new Telegraf(process.env.BOT_TOKEN);

require('./middleware')(bot);
require('./scenes')(bot);
require('./menu')(bot);
require('./myOrders')(bot);
require('./calculator')(bot);
require('./admin')(bot);
require('./orders')(bot);
require('./payments')(bot);
require('./account')(bot);
const chat = require('./chat');
chat(bot);
chat.registerRelay(bot);   // последним: иначе перехватит сообщения, предназначенные обработчикам выше

// Глобальный обработчик: ошибка в одном хендлере не должна ронять бота
bot.catch((err, ctx) => {
    reportError(`bot ${ctx.updateType} от ${ctx.from?.id}`, err);
    if (ctx.callbackQuery) ctx.answerCbQuery('⚠️ Ошибка, попробуйте ещё раз').catch(() => {});
});

module.exports = bot;
