// Middleware: антиспам → язык (ctx.t) → бан. Порядок важен.
const BannedUser = require('../models/BannedUser');
const User = require('../models/User');
const { detectLang, normalizeLang, makeT } = require('../i18n');
const { isAdmin } = require('./common');

module.exports = function register(bot) {
    // ==============================================
    // MIDDLEWARE
    // ==============================================
    // Антиспам — «запас нажатий» (token bucket): у каждого человека запас, который пополняется со временем.
    // Быстро листать кнопки можно (запас большой), а поток спама упирается в скорость пополнения.
    // Раньше было «не больше 5 за 3 с» со сбросом только после паузы: кто продолжал нажимать, оставался
    // заблокированным, а нажатая кнопка «висела» с часиками.
    // Кнопки под сообщениями (FAQ, «Мои заказы», калькулятор) — свой, более щедрый запас:
    // они только правят сообщение. Сообщения и кнопки меню — поскромнее: текст уходит художнице в переписку.
    const LIMITS = {
        tap: { capacity: 30, perSecond: 5 },
        message: { capacity: 15, perSecond: 2 }
    };
    // Платёжные апдейты не ограничиваем: на pre_checkout_query нужно ответить, иначе оплата сорвётся
    const UNLIMITED_UPDATES = ['pre_checkout_query', 'shipping_query'];
    const buckets = new Map(); // `${userId}:${kind}` → { tokens, at, warned }

    setInterval(() => {
        const now = Date.now();
        for (const [key, b] of buckets) if (now - b.at > 60000) buckets.delete(key);
    }, 60000).unref();

    function take(userId, kind, now) {
        const { capacity, perSecond } = LIMITS[kind];
        const key = `${userId}:${kind}`;
        const b = buckets.get(key) || { tokens: capacity, at: now, warned: false };
        b.tokens = Math.min(capacity, b.tokens + ((now - b.at) / 1000) * perSecond);
        b.at = now;
        const allowed = b.tokens >= 1;
        if (allowed) { b.tokens -= 1; b.warned = false; }
        buckets.set(key, b);
        return { allowed, bucket: b };
    }

    bot.use(async (ctx, next) => {
        if (!ctx.from || isAdmin(ctx) || UNLIMITED_UPDATES.includes(ctx.updateType) || ctx.message?.successful_payment) return next();
        const kind = ctx.callbackQuery ? 'tap' : 'message';
        const { allowed, bucket } = take(ctx.from.id, kind, Date.now());
        if (allowed) return next();

        console.log(`[ANTI-SPAM] Слишком часто: ${ctx.from.id} (${kind})`);
        const t = makeT(detectLang(ctx.from.language_code));
        // Кнопке отвечаем всегда — иначе на ней крутятся часики; о сообщениях предупреждаем один раз
        if (ctx.callbackQuery) return ctx.answerCbQuery(t('too_fast')).catch(() => {});
        if (!bucket.warned) {
            bucket.warned = true;
            await ctx.reply(t('too_fast')).catch(() => {});
        }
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
