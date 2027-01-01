// @ts-check
/**
 * Targeted regression tests for @nulweld/server review findings:
 * - H-1: Duplicate `Authorization` header smuggling on WebSocket upgrades & HTTP/2 HTTP/1.1 fallback
 * - M-1: `register.mjs` & `decorator-compiler.mjs` scanner bugs (regex literals, quoted template braces,
 *        `\r`/`\u2028`/`\u2029` line terminators)
 * - M-2: Concurrent async instantiation race in `ModuleContainer.resolvePipelineComponentAsync`
 * - L-1: Uncancelled SSE `ReadableStream` body during graceful shutdown in `NodeHttpAdapter` & `NodeHttp2Adapter`
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import http2 from 'node:http2';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import tls from 'node:tls';
import { pathToFileURL } from 'node:url';

import {
  AuthGuard,
  AuthModule,
  Injectable,
  JwtService,
  NodeHttp2Adapter,
  NodeHttpAdapter,
  Scope,
  WS_OPCODES,
  computeWebSocketAccept,
  createServer,
  createToken,
  defineController,
  defineGateway,
  defineModule,
  requestContextStorage,
  route,
} from '../../packages/server/index.js';
import {
  compileDecorators,
  hasCodeDecorator,
  transformDecoratorsDetailed,
} from '../../packages/server/decorator-compiler.mjs';
import { registerDecoratorHooks } from '../../packages/server/register.mjs';

/**
 * Zero-dependency self-signed X.509 v3 certificate generator for TLS + ALPN tests.
 * @returns {{ key: string, cert: string }}
 */
function createSelfSignedTlsCert() {
  const encodeLen = (n) => {
    if (n < 0x80) return Buffer.from([n]);
    if (n < 0x100) return Buffer.from([0x81, n]);
    return Buffer.from([0x82, (n >> 8) & 0xff, n & 0xff]);
  };
  const tag = (t, body) => Buffer.concat([Buffer.from([t]), encodeLen(body.length), body]);
  const seq = (...parts) => tag(0x30, Buffer.concat(parts));
  const set = (...parts) => tag(0x31, Buffer.concat(parts));
  const int = (buf) => tag(0x02, buf[0] & 0x80 ? Buffer.concat([Buffer.from([0]), buf]) : buf);
  const oid = (bytes) => tag(0x06, Buffer.from(bytes));
  const nul = () => Buffer.from([0x05, 0x00]);
  const utf8 = (s) => tag(0x0c, Buffer.from(s, 'utf8'));
  const utc = (d) => {
    const pad = (n) => String(n).padStart(2, '0');
    const s =
      pad(d.getUTCFullYear() % 100) +
      pad(d.getUTCMonth() + 1) +
      pad(d.getUTCDate()) +
      pad(d.getUTCHours()) +
      pad(d.getUTCMinutes()) +
      pad(d.getUTCSeconds()) +
      'Z';
    return tag(0x17, Buffer.from(s, 'ascii'));
  };
  const bits = (buf) => tag(0x03, Buffer.concat([Buffer.from([0]), buf]));

  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'der' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });

  const sha256WithRsa = seq(oid([0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x0b]), nul());
  const subject = seq(set(seq(oid([0x55, 0x04, 0x03]), utf8('127.0.0.1'))));
  const now = Date.now();
  const notBefore = new Date(now - 24 * 60 * 60 * 1000);
  const notAfter = new Date(now + 365 * 24 * 60 * 60 * 1000);
  const serial = crypto.randomBytes(8);
  serial[0] = serial[0] & 0x7f;
  if (serial[0] === 0) serial[0] = 1;

  const tbs = seq(
    tag(0xa0, int(Buffer.from([2]))),
    int(serial),
    sha256WithRsa,
    subject,
    seq(utc(notBefore), utc(notAfter)),
    subject,
    publicKey,
  );
  const signature = crypto.sign('sha256', tbs, privateKey);
  const der = seq(tbs, sha256WithRsa, bits(signature));
  const pemBody = der.toString('base64').match(/.{1,64}/g)?.join('\n') || '';
  const cert = `-----BEGIN CERTIFICATE-----\n${pemBody}\n-----END CERTIFICATE-----\n`;
  return { key: String(privateKey), cert };
}

/**
 * Perform a raw TCP WebSocket HTTP/1.1 upgrade with arbitrary raw header lines
 * and capture either the HTTP rejection status or the 101 handshake + first WS frame.
 * @param {number} port
 * @param {string} reqPath
 * @param {string[]} extraHeaderLines
 * @returns {Promise<{ statusCode: number, firstFrame: { opcode: number, closeCode: number | null, closeReason: string, text: string | null } | null, socket: net.Socket }>}
 */
function rawWsUpgrade(port, reqPath, extraHeaderLines = []) {
  return new Promise((resolve, reject) => {
    const key = crypto.randomBytes(16).toString('base64');
    const expectedAccept = computeWebSocketAccept(key);
    const socket = net.connect({ host: '127.0.0.1', port }, () => {
      const lines = [
        `GET ${reqPath} HTTP/1.1`,
        `Host: 127.0.0.1:${port}`,
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Key: ${key}`,
        'Sec-WebSocket-Version: 13',
        ...extraHeaderLines,
        '',
        '',
      ];
      socket.write(lines.join('\r\n'));
    });

    let settled = false;
    let upgraded = false;
    let statusCode = 0;
    let rawBuf = Buffer.alloc(0);
    let frameBuf = Buffer.alloc(0);

    const finish = (val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(val);
    };

    const timer = setTimeout(() => {
      socket.destroy();
      finish({ statusCode, firstFrame: null, socket });
    }, 2000);

    const tryParseFirstFrame = () => {
      if (frameBuf.length < 2) return false;
      const opcode = frameBuf[0] & 0x0f;
      let len = frameBuf[1] & 0x7f;
      let offset = 2;
      if (len === 126) {
        if (frameBuf.length < 4) return false;
        len = frameBuf.readUInt16BE(2);
        offset = 4;
      } else if (len === 127) {
        if (frameBuf.length < 10) return false;
        len = Number(frameBuf.readBigUInt64BE(2));
        offset = 10;
      }
      if (frameBuf.length < offset + len) return false;
      const payload = frameBuf.subarray(offset, offset + len);
      const closeCode = opcode === WS_OPCODES.CLOSE && payload.length >= 2 ? payload.readUInt16BE(0) : null;
      const closeReason = opcode === WS_OPCODES.CLOSE && payload.length > 2 ? payload.subarray(2).toString('utf8') : '';
      const text = opcode === WS_OPCODES.TEXT ? payload.toString('utf8') : null;
      finish({
        statusCode,
        firstFrame: { opcode, closeCode, closeReason, text },
        socket,
      });
      return true;
    };

    socket.on('data', (chunk) => {
      if (!upgraded) {
        rawBuf = Buffer.concat([rawBuf, chunk]);
        const sep = rawBuf.indexOf('\r\n\r\n');
        if (sep === -1) return;
        const head = rawBuf.subarray(0, sep).toString('utf8');
        const rest = rawBuf.subarray(sep + 4);
        statusCode = Number(head.split('\r\n', 1)[0].split(' ')[1]);
        upgraded = true;
        if (statusCode !== 101) {
          finish({ statusCode, firstFrame: null, socket });
          return;
        }
        assert.ok(head.includes(`Sec-WebSocket-Accept: ${expectedAccept}`));
        frameBuf = Buffer.concat([frameBuf, rest]);
        tryParseFirstFrame();
      } else {
        frameBuf = Buffer.concat([frameBuf, chunk]);
        tryParseFirstFrame();
      }
    });

    socket.on('close', () => {
      finish({ statusCode, firstFrame: null, socket });
    });

    socket.once('error', (err) => {
      if (!settled) {
        clearTimeout(timer);
        settled = true;
        reject(err);
      }
    });
  });
}

/**
 * Send a raw HTTP/1.1 request over TLS negotiating ALPN `http/1.1`.
 * @param {number} port
 * @param {string} rawReq
 * @returns {Promise<{ alpn: string, statusCode: number, body: string }>}
 */
function sendTlsHttp1(port, rawReq) {
  return new Promise((resolve, reject) => {
    const sock = tls.connect({
      host: '127.0.0.1',
      port,
      ALPNProtocols: ['http/1.1'],
      rejectUnauthorized: false,
    });
    const chunks = [];
    let alpn = '';
    const timer = setTimeout(() => {
      sock.destroy();
      reject(new Error('TLS HTTP/1.1 request timed out'));
    }, 3000);

    sock.on('secureConnect', () => {
      alpn = String(sock.alpnProtocol || '');
      sock.write(rawReq);
    });
    sock.on('data', (c) => chunks.push(c));
    sock.on('close', () => {
      clearTimeout(timer);
      const raw = Buffer.concat(chunks).toString('utf8');
      const sep = raw.indexOf('\r\n\r\n');
      const head = sep === -1 ? raw : raw.slice(0, sep);
      const body = sep === -1 ? '' : raw.slice(sep + 4);
      const m = /^HTTP\/1\.[01]\s+(\d{3})/.exec(head);
      resolve({ alpn, statusCode: m ? Number(m[1]) : 0, body });
    });
    sock.once('error', (err) => {
      clearTimeout(timer);
      if (chunks.length > 0) {
        const raw = Buffer.concat(chunks).toString('utf8');
        const sep = raw.indexOf('\r\n\r\n');
        const head = sep === -1 ? raw : raw.slice(0, sep);
        const body = sep === -1 ? '' : raw.slice(sep + 4);
        const m = /^HTTP\/1\.[01]\s+(\d{3})/.exec(head);
        resolve({ alpn, statusCode: m ? Number(m[1]) : 0, body });
      } else {
        reject(err);
      }
    });
  });
}

describe('@nulweld/server — Review Fixes Batch 8 (H-1, M-1, M-2, L-1)', () => {
  // ==========================================================================
  // H-1: Duplicate Authorization smuggling on WS upgrades & HTTP/2 HTTP/1.1 fallback
  // ==========================================================================
  it('H-1: rejects duplicate Authorization headers on WS upgrades (guards: [AuthGuard] and authenticate()) AND NodeHttp2Adapter allowHTTP1 fallback', async () => {
    const JWT_SECRET = 'batch8-h1-duplicate-auth-secret-0123456789';
    let guardedConnects = 0;
    let authFnConnects = 0;
    /** @type {string[]} */
    const seenAuthTokens = [];

    const GuardedWs = defineGateway('/ws/guarded', {
      heartbeatIntervalMs: 0,
      guards: [AuthGuard],
      onConnect(client) {
        guardedConnects += 1;
        client.send(JSON.stringify({ ok: true, sub: client.user?.sub }));
      },
    });

    const AuthenticateWs = defineGateway('/ws/authfn', {
      heartbeatIntervalMs: 0,
      authenticate(token) {
        seenAuthTokens.push(token);
        return token === 'valid-ws-token' ? { id: 'u-ws' } : null;
      },
      onConnect(client) {
        authFnConnects += 1;
        client.send(JSON.stringify({ ok: true, id: client.user?.id }));
      },
    });

    const wsApp = await createServer(
      defineModule({
        name: 'H1WsMod',
        imports: [AuthModule.forRoot({ jwt: { secret: JWT_SECRET } })],
        gateways: [GuardedWs, AuthenticateWs],
      }),
      { accessLog: false, shutdownHooks: false, logger: { level: 'silent' } },
    );

    const ProtectedCtrl = defineController('/h1', {
      setup() {
        return {
          secret: route.get('/secret', {
            guards: [AuthGuard],
            handler: (ctx) => ({ sub: ctx.user?.sub, host: ctx.getHeader('host') }),
          }),
        };
      },
    });

    const tlsCreds = createSelfSignedTlsCert();
    const h2Adapter = new NodeHttp2Adapter({ tls: tlsCreds, allowHTTP1: true });
    const h2App = await createServer(
      defineModule({
        name: 'H1H2Mod',
        imports: [AuthModule.forRoot({ jwt: { secret: JWT_SECRET } })],
        controllers: [ProtectedCtrl],
      }),
      { adapter: h2Adapter, accessLog: false, shutdownHooks: false, logger: { level: 'silent' } },
    );

    const wsJwt = wsApp.get(JwtService);
    const validJwt = wsJwt.sign({ sub: 'alice' });
    const h2Jwt = h2App.get(JwtService).sign({ sub: 'bob' });

    const wsInfo = await wsApp.listen(0, '127.0.0.1');
    const h2Info = await h2App.listen(0, '127.0.0.1');

    try {
      // 1a. WS gateway with `guards: [AuthGuard]` — duplicate Authorization must be rejected with HTTP 401
      const dupGuarded = await rawWsUpgrade(wsInfo.port, '/ws/guarded', [
        `Authorization: Bearer ${validJwt}`,
        'Authorization: Bearer smuggled-second-token',
      ]);
      dupGuarded.socket.destroy();
      assert.equal(dupGuarded.statusCode, 401, 'WS guards:[AuthGuard] must reject duplicate Authorization with 401');
      assert.equal(guardedConnects, 0);

      // Control: single valid Authorization succeeds (101 + onConnect)
      const okGuarded = await rawWsUpgrade(wsInfo.port, '/ws/guarded', [
        `Authorization: Bearer ${validJwt}`,
      ]);
      try {
        assert.equal(okGuarded.statusCode, 101);
        assert.deepEqual(JSON.parse(okGuarded.firstFrame?.text || '{}'), { ok: true, sub: 'alice' });
        assert.equal(guardedConnects, 1);
      } finally {
        okGuarded.socket.destroy();
      }

      // 1b. WS gateway with `authenticate(token)` — duplicate Authorization must fail closed (close 4001, no onConnect)
      const dupAuthFn = await rawWsUpgrade(wsInfo.port, '/ws/authfn', [
        'Authorization: Bearer valid-ws-token',
        'Authorization: Bearer smuggled-second-token',
      ]);
      try {
        assert.equal(dupAuthFn.statusCode, 101);
        assert.equal(dupAuthFn.firstFrame?.opcode, WS_OPCODES.CLOSE);
        assert.equal(dupAuthFn.firstFrame?.closeCode, 4001);
        assert.equal(authFnConnects, 0);
        assert.equal(seenAuthTokens.length, 0, 'authenticate() must not receive a smuggled duplicate Authorization header');
      } finally {
        dupAuthFn.socket.destroy();
      }

      // Control: single valid Authorization succeeds on authenticate() gateway
      const okAuthFn = await rawWsUpgrade(wsInfo.port, '/ws/authfn', [
        'Authorization: Bearer valid-ws-token',
      ]);
      try {
        assert.equal(okAuthFn.statusCode, 101);
        assert.deepEqual(JSON.parse(okAuthFn.firstFrame?.text || '{}'), { ok: true, id: 'u-ws' });
        assert.equal(authFnConnects, 1);
      } finally {
        okAuthFn.socket.destroy();
      }

      // 2a. NodeHttp2Adapter({ tls, allowHTTP1: true }) HTTP/1.1 fallback — duplicate Authorization must return 401
      const dupH1Res = await sendTlsHttp1(
        h2Info.port,
        [
          'GET /h1/secret HTTP/1.1',
          `Host: 127.0.0.1:${h2Info.port}`,
          `Authorization: Bearer ${h2Jwt}`,
          'Authorization: Bearer smuggled-second-token',
          'Connection: close',
          '',
          '',
        ].join('\r\n'),
      );
      assert.equal(dupH1Res.alpn, 'http/1.1');
      assert.equal(dupH1Res.statusCode, 401, 'NodeHttp2Adapter HTTP/1.1 fallback must reject duplicate Authorization with 401');

      // 2b. Control: single valid Authorization over HTTP/1.1 fallback succeeds with 200
      const okH1Res = await sendTlsHttp1(
        h2Info.port,
        [
          'GET /h1/secret HTTP/1.1',
          `Host: 127.0.0.1:${h2Info.port}`,
          `Authorization: Bearer ${h2Jwt}`,
          'Connection: close',
          '',
          '',
        ].join('\r\n'),
      );
      assert.equal(okH1Res.alpn, 'http/1.1');
      assert.equal(okH1Res.statusCode, 200);
      assert.equal(JSON.parse(okH1Res.body).sub, 'bob');

      // 2c. Control: native HTTP/2 over TLS with single valid Authorization succeeds (and populates host from :authority)
      const h2Client = http2.connect(`https://127.0.0.1:${h2Info.port}`, { rejectUnauthorized: false });
      try {
        const h2Res = await new Promise((resolve, reject) => {
          const req = h2Client.request({
            ':method': 'GET',
            ':path': '/h1/secret',
            authorization: `Bearer ${h2Jwt}`,
          });
          let status = 0;
          const chunks = [];
          req.on('response', (hdrs) => {
            status = Number(hdrs[':status']);
          });
          req.on('data', (c) => chunks.push(c));
          req.on('end', () => resolve({ status, body: Buffer.concat(chunks).toString('utf8') }));
          req.on('error', reject);
          req.end();
        });
        assert.equal(h2Res.status, 200);
        const parsed = JSON.parse(h2Res.body);
        assert.equal(parsed.sub, 'bob');
        assert.equal(parsed.host, `127.0.0.1:${h2Info.port}`);
      } finally {
        h2Client.close();
      }
    } finally {
      await wsApp.close({ drainTimeoutMs: 500 });
      await h2App.close({ drainTimeoutMs: 500 });
    }
  });

  // ==========================================================================
  // M-1: register.mjs & decorator-compiler.mjs scanner bugs
  // ==========================================================================
  it('M-1: handles regex literals, quoted/nested template braces, and all ECMAScript line terminators in register.mjs & decorator-compiler.mjs', async () => {
    // Part A: decorator-compiler.mjs LineTerminator handling (\u2028, \u2029, \r)
    for (const [label, sep] of [['LS \\u2028', '\u2028'], ['PS \\u2029', '\u2029'], ['CR \\r', '\r']]) {
      const src = `// ok${sep}@Injectable() export class A {}`;
      assert.equal(hasCodeDecorator(src), true, `hasCodeDecorator must detect @ after // comment + ${label}`);
      const detailed = transformDecoratorsDetailed(src, { filename: `m1-${label}.ts` });
      assert.equal(detailed.transformed, true, `transformDecoratorsDetailed must lower class after // comment + ${label}`);
      assert.equal(detailed.usesClassHelper, true);
      assert.equal(detailed.code.includes('@Injectable'), false);
    }

    // End-to-end compile & execute for `// ok\u2028@Injectable() export class A {}`
    const decoratorsUrl = new URL('../../packages/server/decorators.js', import.meta.url).href;
    const compiledJs = compileDecorators(
      `import { Injectable } from '${decoratorsUrl}';\n// ok\u2028@Injectable() export class LineSepService { ok = true; }`,
      'm1-linesep.ts',
      { importSource: decoratorsUrl },
    );
    const lineSepMod = await import(`data:text/javascript;base64,${Buffer.from(compiledJs, 'utf8').toString('base64')}`);
    assert.equal(new lineSepMod.LineSepService().ok, true);

    // Part B: register.mjs runtime import scanner (regex literals, template expressions, \u2028/\u2029/\r comments)
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nulweld-m1-scanner-'));
    try {
      const serverRuntimeFile = path.join(tmpDir, 'server-runtime-sentinel.mjs');
      const webRuntimeFile = path.join(tmpDir, 'web-runtime-sentinel.mjs');

      fs.writeFileSync(
        serverRuntimeFile,
        `export function __applyClassDecorators(decorators, target) {\n` +
          `  target.__runtime = 'server';\n` +
          `  return target;\n` +
          `}\n` +
          `export function __applyMemberDecorators() {}\n` +
          `export function __applyParamDecorators() {}\n`,
      );
      fs.writeFileSync(
        webRuntimeFile,
        `export function __applyClassDecorators(decorators, target) {\n` +
          `  target.__runtime = 'web';\n` +
          `  return target;\n` +
          `}\n` +
          `export function __applyMemberDecorators() {}\n` +
          `export function __applyParamDecorators() {}\n`,
      );

      registerDecoratorHooks({
        force: true,
        runtimeImport: pathToFileURL(serverRuntimeFile).href,
        webRuntimeImport: pathToFileURL(webRuntimeFile).href,
      });

      const cases = [
        {
          name: 'regex-charclass-comment-token.ts',
          expected: 'server',
          code: [
            `import { Component } from '@nulweld/web';`,
            `export const re = /[/*]/;`,
            `import { Controller } from "@nulweld/server";`,
            `void Component;`,
            `@Controller('/m1-regex')`,
            `export class RegexCtrl {}`,
          ].join('\n'),
        },
        {
          name: 'template-quoted-open-brace.ts',
          expected: 'server',
          code: [
            `import { Component } from '@nulweld/web';`,
            `export const s = \`\${'{'}\`;`,
            `import { Controller } from "@nulweld/server";`,
            `void Component;`,
            `@Controller('/m1-tpl-quote')`,
            `export class TplQuoteCtrl {}`,
          ].join('\n'),
        },
        {
          name: 'template-nested-and-comment-braces.ts',
          expected: 'server',
          code: [
            `import { Component } from '@nulweld/web';`,
            `export const s = \`\${\`{\${'}'}\` /* } */ // }\u2028 + /[}]/.source}\`;`,
            `import { Controller } from "@nulweld/server";`,
            `void Component;`,
            `@Controller('/m1-tpl-nested')`,
            `export class TplNestedCtrl {}`,
          ].join('\n'),
        },
        {
          name: 'line-comment-ls-2028.ts',
          expected: 'server',
          code:
            `import { Component } from '@nulweld/web';\n` +
            `// ok\u2028import { Controller } from "@nulweld/server";\n` +
            `void Component;\n` +
            `@Controller('/m1-ls')\n` +
            `export class LineSepCtrl {}\n`,
        },
        {
          name: 'line-comment-ps-2029.ts',
          expected: 'server',
          code:
            `import { Component } from '@nulweld/web';\n` +
            `// ok\u2029import { Controller } from "@nulweld/server";\n` +
            `void Component;\n` +
            `@Controller('/m1-ps')\n` +
            `export class ParaSepCtrl {}\n`,
        },
        {
          name: 'line-comment-cr-inside-import.ts',
          expected: 'server',
          code:
            `import { Component } from '@nulweld/web';\n` +
            `// ok\rimport // c\u2028{ Controller } // c2\rfrom "@nulweld/server";\n` +
            `void Component;\n` +
            `@Controller('/m1-cr')\n` +
            `export class CrCtrl {}\n`,
        },
        {
          name: 'web-only-with-fake-import-in-literals.ts',
          expected: 'web',
          code: [
            `import { Component } from '@nulweld/web';`,
            `export const fake1 = 'import { Controller } from "@nulweld/server";';`,
            `export const fake2 = \`\${'{' } import { Controller } from "@nulweld/server";\`;`,
            `export const fake3 = /import { Controller } from "@nulweld\\/server";/;`,
            `@Component({ tag: 'x-m1-web' })`,
            `export class WebOnlyCtrl {}`,
          ].join('\n'),
        },
      ];

      for (const tc of cases) {
        const filePath = path.join(tmpDir, tc.name);
        fs.writeFileSync(filePath, tc.code, 'utf8');
        const mod = await import(pathToFileURL(filePath).href);
        const exportedClass = Object.values(mod).find((v) => typeof v === 'function');
        assert.ok(exportedClass, `Expected exported class in ${tc.name}`);
        assert.equal(
          /** @type {any} */ (exportedClass).__runtime,
          tc.expected,
          `Expected ${tc.name} to compile against ${tc.expected} runtime`,
        );
      }
    } finally {
      // Restore default register hooks cleanly
      registerDecoratorHooks({ force: true });
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  // ==========================================================================
  // M-2: Concurrent async instantiation race in resolvePipelineComponentAsync
  // ==========================================================================
  it('M-2: deduplicates concurrent Scope.SINGLETON and Scope.REQUEST ad-hoc pipeline instantiations with async useFactory providers', async () => {
    const ASYNC_CONFIG_TOKEN = createToken('M2_ASYNC_CONFIG');
    let factoryCalls = 0;
    let singletonGuardCtors = 0;

    // Deliberately NOT registered in module.providers — resolved ad-hoc via resolvePipelineComponentAsync
    class AsyncSingletonGuard {
      static inject = [ASYNC_CONFIG_TOKEN];
      constructor(cfg) {
        singletonGuardCtors += 1;
        this.instanceId = singletonGuardCtors;
        this.cfg = cfg;
      }
      canActivate(ctx) {
        ctx.state.guardId = this.instanceId;
        ctx.state.cfgTag = this.cfg.tag;
        return true;
      }
    }
    Injectable({ scope: Scope.SINGLETON })(AsyncSingletonGuard);

    const Ctrl = defineController('/m2', {
      setup() {
        return {
          ping: route.get('/ping', {
            guards: [AsyncSingletonGuard],
            handler: (ctx) => ({ guardId: ctx.state.guardId, cfgTag: ctx.state.cfgTag }),
          }),
        };
      },
    });

    const app = await createServer(
      defineModule({
        name: 'M2ConcurrentGuardMod',
        providers: [
          {
            provide: ASYNC_CONFIG_TOKEN,
            scope: Scope.TRANSIENT,
            async useFactory() {
              factoryCalls += 1;
              await new Promise((r) => setTimeout(r, 25));
              return { tag: `cfg-${factoryCalls}` };
            },
          },
        ],
        controllers: [Ctrl],
      }),
      { accessLog: false, shutdownHooks: false, logger: { level: 'silent' } },
    );

    try {
      assert.equal(factoryCalls, 0);
      assert.equal(singletonGuardCtors, 0);

      // Fire 3 concurrent requests before the unregistered Scope.SINGLETON guard has been instantiated
      const responses = await Promise.all([
        app.fetch('/m2/ping'),
        app.fetch('/m2/ping'),
        app.fetch('/m2/ping'),
      ]);

      const bodies = await Promise.all(responses.map((r) => {
        assert.equal(r.status, 200);
        return r.json();
      }));

      assert.equal(factoryCalls, 1, 'async useFactory provider must be invoked exactly once');
      assert.equal(singletonGuardCtors, 1, 'unregistered Scope.SINGLETON guard must be instantiated exactly once');
      for (const body of bodies) {
        assert.deepEqual(body, { guardId: 1, cfgTag: 'cfg-1' });
      }

      // Also verify Scope.REQUEST concurrent ad-hoc deduplication within a single request vs isolation across requests
      const REQ_ASYNC_DEP = createToken('M2_REQ_ASYNC_DEP');
      let reqDepCalls = 0;
      let reqGuardCtors = 0;

      class AsyncRequestGuard {
        static inject = [REQ_ASYNC_DEP];
        constructor(dep) {
          reqGuardCtors += 1;
          this.id = reqGuardCtors;
          this.dep = dep;
        }
        canActivate() {
          return true;
        }
      }
      Injectable({ scope: Scope.REQUEST })(AsyncRequestGuard);

      const reqApp = await createServer(
        defineModule({
          name: 'M2ReqScopedMod',
          providers: [
            {
              provide: REQ_ASYNC_DEP,
              scope: Scope.REQUEST,
              async useFactory() {
                reqDepCalls += 1;
                await new Promise((r) => setTimeout(r, 15));
                return { depId: reqDepCalls };
              },
            },
          ],
        }),
        { accessLog: false, shutdownHooks: false, logger: { level: 'silent' } },
      );

      try {
        const rootMod = reqApp.container.rootModule;
        const makeReqStore = () => ({
          requestId: 'r',
          signal: new AbortController().signal,
          startTime: performance.now(),
          method: 'GET',
          pathname: '/m2',
          store: new Map(),
          requestScopedInstances: new Map(),
          requestScopedPending: new Map(),
        });

        const [pairA, pairB] = await Promise.all([
          requestContextStorage.run(makeReqStore(), () =>
            Promise.all([
              reqApp.container.resolvePipelineComponentAsync(AsyncRequestGuard, rootMod),
              reqApp.container.resolvePipelineComponentAsync(AsyncRequestGuard, rootMod),
            ]),
          ),
          requestContextStorage.run(makeReqStore(), () =>
            Promise.all([
              reqApp.container.resolvePipelineComponentAsync(AsyncRequestGuard, rootMod),
              reqApp.container.resolvePipelineComponentAsync(AsyncRequestGuard, rootMod),
            ]),
          ),
        ]);

        assert.strictEqual(pairA[0], pairA[1], 'concurrent Scope.REQUEST calls in same request must share 1 instance');
        assert.strictEqual(pairB[0], pairB[1], 'concurrent Scope.REQUEST calls in same request must share 1 instance');
        assert.notStrictEqual(pairA[0], pairB[0], 'distinct requests must receive distinct Scope.REQUEST instances');
        assert.equal(reqGuardCtors, 2, 'exactly 1 Scope.REQUEST guard per request (2 total)');
        assert.equal(reqDepCalls, 2, 'exactly 1 Scope.REQUEST async factory call per request (2 total)');
      } finally {
        await reqApp.close();
      }

      // Also verify transient async instantiation failure does not poison pending/cache maps (retry succeeds)
      const FLAKY_TOKEN = createToken('M2_FLAKY_DEP');
      let attempts = 0;
      class FlakyGuard {
        static inject = [FLAKY_TOKEN];
        constructor(dep) {
          this.dep = dep;
        }
        canActivate() {
          return true;
        }
      }
      Injectable({ scope: Scope.SINGLETON })(FlakyGuard);

      const flakyApp = await createServer(
        defineModule({
          name: 'M2FlakyMod',
          providers: [
            {
              provide: FLAKY_TOKEN,
              scope: Scope.TRANSIENT,
              async useFactory() {
                attempts += 1;
                await new Promise((r) => setTimeout(r, 10));
                if (attempts === 1) throw new Error('transient factory failure');
                return { ok: true };
              },
            },
          ],
        }),
        { accessLog: false, shutdownHooks: false, logger: { level: 'silent' } },
      );

      try {
        await assert.rejects(
          () => Promise.all([
            flakyApp.container.resolvePipelineComponentAsync(FlakyGuard, flakyApp.container.rootModule),
            flakyApp.container.resolvePipelineComponentAsync(FlakyGuard, flakyApp.container.rootModule),
          ]),
          /transient factory failure/,
        );
        const recovered = await flakyApp.container.resolvePipelineComponentAsync(FlakyGuard, flakyApp.container.rootModule);
        assert.deepEqual(recovered.dep, { ok: true });
      } finally {
        await flakyApp.close();
      }
    } finally {
      await app.close();
    }
  });

  // ==========================================================================
  // L-1: Uncancelled SSE ReadableStream body during graceful shutdown
  // ==========================================================================
  it('L-1: cancels SSE ReadableStream body when NodeHttpAdapter.close() or NodeHttp2Adapter.close() runs while SSE handler is in flight', async () => {
    // 1. NodeHttpAdapter
    {
      let enteredResolve;
      const entered = new Promise((r) => { enteredResolve = r; });
      let releaseHandler;
      const gate = new Promise((r) => { releaseHandler = r; });
      let cancelledResolve;
      const cancelled = new Promise((r) => { cancelledResolve = r; });
      let cancelCount = 0;

      const adapter = new NodeHttpAdapter();
      const info = await adapter.listen(async () => {
        enteredResolve();
        await gate;
        const stream = new ReadableStream({
          start() {},
          cancel() {
            cancelCount += 1;
            cancelledResolve();
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { 'content-type': 'text/event-stream; charset=utf-8' },
        });
      }, { port: 0, host: '127.0.0.1' });

      const clientReq = http.get(`http://127.0.0.1:${info.port}/sse`);
      clientReq.on('error', () => {});

      try {
        await entered;
        const closePromise = adapter.close({ drainTimeoutMs: 500 });
        releaseHandler();

        await Promise.race([
          cancelled,
          new Promise((_, rej) => setTimeout(() => rej(new Error('NodeHttpAdapter did not cancel SSE ReadableStream during shutdown')), 1500)),
        ]);
        await closePromise;
        assert.equal(cancelCount, 1);
      } finally {
        clientReq.destroy();
        await adapter.close({ drainTimeoutMs: 100 });
      }
    }

    // 2. NodeHttp2Adapter (cleartext h2c)
    {
      let enteredResolve;
      const entered = new Promise((r) => { enteredResolve = r; });
      let releaseHandler;
      const gate = new Promise((r) => { releaseHandler = r; });
      let cancelledResolve;
      const cancelled = new Promise((r) => { cancelledResolve = r; });
      let cancelCount = 0;

      const adapter = new NodeHttp2Adapter();
      const info = await adapter.listen(async () => {
        enteredResolve();
        await gate;
        const stream = new ReadableStream({
          start() {},
          cancel() {
            cancelCount += 1;
            cancelledResolve();
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { 'content-type': 'text/event-stream; charset=utf-8' },
        });
      }, { port: 0, host: '127.0.0.1' });

      const client = http2.connect(`http://127.0.0.1:${info.port}`);
      client.on('error', () => {});
      const streamReq = client.request({ ':path': '/sse' });
      streamReq.on('error', () => {});
      streamReq.end();

      try {
        await entered;
        const closePromise = adapter.close({ drainTimeoutMs: 500 });
        releaseHandler();

        await Promise.race([
          cancelled,
          new Promise((_, rej) => setTimeout(() => rej(new Error('NodeHttp2Adapter did not cancel SSE ReadableStream during shutdown')), 1500)),
        ]);
        await closePromise;
        assert.equal(cancelCount, 1);
      } finally {
        streamReq.destroy();
        client.destroy();
        await adapter.close({ drainTimeoutMs: 100 });
      }
    }
  });
});
