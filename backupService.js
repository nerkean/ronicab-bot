const Order = require('./models/Order');
const BannedUser = require('./models/BannedUser');
const Settings = require('./models/Settings');
const PriceConfig = require('./models/PriceConfig');

async function runBackup(bot) {
    try {
        const dateStr = new Date().toISOString().split('T')[0];
        
        // Собираем все данные в один объект. Картинки (устаревшее imageBase64) не включаем:
        // они раздувают файл, а у документов в Telegram лимит 50 МБ.
        const backupData = JSON.stringify({
            orders: await Order.find().select('-imageBase64').lean(),
            bans: await BannedUser.find().lean(),
            settings: await Settings.find().lean(),
            priceConfig: await PriceConfig.find().lean()
        }, null, 2);

        // Превращаем текст в буфер для отправки файлом (без сохранения на диск)
        const buffer = Buffer.from(backupData, 'utf-8');

        // Отправляем файл прямо в секретный канал
        await bot.telegram.sendDocument(process.env.BACKUP_CHANNEL_ID, {
            source: buffer,
            filename: `roni_database_backup_${dateStr}.json`
        }, {
            caption: `📦 Авто-бекап базы данных за ${dateStr}`
        });

        console.log(`✅ Облачный бекап успешно отправлен в Telegram (${dateStr})`);
    } catch (error) {
        console.error('❌ Ошибка при создании облачного бекапа:', error.message);
    }
}

function startAutoBackups(bot) {
    runBackup(bot); // Делаем бэкап при старте сервера
    setInterval(() => runBackup(bot), 24 * 60 * 60 * 1000); // И затем раз в сутки
}

module.exports = { startAutoBackups };