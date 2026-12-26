// @ts-check
/**
 * Zero-dependency `AuthModule`:
 * - `JwtService`: HS256, RS256, EdDSA (Ed25519) via `node:crypto` with strict `algorithms`
 *   allowlist (immune to `alg: none` & key-confusion) and `timingSafeEqual`
 * - `PasswordService`: `crypto.scrypt` with 16-byte random salt & `timingSafeEqual`
 * - HMAC-signed HttpOnly cookies (`signCookieValue`, `verifySignedCookie`, `setSignedCookie`, `getSignedCookie`)
 * - Declarative RBAC: `AuthGuard`, `Public`, `RequireRoles`, `RequirePermissions`, `RequireAnyPermission`
 */

import crypto from 'node:crypto';
import { ROUTE_META_KEYS, setRouteCustomMeta } from './metadata.js';
import { createToken, inject } from './di.js';
import { defineModule } from './module.js';
import { ForbiddenException, UnauthorizedException } from './exceptions.js';

export const AUTH_OPTIONS = createToken('AUTH_OPTIONS');

const SUPPORTED_ALGS = Object.freeze(new Set(['HS256', 'RS256', 'EdDSA']));

/**
 * Parse a duration string (`'15m'`, `'2h'`, `'7d'`, `'30s'`) or number (seconds) into seconds.
 * @param {number | string} input
 * @returns {number}
 */
function parseDurationSeconds(input) {
  if (typeof input === 'number' && Number.isFinite(input)) return Math.floor(input);
  if (typeof input === 'string') {
    const trimmed = input.trim();
    const match = /^(\d+(?:\.\d+)?)\s*(ms|s|m|h|d)?$/i.exec(trimmed);
    if (match) {
      const num = Number(match[1]);
      const unit = (match[2] || 's').toLowerCase();
      switch (unit) {
        case 'ms': return Math.floor(num / 1000);
        case 's': return Math.floor(num);
        case 'm': return Math.floor(num * 60);
        case 'h': return Math.floor(num * 3600);
        case 'd': return Math.floor(num * 86400);
      }
    }
  }
  throw new TypeError(`Invalid JWT duration value: "${String(input)}"`);
}

/**
 * Encode an object or string into base64url.
 * @param {Buffer | string | object} data
 * @returns {string}
 */
function toBase64Url(data) {
  const buf = Buffer.isBuffer(data)
    ? data
    : typeof data === 'string'
      ? Buffer.from(data, 'utf8')
      : Buffer.from(JSON.stringify(data), 'utf8');
  return buf.toString('base64url');
}

/**
 * Decode a canonical base64url JSON segment safely (rejecting non-canonical trailing bits
 * and prototype-pollution keys).
 * @param {string} segment
 * @returns {any}
 */
function decodeJsonSegment(segment) {
  if (typeof segment !== 'string' || !segment || !/^[A-Za-z0-9_-]+$/.test(segment) || segment.length % 4 === 1) {
    throw new UnauthorizedException('Malformed JWT encoding');
  }
  const decodedBuf = Buffer.from(segment, 'base64url');
  if (decodedBuf.toString('base64url') !== segment) {
    throw new UnauthorizedException('Malformed JWT encoding');
  }
  try {
    const json = decodedBuf.toString('utf8');
    return JSON.parse(json, (key, value) => {
      if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
        throw new UnauthorizedException('Forbidden key in JWT payload');
      }
      return value;
    });
  } catch (err) {
    if (err instanceof UnauthorizedException) throw err;
    throw new UnauthorizedException('Malformed JWT JSON segment');
  }
}

/**
 * Constant-time equality comparison of two Buffers (handles length mismatch safely).
 * @param {Buffer} a
 * @param {Buffer} b
 * @returns {boolean}
 */
function safeEqualBuffers(a, b) {
  if (!Buffer.isBuffer(a) || !Buffer.isBuffer(b)) return false;
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

/**
 * Zero-dependency JWT Service built exclusively on `node:crypto`.
 * Enforces an explicit `algorithms` allowlist (`HS256`, `RS256`, `EdDSA`) on every verify call.
 */
export class JwtService {
  /**
   * @param {{
   *   algorithm?: 'HS256' | 'RS256' | 'EdDSA',
   *   algorithms?: Array<'HS256' | 'RS256' | 'EdDSA'>,
   *   secret?: string | Buffer | crypto.KeyObject,
   *   privateKey?: string | Buffer | crypto.KeyObject,
   *   publicKey?: string | Buffer | crypto.KeyObject,
   *   expiresIn?: number | string,
   *   issuer?: string,
   *   audience?: string | string[],
   *   clockToleranceSec?: number,
   * }} [options]
   */
  constructor(options = {}) {
    let inferredAlg = options.algorithm;
    if (!inferredAlg) {
      const key = options.privateKey || options.publicKey;
      if (key) {
        let keyType = typeof key === 'object' && key && 'asymmetricKeyType' in key
          ? key.asymmetricKeyType
          : null;
        if (!keyType && (typeof key === 'string' || Buffer.isBuffer(key))) {
          try {
            const keyObj = options.privateKey
              ? crypto.createPrivateKey(options.privateKey)
              : crypto.createPublicKey(/** @type {string | Buffer} */ (options.publicKey));
            keyType = keyObj.asymmetricKeyType || null;
          } catch {
            keyType = null;
          }
        }
        inferredAlg = keyType === 'ed25519' ? 'EdDSA' : 'RS256';
      } else {
        inferredAlg = 'HS256';
      }
    }
    if (!SUPPORTED_ALGS.has(inferredAlg)) {
      throw new Error(`Unsupported JWT algorithm "${inferredAlg}". Allowed: HS256, RS256, EdDSA.`);
    }
    this.algorithm = inferredAlg;
    this.algorithms = Array.isArray(options.algorithms) && options.algorithms.length > 0
      ? options.algorithms.filter((a) => SUPPORTED_ALGS.has(a))
      : [this.algorithm];
    if (this.algorithms.length === 0) {
      throw new Error('JwtService requires at least one valid algorithm in allowlist (HS256, RS256, EdDSA).');
    }
    this.secret = options.secret;
    this.privateKey = options.privateKey;
    this.publicKey = options.publicKey;
    this.defaultExpiresIn = options.expiresIn;
    this.defaultIssuer = options.issuer;
    this.defaultAudience = options.audience;
    this.clockToleranceSec = options.clockToleranceSec ?? 0;
  }

  /**
   * Sign a payload into a compact JWT string (`header.payload.signature`).
   * @param {Record<string, any>} payload
   * @param {{
   *   algorithm?: 'HS256' | 'RS256' | 'EdDSA',
   *   secret?: string | Buffer | crypto.KeyObject,
   *   privateKey?: string | Buffer | crypto.KeyObject,
   *   expiresIn?: number | string,
   *   notBefore?: number | string,
   *   issuer?: string,
   *   audience?: string | string[],
   *   subject?: string,
   *   jwtid?: string,
   *   kid?: string,
   *   noTimestamp?: boolean,
   * }} [options]
   * @returns {string}
   */
  sign(payload, options = {}) {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      throw new TypeError('JwtService.sign(payload) requires a plain object payload.');
    }
    const alg = options.algorithm || this.algorithm;
    if (!SUPPORTED_ALGS.has(alg)) {
      throw new Error(`Unsupported JWT signing algorithm "${alg}". Allowed: HS256, RS256, EdDSA.`);
    }

    const nowSec = Math.floor(Date.now() / 1000);
    /** @type {Record<string, any>} */
    const claims = { ...payload };
    if (!options.noTimestamp && claims.iat === undefined) {
      claims.iat = nowSec;
    }
    const expIn = options.expiresIn ?? this.defaultExpiresIn;
    if (expIn !== undefined && claims.exp === undefined) {
      claims.exp = nowSec + parseDurationSeconds(expIn);
    }
    if (options.notBefore !== undefined && claims.nbf === undefined) {
      claims.nbf = nowSec + parseDurationSeconds(options.notBefore);
    }
    const iss = options.issuer ?? this.defaultIssuer;
    if (iss !== undefined && claims.iss === undefined) claims.iss = iss;
    const aud = options.audience ?? this.defaultAudience;
    if (aud !== undefined && claims.aud === undefined) claims.aud = aud;
    if (options.subject !== undefined && claims.sub === undefined) claims.sub = options.subject;
    if (options.jwtid !== undefined && claims.jti === undefined) claims.jti = options.jwtid;

    /** @type {Record<string, any>} */
    const header = { alg, typ: 'JWT' };
    if (options.kid) header.kid = options.kid;

    const signingInput = `${toBase64Url(header)}.${toBase64Url(claims)}`;
    /** @type {Buffer} */
    let sigBuf;

    if (alg === 'HS256') {
      const secret = options.secret ?? this.secret;
      if (!secret) throw new Error('JwtService HS256 signing requires a `secret`.');
      sigBuf = crypto.createHmac('sha256', secret).update(signingInput).digest();
    } else if (alg === 'RS256') {
      const priv = options.privateKey ?? this.privateKey;
      if (!priv) throw new Error('JwtService RS256 signing requires a `privateKey`.');
      sigBuf = crypto.sign('sha256', Buffer.from(signingInput, 'utf8'), priv);
    } else if (alg === 'EdDSA') {
      const priv = options.privateKey ?? this.privateKey;
      if (!priv) throw new Error('JwtService EdDSA signing requires a `privateKey` (Ed25519).');
      sigBuf = crypto.sign(null, Buffer.from(signingInput, 'utf8'), priv);
    } else {
      throw new Error(`Unsupported JWT algorithm: ${alg}`);
    }

    return `${signingInput}.${sigBuf.toString('base64url')}`;
  }

  /**
   * Verify a JWT token with strict `algorithms` allowlist, cryptographic signature check,
   * and `exp`/`nbf`/`iss`/`aud` claim validation. Throws `UnauthorizedException` on any failure.
   * @template {Record<string, any>} [T=Record<string, any>]
   * @param {string} token
   * @param {{
   *   algorithms?: Array<'HS256' | 'RS256' | 'EdDSA'>,
   *   secret?: string | Buffer | crypto.KeyObject,
   *   publicKey?: string | Buffer | crypto.KeyObject,
   *   issuer?: string,
   *   audience?: string | string[],
   *   clockToleranceSec?: number,
   *   ignoreExpiration?: boolean,
   * }} [options]
   * @returns {T}
   */
  verify(token, options = {}) {
    if (typeof token !== 'string' || !token) {
      throw new UnauthorizedException('Missing authentication token');
    }
    const parts = token.split('.');
    if (parts.length !== 3 || !parts[0] || !parts[1] || !parts[2]) {
      throw new UnauthorizedException('Malformed JWT structure');
    }

    const [headerB64, payloadB64, sigB64] = parts;
    const header = decodeJsonSegment(headerB64);
    if (!header || typeof header !== 'object' || typeof header.alg !== 'string') {
      throw new UnauthorizedException('Invalid JWT header');
    }

    // Explicitly block `alg: none` and enforce strict algorithm allowlist
    const alg = header.alg;
    if (alg.toLowerCase() === 'none' || !SUPPORTED_ALGS.has(alg)) {
      throw new UnauthorizedException(`Disallowed JWT algorithm: "${alg}"`);
    }
    const allowlist = Array.isArray(options.algorithms) && options.algorithms.length > 0
      ? options.algorithms
      : this.algorithms;
    if (!allowlist.includes(/** @type {any} */ (alg))) {
      throw new UnauthorizedException(`JWT algorithm "${alg}" is not permitted by allowlist [${allowlist.join(', ')}]`);
    }

    if (!/^[A-Za-z0-9_-]+$/.test(sigB64) || sigB64.length % 4 === 1) {
      throw new UnauthorizedException('Malformed JWT signature encoding');
    }
    const sigBuf = Buffer.from(sigB64, 'base64url');
    if (sigBuf.toString('base64url') !== sigB64) {
      throw new UnauthorizedException('Malformed JWT signature encoding');
    }
    const signingInput = `${headerB64}.${payloadB64}`;
    let valid = false;

    try {
      if (alg === 'HS256') {
        const secret = options.secret ?? this.secret;
        if (!secret) throw new UnauthorizedException('HS256 verification secret is not configured');
        const expected = crypto.createHmac('sha256', secret).update(signingInput).digest();
        valid = safeEqualBuffers(sigBuf, expected);
      } else if (alg === 'RS256') {
        const pub = options.publicKey ?? this.publicKey;
        if (!pub) throw new UnauthorizedException('RS256 verification publicKey is not configured');
        valid = crypto.verify('sha256', Buffer.from(signingInput, 'utf8'), pub, sigBuf);
      } else if (alg === 'EdDSA') {
        const pub = options.publicKey ?? this.publicKey;
        if (!pub) throw new UnauthorizedException('EdDSA verification publicKey is not configured');
        valid = crypto.verify(null, Buffer.from(signingInput, 'utf8'), pub, sigBuf);
      }
    } catch (err) {
      if (err instanceof UnauthorizedException) throw err;
      valid = false;
    }

    if (!valid) {
      throw new UnauthorizedException('Invalid JWT signature');
    }

    const payload = decodeJsonSegment(payloadB64);
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      throw new UnauthorizedException('Invalid JWT payload');
    }

    const nowSec = Math.floor(Date.now() / 1000);
    const tol = options.clockToleranceSec ?? this.clockToleranceSec;

    if (!options.ignoreExpiration && payload.exp !== undefined) {
      if (typeof payload.exp !== 'number' || nowSec >= payload.exp + tol) {
        throw new UnauthorizedException('JWT token has expired');
      }
    }

    if (payload.nbf !== undefined) {
      if (typeof payload.nbf !== 'number' || nowSec + tol < payload.nbf) {
        throw new UnauthorizedException('JWT token is not yet active');
      }
    }

    const expectedIss = options.issuer ?? this.defaultIssuer;
    if (expectedIss !== undefined && payload.iss !== expectedIss) {
      throw new UnauthorizedException('Invalid JWT issuer');
    }

    const expectedAud = options.audience ?? this.defaultAudience;
    if (expectedAud !== undefined) {
      const reqAuds = Array.isArray(expectedAud) ? expectedAud : [expectedAud];
      const tokenAuds = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
      const matched = reqAuds.some((a) => tokenAuds.includes(a));
      if (!matched) {
        throw new UnauthorizedException('Invalid JWT audience');
      }
    }

    return /** @type {T} */ (payload);
  }

  /**
   * Decode a JWT without verifying its signature (for inspection/debugging only — NEVER trust for auth!).
   * @param {string} token
   * @returns {{ header: any, payload: any } | null}
   */
  decode(token) {
    if (typeof token !== 'string') return null;
    const parts = token.split('.');
    if (parts.length !== 3) return null;
    try {
      return {
        header: decodeJsonSegment(parts[0]),
        payload: decodeJsonSegment(parts[1]),
      };
    } catch {
      return null;
    }
  }
}

const EVEN_HEX_RE = /^(?:[0-9a-f]{2})+$/i;
const MIN_SCRYPT_N = 1024;
const MAX_SCRYPT_N = 1048576;
const MAX_SCRYPT_R = 64;
const MAX_SCRYPT_P = 16;

/**
 * Password hashing service built on `node:crypto.scrypt` + 16-byte random salt + `timingSafeEqual`.
 */
export class PasswordService {
  /**
   * @param {{ N?: number, r?: number, p?: number, keyLength?: number, saltBytes?: number, maxmem?: number }} [options]
   */
  constructor(options = {}) {
    this.N = options.N ?? 16384;
    this.r = options.r ?? 8;
    this.p = options.p ?? 1;
    this.keyLength = options.keyLength ?? 64;
    this.saltBytes = options.saltBytes ?? 16;
    this.maxmem = options.maxmem ?? 256 * 1024 * 1024;
  }

  /**
   * Hash a plaintext password with a unique 16-byte cryptographic random salt.
   * @param {string} password
   * @returns {Promise<string>}
   */
  async hash(password) {
    if (typeof password !== 'string' || password.length === 0) {
      throw new TypeError('PasswordService.hash(password) requires a non-empty string.');
    }
    const requiredMem = 128 * this.r * (this.N + this.p + 2);
    if (requiredMem > this.maxmem) {
      throw new RangeError(
        `PasswordService scrypt memory requirement (${requiredMem} bytes) exceeds configured maxmem (${this.maxmem} bytes).`
      );
    }
    const scryptMaxmem = Math.max(64 * 1024 * 1024, requiredMem + 1024 * 1024);
    const salt = crypto.randomBytes(this.saltBytes);
    const derived = await new Promise((resolve, reject) => {
      crypto.scrypt(
        password,
        salt,
        this.keyLength,
        { N: this.N, r: this.r, p: this.p, maxmem: scryptMaxmem },
        (err, key) => (err ? reject(err) : resolve(key))
      );
    });
    return `scrypt$${this.N}$${this.r}$${this.p}$${salt.toString('hex')}$${/** @type {Buffer} */ (derived).toString('hex')}`;
  }

  /**
   * Verify a plaintext password against a stored `scrypt$...` hash in constant time.
   * @param {string} password
   * @param {string} storedHash
   * @returns {Promise<boolean>}
   */
  async verify(password, storedHash) {
    if (typeof password !== 'string' || typeof storedHash !== 'string') return false;
    const parts = storedHash.split('$');
    if (parts.length !== 6 || parts[0] !== 'scrypt') return false;

    const N = Number(parts[1]);
    const r = Number(parts[2]);
    const p = Number(parts[3]);
    if (
      !Number.isInteger(N) ||
      N < MIN_SCRYPT_N ||
      N > MAX_SCRYPT_N ||
      (N & (N - 1)) !== 0 ||
      !Number.isInteger(r) ||
      r < 1 ||
      r > MAX_SCRYPT_R ||
      !Number.isInteger(p) ||
      p < 1 ||
      p > MAX_SCRYPT_P
    ) {
      return false;
    }

    if (!EVEN_HEX_RE.test(parts[4]) || !EVEN_HEX_RE.test(parts[5])) {
      return false;
    }

    const salt = Buffer.from(parts[4], 'hex');
    const expected = Buffer.from(parts[5], 'hex');
    if (salt.length < 8 || salt.length > 256 || expected.length < 16 || expected.length > 512) {
      return false;
    }

    const requiredMem = 128 * r * (N + p + 2);
    if (requiredMem > this.maxmem) {
      return false;
    }
    const scryptMaxmem = Math.max(64 * 1024 * 1024, requiredMem + 1024 * 1024);

    try {
      const derived = await new Promise((resolve, reject) => {
        crypto.scrypt(
          password,
          salt,
          expected.length,
          { N, r, p, maxmem: scryptMaxmem },
          (err, key) => (err ? reject(err) : resolve(key))
        );
      });
      return safeEqualBuffers(/** @type {Buffer} */ (derived), expected);
    } catch {
      return false;
    }
  }
}

/**
 * Sign a cookie value with HMAC-SHA256 (`<value>.<mac>`).
 * @param {string} value
 * @param {string | Buffer} secret
 * @returns {string}
 */
export function signCookieValue(value, secret) {
  if (!secret) throw new Error('signCookieValue requires a non-empty secret.');
  const mac = crypto.createHmac('sha256', secret).update(String(value)).digest('base64url');
  return `${value}.${mac}`;
}

/**
 * Verify an HMAC-signed cookie value using `crypto.timingSafeEqual`.
 * Returns the original value if valid, or `null` if tampered/invalid.
 * @param {string | undefined} signedValue
 * @param {string | Buffer} secret
 * @returns {string | null}
 */
export function verifySignedCookie(signedValue, secret) {
  if (typeof signedValue !== 'string' || !secret) return null;
  const lastDot = signedValue.lastIndexOf('.');
  if (lastDot <= 0) return null;
  const rawVal = signedValue.slice(0, lastDot);
  const providedMac = signedValue.slice(lastDot + 1);
  if (!providedMac) return null;
  const expectedMac = crypto.createHmac('sha256', secret).update(rawVal).digest('base64url');
  const a = Buffer.from(providedMac, 'utf8');
  const b = Buffer.from(expectedMac, 'utf8');
  return safeEqualBuffers(a, b) ? rawVal : null;
}

/**
 * Set an HMAC-signed `HttpOnly; SameSite=Lax` cookie on an `ExecutionContext`.
 * @param {import('./pipeline.js').ExecutionContext} ctx
 * @param {string} name
 * @param {string} value
 * @param {string | Buffer} secret
 * @param {Parameters<import('./pipeline.js').ExecutionContext['setCookie']>[2]} [options]
 */
export function setSignedCookie(ctx, name, value, secret, options = {}) {
  const signed = signCookieValue(value, secret);
  ctx.setCookie(name, signed, {
    httpOnly: true,
    sameSite: 'Lax',
    secure: process.env.NODE_ENV === 'production',
    ...options,
  });
}

/**
 * Read and verify an HMAC-signed cookie from an `ExecutionContext`.
 * @param {import('./pipeline.js').ExecutionContext} ctx
 * @param {string} name
 * @param {string | Buffer} secret
 * @returns {string | null}
 */
export function getSignedCookie(ctx, name, secret) {
  const raw = ctx?.cookies?.[name];
  return verifySignedCookie(raw, secret);
}

// ============================================================================
// Declarative RBAC Helpers & AuthGuard
// ============================================================================

/**
 * Check whether a user object carries a given role.
 * @param {any} user
 * @param {string} role
 * @returns {boolean}
 */
function userHasRole(user, role) {
  if (!user) return false;
  if (typeof user.hasRole === 'function') return Boolean(user.hasRole(role));
  if (Array.isArray(user.roles) && user.roles.includes(role)) return true;
  if (user.roles instanceof Set && user.roles.has(role)) return true;
  if (typeof user.role === 'string' && user.role === role) return true;
  return false;
}

/**
 * Check whether a user object carries a given permission.
 * @param {any} user
 * @param {string} permission
 * @returns {boolean}
 */
function userHasPermission(user, permission) {
  if (!user) return false;
  if (typeof user.hasPermission === 'function') return Boolean(user.hasPermission(permission));
  if (Array.isArray(user.permissions) && user.permissions.includes(permission)) return true;
  if (user.permissions instanceof Set && user.permissions.has(permission)) return true;
  if (Array.isArray(user.scopes) && user.scopes.includes(permission)) return true;
  if (typeof user.scope === 'string' && user.scope.split(/\s+/).includes(permission)) return true;
  return false;
}

/**
 * Mark a route or controller as public (bypassing `AuthGuard`).
 * Works as `@Public()`, bare `@Public`, AND in `guards: [Public()]` / `meta: { isPublic: true }`.
 * @param {...any} args
 */
export function Public(...args) {
  function publicGuardAndDecorator(target, propertyKey) {
    if (target && (typeof target === 'function' || typeof target === 'object')) {
      setRouteCustomMeta(target, ROUTE_META_KEYS.PUBLIC, true, propertyKey);
    }
  }
  publicGuardAndDecorator.displayName = 'Public';
  publicGuardAndDecorator.isPublic = true;
  publicGuardAndDecorator[ROUTE_META_KEYS.PUBLIC] = true;
  publicGuardAndDecorator.canActivate = () => true;

  if (args.length > 0) {
    const [target, propertyKey] = args;
    const isDirectClass = typeof target === 'function' && args.length === 1;
    const isDirectMember =
      args.length >= 2 &&
      target &&
      (typeof target === 'function' || (typeof target === 'object' && target.constructor !== Object)) &&
      (typeof propertyKey === 'string' || typeof propertyKey === 'symbol');
    if (isDirectClass || isDirectMember) {
      publicGuardAndDecorator(target, propertyKey);
      return;
    }
  }
  return publicGuardAndDecorator;
}

/**
 * Require that the authenticated user has at least one of the listed roles.
 * Works both as `guards: [RequireRoles('ADMIN', 'MANAGER')]` AND as `@RequireRoles(...)` decorator.
 * @param {...string} roles
 */
export function RequireRoles(...roles) {
  const flatRoles = roles.flat().filter(Boolean);
  function rolesGuardAndDecorator(target, propertyKey) {
    if (target && (typeof target === 'function' || typeof target === 'object')) {
      setRouteCustomMeta(target, ROUTE_META_KEYS.ROLES, flatRoles, propertyKey);
    }
  }
  rolesGuardAndDecorator.displayName = `RequireRoles(${flatRoles.join(',')})`;
  rolesGuardAndDecorator.requiredRoles = flatRoles;
  rolesGuardAndDecorator.canActivate = (ctx) => {
    if (ctx.getMetadata(ROUTE_META_KEYS.PUBLIC)) return true;
    const user = ctx.user;
    if (!user) throw new UnauthorizedException('Authentication required');
    const ok = flatRoles.some((r) => userHasRole(user, r));
    if (!ok) {
      throw new ForbiddenException(`Missing required role (one of: ${flatRoles.join(', ')})`);
    }
    return true;
  };
  return rolesGuardAndDecorator;
}

/**
 * Require that the authenticated user possesses ALL listed permissions.
 * Works both as `guards: [RequirePermissions('orders.read')]` AND as `@RequirePermissions(...)` decorator.
 * @param {...string} permissions
 */
export function RequirePermissions(...permissions) {
  const flatPerms = permissions.flat().filter(Boolean);
  function permsGuardAndDecorator(target, propertyKey) {
    if (target && (typeof target === 'function' || typeof target === 'object')) {
      setRouteCustomMeta(target, ROUTE_META_KEYS.PERMISSIONS, flatPerms, propertyKey);
    }
  }
  permsGuardAndDecorator.displayName = `RequirePermissions(${flatPerms.join(',')})`;
  permsGuardAndDecorator.requiredPermissions = flatPerms;
  permsGuardAndDecorator.canActivate = (ctx) => {
    if (ctx.getMetadata(ROUTE_META_KEYS.PUBLIC)) return true;
    const user = ctx.user;
    if (!user) throw new UnauthorizedException('Authentication required');
    const missing = flatPerms.filter((p) => !userHasPermission(user, p));
    if (missing.length > 0) {
      throw new ForbiddenException(`Missing required permission(s): ${missing.join(', ')}`);
    }
    return true;
  };
  return permsGuardAndDecorator;
}

/**
 * Require that the authenticated user possesses AT LEAST ONE of the listed permissions.
 * Works both as `guards: [RequireAnyPermission('orders.read', 'orders.admin')]` AND as decorator.
 * @param {...string} permissions
 */
export function RequireAnyPermission(...permissions) {
  const flatPerms = permissions.flat().filter(Boolean);
  function anyPermsGuardAndDecorator(target, propertyKey) {
    if (target && (typeof target === 'function' || typeof target === 'object')) {
      setRouteCustomMeta(target, ROUTE_META_KEYS.ANY_PERMISSIONS, flatPerms, propertyKey);
    }
  }
  anyPermsGuardAndDecorator.displayName = `RequireAnyPermission(${flatPerms.join(',')})`;
  anyPermsGuardAndDecorator.requiredAnyPermissions = flatPerms;
  anyPermsGuardAndDecorator.canActivate = (ctx) => {
    if (ctx.getMetadata(ROUTE_META_KEYS.PUBLIC)) return true;
    const user = ctx.user;
    if (!user) throw new UnauthorizedException('Authentication required');
    const ok = flatPerms.some((p) => userHasPermission(user, p));
    if (!ok) {
      throw new ForbiddenException(`Missing required permission (any of: ${flatPerms.join(', ')})`);
    }
    return true;
  };
  return anyPermsGuardAndDecorator;
}

/**
 * Built-in JWT + RBAC Authentication Guard (`AuthGuard`).
 * Honors `@Public()` / `public: true`, verifies Bearer token or configured cookie via `JwtService`,
 * populates `ctx.user` (and `RequestContext.user` / `tenantId`), and enforces declarative
 * `roles`, `permissions`, and `anyPermissions` route metadata.
 */
export class AuthGuard {
  constructor() {
    this.jwtService = inject(JwtService, { optional: true });
    this.options = inject(AUTH_OPTIONS, { optional: true }) || {};
  }

  /**
   * @param {import('./pipeline.js').ExecutionContext} ctx
   * @returns {Promise<boolean>}
   */
  async canActivate(ctx) {
    if (ctx.getMetadata(ROUTE_META_KEYS.PUBLIC)) {
      return true;
    }

    let token = null;
    const authHeader = ctx.getHeader('authorization');
    if (authHeader && /^Bearer\s+/i.test(authHeader)) {
      token = authHeader.replace(/^Bearer\s+/i, '').trim();
    } else if (this.options.cookieName && ctx.cookies?.[this.options.cookieName]) {
      const rawCookie = ctx.cookies[this.options.cookieName];
      token = this.options.cookieSecret
        ? verifySignedCookie(rawCookie, this.options.cookieSecret)
        : rawCookie;
    }

    if (!token) {
      throw new UnauthorizedException('Missing Bearer token');
    }
    if (!this.jwtService) {
      throw new UnauthorizedException('JwtService is not configured. Import AuthModule.forRoot(...).');
    }

    const payload = this.jwtService.verify(token);
    const user = typeof this.options.validateUser === 'function'
      ? await this.options.validateUser(payload, ctx)
      : payload;

    if (!user) {
      throw new UnauthorizedException('Invalid authenticated principal');
    }

    ctx.user = user;
    if (user.tenantId && !ctx.tenantId) {
      ctx.tenantId = user.tenantId;
    }

    // Enforce declarative route metadata RBAC (from @RequireRoles / @RequirePermissions / route meta)
    // Role groups are ANDed across class/method/stacked scopes and ORed within each group.
    const roleGroups = ctx.getMetadata(ROUTE_META_KEYS.ROLE_GROUPS);
    if (Array.isArray(roleGroups) && roleGroups.length > 0) {
      for (const group of roleGroups) {
        if (Array.isArray(group) && group.length > 0 && !group.some((r) => userHasRole(user, r))) {
          throw new ForbiddenException(`Missing required role (one of: ${group.join(', ')})`);
        }
      }
    } else {
      const requiredRoles = ctx.getMetadata(ROUTE_META_KEYS.ROLES);
      if (Array.isArray(requiredRoles) && requiredRoles.length > 0) {
        if (!requiredRoles.some((r) => userHasRole(user, r))) {
          throw new ForbiddenException(`Missing required role (one of: ${requiredRoles.join(', ')})`);
        }
      }
    }

    const requiredPerms = ctx.getMetadata(ROUTE_META_KEYS.PERMISSIONS);
    if (Array.isArray(requiredPerms) && requiredPerms.length > 0) {
      const missing = requiredPerms.filter((p) => !userHasPermission(user, p));
      if (missing.length > 0) {
        throw new ForbiddenException(`Missing required permission(s): ${missing.join(', ')}`);
      }
    }

    const anyPermGroups = ctx.getMetadata(ROUTE_META_KEYS.ANY_PERMISSION_GROUPS);
    if (Array.isArray(anyPermGroups) && anyPermGroups.length > 0) {
      for (const group of anyPermGroups) {
        if (Array.isArray(group) && group.length > 0 && !group.some((p) => userHasPermission(user, p))) {
          throw new ForbiddenException(`Missing required permission (any of: ${group.join(', ')})`);
        }
      }
    } else {
      const anyPerms = ctx.getMetadata(ROUTE_META_KEYS.ANY_PERMISSIONS);
      if (Array.isArray(anyPerms) && anyPerms.length > 0) {
        if (!anyPerms.some((p) => userHasPermission(user, p))) {
          throw new ForbiddenException(`Missing required permission (any of: ${anyPerms.join(', ')})`);
        }
      }
    }

    return true;
  }
}

/**
 * Batteries-included `AuthModule` (`forRoot` / `forRootAsync`).
 */
export const AuthModule = {
  /**
   * @param {{
   *   jwt?: ConstructorParameters<typeof JwtService>[0],
   *   password?: ConstructorParameters<typeof PasswordService>[0],
   *   cookieName?: string,
   *   cookieSecret?: string | Buffer,
   *   validateUser?: (payload: any, ctx: any) => any | Promise<any>,
   *   global?: boolean,
   * }} [options]
   */
  forRoot(options = {}) {
    const isGlobal = options.global ?? true;
    const jwtService = new JwtService(options.jwt || {});
    const passwordService = new PasswordService(options.password || {});

    return {
      module: defineModule({ name: 'AuthModule', global: isGlobal }),
      global: isGlobal,
      providers: [
        { provide: AUTH_OPTIONS, useValue: options },
        { provide: JwtService, useValue: jwtService },
        { provide: PasswordService, useValue: passwordService },
        AuthGuard,
      ],
      exports: [AUTH_OPTIONS, JwtService, PasswordService, AuthGuard],
    };
  },

  /**
   * @param {{
   *   imports?: any[],
   *   inject?: any[],
   *   useFactory: (...args: any[]) => any | Promise<any>,
   *   global?: boolean,
   * }} asyncOptions
   */
  forRootAsync(asyncOptions) {
    const isGlobal = asyncOptions.global ?? true;
    return {
      module: defineModule({ name: 'AuthModule', global: isGlobal }),
      global: isGlobal,
      imports: asyncOptions.imports || [],
      providers: [
        {
          provide: AUTH_OPTIONS,
          inject: asyncOptions.inject || [],
          useFactory: asyncOptions.useFactory,
        },
        {
          provide: JwtService,
          inject: [AUTH_OPTIONS],
          useFactory: (opts) => new JwtService(opts?.jwt || {}),
        },
        {
          provide: PasswordService,
          inject: [AUTH_OPTIONS],
          useFactory: (opts) => new PasswordService(opts?.password || {}),
        },
        AuthGuard,
      ],
      exports: [AUTH_OPTIONS, JwtService, PasswordService, AuthGuard],
    };
  },
};
