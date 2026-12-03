const PriceConfig = require('../models/PriceConfig');

// Значения, которые присылает форма (public/index.html, data-value) → ключи в PriceConfig.
// Всё, чего нет в этих словарях, считается невалидным вводом.
const FORMAT_KEYS = { 'Full body': 'fullBody', 'Half body': 'halfBody', 'Avatar': 'avatar' };
const COLOR_KEYS = { 'Sketch': 'sketch', 'Flat Colors': 'flatColors', 'Full Render': 'fullRender' };
const CHARACTER_KEYS = { '1': '1', '2': '2', '3': '3' };
const BACKGROUND_KEYS = { 'None': 'none', 'Simple': 'simple', 'Complex': 'complex' };

// Допустимые диапазоны при редактировании прайса из админки
const LIMITS = {
    price: { min: 0, max: 100000, int: true },
    multiplier: { min: 1, max: 10, int: false },
    urgent: { min: 1, max: 5, int: false },
    rate: { min: 0.01, max: 10000, int: false }
};

// Схема редактируемых полей: путь в PriceConfig → тип ограничения
const EDITABLE_FIELDS = {
    'formats.avatar': 'price', 'formats.halfBody': 'price', 'formats.fullBody': 'price',
    'colorLevels.sketch': 'price', 'colorLevels.flatColors': 'price', 'colorLevels.fullRender': 'price',
    'charactersMultiplier.1': 'multiplier', 'charactersMultiplier.2': 'multiplier', 'charactersMultiplier.3': 'multiplier',
    'backgrounds.none': 'price', 'backgrounds.simple': 'price', 'backgrounds.complex': 'price',
    'urgentMultiplier': 'urgent',
    'rates.uahToUsdt': 'rate', 'rates.starToUah': 'rate'
};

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

function mapByFormValue(keysMap, section) {
    const out = {};
    for (const [formValue, key] of Object.entries(keysMap)) out[formValue] = section[key];
    return out;
}

// Прайс в терминах значений формы — для Mini App (index.html) и подписей в боте
async function getPublicPrices() {
    const c = await getPriceConfig();
    return {
        formats: mapByFormValue(FORMAT_KEYS, c.formats),
        colors: mapByFormValue(COLOR_KEYS, c.colorLevels),
        characters: mapByFormValue(CHARACTER_KEYS, c.charactersMultiplier),
        backgrounds: mapByFormValue(BACKGROUND_KEYS, c.backgrounds),
        urgentMultiplier: c.urgentMultiplier,
        rates: { uahToUsdt: c.rates.uahToUsdt, starToUah: c.rates.starToUah }
    };
}

// Прайс как есть (ключи PriceConfig) — для админки
async function getEditablePrices() {
    const c = await getPriceConfig();
    const out = {};
    for (const path of Object.keys(EDITABLE_FIELDS)) out[path] = c.get(path);
    return out;
}

// updates: { 'formats.avatar': 120, 'rates.starToUah': 0.9, ... } → $set для Mongo. Бросает Error при невалидном вводе.
function normalizePriceUpdates(updates) {
    const $set = {};
    for (const [path, raw] of Object.entries(updates || {})) {
        const kind = EDITABLE_FIELDS[path];
        if (!kind) throw new Error(`Неизвестное поле прайса: ${path}`);
        const { min, max, int } = LIMITS[kind];
        const n = Number(raw);
        if (!Number.isFinite(n) || n < min || n > max || (int && !Number.isInteger(n))) {
            throw new Error(`${path}: нужно ${int ? 'целое ' : ''}число от ${min} до ${max}`);
        }
        $set[path] = n;
    }
    return $set;
}

// Всё или ничего: сначала проверка всех полей, потом одна запись
async function updatePriceConfig(updates) {
    const $set = normalizePriceUpdates(updates);
    const config = await getPriceConfig();
    $set.updatedAt = new Date();
    await PriceConfig.updateOne({ _id: config._id }, { $set });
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

    // Расчет базовой цены в UAH (та же формула продублирована в public/index.html → calculatePrice)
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

module.exports = {
    getPriceConfig, getPublicPrices, getEditablePrices, normalizePriceUpdates, updatePriceConfig,
    calculateOrderPrice, isValidOrderOptions
};
