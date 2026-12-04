// Понятность для клиента и сводка для художницы: «Мои заказы» со статусом и «что дальше»,
// кнопка «Очередь», место в листе ожидания, подпись к готовому арту, команды Telegram, утренняя сводка.
const path = require('path');
const { MongoMemoryServer } = require('mongodb-memory-server');
const { ROOT, createChecker } = require('./helpers');
const P = (m) => require(path.join(ROOT, m));

process.env.BOT_TOKEN = '123456:TEST_TOKEN';
process.env.ADMIN_ID = '111';
process.env.WEBAPP_URL = 'https://example.test';

const { check, finish } = createChecker();
const ADMIN = 111;

// Антиспам бота режет >5 апдейтов за 3 с — сдвигаем часы перед каждым апдейтом
const realNow = Date.now;
let clockOffset = 0;
Date.now = () => realNow() + clockOffset;

const calls = [];
let failAdmin = false;
let nextMessageId = 1000;
const { Telegram } = require(path.join(ROOT, 'node_modules/telegraf'));
Telegram.prototype.callApi = async function (method, payload = {}) {
    if (failAdmin && String(payload.chat_id) === String(ADMIN)) throw new Error('Network error');
    calls.push({ method, payload });
    if (method === 'sendPhoto') return { message_id: ++nextMessageId, photo: [{ file_id: 'small' }, { file_id: 'ART_' + nextMessageId }] };
    if (['sendMessage', 'copyMessage'].includes(method)) return { message_id: ++nextMessageId };
    return true;
};
const to = (chatId, method) => calls.filter(c => (!method || c.method === method) && String(c.payload.chat_id) === String(chatId));
const lastTo = (chatId, method) => to(chatId, method).at(-1);
const textOf = (c) => c ? (c.payload.text || c.payload.caption || '') : '';
const kbOf = (c) => JSON.stringify(c?.payload.reply_markup || {});

(async () => {
    const mongo = await MongoMemoryServer.create();
    const mongoose = require(path.join(ROOT, 'node_modules/mongoose'));
    await mongoose.connect(mongo.getUri());
    const Order = P('src/models/Order');
    const Settings = P('src/models/Settings');
    const bot = P('src/bot');
    bot.botInfo = { id: 999, is_bot: true, username: 'test_bot', first_name: 'T' };
    const actions = P('src/services/orderActionsService');
    const { notifyWaitlistMovement } = P('src/services/queueService');
    const { sendDailyDigest, kyivNow } = P('src/services/digestService');

    let uid = 1;
    const handle = (update) => { clockOffset += 4000; return bot.handleUpdate({ update_id: uid++, ...update }); };
    const from = (id, lang = 'ru') => ({ id, is_bot: false, first_name: 'U' + id, language_code: lang });
    const text = (fromId, t, lang) => handle({ message: { message_id: uid, date: 0, chat: { id: fromId, type: 'private' }, from: from(fromId, lang), text: t,
        ...(t.startsWith('/') ? { entities: [{ type: 'bot_command', offset: 0, length: t.length }] } : {}) } });
    let minutes = 0; // у каждого заказа своё время создания — от него зависит место в очереди
    const mk = (o) => Order.create({ username: '@client', format: 'Avatar', color: 'Sketch', priceUah: 300, createdAt: new Date(realNow() - 864e5 + (minutes++) * 60000), ...o });
    const setSetting = (key, value) => Settings.findOneAndUpdate({ key }, { value }, { upsert: true });

    // ---------- «Мои заказы»: статус сверху, «что дальше», нужные кнопки ----------
    await setSetting('max_slots', 1);
    const busy = await mk({ userId: 900, status: 'accepted' });
    const w1 = await mk({ userId: 901, status: 'waitlist' });
    await mk({ userId: 902, status: 'waitlist' });
    const myWait = await mk({ userId: 903, status: 'waitlist' });
    const unpaid = await mk({ userId: 903, status: 'awaiting_payment' });
    const paidCheck = await mk({ userId: 903, status: 'awaiting_payment', receiptSentAt: new Date() });
    const sketch = await mk({ userId: 903, status: 'accepted', sketchStatus: 'sent' });
    const done = await mk({ userId: 903, status: 'completed', description: 'Очень длинное ТЗ. '.repeat(60) });
    const rated = await mk({ userId: 903, status: 'completed', rating: 5 });

    calls.length = 0;
    await text(903, '📦 Мои заказы');
    const list = lastTo(903);
    check('«Мои заказы»: одно сообщение со списком активных кнопками и «История»',
        to(903).length === 1 && [myWait, unpaid, paidCheck, sketch].every(o => kbOf(list).includes(`myo_${o.id}`)) && /История \(2\)/.test(kbOf(list)) && !kbOf(list).includes(`myo_${done.id}`), kbOf(list));
    // Карточка открывается нажатием на заказ — то же сообщение правится
    const press = (fromId, data) => handle({ callback_query: { id: 'cq' + uid, from: from(fromId), chat_instance: '1', data,
        message: { message_id: 1, date: 0, chat: { id: fromId, type: 'private' }, text: 'list' } } });
    const cards = {};
    for (const o of [myWait, unpaid, paidCheck, sketch, done, rated]) {
        calls.length = 0;
        await press(903, `myo_${o.id}`);
        cards[o.id] = to(903, 'editMessageText').at(-1);
    }
    const card = (o) => cards[o.id];
    check('Лист ожидания: статус в первой строке и «Вы 3-й в листе ожидания»',
        /^<b>🟠 В очереди<\/b> · <code>#/.test(textOf(card(myWait))) && textOf(card(myWait)).includes('Вы 3-й в листе ожидания'), textOf(card(myWait)));
    check('Ждёт оплату: «Оплатите заказ» и кнопка «Оплатить» первой',
        /Оплатите заказ/.test(textOf(card(unpaid))) && card(unpaid).payload.reply_markup.inline_keyboard[0][0].callback_data === `pay_${unpaid.id}`);
    check('Чек прислан: «художница проверяет оплату», без кнопки «Оплатить»',
        /проверяю оплату/.test(textOf(card(paidCheck))) && !kbOf(card(paidCheck)).includes('pay_'));
    check('Скетч отправлен: «Скетч ждёт вашего ответа»', /Скетч ждёт вашего ответа/.test(textOf(card(sketch))));
    check('Завершён без отзыва: просьба оценить + кнопка отзыва; ТЗ не в карточке, а по кнопке «Моё описание»',
        /Оцените работу/.test(textOf(card(done))) && kbOf(card(done)).includes(`review.html?orderId=${done.id}&lang=ru`) && !textOf(card(done)).includes('Очень длинное') && kbOf(card(done)).includes(`myo_d_${done.id}`), textOf(card(done)));
    check('Карточка: этапы, опции на языке клиента, кнопка назад',
        /Заявка ✓ › Оплата ✓ › <b>Скетч<\/b> › Покрас › Готово/.test(textOf(card(sketch))) && /Аватарка · Скетч · 1 персонаж/.test(textOf(card(sketch))) && kbOf(card(sketch)).includes('myo_list'), textOf(card(sketch)));
    calls.length = 0;
    await press(903, 'myo_h_0');
    check('История: завершённые заказы кнопками, назад к списку', [done, rated].every(o => kbOf(lastTo(903)).includes(`myo_${o.id}`)) && kbOf(lastTo(903)).includes('myo_list'));
    calls.length = 0;
    await press(904, `myo_${done.id}`);
    check('Чужой заказ кнопкой не открывается', !to(904, 'editMessageText').length && !to(904, 'sendMessage').length);
    check('Завершён с отзывом: без просьбы и кнопки', !/Оцените/.test(textOf(card(rated))) && !kbOf(card(rated)).includes('review.html'));

    // ---------- Кнопка «Очередь» ----------
    calls.length = 0;
    await text(904, '🚦 Очередь');
    let q = lastTo(904);
    check('«Очередь» при занятых местах: 0 из 1, в листе ожидания 3, подсказка про лист ожидания и кнопка формы',
        /Свободно мест: <b>0 из 1<\/b>/.test(textOf(q)) && /В листе ожидания: 3/.test(textOf(q)) && /Все места заняты/.test(textOf(q)) && kbOf(q).includes('index.html'), textOf(q));
    await setSetting('max_slots', 5);
    await text(908, '/queue', 'en');
    q = lastTo(908);
    check('/queue на английском при свободных местах', /Free slots: <b>.+ of 5<\/b>/.test(textOf(q)) && /You can order now/.test(textOf(q)), textOf(q));
    await setSetting('commissions_open', false);
    await text(904, '🚦 Очередь');
    check('Приём закрыт → «Приём заказов сейчас закрыт»', /закрыт/.test(textOf(lastTo(904))));
    await setSetting('commissions_open', true);
    // Слоты заняты: в работе и к оплате 4 заказа (busy, unpaid, paidCheck, sketch)
    await setSetting('max_slots', 4);

    // ---------- Место в листе ожидания ----------
    const fresh = await mk({ userId: 905, status: 'pending', createdAt: new Date() });
    const acc = await actions.acceptOrder(bot, fresh.id);
    check('Принят при занятых местах → клиенту «Вы 4-й в очереди», художнице — тоже место',
        acc.goesToWaitlist && /Вы <b>4-й<\/b> в очереди/.test(textOf(lastTo(905))) && /4-й/.test(acc.message), textOf(lastTo(905)));

    calls.length = 0;
    await Order.updateOne({ _id: busy._id }, { status: 'completed' });
    await notifyWaitlistMovement(bot);
    check('Слот освободился → первый идёт к оплате', (await Order.findById(w1.id)).status === 'awaiting_payment' && /Ваша очередь подошла/.test(textOf(lastTo(901))));
    check('Остальным в листе ожидания — новое место: 1-й, 2-й, 3-й',
        /теперь вы <b>1-й<\/b>/.test(textOf(lastTo(902))) && /теперь вы <b>2-й<\/b>/.test(textOf(lastTo(903))) && /теперь вы <b>3-й<\/b>/.test(textOf(lastTo(905))));
    calls.length = 0;
    await notifyWaitlistMovement(bot);
    check('Очередь не сдвинулась → никому не пишем', calls.length === 0);

    // ---------- Подпись к готовому арту ----------
    const art = await mk({ userId: 906, status: 'accepted' });
    await actions.completeOrder(bot, art.id, 'FILE_ART');
    check('Готовый арт: номер заказа и «отметьте @ronicab»',
        textOf(lastTo(906, 'sendPhoto')).includes(`#${art.id.slice(-6)}`) && textOf(lastTo(906, 'sendPhoto')).includes('отметьте @ronicab'), textOf(lastTo(906, 'sendPhoto')));
    await setSetting('art_credit', '');
    const art2 = await mk({ userId: 907, status: 'accepted' });
    await actions.completeOrder(bot, art2.id, 'FILE_ART');
    check('Пустая отметка в настройках → подпись без этой строки', !/отметьте/.test(textOf(lastTo(907, 'sendPhoto'))) && /арт готов/.test(textOf(lastTo(907, 'sendPhoto'))));

    // ---------- Команды Telegram ----------
    calls.length = 0;
    await P('src/bot/commands').setupBotCommands(bot.telegram);
    const cmds = calls.filter(c => c.method === 'setMyCommands');
    const byLang = (code) => cmds.find(c => c.payload.language_code === code && !c.payload.scope);
    const adminCmds = cmds.find(c => c.payload.scope?.chat_id === ADMIN);
    check('Команды: по умолчанию английские, uk — украинские, ru и kk — русские',
        cmds.find(c => !c.payload.language_code && !c.payload.scope).payload.commands.some(c => c.description === 'My orders') &&
        byLang('uk').payload.commands.some(c => c.description === 'Мої замовлення') &&
        byLang('ru').payload.commands.some(c => c.description === 'Мои заказы') && byLang('kk').payload.commands.some(c => c.description === 'Мои заказы'));
    check('У художницы — плюс /admin, /open, /close', ['admin', 'open', 'close'].every(n => adminCmds.payload.commands.some(c => c.command === n)));
    const registered = ['menu', 'orders', 'queue', 'portfolio', 'help', 'socials', 'language', 'donate'];
    check('Все команды из списка бот обрабатывает', registered.every(n => byLang('ru').payload.commands.some(c => c.command === n)));

    // ---------- Утренняя сводка ----------
    await Order.deleteMany({});
    // Сводка опирается на часы Киева: «10:30 по Киеву» в любом часовом поясе сервера
    const at = (hour) => { const d = new Date(); for (let i = 0; i < 48 && kyivNow(d).hour !== hour; i++) d.setTime(d.getTime() + 3600e3); return d; };
    const morning = at(10);
    const day = kyivNow(morning).date;
    await mk({ userId: 910, username: '@new_one', status: 'pending', isUrgent: true });
    await mk({ userId: 911, username: '@paid_check', status: 'awaiting_payment', receiptSentAt: new Date() });
    await mk({ userId: 912, status: 'awaiting_payment' });
    await mk({ userId: 913, username: '@late', status: 'accepted', dueDate: new Date(morning.getTime() - 864e5) });
    await mk({ userId: 914, username: '@soon', status: 'accepted', dueDate: new Date(morning.getTime() + 864e5), sketchStatus: 'revision_requested' });
    await mk({ userId: 915, status: 'waitlist' });

    calls.length = 0;
    check('До 10:00 по Киеву сводка не приходит', !(await sendDailyDigest(bot, at(8))) && !to(ADMIN).length);
    check('В 10:00 — приходит', await sendDailyDigest(bot, morning));
    const digest = textOf(lastTo(ADMIN));
    check('Сводка: новые заявки (со срочной), чеки, просрочка, скоро срок, правки, итоги',
        /Новых заявок: <b>1<\/b> - #\w{6} @new_one 🚨/.test(digest) && /Чеков ждут проверки: <b>1<\/b> - #\w{6} @paid_check/.test(digest) &&
        /Срок прошёл: #\w{6} @late/.test(digest) && /Скоро срок: #\w{6} @soon/.test(digest) && /Ждут правок скетча: #\w{6} @soon/.test(digest) &&
        /В работе: 2 · 🟣 ждут оплату: 1 · 🟠 в листе ожидания: 1/.test(digest), digest);
    check('Сводка с кнопкой «Открыть админку»', kbOf(lastTo(ADMIN)).includes('admin.html'));
    check('Второй раз в тот же день — не приходит (и после перезапуска)', !(await sendDailyDigest(bot, new Date(morning.getTime() + 5 * 3600e3))) && to(ADMIN).length === 1 &&
        (await Settings.findOne({ key: 'last_digest_date' })).value === day);

    await Settings.deleteOne({ key: 'last_digest_date' });
    failAdmin = true;
    let threw = false;
    await sendDailyDigest(bot, morning).catch(() => { threw = true; });
    failAdmin = false;
    check('Не дошла → дата не запомнена, следующая проверка отправит', threw && (await Settings.findOne({ key: 'last_digest_date' }))?.value !== day && await sendDailyDigest(bot, morning));

    await Settings.deleteOne({ key: 'last_digest_date' });
    await setSetting('daily_digest', false);
    calls.length = 0;
    check('Выключена в настройках → не приходит', !(await sendDailyDigest(bot, morning)) && !to(ADMIN).length);
    await setSetting('daily_digest', true);
    await Order.deleteMany({});
    await mk({ userId: 916, status: 'completed' });
    check('Дел нет и в работе пусто → не приходит', !(await sendDailyDigest(bot, morning)) && !to(ADMIN).length);

    await mongoose.disconnect();
    await mongo.stop();
    finish();
})().catch(e => { console.error('FATAL', e); process.exit(1); });
