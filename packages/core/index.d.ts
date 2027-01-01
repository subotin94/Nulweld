// Type declarations for @nulweld/web (zero-dependency core)
// Full TypeScript + `.tsx` JSX IntelliSense (both `"jsx": "react-jsx", "jsxImportSource": "@nulweld/web"` and classic `"jsx": "react", "jsxFactory": "h"`).

// ---------------------------------------------------------------------------
// Signals
// ---------------------------------------------------------------------------

export interface ReadonlySignal<T> {
  readonly value: T;
  peek(): T;
  subscribe(fn: (value: T, prevValue: T) => void): () => void;
}

export interface Signal<T> extends ReadonlySignal<T> {
  value: T;
}

/**
 * Creates a reactive writable signal.
 * Do NOT use React-style `useSignal`; use `signal()` or the `@Signal()` class field decorator.
 * @example
 * ```ts
 * const count = signal(0);
 * const doubled = computed(() => count.value * 2);
 * count.value++;
 * ```
 */
export function signal<T>(initialValue: T): Signal<T>;
export function computed<T>(fn: () => T): ReadonlySignal<T>;
export function effect(fn: () => void | (() => void)): () => void;
export function batch<T>(fn: () => T): T;
export function untrack<T>(fn: () => T): T;

// ---------------------------------------------------------------------------
// Virtual DOM, Hooks, SSR & Hydration
// ---------------------------------------------------------------------------

export type VNodeChild =
  | VNode<any>
  | ReadonlySignal<unknown>
  | string
  | number
  | bigint
  | boolean
  | null
  | undefined
  | VNodeChild[];

export type ComponentFunction<P = Record<string, any>> = (props: P) => VNodeChild;

export type Constructor<T = any> = new (...args: any[]) => T;
export type AbstractConstructor<T = any> = abstract new (...args: any[]) => T;

export interface ComponentOptions {
  styles?: readonly string[];
  [key: string]: unknown;
}

export interface SimpleChange<T = any> {
  readonly previousValue: T | undefined;
  readonly currentValue: T;
  readonly firstChange: boolean;
}

export type SimpleChanges<P = Record<string, any>> = {
  [K in keyof P]?: SimpleChange<P[K]>;
};

export interface OnInit {
  onInit(): void | (() => void);
}

export interface OnChanges<P = Record<string, any>> {
  onChanges(changes: SimpleChanges<P>, prevProps?: P): void;
}

export interface AfterViewInit {
  afterViewInit(): void | (() => void);
}

export interface AfterViewChecked {
  afterViewChecked(): void;
}

export interface OnDestroy {
  onDestroy(): void;
}

export interface Component<P = Record<string, any>> {
  props: P;
  children: VNodeChild;
  el: Element | Text | null;
  render(): VNodeChild;
  onChanges?(changes: SimpleChanges<P>, prevProps?: P): void;
  onInit?(): void | (() => void);
  afterViewInit?(): void | (() => void);
  afterViewChecked?(): void;
  onMount?(): void | (() => void);
  onUpdate?(prevProps: P): void;
  onDestroy?(): void;
  onUnmount?(): void;
  forceUpdate(): void;
}

export interface ComponentClassConstructor {
  new <P = Record<string, any>>(props?: P): Component<P>;
  prototype: Component<any>;
  (options?: ComponentOptions): ClassDecorator;
  <T extends Function>(target: T): T | void;
}

export declare const Component: ComponentClassConstructor;

export declare function ComponentDecorator(options?: ComponentOptions): ClassDecorator;
export declare function ComponentDecorator<T extends Function>(target: T): T | void;

export type ComponentConstructor<P = Record<string, any>> = new (...args: any[]) => Component<P>;
export type ComponentType<P = Record<string, any>> = ComponentFunction<P> | ComponentConstructor<P>;

export interface RefObject<T = any> {
  current: T;
}

export type RefCallback<T = any> = (instance: T | null) => void | (() => void);
export type Ref<T = any> = RefObject<T> | RefCallback<T>;

export interface VNode<P = Record<string, any>> {
  readonly type: string | symbol | ComponentType<P>;
  readonly props: P;
  readonly key: string | number | null;
  readonly ref: Ref | null;
  readonly children: any[];
}

export const Fragment: unique symbol;

export function h<P extends Record<string, any> = Record<string, any>>(
  type: string | typeof Fragment | ComponentType<P>,
  props?: (P & { key?: string | number | null; ref?: Ref | null }) | null,
  ...children: VNodeChild[]
): VNode<P>;

export function html(statics: TemplateStringsArray, ...values: unknown[]): VNodeChild;

export interface Context<T> {
  readonly Provider: ComponentFunction<{ value: T; children?: VNodeChild }>;
  readonly defaultValue: T;
}

export function createContext<T>(defaultValue: T): Context<T>;
export function getContext<T>(ctx: Context<T>): T;

export const SSR_STATE_KEY: '__NULWELD_SSR_STATE__';
export function isServer(): boolean;
export function isBrowser(): boolean;
export function getSsrState<T = any>(): T | undefined;
export function getSsrState<T = any>(
  fallback: undefined,
  options?: { key?: string; consume?: boolean; clone?: boolean },
): T | undefined;
export function getSsrState<T = any>(
  fallback: T,
  options?: { key?: string; consume?: boolean; clone?: boolean },
): T;
export function ssrSignal<T>(key: string, initial: T | (() => T)): Signal<T>;

export function createId(): string;
export function onInit(fn: () => void | (() => void)): void;
export function onChanges<P extends Record<string, any> = Record<string, any>>(
  fn: (changes: SimpleChanges<P>, prevProps?: P) => void,
): void;
export function onChanges<P extends Record<string, any> = Record<string, any>>(
  inputs: P,
  fn: (changes: SimpleChanges<P>, prevProps?: P) => void,
): void;
export function afterViewInit(fn: () => void | (() => void)): void;
export function afterViewChecked(fn: () => void): void;
export function onDestroy(fn: () => void): void;
export function onMount(fn: () => void | (() => void)): void;
export function onCleanup(fn: () => void): void;

export interface ShowProps<T> {
  when: T | ReadonlySignal<T>;
  fallback?: VNodeChild;
  children?: VNodeChild | ((value: NonNullable<T>) => VNodeChild);
}

export function Show<T>(props: ShowProps<T>): VNodeChild;

export interface ForProps<T> {
  each: readonly T[] | Iterable<T> | null | undefined | ReadonlySignal<readonly T[] | Iterable<T> | null | undefined>;
  keyFn?: (item: T, index: number) => string | number;
  fallback?: VNodeChild;
  children: (item: T, index: number) => VNodeChild;
}

export function For<T>(props: ForProps<T>): VNodeChild;

export interface PortalProps {
  target?: Element | string | null;
  children?: VNodeChild;
}

export function Portal(props?: PortalProps): VNode<any>;

export interface ErrorBoundaryErrorInfo {
  phase: 'mount' | 'update' | 'ssr';
}

export interface ErrorBoundaryProps {
  fallback: VNodeChild | ((error: unknown, reset: () => void) => VNodeChild);
  onError?: (error: unknown, info: ErrorBoundaryErrorInfo) => void;
  resetKeys?: readonly unknown[];
  children?: VNodeChild;
}

export function ErrorBoundary(props: ErrorBoundaryProps): VNode<any>;

export interface RenderToStringOptions {
  ssrState?: any;
}

export declare class HydrationMismatchError extends Error {
  constructor(message: string);
}

export interface HydrateOptions {
  strict?: boolean;
  onMismatch?: (error: HydrationMismatchError) => void;
}

export function render(vnode: VNodeChild, container: Element): void;
export function renderToString(vnode: VNodeChild | ResolveApp, options?: RenderToStringOptions): string;
export function hydrate(vnode: VNodeChild, container: Element, options?: HydrateOptions): void;

// ---------------------------------------------------------------------------
// Class Component & DI Decorators + Browser Decorator Runtime Helpers
// ---------------------------------------------------------------------------

export declare const COMPONENT_META: unique symbol;
export declare const SIGNALS_META: unique symbol;
export declare const COMPUTEDS_META: unique symbol;
export declare const EFFECTS_META: unique symbol;
export declare const INJECTABLE_META: unique symbol;
export declare const INJECT_META: unique symbol;
export declare const PARAM_TYPES_META: unique symbol;

/**
 * Class field decorator turning a component or service property into a reactive signal.
 * @example
 * ```tsx
 * @Component()
 * export class Counter extends Component {
 *   @Signal() count = 0;
 *   @Computed() get doubled() { return this.count * 2; }
 *   render() {
 *     return <button onClick={() => this.count++}>{this.count} ({this.doubled})</button>;
 *   }
 * }
 * ```
 */
export declare function Signal(defaultValue?: unknown): PropertyDecorator;
export declare function Signal(target: object, propertyKey: string | symbol): void;

export declare function Computed(): MethodDecorator;
export declare function Computed(
  target: object,
  propertyKey: string | symbol,
  descriptor?: PropertyDescriptor,
): PropertyDescriptor | void;

export declare function Effect(): MethodDecorator;
export declare function Effect(
  target: object,
  propertyKey: string | symbol,
  descriptor?: PropertyDescriptor,
): void;

export interface InjectableOptions {
  scope?: 'SINGLETON';
  [key: string]: unknown;
}

export declare function Injectable(options?: InjectableOptions): ClassDecorator;
export declare function Injectable<T extends Function>(target: T): T | void;

export declare function Inject(
  token: ProviderToken<any>,
  options?: { optional?: boolean },
): PropertyDecorator & ParameterDecorator;

export declare function isClassComponent(type: unknown): type is ComponentConstructor<any>;
export declare function isInjectable(value: unknown): value is Constructor<any>;

export declare function __applyClassDecorators<T extends Function>(
  decorators: ReadonlyArray<Function>,
  target: T,
): T;
export declare function __applyMemberDecorators(
  decorators: ReadonlyArray<Function>,
  target: any,
  propertyKey: string | symbol,
  descriptor: PropertyDescriptor | undefined,
): PropertyDescriptor | undefined;
export declare function __applyParamDecorators(
  decorators: ReadonlyArray<Function>,
  target: any,
  propertyKey: string | symbol | undefined,
  parameterIndex: number,
): void;

// ---------------------------------------------------------------------------
// Application Microkernel & Plugins
// ---------------------------------------------------------------------------

export type InjectionToken<T = unknown> = symbol & { readonly __resolveTokenType?: T };
export type ProviderToken<T = unknown> =
  | InjectionToken<T>
  | Constructor<T>
  | AbstractConstructor<T>
  | symbol
  | { resolve(): ProviderToken<T> };

export interface PluginDescriptor {
  readonly name: string;
  readonly version: string;
  readonly styles: readonly string[];
}

export interface ResolvePlugin<Options = any> {
  readonly name: string;
  readonly version: string;
  readonly styles?: readonly string[];
  install(app: ResolveApp, options?: Options): void | (() => void);
}

export interface MountOptions {
  hydrate?: boolean | 'auto';
}

export interface HeadMetaEntry {
  name?: string;
  property?: string;
  httpEquiv?: string;
  content: string;
}

export interface HeadLinkEntry {
  rel: string;
  href: string;
  hreflang?: string;
  type?: string;
  sizes?: string;
  as?: string;
  crossorigin?: string;
  media?: string;
}

export interface HeadInput {
  title?: string;
  titleTemplate?: string | ((title: string) => string);
  rawTitle?: boolean;
  description?: string;
  canonical?: string;
  robots?: string;
  siteUrl?: string;
  siteName?: string;
  og?: {
    title?: string;
    description?: string;
    type?: string;
    url?: string;
    image?: string;
    imageAlt?: string;
    siteName?: string;
    locale?: string;
  };
  twitter?: {
    card?: 'summary' | 'summary_large_image' | 'app' | 'player' | string;
    title?: string;
    description?: string;
    image?: string;
    imageAlt?: string;
    site?: string;
    creator?: string;
  };
  meta?: HeadMetaEntry[];
  link?: HeadLinkEntry[];
  jsonLd?: Record<string, any> | Array<Record<string, any>>;
  htmlAttrs?: Record<string, string | undefined | null>;
}

export interface HeadPlugin extends ResolvePlugin {
  readonly name: '@nulweld/head';
  readonly version: string;
  setDefaults(patch: HeadInput): void;
  setRoute(patch: HeadInput | null, options?: { preservePage?: boolean }): void;
  set(patch: HeadInput | null): void;
  reset(): void;
  resolve(): {
    title: string;
    meta: HeadMetaEntry[];
    link: HeadLinkEntry[];
    jsonLd: Array<Record<string, any>>;
    htmlAttrs: Record<string, string>;
  };
  renderToString(): string;
  getHtmlAttrs(): Record<string, string>;
  applyToDocument(doc?: Document | null): void;
}

export interface SsrDocumentResult {
  html: string;
  head: string;
  htmlAttrs: Record<string, string>;
  state: any;
  status: number;
}

export declare const HEAD_TOKEN: InjectionToken<HeadPlugin>;
export declare function createHead(defaults?: HeadInput): HeadPlugin;
export declare function setHead(patch: HeadInput | null): void;
export declare function serializeJsonLd(data: unknown): string | null;

export interface ResolveApp {
  readonly plugins: readonly PluginDescriptor[];
  readonly context: Map<any, unknown>;
  use<Options = any>(plugin: ResolvePlugin<Options>, options?: Options): this;
  provide<T>(serviceClass: Constructor<T>): this;
  provide<T>(token: ProviderToken<T>, value: T): this;
  inject<T>(token: ProviderToken<T>): T;
  inject<T, D = T>(token: ProviderToken<T>, defaultValue: D): T | D;
  onInit(fn: () => void | (() => void)): this;
  afterViewInit(fn: () => void | (() => void)): this;
  onMount(fn: () => void | (() => void)): this;
  onDestroy(fn: () => void): this;
  onUnmount(fn: () => void): this;
  mount(target: string | Element, options?: MountOptions): this;
  unmount(): void;
  renderToString(options?: RenderToStringOptions): string;
  renderDocument(options?: RenderToStringOptions): Promise<SsrDocumentResult>;
}

export function createToken<T = unknown>(description?: string): InjectionToken<T>;
export function createApp(RootComponent: ComponentType<any>): ResolveApp;
export function inject<T>(ctx: Context<T>): T;
export function inject<T>(token: ProviderToken<T>): T;
export function inject<T, D = T>(
  token: ProviderToken<T>,
  options: { optional?: boolean; defaultValue: D },
): T | D;
export function inject<T>(token: ProviderToken<T>, options: { optional: true }): T | undefined;
export function inject<T>(
  token: ProviderToken<T>,
  options?: { optional?: boolean; defaultValue?: T },
): T;
export function runInInjectionContext<T>(
  resolver: (token: any, opts?: { optional?: boolean; defaultValue?: any }) => any,
  fn: () => T,
): T;

// ---------------------------------------------------------------------------
// JSX / TSX Intrinsic Element & Event Handler Types
// ---------------------------------------------------------------------------

export type StyleProperties = {
  [K in keyof CSSStyleDeclaration]?: string | number | null | undefined;
} & {
  [customProp: `--${string}`]: string | number | null | undefined;
};

export type EventHandler<E extends Event = Event> = (event: E) => void;

export interface DOMEventAttributes {
  onClick?: EventHandler<MouseEvent>;
  onDoubleClick?: EventHandler<MouseEvent>;
  onContextMenu?: EventHandler<MouseEvent>;
  onMouseDown?: EventHandler<MouseEvent>;
  onMouseUp?: EventHandler<MouseEvent>;
  onMouseEnter?: EventHandler<MouseEvent>;
  onMouseLeave?: EventHandler<MouseEvent>;
  onMouseMove?: EventHandler<MouseEvent>;
  onMouseOver?: EventHandler<MouseEvent>;
  onMouseOut?: EventHandler<MouseEvent>;
  onPointerDown?: EventHandler<PointerEvent>;
  onPointerUp?: EventHandler<PointerEvent>;
  onPointerMove?: EventHandler<PointerEvent>;
  onPointerEnter?: EventHandler<PointerEvent>;
  onPointerLeave?: EventHandler<PointerEvent>;
  onPointerOver?: EventHandler<PointerEvent>;
  onPointerOut?: EventHandler<PointerEvent>;
  onPointerCancel?: EventHandler<PointerEvent>;
  onGotPointerCapture?: EventHandler<PointerEvent>;
  onLostPointerCapture?: EventHandler<PointerEvent>;
  onGotPointerCaptureCapture?: EventHandler<PointerEvent>;
  onLostPointerCaptureCapture?: EventHandler<PointerEvent>;
  onTouchStart?: EventHandler<TouchEvent>;
  onTouchEnd?: EventHandler<TouchEvent>;
  onTouchMove?: EventHandler<TouchEvent>;
  onTouchCancel?: EventHandler<TouchEvent>;
  onInput?: EventHandler<Event>;
  onChange?: EventHandler<Event>;
  onSubmit?: EventHandler<SubmitEvent>;
  onReset?: EventHandler<Event>;
  onFocus?: EventHandler<FocusEvent>;
  onBlur?: EventHandler<FocusEvent>;
  onFocusIn?: EventHandler<FocusEvent>;
  onFocusOut?: EventHandler<FocusEvent>;
  onKeyDown?: EventHandler<KeyboardEvent>;
  onKeyUp?: EventHandler<KeyboardEvent>;
  onKeyPress?: EventHandler<KeyboardEvent>;
  onDrag?: EventHandler<DragEvent>;
  onDragStart?: EventHandler<DragEvent>;
  onDragEnd?: EventHandler<DragEvent>;
  onDragEnter?: EventHandler<DragEvent>;
  onDragLeave?: EventHandler<DragEvent>;
  onDragOver?: EventHandler<DragEvent>;
  onDrop?: EventHandler<DragEvent>;
  onCopy?: EventHandler<ClipboardEvent>;
  onCut?: EventHandler<ClipboardEvent>;
  onPaste?: EventHandler<ClipboardEvent>;
  onAnimationStart?: EventHandler<AnimationEvent>;
  onAnimationEnd?: EventHandler<AnimationEvent>;
  onAnimationIteration?: EventHandler<AnimationEvent>;
  onAnimationCancel?: EventHandler<AnimationEvent>;
  onTransitionStart?: EventHandler<TransitionEvent>;
  onTransitionRun?: EventHandler<TransitionEvent>;
  onTransitionEnd?: EventHandler<TransitionEvent>;
  onTransitionCancel?: EventHandler<TransitionEvent>;
  onScroll?: EventHandler<Event>;
  onWheel?: EventHandler<WheelEvent>;
  onClose?: EventHandler<Event>;
  onCancel?: EventHandler<Event>;
  onToggle?: EventHandler<Event>;
  onLoad?: EventHandler<Event>;
  onError?: EventHandler<Event>;
  onClickCapture?: EventHandler<MouseEvent>;
  onKeyDownCapture?: EventHandler<KeyboardEvent>;
}

export interface HTMLAttributes<T extends EventTarget = HTMLElement> extends DOMEventAttributes {
  key?: string | number | null;
  ref?: Ref<T> | null;
  children?: VNodeChild;
  id?: string;
  class?: string | false | null | undefined;
  className?: string | false | null | undefined;
  style?: string | StyleProperties | false | null | undefined;
  title?: string;
  role?: string;
  tabIndex?: number | string;
  tabindex?: number | string;
  hidden?: boolean;
  inert?: boolean;
  dir?: 'ltr' | 'rtl' | 'auto';
  lang?: string;
  slot?: string;
  draggable?: boolean;
  contentEditable?: boolean | 'true' | 'false' | 'inherit' | 'plaintext-only';
  spellcheck?: boolean;
  'aria-label'?: string;
  'aria-labelledby'?: string;
  'aria-describedby'?: string;
  'aria-hidden'?: boolean | 'true' | 'false';
  'aria-expanded'?: boolean | 'true' | 'false';
  'aria-selected'?: boolean | 'true' | 'false';
  'aria-checked'?: boolean | 'true' | 'false' | 'mixed';
  'aria-disabled'?: boolean | 'true' | 'false';
  'aria-current'?: boolean | 'page' | 'step' | 'location' | 'date' | 'time' | 'true' | 'false';
  'aria-live'?: 'off' | 'polite' | 'assertive';
  'aria-modal'?: boolean | 'true' | 'false';
  'aria-controls'?: string;
  'aria-invalid'?: boolean | 'true' | 'false';
  'aria-busy'?: boolean | 'true' | 'false';
  [dataAttr: `data-${string}`]: unknown;
  [ariaAttr: `aria-${string}`]: unknown;
}

export interface AnchorHTMLAttributes extends HTMLAttributes<HTMLAnchorElement> {
  href?: string;
  target?: string;
  rel?: string;
  download?: string | boolean;
  hrefLang?: string;
}

export interface ButtonHTMLAttributes extends HTMLAttributes<HTMLButtonElement> {
  type?: 'button' | 'submit' | 'reset';
  disabled?: boolean;
  name?: string;
  value?: string | number;
  form?: string;
  formAction?: string;
  formaction?: string;
  formNoValidate?: boolean;
  autoFocus?: boolean;
}

export interface InputHTMLAttributes extends HTMLAttributes<HTMLInputElement> {
  type?: string;
  name?: string;
  value?: string | number | null;
  checked?: boolean;
  placeholder?: string;
  disabled?: boolean;
  readOnly?: boolean;
  readonly?: boolean;
  required?: boolean;
  multiple?: boolean;
  autoFocus?: boolean;
  autofocus?: boolean;
  autoComplete?: string;
  autocomplete?: string;
  min?: string | number;
  max?: string | number;
  step?: string | number;
  minLength?: number;
  maxLength?: number;
  pattern?: string;
  accept?: string;
  list?: string;
  inputMode?: string;
}

export interface SelectHTMLAttributes extends HTMLAttributes<HTMLSelectElement> {
  name?: string;
  value?: string | number | readonly (string | number)[] | null;
  disabled?: boolean;
  multiple?: boolean;
  required?: boolean;
  size?: number;
  autoFocus?: boolean;
}

export interface OptionHTMLAttributes extends HTMLAttributes<HTMLOptionElement> {
  value?: string | number;
  selected?: boolean;
  disabled?: boolean;
  label?: string;
}

export interface TextareaHTMLAttributes extends HTMLAttributes<HTMLTextAreaElement> {
  name?: string;
  value?: string | number | null;
  placeholder?: string;
  rows?: number;
  cols?: number;
  disabled?: boolean;
  readOnly?: boolean;
  readonly?: boolean;
  required?: boolean;
  minLength?: number;
  maxLength?: number;
  wrap?: 'hard' | 'soft' | 'off';
  autoFocus?: boolean;
}

export interface FormHTMLAttributes extends HTMLAttributes<HTMLFormElement> {
  action?: string;
  method?: 'get' | 'post' | 'dialog' | string;
  encType?: string;
  noValidate?: boolean;
  novalidate?: boolean;
  target?: string;
  autoComplete?: string;
  name?: string;
}

export interface LabelHTMLAttributes extends HTMLAttributes<HTMLLabelElement> {
  for?: string;
  htmlFor?: string;
  form?: string;
}

export interface DialogHTMLAttributes extends HTMLAttributes<HTMLDialogElement> {
  open?: boolean;
}

export interface ImgHTMLAttributes extends HTMLAttributes<HTMLImageElement> {
  src?: string;
  srcSet?: string;
  srcset?: string;
  sizes?: string;
  alt?: string;
  width?: string | number;
  height?: string | number;
  loading?: 'eager' | 'lazy';
  decoding?: 'async' | 'auto' | 'sync';
  crossOrigin?: '' | 'anonymous' | 'use-credentials';
}

export interface TableCellHTMLAttributes extends HTMLAttributes<HTMLTableCellElement> {
  colSpan?: number;
  colspan?: number;
  rowSpan?: number;
  rowspan?: number;
  scope?: 'col' | 'row' | 'colgroup' | 'rowgroup';
  headers?: string;
}

export interface SVGAttributes<T extends EventTarget = SVGElement> extends HTMLAttributes<T> {
  xmlns?: string;
  href?: string;
  xlinkHref?: string;
  'xlink:href'?: string;
  viewBox?: string;
  width?: string | number;
  height?: string | number;
  preserveAspectRatio?: string;
  fill?: string;
  fillRule?: 'nonzero' | 'evenodd' | 'inherit';
  'fill-rule'?: 'nonzero' | 'evenodd' | 'inherit';
  fillOpacity?: string | number;
  'fill-opacity'?: string | number;
  clipPath?: string;
  'clip-path'?: string;
  clipRule?: 'nonzero' | 'evenodd' | 'inherit';
  'clip-rule'?: 'nonzero' | 'evenodd' | 'inherit';
  stroke?: string;
  strokeWidth?: string | number;
  'stroke-width'?: string | number;
  strokeOpacity?: string | number;
  'stroke-opacity'?: string | number;
  strokeLinecap?: 'butt' | 'round' | 'square' | 'inherit';
  'stroke-linecap'?: 'butt' | 'round' | 'square' | 'inherit';
  strokeLinejoin?: 'miter' | 'round' | 'bevel' | 'inherit';
  'stroke-linejoin'?: 'miter' | 'round' | 'bevel' | 'inherit';
  strokeMiterlimit?: string | number;
  'stroke-miterlimit'?: string | number;
  strokeDasharray?: string | number;
  'stroke-dasharray'?: string | number;
  strokeDashoffset?: string | number;
  'stroke-dashoffset'?: string | number;
  stopColor?: string;
  'stop-color'?: string;
  stopOpacity?: string | number;
  'stop-opacity'?: string | number;
  textAnchor?: 'start' | 'middle' | 'end' | 'inherit';
  'text-anchor'?: 'start' | 'middle' | 'end' | 'inherit';
  dominantBaseline?: string;
  'dominant-baseline'?: string;
  pointerEvents?: string;
  'pointer-events'?: string;
  vectorEffect?: string;
  'vector-effect'?: string;
  shapeRendering?: string;
  'shape-rendering'?: string;
  paintOrder?: string;
  'paint-order'?: string;
  floodColor?: string;
  'flood-color'?: string;
  floodOpacity?: string | number;
  'flood-opacity'?: string | number;
  colorInterpolationFilters?: string;
  'color-interpolation-filters'?: string;
  d?: string;
  cx?: string | number;
  cy?: string | number;
  r?: string | number;
  rx?: string | number;
  ry?: string | number;
  x?: string | number;
  y?: string | number;
  x1?: string | number;
  y1?: string | number;
  x2?: string | number;
  y2?: string | number;
  points?: string;
  transform?: string;
  opacity?: string | number;
}

export type JSXElement = VNode<any>;
export type JSXElementClass = Component<any>;
export type JSXElementType =
  | keyof JSXIntrinsicElements
  | ComponentFunction<any>
  | ComponentConstructor<any>;

export interface JSXElementAttributesProperty {
  props: {};
}

export interface JSXElementChildrenAttribute {
  children: {};
}

export interface JSXIntrinsicAttributes {
  key?: string | number | null;
}

export interface JSXIntrinsicClassAttributes<T> {
  ref?: Ref<T> | null;
}

export interface JSXIntrinsicElements {
  // Document & layout
  div: HTMLAttributes<HTMLDivElement>;
  span: HTMLAttributes<HTMLSpanElement>;
  p: HTMLAttributes<HTMLParagraphElement>;
  main: HTMLAttributes<HTMLElement>;
  header: HTMLAttributes<HTMLElement>;
  footer: HTMLAttributes<HTMLElement>;
  nav: HTMLAttributes<HTMLElement>;
  aside: HTMLAttributes<HTMLElement>;
  section: HTMLAttributes<HTMLElement>;
  article: HTMLAttributes<HTMLElement>;
  h1: HTMLAttributes<HTMLHeadingElement>;
  h2: HTMLAttributes<HTMLHeadingElement>;
  h3: HTMLAttributes<HTMLHeadingElement>;
  h4: HTMLAttributes<HTMLHeadingElement>;
  h5: HTMLAttributes<HTMLHeadingElement>;
  h6: HTMLAttributes<HTMLHeadingElement>;
  br: HTMLAttributes<HTMLBRElement>;
  hr: HTMLAttributes<HTMLHRElement>;

  // Text & inline semantics
  a: AnchorHTMLAttributes;
  strong: HTMLAttributes<HTMLElement>;
  em: HTMLAttributes<HTMLElement>;
  small: HTMLAttributes<HTMLElement>;
  code: HTMLAttributes<HTMLElement>;
  pre: HTMLAttributes<HTMLPreElement>;
  blockquote: HTMLAttributes<HTMLQuoteElement>;
  time: HTMLAttributes<HTMLTimeElement> & { dateTime?: string };
  mark: HTMLAttributes<HTMLElement>;
  abbr: HTMLAttributes<HTMLElement>;
  kbd: HTMLAttributes<HTMLElement>;
  sub: HTMLAttributes<HTMLElement>;
  sup: HTMLAttributes<HTMLElement>;

  // Lists
  ul: HTMLAttributes<HTMLUListElement>;
  ol: HTMLAttributes<HTMLOListElement> & { start?: number; reversed?: boolean };
  li: HTMLAttributes<HTMLLIElement> & { value?: number };
  dl: HTMLAttributes<HTMLDListElement>;
  dt: HTMLAttributes<HTMLElement>;
  dd: HTMLAttributes<HTMLElement>;

  // Forms & controls
  form: FormHTMLAttributes;
  label: LabelHTMLAttributes;
  input: InputHTMLAttributes;
  button: ButtonHTMLAttributes;
  select: SelectHTMLAttributes;
  optgroup: HTMLAttributes<HTMLOptGroupElement> & { label?: string; disabled?: boolean };
  option: OptionHTMLAttributes;
  textarea: TextareaHTMLAttributes;
  fieldset: HTMLAttributes<HTMLFieldSetElement> & { disabled?: boolean; name?: string };
  legend: HTMLAttributes<HTMLLegendElement>;
  output: HTMLAttributes<HTMLOutputElement> & { for?: string; name?: string };
  progress: HTMLAttributes<HTMLProgressElement> & { value?: number; max?: number };
  meter: HTMLAttributes<HTMLMeterElement> & { value?: number; min?: number; max?: number };

  // Interactive
  dialog: DialogHTMLAttributes;
  details: HTMLAttributes<HTMLDetailsElement> & { open?: boolean };
  summary: HTMLAttributes<HTMLElement>;

  // Tables
  table: HTMLAttributes<HTMLTableElement>;
  caption: HTMLAttributes<HTMLTableCaptionElement>;
  colgroup: HTMLAttributes<HTMLTableColElement> & { span?: number };
  col: HTMLAttributes<HTMLTableColElement> & { span?: number };
  thead: HTMLAttributes<HTMLTableSectionElement>;
  tbody: HTMLAttributes<HTMLTableSectionElement>;
  tfoot: HTMLAttributes<HTMLTableSectionElement>;
  tr: HTMLAttributes<HTMLTableRowElement>;
  th: TableCellHTMLAttributes;
  td: TableCellHTMLAttributes;

  // Media & embedded
  img: ImgHTMLAttributes;
  picture: HTMLAttributes<HTMLPictureElement>;
  source: HTMLAttributes<HTMLSourceElement> & { src?: string; srcSet?: string; type?: string; media?: string };
  figure: HTMLAttributes<HTMLElement>;
  figcaption: HTMLAttributes<HTMLElement>;
  canvas: HTMLAttributes<HTMLCanvasElement> & { width?: number | string; height?: number | string };
  iframe: HTMLAttributes<HTMLIFrameElement> & { src?: string; title?: string; width?: number | string; height?: number | string; sandbox?: string };

  // SVG
  svg: SVGAttributes<SVGSVGElement>;
  g: SVGAttributes<SVGGElement>;
  path: SVGAttributes<SVGPathElement>;
  circle: SVGAttributes<SVGCircleElement>;
  ellipse: SVGAttributes<SVGEllipseElement>;
  rect: SVGAttributes<SVGRectElement>;
  line: SVGAttributes<SVGLineElement>;
  polyline: SVGAttributes<SVGPolylineElement>;
  polygon: SVGAttributes<SVGPolygonElement>;
  defs: SVGAttributes<SVGDefsElement>;
  use: SVGAttributes<SVGUseElement> & { href?: string; 'xlink:href'?: string };
  text: SVGAttributes<SVGTextElement>;
  tspan: SVGAttributes<SVGTSpanElement>;
  title: SVGAttributes<SVGTitleElement>;

  // Allow custom web components & additional elements
  [elemName: string]: HTMLAttributes<any>;
}

export namespace JSX {
  export type Element = JSXElement;
  export type ElementClass = JSXElementClass;
  export type ElementAttributesProperty = JSXElementAttributesProperty;
  export type ElementType = JSXElementType;
  export type ElementChildrenAttribute = JSXElementChildrenAttribute;
  export type IntrinsicAttributes = JSXIntrinsicAttributes;
  export type IntrinsicClassAttributes<T> = JSXIntrinsicClassAttributes<T>;
  export type IntrinsicElements = JSXIntrinsicElements;
}

export namespace h {
  export namespace JSX {
    export type Element = JSXElement;
    export type ElementClass = JSXElementClass;
    export type ElementAttributesProperty = JSXElementAttributesProperty;
    export type ElementType = JSXElementType;
    export type ElementChildrenAttribute = JSXElementChildrenAttribute;
    export type IntrinsicAttributes = JSXIntrinsicAttributes;
    export type IntrinsicClassAttributes<T> = JSXIntrinsicClassAttributes<T>;
    export type IntrinsicElements = JSXIntrinsicElements;
  }
}

declare global {
  namespace JSX {
    type Element = JSXElement;
    type ElementClass = JSXElementClass;
    type ElementAttributesProperty = JSXElementAttributesProperty;
    type ElementType = JSXElementType;
    type ElementChildrenAttribute = JSXElementChildrenAttribute;
    type IntrinsicAttributes = JSXIntrinsicAttributes;
    type IntrinsicClassAttributes<T> = JSXIntrinsicClassAttributes<T>;
    type IntrinsicElements = JSXIntrinsicElements;
  }
}

/** Framework version shared by every official `@nulweld/*` package. */
export declare const VERSION: string;
