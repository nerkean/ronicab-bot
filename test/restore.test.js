// Полный цикл: данные → buildBackupData → JSON-файл → restore-backup.js в другую базу → сравнение
const path = require('path');
const fs = require('fs');
const { execFile } = require('child_process');
const { MongoMemoryServer } = require('mongodb-memory-server');

const { ROOT } = require('./helpers');
const P = (m) => require(path.join(ROOT, m));
const os = require('os');
const DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'roni-restore-'));
let pass = 0, fail = 0;
const check = (n, c, x = '') => { c ? pass++ : fail++; console.log(`${c ? '✅' : '❌'} ${n}${!c && x ? '\n     → ' + x : ''}`); };
// Скрипт запускаем асинхронно: execFileSync блокировал бы этот процесс, а он же читает логи mongod
// из mongodb-memory-server — буфер вывода переполнялся, mongod замирал, и тест висел по таймауту.
const run = (args) => new Promise((resolve) => {
    const child = execFile('node', [path.join(ROOT, 'scripts/restore-backup.js'), ...args], { cwd: DIR, encoding: 'utf8' },
        (err, stdout, stderr) => resolve({ code: err ? err.code : 0, out: (stdout || '') + (stderr || '') }));
    child.stdin.end();
});

(async () => {
    const mongo = await MongoMemoryServer.create();
    const mongoose = require(path.join(ROOT, 'node_modules/mongoose'));
    await mongoose.connect(mongo.getUri('source'));
    const Order = P('src/models/Order'), User = P('src/models/User'), Settings = P('src/models/Settings'), BannedUser = P('src/models/BannedUser');
    const { getPriceConfig, updatePriceConfig } = P('src/services/priceService');

    // Исходные данные
    await Order.create({ userId: 1, username: '@a', format: 'Avatar', status: 'completed', priceUah: 100, rating: 5, reviewText: 'супер', tipAmount: 50, paymentDeadline: new Date('2026-11-01T10:00:00Z'), imageBase64: 'data:image/png;base64,AAAA' });
    await Order.create({ userId: 2, username: '@b', format: 'Full body', status: 'waitlist', priceUah: 300, isUrgent: true, referenceFileId: 'FILE' });
    await BannedUser.create({ userId: 3 });
    await User.create({ userId: 1, lang: 'en' });
    await Settings.create({ key: 'max_slots', value: 5 });
    await Settings.create({ key: 'payment_card', value: '4441 0000' });
    await getPriceConfig(); await updatePriceConfig({ 'formats.avatar': 123 });

    const { buildBackupData } = P('src/services/backupService');
    const file = path.join(DIR, 'test-backup.json');
    fs.writeFileSync(file, JSON.stringify(await buildBackupData(), null, 2));
    const original = await Order.find().select('-imageBase64').sort({ userId: 1 }).lean();
    await mongoose.disconnect();

    fs.writeFileSync(path.join(DIR, '.env.target'), `MONGO_URI=${mongo.getUri('restored')}\n`);

    let r = await run([file, '--dry-run']);
    check('--dry-run: файл проходит проверку, база не нужна', r.code === 0 && /Заказы: 2/.test(r.out) && /Пользователи \(языки\): 1/.test(r.out), r.out);

    r = await run([file, '--env', '.env.target']);
    check('Восстановление в пустую базу', r.code === 0 && /количество документов совпадает/.test(r.out), r.out);

    await mongoose.connect(mongo.getUri('restored'));
    const restored = await Order.find().sort({ userId: 1 }).lean();
    check('Заказы восстановлены один в один (поля, _id, даты как Date)',
        JSON.stringify(restored) === JSON.stringify(original) && restored[0].paymentDeadline instanceof Date,
        JSON.stringify(restored[0]).slice(0, 200));
    check('Языки пользователей восстановлены', (await User.findOne({ userId: 1 })).lang === 'en');
    check('Настройки и бан восстановлены', (await Settings.findOne({ key: 'payment_card' })).value === '4441 0000' && await BannedUser.exists({ userId: 3 }));
    check('Прайс восстановлен', (await getPriceConfig()).formats.avatar === 123);
    await mongoose.disconnect();

    r = await run([file, '--env', '.env.target']);
    check('Повторно в непустую базу без --wipe — отказ, данные не тронуты', r.code === 1 && /База не пустая/.test(r.out), r.out);

    r = await run([file, '--env', '.env.target', '--wipe']);
    check('--wipe без терминала и без --yes — отказ', r.code === 1 && /нужен флаг --yes/.test(r.out), r.out);

    r = await run([file, '--env', '.env.target', '--wipe', '--yes']);
    check('--wipe --yes заменяет данные и сверяет количество', r.code === 0 && /совпадает/.test(r.out), r.out);

    // Старый формат бэкапа (только orders и bans)
    const old = path.join(DIR, 'old-backup.json');
    fs.writeFileSync(old, JSON.stringify({ orders: [{ _id: '65a000000000000000000009', userId: 9, status: 'completed' }], bans: [] }));
    fs.writeFileSync(path.join(DIR, '.env.target2'), `MONGO_URI=${mongo.getUri('restored_old')}\n`);
    r = await run([old, '--env', '.env.target2']);
    check('Старый формат бэкапа (без users/settings) тоже восстанавливается', r.code === 0, r.out);

    const broken = path.join(DIR, 'broken-backup.json');
    fs.writeFileSync(broken, JSON.stringify({ orders: [{ userId: 'не число' }], bans: [] }));
    r = await run([broken, '--dry-run']);
    check('Битые данные ловятся проверкой схемы', r.code === 1 && /не проходят проверку схемы/.test(r.out), r.out);

    await mongo.stop();
    fs.rmSync(DIR, { recursive: true, force: true });
    console.log(`\n${pass} passed, ${fail} failed`);
    process.exit(fail ? 1 : 0);
})().catch(e => { console.error('FATAL', e); process.exit(2); });
