// TypeScript automatic JSX runtime declarations (`"jsx": "react-jsx", "jsxImportSource": "@nulweld/web"`).

import type {
  Component,
  ComponentConstructor,
  ComponentFunction,
  Fragment as FragmentType,
  JSXElement,
  JSXElementAttributesProperty,
  JSXElementChildrenAttribute,
  JSXElementType,
  JSXIntrinsicAttributes,
  JSXIntrinsicClassAttributes,
  JSXIntrinsicElements,
  Ref,
  VNode,
} from './index.js';

export declare const Fragment: typeof FragmentType;

export declare function jsx<P = Record<string, any>>(
  type: string | typeof Fragment | ComponentFunction<P> | ComponentConstructor<P>,
  props: (P & { key?: string | number | null; ref?: Ref | null }) | null,
  key?: string | number,
): VNode<P>;

export declare const jsxs: typeof jsx;

export declare function jsxDEV<P = Record<string, any>>(
  type: string | typeof Fragment | ComponentFunction<P> | ComponentConstructor<P>,
  props: (P & { key?: string | number | null; ref?: Ref | null }) | null,
  key?: string | number,
  isStaticChildren?: boolean,
  source?: unknown,
  self?: unknown,
): VNode<P>;

export namespace JSX {
  export type Element = JSXElement;
  export type ElementClass = Component<any>;
  export type ElementAttributesProperty = JSXElementAttributesProperty;
  export type ElementChildrenAttribute = JSXElementChildrenAttribute;
  export type ElementType = JSXElementType;
  export type IntrinsicAttributes = JSXIntrinsicAttributes;
  export type IntrinsicClassAttributes<T> = JSXIntrinsicClassAttributes<T>;
  export type IntrinsicElements = JSXIntrinsicElements;
}
