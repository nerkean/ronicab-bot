// Главное меню: /start, язык, FAQ, соцсети, портфолио, очередь, донаты, «Мои заказы».
const { Markup } = require('telegraf');
const Order = require('../models/Order');
const User = require('../models/User');
const { LANGS, LANG_NAMES, makeT, allTranslations, escapeHtml } = require('../i18n');
const { isCommissionsOpen } = require('../services/commissionsService');
const { countActiveOrders } = require('../services/queueService');
const { getSettings, getSetting } = require('../services/settingsService');
const { getPublicPrices } = require('../services/priceService');
const { PORTFOLIO, MAX_DONATE_STARS, getMainMenu } = require('./common');

module.exports = function register(bot) {
    // ==============================================
    // ГЛАВНОЕ МЕНЮ И СТАРТ
    // ==============================================
    const startHandler = async (ctx) => {
        const payload = ctx.payload;
        if (payload === 'portfolio') return portfolioHandler(ctx);
        if (payload === 'socials') return socialsHandler(ctx);

        const firstName = escapeHtml(ctx.from.first_name || 'друг');
        const welcomeText = ctx.t('welcome_new', { name: firstName });
        const bannerImage = (await getSetting('banner_url')) || PORTFOLIO[0].url;

        try {
            await ctx.replyWithPhoto({ url: bannerImage }, { caption: welcomeText, parse_mode: 'HTML', ...getMainMenu(ctx) });
        } catch (e) {
            console.error("Ошибка при отправке /start с картинкой:", e.message);
            await ctx.reply(welcomeText, { parse_mode: 'HTML', ...getMainMenu(ctx) });
        }
        if (await claimOnboarding(ctx.from.id)) {
            await ctx.reply(ctx.t('onboarding'), {
                parse_mode: 'HTML',
                ...Markup.inlineKeyboard([[Markup.button.webApp(ctx.t('btn_order'), `${process.env.WEBAPP_URL}/index.html`)]])
            });
        }
    };

    // Онбординг «как всё устроено» — один раз и только новичкам (у кого ещё не было заказов).
    // Атомарно: два /start подряд не покажут его дважды
    async function claimOnboarding(userId) {
        if (await Order.exists({ userId })) {
            await User.updateOne({ userId, onboardedAt: null }, { onboardedAt: new Date() }).catch(() => {});
            return false;
        }
        try {
            const res = await User.updateOne({ userId, onboardedAt: null }, { $set: { onboardedAt: new Date() } }, { upsert: true });
            return res.modifiedCount === 1 || res.upsertedCount === 1;
        } catch (e) {
            if (e.code === 11000) return false; // запись есть и онбординг уже показан
            throw e;
        }
    }

    // Выбор языка: инлайн-кнопки со всеми языками, текущий отмечен галочкой
    const languageHandler = async (ctx) => {
        const buttons = LANGS.map(lang => [Markup.button.callback(
            (lang === ctx.userLang ? '✅ ' : '') + LANG_NAMES[lang], `setlang_${lang}`
        )]);
        await ctx.reply(ctx.t('lang_choose'), Markup.inlineKeyboard(buttons));
    };

    bot.action(/^setlang_(.+)$/, async (ctx) => {
        const lang = ctx.match[1];
        if (!LANGS.includes(lang)) return ctx.answerCbQuery().catch(() => {});

        await User.updateOne({ userId: ctx.from.id }, { lang }, { upsert: true });
        ctx.userLang = lang;
        ctx.t = makeT(lang);
        ctx.answerCbQuery().catch(() => {});
        await ctx.deleteMessage().catch(() => {});
        // Новое главное меню — чтобы кнопки клавиатуры сменили язык
        await ctx.reply(ctx.t('lang_changed'), getMainMenu(ctx));
    });

    // FAQ: темы кнопками, ответ открывается в том же сообщении, «← Все вопросы» — обратно
    const FAQ_TOPICS = [1, 2, 3, 4, 5, 6];
    const faqMenu = (t) => ({ text: t('faq_intro'), keyboard: FAQ_TOPICS.map(n => [Markup.button.callback(t(`faq_q${n}`), `faq_${n}`)]) });
    const showInPlace = async (ctx, text, keyboard) => {
        const extra = { parse_mode: 'HTML', ...Markup.inlineKeyboard(keyboard) };
        if (ctx.callbackQuery) {
            ctx.answerCbQuery().catch(() => {});
            try { return await ctx.editMessageText(text, extra); } catch (e) {
                if (/message is not modified/.test(e.description || e.message || '')) return;
            }
        }
        return ctx.reply(text, extra);
    };
    const helpHandler = (ctx) => {
        const { text, keyboard } = faqMenu(ctx.t);
        return showInPlace(ctx, text, keyboard);
    };
    bot.action('faq_menu', helpHandler);
    bot.action(/^faq_([1-6])$/, async (ctx) => {
        const n = Number(ctx.match[1]);
        const s = await getSettings();
        const answer = ctx.t(`faq_a${n}`, { slots: s.max_slots, hours: s.payment_timeout_hours, revisions: s.free_revisions, days: s.work_days });
        const keyboard = [];
        if (n === 1) keyboard.push([Markup.button.webApp(ctx.t('btn_open_form'), `${process.env.WEBAPP_URL}/index.html`)]);
        if (n === 4) keyboard.push([Markup.button.callback(ctx.t('btn_calc'), 'calc_')]);
        keyboard.push([Markup.button.callback(ctx.t('btn_faq_back'), 'faq_menu')]);
        return showInPlace(ctx, `<b>${ctx.t(`faq_q${n}`)}</b>\n\n${answer}`, keyboard);
    });

    // «✨ Сделать заказ» из нижнего меню → инлайн-кнопка формы
    const orderFormHandler = (ctx) => ctx.reply(ctx.t('order_open'),
        Markup.inlineKeyboard([[Markup.button.webApp(ctx.t('btn_open_form'), `${process.env.WEBAPP_URL}/index.html`)]]));

    const socialsHandler = async (ctx) => {
        const s = await getSettings();
        const buttons = [];
        if (s.social_telegram) buttons.push([Markup.button.url('✈️ Telegram', s.social_telegram)]);
        if (s.social_instagram) buttons.push([Markup.button.url('📸 Instagram', s.social_instagram)]);
        if (!buttons.length) return ctx.reply(ctx.t('socials_empty'));

        await ctx.reply(ctx.t('socials_text'), {
            parse_mode: 'HTML',
            disable_web_page_preview: true,
            ...Markup.inlineKeyboard(buttons)
        });
    };

    async function buildPortfolioCaption(t) {
        const p = await getPublicPrices();
        const line = (nameKey, value) => `• ${t(nameKey)} - ${value} ₴`;
        return [
            t('portfolio_prices'),
            '',
            `<b>${t('portfolio_formats')}:</b>`,
            line('web_opt_full', p.formats['Full body']),
            line('web_opt_half', p.formats['Half body']),
            line('web_opt_avatar', p.formats['Avatar']),
            '',
            `<b>${t('portfolio_colors')}:</b>`,
            line('web_opt_sketch', `+${p.colors['Sketch']}`),
            line('web_opt_flat', `+${p.colors['Flat Colors']}`),
            line('web_opt_render', `+${p.colors['Full Render']}`),
            '',
            t('portfolio_more')
        ].join('\n');
    }

    const portfolioHandler = async (ctx) => {
        const caption = await buildPortfolioCaption(ctx.t);
        await ctx.replyWithMediaGroup(PORTFOLIO.map((item, i) => (
            i === 0
                ? { type: 'photo', media: item.url, caption, parse_mode: 'HTML' }
                : { type: 'photo', media: item.url }
        )));
        // Под альбомом Telegram не даёт кнопок — следом короткое сообщение с действиями
        const s = await getSettings();
        const keyboard = [
            [Markup.button.webApp(ctx.t('btn_order'), `${process.env.WEBAPP_URL}/index.html`)],
            [Markup.button.callback(ctx.t('btn_calc'), 'calc_')]
        ];
        if (s.social_telegram || s.social_instagram) keyboard.push([Markup.button.callback(ctx.t('btn_socials'), 'menu_socials')]);
        await ctx.reply(ctx.t('portfolio_cta'), Markup.inlineKeyboard(keyboard));
    };

    // Свободные места, лист ожидания и примерный срок — то же, что форма показывает в плашке очереди
    const queueHandler = async (ctx) => {
        const formButton = Markup.inlineKeyboard([
            [Markup.button.webApp(ctx.t('btn_order'), `${process.env.WEBAPP_URL}/index.html`)],
            [Markup.button.callback(ctx.t('btn_calc'), 'calc_')]
        ]);
        if (!await isCommissionsOpen()) return ctx.reply(ctx.t('queue_closed'), { parse_mode: 'HTML', ...formButton });

        const [s, active, waitlist] = await Promise.all([
            getSettings(), countActiveOrders(), Order.countDocuments({ status: 'waitlist' })
        ]);
        const free = Math.max(s.max_slots - active, 0);
        // Наглядно: 🟣 занято, 🟢 свободно (до 10 мест; больше — только цифрами)
        const taken = Math.min(active, s.max_slots);
        const dots = s.max_slots <= 10 ? `${'🟣'.repeat(taken)}${'🟢'.repeat(free)}  <i>${ctx.t('queue_legend')}</i>` : '';
        const text = ctx.t('queue_status', { free, max: s.max_slots, waitlist, days: s.work_days, dots }).replace('\n\n\n', '\n\n') +
            '\n\n' + ctx.t(free > 0 ? 'queue_hint_free' : 'queue_hint_full');
        await ctx.reply(text, { parse_mode: 'HTML', ...formButton });
    };

    const donateHandler = (ctx) => {
        return ctx.reply(ctx.t('donate_text'), Markup.inlineKeyboard([
            [Markup.button.callback('50 ⭐️', 'donate_50'), Markup.button.callback('100 ⭐️', 'donate_100')],
            [Markup.button.callback('250 ⭐️', 'donate_250'), Markup.button.callback('500 ⭐️', 'donate_500')],
            [Markup.button.callback(ctx.t('custom_sum'), 'custom_tip')]
        ]));
    };

    bot.start(startHandler);
    bot.command('menu', startHandler);

    // Бот слушает тексты кнопок на обоих языках (+ старые варианты, которые могли остаться в клавиатурах у юзеров)
    bot.hears([...allTranslations('btn_lang'), '🌍 Сменить язык (EN)', '🌍 Change Language (RU)'], languageHandler);
    bot.command('language', languageHandler);

    bot.hears(allTranslations('btn_order'), orderFormHandler);
    bot.action('menu_socials', (ctx) => { ctx.answerCbQuery().catch(() => {}); return socialsHandler(ctx); });
    bot.hears(allTranslations('btn_help'), helpHandler);
    bot.command('help', helpHandler);

    bot.hears(allTranslations('btn_socials'), socialsHandler);
    bot.command('socials', socialsHandler);

    bot.hears(allTranslations('btn_portfolio'), portfolioHandler);
    bot.command('portfolio', portfolioHandler);

    bot.hears(allTranslations('btn_queue'), queueHandler);
    bot.command('queue', queueHandler);

    bot.hears(allTranslations('btn_donate'), donateHandler);
    bot.command('donate', donateHandler);


    // ==========================================
    // ДОНАТЫ
    // ==========================================
    bot.action(/^donate_(\d+)$/, async (ctx) => {
        ctx.answerCbQuery().catch(() => {});
        const amount = parseInt(ctx.match[1], 10);
        if (amount < 1 || amount > MAX_DONATE_STARS) return;
        await ctx.replyWithInvoice({ title: 'Donate 🎨', description: 'Thank you!', payload: `donate_${ctx.from.id}_${Date.now()}`, provider_token: '', currency: 'XTR', prices: [{ label: 'Donate', amount }] });
    });
    bot.action('custom_tip', (ctx) => { ctx.answerCbQuery().catch(() => {}); return ctx.scene.enter('CUSTOM_TIP_SCENE'); });
};
