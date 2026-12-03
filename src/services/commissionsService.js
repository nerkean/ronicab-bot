// Режим «коммишки закрыты»: форма не принимает заказы, клиенты подписываются на уведомление об открытии.
const { Markup } = require('telegraf');
const User = require('../models/User');
const { getSetting } = require('./settingsService');
const { getUserT } = require('../i18n');

const NOTIFY_DELAY_MS = 50; // лимит Telegram ~30 сообщений в секунду

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

async function isCommissionsOpen() {
    return Boolean(await getSetting('commissions_open'));
}

async function subscribeToOpening(userId) {
    await User.updateOne({ userId }, { notifyOnOpen: true }, { upsert: true });
}

// Рассылает подписчикам «коммишки открыты». Подписку снимаем атомарно по одному,
// поэтому два одновременных вызова не отправят одному человеку два сообщения.
async function notifyOpenSubscribers(bot) {
    let sent = 0;
    for (;;) {
        const user = await User.findOneAndUpdate({ notifyOnOpen: true }, { notifyOnOpen: false });
        if (!user) break;
        try {
            const t = await getUserT(user.userId);
            await bot.telegram.sendMessage(user.userId, t('commissions_opened'), {
                parse_mode: 'HTML',
                ...Markup.inlineKeyboard([[Markup.button.webApp(t('btn_order'), `${process.env.WEBAPP_URL}/index.html`)]])
            });
            sent++;
        } catch (e) {
            console.error(`[Открытие коммишек] Не удалось уведомить ${user.userId}:`, e.message);
        }
        await sleep(NOTIFY_DELAY_MS);
    }
    return sent;
}

module.exports = { isCommissionsOpen, subscribeToOpening, notifyOpenSubscribers };
