// Список команд в Telegram (подсказка при вводе «/»): клиентам — на их языке, художнице — плюс админские.
// Кнопку меню слева от поля ввода не трогаем: она настроена в @BotFather и открывает форму заказа.
const { RU_SPEAKING, makeT } = require('../i18n');

const CLIENT_COMMANDS = ['menu', 'orders', 'price', 'queue', 'portfolio', 'help', 'socials', 'language', 'donate'];

const ADMIN_COMMANDS = [
    { command: 'admin', description: 'Админка: заказы, статистика, настройки' },
    { command: 'open', description: 'Открыть приём заказов' },
    { command: 'close', description: 'Закрыть приём заказов' },
    { command: 'endchat', description: 'Закончить диалог с клиентом' },
    { command: 'post_rules', description: 'Опубликовать пост с правилами' }
];

function clientCommands(lang) {
    const t = makeT(lang);
    return CLIENT_COMMANDS.map(command => ({ command, description: t(`cmd_${command}`) }));
}

async function setupBotCommands(telegram) {
    // Та же логика, что у языка бота: по умолчанию английский, uk — украинский, остальные СНГ — русский
    await telegram.setMyCommands(clientCommands('en'));
    await telegram.setMyCommands(clientCommands('uk'), { language_code: 'uk' });
    for (const code of RU_SPEAKING) {
        await telegram.setMyCommands(clientCommands('ru'), { language_code: code });
    }
    if (process.env.ADMIN_ID) {
        await telegram.setMyCommands([...ADMIN_COMMANDS, ...clientCommands('ru')], { scope: { type: 'chat', chat_id: Number(process.env.ADMIN_ID) } });
    }
}

module.exports = { setupBotCommands, CLIENT_COMMANDS, ADMIN_COMMANDS };
