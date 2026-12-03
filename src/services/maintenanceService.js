// Плановая уборка данных (раз в сутки).
const Order = require('../models/Order');
const { reportError } = require('./alertService');

const RUN_INTERVAL_MS = 24 * 60 * 60 * 1000;
const REFERENCE_RETENTION_DAYS = 90;
// Заказы, по которым работа ещё идёт: их референсы не трогаем
const OPEN_STATUSES = ['pending', 'waitlist', 'awaiting_payment', 'accepted'];

// Старые заказы хранили референс картинкой прямо в базе (imageBase64).
// У закрытых заказов старше 90 дней эту копию удаляем: она больше не нужна и это личные данные клиента.
async function purgeOldReferences() {
    const cutoff = new Date(Date.now() - REFERENCE_RETENTION_DAYS * 24 * 60 * 60 * 1000);
    const result = await Order.updateMany(
        { imageBase64: { $exists: true, $ne: null }, status: { $nin: OPEN_STATUSES }, createdAt: { $lt: cutoff } },
        { $unset: { imageBase64: 1 } }
    );
    if (result.modifiedCount) console.log(`🧹 Удалены старые референсы из базы: ${result.modifiedCount}`);
    return result.modifiedCount;
}

function startMaintenanceJobs() {
    const run = () => purgeOldReferences().catch(e => reportError('maintenance/purgeOldReferences', e));
    run();
    return setInterval(run, RUN_INTERVAL_MS);
}

module.exports = { purgeOldReferences, startMaintenanceJobs, REFERENCE_RETENTION_DAYS };
