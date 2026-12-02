const js = require('@eslint/js');
const globals = require('globals');

module.exports = [
    { ignores: ['node_modules/', 'public/', 'backups/'] },
    js.configs.recommended,
    {
        files: ['**/*.js'],
        languageOptions: {
            ecmaVersion: 2024,
            sourceType: 'commonjs',
            globals: { ...globals.node }
        },
        rules: {
            // Необработанный промис — частая причина падений бота (см. unhandledRejection в index.js)
            'no-unused-vars': ['error', { args: 'none', caughtErrors: 'none' }],
            'no-empty': ['error', { allowEmptyCatch: true }],
            eqeqeq: ['error', 'always', { null: 'ignore' }],
            'prefer-const': 'error',
            'no-var': 'error'
        }
    },
    {
        // Код внутри page.evaluate() выполняется в странице Mini App: там свои глобальные функции
        files: ['test/**/*.js'],
        languageOptions: { globals: { ...globals.browser } },
        rules: { 'no-undef': 'off' }
    }
];
