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
- **Безопасность (обязательно для новых хендлеров):**
  - Админская callback-кнопка — только через `adminOnly(handler)` (bot.js). Кнопке самой по себе доверять нельзя: callback_data подделывается.
  - Клиентская кнопка с orderId — заказ берём через `findOwnOrder(ctx, id, [статусы])`, а не `Order.findById`.
  - Регэкспы `bot.action` заякорены: `/^prefix_(.+)$/`.
  - Смена статуса, которая не должна сработать дважды (оплата, отзыв), — атомарно через `findOneAndUpdate({ _id, status: ожидаемый }, ...)`.
  - Пользовательский текст в HTML-сообщениях Telegram — через `escapeHtml` (server.js), в admin.html — через `esc()` перед `innerHTML`.
  - Значения формы заказа валидируются белым списком в `priceService.js` (`FORMAT_KEYS` и т.д.). Новую опцию в форме добавляй и туда.
  - Stars: `pre_checkout_query` проверяет владельца, статус и сумму заказа до списания.
  - Не-await'енные промисы (`ctx.answerCbQuery()`) страхует `process.on('unhandledRejection')` в index.js, но в новом коде лучше `await` или `.catch()`.

## Текущее состояние (на 2026-12-02)
- `4b0b487` — закоммичена вся прошлая работа (мультивалюта, PriceConfig, оплата Stars, бэкап в Telegram, редизайн Mini App, `/post_rules`).
- Следующий коммит — исправление уязвимостей из аудита: `adminOnly` на админских кнопках, проверка владельца заказа, XSS в админке, `bot.catch` + `unhandledRejection`, `auth_date` и constant-time сравнение initData, валидация заказа, отзыва и чаевых, проверка суммы в `pre_checkout_query`, атомарные смены статусов, корректное сопоставление значений формы с `PriceConfig` (раньше сервер всегда считал «Full body + скетч»).
- Старые бэкапы с данными клиентов (`backups/*.json`) остаются в **git-истории**. Если репозиторий станет публичным, их нужно вычистить (git filter-repo).

## Известные проблемы (backlog, по приоритету)
Найдены при аудите 2026-12-02. Исправленное удаляй.

### Важно
1. **Цены на клиенте захардкожены** (`data-price` в index.html, `1.5`, курсы `41.5` / `0.85`, а на сервере `0.90`). Сервер считает правильно, но показанная клиенту цена может разойтись с `PriceConfig` (особенно в Stars). Нужен эндпоинт, отдающий `PriceConfig` в форму, и UI в админке для прайса и курсов.
2. Заказ в статусе `awaiting_payment` без оплаты занимает слот бесконечно, таймаута нет.
3. Референс хранится base64 прямо в `Order`. Dashboard отдаёт 50 заказов вместе с картинками, бэкап раздувается, а у документов в Telegram лимит 50 МБ.
4. Markdown parse_mode используется вместе с пользовательским текстом (description, username с `_`) в `editMessageSafe`, списке заказов и некоторых сообщениях. Отсюда ошибки «can't parse entities». Лучше перевести всё на HTML + escapeHtml. Админское уведомление о новом заказе идёт без parse_mode, поэтому `**` видны буквально.
5. Если уведомление админу не ушло, заказ уже сохранён как `pending`, и клиент не может создать новый.
6. `accept_` считает слоты не атомарно: при параллельных нажатиях лимит можно превысить (админ один, риск низкий).
7. Способ оплаты UAH/USDT хранится только в сессии и не пишется в `Order.paymentMethod` (для Stars пишется).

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
