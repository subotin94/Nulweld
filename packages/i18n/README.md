# `@nulweld/i18n`

[Website & Docs](https://nulweld.dev/docs/router-i18n-http) · [npm (`@nulweld/i18n`)](https://www.npmjs.com/package/@nulweld/i18n) · [GitHub Repository](https://github.com/subotin94/Nulweld) · [Issues](https://github.com/subotin94/Nulweld/issues)

**Zero-dependency, signal-reactive internationalization plugin for Nulweld built on native `Intl` APIs.**

- **0 External Dependencies** (`dependencies: {}`, `devDependencies: {}`, `sideEffects: false`)
- **Signal-Reactive** — switching locales or lazy-loading message catalogs automatically re-renders only reading components
- **Native `Intl` Formatting** — cached `Intl.NumberFormat` and `Intl.DateTimeFormat` formatters with zero locale-bundle bloat
- **Prototype-Pollution Safe** — deep merges and dot-path lookups ignore `__proto__`, `constructor`, and `prototype`

---

## Installation & Import Map Setup

```bash
npm install @nulweld/i18n @nulweld/web
```

Inside a Nulweld workspace (`nulweld.json` import map):

```json
{
  "imports": {
    "@nulweld/web": "/packages/core/index.js",
    "@nulweld/i18n": "/packages/i18n/index.js"
  }
}
```

---

## Quick Start

```tsx
import { createApp, inject } from '@nulweld/web';
import { createI18n, I18N_TOKEN } from '@nulweld/i18n';

const i18n = createI18n({
  locale: 'en-US',
  fallbackLocale: 'en',
  messages: {
    en: {
      HERO: {
        TITLE: 'Welcome, {{name}}!',
        COUNT: 'You have {count} notifications.',
      },
    },
    de: {
      HERO: {
        TITLE: 'Willkommen, {{name}}!',
        COUNT: 'Sie haben {count} Benachrichtigungen.',
      },
    },
  },
});

function Greeting() {
  const { t, locale, setLocale, formatCurrency, formatDate } = inject(I18N_TOKEN);
  return (
    <section>
      <h1>{t('HERO.TITLE', { name: 'Ada' })}</h1>
      <p>{t('HERO.COUNT', { count: 3 })}</p>
      <p>{formatCurrency(1299.5, 'EUR')} · {formatDate('2026-06-15T12:00:00Z')}</p>
      <button onClick={() => setLocale(locale.value === 'de' ? 'en-US' : 'de')}>
        Switch Locale ({locale.value})
      </button>
    </section>
  );
}

createApp(Greeting).use(i18n).mount('#app');
```

---

## API Reference

| Export | Signature | Description |
| --- | --- | --- |
| `createI18n` | `createI18n(options?: I18nOptions): I18nPlugin` | Creates a reactive i18n service & Nulweld plugin. |
| `I18N_TOKEN` | `InjectionToken<I18nPlugin>` | DI token registered by `app.use(i18n)` — resolve via `inject(I18N_TOKEN)`. |

### `I18nPlugin` Members

| Member | Signature | Behavior |
| --- | --- | --- |
| `locale` | `Signal<string>` | Reactive active locale signal. |
| `availableLocales` | `readonly string[]` | Reactive list of loaded locale codes. |
| `setLocale` | `setLocale(code: string): void` | Updates `locale` signal and syncs `document.documentElement.lang` in browsers. |
| `addMessages` | `addMessages(code: string, dict: MessageDictionary): void` | Deep-merges additional translations and triggers reactive updates. |
| `t` | `t(key: string, params?: Record<string, any>): string` | Translates nested dot-notation or flat keys with region (`de-AT` → `de`) and `fallbackLocale` resolution, supporting both `{{param}}` and `{param}` placeholders (safe around literal `{` braces). |
| `formatNumber` | `formatNumber(val, opts?)` | Formats numbers/bigints via cached `Intl.NumberFormat`. |
| `formatCurrency` | `formatCurrency(val, currency, opts?)` | Formats currency values via cached `Intl.NumberFormat`. |
| `formatDate` | `formatDate(date, opts?)` | Formats `Date`, timestamp, or ISO strings via cached `Intl.DateTimeFormat`. |

---

## Security & SSR Notes

- **SSR-Safe:** `syncHtmlLang` checks for `document.documentElement` before writing, so `createI18n` works identically inside Node `renderToString()`.
- **Prototype Safety:** `catalog` uses `Object.create(null)` dictionaries and explicitly drops `__proto__`, `constructor`, and `prototype` during initialization, `addMessages()`, and interpolation `lookupPath()`.

---

## License

MIT
