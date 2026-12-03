#!/usr/bin/env node
// Восстановление базы из JSON-бэкапа, который бот присылает в BACKUP_CHANNEL_ID.
//
//   node scripts/restore-backup.js <файл.json> [--env .env.dev] [--dry-run] [--wipe] [--yes]
//
//   --env FILE   откуда взять MONGO_URI (по умолчанию .env). Для проверки бэкапа используй .env.dev.
//   --dry-run    только прочитать и проверить файл, в базу ничего не писать
//   --wipe       очистить коллекции перед восстановлением (иначе база должна быть пустой)
//   --yes        не спрашивать подтверждение для --wipe (для запуска без терминала)
//
// Регулярная проверка бэкапов: раз в месяц скачай свежий файл из канала и восстанови его в dev-базу:
//   node scripts/restore-backup.js backup.json --env .env.dev --wipe
// Скрипт в конце сам сверяет количество документов.

const fs = require('fs');
const path = require('path');
const readline = require('readline');
const dotenv = require('dotenv');
const mongoose = require('mongoose');

const ROOT = path.join(__dirname, '..');
const Order = require(path.join(ROOT, 'src/models/Order'));
const BannedUser = require(path.join(ROOT, 'src/models/BannedUser'));
const User = require(path.join(ROOT, 'src/models/User'));
const Settings = require(path.join(ROOT, 'src/models/Settings'));
const PriceConfig = require(path.join(ROOT, 'src/models/PriceConfig'));

// Ключ в файле бэкапа → модель. Старые бэкапы (до версии 2) содержат только orders и bans.
const COLLECTIONS = [
    { key: 'orders', model: Order, title: 'Заказы' },
    { key: 'bans', model: BannedUser, title: 'Баны' },
    { key: 'users', model: User, title: 'Пользователи (языки)' },
    { key: 'settings', model: Settings, title: 'Настройки' },
    { key: 'priceConfig', model: PriceConfig, title: 'Прайс' }
];

function parseArgs(argv) {
    const args = { file: null, env: '.env', dryRun: false, wipe: false, yes: false };
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        if (a === '--env') args.env = argv[++i];
        else if (a === '--dry-run') args.dryRun = true;
        else if (a === '--wipe') args.wipe = true;
        else if (a === '--yes') args.yes = true;
        else if (a.startsWith('--')) throw new Error(`Неизвестный флаг ${a}`);
        else args.file = a;
    }
    if (!args.file) throw new Error('Укажи файл бэкапа: node scripts/restore-backup.js backup.json');
    return args;
}

// Хост и имя базы без логина/пароля — чтобы было видно, КУДА пишем
function describeTarget(uri) {
    try {
        const u = new URL(uri);
        return `${u.host}${u.pathname && u.pathname !== '/' ? u.pathname : ''}`;
    } catch {
        return '(не удалось разобрать MONGO_URI)';
    }
}

function ask(question) {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    return new Promise(resolve => rl.question(question, answer => { rl.close(); resolve(answer.trim()); }));
}

async function main() {
    const args = parseArgs(process.argv.slice(2));

    // --- 1. Читаем и проверяем файл ---
    const backup = JSON.parse(fs.readFileSync(args.file, 'utf8'));
    console.log(`📦 Бэкап: ${args.file}` + (backup.createdAt ? ` (создан ${backup.createdAt})` : ' (старый формат, без даты)'));

    let invalid = 0;
    for (const { key, model, title } of COLLECTIONS) {
        const docs = backup[key] || [];
        for (const doc of docs) {
            const err = new model(doc).validateSync();
            if (err) { invalid++; console.error(`   ❌ ${title}, ${doc._id}: ${err.message}`); }
        }
        console.log(`   ${title}: ${docs.length}${backup[key] ? '' : ' (нет в файле)'}`);
    }
    if (invalid) throw new Error(`${invalid} документ(ов) не проходят проверку схемы — восстановление остановлено`);
    if (!backup.orders) throw new Error('В файле нет заказов (orders) — это точно бэкап бота?');

    if (args.dryRun) {
        console.log('✅ Файл читается и проходит проверку схемы (--dry-run, база не тронута)');
        return;
    }

    // --- 2. Подключаемся к целевой базе ---
    const envPath = path.resolve(args.env);
    if (!fs.existsSync(envPath)) throw new Error(`Нет файла ${args.env}`);
    const env = dotenv.parse(fs.readFileSync(envPath));
    if (!env.MONGO_URI) throw new Error(`В ${args.env} нет MONGO_URI`);

    await mongoose.connect(env.MONGO_URI);
    const dbName = mongoose.connection.db.databaseName;
    console.log(`\n🎯 Целевая база: ${describeTarget(env.MONGO_URI)} → «${dbName}» (из ${args.env})`);

    const existing = {};
    for (const { key, model } of COLLECTIONS) existing[key] = await model.countDocuments();
    const notEmpty = COLLECTIONS.filter(c => existing[c.key] > 0);

    if (notEmpty.length && !args.wipe) {
        throw new Error('База не пустая (' + notEmpty.map(c => `${c.title}: ${existing[c.key]}`).join(', ') + ').\n' +
            '   Чтобы заменить данные, добавь --wipe. Для проверки бэкапа восстанавливай в dev-базу: --env .env.dev');
    }

    if (args.wipe && notEmpty.length) {
        console.log('⚠️  Будут УДАЛЕНЫ текущие данные: ' + notEmpty.map(c => `${c.title}: ${existing[c.key]}`).join(', '));
        if (!args.yes) {
            if (!process.stdin.isTTY) throw new Error('Для --wipe без терминала нужен флаг --yes');
            const answer = await ask(`   Для подтверждения введи имя базы «${dbName}»: `);
            if (answer !== dbName) throw new Error('Имя базы не совпало — ничего не изменено');
        }
        for (const { model } of COLLECTIONS) await model.deleteMany({});
    }

    // --- 3. Восстанавливаем ---
    for (const { key, model, title } of COLLECTIONS) {
        const docs = backup[key] || [];
        if (docs.length) await model.insertMany(docs, { ordered: true });
        console.log(`   ✅ ${title}: восстановлено ${docs.length}`);
    }

    // --- 4. Сверяем ---
    let mismatches = 0;
    for (const { key, model, title } of COLLECTIONS) {
        const expected = (backup[key] || []).length;
        const actual = await model.countDocuments();
        if (actual !== expected) { mismatches++; console.error(`   ❌ ${title}: в базе ${actual}, в бэкапе ${expected}`); }
    }
    if (mismatches) throw new Error('Количество документов не совпало с бэкапом');
    console.log('\n✅ Восстановление завершено, количество документов совпадает с бэкапом');
}

main()
    .catch(err => { console.error('\n❌ ' + err.message); process.exitCode = 1; })
    .finally(() => mongoose.disconnect());
