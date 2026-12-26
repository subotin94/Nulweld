import { signal } from '@nulweld/web';
import type { InjectionToken, Signal } from '@nulweld/web';

export const SHOWCASE_TAB_TOKEN = Symbol.for('nulweld.demo.showcaseTab') as InjectionToken<Signal<string>>;

export function createShowcaseTabSignal(): Signal<string> {
  return signal('frontend');
}
