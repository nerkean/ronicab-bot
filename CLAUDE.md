# Roni — Telegram-бот для продажи коммишек (артов на заказ)

Бот для художницы: клиенты оформляют заказ через Telegram Mini App, админ (художница) принимает и отклоняет заказы в чате с ботом, получает оплату (карта UAH / USDT / Telegram Stars) и отдаёт готовый арт. После этого клиент оставляет отзыв и чаевые.
Язык кода и комментариев — русский. Интерфейс на трёх языках: ru, uk, en.

## Стек и запуск
- Node.js 24 (CommonJS), **Telegraf 4.16**, **Express 5**, **Mongoose 9** (MongoDB), multer, axios, form-data, helmet, express-rate-limit.
- `npm start` / `npm run prod` (pm2, имя `roni-bot`, **только один инстанс**: блокировка очереди живёт в памяти процесса) — боевой режим, `.env`.
- `npm run dev` — **dev-режим** (`nodemon index.js --dev`):
  - читает только `.env.dev` (шаблон — `.env.dev.example`); без него не стартует;
  - **отказывается запускаться**, если `BOT_TOKEN` или `MONGO_URI` совпадают с боевым `.env`. Причина: при старте polling Telegraf вызывает `deleteWebhook`, и боевой бот перестал бы получать апдейты;
  - всегда long polling (`WEBHOOK_DOMAIN` игнорируется), бэкапы выключены, если в `.env.dev` нет `BACKUP_CHANNEL_ID`;
  - Mini App в dev требует HTTPS-туннель на `localhost:PORT` (cloudflared/ngrok) в `WEBAPP_URL` и тестового бота с этим URL в @BotFather;
  - nodemon перезапускает при изменении `.js`/`.json` и игнорирует `public/` (`nodemon.json`), HTML подхватывается без рестарта.
- Порт: `PORT` из env, по умолчанию 3000.
- Если задан `WEBHOOK_DOMAIN` (и не dev), бот работает через webhook, иначе через long polling.
- `npm test` — тесты (см. «Как тестировать»), `npm run lint` — ESLint (`eslint.config.js`, только .js; `public/` не линтится). Сборки нет: фронтенд — статические HTML с inline-JS, без бандлера.
- Mongoose 9: в `findOneAndUpdate` используем `{ returnDocument: 'after' }`, а не устаревшее `{ new: true }`.

## Переменные окружения (.env, в .gitignore)
`BOT_TOKEN`, `MONGO_URI`, `ADMIN_ID` (один админ, сравнивается как строка), `REVIEWS_CHANNEL_ID`, `BACKUP_CHANNEL_ID`, `WEBAPP_URL` (база для ссылок Mini App), `SIGHTENGINE_USER`/`SIGHTENGINE_SECRET` (NSFW-фильтр референсов), `WEBHOOK_DOMAIN`, `PORT`, `STORAGE_CHANNEL_ID` (опционально: приватный канал для хранения референсов; без него — канал бэкапов, без обоих — тихо в чат художницы).
Всё, что художница должна менять сама (реквизиты, ссылки, прайс), лежит **не в env, а в базе**: см. «Настройки».

## Структура
Корень: `index.js` (точка входа, остаётся в корне ради `npm start`/pm2), `src/` (код: `bot/`, `server.js`, `services/`, `models/`, `i18n.js`), `locales/`, `public/`, `scripts/`, `test/`. Карта для человека — `README.md`. Тесты подключают модули через `P('src/...')`.

| Файл | Что делает |
|---|---|
| `index.js` | Точка входа: проверка env (`validateEnv` — без обязательных переменных не стартует), Mongo, сервер, webhook/polling, фоновые задачи, алерты, корректное завершение по SIGINT/SIGTERM (бот → HTTP → Mongo, через 10 с принудительно) |
| `src/services/alertService.js` | `reportError(where, err)`: лог + алерт художнице в Telegram (одинаковые — раз в 10 мин, всего ≤ 20/час). Подключён к `bot.catch`, `unhandledRejection`, бэкапам, фоновым задачам, потере связи с Mongo |
| `src/services/commissionsService.js` | Режим «коммишки закрыты»: `isCommissionsOpen`, подписка `User.notifyOnOpen`, `notifyOpenSubscribers` (атомарно снимает подписку — без дублей) |
| `src/services/deadlineService.js` | Сроки готовности: `dueDateFromNow` (`work_days`, конец дня), `formatDueDate` на языке клиента, раз в час напоминания художнице «скоро срок» (за сутки) и «срок прошёл» — по одному разу (`dueReminderSentAt`, `overdueNotifiedAt`) |
| `src/services/ratesService.js` | Автокурс USDT: при `auto_usdt_rate` раз в 6 ч курс продажи USD из `api.monobank.ua/bank/currency` → `PriceConfig.rates.uahToUsdt`. Курс вне 10–500 не применяется. Курс звёзд — только вручную |
| `src/services/analyticsService.js` | `computeMetrics` (средний чек, конверсия, доля просрочек/отмен/отказов, чаевые, средняя оценка) и `buildOrdersCsv` («;», BOM, защита от формул в Excel) |
| `src/services/maintenanceService.js` | Раз в сутки удаляет `imageBase64` у закрытых заказов старше 90 дней |
| `src/bot/` | Логика бота по модулям, каждый экспортирует `register(bot)`. `index.js` собирает их **в фиксированном порядке**: `middleware` (антиспам → язык → бан) → `scenes` (сцены + сессии в Mongo) → `menu` (/start, язык, FAQ, соцсети, портфолио, донаты, «Мои заказы») → `admin` (/admin, /post_rules, /open, /close) → `orders` (отмена, принять/отклонить/бан, подтверждение оплаты, готово, срок, возврат Stars) → `payments` (способы оплаты, Stars) → `account` (/delete_my_data) → `chat` (скетч, переписка) → `chat.registerRelay` (**последним**: ловит все необработанные сообщения) → `bot.catch`. Общие хелперы — `common.js` (`isAdmin`, `adminOnly`, `findOwnOrder`, `editMessageSafe`, `workKeyboard`, `getMainMenu`, `PORTFOLIO`) |
| `src/server.js` | Express API для Mini App: `/healthz` (200 / 503 без базы — для аптайм-монитора), `/api/prices` (+ `commissionsOpen`, `queue`: свободные места, `work_days`, лимит картинок), `/api/notify-open`, `/api/order`, `/api/review`, `/api/review/status` (+ номер заказа и `hasArt`) и `/api/review/art` (свой лимит, чтобы не съедать попытки отправки), `/api/tip-invoice`, `/api/admin/*` (управление заказом: `/api/admin/order` — один заказ, `/api/admin/order/action` — `accept`/`decline`/`confirm_payment`/`reject_payment`/`due_date`/`refund`/`chat`, `/api/admin/order/upload` — скетч или арт файлом (multer до `checkAdmin`), `/api/admin/order/file` — чек/скетч/арт картинкой (в т.ч. `/api/admin/export` — CSV всех заказов уходит художнице в чат документом) |
| `src/services/orderActionsService.js` | **Действия художницы над заказом** — общие для админки и старых кнопок в чате: `acceptOrder`, `declineOrder`, `banUser`, `confirmPayment`, `rejectPayment`, `sendSketch`, `completeOrder` (арт → клиенту, при ошибке доставки заказ возвращается в работу), `changeDueDate`, `refundStars`, `openAdminChat`. Возвращают `{ ok, order, message }` или `{ ok: false, error }`. Новое действие добавляй сюда, а не в обработчик |
| `src/services/adminNotifyService.js` | Уведомления художнице по заказу: `notifyAdminAboutOrderEvent` — коротко (заголовок, «@ник · опции», строки) + web_app-кнопка «📋 Открыть в админке» (`admin.html?order=<id>`). `storeImages` — референсы в `STORAGE_CHANNEL_ID` → file_id |
| `src/services/chatService.js` | Анонимная переписка клиент ↔ художница: `relayMessage` (copyMessage, не forward), связка «сообщение у художницы → заказ» (`ChatMessage`) для ответа свайпом, активный диалог (`User.chatOrderId`), `CHAT_STATUSES` |
| `src/services/queueService.js` | Очередь: слоты, `withQueueLock`, продвижение листа ожидания, таймаут неоплаченных, общая логика бана |
| `src/services/priceService.js` | Прайс: расчёт цены, белый список значений формы, отдача в форму, редактирование из админки |
| `src/services/settingsService.js` | Настройки key/value (`SETTINGS_SCHEMA`) с валидацией |
| `src/i18n.js` | `makeT`, `getUserT`, `escapeHtml`, определение языка — общие для бота и сервера |
| `src/services/backupService.js` | Раз в час проверяет, прошли ли сутки с последнего успешного бэкапа (`Settings.last_backup_at`, служебный ключ). Если прошли — отправляет JSON-дамп (заказы без картинок, баны, настройки, прайс) в `BACKUP_CHANNEL_ID`. Перезапуски не плодят дублей; неудачная отправка повторяется через час. Без `BACKUP_CHANNEL_ID` выключен. Формат (version 2): orders, bans, users, settings, priceConfig |
| `scripts/restore-backup.js` | Восстановление из JSON-бэкапа: `node scripts/restore-backup.js file.json [--env .env.dev] [--dry-run] [--wipe] [--yes]`. Проверяет схему, в непустую базу без `--wipe` не пишет, для `--wipe` просит ввести имя базы, в конце сверяет количество документов. Проверять бэкапы — восстановлением в dev-базу |
| `src/models/` | `Order`, `User` (язык), `BannedUser`, `Settings`, `Session` (сессии Telegraf), `PriceConfig` (один документ), `ChatMessage` (связки для ответов свайпом, TTL 90 дней) |
| `locales/ru.json`, `uk.json`, `en.json` | Тексты; **HTML-разметка** (`<b>`, `<code>`), плейсхолдеры `{name}` |
| `public/index.html` | Mini App: форма заказа. Дизайн «в стиле художницы»: палитра лаванда/розовый/мятный (тёмная тема — сливовая), заголовки Nunito, шапка с аватаркой и ником `ronicab` (картинки — её работы с i.ibb.co), лента портфолио с «от N ₴», цены на каждой опции (`renderOptionPrices`), иконки опций — крупные бледные «водяные знаки» на фоне карточек (у выбранной — градиент), у персонажей — человечки по количеству, плашка с итогом внизу (прячется, когда чек на экране). Цены и очередь — из `/api/prices` (без них экран ошибки с «Повторить», а не цены из разметки). Черновик (CloudStorage Telegram + localStorage, 30 дней), подсказки ТЗ и счётчик, до 3 референсов (сжатие до 1600px на телефоне), защита от двойной отправки, экран «Заявка отправлена» с номером, галерея портфолио со свайпом, системная «Назад» для модалок, полноэкранный режим на телефонах, вырезы экрана (`--tg-*-safe-area-inset-*`), радио-кнопки с клавиатурой, `prefers-reduced-motion` |
| `public/review.html` | Mini App: отзыв + чаевые Stars (`?orderId=&lang=`). Тот же дизайн, в шапке — готовый арт клиента (`/api/review/art`, только владельцу; нет арта — градиент с кубком). Живой предпросмотр поста в канале (повторяет текст из `/api/review` — меняешь пост, меняй и предпросмотр), подписи к оценке, экран «Спасибо», при открытии `/api/review/status` → экран «уже оставлен», защита от двойной отправки, ошибка счёта на чаевые не отправляет отзыв молча |
| `public/admin.html` | Mini App: админка (заказы, статистика на Chart.js, ЧС, рассылка, настройки). **Экран заказа** — блок «что сделать» по статусу (`workSection`): принять/отклонить, чек + «оплата пришла»/«отклонить чек», скетч и арт файлом с телефона, новый срок, написать клиенту (закрывает админку → чат), возврат звёзд. `?order=<id>` (ссылка из уведомления) сразу открывает заказ, даже не с первой страницы списка |

## Настройки (админка → вкладка «Настройки»)
- `Settings` (`settingsService.js`): `commissions_open` (bool), `max_slots`, `payment_timeout_hours`, `work_days`, `free_revisions`, `auto_usdt_rate` (bool), `payment_card`, `usdt_wallet`, `social_telegram`, `social_instagram`, `reviews_channel_url`, `rules_channel`, `banner_url`. Ссылки принимаются только с `https://`.
- `PriceConfig` (`priceService.js` → `EDITABLE_FIELDS`): цены форматов, покраса и фона, множители персонажей, срочности и курсы.
- Новая настройка: добавь ключ в `SETTINGS_SCHEMA` и поле в `SETTINGS_SECTIONS` в admin.html.
- Пустые реквизиты: соответствующий способ оплаты отвечает клиенту «реквизиты не указаны». Пустые соцсети: кнопки не показываются. Пустой `rules_channel`: `/post_rules` не публикует пост, а подсказывает, что заполнить.
- Картинки портфолио — константа `PORTFOLIO` в `src/bot/common.js`. Те же три ссылки продублированы в `index.html` (portfolio-slider, `data-color` — для подписи «от N ₴»; плюс аватарка и фон шапки).

## Уведомления художнице и управление заказом
- Всё управление заказом — **в админке** (экран заказа). В чат с ботом приходят только короткие уведомления с кнопкой «📋 Открыть в админке»: новый заказ, чек прислан (`receiptFileId`), оплачено звёздами, арт в работе, скетч одобрен / правки (+ «↩️ Ответить»), скоро срок / срок прошёл, заказ из очереди к оплате, не оплачен и снят, клиент отменил.
- Переписка с клиентом остаётся в чате (как раньше). Чаевые, донаты, удаление данных, алерты об ошибках — обычные сообщения.
- Старые сообщения с кнопками (`accept_`, `confirm_payment_`, `finish_` и т.д.) продолжают работать: обработчики в `src/bot/orders.js` вызывают тот же `orderActionsService`.

## Жизненный цикл заказа (`Order.status`)
`pending` → (админ: accept) → `awaiting_payment` (+ `paymentDeadline`) или `waitlist`, если слоты заняты (срочные обходят лимит)
→ клиент платит: UAH/USDT (скрин чека → `receiptSentAt`, `paymentMethod` → админ подтверждает) или Stars (автоматически)
→ `accepted` → скетч → «Арт готов» + фото → `completed` → клиенту уходит кнопка review.html.
- **Скетч** (в `accepted`): художница жмёт «✏️ Отправить скетч» (сцена `UPLOAD_SKETCH_SCENE`) → клиенту фото с кнопками `sketch_ok_` / `sketch_fix_`. Поля заказа: `sketchStatus` (`sent` → `approved` | `revision_requested`), `sketchRevisions`, `sketchFileId`. Бесплатных правок — `free_revisions` (по умолчанию 3); дальше правки не запрещены, но художница видит предупреждение о доплате, клиент — что они обсуждаются отдельно. «Арт готов» не требует утверждённого скетча.
- **Переписка** (статусы `pending`, `waitlist`, `awaiting_payment`, `accepted`): всё, что клиент пишет боту вне сцен и команд, копируется художнице с заголовком «#заказ · ник» и кнопкой «↩️ Ответить». Художница отвечает свайпом на это сообщение или выбирает клиента кнопкой «💬 Написать клиенту» / «↩️ Ответить» (дальше все её сообщения уходят ему, `/endchat` — выйти). Клиент видит «💬 Художница · заказ #…», её аккаунт не раскрывается. Обработчик `bot.on('message')` стоит **последним** — новые команды и кнопки меню регистрируй выше него.
- Слоты занимают `ACTIVE_STATUSES` = `accepted`, `awaiting_payment`.
- За 6 ч до конца срока (но не раньше последней четверти срока) клиенту уходит напоминание с кнопками оплаты (`remindUnpaidOrders`, метка `paymentReminderSentAt` сбрасывается при каждом новом дедлайне).
- Не оплатил за `payment_timeout_hours` и не прислал чек → `expired` (задача раз в 10 минут, `expireUnpaidOrders`). Отклонённый чек перезапускает таймер.
- Освобождение слота (completed / expired / удаление / бан / рост `max_slots`) → `notifyWaitlistMovement` продвигает очередь, пока есть свободные слоты.
- Прочие статусы: `declined`, `cancelled_by_client`, `refunded`.
- **Срок готовности:** при подтверждении оплаты (вручную или Stars) ставится `dueDate` = сегодня + `work_days`, клиенту сообщается дата. Художница меняет срок кнопкой «📅 Изменить срок» (сцена `DUE_DATE_SCENE`, 1–60 дней от сегодня), клиент получает уведомление.
- **Возврат Stars:** при оплате звёздами сохраняется `starsChargeId`; у художницы кнопка «↩️ Вернуть звёзды» (`refund_ask_` → подтверждение → `refund_yes_`) для `accepted`/`completed`. Статус сначала атомарно ставится `refunded`, при отказе Telegram откатывается. Возврат заказа в работе освобождает слот.
- **Приём закрыт** (`commissions_open = false`, админка или `/close`): `/api/order` отвечает 403, форма показывает баннер и кнопку «Уведомить меня». Открытие (`/open` или галочка в админке) рассылает уведомление подписчикам.
- **Удаление данных:** `/delete_my_data` (только без активных заказов) удаляет заказы, связки переписки, сессии и `User`; бан остаётся.
- Оплата Stars, пришедшая в момент просрочки (`expired`), всё равно засчитывается.

Референсы: до 3 картинок из формы (поле `images`, старое `image` тоже принимается; лишние → 400). NSFW-фильтр проверяет каждую. Картинки уходят в хранилище (`storeImages`, тихо), художнице — короткое «🆕 Новый заказ» с «Открыть в админке»; ТЗ и референсы она смотрит в админке. В заказе `referenceFileIds` (все file_id) и `referenceFileId` (первый). Старые заказы хранят `imageBase64`. Админка подгружает референсы отдельно через `/api/admin/order/reference` (`index` 0–2; в списке заказов `referenceCount`); в списке заказов и в бэкапе картинок нет.

## Конвенции
- Тексты для клиента — только через `locales/*.json` и `ctx.t()` / `getUserT(userId)` из `i18n.js`. Новый ключ добавляй **во все три** файла (ключи и плейсхолдеры должны совпадать). Языки: `LANGS` в i18n.js; `uk` → украинский, остальные СНГ → русский, прочие → английский. Та же логика продублирована в `pickLang` в трёх страницах Mini App. Кнопки меню ловим через `allTranslations(key)`. Смена языка — инлайн-кнопки `setlang_<lang>`. Сообщения админу захардкожены на русском.
- **Все** сообщения бота отправляются с `parse_mode: 'HTML'`. Пользовательский текст оборачивай в `escapeHtml`. Markdown в боте не используем. Исключение — рассылка: это текст админа в Markdown, и при ошибке разбора он уходит без разметки.
- Подпись к фото в Telegram ограничена 1024 символами. Длинный текст отправляй отдельным сообщением (см. `notifyAdminAboutOrder`, `ordersHandler`).
- Callback data: `<action>_<orderId>`. Регэкспы `bot.action` заякорены: `/^prefix_(.+)$/`.
- **Безопасность (обязательно для новых хендлеров):**
  - Админская callback-кнопка — только через `adminOnly(handler)`: callback_data можно подделать.
  - Клиентская кнопка с orderId — заказ берём через `findOwnOrder(ctx, id, [статусы])`.
  - Смена статуса, которая не должна сработать дважды, — атомарно: `findOneAndUpdate({ _id, status: ожидаемый }, ...)`.
  - Всё, что считает слоты или двигает очередь, — внутри `withQueueLock` (queueService). Внутри блокировки вызывай `promoteWaitlistUnlocked`, а не `notifyWaitlistMovement`, иначе будет дедлок.
  - Значения формы заказа проверяются белым списком в `priceService.js` (`FORMAT_KEYS` и т.д.). Новую опцию формы добавляй туда.
  - В admin.html пользовательские данные проходят через `esc()` перед `innerHTML`.
  - Stars: `pre_checkout_query` до списания проверяет владельца, статус и сумму заказа.
  - Новый код: `await` или `.catch()` у промисов. `unhandledRejection` в index.js — только страховка.
  - Ошибки фоновых задач и неожиданные сбои — через `reportError` (alertService), чтобы художница о них узнала.

## Как тестировать
- `npm test` — `node --test` по `test/**/*.test.js`, по одному файлу за раз. Каждый файл — сценарный скрипт: печатает ✅/❌ и выходит с кодом 1 при провале. Общие помощники — `test/helpers.js` (`createChecker`, `initData`, `tgHash`, `launchBrowser`).
- MongoDB — `mongodb-memory-server` (при первом запуске скачивает MongoDB). Telegram — подмена `Telegram.prototype.callApi` или объект-заглушка `bot.telegram`. **Боевую базу из `.env` для тестов не использовать.**
- Браузерные проверки Mini App (`miniapp.test.js`, часть `i18n.test.js`) идут в headless Chrome через `puppeteer-core`; Chrome ищется сам или берётся из `CHROME_PATH`, без него эти проверки пропускаются.
- Антиспам бота режет >5 апдейтов за 3 с: в длинных сценариях сдвигай часы (`Date.now`, см. integration.test.js) или делай паузу.
- CI: `.github/workflows/test.yml` — lint + тесты на каждый push и PR (Node 24, Chrome из образа ubuntu-latest).
- Файлы: admin-orders (уведомления с «Открыть в админке», API действий, чек, скетч и арт файлом, ссылка `?order=` в браузере), integration (очередь, гонки, бан, прайс, безопасность API), backup, restore, reminder, i18n (+ страницы на uk), miniapp (CSP, SRI, Chart.js, админка в браузере), review (страница отзыва в браузере), form (форма заказа в браузере: очередь, ошибка загрузки, черновик, подсказки, референсы, двойная отправка, экран успеха, галерея, клавиатура), chat (переписка и скетч), insights (сроки, аналитика, CSV, автокурс; Монобанк — подмена `axios.get`), ops (возврат Stars, приём закрыт, удаление данных, уборка, алерты, /healthz, проверка env).
- Корректное завершение (SIGTERM) тестами не покрыто: на Windows сигнал дочернему процессу не доставить.
- Внутри Telegram страницы руками не проверялись — только в обычном Chrome с поддельным initData.

## Текущее состояние (на 2026-12-02)
- `4b0b487` — прошлая работа (мультивалюта, PriceConfig, Stars, редизайн Mini App).
- `aa1118e` — исправление уязвимостей из аудита.
- Следующий коммит закрывает остальной бэклог: прайс с сервера и его редактор в админке, таймаут оплаты (`expired`), референсы в Telegram вместо base64, HTML вместо Markdown, откат заказа при сбое уведомления, блокировка очереди, `paymentMethod` для UAH/USDT, настройки вместо заглушек, бан во всём боте, i18n.js, техдолг (form-data, PORT, onLaunch, N+1, лишние записи сессий).

## План развития
Долгосрочные идеи (20 пунктов) и их статусы — в **`ROADMAP.md`**. Когда берёшь или заканчиваешь пункт, обновляй там статус и коммит.

## Открытые вопросы / backlog
1. **Старые бэкапы с данными клиентов** (`backups/*.json`) остаются в git-истории, а репозиторий лежит на GitHub (`nerkean/ronicab-bot`). Чтобы их убрать, нужен `git filter-repo` и force push. Это решает пользователь.
2. **Sightengine fail-open:** если API проверки недоступен или ключи неверны, референс принимается без проверки (так было всегда). Решить: пропускать или отклонять.
3. После деплоя художнице нужно заполнить настройки: карта, кошелёк, ссылки, канал для `/post_rules`. До этого оплата картой и USDT недоступна.
4. Контакт `@ronicab` в посте `/post_rules` захардкожен (вопросы до заказа идут туда: переписка в боте открыта только при активном заказе).
5. Старые заказы с `imageBase64` остаются в базе: в бэкап не попадают, в админке отображаются. При желании можно мигрировать их в Telegram или удалить.
