// Middleware: антиспам → язык (ctx.t) → бан. Порядок важен.
const BannedUser = require('../models/BannedUser');
const User = require('../models/User');
const { detectLang, normalizeLang, makeT } = require('../i18n');
const { isAdmin } = require('./common');

module.exports = function register(bot) {
    // ==============================================
    // MIDDLEWARE
    // ==============================================
    const userLimits = new Map();

    setInterval(() => {
        const now = Date.now();
        for (const [userId, state] of userLimits.entries()) {
            if (now - state.lastMessage > 60000) {
                userLimits.delete(userId);
            }
        }
    }, 60000);

    // Антиспам: не больше 5 апдейтов за 3 секунды
    bot.use(async (ctx, next) => {
        if (ctx.from) {
            const now = Date.now();
            const userId = ctx.from.id;
            const userState = userLimits.get(userId) || { count: 0, lastMessage: now };

            if (now - userState.lastMessage > 3000) {
                userState.count = 0;
            }

            userState.count++;
            userState.lastMessage = now;
            userLimits.set(userId, userState);

            if (userState.count > 5) {
                console.log(`[ANTI-SPAM] Игнорируем спам от пользователя ${userId}`);
                return;
            }
        }
        return next();
    });

    // Язык пользователя → ctx.t
    bot.use(async (ctx, next) => {
        if (!ctx.from) return next();
        let user = await User.findOne({ userId: ctx.from.id });
        if (!user) {
            user = new User({ userId: ctx.from.id, lang: detectLang(ctx.from.language_code) });
            await user.save();
        }
        ctx.userLang = normalizeLang(user.lang);
        ctx.t = makeT(ctx.userLang);
        return next();
    });

    // Забаненный пользователь не может пользоваться ботом.
    // Платёжные апдейты пропускаем: деньги уже в пути, их нужно корректно обработать.
    bot.use(async (ctx, next) => {
        if (!ctx.from || isAdmin(ctx)) return next();
        if (ctx.updateType === 'pre_checkout_query' || ctx.message?.successful_payment) return next();

        if (await BannedUser.exists({ userId: ctx.from.id })) {
            if (ctx.callbackQuery) return ctx.answerCbQuery(ctx.t('msg_banned'), { show_alert: true }).catch(() => {});
            if (ctx.chat?.type === 'private') return ctx.reply(ctx.t('msg_banned')).catch(() => {});
            return;
        }
        return next();
    });
};
