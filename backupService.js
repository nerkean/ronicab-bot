const Order = require('./models/Order');
const BannedUser = require('./models/BannedUser');

async function runBackup(bot) {
    try {
        const dateStr = new Date().toISOString().split('T')[0];
        
        // Собираем все данные в один красивый объект
        const backupData = JSON.stringify({
            orders: await Order.find(),
            bans: await BannedUser.find()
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