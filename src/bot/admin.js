// Команды художницы: /admin, /post_rules, /open, /close.
const { Markup } = require('telegraf');
const { getSettings, updateSettings } = require('../services/settingsService');
const { getPublicPrices } = require('../services/priceService');
const { isCommissionsOpen, notifyOpenSubscribers } = require('../services/commissionsService');
const { isAdmin } = require('./common');

module.exports = function register(bot) {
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
};
