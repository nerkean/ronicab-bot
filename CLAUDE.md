# Roni — Telegram-бот для продажи коммишек (артов на заказ)

Бот для художницы: клиенты оформляют заказ через Telegram Mini App, админ (художница) принимает и отклоняет заказы в чате с ботом, получает оплату (карта UAH / USDT / Telegram Stars) и отдаёт готовый арт. После этого клиент оставляет отзыв и чаевые.
Язык кода и комментариев — русский. Интерфейс двуязычный (ru/en).

## Стек и запуск
- Node.js (CommonJS), **Telegraf 4.16**, **Express 5**, **Mongoose 9** (MongoDB), multer, axios, helmet, express-rate-limit.
- `npm run dev` (nodemon) / `npm start` / `npm run prod` (pm2, имя `roni-bot`).
- Порт **3000** задан в коде жёстко (`index.js`).
- Если задан `WEBHOOK_DOMAIN`, бот работает через webhook, иначе через long polling.
- Тестов, линтера и сборки нет. Фронтенд — статические HTML с inline-JS, без бандлера.

## Переменные окружения (.env, в .gitignore)
`BOT_TOKEN`, `MONGO_URI`, `ADMIN_ID` (один админ, сравнивается как строка), `REVIEWS_CHANNEL_ID`, `BACKUP_CHANNEL_ID`, `WEBAPP_URL` (база для Mini App ссылок), `SIGHTENGINE_USER`/`SIGHTENGINE_SECRET` (NSFW-фильтр референсов), `WEBHOOK_DOMAIN`.

## Структура
| Файл | Что делает |
|---|---|
| `index.js` | Точка входа: подключение к Mongo, запуск сервера, webhook/polling, автобэкапы |
| `bot.js` | Вся логика бота: антиспам-middleware, i18n (`ctx.t`), сцены (оплата чеком, свои чаевые, загрузка готового арта), меню, админские callback-кнопки, Stars-платежи |
| `server.js` | Express API для Mini App: `/api/order` (multer + Sightengine), `/api/review`, `/api/tip-invoice`, `/api/admin/*` (dashboard, statistics, delete, toggle-ban, broadcast, settings) |
| `priceService.js` | Серверный расчёт цены по `PriceConfig` (UAH → USDT/Stars) |
| `backupService.js` | Раз в сутки и при старте отправляет JSON-дамп заказов и банов документом в `BACKUP_CHANNEL_ID` |
| `models/` | `Order`, `User` (язык), `BannedUser`, `Settings` (key/value, сейчас только `max_slots`), `Session` (хранилище сессий Telegraf), `PriceConfig` (прайс, один документ) |
| `locales/ru.json`, `en.json` | Тексты бота и Mini App (ключи совпадают). Плейсхолдеры `{name}` |
| `public/index.html` | Mini App: форма заказа |
| `public/review.html` | Mini App: отзыв + чаевые Stars (`?orderId=&lang=`) |
| `public/admin.html` | Mini App: админка (заказы, статистика на Chart.js, ЧС, рассылка, слоты) |

## Жизненный цикл заказа (`Order.status`)
`pending` → (админ: accept) → `awaiting_payment`, или `waitlist`, если занято `max_slots` слотов (срочные заказы обходят лимит)
→ клиент выбирает способ оплаты: UAH/USDT (скрин чека → админ подтверждает) или Stars (автоматически)
→ `accepted` (в работе) → админ жмёт «Арт готов», загружает фото → `completed` → клиенту уходит кнопка review.html.
Также бывают статусы `declined` и `cancelled_by_client`. Слоты занимают статусы `accepted` и `awaiting_payment`.
При `completed` или отмене заказа из waitlist вызывается `notifyWaitlistMovement()`: следующий заказ из очереди переходит в `awaiting_payment`.

Авторизация Mini App: `verifyTelegramWebAppData(initData)` (HMAC от BOT_TOKEN), для админских эндпоинтов дополнительно `user.id === ADMIN_ID` (`checkAdmin`).

## Конвенции
- Тексты для клиента берутся из `locales/*.json` через `ctx.t()` / `getUserT(userId)`. Сообщения админу захардкожены на русском.
- Новый ключ локали добавляй **в оба** файла.
- Callback data: `<action>_<orderId>` (`accept_`, `decline_`, `ban_<userId>_<orderId>`, `method_uah_`, `confirm_payment_`, `finish_` …). Регэкспы в `bot.action` не заякорены, поэтому следи, чтобы новые префиксы не пересекались со старыми.
- `getUserT` и функция перевода продублированы в `bot.js` и `server.js`.

## Текущее состояние (на 2026-12-02)
Последний коммит `f7e7336 Обнова #1`. В рабочей копии большой **незакоммиченный** блок изменений:
мультивалютные цены (priceUah/Usdt/Stars, выбор способа оплаты, оплата Stars), `PriceConfig` + `priceService.js` (новые, untracked),
поля characters/background/isUrgent, бэкап в Telegram вместо файлов, редизайн всех трёх Mini App, `/post_rules`, deep-links `?start=portfolio|socials`.
Папка `backups/` удалена из рабочей копии, но **старые бэкапы с данными клиентов остаются в git-истории**.

## Известные проблемы (backlog, по приоритету)
Найдены при полном аудите 2026-12-02. Исправленное вычёркивай или удаляй.

### Критично
1. **Цены на сервере считаются неправильно.** Форма шлёт `"Full body"`, `"Half body"`, `"Avatar"`, `"Flat Colors"`, `"Full Render"`, `"None"`, `"Simple"`, а ключи в `PriceConfig`: `fullBody`, `halfBody`, `avatar`, `flatColors`, `fullRender`, `none`, `simple`. Из-за fallback в `priceService.js` любой заказ стоит `fullBody + sketch`, фон = 0. Пример: клиент видит 350 ₴, а в базу пишется 250 ₴.
2. **Цены на клиенте захардкожены** (`data-price` в index.html, `1.5`, курсы `41.5` / `0.85`, а на сервере `0.90`). Нужен эндпоинт, который отдаёт `PriceConfig` в форму. В админке нет UI для редактирования прайса и курсов.
3. **Админские callback-кнопки не проверяют `ADMIN_ID`** (`accept_`, `decline_`, `ban_`, `confirm_payment_`, `reject_payment_`, `finish_`). Модифицированный клиент может отправить произвольный callback_data и, например, подтвердить свою оплату.
4. **Stored XSS в admin.html.** `username`, `description`, `reviewText`, `format` вставляются через `innerHTML` без экранирования. Через описание заказа можно выполнить JS в админке и украсть её `initData`.
5. **Нет `bot.catch()`.** Необработанная ошибка в хендлере (например, в `ban_`, `confirm_payment_`, `method_*` при `order === null`) может уронить polling или процесс.

### Важно
6. `/api/review` не проверяет, что заказ принадлежит пользователю и что он `completed`. `rating` не валидируется (при rating > 5 `'🌑'.repeat(<0)` бросает исключение). `text` и `username` вставляются в HTML-сообщение без экранирования.
7. `method_*`, `client_cancel_`, `pay_` не проверяют, что заказ принадлежит `ctx.from.id`. `successful_payment` (payorder) не проверяет сумму и статус заказа. Чаевые перезаписывают `tipAmount`, а не прибавляются.
8. В `verifyTelegramWebAppData` нет проверки `auth_date`: перехваченный initData действует вечно. Сравнение не constant-time.
9. Заказ в статусе `awaiting_payment` без оплаты занимает слот бесконечно, таймаута нет.
10. Референс хранится base64 прямо в `Order`. Dashboard отдаёт 50 заказов вместе с картинками, бэкап раздувается, а у документов в Telegram лимит 50 МБ.
11. Входные данные `/api/order` не валидируются: enum'ы, длина `description`, `/api/tip-invoice` amount.
12. Markdown parse_mode используется вместе с пользовательским текстом (description, username с `_`). Отсюда ошибки «can't parse entities» в `editMessageSafe` и в списке заказов. Админское уведомление о новом заказе отправляется вообще без parse_mode, поэтому `**` видны буквально.
13. Если уведомление админу не ушло, заказ уже сохранён как `pending`, и клиент не может создать новый.
14. Кнопки `confirm_payment_` и `reject_payment_` не вызывают `answerCbQuery`, поэтому крутится спиннер.

### Заглушки, которые нужно заменить перед продом
- Номер карты `5375 0000…` и USDT-кошелёк `TXXX…` в `locales/*.json`.
- Соцсети (`t.me/ArtChannel`, `instagram.com/ArtistGram`), портфолио (`placehold.co`), баннер с unsplash в `bot.js`.
- `/post_rules` шлёт в `@fdsfeqeqwdxzc`, ссылка `https://t.me/отзыв`. Цены в подписях портфолио захардкожены.

### Мелочи / техдолг
- `form-data` используется, но не указан в `package.json` (подтягивается транзитивно через axios).
- В Telegraf 4.16 `bot.launch()` резолвится только при остановке бота, поэтому лог «Бот успешно запущен» не печатается. `setWebhook` не await/catch.
- N+1 запросы при сборке списка банов в dashboard. Сессии пишутся в Mongo на каждый апдейт.
- Забаненный пользователь может пользоваться ботом, бан проверяется только в `/api/order`.
- `t()` заменяет только первое вхождение плейсхолдера.

## Сильные стороны (не ломать)
- Проверка подписи initData на всех API, rate limit на заказы и отзывы, helmet, лимит и фильтр MIME в multer.
- NSFW-фильтр референсов (Sightengine), антиспам-middleware в боте.
- Персистентные сессии в Mongo, поэтому сцены переживают рестарт.
- Продуманный UX: очередь с автопродвижением, срочные заказы, три способа оплаты, Stars без провайдера, отзывы в канал, чаевые, i18n с автоопределением языка, тёмная тема и haptics в Mini App, клиентское сжатие картинок до 1000px.
- Ежедневный офсайт-бэкап в Telegram-канал.
