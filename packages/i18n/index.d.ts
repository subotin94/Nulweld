import type { Signal, InjectionToken, ResolvePlugin, ResolveApp } from '../core/index.js';

export type MessageDictionary = {
  readonly [key: string]: string | number | boolean | MessageDictionary;
};

export interface I18nOptions {
  locale?: string;
  fallbackLocale?: string;
  messages?: Readonly<Record<string, MessageDictionary>>;
}

export interface I18nPlugin extends ResolvePlugin {
  readonly name: '@nulweld/i18n';
  readonly version: string;
  readonly locale: Signal<string>;
  readonly availableLocales: string[];
  install(app: ResolveApp): void;
  setLocale(code: string): void;
  addMessages(code: string, dict: MessageDictionary): void;
  t(key: string, params?: Record<string, any>): string;
  formatNumber(val: number | bigint, opts?: Intl.NumberFormatOptions): string;
  formatCurrency(val: number | bigint, currency: string, opts?: Intl.NumberFormatOptions): string;
  formatDate(date: Date | number | string, opts?: Intl.DateTimeFormatOptions): string;
}

export declare const I18N_TOKEN: InjectionToken<I18nPlugin>;

export declare function createI18n(options?: I18nOptions): I18nPlugin;
export declare function useI18n(): I18nPlugin;
