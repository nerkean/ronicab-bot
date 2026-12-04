// Ошибки JavaScript на страницах Mini App → сервер → алерт художнице (/api/client-error).
// Без этого о сломанной форме можно узнать только от клиента. Отправляем только изнутри Telegram
// (сервер проверяет подпись initData) и не больше 3 ошибок за открытие страницы.
(function () {
    var sent = 0;
    function report(message, source) {
        var tg = window.Telegram && window.Telegram.WebApp;
        if (sent >= 3 || !tg || !tg.initData || !message) return;
        sent++;
        try {
            fetch('/api/client-error', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                keepalive: true,
                body: JSON.stringify({
                    page: location.pathname,
                    message: String(message).slice(0, 300),
                    source: String(source || '').slice(0, 200),
                    initData: tg.initData
                })
            }).catch(function () { /* не страшно */ });
        } catch (e) { /* старый браузер без fetch */ }
    }
    window.addEventListener('error', function (e) {
        // «Script error.» — ошибка чужого скрипта без подробностей, пользы от неё нет
        if (!e.message || e.message === 'Script error.') return;
        report(e.message, (e.filename || '').split('/').pop() + ':' + (e.lineno || ''));
    });
    window.addEventListener('unhandledrejection', function (e) {
        var r = e.reason;
        report(r && (r.message || r), 'promise');
    });
})();
