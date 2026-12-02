// Локализация и экранирование — общие для bot.js и server.js
const User = require('./models/User');
const ru = require('./locales/ru.json');
const en = require('./locales/en.json');

const CIS_LANGS = ['ru', 'uk', 'be', 'kk', 'uz'];

function detectLang(languageCode) {
    return CIS_LANGS.includes(languageCode) ? 'ru' : 'en';
}

// t(key, { name: 'Аня' }) — подставляет все вхождения {name}
function makeT(lang) {
    return (key, params = {}) => {
        let text = (lang === 'en' ? en : ru)[key] || ru[key] || key;
        for (const [k, v] of Object.entries(params)) text = text.replaceAll(`{${k}}`, String(v));
        return text;
    };
}

async function getUserLang(userId) {
    const user = await User.findOne({ userId });
    return user ? user.lang : 'ru';
}

async function getUserT(userId) {
    return makeT(await getUserLang(userId));
}

// Для всего пользовательского текста, который уходит в сообщения с parse_mode: 'HTML'
function escapeHtml(str) {
    return String(str ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
}

module.exports = { ru, en, detectLang, makeT, getUserLang, getUserT, escapeHtml };
