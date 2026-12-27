import { signal } from '@nulweld/web';
import type { InjectionToken, Signal } from '@nulweld/web';

export type DemoToastPosition =
  | 'top-right'
  | 'top-left'
  | 'top-center'
  | 'bottom-right'
  | 'bottom-left'
  | 'bottom-center';

export const SHOWCASE_TAB_TOKEN = Symbol.for('nulweld.demo.showcaseTab') as InjectionToken<Signal<string>>;
export const TOAST_POSITION_TOKEN = Symbol.for('nulweld.demo.toastPosition') as InjectionToken<Signal<DemoToastPosition>>;

export function createShowcaseTabSignal(): Signal<string> {
  return signal('frontend');
}

export function createToastPositionSignal(): Signal<DemoToastPosition> {
  return signal<DemoToastPosition>('bottom-right');
}
