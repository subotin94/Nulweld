# @nulweld/i18n — Agent Reference

Zero-dependency, signal-reactive internationalization plugin for Nulweld built on native `Intl` APIs.

## Imports

```js
import { createI18n, I18N_TOKEN } from '@nulweld/i18n'; // or '../i18n/index.js'
```

## Setup

```js
import { createApp } from '@nulweld/web';
import { createI18n } from '@nulweld/i18n';

const i18n = createI18n({
  locale: 'en',
  fallbackLocale: 'en',
  messages: {
    en: {
      APP: { TITLE: 'Nulweld', GREETING: 'Hello, {{name}}!' },
      ORDERS: { COUNT: '{count} orders' },
    },
    de: {
      APP: { TITLE: 'Nulweld', GREETING: 'Hallo, {{name}}!' },
      ORDERS: { COUNT: '{count} Aufträge' },
    },
  },
});

const app = createApp(App).use(i18n);
app.mount('#app');
```

## Usage Inside Components

Because `locale` is a Resolve `signal`, calling `t(...)`, `formatNumber(...)`, `formatCurrency(...)`, or `formatDate(...)` inside a functional component automatically subscribes that component to locale changes:

```js
import { inject, html } from '@nulweld/web';
import { I18N_TOKEN } from '@nulweld/i18n';

function Header() {
  const { t, locale, availableLocales, setLocale, formatCurrency } = inject(I18N_TOKEN);
  return html`
    <h1>${t('APP.GREETING', { name: 'Ana' })}</h1>
    <span>${formatCurrency(1299.5, 'EUR')}</span>
    <select value=${locale.value} onChange=${(e) => setLocale(e.target.value)}>
      ${availableLocales.map((code) => html`<option value=${code}>${code.toUpperCase()}</option>`)}
    </select>
  `;
}
```

## API Surface

- `createI18n({ locale, fallbackLocale = 'en', messages })` -> Returns plugin (`name: '@nulweld/i18n'`, `version: '0.1.0'`).
- `i18n.locale` — Reactive `Signal<string>` holding the active locale code.
- `i18n.availableLocales` — Reactive `string[]` getter listing all registered locale codes (updates automatically after `addMessages`).
- `i18n.setLocale(code)` — Updates `locale.value` (and `document.documentElement.lang` in browsers).
- `i18n.addMessages(code, dict)` — Deep-merges messages for `code` at runtime and notifies subscribed components.
- `i18n.t(key, params?)` — Resolves nested dot-notation (`'ORDERS.TITLE'`) or flat keys, supports `{{param}}` and `{param}` interpolation, falls back through region subtag (`de-AT` -> `de`) -> `fallbackLocale` -> `key`.
- `i18n.formatNumber(val, opts?)` — Reactive wrapper over `Intl.NumberFormat`.
- `i18n.formatCurrency(val, currency, opts?)` — Reactive wrapper over `Intl.NumberFormat` with `style: 'currency'`.
- `i18n.formatDate(date, opts?)` — Reactive wrapper over `Intl.DateTimeFormat`.
- `I18N_TOKEN` — DI token registered by `app.use(i18n)`; resolve via `inject(I18N_TOKEN)` from `@nulweld/web`.
