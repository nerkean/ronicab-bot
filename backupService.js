const Order = require('./models/Order');
const BannedUser = require('./models/BannedUser');
const Settings = require('./models/Settings');
const PriceConfig = require('./models/PriceConfig');
const User = require('./models/User');

const BACKUP_INTERVAL_MS = 24 * 60 * 60 * 1000;   // как часто делать бэкап
const CHECK_INTERVAL_MS = 60 * 60 * 1000;         // как часто проверять, не пора ли
const LAST_BACKUP_KEY = 'last_backup_at';         // служебный ключ в Settings (не показывается в админке)

const BACKUP_FORMAT_VERSION = 2;

let backupInProgress = false;

// Содержимое бэкапа. Формат читает scripts/restore-backup.js — меняя его, обнови и скрипт.
// Картинки (устаревшее imageBase64) не включаем: они раздувают файл, а у документов в Telegram лимит 50 МБ.
// Сессии не включаем: это временное состояние диалогов.
async function buildBackupData() {
    return {
        version: BACKUP_FORMAT_VERSION,
        createdAt: new Date(),
        orders: await Order.find().select('-imageBase64').lean(),
        bans: await BannedUser.find().lean(),
        users: await User.find().lean(),
        settings: await Settings.find().lean(),
        priceConfig: await PriceConfig.find().lean()
    };
}

// Возвращает true, если бэкап ушёл в канал
async function runBackup(bot) {
    try {
        const dateStr = new Date().toISOString().split('T')[0];
        const backupData = JSON.stringify(await buildBackupData(), null, 2);

        // Отправляем файл прямо в секретный канал (без сохранения на диск)
        await bot.telegram.sendDocument(process.env.BACKUP_CHANNEL_ID, {
            source: Buffer.from(backupData, 'utf-8'),
            filename: `roni_database_backup_${dateStr}.json`
        }, {
            caption: `📦 Авто-бекап базы данных за ${dateStr}`
        });

        console.log(`✅ Облачный бекап успешно отправлен в Telegram (${dateStr})`);
        return true;
    } catch (error) {
        console.error('❌ Ошибка при создании облачного бекапа:', error.message);
        return false;
    }
}

// Делает бэкап, только если с прошлого успешного прошло больше суток.
// Время последнего бэкапа хранится в базе, поэтому перезапуски бота (деплой, nodemon, падения под pm2)
// не плодят лишних бэкапов, и при этом раз в сутки он гарантированно уходит.
async function backupIfDue(bot) {
    if (backupInProgress) return;
    backupInProgress = true;
    try {
        const last = await Settings.findOne({ key: LAST_BACKUP_KEY }).lean();
        const lastTime = last ? new Date(last.value).getTime() : 0;
        if (Date.now() - lastTime < BACKUP_INTERVAL_MS) return;

        // Неудачный бэкап время не обновляет — повторим на следующей проверке через час
        if (await runBackup(bot)) {
            await Settings.findOneAndUpdate({ key: LAST_BACKUP_KEY }, { value: new Date() }, { upsert: true });
        }
    } catch (error) {
        console.error('❌ Ошибка планировщика бекапов:', error.message);
    } finally {
        backupInProgress = false;
    }
}

function startAutoBackups(bot) {
    if (!process.env.BACKUP_CHANNEL_ID) {
        console.log('ℹ️ BACKUP_CHANNEL_ID не задан — автобэкапы выключены');
        return;
    }
    backupIfDue(bot);
    setInterval(() => backupIfDue(bot), CHECK_INTERVAL_MS);
}

module.exports = { startAutoBackups, backupIfDue, buildBackupData };
