// Общее для тестов. Каждый *.test.js — отдельный сценарный скрипт: печатает ✅/❌ по каждой проверке
// и завершается с кодом 1, если что-то упало. `node --test` запускает их отдельными процессами
// (у бота и mongoose глобальное состояние, поэтому изоляция по процессам важна).
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ROOT = path.join(__dirname, '..');

function createChecker() {
    const state = { pass: 0, fail: 0 };
    const check = (name, cond, extra = '') => {
        cond ? state.pass++ : state.fail++;
        console.log(`${cond ? '✅' : '❌'} ${name}${!cond && extra ? '\n     → ' + extra : ''}`);
    };
    const finish = () => {
        console.log(`\n${state.pass} passed, ${state.fail} failed`);
        process.exit(state.fail ? 1 : 0);
    };
    return { check, finish, state };
}

// Подписанный initData Telegram Mini App для тестового BOT_TOKEN
function initData(user, botToken = process.env.BOT_TOKEN) {
    const p = new URLSearchParams();
    p.set('auth_date', String(Math.floor(Date.now() / 1000)));
    p.set('user', JSON.stringify(user));
    const dcs = [...p.keys()].sort().map(k => `${k}=${p.get(k)}`).join('\n');
    const secret = crypto.createHmac('sha256', 'WebAppData').update(botToken).digest();
    p.set('hash', crypto.createHmac('sha256', secret).update(dcs).digest('hex'));
    return p.toString();
}

// Хэш, с которым Telegram открывает Mini App: telegram-web-app.js читает из него initData
function tgHash(user) {
    return '#tgWebAppData=' + encodeURIComponent(initData(user)) +
        '&tgWebAppVersion=8.0&tgWebAppPlatform=tdesktop&tgWebAppThemeParams=%7B%7D';
}

// Chrome/Chromium для браузерных проверок. CHROME_PATH перекрывает поиск.
// Нет браузера — браузерные проверки пропускаются (с пометкой), а не падают.
function findChrome() {
    const candidates = [
        process.env.CHROME_PATH,
        'C:/Program Files/Google/Chrome/Application/chrome.exe',
        'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
        '/usr/bin/google-chrome',
        '/usr/bin/google-chrome-stable',
        '/usr/bin/chromium',
        '/usr/bin/chromium-browser',
        '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
    ].filter(Boolean);
    return candidates.find(p => fs.existsSync(p)) || null;
}

async function launchBrowser() {
    const executablePath = findChrome();
    if (!executablePath) {
        console.log('⏭  Chrome не найден — браузерные проверки пропущены (укажи CHROME_PATH)');
        return null;
    }
    const puppeteer = require('puppeteer-core');
    return puppeteer.launch({ executablePath, headless: true, args: ['--no-sandbox'] });
}

module.exports = { ROOT, createChecker, initData, tgHash, findChrome, launchBrowser };
