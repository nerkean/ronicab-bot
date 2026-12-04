// Водяной знак на скетче: полупрозрачный ник художницы по диагонали, плиткой по всей картинке —
// чтобы скетч не использовали как готовую работу без оплаты. Шрифт встроен в jimp (только латиница),
// поэтому от шрифтов на сервере ничего не зависит.
const { createJimp } = require('@jimp/core');
const { defaultFormats, defaultPlugins, loadFont, measureText, measureTextHeight } = require('jimp');
const { SANS_32_BLACK, SANS_64_BLACK } = require('jimp/fonts');

// Стандартный jimp не читает WebP, а скетч из админки часто приходит в WebP (форма принимает JPEG, PNG, WebP).
// Подключаем WebP-декодер (WASM). Пакет только в формате ES-модуля, поэтому import(), а не require; один раз
let jimpPromise = null;
function getJimp() {
    if (!jimpPromise) {
        jimpPromise = import('@jimp/wasm-webp')
            .then(({ default: webp }) => createJimp({ formats: [...defaultFormats, webp], plugins: defaultPlugins }))
            .catch((e) => { jimpPromise = null; throw e; });
    }
    return jimpPromise;
}

const OPACITY = 0.22;
const ANGLE = 30;

// Шрифт jimp знает только ASCII: остальное выкидываем. Пустая строка — знак не ставим
function watermarkText(raw) {
    return String(raw || '').replace(/[^\x20-\x7E]/g, '').trim().slice(0, 32);
}

async function addWatermark(buffer, rawText) {
    const text = watermarkText(rawText);
    if (!text) return buffer;
    const Jimp = await getJimp();
    const img = await Jimp.read(buffer);
    const font = await loadFont(Math.max(img.width, img.height) >= 1200 ? SANS_64_BLACK : SANS_32_BLACK);

    const width = measureText(font, text);
    const height = measureTextHeight(font, text, width + 10);
    const layer = new Jimp({ width: width + 20, height: height + 20, color: 0x00000000 });
    layer.print({ font, x: 10, y: 10, text });
    layer.rotate(ANGLE);
    layer.opacity(OPACITY);

    const stepX = layer.width + Math.round(width * 0.6);
    const stepY = layer.height + Math.round(height * 0.8);
    let row = 0;
    for (let y = -Math.round(layer.height / 2); y < img.height; y += stepY, row++) {
        const shift = row % 2 ? Math.round(stepX / 2) : 0; // шахматный порядок — знак не обрезать одной полосой
        for (let x = -Math.round(layer.width / 2) - shift; x < img.width; x += stepX) img.composite(layer, x, y);
    }
    return img.getBuffer('image/jpeg', { quality: 90 });
}

module.exports = { addWatermark, watermarkText };
