// Главное меню: /start, язык, FAQ, соцсети, портфолио, очередь, донаты, «Мои заказы».
const { Markup } = require('telegraf');
const Order = require('../models/Order');
const User = require('../models/User');
const { LANGS, LANG_NAMES, makeT, allTranslations, escapeHtml } = require('../i18n');
const { isCommissionsOpen } = require('../services/commissionsService');
const { countActiveOrders, waitlistPosition } = require('../services/queueService');
const { getSettings, getSetting } = require('../services/settingsService');
const { getPublicPrices } = require('../services/priceService');
const { CHAT_STATUSES } = require('../services/chatService');
const { formatDueDate } = require('../services/deadlineService');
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

    const helpHandler = async (ctx) => {
        const s = await getSettings();
        await ctx.reply(ctx.t('help_text', { slots: s.max_slots, hours: s.payment_timeout_hours, revisions: s.free_revisions }), { parse_mode: 'HTML' });
    };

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
    };

    // Свободные места, лист ожидания и примерный срок — то же, что форма показывает в плашке очереди
    const queueHandler = async (ctx) => {
        const formButton = Markup.inlineKeyboard([[Markup.button.webApp(ctx.t('btn_order'), `${process.env.WEBAPP_URL}/index.html`)]]);
        if (!await isCommissionsOpen()) return ctx.reply(ctx.t('queue_closed'), { parse_mode: 'HTML', ...formButton });

        const [s, active, waitlist] = await Promise.all([
            getSettings(), countActiveOrders(), Order.countDocuments({ status: 'waitlist' })
        ]);
        const free = Math.max(s.max_slots - active, 0);
        const text = ctx.t('queue_status', { free, max: s.max_slots, waitlist, days: s.work_days }) +
            '\n\n' + ctx.t(free > 0 ? 'queue_hint_free' : 'queue_hint_full');
        await ctx.reply(text, { parse_mode: 'HTML', ...formButton });
    };

    const REPEATABLE_STATUSES = ['completed', 'declined', 'cancelled_by_client', 'expired', 'refunded'];

    // «Что дальше» по заказу — одна строка, чтобы клиенту не нужно было спрашивать художницу
    async function nextStepText(t, order) {
        switch (order.status) {
            case 'pending': return t('next_pending');
            case 'waitlist': return t('next_waitlist', { pos: await waitlistPosition(order) });
            case 'awaiting_payment': return t(order.receiptSentAt ? 'next_awaiting_receipt' : 'next_awaiting_payment');
            case 'accepted': return t({ sent: 'next_sketch_sent', revision_requested: 'next_sketch_fix', approved: 'next_sketch_ok' }[order.sketchStatus] || 'next_accepted');
            case 'completed': return order.rating > 0 ? null : t('next_completed');
            default: return null;
        }
    }

    const donateHandler = (ctx) => {
        return ctx.reply(ctx.t('donate_text'), Markup.inlineKeyboard([
            [Markup.button.callback('50 ⭐️', 'donate_50'), Markup.button.callback('100 ⭐️', 'donate_100')],
            [Markup.button.callback('250 ⭐️', 'donate_250'), Markup.button.callback('500 ⭐️', 'donate_500')],
            [Markup.button.callback(ctx.t('custom_sum'), 'custom_tip')]
        ]));
    };

    const ordersHandler = async (ctx) => {
        const orders = await Order.find({ userId: ctx.from.id }).select('-imageBase64').sort({ createdAt: -1 }).limit(10);
        if (orders.length === 0) return ctx.reply(ctx.t('no_orders'));

        const t = ctx.t;
        for (const order of orders) {
            const statusKey = `status_${order.status}`;
            const statusText = ctx.t(statusKey) !== statusKey ? ctx.t(statusKey) : order.status;

            const keyboard = [];
            if (CHAT_STATUSES.includes(order.status)) {
                keyboard.push([Markup.button.callback(t('btn_chat'), `chat_open_${order._id}`)]);
            }
            if (order.status === 'awaiting_payment' && !order.receiptSentAt) {
                keyboard.unshift([Markup.button.callback(t('btn_pay'), `pay_${order._id}`)]);
            }
            if (order.status === 'completed' && !(order.rating > 0)) {
                keyboard.push([Markup.button.webApp(t('btn_review_tip'), `${process.env.WEBAPP_URL}/review.html?orderId=${order._id}&lang=${ctx.userLang}`)]);
            }
            if (order.status === 'pending' || order.status === 'waitlist') {
                keyboard.push([Markup.button.callback(ctx.t('cancel'), `client_cancel_${order._id}`)]);
            }
            // Закрытый заказ можно повторить: форма откроется с теми же опциями
            if (REPEATABLE_STATUSES.includes(order.status)) {
                const params = new URLSearchParams({ repeat: '1', format: order.format || '', color: order.color || '', characters: String(order.characters || 1), background: order.background || '' });
                keyboard.push([Markup.button.webApp(t('btn_repeat'), `${process.env.WEBAPP_URL}/index.html?${params}`)]);
            }
            const next = await nextStepText(t, order);
            const sketchLine = (order.status === 'accepted' && order.dueDate
                ? `\n📅 <b>${t('order_label_due')}:</b> ${formatDueDate(t, order.dueDate)}`
                : '') + (order.status === 'accepted' && order.sketchStatus
                ? `\n✏️ <b>${t('order_label_sketch')}:</b> ${t(`sketch_status_${order.sketchStatus}`)}`
                : '');

            const dateStr = new Date(order.createdAt).toLocaleDateString(t('date_locale'));
            // Длинное ТЗ в карточке не нужно: клиент писал его сам, главное — статус и что дальше
            const desc = order.description || '';
            const descText = desc ? escapeHtml(desc.length > 300 ? desc.slice(0, 300) + '…' : desc) : t('order_no_details');

            // Сверху — статус и «что дальше», ниже — детали заказа
            const orderText =
                `<b>${statusText}</b> · <code>#${order._id.toString().slice(-6)}</code>` +
                (next ? `\n➡️ <i>${next}</i>` : '') + sketchLine + '\n\n' +
                `🎨 <b>${t('order_label_format')}:</b> ${escapeHtml(order.format)}\n` +
                `🖌 <b>${t('order_label_color')}:</b> ${escapeHtml(order.color)}\n` +
                `💰 <b>${t('order_label_price')}:</b> ${order.priceUah || order.price} ${t('order_currency')}\n` +
                `📅 <b>${t('order_label_date')}:</b> ${dateStr}\n` +
                `📝 <b>${t('order_label_details')}:</b> ${descText}`;

            const extra = { parse_mode: 'HTML', ...Markup.inlineKeyboard(keyboard) };
            // Подпись к фото ограничена 1024 символами, длинное ТЗ отправляем текстом
            let sentAsPhoto = false;
            if (order.status === 'completed' && order.finalImageFileId && orderText.length <= 1024) {
                try {
                    await ctx.replyWithPhoto(order.finalImageFileId, { caption: orderText, ...extra });
                    sentAsPhoto = true;
                } catch (e) {
                    // file_id привязан к боту: после смены токена (или в dev на копии базы) Telegram его не примет.
                    // Битое фото не должно скрывать остальные заказы — показываем карточку текстом.
                    console.warn(`[Мои заказы] Фото арта #${order.id.slice(-6)} не отправилось: ${e.message}`);
                }
            }
            if (!sentAsPhoto) await ctx.reply(orderText, extra);
        }
    };

    bot.start(startHandler);
    bot.command('menu', startHandler);

    // Бот слушает тексты кнопок на обоих языках (+ старые варианты, которые могли остаться в клавиатурах у юзеров)
    bot.hears([...allTranslations('btn_lang'), '🌍 Сменить язык (EN)', '🌍 Change Language (RU)'], languageHandler);
    bot.command('language', languageHandler);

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

    bot.hears(allTranslations('btn_orders'), ordersHandler);
    bot.command('orders', ordersHandler);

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
