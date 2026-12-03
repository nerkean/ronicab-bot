const mongoose = require('mongoose');

const priceConfigSchema = new mongoose.Schema({
    // Форматы арта (в гривнах)
    formats: {
        avatar: { type: Number, default: 100 },
        halfBody: { type: Number, default: 150 },
        fullBody: { type: Number, default: 250 }
    },
    // Уровни проработки / покраса (надбавка)
    colorLevels: {
        sketch: { type: Number, default: 0 },
        flatColors: { type: Number, default: 50 },
        fullRender: { type: Number, default: 150 }
    },
    // Множители за количество персонажей
    charactersMultiplier: {
        1: { type: Number, default: 1.0 },
        2: { type: Number, default: 1.9 },
        3: { type: Number, default: 2.9 }
    },
    // Фоны
    backgrounds: {
        none: { type: Number, default: 0 },
        simple: { type: Number, default: 50 },
        complex: { type: Number, default: 120 }
    },
    // Коэффициенты и наценки
    urgentMultiplier: { type: Number, default: 1.5 }, // +50% за срочность
    
    // Курсы валют для конвертации (обновляются админом)
    rates: {
        uahToUsdt: { type: Number, default: 41.5 }, // Курс UAH к USDT
        starToUah: { type: Number, default: 0.90 }  // Эквивалент 1 звезды в UAH
    },

    updatedAt: { type: Date, default: Date.now }
});

module.exports = mongoose.model('PriceConfig', priceConfigSchema);