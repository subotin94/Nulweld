/**
 * TypeScript declarations for `@nulweld/server/metadata` — shared metadata symbols
 * and reflection helpers for `@nulweld/server`.
 */

export declare const MODULE_META: unique symbol;
export declare const CONTROLLER_META: unique symbol;
export declare const ROUTES_META: unique symbol;
export declare const INJECTABLE_META: unique symbol;
export declare const INJECT_META: unique symbol;
export declare const PARAM_TYPES_META: unique symbol;
export declare const ROUTE_PARAMS_META: unique symbol;
export declare const GUARDS_META: unique symbol;
export declare const INTERCEPTORS_META: unique symbol;
export declare const PIPES_META: unique symbol;
export declare const FILTERS_META: unique symbol;
export declare const ROUTE_META: unique symbol;
export declare const GATEWAY_META: unique symbol;
export declare const LIFECYCLE_META: unique symbol;

export declare const ROUTE_META_KEYS: Readonly<{
  PUBLIC: 'isPublic';
  ROLES: 'roles';
  ROLE_GROUPS: 'roleGroups';
  PERMISSIONS: 'permissions';
  ANY_PERMISSIONS: 'anyPermissions';
  ANY_PERMISSION_GROUPS: 'anyPermissionGroups';
  STATUS: 'status';
  HEADERS: 'headers';
  VERSION: 'version';
  RAW_BODY: 'rawBody';
  REDIRECT: 'redirect';
  THROTTLE: 'throttle';
  SKIP_THROTTLE: 'skipThrottle';
}>;

export declare function resolveMetaTarget(target: any): any;
export declare function getOwnMeta(target: any, sym: symbol): any;
export declare function getMeta(target: any, sym: symbol): any;
export declare function setOwnMeta(target: any, sym: symbol, value: any): void;
export declare function mergeClassMeta(target: any, sym: symbol, patch: Record<string, any>): Record<string, any>;
export declare function addRouteMetadata(target: any, routeDef: Record<string, any>): Array<Record<string, any>>;
export declare function getRoutesMetadata(target: any): Array<Record<string, any>>;
export declare function addRouteParamMetadata(target: any, propertyKey: string | symbol, paramDef: Record<string, any>): Array<Record<string, any>>;
export declare function getRouteParamsMetadata(target: any, propertyKey: string | symbol): Array<Record<string, any>>;
export declare function addInjectParamMetadata(target: any, index: number, patch: Record<string, any>): {
  params: Record<number, { token?: any; optional?: boolean }>;
  properties: Record<string | symbol, { token?: any; optional?: boolean }>;
};
export declare function addInjectPropertyMetadata(target: any, propertyKey: string | symbol, patch: Record<string, any>): {
  params: Record<number, { token?: any; optional?: boolean }>;
  properties: Record<string | symbol, { token?: any; optional?: boolean }>;
};
export declare function getInjectMetadata(target: any): {
  params: Record<number, { token?: any; optional?: boolean }>;
  properties: Record<string | symbol, { token?: any; optional?: boolean }>;
};
export declare function appendPipelineMetadata(target: any, sym: symbol, items: any[], propertyKey?: string | symbol): {
  class: any[];
  methods: Record<string | symbol, any[]>;
};
export declare function getPipelineMetadata(target: any, sym: symbol, propertyKey?: string | symbol): any[];
export declare function setRouteCustomMeta(target: any, key: string, value: any, propertyKey?: string | symbol): {
  classMeta: Record<string, any>;
  methods: Record<string | symbol, Record<string, any>>;
};
export declare function extractRbacGroups(meta: Record<string, any>, flatKey: string, groupKey: string): string[][];
export declare function getMethodRouteCustomMeta(target: any, propertyKey: string | symbol): Record<string, any>;
export declare function getRouteCustomMeta(target: any, propertyKey?: string | symbol): Record<string, any>;
export declare function addLifecycleMetadata(target: any, phase: string, propertyKey: string | symbol): Record<string, Array<string | symbol>>;
export declare function getLifecycleMetadata(target: any, phase: string): Array<string | symbol>;
