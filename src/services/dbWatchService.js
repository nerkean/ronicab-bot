// Слежение за связью с MongoDB. Короткие обрывы (обслуживание облачной базы, переключение серверов,
// сетевой сбой хостинга) mongoose переживает сам за секунды — о них художнице не пишем.
// Алерт — только если база не вернулась за GRACE_MS; когда после такого алерта связь вернулась —
// короткое «восстановлено», чтобы было понятно, что всё снова работает.
const GRACE_MS = 2 * 60 * 1000;

function watchDbConnection(connection, {
    reportError,
    notify = () => {},
    isStopping = () => false,
    graceMs = GRACE_MS,
    schedule = (fn, ms) => setTimeout(fn, ms),
    cancel = (timer) => clearTimeout(timer),
    now = () => Date.now()
} = {}) {
    let timer = null;
    let lostAt = null;
    let alerted = false;

    connection.on('disconnected', () => {
        if (isStopping() || timer) return;
        lostAt = now();
        console.warn('⚠️  Связь с MongoDB потеряна, mongoose переподключается…');
        timer = schedule(() => {
            timer = null;
            if (isStopping()) return;
            alerted = true;
            reportError('MongoDB', new Error(`Нет связи с базой уже ${Math.round(graceMs / 60000)} мин. Бот не может читать и сохранять заказы. ` +
                'Проверьте базу (MongoDB Atlas или сервер): включена ли она, не закончилось ли место, не сменился ли пароль.'));
        }, graceMs);
    });

    const onBack = () => {
        if (timer) { cancel(timer); timer = null; }
        if (alerted) {
            alerted = false;
            const minutes = Math.max(1, Math.round((now() - lostAt) / 60000));
            notify(`✅ Связь с базой восстановлена (не было около ${minutes} мин.)`);
        } else if (lostAt) {
            console.log('ℹ️  Связь с MongoDB восстановлена');
        }
        lostAt = null;
    };
    connection.on('connected', onBack);
    connection.on('reconnected', onBack);
}

module.exports = { watchDbConnection, GRACE_MS };
