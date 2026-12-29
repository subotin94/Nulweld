import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { createServer, defineController, defineModule, route } from '../../packages/server/index.js';
import { createRouter } from '../../packages/router/index.js';

async function makeApp() {
  const Api = defineController('/api', {
    setup() {
      return {
        me: route.get('/users/me', () => ({ handler: 'static-me' })),
        byId: route.get('/users/:id', ({ params }) => ({ handler: 'param', id: params.id })),
        unicode: route.get('/über', () => ({ handler: 'unicode' })),
        spaced: route.get('/my page', () => ({ handler: 'spaced' })),
        file: route.get('/files/:name', ({ params }) => ({ handler: 'file', name: params.name })),
      };
    },
  });
  const app = await createServer(defineModule({ name: 'Enc', controllers: [Api] }), {
    accessLog: false,
    shutdownHooks: false,
    logger: { level: 'silent' },
  });
  await app.init();
  return app;
}

const get = async (app, path) => {
  const res = await app.fetch(new Request(`http://localhost${path}`));
  return { status: res.status, body: res.status === 200 ? await res.json() : null };
};

describe('server router percent-encoding', () => {
  it('routes an encoded unreserved character to the static route, not its :param sibling', async () => {
    const app = await makeApp();
    try {
      for (const path of ['/api/users/me', '/api/users/m%65', '/api/users/%6De', '/api/users/%6d%65', '/api/%75sers/me']) {
        assert.deepEqual((await get(app, path)).body, { handler: 'static-me' }, path);
      }
      assert.deepEqual((await get(app, '/api/users/42')).body, { handler: 'param', id: '42' });
    } finally {
      await app.close();
    }
  });

  it('matches non-ASCII and space-containing static routes in their encoded form', async () => {
    const app = await makeApp();
    try {
      assert.deepEqual((await get(app, '/api/%C3%BCber')).body, { handler: 'unicode' });
      assert.deepEqual((await get(app, '/api/my%20page')).body, { handler: 'spaced' });
    } finally {
      await app.close();
    }
  });

  it('decodes params exactly once and never treats an encoded slash as a separator', async () => {
    const app = await makeApp();
    try {
      assert.deepEqual((await get(app, '/api/files/a%20b')).body, { handler: 'file', name: 'a b' });
      // `%2565` is a literal "%65": it must not be decoded twice into "e".
      assert.deepEqual((await get(app, '/api/files/%2565')).body, { handler: 'file', name: '%65' });
      assert.deepEqual((await get(app, '/api/users/m%2565')).body, { handler: 'param', id: 'm%65' });
    } finally {
      await app.close();
    }
  });
});

describe('client router percent-encoding', () => {
  const routes = [
    { path: '/über', component: () => null },
    { path: '/my page', component: () => null },
    { path: '/u/:id', component: () => null },
    { path: '/docs/intro', component: () => null },
  ];

  it('resolves static routes from the encoded pathname a browser reports', () => {
    const router = createRouter({ routes, mode: 'memory' });
    for (const path of ['/über', '/%C3%BCber', '/my%20page', '/docs/intr%6F']) {
      const resolved = router.resolve(path);
      assert.ok(resolved.matched?.length > 0, `${path} should match a route`);
    }
    assert.equal(router.resolve('/u/a%20b').params.id, 'a b');
    assert.equal(router.resolve('/docs%2Fintro').matched?.length ?? 0, 0);
  });
});
