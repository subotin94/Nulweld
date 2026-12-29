import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  createServer,
  defineModule,
  defineController,
  route,
  Controller,
  Get,
  Post,
  Body,
  HttpCode,
  Redirect,
  Throttle,
  SkipThrottle,
  ThrottleGuard,
  ThrottlerException,
  createParamDecorator,
  applyDecorators,
  SetMetadata,
  ParseIntPipe,
  BadRequestException,
  HttpException,
  Logger,
  resolveClientIp,
  __applyClassDecorators,
  __applyMemberDecorators,
  __applyParamDecorators,
} from '../../packages/server/index.js';

/** Apply decorators the way the decorator compiler lowers them. */
function decorate(Class, classDecorators, members) {
  for (const [name, { method = [], params = [] }] of Object.entries(members)) {
    params.forEach((decs, index) => {
      if (decs.length) __applyParamDecorators(decs, Class.prototype, name, index);
    });
    __applyMemberDecorators(method, Class.prototype, name, Object.getOwnPropertyDescriptor(Class.prototype, name));
  }
  return __applyClassDecorators(classDecorators, Class);
}

const boot = (controllers, options) => createServer(defineModule({ name: 'ParityApp', controllers }), options);

describe('@Throttle / @SkipThrottle / ThrottleGuard', () => {
  class LimitedController {
    tight() {
      return { ok: true };
    }
    other() {
      return { ok: true };
    }
    free() {
      return { ok: true };
    }
  }
  decorate(LimitedController, [Controller('/t')], {
    tight: { method: [Get('/tight'), Throttle({ limit: 2, ttlMs: 60_000 })] },
    other: { method: [Get('/other')] },
    free: { method: [Get('/free'), SkipThrottle()] },
  });

  it('limits per client and per handler, with headers and a 429', async () => {
    const app = await boot([LimitedController]);
    app.useGlobalGuards(new ThrottleGuard({ limit: 3, ttlMs: 60_000 }));
    try {
      const first = await app.fetch('/t/tight');
      assert.equal(first.status, 200);
      assert.equal(first.headers.get('x-ratelimit-limit'), '2');
      assert.equal(first.headers.get('x-ratelimit-remaining'), '1');
      assert.ok(Number(first.headers.get('x-ratelimit-reset')) >= 1);
      assert.equal((await app.fetch('/t/tight')).status, 200);

      const blocked = await app.fetch('/t/tight');
      assert.equal(blocked.status, 429);
      assert.ok(Number(blocked.headers.get('retry-after')) >= 1);
      assert.equal(blocked.headers.get('x-ratelimit-remaining'), '0');
      assert.match((await blocked.json()).detail, /ThrottlerException: Too Many Requests/);

      // Another handler has its own budget (the guard default of 3).
      for (let i = 0; i < 3; i++) assert.equal((await app.fetch('/t/other')).status, 200);
      assert.equal((await app.fetch('/t/other')).status, 429);

      // Another client is not affected; @SkipThrottle is never limited.
      assert.equal((await app.fetch('/t/tight', {}, { ip: '10.0.0.9' })).status, 200);
      for (let i = 0; i < 6; i++) assert.equal((await app.fetch('/t/free')).status, 200);
    } finally {
      await app.close();
    }
  });

  it('validates options and exposes ThrottlerException', () => {
    assert.throws(() => Throttle({ limit: 5 }), /ttlMs/);
    assert.throws(() => Throttle({ limit: -1, ttlMs: 1000 }), /limit/);
    assert.doesNotThrow(() => Throttle({ default: { limit: 5, ttl: 1000 } }));
    const err = new ThrottlerException();
    assert.equal(err.status, 429);
    new ThrottleGuard().onModuleDestroy();
  });
});

describe('createParamDecorator, @Redirect, applyDecorators', () => {
  const CurrentUser = createParamDecorator((field, ctx) => {
    const user = { id: '42', name: ctx.getHeader('x-user') || 'anon' };
    return field ? user[field] : user;
  });
  const AsyncValue = createParamDecorator(async () => 'later');
  const Audited = (action) => applyDecorators(SetMetadata('audit', action), HttpCode(202));

  class ParamController {
    me(user, id, later) {
      return { user, id, idType: typeof id, later };
    }
    go() {}
    dynamic() {
      return { url: '/elsewhere', statusCode: 307 };
    }
    bad() {
      return { url: 'javascript:alert(1)' };
    }
    audited(ctx) {
      return { audit: ctx.getMetadata('audit') };
    }
  }
  decorate(ParamController, [Controller('/p')], {
    me: { method: [Get('/me')], params: [[CurrentUser()], [CurrentUser('id', ParseIntPipe)], [AsyncValue()]] },
    go: { method: [Get('/go'), Redirect('/login', 301)] },
    dynamic: { method: [Get('/dynamic'), Redirect('/default')] },
    bad: { method: [Get('/bad'), Redirect('/default')] },
    audited: { method: [Post('/audited'), Audited('create')] },
  });

  it('injects custom parameters and runs their pipes', async () => {
    const app = await boot([ParamController]);
    try {
      const res = await app.fetch('/p/me', { headers: { 'x-user': 'ana' } });
      assert.deepEqual(await res.json(), { user: { id: '42', name: 'ana' }, id: 42, idType: 'number', later: 'later' });
      assert.throws(() => createParamDecorator(null), /expects a function/);
    } finally {
      await app.close();
    }
  });

  it('redirects with the decorator defaults, handler overrides, and rejects unsafe targets', async () => {
    const app = await boot([ParamController]);
    try {
      const go = await app.fetch('/p/go');
      assert.equal(go.status, 301);
      assert.equal(go.headers.get('location'), '/login');
      const dynamic = await app.fetch('/p/dynamic');
      assert.equal(dynamic.status, 307);
      assert.equal(dynamic.headers.get('location'), '/elsewhere');
      const bad = await app.fetch('/p/bad');
      assert.equal(bad.status, 500);
      assert.equal(bad.headers.get('location'), null);
    } finally {
      await app.close();
    }
  });

  it('applyDecorators composes metadata and status decorators', async () => {
    const app = await boot([ParamController]);
    try {
      const res = await app.fetch('/p/audited', { method: 'POST' });
      assert.equal(res.status, 202);
      assert.deepEqual(await res.json(), { audit: 'create' });
    } finally {
      await app.close();
    }
  });
});

describe('createServer options: postStatus, errorFormat, trustProxy, parseBodyBeforeGuards', () => {
  const Api = defineController('/api', {
    setup() {
      return {
        create: route.post('/items', () => ({ id: 1 })),
        empty: route.post('/empty', () => undefined),
        explicit: route.post('/explicit', { status: 200, handler: () => ({ id: 1 }) }),
        runtime: route.post('/runtime', (ctx) => {
          ctx.setStatus(202);
          return { id: 1 };
        }),
        raw: route.post('/raw', () => new Response('x', { status: 200 })),
        list: route.get('/items', () => []),
        ip: route.get('/ip', (ctx) => ({ ip: ctx.ip })),
        boom: route.get('/boom', () => {
          throw new Error('secret internals');
        }),
        invalid: route.get('/invalid', () => {
          throw new BadRequestException('Validation failed', {
            issues: [{ path: ['name'], message: 'name must be a string' }, { path: ['age'], message: 'age must be an integer' }],
          });
        }),
        missing: route.get('/missing', () => {
          throw new HttpException(404, 'LISTING_NOT_FOUND');
        }),
        custom: route.get('/custom', () => {
          throw new HttpException(409, 'Conflict', { body: { code: 'DUPLICATE', hint: 'rename it' } });
        }),
      };
    },
  });

  it('POST defaults to 200, and to postStatus only when nothing else set a status', async () => {
    const plain = await boot([Api]);
    try {
      assert.equal((await plain.fetch('/api/items', { method: 'POST' })).status, 200);
    } finally {
      await plain.close();
    }
    const app = await boot([Api], { postStatus: 201 });
    try {
      assert.equal((await app.fetch('/api/items', { method: 'POST' })).status, 201);
      const empty = await app.fetch('/api/empty', { method: 'POST' });
      assert.equal(empty.status, 201);
      assert.equal(await empty.text(), '');
      assert.equal((await app.fetch('/api/explicit', { method: 'POST' })).status, 200);
      assert.equal((await app.fetch('/api/runtime', { method: 'POST' })).status, 202);
      assert.equal((await app.fetch('/api/raw', { method: 'POST' })).status, 200);
      assert.equal((await app.fetch('/api/items')).status, 200);
    } finally {
      await app.close();
    }
    await assert.rejects(boot([Api], { postStatus: 404 }), /postStatus/);
  });

  it("errorFormat 'nest' produces { message, error, statusCode } bodies", async () => {
    const app = await boot([Api], { errorFormat: 'nest', exposeInternalErrors: false });
    try {
      const missing = await app.fetch('/api/missing');
      assert.equal(missing.status, 404);
      assert.match(missing.headers.get('content-type'), /^application\/json/);
      assert.deepEqual(await missing.json(), { message: 'LISTING_NOT_FOUND', error: 'Not Found', statusCode: 404 });

      assert.deepEqual(await (await app.fetch('/api/invalid')).json(), {
        message: ['name must be a string', 'age must be an integer'],
        error: 'Bad Request',
        statusCode: 400,
      });
      const boom = await app.fetch('/api/boom');
      assert.equal(boom.status, 500);
      assert.deepEqual(await boom.json(), { statusCode: 500, message: 'Internal server error' });
      const unknown = await app.fetch('/api/nope');
      assert.equal((await unknown.json()).statusCode, 404);
      assert.deepEqual(await (await app.fetch('/api/custom')).json(), { code: 'DUPLICATE', hint: 'rename it' });
    } finally {
      await app.close();
    }
    const problem = await boot([Api], { exposeInternalErrors: false });
    try {
      const res = await problem.fetch('/api/missing');
      assert.match(res.headers.get('content-type'), /^application\/problem\+json/);
      assert.equal((await res.json()).detail, 'LISTING_NOT_FOUND');
      assert.deepEqual(await (await problem.fetch('/api/custom')).json(), { code: 'DUPLICATE', hint: 'rename it' });
    } finally {
      await problem.close();
    }
    await assert.rejects(boot([Api], { errorFormat: 'xml' }), /errorFormat/);
  });

  it('trustProxy derives ctx.ip from X-Forwarded-For only when enabled', async () => {
    const headers = { 'x-forwarded-for': '203.0.113.7, 198.51.100.2' };
    const off = await boot([Api]);
    try {
      assert.deepEqual(await (await off.fetch('/api/ip', { headers }, { ip: '10.0.0.1' })).json(), { ip: '10.0.0.1' });
    } finally {
      await off.close();
    }
    const one = await boot([Api], { trustProxy: 1 });
    try {
      assert.deepEqual(await (await one.fetch('/api/ip', { headers }, { ip: '10.0.0.1' })).json(), { ip: '198.51.100.2' });
      assert.deepEqual(await (await one.fetch('/api/ip', {}, { ip: '10.0.0.1' })).json(), { ip: '10.0.0.1' });
    } finally {
      await one.close();
    }
    assert.equal(resolveClientIp('10.0.0.1', '203.0.113.7, 198.51.100.2', 2), '203.0.113.7');
    assert.equal(resolveClientIp('10.0.0.1', '203.0.113.7', 5), '203.0.113.7');
    assert.equal(resolveClientIp('10.0.0.1', '203.0.113.7', false), '10.0.0.1');
    assert.equal(resolveClientIp('10.0.0.1', '1.1.1.1, 10.0.0.5', (ip) => ip.startsWith('10.')), '1.1.1.1');
  });

  it('guards can read the body with ctx.readBody(), or automatically with parseBodyBeforeGuards', async () => {
    const seen = [];
    class BodyController {
      create(body) {
        return body;
      }
    }
    decorate(BodyController, [Controller('/b')], {
      create: { method: [Post('/')], params: [[Body()]] },
    });
    const lazyGuard = async (ctx) => {
      seen.push(['before', ctx.body]);
      seen.push(['read', await ctx.readBody()]);
      return true;
    };
    const lazy = await boot([BodyController]);
    lazy.useGlobalGuards(lazyGuard);
    try {
      const res = await lazy.fetch('/b', { method: 'POST', json: { a: 1 } });
      assert.deepEqual(await res.json(), { a: 1 });
      assert.deepEqual(seen, [['before', undefined], ['read', { a: 1 }]]);
    } finally {
      await lazy.close();
    }

    let early;
    const eager = await boot([BodyController], { parseBodyBeforeGuards: true });
    eager.useGlobalGuards((ctx) => {
      early = ctx.body;
      return true;
    });
    try {
      assert.deepEqual(await (await eager.fetch('/b', { method: 'POST', json: { b: 2 } })).json(), { b: 2 });
      assert.deepEqual(early, { b: 2 });
    } finally {
      await eager.close();
    }
  });
});

describe('Logger verbose/fatal and NestJS level names', () => {
  const capture = (level) => {
    const lines = [];
    const logger = new Logger({ level, format: 'json', write: (line, lvl) => lines.push([lvl, JSON.parse(line).msg]) });
    return { logger, lines };
  };

  it('orders verbose < debug < info < warn < error < fatal', () => {
    const all = capture('verbose');
    all.logger.verbose('v');
    all.logger.debug('d');
    all.logger.log('l');
    all.logger.fatal('f');
    assert.deepEqual(all.lines, [['verbose', 'v'], ['debug', 'd'], ['info', 'l'], ['fatal', 'f']]);

    const info = capture('info');
    info.logger.verbose('v');
    info.logger.debug('d');
    info.logger.fatal('f');
    assert.deepEqual(info.lines, [['fatal', 'f']]);
  });

  it("accepts 'log' as an alias of 'info'", () => {
    const { logger, lines } = capture('log');
    assert.equal(logger.level, 'info');
    assert.equal(logger.isLevelEnabled('log'), true);
    assert.equal(logger.isLevelEnabled('verbose'), false);
    logger.debug('d');
    logger.info('i');
    assert.deepEqual(lines, [['info', 'i']]);
  });
});
