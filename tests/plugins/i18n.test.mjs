import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { effect, h, createApp, inject, renderToString } from '../../packages/core/index.js';
import { createI18n, I18N_TOKEN } from '../../packages/i18n/index.js';
import { VERSION as FRAMEWORK_VERSION } from '../../packages/core/index.js';

describe('@nulweld/i18n — translation, interpolation, fallback & reactivity', () => {
  it('resolves nested dot-notation keys, flat keys, and fallback locales', () => {
    const i18n = createI18n({
      locale: 'de-AT',
      fallbackLocale: 'en',
      messages: {
        en: {
          ORDERS: { TITLE: 'Orders', EMPTY: 'No orders yet' },
          'FLAT.KEY': 'Flat English',
        },
        de: {
          ORDERS: { TITLE: 'Aufträge' },
        },
      },
    });

    assert.equal(i18n.name, '@nulweld/i18n');
    assert.equal(i18n.version, FRAMEWORK_VERSION);
    // Region fallback: de-AT -> de
    assert.equal(i18n.t('ORDERS.TITLE'), 'Aufträge');
    // Fallback locale: de missing EMPTY -> en
    assert.equal(i18n.t('ORDERS.EMPTY'), 'No orders yet');
    // Flat dotted key
    assert.equal(i18n.t('FLAT.KEY'), 'Flat English');
    // Unknown key returns key itself (never undefined or [object Object])
    assert.equal(i18n.t('MISSING.KEY'), 'MISSING.KEY');
    assert.equal(i18n.t('ORDERS'), 'ORDERS');
  });

  it('interpolates {{param}}, {param}, nested paths, and falsy numbers/booleans', () => {
    const i18n = createI18n({
      locale: 'en',
      messages: {
        en: {
          HELLO: 'Hello, {{ name }}! You have {count} alerts (flag={flag}).',
          NESTED: 'Welcome {{user.first}} from {user.city} ({missing})',
        },
      },
    });

    assert.equal(
      i18n.t('HELLO', { name: 'Ana', count: 0, flag: false }),
      'Hello, Ana! You have 0 alerts (flag=false).'
    );
    assert.equal(
      i18n.t('NESTED', { user: { first: 'Marko', city: 'Zagreb' } }),
      'Welcome Marko from Zagreb ({missing})'
    );

    // Literal `{` preceding `{param}` or `{{param}}` must not swallow the placeholder
    i18n.addMessages('en', {
      JSON_LIKE: 'JSON: { "user": {name} }',
      LITERAL_BRACE: 'Prefix { then {{name}} and {{{name}}}',
    });
    assert.equal(i18n.t('JSON_LIKE', { name: 'Ana' }), 'JSON: { "user": Ana }');
    assert.equal(i18n.t('LITERAL_BRACE', { name: 'Ana' }), 'Prefix { then Ana and {Ana}');
  });

  it('reacts automatically when setLocale() or addMessages() is called', () => {
    const i18n = createI18n({
      locale: 'en',
      fallbackLocale: 'en',
      messages: {
        en: { GREETING: 'Hello' },
        de: { GREETING: 'Hallo' },
      },
    });

    const outputs = [];
    const dispose = effect(() => {
      outputs.push(i18n.t('GREETING'));
    });

    assert.deepEqual(outputs, ['Hello']);
    assert.deepEqual(i18n.availableLocales, ['en', 'de']);

    i18n.setLocale('de');
    assert.equal(i18n.locale.value, 'de');
    assert.deepEqual(outputs, ['Hello', 'Hallo']);

    // Switch to locale not loaded yet -> falls back to en, then updates reactively once added!
    i18n.setLocale('hr');
    assert.deepEqual(outputs, ['Hello', 'Hallo', 'Hello']);

    i18n.addMessages('hr', { GREETING: 'Pozdrav' });
    assert.deepEqual(outputs, ['Hello', 'Hallo', 'Hello', 'Pozdrav']);
    assert.deepEqual(i18n.availableLocales, ['en', 'de', 'hr']);

    // Deep merge preserves existing keys & ignores prototype pollution keys
    i18n.addMessages('hr', { SUB: { A: '1' } });
    i18n.addMessages('hr', { SUB: { B: '2' }, __proto__: { polluted: 'yes' } });
    assert.equal(i18n.t('SUB.A'), '1');
    assert.equal(i18n.t('SUB.B'), '2');
    assert.equal(({}).polluted, undefined);

    dispose();
  });

  it('formats numbers, currencies, and dates via native Intl APIs reactively', () => {
    const i18n = createI18n({ locale: 'en-US', messages: { 'en-US': {}, 'de-DE': {} } });

    const enNum = i18n.formatNumber(12345.67);
    assert.equal(enNum, new Intl.NumberFormat('en-US').format(12345.67));

    const enCur = i18n.formatCurrency(99.5, 'USD');
    assert.equal(enCur, new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' }).format(99.5));

    const isoDate = '2026-06-15T12:00:00Z';
    const dateOpts = { year: 'numeric', month: '2-digit', day: '2-digit', timeZone: 'UTC' };
    assert.equal(
      i18n.formatDate(isoDate, dateOpts),
      new Intl.DateTimeFormat('en-US', dateOpts).format(new Date(isoDate))
    );

    const formatted = [];
    const dispose = effect(() => {
      formatted.push(i18n.formatNumber(1234.5));
    });
    i18n.setLocale('de-DE');
    dispose();

    assert.equal(formatted[0], new Intl.NumberFormat('en-US').format(1234.5));
    assert.equal(formatted[1], new Intl.NumberFormat('de-DE').format(1234.5));
  });

  it('installs as Nulweld plugin and works with inject(I18N_TOKEN)', () => {
    const i18n = createI18n({
      locale: 'en',
      messages: { en: { TITLE: 'Dashboard' }, hr: { TITLE: 'Nadzorna ploča' } },
    });

    const Header = () => {
      const { t } = inject(I18N_TOKEN);
      return h('h1', null, t('TITLE'));
    };

    const app = createApp(Header).use(i18n);
    assert.equal(app.inject(I18N_TOKEN), i18n);

    assert.ok(renderToString(app).includes('Dashboard'));
    i18n.setLocale('hr');
    assert.ok(renderToString(app).includes('Nadzorna ploča'));
  });

  it('throws a descriptive error if inject(I18N_TOKEN) is called without installing the plugin', () => {
    const Bad = () => {
      inject(I18N_TOKEN);
      return h('div', null, 'nope');
    };
    assert.throws(() => renderToString(createApp(Bad)), /No provider found/);
  });

  it('blocks own __proto__, constructor, and prototype keys in lookupPath', () => {
    const messages = {
      en: JSON.parse('{"__proto__":"pwned","constructor":"bad","prototype":"bad","safe":"hello"}'),
    };
    const i18n = createI18n({ locale: 'en', messages });
    assert.equal(i18n.t('safe'), 'hello');
    assert.equal(i18n.t('__proto__'), '__proto__');
    assert.equal(i18n.t('constructor'), 'constructor');
    assert.equal(i18n.t('prototype'), 'prototype');
  });

  it('avoids ReDoS in interpolate() and preserves empty/whitespace placeholders', () => {
    const i18n = createI18n({
      locale: 'en',
      messages: {
        en: {
          EMPTY: 'A {{   }} B {  } C {{name}}',
          HUGE_DOUBLE: '{{' + ' '.repeat(50000),
          HUGE_SINGLE: '{' + ' '.repeat(50000),
        },
      },
    });

    assert.equal(i18n.t('EMPTY', { '': 'bad', name: 'ok' }), 'A {{   }} B {  } C ok');

    const start = performance.now();
    const out1 = i18n.t('HUGE_DOUBLE', { a: 1 });
    const out2 = i18n.t('HUGE_SINGLE', { a: 1 });
    const elapsed = performance.now() - start;

    assert.equal(out1.length, 50002);
    assert.equal(out2.length, 50001);
    assert.ok(elapsed < 200, `interpolate() must run in linear time, took ${elapsed.toFixed(1)}ms`);
  });

  it('handles invalid locales, invalid Intl options, and invalid Dates safely without throwing', () => {
    const i18n = createI18n({
      locale: 'invalid_locale!',
      fallbackLocale: 'de-DE',
      messages: {},
    });

    // Invalid active locale falls back to fallbackLocale ('de-DE')
    assert.equal(i18n.formatNumber(1234.5), new Intl.NumberFormat('de-DE').format(1234.5));
    assert.equal(
      i18n.formatCurrency(99.5, 'EUR'),
      new Intl.NumberFormat('de-DE', { style: 'currency', currency: 'EUR' }).format(99.5),
    );
    const dateOpts = { year: 'numeric', month: '2-digit', day: '2-digit', timeZone: 'UTC' };
    assert.equal(
      i18n.formatDate('2026-06-15T00:00:00Z', dateOpts),
      new Intl.DateTimeFormat('de-DE', dateOpts).format(new Date('2026-06-15T00:00:00Z')),
    );

    // Invalid active locale AND invalid fallbackLocale fall back to 'en'
    const bothBad = createI18n({ locale: '!!!', fallbackLocale: '???' });
    assert.equal(bothBad.formatNumber(1000), new Intl.NumberFormat('en').format(1000));

    // Invalid currency option falls back to safe string without throwing RangeError
    assert.equal(i18n.formatCurrency(42, 'NOT_A_CURRENCY'), '42 NOT_A_CURRENCY');

    // Invalid Date returns '' safely without throwing RangeError
    assert.equal(i18n.formatDate('not-a-valid-date'), '');
    assert.equal(i18n.formatDate(new Date(Number.NaN)), '');
  });

  it('L-4: derives initial locale from object-form fallbackLocale.default when locale is omitted', () => {
    const strDefault = createI18n({
      fallbackLocale: { default: 'de' },
      messages: { de: { HI: 'Hallo' }, en: { HI: 'Hello' } },
    });
    assert.equal(strDefault.locale.value, 'de');
    assert.equal(strDefault.t('HI'), 'Hallo');

    const arrDefault = createI18n({
      fallbackLocale: { 'de-CH': ['de'], default: ['fr', 'en'] },
      messages: { fr: { HI: 'Bonjour' }, en: { HI: 'Hello' } },
    });
    assert.equal(arrDefault.locale.value, 'fr');
    assert.equal(arrDefault.t('HI'), 'Bonjour');

    const noDefaultKey = createI18n({
      fallbackLocale: { 'de-CH': ['de'] },
      messages: { en: { HI: 'Hello' }, de: { HI: 'Hallo' } },
    });
    assert.equal(noDefaultKey.locale.value, 'en');

    // Inherited prototype `default` must NOT be trusted
    const inherited = Object.create({ default: 'de' });
    const protoSafe = createI18n({
      fallbackLocale: inherited,
      messages: { en: { HI: 'Hello' }, de: { HI: 'Hallo' } },
    });
    assert.equal(protoSafe.locale.value, 'en');

    // Explicit locale still takes precedence over object-form fallbackLocale.default
    const explicit = createI18n({
      locale: 'hr',
      fallbackLocale: { default: 'de' },
      messages: { hr: { HI: 'Bok' }, de: { HI: 'Hallo' } },
    });
    assert.equal(explicit.locale.value, 'hr');
    assert.equal(explicit.t('HI'), 'Bok');
  });

  it('M-8: prioritizes object-form fallbackLocale regional overrides over broader BCP 47 parent subtags', () => {
    const zhI18n = createI18n({
      locale: 'zh-Hant-HK',
      fallbackLocale: {
        'zh-Hant-HK': ['zh-Hant-TW', 'zh-Hant'],
        default: ['en'],
      },
      messages: {
        'zh-Hant-TW': { REGION: '繁體 (台灣)' },
        'zh-Hant': { REGION: '繁體 (通用)', SHARED: '共用繁體' },
        zh: { GENERIC: '通用中文' },
        en: { REGION: 'English', ONLY_EN: 'English only' },
      },
    });

    assert.equal(zhI18n.t('REGION'), '繁體 (台灣)', 'zh-Hant-HK override zh-Hant-TW must win over generic zh-Hant');
    assert.equal(zhI18n.t('SHARED'), '共用繁體');
    assert.equal(zhI18n.t('GENERIC'), '通用中文');
    assert.equal(zhI18n.t('ONLY_EN'), 'English only');

    const esI18n = createI18n({
      locale: 'es-MX',
      fallbackLocale: {
        'es-MX': ['es-419', 'es'],
        default: ['en'],
      },
      messages: {
        'es-419': { GREETING: 'Hola Latinoamérica' },
        es: { GREETING: 'Hola España', SHARED: 'Compartido' },
        en: { ONLY_EN: 'English' },
      },
    });

    assert.equal(esI18n.t('GREETING'), 'Hola Latinoamérica', 'es-MX override es-419 must win over generic es');
    assert.equal(esI18n.t('SHARED'), 'Compartido');
    assert.equal(esI18n.t('ONLY_EN'), 'English');
  });
});
