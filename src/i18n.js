// Локализация и экранирование — общие для bot.js и server.js
const User = require('./models/User');

// Порядок важен: так языки идут в меню выбора
const LANGS = ['ru', 'uk', 'en'];
const DEFAULT_LANG = 'ru';
const LOCALES = Object.fromEntries(LANGS.map(lang => [lang, require(`../locales/${lang}.json`)]));
const LANG_NAMES = { ru: '🇷🇺 Русский', uk: '🇺🇦 Українська', en: '🇬🇧 English' };

// Остальные языки СНГ чаще всего понимают русский
const RU_SPEAKING = ['ru', 'be', 'kk', 'uz', 'ky', 'tg', 'hy', 'az'];

function detectLang(languageCode) {
    const code = String(languageCode || '').toLowerCase().split('-')[0];
    if (code === 'uk') return 'uk';
    if (RU_SPEAKING.includes(code)) return 'ru';
    return 'en';
}

// Неизвестное/устаревшее значение из базы или URL → язык по умолчанию
function normalizeLang(lang) {
    return LANGS.includes(lang) ? lang : DEFAULT_LANG;
}

// t(key, { name: 'Аня' }) — подставляет все вхождения {name}.
// Нет ключа в выбранном языке → берём русский, нет и там → сам ключ.
function makeT(lang) {
    const dict = LOCALES[normalizeLang(lang)];
    return (key, params = {}) => {
        let text = dict[key] || LOCALES[DEFAULT_LANG][key] || key;
        for (const [k, v] of Object.entries(params)) text = text.replaceAll(`{${k}}`, String(v));
        return text;
    };
}

// Текст ключа на всех языках — для bot.hears по кнопкам главного меню
function allTranslations(key) {
    return LANGS.map(lang => LOCALES[lang][key]).filter(Boolean);
}

async function getUserLang(userId) {
    const user = await User.findOne({ userId });
    return normalizeLang(user && user.lang);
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

module.exports = {
    LANGS, LANG_NAMES, LOCALES, RU_SPEAKING,
    detectLang, normalizeLang, makeT, allTranslations, getUserLang, getUserT, escapeHtml
};
