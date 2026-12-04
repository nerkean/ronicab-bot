# ronicab-bot

Telegram-бот для продажи коммишек: клиенты оформляют заказ в Mini App, художница принимает его в чате с ботом, получает оплату и отдаёт готовый арт.

## Карта проекта

```
index.js              ← точка входа: запуск бота, сервера и фоновых задач
src/
  bot/                ← всё, что происходит в чате с ботом
  server.js           ← API для страниц Mini App
  services/           ← общая логика (очередь, цены, бэкапы, сроки…)
  models/             ← как данные хранятся в MongoDB
  i18n.js             ← переводы для бота и сервера
locales/              ← тексты на ru / uk / en
public/               ← страницы Mini App (HTML)
scripts/              ← разовые утилиты (восстановление из бэкапа)
test/                 ← автотесты
```

### Где что искать

| Хочу поменять… | Где |
|---|---|
| Любой текст, который видит клиент | `locales/ru.json`, `uk.json`, `en.json`: ключи во всех трёх должны совпадать |
| Форму заказа / страницу отзыва / админку | `public/index.html`, `public/review.html`, `public/admin.html` |
| Главное меню бота, /start, FAQ, «Очередь», портфолио | `src/bot/menu.js` (раскладка кнопок — `getMainMenu` в `src/bot/common.js`) |
| «Мои заказы» (список, карточка, история) | `src/bot/myOrders.js` |
| Калькулятор /price | `src/bot/calculator.js` |
| Подсказки команд при вводе «/» | `src/bot/commands.js` |
| Быстрые ответы художницы | шаблоны — в админке (Настройки), логика — `sendQuickReply` в `src/services/orderActionsService.js` |
| Что художница может сделать с заказом (принять, оплата, скетч, арт, срок, возврат) | `src/services/orderActionsService.js` (логика) + `public/admin.html` (экран заказа) |
| Уведомления художнице «… · Открыть в админке» | `src/services/adminNotifyService.js` |
| Способы оплаты, Telegram Stars | `src/bot/payments.js` |
| Скетч и переписку клиент ↔ художница | `src/bot/chat.js` + `src/services/chatService.js` |
| Команды /admin, /open, /close, /post_rules | `src/bot/admin.js` |
| Пошаговые диалоги (загрузка арта, смена срока…) | `src/bot/scenes.js` |
| Антиспам, язык, бан | `src/bot/middleware.js` |
| Расчёт цены | `src/services/priceService.js` (сами цены — в админке) |
| Очередь, слоты, лист ожидания | `src/services/queueService.js` |
| Настройки (реквизиты, ссылки, лимиты) | `src/services/settingsService.js` |
| Что отдаёт сервер страницам | `src/server.js` |
| Поля заказа в базе | `src/models/Order.js` |

### Сервисы (`src/services/`)

| Файл | Что делает |
|---|---|
| `orderActionsService.js` | Действия над заказом: принять, отклонить, оплата, скетч, арт, срок, возврат звёзд |
| `adminNotifyService.js` | Короткие уведомления художнице с кнопкой «Открыть в админке», хранение референсов |
| `queueService.js` | Слоты, блокировка очереди, лист ожидания, просрочка неоплаченных |
| `priceService.js` | Прайс и расчёт цены |
| `settingsService.js` | Настройки из админки |
| `chatService.js` | Анонимная переписка |
| `deadlineService.js` | Сроки готовности, напоминания художнице и «🖌 Работа идёт» клиентам |
| `vacationService.js` | Режим отпуска: плашка в форме и автоответ клиентам |
| `watermarkService.js` | Водяной знак на скетче |
| `commissionsService.js` | «Приём закрыт» и уведомление об открытии |
| `ratesService.js` | Автокурс USDT с Монобанка |
| `analyticsService.js` | Статистика и выгрузка заказов в CSV |
| `backupService.js` | Ежедневный бэкап в Telegram-канал |
| `digestService.js` | Утренняя сводка художнице |
| `maintenanceService.js` | Уборка старых картинок из базы |
| `alertService.js` | Сообщения художнице об ошибках бота |

## Команды

| Команда | Что делает |
|---|---|
| `npm run dev` | Тестовый бот на своём компьютере (нужен `.env.dev`) |
| `npm run prod` | Боевой запуск через pm2 |
| `npm test` | Все автотесты |
| `npm run lint` | Проверка кода |

Подробности для разработки (правила, безопасность, жизненный цикл заказа) — в `CLAUDE.md`, план развития — в `ROADMAP.md`.
