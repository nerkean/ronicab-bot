// Автокурс USDT: курс продажи доллара из публичного API Монобанка (USDT ≈ USD).
// Включается настройкой auto_usdt_rate. Курс звёзд остаётся ручным: у Telegram нет API для него.
const axios = require('axios');
const PriceConfig = require('../models/PriceConfig');
const { getPriceConfig } = require('./priceService');
const { getSetting } = require('./settingsService');
const { reportError } = require('./alertService');

const MONOBANK_URL = 'https://api.monobank.ua/bank/currency';
const UPDATE_INTERVAL_MS = 6 * 60 * 60 * 1000; // Монобанк обновляет курсы редко и ограничивает частоту запросов
const USD = 840;
const UAH = 980;
// Защита от мусора в ответе: курс вне этого диапазона не применяем
const SANE_RANGE = { min: 10, max: 500 };

async function fetchUsdRate() {
    const { data } = await axios.get(MONOBANK_URL, { timeout: 10000 });
    const pair = Array.isArray(data) && data.find(r => r.currencyCodeA === USD && r.currencyCodeB === UAH);
    const rate = pair && (pair.rateSell || pair.rateCross);
    if (typeof rate !== 'number' || rate < SANE_RANGE.min || rate > SANE_RANGE.max) {
        throw new Error(`Монобанк вернул неожиданный курс USD: ${JSON.stringify(pair)}`);
    }
    return Math.round(rate * 100) / 100;
}

// Обновляет rates.uahToUsdt, если автокурс включён. Возвращает новый курс или null.
async function updateUsdtRate({ force = false } = {}) {
    if (!force && !(await getSetting('auto_usdt_rate'))) return null;
    const rate = await fetchUsdRate();
    await getPriceConfig(); // создаёт документ прайса, если его ещё нет
    await PriceConfig.updateOne({}, { $set: { 'rates.uahToUsdt': rate, updatedAt: new Date() } });
    console.log(`💱 Курс USDT обновлён по Монобанку: ${rate} UAH`);
    return rate;
}

function startRatesJob() {
    const run = () => updateUsdtRate().catch(e => reportError('Автокурс USDT', e));
    run();
    return setInterval(run, UPDATE_INTERVAL_MS);
}

module.exports = { fetchUsdRate, updateUsdtRate, startRatesJob };
