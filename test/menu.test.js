// Кнопки меню в новом виде: раскладка главного меню, «✨ Сделать заказ», FAQ по темам,
// наглядная очередь, кнопки после портфолио, «Мои заказы» — листание истории и запасной путь без редактирования.
const path = require('path');
const { MongoMemoryServer } = require('mongodb-memory-server');
const { ROOT, createChecker } = require('./helpers');
const P = (m) => require(path.join(ROOT, m));

process.env.BOT_TOKEN = '123456:TEST_TOKEN';
process.env.ADMIN_ID = '111';
process.env.WEBAPP_URL = 'https://example.test';

const { check, finish } = createChecker();

// Антиспам бота режет >5 апдейтов за 3 с — сдвигаем часы перед каждым апдейтом
const realNow = Date.now;
let clockOffset = 0;
Date.now = () => realNow() + clockOffset;

const calls = [];
let failEdit = false;
const { Telegram } = require(path.join(ROOT, 'node_modules/telegraf'));
Telegram.prototype.callApi = async function (method, payload = {}) {
    if (failEdit && method === 'editMessageText') { const e = new Error('400: Bad Request: there is no text in the message to edit'); e.description = 'Bad Request: there is no text in the message to edit'; throw e; }
    calls.push({ method, payload });
    if (method === 'sendMediaGroup') return [{ message_id: 1 }];
    if (method.startsWith('send')) return { message_id: calls.length };
    return true;
};
const to = (chatId, method) => calls.filter(c => (!method || c.method === method) && String(c.payload.chat_id) === String(chatId));
const lastTo = (chatId, method) => to(chatId, method).at(-1);
const textOf = (c) => c ? (c.payload.text || c.payload.caption || '') : '';
const kbOf = (c) => JSON.stringify(c?.payload.reply_markup || {});
const buttons = (c) => (c?.payload.reply_markup?.inline_keyboard || []).flat();

(async () => {
    const mongo = await MongoMemoryServer.create();
    const mongoose = require(path.join(ROOT, 'node_modules/mongoose'));
    await mongoose.connect(mongo.getUri());
    const Order = P('src/models/Order');
    const Settings = P('src/models/Settings');
    const bot = P('src/bot');
    bot.botInfo = { id: 999, is_bot: true, username: 'test_bot', first_name: 'T' };
    const { getMainMenu } = P('src/bot/common');
    const { makeT } = P('src/i18n');

    let uid = 1;
    const handle = (update) => { clockOffset += 4000; return bot.handleUpdate({ update_id: uid++, ...update }); };
    const from = (id, lang = 'ru') => ({ id, is_bot: false, first_name: 'U' + id, language_code: lang });
    const say = (fromId, text, lang) => handle({ message: { message_id: uid, date: 0, chat: { id: fromId, type: 'private' }, from: from(fromId, lang), text,
        ...(text.startsWith('/') ? { entities: [{ type: 'bot_command', offset: 0, length: text.length }] } : {}) } });
    const press = (fromId, data) => handle({ callback_query: { id: 'cq' + uid, from: from(fromId), chat_instance: '1', data,
        message: { message_id: 9, date: 0, chat: { id: fromId, type: 'private' }, text: 'x' } } });
    const setSetting = (key, value) => Settings.findOneAndUpdate({ key }, { value }, { upsert: true });

    // ---------- Главное меню ----------
    const t = makeT('ru');
    const menu = getMainMenu({ t }).reply_markup.keyboard.map(row => row.map(b => b.text || b));
    check('Меню: «✨ Сделать заказ» отдельной строкой сверху, затем заказы и очередь',
        menu[0].length === 1 && menu[0][0] === t('btn_order') && menu[1].join() === [t('btn_orders'), t('btn_queue')].join() && menu.flat().length === 8, JSON.stringify(menu));
    calls.length = 0;
    await say(301, '✨ Сделать заказ');
    const formMsg = lastTo(301);
    check('«✨ Сделать заказ» → инлайн-кнопка формы (форма получит initData)',
        buttons(formMsg)[0]?.web_app?.url === 'https://example.test/index.html', kbOf(formMsg));
    calls.length = 0;
    await say(302, '✨ Commission Me', 'en');
    check('Кнопка понимается и по-английски', /order form opens/.test(textOf(lastTo(302))));

    // ---------- FAQ ----------
    await setSetting('work_days', 9);
    calls.length = 0;
    await say(303, '❓ FAQ и Правила');
    let m = lastTo(303);
    check('FAQ: список тем кнопками', /Частые вопросы/.test(textOf(m)) && [1, 2, 3, 4, 5, 6].every(n => kbOf(m).includes(`"faq_${n}"`)), kbOf(m));
    calls.length = 0;
    await press(303, 'faq_4');
    m = lastTo(303, 'editMessageText');
    check('Тема «Сколько ждать»: срок из настроек, кнопка калькулятора и «← Все вопросы»',
        /около 9 дн\./.test(textOf(m)) && kbOf(m).includes('"calc_"') && kbOf(m).includes('"faq_menu"'), textOf(m));
    calls.length = 0;
    await press(303, 'faq_1');
    m = lastTo(303, 'editMessageText');
    check('Тема «Как заказать»: кнопка формы', buttons(m).some(b => b.web_app?.url.endsWith('/index.html')));
    calls.length = 0;
    await press(303, 'faq_menu');
    check('«← Все вопросы» возвращает список тем в том же сообщении', /Частые вопросы/.test(textOf(lastTo(303, 'editMessageText'))));

    // ---------- Очередь ----------
    await setSetting('max_slots', 3);
    await Order.create([{ userId: 1, status: 'accepted' }, { userId: 2, status: 'awaiting_payment' }]);
    calls.length = 0;
    await say(304, '🚦 Очередь');
    m = lastTo(304);
    check('Очередь: места наглядно 🟣🟣🟢 и легенда', textOf(m).includes('🟣🟣🟢') && /свободно · 🟣 занято/.test(textOf(m)) && /<b>1 из 3<\/b>/.test(textOf(m)), textOf(m));
    check('Очередь: кнопки «Сделать заказ» и «Посчитать цену»', buttons(m).some(b => b.web_app) && kbOf(m).includes('"calc_"'));
    await setSetting('max_slots', 12);
    calls.length = 0;
    await say(304, '/queue');
    check('Больше 10 мест — без кружков, без пустой строки', !textOf(lastTo(304)).includes('🟢🟢') && !textOf(lastTo(304)).includes('\n\n\n'), textOf(lastTo(304)));

    // ---------- Портфолио ----------
    calls.length = 0;
    await say(305, '🎨 Портфолио');
    m = lastTo(305, 'sendMessage');
    check('После альбома — «Понравилось?» с формой и калькулятором; без соцсетей — без их кнопки',
        to(305, 'sendMediaGroup').length === 1 && /Понравилось/.test(textOf(m)) && buttons(m).some(b => b.web_app) && kbOf(m).includes('"calc_"') && !kbOf(m).includes('menu_socials'), kbOf(m));
    await setSetting('social_telegram', 'https://t.me/ronicab');
    calls.length = 0;
    await say(305, '🎨 Портфолио');
    check('Есть соцсети — кнопка «Соцсети»', kbOf(lastTo(305, 'sendMessage')).includes('menu_socials'));
    calls.length = 0;
    await press(305, 'menu_socials');
    check('Кнопка «Соцсети» показывает ссылки', kbOf(lastTo(305)).includes('https://t.me/ronicab'));

    // ---------- «Мои заказы»: листание истории, описание, запасной путь ----------
    for (let i = 0; i < 7; i++) await Order.create({ userId: 306, username: '@h', status: 'completed', format: 'Avatar', color: 'Sketch', priceUah: 100 + i, createdAt: new Date(realNow() - (i + 1) * 864e5) });
    calls.length = 0;
    await say(306, '/orders');
    m = lastTo(306);
    check('Нет активных: «Активных заказов нет», история и кнопка формы', /Активных заказов нет/.test(textOf(m)) && kbOf(m).includes('myo_h_0') && buttons(m).some(b => b.web_app));
    calls.length = 0;
    await press(306, 'myo_h_0');
    m = lastTo(306, 'editMessageText');
    check('История: 5 на странице, «стр. 1 из 2», кнопка ›', buttons(m).filter(b => /^myo_[a-f\d]{24}$/.test(b.callback_data)).length === 5 && /стр\. 1 из 2/.test(textOf(m)) && kbOf(m).includes('"myo_h_1"'), textOf(m));
    calls.length = 0;
    await press(306, 'myo_h_1');
    m = lastTo(306, 'editMessageText');
    check('Вторая страница: 2 заказа и кнопка ‹', buttons(m).filter(b => /^myo_[a-f\d]{24}$/.test(b.callback_data)).length === 2 && kbOf(m).includes('"myo_h_0"'));
    calls.length = 0;
    await press(306, 'myo_h_99');
    check('Страница за пределами — показывается последняя', /стр\. 2 из 2/.test(textOf(lastTo(306, 'editMessageText'))));

    const long = await Order.create({ userId: 307, status: 'pending', format: 'Avatar', color: 'Sketch', description: 'я'.repeat(5000) });
    calls.length = 0;
    await press(307, `myo_d_${long.id}`);
    check('Очень длинное описание обрезано (сообщение Telegram ≤ 4096)', textOf(lastTo(307, 'editMessageText')).length < 4096 && textOf(lastTo(307, 'editMessageText')).endsWith('…'));

    // Старое сообщение (например, карточка-фото из прежней версии) править нельзя — приходит новое
    failEdit = true;
    calls.length = 0;
    await press(307, `myo_${long.id}`);
    failEdit = false;
    check('Нельзя отредактировать — карточка приходит новым сообщением', /На рассмотрении/.test(textOf(lastTo(307, 'sendMessage'))) && kbOf(lastTo(307, 'sendMessage')).includes('client_cancel_'), textOf(lastTo(307, 'sendMessage')));
    calls.length = 0;
    await press(307, 'myo_zzz');
    await press(307, `myo_${'a'.repeat(24)}`);
    check('Подделанный или несуществующий заказ — ничего не показывается', !to(307, 'sendMessage').length && !to(307, 'editMessageText').length);

    await mongoose.disconnect();
    await mongo.stop();
    finish();
})().catch(e => { console.error('FATAL', e); process.exit(2); });
