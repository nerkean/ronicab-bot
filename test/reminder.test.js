const path = require('path');
const { MongoMemoryServer } = require('mongodb-memory-server');
const { ROOT } = require('./helpers');
const P = (m) => require(path.join(ROOT, m));
process.env.BOT_TOKEN = '123456:TEST'; process.env.ADMIN_ID = '111';

let pass = 0, fail = 0;
const check = (n, c, x = '') => { c ? pass++ : fail++; console.log(`${c ? '✅' : '❌'} ${n}${!c && x ? '\n     → ' + x : ''}`); };
const H = 3600 * 1000;

(async () => {
    const mongo = await MongoMemoryServer.create();
    const mongoose = require(path.join(ROOT, 'node_modules/mongoose'));
    await mongoose.connect(mongo.getUri());
    const Order = P('src/models/Order'), User = P('src/models/User'), Settings = P('src/models/Settings');
    const { remindUnpaidOrders, expireUnpaidOrders } = P('src/services/queueService');

    const sent = [];
    const bot = { telegram: { sendMessage: async (chat, text, extra) => { sent.push({ chat: String(chat), text, extra }); return {}; } } };
    const mk = (o) => Order.create({ username: '@x', priceUah: 300, priceUsdt: 8, priceStars: 400, status: 'awaiting_payment', ...o });

    // Срок 48 ч → окно 6 ч
    const soon = await mk({ userId: 1, paymentDeadline: new Date(Date.now() + 5 * H) });
    await mk({ userId: 2, paymentDeadline: new Date(Date.now() + 20 * H) });
    await mk({ userId: 3, paymentDeadline: new Date(Date.now() + 1 * H), receiptSentAt: new Date() });
    await mk({ userId: 4, status: 'accepted', paymentDeadline: new Date(Date.now() + 1 * H) });
    await mk({ userId: 5, paymentDeadline: new Date(Date.now() - 1 * H) });
    await User.create({ userId: 1, lang: 'en' });

    await remindUnpaidOrders(bot);
    const toUser = (id) => sent.filter(m => m.chat === String(id));
    check('Напоминание ушло тому, у кого осталось 5 ч', toUser(1).length === 1);
    const msg = toUser(1)[0];
    check('Текст на языке клиента, с номером, суммой и оставшимися часами',
        msg && /Reminder about payment for order #/.test(msg.text) && msg.text.includes(soon.id.slice(-6)) && /About 5 h left/.test(msg.text) && msg.text.includes('300 UAH') && !msg.text.includes('{'), msg && msg.text);
    check('С кнопками способов оплаты и HTML', msg && msg.extra.parse_mode === 'HTML' && JSON.stringify(msg.extra.reply_markup).includes(`method_stars_${soon.id}`));
    check('Нет напоминания: до конца 20 ч, чек уже прислан, уже оплачен, срок уже истёк',
        !toUser(2).length && !toUser(3).length && !toUser(4).length && !toUser(5).length, JSON.stringify(sent.map(m => m.chat)));

    sent.length = 0;
    await Promise.all([remindUnpaidOrders(bot), remindUnpaidOrders(bot)]);
    check('Повторно (и при параллельном запуске) не дублируется', sent.length === 0, sent.length);

    // Отклонённый чек / новый дедлайн сбрасывают метку — проверяем через обработчик бота
    const { Telegram } = require(path.join(ROOT, 'node_modules/telegraf'));
    const calls = [];
    Telegram.prototype.callApi = async function (method, payload) { calls.push({ method, payload }); return method === 'sendMessage' ? { message_id: 1 } : true; };
    const realBot = P('src/bot');
    realBot.botInfo = { id: 999, is_bot: true, username: 'test_bot', first_name: 'T' };
    const rejected = await mk({ userId: 6, paymentDeadline: new Date(Date.now() + 2 * H), receiptSentAt: new Date(), paymentReminderSentAt: new Date() });
    await realBot.handleUpdate({ update_id: 1, callback_query: { id: 'q', from: { id: 111, is_bot: false, first_name: 'A' }, chat_instance: '1',
        message: { message_id: 5, chat: { id: 111, type: 'private' }, date: 1, text: 'чек' }, data: `reject_payment_${rejected.id}` } });
    const after = await Order.findById(rejected.id);
    check('Отклонённый чек: новый срок и метка напоминания сброшена', after.paymentReminderSentAt === null && after.paymentDeadline > new Date(Date.now() + 40 * H), JSON.stringify(after));

    // Короткий срок: 4 ч → окно 1 ч
    await Settings.create({ key: 'payment_timeout_hours', value: 4 });
    sent.length = 0;
    await mk({ userId: 7, paymentDeadline: new Date(Date.now() + 3 * H) });
    await mk({ userId: 8, paymentDeadline: new Date(Date.now() + 0.5 * H) });
    await remindUnpaidOrders(bot);
    check('Срок 4 ч: за 3 ч не напоминаем (иначе сразу после принятия), за 30 мин — напоминаем',
        !toUser(7).length && toUser(8).length === 1 && /около 1 ч/.test(toUser(8)[0].text), JSON.stringify(sent.map(m => [m.chat, m.text.slice(0, 80)])));

    // Просрочка после напоминания работает как раньше
    sent.length = 0;
    await Order.updateOne({ userId: 8 }, { paymentDeadline: new Date(Date.now() - 1000) });
    await expireUnpaidOrders(bot);
    check('После напоминания неоплаченный заказ всё равно снимается по таймауту', (await Order.findOne({ userId: 8 })).status === 'expired');

    await mongoose.disconnect(); await mongo.stop();
    console.log(`\n${pass} passed, ${fail} failed`);
    process.exit(fail ? 1 : 0);
})().catch(e => { console.error('FATAL', e); process.exit(2); });
