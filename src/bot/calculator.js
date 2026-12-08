// Калькулятор цены прямо в чате (/price): формат → покрас → персонажи → фон → цена во всех валютах
// и кнопка «Оформить такой заказ» (форма открывается с этими опциями, как «Заказать ещё такой»).
// Состояние — цифры в callback_data: calc_<формат><покрас><персонажи><фон>, по одной цифре на шаг.
const { Markup } = require('telegraf');
const { calculateOrderPrice } = require('../services/priceService');
const { escapeHtml } = require('../i18n');

// Значения — те же, что в форме заказа (белый список priceService)
const STEPS = [
    { title: 'calc_step_format', options: [['Full body', 'web_opt_full'], ['Half body', 'web_opt_half'], ['Avatar', 'web_opt_avatar']] },
    { title: 'calc_step_color', options: [['Sketch', 'web_opt_sketch'], ['Flat Colors', 'web_opt_flat'], ['Full Render', 'web_opt_render']] },
    { title: 'calc_step_chars', options: [['1', 'web_opt_char1'], ['2', 'web_opt_char2'], ['3', 'web_opt_char3']] },
    { title: 'calc_step_bg', options: [['None', 'web_opt_bg_none'], ['Simple', 'web_opt_bg_simple']] }
];

// '' → шаг 0; '12' → выбраны формат 1 и покрас 2. Неверная строка — null
function parseState(digits) {
    if (!/^\d{0,4}$/.test(digits)) return null;
    const picks = [...digits].map((d, i) => STEPS[i].options[Number(d)]);
    return picks.includes(undefined) ? null : picks;
}

async function render(ctx, digits) {
    const picks = parseState(digits);
    if (!picks) return null;
    const t = ctx.t;
    const chosen = picks.map(([, label]) => t(label)).join(' · ');
    const header = t('calc_title') + (chosen ? `\n${escapeHtml(chosen)}` : '');

    if (picks.length < STEPS.length) {
        const step = STEPS[picks.length];
        const rows = step.options.map(([, label], i) => [Markup.button.callback(t(label), `calc_${digits}${i}`)]);
        if (digits) rows.push([Markup.button.callback(t('btn_calc_again'), 'calc_')]);
        return { text: `${header}\n\n${t(step.title)}`, extra: { parse_mode: 'HTML', ...Markup.inlineKeyboard(rows) } };
    }

    const [format, color, characters, background] = picks.map(([value]) => value);
    const [price, urgent] = await Promise.all([
        calculateOrderPrice({ format, color, characters, background, isUrgent: false }),
        calculateOrderPrice({ format, color, characters, background, isUrgent: true })
    ]);
    const params = new URLSearchParams({ repeat: '1', format, color, characters, background });
    const text = `${header}\n\n` + t('calc_result', { uah: price.uah, usdt: price.usdt, stars: price.stars, urgent: urgent.uah });
    return {
        text,
        extra: {
            parse_mode: 'HTML',
            ...Markup.inlineKeyboard([
                [Markup.button.webApp(t('btn_calc_order'), `${process.env.WEBAPP_URL}/index.html?${params}`)],
                [Markup.button.callback(t('btn_calc_again'), 'calc_')]
            ])
        }
    };
}

module.exports = function register(bot) {
    bot.command('price', async (ctx) => {
        const view = await render(ctx, '');
        await ctx.reply(view.text, view.extra);
    });

    bot.action(/^calc_(\d{0,4})$/, async (ctx) => {
        const view = await render(ctx, ctx.match[1]);
        if (!view) return ctx.answerCbQuery().catch(() => {});
        ctx.answerCbQuery().catch(() => {});
        // Нажали в старом сообщении, которое уже нельзя изменить, — присылаем новое
        await ctx.editMessageText(view.text, view.extra).catch(async (e) => {
            if (/message is not modified/.test(e.description || '')) return;
            await ctx.reply(view.text, view.extra);
        });
    });
};

module.exports.parseState = parseState;
