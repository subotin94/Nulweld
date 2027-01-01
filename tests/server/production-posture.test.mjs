import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  AuthGuard,
  RequireRoles,
  createServer,
  defineController,
  defineModule,
  route,
} from '../../packages/server/index.js';
import { DevToolsModule } from '../../packages/devtools/index.js';
import { isProductionEnv as adminIsProductionEnv } from '../../packages/admin/security.js';
import { isProductionEnv as devtoolsIsProductionEnv } from '../../packages/devtools/introspect.js';
import { HttpError } from '../../packages/http/index.js';

async function withNodeEnv(value, fn) {
  const prevEnv = process.env.NODE_ENV;
  const prevCtx = process.env.NODE_TEST_CONTEXT;
  const prevWarn = console.warn;
  console.warn = () => {};
  delete process.env.NODE_TEST_CONTEXT;
  if (value === undefined) delete process.env.NODE_ENV;
  else process.env.NODE_ENV = value;
  try {
    return await fn();
  } finally {
    console.warn = prevWarn;
    if (prevEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = prevEnv;
    if (prevCtx !== undefined) process.env.NODE_TEST_CONTEXT = prevCtx;
  }
}

async function makeApp(options = {}) {
  const Api = defineController('/api', {
    setup() {
      return {
        boom: route.get('/boom', () => {
          throw new Error('secret db password=hunter2');
        }),
        upstream: route.get('/upstream', () => {
          throw new HttpError({ status: 404, statusText: 'Not Found', message: 'upstream said: internal token abc', url: 'http://internal/x' });
        }),
        hidden: route.get('/hidden', () => {
          throw Object.assign(new Error('internal lookup detail'), { status: 404, expose: false, headers: { 'x-internal': '1' } });
        }),
        shown: route.get('/shown', () => {
          throw Object.assign(new Error('Order 7 does not exist'), { status: 404 });
        }),
      };
    },
  });
  const app = await createServer(defineModule({ name: 'Posture', controllers: [Api] }), {
    accessLog: false,
    shutdownHooks: false,
    logger: { level: 'silent' },
    ...options,
  });
  await app.init();
  return app;
}

const call = async (app, path, init) => {
  const res = await app.fetch(new Request(`http://localhost${path}`, init));
  return { status: res.status, headers: res.headers, text: await res.text() };
};

describe('fail-closed production posture', () => {
  it('admin and devtools share the server check: only an explicit non-production NODE_ENV opts out', async () => {
    for (const fn of [adminIsProductionEnv, devtoolsIsProductionEnv]) {
      for (const value of [undefined, '', 'staging', 'live', 'qa', 'prodution', 'production', 'prod']) {
        assert.equal(await withNodeEnv(value, fn), true, `NODE_ENV=${JSON.stringify(value)} must be production`);
      }
      for (const value of ['development', 'dev', 'test', 'local', ' Development ']) {
        assert.equal(await withNodeEnv(value, fn), false, `NODE_ENV=${JSON.stringify(value)} must not be production`);
      }
    }
  });

  it('hides internal error details when NODE_ENV is unset or unrecognised', async () => {
    for (const value of [undefined, 'staging']) {
      await withNodeEnv(value, async () => {
        const app = await makeApp();
        try {
          const res = await call(app, '/api/boom');
          assert.equal(res.status, 500);
          assert.ok(!res.text.includes('hunter2'), `NODE_ENV=${JSON.stringify(value)} must not leak error details`);
        } finally {
          await app.close();
        }
      });
    }
    await withNodeEnv('development', async () => {
      const app = await makeApp();
      try {
        assert.ok((await call(app, '/api/boom')).text.includes('hunter2'), 'development still shows details');
      } finally {
        await app.close();
      }
    });
  });

  it('keeps DevTools off by default when NODE_ENV is unset or unrecognised', async () => {
    for (const value of [undefined, 'staging']) {
      await withNodeEnv(value, async () => {
        const app = await createServer(
          defineModule({ name: 'Dt', imports: [DevToolsModule.forRoot({})] }),
          { accessLog: false, shutdownHooks: false, logger: { level: 'silent' } },
        );
        await app.init();
        try {
          assert.equal((await call(app, '/__devtools/api/manifest.json')).status, 404);
        } finally {
          await app.close();
        }
      });
    }
  });

  it('rejects DevTools `public: true` combined with `guards` instead of silently ignoring the guards', () => {
    assert.throws(
      () => DevToolsModule.forRoot({ enabled: true, public: true, guards: [AuthGuard, RequireRoles('ADMIN')] }),
      /`public: true` cannot be combined with `guards`/,
    );
    assert.doesNotThrow(() => DevToolsModule.forRoot({ enabled: false, public: true }));
    assert.doesNotThrow(() => DevToolsModule.forRoot({ enabled: false, guards: [AuthGuard] }));
  });
});

describe('error passthrough', () => {
  it('turns a failed upstream HttpError into 502 without mirroring its status or message', async () => {
    const app = await makeApp({ exposeInternalErrors: false });
    try {
      const res = await call(app, '/api/upstream');
      assert.equal(res.status, 502);
      assert.ok(!res.text.includes('internal token'));
      assert.ok(!res.text.includes('http://internal'));
    } finally {
      await app.close();
    }
  });

  it('redacts a 4xx error that opts out with `expose: false`, and keeps ordinary 4xx messages', async () => {
    const app = await makeApp({ exposeInternalErrors: false });
    try {
      const hidden = await call(app, '/api/hidden');
      assert.equal(hidden.status, 404);
      assert.ok(!hidden.text.includes('internal lookup detail'));
      assert.equal(hidden.headers.get('x-internal'), null);
      const shown = await call(app, '/api/shown');
      assert.equal(shown.status, 404);
      assert.ok(shown.text.includes('Order 7 does not exist'));
    } finally {
      await app.close();
    }
  });

  it('answers TRACE with 405 instead of a bare 500', async () => {
    const app = await makeApp();
    const net = await import('node:net');
    const info = await app.listen(0, '127.0.0.1');
    const raw = (method) =>
      new Promise((resolve) => {
        const socket = net.connect(info.port, '127.0.0.1');
        let buf = '';
        socket.on('data', (d) => (buf += d));
        socket.on('close', () => resolve(buf));
        socket.on('error', () => resolve(buf));
        socket.write(`${method} /api/shown HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n`);
        setTimeout(() => socket.destroy(), 300);
      });
    try {
      // Node's own parser rejects TRACK (400) and routes CONNECT to the 'connect' event, so only
      // TRACE reaches the Request bridge.
      assert.match((await raw('TRACE')).split('\r\n')[0], / 405 /);
    } finally {
      await app.close();
    }
  });
});
