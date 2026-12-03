const path = require('path');
const { MongoMemoryServer } = require('mongodb-memory-server');
const { ROOT } = require('./helpers');
const P = (m) => require(path.join(ROOT, m));

let pass = 0, fail = 0;
const check = (n, c, x = '') => { c ? pass++ : fail++; console.log(`${c ? '✅' : '❌'} ${n}${!c && x ? ' → ' + x : ''}`); };

(async () => {
    const mongo = await MongoMemoryServer.create();
    const mongoose = require(path.join(ROOT, 'node_modules/mongoose'));
    await mongoose.connect(mongo.getUri());
    const Settings = P('src/models/Settings');
    const { backupIfDue, startAutoBackups } = P('src/services/backupService');

    let sent = 0, failSend = false;
    const bot = { telegram: { sendDocument: async () => { if (failSend) throw new Error('Telegram down'); sent++; } } };
    process.env.BACKUP_CHANNEL_ID = '-1001';

    await backupIfDue(bot);
    check('Первый запуск на пустой базе: бэкап отправлен', sent === 1);

    await backupIfDue(bot); await backupIfDue(bot);
    check('Повторные «перезапуски» в течение суток: новых бэкапов нет', sent === 1, `sent=${sent}`);

    await Settings.updateOne({ key: 'last_backup_at' }, { value: new Date(Date.now() - 25 * 3600e3) });
    await backupIfDue(bot);
    check('Прошло больше суток: бэкап отправлен', sent === 2);

    await Settings.updateOne({ key: 'last_backup_at' }, { value: new Date(Date.now() - 25 * 3600e3) });
    failSend = true; await backupIfDue(bot); failSend = false;
    const last = await Settings.findOne({ key: 'last_backup_at' });
    check('Неудачная отправка не обновляет время (повторим через час)', Date.now() - new Date(last.value).getTime() > 24 * 3600e3);
    await backupIfDue(bot);
    check('Следующая проверка после сбоя отправляет бэкап', sent === 3);

    await Settings.updateOne({ key: 'last_backup_at' }, { value: new Date(Date.now() - 25 * 3600e3) });
    await Promise.all([backupIfDue(bot), backupIfDue(bot), backupIfDue(bot)]);
    check('Параллельные проверки не дают дублей', sent === 4, `sent=${sent}`);

    const { getSettings } = P('src/services/settingsService');
    check('Служебный ключ не светится в настройках админки', !('last_backup_at' in await getSettings()));

    delete process.env.BACKUP_CHANNEL_ID;
    await Settings.deleteMany({});
    startAutoBackups(bot);
    await new Promise(r => setTimeout(r, 300));
    check('Без BACKUP_CHANNEL_ID бэкапы не запускаются', sent === 4);

    await mongoose.disconnect(); await mongo.stop();
    console.log(`\n${pass} passed, ${fail} failed`);
    process.exit(fail ? 1 : 0);
})().catch(e => { console.error('FATAL', e); process.exit(2); });
