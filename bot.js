const { Telegraf, Markup, Scenes, session } = require('telegraf');
const mongoose = require('mongoose');
const SessionModel = require('./models/Session');
const Order = require('./models/Order');
const BannedUser = require('./models/BannedUser');
const User = require('./models/User');
const { LANGS, LANG_NAMES, detectLang, normalizeLang, makeT, allTranslations, getUserT, getUserLang, escapeHtml } = require('./i18n');
const { getSettings, getSetting, updateSettings } = require('./settingsService');
const { getPublicPrices } = require('./priceService');
const {
    withQueueLock, countActiveOrders, paymentDeadlineFromNow, buildPaymentRequest, notifyWaitlistMovement,
    declineUnpaidOrdersOf
} = require('./queueService');
const {
    CHAT_STATUSES, shortId, messageKind, relayMessage, rememberAdminMessages, findOrderByAdminMessage,
    setActiveChat, getActiveChat, adminReplyKeyboard, adminHeader, sendAdminOrderMessage, markDelivered
} = require('./chatService');
const ChatMessage = require('./models/ChatMessage');
const { isCommissionsOpen, notifyOpenSubscribers } = require('./commissionsService');
const { reportError } = require('./alertService');
const { dueDateFromNow, endOfDayAfter, formatDueDate } = require('./deadlineService');

const bot = new Telegraf(process.env.BOT_TOKEN);

// Примеры работ: используются в /portfolio и как баннер /start по умолчанию.
// Те же картинки показаны в форме заказа (public/index.html, блок portfolio-slider).
const PORTFOLIO = [
    { url: 'https://i.ibb.co/9HVr32m5/photo-2026-01-31-19-24-32.jpg', nameKey: 'web_opt_sketch' },
    { url: 'https://i.ibb.co/Psrx6X7D/photo-2026-04-05-12-17-18.jpg', nameKey: 'web_opt_flat' },
    { url: 'https://i.ibb.co/j9YvqX5R/photo-2026-06-26-01-34-36.jpg', nameKey: 'web_opt_render' }
];

const MAX_DONATE_STARS = 10000;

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

function isAdmin(ctx) {
    return !!ctx.from && ctx.from.id.toString() === process.env.ADMIN_ID;
}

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

// ==============================================
// ХЕЛПЕРЫ
// ==============================================

// Обёртка для админских кнопок: callback_data можно подделать модифицированным клиентом,
// поэтому кнопка сама по себе ничего не гарантирует — проверяем, кто нажал.
function adminOnly(handler) {
    return async (ctx) => {
        if (!isAdmin(ctx)) {
            console.warn(`[SECURITY] Попытка нажать админскую кнопку "${ctx.callbackQuery?.data}" юзером ${ctx.from?.id}`);
            return ctx.answerCbQuery('⛔', { show_alert: true }).catch(() => {});
        }
        return handler(ctx);
    };
}

// Заказ, принадлежащий текущему пользователю (и, опционально, в одном из статусов). Иначе null.
async function findOwnOrder(ctx, orderId, statuses) {
    if (!mongoose.isValidObjectId(orderId)) return null;
    const order = await Order.findById(orderId);
    if (!order || order.userId !== ctx.from.id) return null;
    if (statuses && !statuses.includes(order.status)) return null;
    return order;
}

// Дописывает пометку (HTML) к сообщению с кнопками и убирает кнопки.
// Исходный текст приходит без разметки, поэтому экранируем его целиком.
async function editMessageSafe(ctx, appendHtml) {
    try {
        const msg = ctx.callbackQuery.message;
        const extra = { parse_mode: 'HTML', ...Markup.inlineKeyboard([]) };
        if (msg.photo) {
            await ctx.editMessageCaption(escapeHtml(msg.caption || '') + appendHtml, extra);
        } else {
            await ctx.editMessageText(escapeHtml(msg.text || '') + appendHtml, extra);
        }
    } catch (e) { console.error('Ошибка редактирования сообщения:', e.message); }
}

// ==============================================
// СЦЕНЫ
// ==============================================
const paymentScene = new Scenes.BaseScene('PAYMENT_SCENE');
paymentScene.enter((ctx) => ctx.reply(ctx.t('ask_receipt'), Markup.inlineKeyboard([[Markup.button.callback(ctx.t('cancel'), 'cancel_payment')]])));
paymentScene.action('cancel_payment', (ctx) => { ctx.answerCbQuery().catch(() => {}); ctx.reply(ctx.t('cancelled')); return ctx.scene.leave(); });
paymentScene.on('photo', async (ctx) => {
    const orderId = ctx.scene.session.currentOrderId;
    const photoId = ctx.message.photo[ctx.message.photo.length - 1].file_id;

    // Атомарно отмечаем, что чек прислан: с этого момента заказ не протухает по таймауту
    const order = mongoose.isValidObjectId(orderId) ? await Order.findOneAndUpdate(
        { _id: orderId, userId: ctx.from.id, status: 'awaiting_payment' },
        { receiptSentAt: new Date(), paymentMethod: ctx.scene.session.paymentMethod || null },
        { returnDocument: 'after' }
    ) : null;
    if (!order) {
        await ctx.reply(ctx.t('cancelled'));
        return ctx.scene.leave();
    }

    const amount = order.paymentMethod === 'USDT' ? `${order.priceUsdt} USDT` : `${order.priceUah || order.price} грн`;
    await ctx.telegram.sendPhoto(process.env.ADMIN_ID, photoId, {
        caption: `💸 <b>ПРОВЕРКА ОПЛАТЫ</b>\n👤 Клиент: ${escapeHtml(order.username)}\n🎨 Арт: ${escapeHtml(order.format)} (${escapeHtml(order.color)})\n💳 Способ: ${escapeHtml(order.paymentMethod || '—')}\n💰 Сумма: ${escapeHtml(amount)}`,
        parse_mode: 'HTML',
        ...Markup.inlineKeyboard([[Markup.button.callback('✅ Подтвердить', `confirm_payment_${order.id}`)], [Markup.button.callback('❌ Отклонить', `reject_payment_${order.id}`)]])
    });
    await ctx.reply(ctx.t('receipt_sent'));
    return ctx.scene.leave();
});

const customTipScene = new Scenes.BaseScene('CUSTOM_TIP_SCENE');
customTipScene.enter((ctx) => ctx.reply(ctx.t('enter_amount'), Markup.inlineKeyboard([[Markup.button.callback(ctx.t('cancel'), 'cancel_tip')]])));
customTipScene.action('cancel_tip', (ctx) => { ctx.answerCbQuery().catch(() => {}); ctx.reply(ctx.t('cancelled')); return ctx.scene.leave(); });
customTipScene.on('text', async (ctx) => {
    const amount = parseInt(ctx.message.text, 10);
    if (isNaN(amount) || amount < 1 || amount > MAX_DONATE_STARS) return ctx.reply('⚠️ ' + ctx.t('enter_amount'));
    await ctx.replyWithInvoice({ title: 'Поддержка 🎨', description: 'Thank you!', payload: `donate_${ctx.from.id}_${Date.now()}`, provider_token: '', currency: 'XTR', prices: [{ label: 'Donate', amount: amount }] });
    return ctx.scene.leave();
});

const uploadArtScene = new Scenes.BaseScene('UPLOAD_ART_SCENE');
uploadArtScene.enter((ctx) => ctx.reply('📸 Пожалуйста, отправьте готовый арт (ФОТО) для передачи клиенту:', Markup.inlineKeyboard([[Markup.button.callback('❌ Отмена', 'cancel_upload')]])));
uploadArtScene.action('cancel_upload', (ctx) => { ctx.answerCbQuery().catch(() => {}); ctx.reply('Загрузка арта отменена.'); return ctx.scene.leave(); });
uploadArtScene.on('photo', async (ctx) => {
    if (!isAdmin(ctx)) return ctx.scene.leave();
    const orderId = ctx.scene.session.currentOrderId;
    const photoId = ctx.message.photo[ctx.message.photo.length - 1].file_id;

    const order = mongoose.isValidObjectId(orderId) ? await Order.findOneAndUpdate(
        { _id: orderId, status: 'accepted' },
        { status: 'completed', finalImageFileId: photoId },
        { returnDocument: 'after' }
    ) : null;
    if (!order) {
        await ctx.reply('⚠️ Заказ не найден или уже не в работе.');
        return ctx.scene.leave();
    }

    const tClient = await getUserT(order.userId);
    const lang = await getUserLang(order.userId);
    await bot.telegram.sendPhoto(order.userId, photoId, {
        caption: tClient('art_ready'),
        parse_mode: 'HTML',
        ...Markup.inlineKeyboard([[Markup.button.webApp(tClient('btn_review_tip'), `${process.env.WEBAPP_URL}/review.html?orderId=${order.id}&lang=${lang}`)]])
    });

    await ctx.reply('✅ Арт успешно отправлен клиенту!');
    await ctx.scene.leave();
    await notifyWaitlistMovement(bot);
});

// Клавиатура художницы для заказа в работе: скетч → переписка → готовый арт
// paidWithStars — добавить кнопку возврата звёзд
function workKeyboard(orderId, { paidWithStars = false } = {}) {
    const rows = [
        [Markup.button.callback('✏️ Отправить скетч', `sketch_upload_${orderId}`)],
        [Markup.button.callback('💬 Написать клиенту', `chat_reply_${orderId}`)],
        [Markup.button.callback('📅 Изменить срок', `due_change_${orderId}`)],
        [Markup.button.callback('🏁 Арт готов!', `finish_${orderId}`)]
    ];
    if (paidWithStars) rows.push([Markup.button.callback('↩️ Вернуть звёзды', `refund_ask_${orderId}`)]);
    return Markup.inlineKeyboard(rows);
}

// Текст «сколько бесплатных правок осталось» для подписи к скетчу
async function revisionsNote(t, order) {
    const total = await getSetting('free_revisions');
    const left = Math.max(0, total - (order.sketchRevisions || 0));
    return left > 0 ? t('sketch_revisions_left', { left, total }) : t('sketch_revisions_none');
}

const uploadSketchScene = new Scenes.BaseScene('UPLOAD_SKETCH_SCENE');
uploadSketchScene.enter((ctx) => ctx.reply('✏️ Отправьте скетч (ФОТО) — он уйдёт клиенту на согласование:', Markup.inlineKeyboard([[Markup.button.callback('❌ Отмена', 'cancel_sketch')]])));
uploadSketchScene.action('cancel_sketch', (ctx) => { ctx.answerCbQuery().catch(() => {}); ctx.reply('Отправка скетча отменена.'); return ctx.scene.leave(); });
uploadSketchScene.on('photo', async (ctx) => {
    if (!isAdmin(ctx)) return ctx.scene.leave();
    const orderId = ctx.scene.session.currentOrderId;
    const photoId = ctx.message.photo[ctx.message.photo.length - 1].file_id;

    const order = mongoose.isValidObjectId(orderId) ? await Order.findOneAndUpdate(
        { _id: orderId, status: 'accepted' },
        { sketchFileId: photoId, sketchStatus: 'sent', sketchSentAt: new Date() },
        { returnDocument: 'after' }
    ) : null;
    await ctx.scene.leave();
    if (!order) return ctx.reply('⚠️ Заказ не найден или уже не в работе.');

    const tClient = await getUserT(order.userId);
    try {
        await bot.telegram.sendPhoto(order.userId, photoId, {
            caption: tClient('sketch_sent', { orderId: shortId(order), revisionsNote: await revisionsNote(tClient, order) }),
            parse_mode: 'HTML',
            ...Markup.inlineKeyboard([
                [Markup.button.callback(tClient('btn_sketch_approve'), `sketch_ok_${order.id}`)],
                [Markup.button.callback(tClient('btn_sketch_fix'), `sketch_fix_${order.id}`)]
            ])
        });
    } catch (e) {
        console.error(`[Скетч] Не удалось отправить клиенту ${order.userId}:`, e.message);
        return ctx.reply('❌ Не удалось отправить скетч клиенту (возможно, он заблокировал бота).');
    }
    // Ответ клиента (правки) должен прийти именно по этому заказу
    await setActiveChat(order.userId, order.id);
    await ctx.reply(`✅ Скетч отправлен клиенту ${escapeHtml(order.username)} (#${shortId(order)}). Жду ответа.`, { parse_mode: 'HTML' });
});

const MAX_WORK_DAYS = 60;
const dueDateScene = new Scenes.BaseScene('DUE_DATE_SCENE');
dueDateScene.enter((ctx) => ctx.reply(`📅 Через сколько дней (считая от сегодня) арт будет готов? Отправьте число от 1 до ${MAX_WORK_DAYS}.`,
    Markup.inlineKeyboard([[Markup.button.callback('❌ Отмена', 'cancel_due')]])));
dueDateScene.action('cancel_due', (ctx) => { ctx.answerCbQuery().catch(() => {}); ctx.reply('Срок не изменён.'); return ctx.scene.leave(); });
dueDateScene.on('text', async (ctx) => {
    if (!isAdmin(ctx)) return ctx.scene.leave();
    const days = Number(ctx.message.text.trim());
    if (!Number.isInteger(days) || days < 1 || days > MAX_WORK_DAYS) return ctx.reply(`⚠️ Нужно целое число от 1 до ${MAX_WORK_DAYS}.`);

    const orderId = ctx.scene.session.currentOrderId;
    const dueDate = endOfDayAfter(days);
    const order = mongoose.isValidObjectId(orderId) ? await Order.findOneAndUpdate(
        { _id: orderId, status: 'accepted' },
        { dueDate, dueReminderSentAt: null, overdueNotifiedAt: null },
        { returnDocument: 'after' }
    ) : null;
    await ctx.scene.leave();
    if (!order) return ctx.reply('⚠️ Заказ не найден или уже не в работе.');

    try {
        const tClient = await getUserT(order.userId);
        await bot.telegram.sendMessage(order.userId, tClient('due_date_changed', { orderId: shortId(order), date: formatDueDate(tClient, dueDate) }), { parse_mode: 'HTML' });
    } catch (e) {
        console.error(`[Срок] Не удалось уведомить клиента ${order.userId}:`, e.message);
    }
    await ctx.reply(`✅ Новый срок по #${shortId(order)}: до ${dueDate.toLocaleDateString('ru-RU', { day: 'numeric', month: 'long' })}. Клиент уведомлён.`);
});

const stage = new Scenes.Stage([paymentScene, customTipScene, uploadArtScene, uploadSketchScene, dueDateScene]);

// Сессии в Mongo. Пишем в базу только если сессия реально изменилась за апдейт:
// Telegraf вызывает set после каждого апдейта, даже когда ничего не поменялось.
const sessionSnapshots = new Map();
const store = {
    get: async (key) => {
        const sessionDoc = await SessionModel.findOne({ key });
        const data = sessionDoc ? sessionDoc.data : undefined;
        sessionSnapshots.set(key, JSON.stringify(data ?? null));
        return data;
    },
    set: async (key, value) => {
        const snapshot = sessionSnapshots.get(key);
        sessionSnapshots.delete(key);
        if (snapshot !== undefined && snapshot === JSON.stringify(value ?? null)) return;
        await SessionModel.updateOne({ key }, { data: value }, { upsert: true });
    },
    delete: async (key) => {
        sessionSnapshots.delete(key);
        await SessionModel.deleteOne({ key });
    }
};

bot.use(session({ store }));
bot.use(stage.middleware());

// ==============================================
// ГЛАВНОЕ МЕНЮ И СТАРТ
// ==============================================
function getMainMenu(ctx) {
    return Markup.keyboard([
        [ctx.t('btn_portfolio'), ctx.t('btn_orders')],
        [ctx.t('btn_socials'), ctx.t('btn_help')],
        [ctx.t('btn_lang'), ctx.t('btn_donate')]
    ]).resize();
}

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
};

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
    const line = (nameKey, value) => `• ${t(nameKey)} — ${value} ₴`;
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
        if (order.status === 'pending' || order.status === 'waitlist') {
            keyboard.push([Markup.button.callback('❌ ' + ctx.t('cancel'), `client_cancel_${order._id}`)]);
        }
        const sketchLine = (order.status === 'accepted' && order.dueDate
            ? `\n📅 <b>${t('order_label_due')}:</b> ${formatDueDate(t, order.dueDate)}`
            : '') + (order.status === 'accepted' && order.sketchStatus
            ? `\n✏️ <b>${t('order_label_sketch')}:</b> ${t(`sketch_status_${order.sketchStatus}`)}`
            : '');

        const dateStr = new Date(order.createdAt).toLocaleDateString(t('date_locale'));
        const descText = order.description ? escapeHtml(order.description) : t('order_no_details');

        const orderText =
            `📦 <b>ID:</b> <code>${order._id.toString().slice(-6)}</code>\n` +
            `🎨 <b>${t('order_label_format')}:</b> ${escapeHtml(order.format)}\n` +
            `🖌 <b>${t('order_label_color')}:</b> ${escapeHtml(order.color)}\n` +
            `💰 <b>${t('order_label_price')}:</b> ${order.priceUah || order.price} ${t('order_currency')}\n` +
            `📅 <b>${t('order_label_date')}:</b> ${dateStr}\n` +
            `📝 <b>${t('order_label_details')}:</b> ${descText}\n\n` +
            `📌 <b>${t('order_label_status')}:</b> ${statusText}` + sketchLine;

        const extra = { parse_mode: 'HTML', ...Markup.inlineKeyboard(keyboard) };
        // Подпись к фото ограничена 1024 символами, длинное ТЗ отправляем текстом
        if (order.status === 'completed' && order.finalImageFileId && orderText.length <= 1024) {
            await ctx.replyWithPhoto(order.finalImageFileId, { caption: orderText, ...extra });
        } else {
            await ctx.reply(orderText, extra);
        }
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

bot.hears(allTranslations('btn_donate'), donateHandler);
bot.command('donate', donateHandler);

bot.hears(allTranslations('btn_orders'), ordersHandler);
bot.command('orders', ordersHandler);

// ==========================================
// АДМИНСКИЕ КОМАНДЫ
// ==========================================
bot.command('admin', async (ctx) => {
    if (!isAdmin(ctx)) return;
    await ctx.reply('⚙️ <b>Панель управления</b>', { parse_mode: 'HTML', ...Markup.inlineKeyboard([[Markup.button.webApp('Открыть Админ-Панель', `${process.env.WEBAPP_URL}/admin.html`)]]) });
});

bot.command('post_rules', async (ctx) => {
    if (!isAdmin(ctx)) return;

    const s = await getSettings();
    if (!s.rules_channel) {
        return ctx.reply('⚠️ Не указан канал для поста. Заполни «Канал для /post_rules» в админке → Настройки.');
    }
    const prices = await getPublicPrices();
    const urgentPct = Math.round((prices.urgentMultiplier - 1) * 100);
    const botName = ctx.botInfo.username;

    const text = `<b>🎨 КОММИШКИ: подробная инструкция и правила</b>\n\n` +
        `<blockquote>"Как сделать заказ?"</blockquote>\n` +
        `Все заказы автоматизированы и принимаются через моего бота @${botName}. Перейдите по кнопке ниже, заполните удобную форму (выберите формат, стиль, фон), и бот сразу покажет итоговую цену\n\n` +
        `<code>🚫 НЕ РИСУЮ:</code>\n` +
        `– 18+ / жестокость (бот автоматически заблокирует такой референс)\n` +
        `– Фурри\n` +
        `– Детализированные фоны\n\n` +
        `<code>✅ ПРОЦЕСС И ПРАВКИ:</code>\n` +
        `– Сначала бот пришлёт вам <b>скетч на согласование</b>. На этом этапе <b>до ${s.free_revisions} правок бесплатно</b>: можно попросить изменить позу, детали или эмоцию\n` +
        `– Всё общение по заказу идёт прямо в боте\n` +
        `– После утверждения скетча и перехода к покрасу крупные правки не вносятся (или оплачиваются отдельно)\n\n` +
        `<code>⏳ СРОКИ И ОЧЕРЕДЬ:</code>\n` +
        `– Стандартное выполнение: <b>1-7 дней</b> (зависит от сложности)\n` +
        `– У меня ограниченное количество слотов. Если места заняты, бот добавит вас в <b>лист ожидания</b> и сам напишет, когда до вас дойдет очередь\n` +
        `– Нужен арт прямо сейчас? В форме бота есть возможность включить <b>«Срочный заказ»</b> (+${urgentPct}% к прайсу, рисую вне очереди)\n\n` +
        `<code>💳 ОПЛАТА:</code>\n` +
        `Работаю по <b>100% предоплате</b>: карта (UAH), USDT или Telegram Stars. Когда я подтверждаю заказ, бот выдает реквизиты. На оплату даётся <b>${s.payment_timeout_hours} ч</b>\n\n` +
        `Задать любые вопросы или уточнить детали можно в личке: @ronicab`;

    const buttons = [[Markup.button.url('✨ Оформить заказ', `https://t.me/${botName}/order`)]];
    if (s.reviews_channel_url) buttons.push([Markup.button.url('📒 Канал с отзывами', s.reviews_channel_url)]);
    buttons.push([Markup.button.url('🖌️ Примеры работ', `https://t.me/${botName}?start=portfolio`)]);
    buttons.push([Markup.button.url('💬 Социальные сети', `https://t.me/${botName}?start=socials`)]);

    try {
        await ctx.telegram.sendMessage(s.rules_channel, text, { parse_mode: 'HTML', ...Markup.inlineKeyboard(buttons) });
        await ctx.reply('✅ Пост успешно опубликован в канале');
    } catch (e) {
        console.error('Ошибка отправки поста:', e.message);
        await ctx.reply('❌ Ошибка отправки. Проверь, добавлен ли бот в администраторы канала и правильно ли указан канал в настройках');
    }
});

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

// ==========================================
// КЛИЕНТ: ОТМЕНА ЗАКАЗА
// ==========================================
bot.action(/^client_cancel_(.+)$/, async (ctx) => {
    const order = await findOwnOrder(ctx, ctx.match[1], ['pending', 'waitlist']);
    if (!order) return ctx.answerCbQuery();

    const updated = await Order.findOneAndUpdate(
        { _id: order._id, status: { $in: ['pending', 'waitlist'] } },
        { status: 'cancelled_by_client' }
    );
    if (!updated) return ctx.answerCbQuery();

    await bot.telegram.sendMessage(process.env.ADMIN_ID, `⚠️ <b>ОТМЕНА ЗАКАЗА</b>\nКлиент ${escapeHtml(order.username)} отменил заказ.`, { parse_mode: 'HTML' });
    await editMessageSafe(ctx, '\n\n<b>[ ❌ ]</b>');
    ctx.answerCbQuery(ctx.t('cancelled')).catch(() => {});
});

// ==========================================
// АДМИНСКИЕ КНОПКИ (все через adminOnly)
// ==========================================
bot.action(/^accept_(.+)$/, adminOnly(async (ctx) => {
    try {
        // Под блокировкой очереди: подсчёт слотов и смена статуса не пересекаются с другими операциями
        const result = await withQueueLock(async () => {
            const order = await Order.findById(ctx.match[1]);
            if (!order || order.status !== 'pending') return null;

            const maxSlots = await getSetting('max_slots');
            const goesToWaitlist = !order.isUrgent && await countActiveOrders() >= maxSlots;
            const update = goesToWaitlist
                ? { status: 'waitlist' }
                : { status: 'awaiting_payment', paymentDeadline: await paymentDeadlineFromNow(), receiptSentAt: null, paymentReminderSentAt: null };

            const updated = await Order.findOneAndUpdate({ _id: order._id, status: 'pending' }, update, { returnDocument: 'after' });
            return updated && { order: updated, goesToWaitlist };
        });
        if (!result) return ctx.answerCbQuery('Обработан!', { show_alert: true });

        const { order, goesToWaitlist } = result;
        const tClient = await getUserT(order.userId);
        if (goesToWaitlist) {
            await editMessageSafe(ctx, '\n\n<b>[ В ОЧЕРЕДЬ 🟠 ]</b>');
            await bot.telegram.sendMessage(order.userId, tClient('order_queued'), { parse_mode: 'HTML' });
        } else {
            await editMessageSafe(ctx, '\n\n<b>[ ОЖИДАЕТ ОПЛАТУ 🟡 ]</b>');
            await bot.telegram.sendMessage(order.userId, ...(await buildPaymentRequest(tClient, order, 'order_accepted')));
        }
        ctx.answerCbQuery('Принят!').catch(() => {});
    } catch (error) {
        console.error('Ошибка в action accept:', error.message);
        ctx.answerCbQuery('Ошибка! Возможно, юзер заблокировал бота.', { show_alert: true }).catch(() => {});
    }
}));

bot.action(/^decline_(.+)$/, adminOnly(async (ctx) => {
    const order = await Order.findOneAndUpdate({ _id: ctx.match[1], status: 'pending' }, { status: 'declined' });
    if (!order) return ctx.answerCbQuery('Обработан!', { show_alert: true });

    ctx.answerCbQuery('Отклонен').catch(() => {});
    try {
        const tClient = await getUserT(order.userId);
        await bot.telegram.sendMessage(order.userId, tClient('order_declined'));
        await editMessageSafe(ctx, '\n\n<b>[ ОТКЛОНЁН 🔴 ]</b>');
    } catch (error) {
        console.error('Ошибка в action decline:', error.message);
        await editMessageSafe(ctx, '\n\n<b>[ ОТКЛОНЁН 🔴 (Бот заблокирован юзером) ]</b>');
    }
}));

bot.action(/^ban_(\d+)_(.+)$/, adminOnly(async (ctx) => {
    const userId = Number(ctx.match[1]);
    await BannedUser.updateOne({ userId }, { userId }, { upsert: true });
    await declineUnpaidOrdersOf(bot, userId);
    try {
        const tClient = await getUserT(userId);
        await bot.telegram.sendMessage(userId, tClient('user_banned'));
    } catch (e) {
        console.error(`[Бан] Не удалось уведомить юзера ${userId}:`, e.message);
    }
    await editMessageSafe(ctx, '\n\n<b>[ ЗАБАНЕН ⛔ ]</b>');
    ctx.answerCbQuery('Забанен').catch(() => {});
}));

bot.action(/^confirm_payment_(.+)$/, adminOnly(async (ctx) => {
    // Атомарно: подтверждаем только неоплаченный заказ (защита от двойного нажатия)
    const dueDate = await dueDateFromNow();
    const order = await Order.findOneAndUpdate(
        { _id: ctx.match[1], status: 'awaiting_payment' },
        { status: 'accepted', dueDate, dueReminderSentAt: null, overdueNotifiedAt: null }
    );
    if (!order) return ctx.answerCbQuery('Заказ уже обработан или не ждёт оплату', { show_alert: true });

    ctx.answerCbQuery('Оплата подтверждена').catch(() => {});
    await editMessageSafe(ctx, '\n\n<b>[ ОПЛАТА ПОДТВЕРЖДЕНА ✅ ]</b>');
    await ctx.telegram.sendMessage(process.env.ADMIN_ID, `🎨 Арт в работе! ${escapeHtml(order.username)} · #${shortId(order)}`, { parse_mode: 'HTML', ...workKeyboard(order.id) });
    try {
        const tClient = await getUserT(order.userId);
        await setActiveChat(order.userId, order.id);
        await bot.telegram.sendMessage(order.userId,
            tClient('payment_confirmed') + '\n\n' + tClient('due_date_info', { date: formatDueDate(tClient, dueDate) }), { parse_mode: 'HTML' });
    } catch (e) {
        console.error(`[Оплата] Не удалось уведомить юзера ${order.userId}:`, e.message);
    }
}));

bot.action(/^reject_payment_(.+)$/, adminOnly(async (ctx) => {
    // Чек отклонён: клиент может прислать новый, таймер оплаты запускается заново
    const order = await Order.findOneAndUpdate(
        { _id: ctx.match[1], status: 'awaiting_payment' },
        { receiptSentAt: null, paymentDeadline: await paymentDeadlineFromNow(), paymentReminderSentAt: null },
        { returnDocument: 'after' }
    );
    if (!order) return ctx.answerCbQuery('Заказ уже обработан', { show_alert: true });

    ctx.answerCbQuery('Чек отклонён').catch(() => {});
    await editMessageSafe(ctx, '\n\n<b>[ ЧЕК ОТКЛОНЕН ❌ ]</b>');
    const tClient = await getUserT(order.userId);
    await bot.telegram.sendMessage(order.userId, tClient('payment_rejected'), { parse_mode: 'HTML', ...Markup.inlineKeyboard([[Markup.button.callback(tClient('btn_retry'), `pay_${order.id}`)]]) });
}));

bot.action(/^finish_(.+)$/, adminOnly(async (ctx) => {
    const order = await Order.findById(ctx.match[1]);
    if (!order || order.status !== 'accepted') return ctx.answerCbQuery('Заказ не в работе', { show_alert: true });

    ctx.answerCbQuery().catch(() => {});
    ctx.scene.session.currentOrderId = order.id;
    await editMessageSafe(ctx, '\n\n<b>[ ОЖИДАЕМ ЗАГРУЗКУ АРТА ⏳ ]</b>');
    return ctx.scene.enter('UPLOAD_ART_SCENE');
}));

// ==========================================
// КЛИЕНТСКИЕ КНОПКИ ОПЛАТЫ (только свой заказ в статусе awaiting_payment)
// ==========================================
bot.action(/^method_uah_(.+)$/, async (ctx) => {
    const order = await findOwnOrder(ctx, ctx.match[1], ['awaiting_payment']);
    if (!order) return ctx.answerCbQuery(ctx.t('cancelled'), { show_alert: true });
    const card = await getSetting('payment_card');
    if (!card) return ctx.answerCbQuery(ctx.t('pay_details_missing'), { show_alert: true });
    ctx.answerCbQuery().catch(() => {});

    ctx.scene.session.currentOrderId = order.id;
    ctx.scene.session.paymentMethod = 'UAH';
    await ctx.reply(ctx.t('pay_uah_details', { uah: order.priceUah || order.price, card: escapeHtml(card) }), { parse_mode: 'HTML' });
    return ctx.scene.enter('PAYMENT_SCENE');
});

bot.action(/^method_usdt_(.+)$/, async (ctx) => {
    const order = await findOwnOrder(ctx, ctx.match[1], ['awaiting_payment']);
    if (!order) return ctx.answerCbQuery(ctx.t('cancelled'), { show_alert: true });
    const wallet = await getSetting('usdt_wallet');
    if (!wallet) return ctx.answerCbQuery(ctx.t('pay_details_missing'), { show_alert: true });
    ctx.answerCbQuery().catch(() => {});

    ctx.scene.session.currentOrderId = order.id;
    ctx.scene.session.paymentMethod = 'USDT';
    await ctx.reply(ctx.t('pay_usdt_details', { usdt: order.priceUsdt, wallet: escapeHtml(wallet) }), { parse_mode: 'HTML' });
    return ctx.scene.enter('PAYMENT_SCENE');
});

bot.action(/^method_stars_(.+)$/, async (ctx) => {
    const order = await findOwnOrder(ctx, ctx.match[1], ['awaiting_payment']);
    if (!order || !order.priceStars) return ctx.answerCbQuery(ctx.t('cancelled'), { show_alert: true });
    ctx.answerCbQuery().catch(() => {});

    await ctx.replyWithInvoice({
        title: ctx.t('pay_stars_title'),
        description: ctx.t('pay_stars_desc', { orderId: order.id.slice(-6) }),
        payload: `payorder_${order.id}`,
        provider_token: '',
        currency: 'XTR',
        prices: [{ label: ctx.t('pay_stars_label'), amount: order.priceStars }]
    });
});

bot.action(/^pay_(.+)$/, async (ctx) => {
    const order = await findOwnOrder(ctx, ctx.match[1], ['awaiting_payment']);
    if (!order) return ctx.answerCbQuery(ctx.t('cancelled'), { show_alert: true });
    ctx.answerCbQuery().catch(() => {});
    await ctx.reply(...(await buildPaymentRequest(ctx.t, order, 'payment_menu')));
});

// ==========================================
// TELEGRAM STARS
// ==========================================
// Последний шанс отказать до списания звёзд: проверяем, что заказ ещё ждёт оплату и сумма совпадает.
bot.on('pre_checkout_query', async (ctx) => {
    const q = ctx.preCheckoutQuery;
    try {
        if (q.invoice_payload.startsWith('payorder_')) {
            const orderId = q.invoice_payload.slice('payorder_'.length);
            const order = mongoose.isValidObjectId(orderId) ? await Order.findById(orderId) : null;
            const ok = order
                && order.userId === q.from.id
                && order.status === 'awaiting_payment'
                && q.currency === 'XTR'
                && q.total_amount === order.priceStars;
            if (!ok) return ctx.answerPreCheckoutQuery(false, 'Заказ уже оплачен, отменён или сумма изменилась / Order is no longer awaiting payment');
        }
        return ctx.answerPreCheckoutQuery(true);
    } catch (e) {
        console.error('[pre_checkout_query] Ошибка:', e);
        return ctx.answerPreCheckoutQuery(false, 'Ошибка сервера, попробуйте позже / Server error');
    }
});

bot.on('successful_payment', async (ctx) => {
    const payment = ctx.message.successful_payment;
    const pl = payment.invoice_payload;
    const amt = payment.total_amount;
    const payer = ctx.from.username ? '@' + ctx.from.username : String(ctx.from.id);

    if (pl.startsWith('tip_')) {
        const orderId = pl.slice('tip_'.length);
        if (mongoose.isValidObjectId(orderId)) await Order.findByIdAndUpdate(orderId, { $inc: { tipAmount: amt } });
        await ctx.reply(ctx.t('thanks_tip', { amount: amt }));
        await bot.telegram.sendMessage(process.env.ADMIN_ID, `💸 <b>ЧАЕВЫЕ!</b> ${amt} ⭐️ от ${escapeHtml(payer)}`, { parse_mode: 'HTML' });
    } else if (pl.startsWith('donate_')) {
        await ctx.reply(ctx.t('thanks_donate', { amount: amt }));
        await bot.telegram.sendMessage(process.env.ADMIN_ID, `💸 <b>ДОНАТ!</b> ${amt} ⭐️ от ${escapeHtml(payer)}`, { parse_mode: 'HTML' });
    } else if (pl.startsWith('payorder_')) {
        const orderId = pl.slice('payorder_'.length);
        // 'expired' тоже принимаем: заказ мог протухнуть в те секунды, пока клиент платил — деньги уже списаны
        const dueDate = await dueDateFromNow();
        const order = mongoose.isValidObjectId(orderId) ? await Order.findOneAndUpdate(
            { _id: orderId, userId: ctx.from.id, status: { $in: ['awaiting_payment', 'expired'] } },
            { status: 'accepted', paymentMethod: 'STARS', starsChargeId: payment.telegram_payment_charge_id, dueDate, dueReminderSentAt: null, overdueNotifiedAt: null }
        ) : null;

        if (!order) {
            // Звёзды уже списаны, но заказ не в нужном статусе — разбираться вручную
            await bot.telegram.sendMessage(process.env.ADMIN_ID,
                `⚠️ <b>ОПЛАТА ЗВЕЗДАМИ ТРЕБУЕТ ПРОВЕРКИ!</b>\nЗаказ #${escapeHtml(orderId.slice(-6))} не ждал оплату, но пришло ${amt} XTR от ${escapeHtml(payer)}.\nCharge ID: <code>${escapeHtml(payment.telegram_payment_charge_id)}</code>`,
                { parse_mode: 'HTML' });
            return;
        }

        await setActiveChat(order.userId, order.id);
        await ctx.reply(ctx.t('stars_success') + '\n\n' + ctx.t('due_date_info', { date: formatDueDate(ctx.t, dueDate) }), { parse_mode: 'HTML' });
        await bot.telegram.sendMessage(process.env.ADMIN_ID, `⭐️ <b>ОПЛАТА ЗВЕЗДАМИ!</b>\nЗаказ #${order.id.slice(-6)} (${escapeHtml(order.username)}) автоматически подтвержден (${amt} XTR). Арт в работе.`,
            { parse_mode: 'HTML', ...workKeyboard(order.id, { paidWithStars: true }) }
        );
    }
});

// ==========================================
// СКЕТЧ (клиент одобряет или просит правки)
// ==========================================
bot.action(/^sketch_upload_(.+)$/, adminOnly(async (ctx) => {
    const order = mongoose.isValidObjectId(ctx.match[1]) ? await Order.findById(ctx.match[1]) : null;
    if (!order || order.status !== 'accepted') return ctx.answerCbQuery('Заказ не в работе', { show_alert: true });
    ctx.answerCbQuery().catch(() => {});
    ctx.scene.session.currentOrderId = order.id;
    return ctx.scene.enter('UPLOAD_SKETCH_SCENE');
}));

bot.action(/^sketch_ok_(.+)$/, async (ctx) => {
    const own = await findOwnOrder(ctx, ctx.match[1], ['accepted']);
    // Атомарно: одобрить можно только скетч, который ждёт ответа (защита от двойного нажатия)
    const order = own && await Order.findOneAndUpdate(
        { _id: own._id, status: 'accepted', sketchStatus: 'sent' },
        { sketchStatus: 'approved' },
        { returnDocument: 'after' }
    );
    if (!order) return ctx.answerCbQuery(ctx.t('cancelled'));

    ctx.answerCbQuery().catch(() => {});
    await ctx.editMessageReplyMarkup({ inline_keyboard: [] }).catch(() => {});
    await ctx.reply(ctx.t('sketch_approved'));
    await sendAdminOrderMessage(bot.telegram, order, `✅ <b>Скетч одобрен</b> · #${shortId(order)} · ${escapeHtml(order.username)}\nМожно переходить к покрасу 🎨`);
});

bot.action(/^sketch_fix_(.+)$/, async (ctx) => {
    const own = await findOwnOrder(ctx, ctx.match[1], ['accepted']);
    const order = own && await Order.findOneAndUpdate(
        { _id: own._id, status: 'accepted', sketchStatus: 'sent' },
        { sketchStatus: 'revision_requested', $inc: { sketchRevisions: 1 } },
        { returnDocument: 'after' }
    );
    if (!order) return ctx.answerCbQuery(ctx.t('cancelled'));

    const free = await getSetting('free_revisions');
    const paid = order.sketchRevisions > free;
    ctx.answerCbQuery().catch(() => {});
    await ctx.editMessageReplyMarkup({ inline_keyboard: [] }).catch(() => {});
    // Следующее сообщение клиента (описание правок) уйдёт художнице по этому заказу
    await setActiveChat(ctx.from.id, order.id);
    await ctx.reply(ctx.t(paid ? 'sketch_fix_paid' : 'sketch_fix_ask'));

    const counter = paid
        ? `⚠️ Бесплатные правки исчерпаны: это ${order.sketchRevisions}-я (бесплатных ${free}) — обсудите доплату`
        : `Правка ${order.sketchRevisions} из ${free} бесплатных`;
    await sendAdminOrderMessage(bot.telegram, order,
        `✏️ <b>Клиент просит правки скетча</b> · #${shortId(order)} · ${escapeHtml(order.username)}\n${counter}\nОписание придёт следующим сообщением. Новый скетч — кнопкой «✏️ Отправить скетч».`);
});

// ==========================================
// ПЕРЕПИСКА КЛИЕНТ ↔ ХУДОЖНИЦА (анонимно, через бота)
// ==========================================
const clientChatKeyboard = (t) => Markup.inlineKeyboard([[Markup.button.callback(t('btn_chat_close'), 'chat_close')]]);
const adminChatKeyboard = () => Markup.inlineKeyboard([[Markup.button.callback('✖️ Закончить диалог', 'chat_close')]]);

bot.action(/^chat_open_(.+)$/, async (ctx) => {
    const order = await findOwnOrder(ctx, ctx.match[1], CHAT_STATUSES);
    if (!order) return ctx.answerCbQuery(ctx.t('chat_no_orders'), { show_alert: true });
    ctx.answerCbQuery().catch(() => {});
    await setActiveChat(ctx.from.id, order.id);
    await ctx.reply(ctx.t('chat_opened', { orderId: shortId(order) }), { parse_mode: 'HTML', ...clientChatKeyboard(ctx.t) });
});

// Художница выбирает, кому пишет: дальше все её сообщения (кроме ответов свайпом) уходят этому клиенту
bot.action(/^chat_reply_(.+)$/, adminOnly(async (ctx) => {
    const order = mongoose.isValidObjectId(ctx.match[1]) ? await Order.findById(ctx.match[1]) : null;
    if (!order || !CHAT_STATUSES.includes(order.status)) return ctx.answerCbQuery('Заказ закрыт, переписка недоступна', { show_alert: true });
    ctx.answerCbQuery().catch(() => {});
    await setActiveChat(ctx.from.id, order.id);
    await ctx.reply(
        `✍️ Пишите клиенту ${escapeHtml(order.username)} (#${shortId(order)}). Всё, что вы отправите, уйдёт ему от имени бота.\n` +
        `Ответ свайпом на сообщение другого клиента уйдёт тому клиенту. Выйти: кнопка ниже или /endchat`,
        { parse_mode: 'HTML', ...adminChatKeyboard() });
}));

const closeChatHandler = async (ctx) => {
    if (ctx.callbackQuery) {
        ctx.answerCbQuery().catch(() => {});
        await ctx.editMessageReplyMarkup({ inline_keyboard: [] }).catch(() => {});
    }
    await setActiveChat(ctx.from.id, null);
    await ctx.reply(isAdmin(ctx) ? 'Диалог закрыт. Ответить клиенту можно свайпом на его сообщение.' : ctx.t('chat_closed'));
};
bot.action('chat_close', closeChatHandler);
bot.command('endchat', closeChatHandler);

// Клиент → художница
async function relayFromClient(ctx) {
    const msg = ctx.message;
    let order = null;
    const activeId = await getActiveChat(ctx.from.id);
    if (activeId) order = await findOwnOrder(ctx, activeId, CHAT_STATUSES);

    if (!order) {
        const open = await Order.find({ userId: ctx.from.id, status: { $in: CHAT_STATUSES } }).sort({ createdAt: -1 }).limit(10);
        if (!open.length) {
            if (activeId) await setActiveChat(ctx.from.id, null);
            return ctx.reply(ctx.t('chat_no_orders'));
        }
        if (open.length > 1) {
            const buttons = open.map(o => [Markup.button.callback(`#${shortId(o)} · ${o.format || ''}`, `chat_open_${o.id}`)]);
            return ctx.reply(ctx.t('chat_choose_order'), Markup.inlineKeyboard(buttons));
        }
        order = open[0];
        await setActiveChat(ctx.from.id, order.id);
    }

    if (!messageKind(msg)) return ctx.reply(ctx.t('chat_unsupported'));

    const label = order.sketchStatus === 'revision_requested' ? '✏️ Правки' : '💬';
    const ids = await relayMessage(ctx.telegram, msg, process.env.ADMIN_ID, adminHeader(order, label), adminReplyKeyboard(order));
    await rememberAdminMessages(order.id, ids);
    await markDelivered(ctx.telegram, ctx.chat.id, msg.message_id);
}

// Художница → клиент
async function relayFromAdmin(ctx) {
    const msg = ctx.message;
    let order = null;
    if (msg.reply_to_message) order = await findOrderByAdminMessage(msg.reply_to_message.message_id);
    if (!order) {
        const activeId = await getActiveChat(ctx.from.id);
        if (activeId && mongoose.isValidObjectId(activeId)) order = await Order.findById(activeId);
    }
    if (!order) {
        return ctx.reply('ℹ️ Чтобы написать клиенту, ответьте свайпом на его сообщение или нажмите «💬 Написать клиенту» / «↩️ Ответить».');
    }
    if (!CHAT_STATUSES.includes(order.status)) {
        return ctx.reply(`⚠️ Заказ #${shortId(order)} уже закрыт (${escapeHtml(order.status)}) — сообщение не отправлено.`);
    }
    if (!messageKind(msg)) return ctx.reply('⚠️ Такой тип сообщения не пересылается. Отправьте текст, фото, файл, голосовое или видео.');

    const tClient = await getUserT(order.userId);
    try {
        await relayMessage(ctx.telegram, msg, order.userId, tClient('chat_from_artist', { orderId: shortId(order) }));
    } catch (e) {
        console.error(`[Чат] Не удалось доставить клиенту ${order.userId}:`, e.message);
        return ctx.reply('❌ Не доставлено: возможно, клиент заблокировал бота.');
    }
    // Ответ клиента должен вернуться по этому же заказу
    await setActiveChat(order.userId, order.id);
    await markDelivered(ctx.telegram, ctx.chat.id, msg.message_id);
}

// Всё, что не поймали команды, кнопки меню и сцены, — переписка по заказу
bot.on('message', async (ctx, next) => {
    if (ctx.chat?.type !== 'private' || ctx.scene?.current) return next();
    if (ctx.message.text?.startsWith('/')) return next();
    return isAdmin(ctx) ? relayFromAdmin(ctx) : relayFromClient(ctx);
});

bot.action(/^due_change_(.+)$/, adminOnly(async (ctx) => {
    const order = mongoose.isValidObjectId(ctx.match[1]) ? await Order.findById(ctx.match[1]) : null;
    if (!order || order.status !== 'accepted') return ctx.answerCbQuery('Заказ не в работе', { show_alert: true });
    ctx.answerCbQuery().catch(() => {});
    ctx.scene.session.currentOrderId = order.id;
    return ctx.scene.enter('DUE_DATE_SCENE');
}));

// ==========================================
// ВОЗВРАТ ЗВЁЗД (Telegram Stars)
// ==========================================
// Возвращать можно заказ в работе или завершённый, оплаченный звёздами, у которого сохранён ID платежа
const REFUNDABLE_STATUSES = ['accepted', 'completed'];

bot.action(/^refund_ask_(.+)$/, adminOnly(async (ctx) => {
    const order = mongoose.isValidObjectId(ctx.match[1]) ? await Order.findById(ctx.match[1]) : null;
    if (!order || order.paymentMethod !== 'STARS' || !order.starsChargeId || !REFUNDABLE_STATUSES.includes(order.status)) {
        return ctx.answerCbQuery('Возврат недоступен: заказ не оплачен звёздами или уже закрыт', { show_alert: true });
    }
    ctx.answerCbQuery().catch(() => {});
    await ctx.reply(
        `⚠️ Вернуть <b>${order.priceStars} ⭐️</b> клиенту ${escapeHtml(order.username)} и отменить заказ #${shortId(order)}?`,
        { parse_mode: 'HTML', ...Markup.inlineKeyboard([
            [Markup.button.callback('✅ Да, вернуть звёзды', `refund_yes_${order.id}`)],
            [Markup.button.callback('Отмена', 'refund_no')]
        ]) });
}));

bot.action('refund_no', adminOnly(async (ctx) => {
    ctx.answerCbQuery().catch(() => {});
    await editMessageSafe(ctx, '\n\n<b>[ ВОЗВРАТ ОТМЕНЁН ]</b>');
}));

bot.action(/^refund_yes_(.+)$/, adminOnly(async (ctx) => {
    if (!mongoose.isValidObjectId(ctx.match[1])) return ctx.answerCbQuery();
    // Сначала атомарно помечаем заказ, чтобы двойное нажатие не вызвало два возврата
    const before = await Order.findOneAndUpdate(
        { _id: ctx.match[1], status: { $in: REFUNDABLE_STATUSES }, paymentMethod: 'STARS', starsChargeId: { $ne: null } },
        { status: 'refunded' }
    );
    if (!before) return ctx.answerCbQuery('Заказ уже обработан', { show_alert: true });
    ctx.answerCbQuery().catch(() => {});

    try {
        await ctx.telegram.callApi('refundStarPayment', { user_id: before.userId, telegram_payment_charge_id: before.starsChargeId });
    } catch (e) {
        // Telegram отказал — возвращаем заказ в прежний статус
        await Order.updateOne({ _id: before._id, status: 'refunded' }, { status: before.status });
        console.error(`[Возврат Stars] Заказ ${before.id}:`, e.description || e.message);
        return ctx.reply(`❌ Telegram не принял возврат: ${escapeHtml(e.description || e.message)}\nЗаказ остался в статусе «${escapeHtml(before.status)}».`, { parse_mode: 'HTML' });
    }

    await editMessageSafe(ctx, '\n\n<b>[ ЗВЁЗДЫ ВОЗВРАЩЕНЫ ↩️ ]</b>');
    try {
        const tClient = await getUserT(before.userId);
        await bot.telegram.sendMessage(before.userId, tClient('order_refunded', { orderId: shortId(before), stars: before.priceStars }), { parse_mode: 'HTML' });
    } catch (e) {
        console.error(`[Возврат Stars] Не удалось уведомить клиента ${before.userId}:`, e.message);
    }
    // Заказ был в работе — освободился слот
    if (before.status === 'accepted') await notifyWaitlistMovement(bot);
}));

// ==========================================
// ПРИЁМ ЗАКАЗОВ: /open и /close
// ==========================================
bot.command('close', async (ctx) => {
    if (!isAdmin(ctx)) return;
    await updateSettings({ commissions_open: false });
    await ctx.reply('🔒 Приём заказов закрыт. Форма показывает «сейчас не принимаю» и предлагает подписаться на открытие. Открыть: /open');
});

bot.command('open', async (ctx) => {
    if (!isAdmin(ctx)) return;
    const wasOpen = await isCommissionsOpen();
    await updateSettings({ commissions_open: true });
    if (wasOpen) return ctx.reply('Приём заказов и так открыт ✅');
    await ctx.reply('🔓 Приём заказов открыт! Отправляю уведомления подписавшимся…');
    const sent = await notifyOpenSubscribers(bot);
    await ctx.reply(`✅ Уведомлено: ${sent}`);
});

// ==========================================
// УДАЛЕНИЕ ДАННЫХ ПО ЗАПРОСУ (обещано в политике конфиденциальности)
// ==========================================
bot.command('delete_my_data', async (ctx) => {
    if (await Order.exists({ userId: ctx.from.id, status: { $in: CHAT_STATUSES } })) {
        return ctx.reply(ctx.t('delete_data_active'));
    }
    const count = await Order.countDocuments({ userId: ctx.from.id });
    await ctx.reply(ctx.t('delete_data_confirm', { count }), { parse_mode: 'HTML', ...Markup.inlineKeyboard([
        [Markup.button.callback(ctx.t('btn_delete_data_yes'), 'deldata_yes')],
        [Markup.button.callback(ctx.t('cancel'), 'deldata_no')]
    ]) });
});

bot.action('deldata_no', async (ctx) => {
    ctx.answerCbQuery().catch(() => {});
    await ctx.editMessageReplyMarkup({ inline_keyboard: [] }).catch(() => {});
    await ctx.reply(ctx.t('cancelled'));
});

bot.action('deldata_yes', async (ctx) => {
    ctx.answerCbQuery().catch(() => {});
    await ctx.editMessageReplyMarkup({ inline_keyboard: [] }).catch(() => {});
    const userId = ctx.from.id;
    // Пока клиент думал, мог появиться активный заказ — тогда ничего не удаляем
    if (await Order.exists({ userId, status: { $in: CHAT_STATUSES } })) return ctx.reply(ctx.t('delete_data_active'));

    const orders = await Order.find({ userId }).select('_id username').lean();
    const orderIds = orders.map(o => String(o._id));
    await Order.deleteMany({ userId, status: { $nin: CHAT_STATUSES } });
    await ChatMessage.deleteMany({ orderId: { $in: orderIds } });
    await SessionModel.deleteMany({ key: new RegExp(`^${userId}:`) });
    await User.deleteOne({ userId });
    // Бан (если есть) не снимаем: иначе удаление данных стало бы способом обойти блокировку

    await ctx.reply(ctx.t('delete_data_done', { count: orders.length }));
    const name = ctx.from.username ? '@' + ctx.from.username : (orders[0]?.username || String(userId));
    await bot.telegram.sendMessage(process.env.ADMIN_ID,
        `🗑 Клиент ${escapeHtml(name)} удалил свои данные (заказов: ${orders.length}).`, { parse_mode: 'HTML' }).catch(() => {});
});

// Глобальный обработчик: ошибка в одном хендлере не должна ронять бота
bot.catch((err, ctx) => {
    reportError(`bot ${ctx.updateType} от ${ctx.from?.id}`, err);
    if (ctx.callbackQuery) ctx.answerCbQuery('⚠️ Ошибка, попробуйте ещё раз').catch(() => {});
});

module.exports = bot;
