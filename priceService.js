const PriceConfig = require('./models/PriceConfig');

// Получение или инициализация дефолтного прайса
async function getPriceConfig() {
    let config = await PriceConfig.findOne();
    if (!config) {
        config = new PriceConfig();
        await config.save();
    }
    return config;
}

// Расчет стоимости заказа во всех валютах
async function calculateOrderPrice({ format, color, characters, background, isUrgent }) {
    const config = await getPriceConfig();

    const formatPrice = config.formats[format] || config.formats.fullBody;
    const colorPrice = config.colorLevels[color] || config.colorLevels.sketch;
    const charMult = config.charactersMultiplier[characters] || 1.0;
    const bgPrice = config.backgrounds[background] || 0;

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

module.exports = { getPriceConfig, calculateOrderPrice };