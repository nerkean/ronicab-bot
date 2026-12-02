const PriceConfig = require('./models/PriceConfig');

// Значения, которые присылает форма (public/index.html, data-value) → ключи в PriceConfig.
// Всё, чего нет в этих словарях, считается невалидным вводом.
const FORMAT_KEYS = { 'Full body': 'fullBody', 'Half body': 'halfBody', 'Avatar': 'avatar' };
const COLOR_KEYS = { 'Sketch': 'sketch', 'Flat Colors': 'flatColors', 'Full Render': 'fullRender' };
const CHARACTER_KEYS = { '1': '1', '2': '2', '3': '3' };
const BACKGROUND_KEYS = { 'None': 'none', 'Simple': 'simple', 'Complex': 'complex' };

function isValidOrderOptions({ format, color, characters, background }) {
    return Object.hasOwn(FORMAT_KEYS, format)
        && Object.hasOwn(COLOR_KEYS, color)
        && Object.hasOwn(CHARACTER_KEYS, characters)
        && Object.hasOwn(BACKGROUND_KEYS, background);
}

// Получение или инициализация дефолтного прайса
async function getPriceConfig() {
    let config = await PriceConfig.findOne();
    if (!config) {
        config = new PriceConfig();
        await config.save();
    }
    return config;
}

// Расчет стоимости заказа во всех валютах. Опции должны пройти isValidOrderOptions.
async function calculateOrderPrice({ format, color, characters, background, isUrgent }) {
    if (!isValidOrderOptions({ format, color, characters, background })) {
        throw new Error('Невалидные параметры заказа');
    }
    const config = await getPriceConfig();

    const formatPrice = config.formats[FORMAT_KEYS[format]];
    const colorPrice = config.colorLevels[COLOR_KEYS[color]];
    const charMult = config.charactersMultiplier[CHARACTER_KEYS[characters]];
    const bgPrice = config.backgrounds[BACKGROUND_KEYS[background]];

    // Расчет базовой цены в UAH
    const basePrice = Math.round((formatPrice + colorPrice) * charMult) + bgPrice;
    const finalUah = isUrgent ? Math.round(basePrice * config.urgentMultiplier) : basePrice;

    // Конвертация в другие платежные методы
    const finalUsdt = parseFloat((finalUah / config.rates.uahToUsdt).toFixed(2));
    const finalStars = Math.ceil(finalUah / config.rates.starToUah);

    return {
        uah: finalUah,
        usdt: finalUsdt,
        stars: finalStars
    };
}

module.exports = { getPriceConfig, calculateOrderPrice, isValidOrderOptions };
