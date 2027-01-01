import type { ReadonlySignal, InjectionToken, ResolvePlugin, ResolveApp } from '../core/index.js';

export type MessageDictionary = {
  readonly [key: string]: string | number | boolean | MessageDictionary;
};

export type FallbackLocaleConfig =
  | string
  | readonly string[]
  | Readonly<Record<string, string | readonly string[]>>;

export interface I18nOptions {
  locale?: string;
  fallbackLocale?: FallbackLocaleConfig;
  messages?: Readonly<Record<string, MessageDictionary>>;
  escapeValue?: boolean | ((value: string) => string);
}

export interface I18nPlugin extends ResolvePlugin {
  readonly name: '@nulweld/i18n';
  readonly version: string;
  readonly locale: ReadonlySignal<string>;
  readonly availableLocales: string[];
  install(app: ResolveApp): void;
  setLocale(code: string): void;
  addMessages(code: string, dict: MessageDictionary): void;
  t(key: string, params?: Record<string, any>): string;
  formatNumber(val: number | bigint, opts?: Intl.NumberFormatOptions): string;
  formatCurrency(val: number | bigint, currency: string, opts?: Intl.NumberFormatOptions): string;
  formatDate(date: Date | number | string | null | undefined, opts?: Intl.DateTimeFormatOptions): string;
}

export declare const I18N_TOKEN: InjectionToken<I18nPlugin>;

export declare function createI18n(options?: I18nOptions): I18nPlugin;
