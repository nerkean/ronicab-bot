// Переписка клиент ↔ художница через бота и этап скетча с правками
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
let nextMessageId = 1000;
const { Telegram } = require(path.join(ROOT, 'node_modules/telegraf'));
Telegram.prototype.callApi = async function (method, payload = {}) {
    calls.push({ method, payload });
    if (payload.chat_id === 7777) throw new Error('Forbidden: bot was blocked by the user');
    if (['sendMessage', 'sendPhoto', 'copyMessage'].includes(method)) return { message_id: ++nextMessageId };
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
    const User = P('src/models/User');
    const Settings = P('src/models/Settings');
    const bot = P('src/bot');
    bot.botInfo = { id: 999, is_bot: true, username: 'test_bot', first_name: 'T' };
    // Водяной знак проверяется в second-wave.test.js; здесь без него, чтобы скетч по file_id не качался из Telegram
    await Settings.create({ key: 'sketch_watermark', value: '' });

    let uid = 1;
    const handle = (update) => { clockOffset += 4000; return bot.handleUpdate({ update_id: uid++, ...update }); };
    const from = (id) => ({ id, is_bot: false, first_name: 'U' + id, language_code: 'ru' });
    const msg = (fromId, fields) => handle({ message: { message_id: uid, date: 0, chat: { id: fromId, type: 'private' }, from: from(fromId), ...fields } });
    const text = (fromId, t, extra = {}) => msg(fromId, { text: t, ...extra,
        ...(t.startsWith('/') ? { entities: [{ type: 'bot_command', offset: 0, length: t.split(' ')[0].length }] } : {}) });
    const photo = (fromId, caption) => msg(fromId, { photo: [{ file_id: 'small' }, { file_id: 'PHOTO_' + fromId }], ...(caption ? { caption } : {}) });
    const cb = (fromId, data) => handle({ callback_query: { id: 'cq' + uid, from: from(fromId), chat_instance: '1', data,
        message: { message_id: 1, date: 0, chat: { id: fromId, type: 'private' }, text: 'old' } } });

    const mk = (o) => Order.create({ username: '@client', format: 'Avatar', color: 'Sketch', priceUah: 300, ...o });

    // ---------- Подтверждение оплаты открывает переписку ----------
    const o1 = await mk({ userId: 201, status: 'awaiting_payment', receiptSentAt: new Date() });
    await cb(ADMIN, `confirm_payment_${o1.id}`);
    const work = to(ADMIN, 'sendMessage').find(c => /Арт в работе/.test(c.payload.text));
    check('После оплаты художнице «Арт в работе» с кнопкой «Открыть в админке» на этот заказ',
        work && kbOf(work).includes(`admin.html?order=${o1.id}`) && kbOf(work).includes('web_app'), kbOf(work));
    check('Клиенту сказано, что общение идёт в боте', /пишите сюда/.test(textOf(lastTo(201))));
    check('У клиента открыт диалог по этому заказу', (await User.findOne({ userId: 201 })).chatOrderId === o1.id);

    // ---------- Клиент → художница ----------
    calls.length = 0;
    await text(201, 'Привет! Можно <b>синие</b> глаза?');
    const toAdmin = lastTo(ADMIN, 'sendMessage');
    check('Сообщение клиента пришло художнице с номером заказа и ником',
        /#[0-9a-f]{6}<\/b> · @client/.test(textOf(toAdmin)) && textOf(toAdmin).includes('Можно &lt;b&gt;синие&lt;/b&gt; глаза?'), textOf(toAdmin));
    check('Под ним кнопка «Ответить»', kbOf(toAdmin).includes(`chat_reply_${o1.id}`));
    check('Клиенту поставлена реакция «доставлено»', calls.some(c => c.method === 'setMessageReaction' && c.payload.chat_id === 201));

    // ---------- Художница отвечает свайпом ----------
    calls.length = 0;
    await text(ADMIN, 'Конечно, сделаю <i>синие</i>', { reply_to_message: { message_id: nextMessageId, date: 0, chat: { id: ADMIN, type: 'private' }, text: 'x' } });
    const toClient = lastTo(201, 'sendMessage');
    check('Ответ свайпом дошёл клиенту с заголовком «Ответ по заказу», текст экранирован',
        /Ответ по заказу #/.test(textOf(toClient)) && textOf(toClient).includes('&lt;i&gt;синие&lt;/i&gt;'), textOf(toClient));
    check('Аккаунт художницы не раскрывается (нет forwardMessage)', !calls.some(c => c.method === 'forwardMessage'));

    // ---------- Фото и длинный текст ----------
    calls.length = 0;
    await photo(201, 'вот референс глаз');
    const copied = lastTo(ADMIN, 'copyMessage');
    check('Фото клиента копируется художнице с заголовком в подписи',
        copied && copied.payload.from_chat_id === 201 && /@client/.test(copied.payload.caption) && copied.payload.caption.includes('вот референс глаз'), JSON.stringify(copied?.payload));

    calls.length = 0;
    await text(201, 'а'.repeat(4090));
    check('Длинный текст: заголовок отдельно, сам текст копией (лимит 4096)',
        to(ADMIN, 'sendMessage').length === 1 && to(ADMIN, 'copyMessage').length === 1);

    // ---------- Художница пишет через «Написать клиенту» ----------
    const o2 = await mk({ userId: 202, username: '@second', status: 'pending' });
    await cb(ADMIN, `chat_reply_${o2.id}`);
    calls.length = 0;
    await text(ADMIN, 'Вопрос по вашей заявке');
    check('Режим «Написать клиенту»: сообщение без свайпа ушло выбранному клиенту',
        /Вопрос по вашей заявке/.test(textOf(lastTo(202))) && !to(201).length);
    check('У клиента открыт диалог по этому заказу, чтобы ответ вернулся туда же', (await User.findOne({ userId: 202 })).chatOrderId === o2.id);
    await text(ADMIN, '/endchat');
    calls.length = 0;
    await text(ADMIN, 'просто текст');
    check('После /endchat сообщение без свайпа никуда не уходит, художнице подсказка',
        !to(202).length && /ответьте свайпом/.test(textOf(lastTo(ADMIN))));

    // ---------- Несколько заказов / нет заказов ----------
    await mk({ userId: 203, status: 'pending' });
    await mk({ userId: 203, status: 'accepted' });
    calls.length = 0;
    await text(203, 'по какому заказу?');
    const choose = lastTo(203);
    check('Два активных заказа без выбранного диалога — бот просит выбрать заказ',
        /несколько активных заказов/.test(textOf(choose)) && (kbOf(choose).match(/chat_open_/g) || []).length === 2 && !to(ADMIN).length, kbOf(choose));

    calls.length = 0;
    await text(204, 'привет');
    check('Без активных заказов — подсказка, художнице ничего не уходит', /когда у вас есть активный заказ/.test(textOf(lastTo(204))) && !to(ADMIN).length);

    await mk({ userId: 204, status: 'completed' });
    calls.length = 0;
    await text(204, 'ещё вопрос');
    check('Завершённый заказ — переписка закрыта', /когда у вас есть активный заказ/.test(textOf(lastTo(204))) && !to(ADMIN).length);

    // ---------- Безопасность ----------
    calls.length = 0;
    await cb(205, `chat_open_${o1.id}`);
    check('Чужой заказ: chat_open_ отказ', (await User.findOne({ userId: 205 }))?.chatOrderId == null &&
        calls.some(c => c.method === 'answerCallbackQuery' && c.payload.show_alert));
    await cb(205, `chat_reply_${o1.id}`);
    check('chat_reply_ не от админа — отказ', (await User.findOne({ userId: 205 }))?.chatOrderId == null);
    await cb(205, `sketch_upload_${o1.id}`);
    check('sketch_upload_ не от админа — отказ', !to(205).some(c => /Отправьте скетч/.test(textOf(c))));

    // Сообщение в сцене оплаты (ждём фото чека) не уходит в переписку
    const o3 = await mk({ userId: 206, status: 'awaiting_payment' });
    await Settings.create({ key: 'payment_card', value: '4441' });
    await cb(206, `method_uah_${o3.id}`);
    calls.length = 0;
    await text(206, 'а куда платить?');
    check('Текст во время ожидания чека не пересылается художнице', !to(ADMIN).length);

    // Закрытый заказ: художница отвечает свайпом на старое сообщение
    await text(202, 'ответ на вопрос');
    const linkO2 = await P('src/models/ChatMessage').findOne({ orderId: o2.id }).sort({ createdAt: -1 });
    await Order.updateOne({ _id: o2._id }, { status: 'declined' });
    calls.length = 0;
    await text(ADMIN, 'ещё что-то', { reply_to_message: { message_id: linkO2.adminMessageId, date: 0, chat: { id: ADMIN, type: 'private' }, text: 'x' } });
    check('Ответ по закрытому заказу не отправляется, художнице предупреждение',
        !to(202).length && /уже закрыт/.test(textOf(lastTo(ADMIN))), textOf(lastTo(ADMIN)));

    // Клиент заблокировал бота
    const blocked = await mk({ userId: 7777, status: 'accepted' });
    await cb(ADMIN, `chat_reply_${blocked.id}`);
    calls.length = 0;
    await text(ADMIN, 'вы тут?');
    check('Клиент заблокировал бота — художнице «Не доставлено», бот не падает', /Не доставлено/.test(textOf(lastTo(ADMIN))));
    await text(ADMIN, '/endchat');

    // ---------- Скетч ----------
    calls.length = 0;
    await cb(ADMIN, `sketch_upload_${o1.id}`);
    await photo(ADMIN);
    const sketchMsg = lastTo(201, 'sendPhoto');
    check('Скетч ушёл клиенту с кнопками и счётчиком «3 из 3»',
        sketchMsg && /Скетч к заказу/.test(textOf(sketchMsg)) && /осталось: 3 из 3/.test(textOf(sketchMsg)) &&
        kbOf(sketchMsg).includes(`sketch_ok_${o1.id}`) && kbOf(sketchMsg).includes(`sketch_fix_${o1.id}`), textOf(sketchMsg));
    check('Фото скетча не ушло в переписку как обычное сообщение', !to(201, 'copyMessage').length);
    check('Статус скетча: sent', (await Order.findById(o1.id)).sketchStatus === 'sent');

    calls.length = 0;
    await cb(201, `sketch_fix_${o1.id}`);
    let ord = await Order.findById(o1.id);
    check('«Нужны правки»: статус revision_requested, счётчик 1', ord.sketchStatus === 'revision_requested' && ord.sketchRevisions === 1);
    check('Художнице: «Правка 1 из 3 бесплатных»', /Правка 1 из 3 бесплатных/.test(textOf(lastTo(ADMIN))));
    check('Клиента просят описать правки', /Напишите, что поправить/.test(textOf(lastTo(201))));
    await cb(201, `sketch_fix_${o1.id}`);
    check('Повторное нажатие не списывает ещё одну правку', (await Order.findById(o1.id)).sketchRevisions === 1);
    await cb(201, `sketch_ok_${o1.id}`);
    check('Одобрить скетч, по которому уже просят правки, нельзя', (await Order.findById(o1.id)).sketchStatus === 'revision_requested');

    calls.length = 0;
    await text(201, 'Сделайте улыбку пошире');
    check('Описание правок пришло художнице с пометкой «✏️ Правки»', /✏️ Правки <b>#/.test(textOf(lastTo(ADMIN))));

    // Ещё три круга правок: 4-я уже платная
    for (let i = 2; i <= 4; i++) {
        await cb(ADMIN, `sketch_upload_${o1.id}`);
        await photo(ADMIN);
        await cb(201, `sketch_fix_${o1.id}`);
    }
    ord = await Order.findById(o1.id);
    check('После четырёх запросов счётчик 4', ord.sketchRevisions === 4, ord.sketchRevisions);
    check('4-я правка: художнице предупреждение о доплате', /Бесплатные правки исчерпаны: это 4-я/.test(textOf(to(ADMIN).filter(c => /Клиент просит правки/.test(textOf(c))).at(-1))));
    check('4-я правка: клиенту сказано, что бесплатные закончились', /Бесплатные правки закончились/.test(textOf(lastTo(201))));

    calls.length = 0;
    await cb(ADMIN, `sketch_upload_${o1.id}`);
    await photo(ADMIN);
    check('Новый скетч после исчерпания: «правки закончились»', /Бесплатные правки закончились/.test(textOf(lastTo(201, 'sendPhoto'))));
    await cb(201, `sketch_ok_${o1.id}`);
    check('Одобрение: статус approved, клиенту подтверждение, художнице уведомление',
        (await Order.findById(o1.id)).sketchStatus === 'approved' && /Скетч утверждён/.test(textOf(lastTo(201))) && /Скетч одобрен/.test(textOf(lastTo(ADMIN))));

    // «Мои заказы»: строка скетча и кнопка переписки
    calls.length = 0;
    await text(201, '📦 Мои заказы');
    await cb(201, `myo_${o1.id}`);
    const card = lastTo(201, 'editMessageText');
    check('«Мои заказы»: скетч утверждён - этап «Покрас», кнопка «Написать мне»',
        /Скетч ✓ › <b>Покрас<\/b>/.test(textOf(card)) && kbOf(card).includes(`chat_open_${o1.id}`), textOf(card));

    // Скетч чужого заказа клиент одобрить не может
    const o4 = await mk({ userId: 208, status: 'accepted', sketchStatus: 'sent' });
    await cb(209, `sketch_ok_${o4.id}`);
    check('Чужой скетч: sketch_ok_ не срабатывает', (await Order.findById(o4.id)).sketchStatus === 'sent');

    // ---------- Настройка числа правок ----------
    await Settings.create({ key: 'free_revisions', value: 1 });
    calls.length = 0;
    await text(210, '/help');
    await cb(210, 'faq_5');
    check('FAQ показывает число бесплатных правок из настроек', /Бесплатных правок: 1\./.test(textOf(lastTo(210, 'editMessageText'))), textOf(lastTo(210, 'editMessageText')));

    // После «Арт готов» переписка по заказу закрывается
    await cb(ADMIN, `finish_${o1.id}`);
    await photo(ADMIN);
    calls.length = 0;
    await text(201, 'спасибо!');
    check('После завершения заказа сообщения клиента художнице не уходят', !to(ADMIN).some(c => /спасибо/.test(textOf(c))));

    await mongoose.disconnect();
    await mongo.stop();
    finish();
})().catch(e => { console.error('FATAL', e); process.exit(2); });
