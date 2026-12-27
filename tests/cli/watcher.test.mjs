import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import net from 'node:net';
import { EventEmitter } from 'node:events';
import {
  startWorkspaceDev,
  startBackendServer,
  attachInteractiveShortcuts,
  parseDevTargetSpec,
  checkPortAvailable,
  loadWorkspace,
} from '../../packages/cli/nulweld.mjs';

const tempDirs = [];

function makeTempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `nulweld-watch-${prefix}-`));
  tempDirs.push(dir);
  return dir;
}

after(() => {
  for (const dir of tempDirs) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {}
  }
});

function getFreePort(host = '127.0.0.1') {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.unref();
    s.once('error', reject);
    s.listen(0, host, () => {
      const port = s.address().port;
      s.close(() => resolve(port));
    });
  });
}

function waitForCondition(predicate, { timeoutMs = 4000, intervalMs = 20, label = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve, reject) => {
    const check = () => {
      try {
        const res = predicate();
        if (res) {
          resolve(res);
          return;
        }
      } catch (err) {
        reject(err);
        return;
      }
      if (Date.now() >= deadline) {
        reject(new Error(`Timed out waiting for ${label} after ${timeoutMs}ms`));
        return;
      }
      const timer = setTimeout(check, intervalMs);
      timer.unref();
    };
    check();
  });
}

function waitForQuiet(getCount, { quietMs = 90, timeoutMs = 1500 } = {}) {
  return new Promise((resolve) => {
    let lastCount = getCount();
    let lastChangedAt = Date.now();
    const deadline = Date.now() + timeoutMs;
    const tick = () => {
      const cur = getCount();
      const now = Date.now();
      if (cur !== lastCount) {
        lastCount = cur;
        lastChangedAt = now;
      }
      if (now - lastChangedAt >= quietMs || now >= deadline) {
        resolve(cur);
        return;
      }
      const t = setTimeout(tick, 20);
      t.unref();
    };
    const t = setTimeout(tick, 20);
    t.unref();
  });
}

function connectSse(baseUrl) {
  return new Promise((resolve, reject) => {
    const events = [];
    const waiters = [];
    const req = http.get(`${baseUrl}/__nulweld_hmr`, (res) => {
      let buffer = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        buffer += chunk;
        let sep = buffer.indexOf('\n\n');
        while (sep !== -1) {
          const block = buffer.slice(0, sep);
          buffer = buffer.slice(sep + 2);
          if (block.startsWith(':')) {
            // connected / ping comment
          } else {
            let eventName = 'message';
            let dataStr = '';
            for (const line of block.split('\n')) {
              if (line.startsWith('event:')) eventName = line.slice(6).trim();
              else if (line.startsWith('data:')) dataStr += line.slice(5).trim();
            }
            let data = dataStr;
            try {
              data = dataStr ? JSON.parse(dataStr) : null;
            } catch {}
            const ev = { event: eventName, data };
            events.push(ev);
            for (let i = waiters.length - 1; i >= 0; i--) {
              const w = waiters[i];
              if (w.predicate(ev)) {
                clearTimeout(w.timer);
                waiters.splice(i, 1);
                w.resolve(ev);
              }
            }
          }
          sep = buffer.indexOf('\n\n');
        }
      });

      resolve({
        events,
        waitForEvent(predicate, timeoutMs = 4000) {
          const existing = events.find(predicate);
          if (existing) return Promise.resolve(existing);
          return new Promise((resEv, rejEv) => {
            const timer = setTimeout(() => {
              const idx = waiters.findIndex((w) => w.resolve === resEv);
              if (idx !== -1) waiters.splice(idx, 1);
              rejEv(new Error(`Timed out waiting for SSE event on ${baseUrl} (seen: ${JSON.stringify(events)})`));
            }, timeoutMs);
            timer.unref();
            waiters.push({ predicate, resolve: resEv, timer });
          });
        },
        clear() {
          events.length = 0;
        },
        close() {
          req.destroy();
          res.destroy();
        },
      });
    });
    req.on('error', reject);
  });
}

function createMultiAppFixture(wsDir, { portA, portB, portIso, portApi }) {
  fs.writeFileSync(
    path.join(wsDir, 'nulweld.json'),
    JSON.stringify(
      {
        name: 'multi-test',
        version: '0.1.0',
        imports: {},
        workspace: {
          version: 1,
          scope: 'acme',
          layout: { appsDir: 'apps', libsDir: 'libs', packagesDir: 'packages', distDir: 'dist' },
        },
      },
      null,
      2,
    ),
    'utf8',
  );

  // Lib 1: shared-domain (used by web-a + api-a)
  const sharedDomainDir = path.join(wsDir, 'libs', 'shared-domain');
  fs.mkdirSync(sharedDomainDir, { recursive: true });
  fs.writeFileSync(
    path.join(sharedDomainDir, 'project.json'),
    JSON.stringify({
      name: 'shared-domain',
      projectType: 'library',
      runtime: 'isomorphic',
      entry: 'libs/shared-domain/index.ts',
      importPath: '@acme/shared-domain',
    }),
    'utf8',
  );
  fs.writeFileSync(
    path.join(sharedDomainDir, 'index.ts'),
    `export const SHARED_VERSION: string = 'v1';\n`,
    'utf8',
  );

  // Lib 2: common-ui (used by BOTH web-a AND web-b, NOT isolated-app)
  const commonUiDir = path.join(wsDir, 'libs', 'common-ui');
  fs.mkdirSync(commonUiDir, { recursive: true });
  fs.writeFileSync(
    path.join(commonUiDir, 'project.json'),
    JSON.stringify({
      name: 'common-ui',
      projectType: 'library',
      runtime: 'browser',
      entry: 'libs/common-ui/index.ts',
      importPath: '@acme/common-ui',
    }),
    'utf8',
  );
  fs.writeFileSync(
    path.join(commonUiDir, 'index.ts'),
    `export const UI_LABEL: string = 'Hello UI';\n`,
    'utf8',
  );

  // Backend: api-a (depends on shared-domain)
  const apiDir = path.join(wsDir, 'apps', 'api-a');
  fs.mkdirSync(apiDir, { recursive: true });
  fs.writeFileSync(
    path.join(apiDir, 'project.json'),
    JSON.stringify({
      name: 'api-a',
      projectType: 'application',
      runtime: 'node',
      targets: {
        dev: {
          executor: 'nulweld:server',
          options: { entry: 'apps/api-a/main.ts', port: portApi, watch: true },
        },
      },
    }),
    'utf8',
  );
  fs.writeFileSync(
    path.join(apiDir, 'main.ts'),
    `import http from 'node:http';
import { SHARED_VERSION } from '@acme/shared-domain';

const port = Number(process.env.PORT || ${portApi});
const host = process.env.HOST || '127.0.0.1';
const server = http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ ok: true, shared: SHARED_VERSION, tag: 'api-v1' }));
});
server.listen(port, host);
`,
    'utf8',
  );

  // Frontend 1: web-a (depends on shared-domain + common-ui, proxies to api-a)
  const webADir = path.join(wsDir, 'apps', 'web-a');
  fs.mkdirSync(webADir, { recursive: true });
  fs.writeFileSync(
    path.join(webADir, 'project.json'),
    JSON.stringify({
      name: 'web-a',
      projectType: 'application',
      runtime: 'browser',
      targets: {
        dev: {
          executor: 'nulweld:dev',
          options: { port: portA, apiProject: 'api-a', apiPort: portApi },
        },
      },
    }),
    'utf8',
  );
  fs.writeFileSync(
    path.join(webADir, 'index.html'),
    `<!DOCTYPE html><html><head><link rel="stylesheet" href="/styles.scss"></head><body><script type="module" src="/app.tsx"></script></body></html>`,
    'utf8',
  );
  fs.writeFileSync(
    path.join(webADir, '_tokens.scss'),
    `$accent: #5ba3e6;\n`,
    'utf8',
  );
  fs.writeFileSync(
    path.join(webADir, 'styles.scss'),
    `@use './tokens';\nbody { color: tokens.$accent; }\n`,
    'utf8',
  );
  fs.writeFileSync(
    path.join(webADir, 'app.tsx'),
    `import { SHARED_VERSION } from '@acme/shared-domain';
import { UI_LABEL } from '@acme/common-ui';
export function App() { return <div>{SHARED_VERSION} - {UI_LABEL}</div>; }
`,
    'utf8',
  );

  // Frontend 2: web-b (depends on common-ui ONLY)
  const webBDir = path.join(wsDir, 'apps', 'web-b');
  fs.mkdirSync(webBDir, { recursive: true });
  fs.writeFileSync(
    path.join(webBDir, 'project.json'),
    JSON.stringify({
      name: 'web-b',
      projectType: 'application',
      runtime: 'browser',
      targets: {
        dev: {
          executor: 'nulweld:dev',
          options: { port: portB },
        },
      },
    }),
    'utf8',
  );
  fs.writeFileSync(
    path.join(webBDir, 'index.html'),
    `<!DOCTYPE html><html><body><script type="module" src="/app.tsx"></script></body></html>`,
    'utf8',
  );
  fs.writeFileSync(
    path.join(webBDir, 'app.tsx'),
    `import { UI_LABEL } from '@acme/common-ui';
export function AppB() { return <main>{UI_LABEL}</main>; }
`,
    'utf8',
  );

  // Frontend 3: isolated-app (depends on NEITHER library initially)
  const isoDir = path.join(wsDir, 'apps', 'isolated-app');
  fs.mkdirSync(isoDir, { recursive: true });
  fs.writeFileSync(
    path.join(isoDir, 'project.json'),
    JSON.stringify({
      name: 'isolated-app',
      projectType: 'application',
      runtime: 'browser',
      targets: {
        dev: {
          executor: 'nulweld:dev',
          options: { port: portIso },
        },
      },
    }),
    'utf8',
  );
  fs.writeFileSync(
    path.join(isoDir, 'index.html'),
    `<!DOCTYPE html><html><body><script type="module" src="/app.tsx"></script></body></html>`,
    'utf8',
  );
  fs.writeFileSync(
    path.join(isoDir, 'app.tsx'),
    `export function Isolated() { return <p>Standalone</p>; }\n`,
    'utf8',
  );

  return { sharedDomainDir, commonUiDir, apiDir, webADir, webBDir, isoDir };
}

describe('Workspace-Graph Multi-App Dev Watcher & Port Policies', () => {
  it('parses per-app `name:port` specs safely without breaking Windows drive paths', () => {
    assert.deepEqual(parseDevTargetSpec('demo'), { target: 'demo', port: undefined });
    assert.deepEqual(parseDevTargetSpec('erp-web:4205'), { target: 'erp-web', port: 4205 });
    assert.deepEqual(parseDevTargetSpec('./apps/demo'), { target: './apps/demo', port: undefined });
    assert.deepEqual(parseDevTargetSpec('C:\\dev\\app'), { target: 'C:\\dev\\app', port: undefined });
  });

  it('uses standard FE=4200 / BE=3000 conventions across this monorepo workspace', () => {
    const ws = loadWorkspace(process.cwd());
    assert.equal(ws.projects.demo.targets.dev.options.port, 4200);
    assert.equal(ws.projects['erp-web'].targets.dev.options.port, 4201);
    assert.equal(ws.projects['erp-web'].targets.dev.options.apiPort, 3000);
    assert.equal(ws.projects['erp-api'].targets.dev.options.port, 3000);
  });

  it('propagates library changes to all affected apps, sequences backend-then-browser reloads, hot-swaps SCSS partials, and pushes compile error overlays', async () => {
    const wsDir = makeTempDir('multi-orch');
    const [portA, portB, portIso, portApi] = await Promise.all([
      getFreePort(),
      getFreePort(),
      getFreePort(),
      getFreePort(),
    ]);
    const dirs = createMultiAppFixture(wsDir, { portA, portB, portIso, portApi });

    const dev = await startWorkspaceDev({
      all: true,
      workspaceRoot: wsDir,
      cwd: wsDir,
      silent: true,
      interactive: false,
    });

    const sseA = await connectSse(`http://127.0.0.1:${portA}`);
    const sseB = await connectSse(`http://127.0.0.1:${portB}`);
    const sseIso = await connectSse(`http://127.0.0.1:${portIso}`);

    try {
      // Deduplicated: 3 frontends + 1 backend (api-a started only once!)
      assert.equal(dev.frontends.length, 3);
      assert.equal(dev.backends.length, 1);
      assert.equal(dev.skipped.length, 0);

      // Wait until initial OS fs.watch bursts settle without relying on a rigid blind sleep
      const waitQuietAll = () => waitForQuiet(() => sseA.events.length + sseB.events.length + sseIso.events.length);

      // 1. Saving common-ui reloads BOTH web-a AND web-b via live fs.watch, while isolated-app is untouched!
      await waitQuietAll();
      sseA.clear();
      sseB.clear();
      sseIso.clear();
      const commonFile = path.join(dirs.commonUiDir, 'index.ts');
      fs.writeFileSync(commonFile, `export const UI_LABEL: string = 'Updated UI';\n`, 'utf8');

      const [evA1, evB1] = await Promise.all([
        sseA.waitForEvent((e) => e.event === 'reload'),
        sseB.waitForEvent((e) => e.event === 'reload'),
      ]);
      assert.equal(evA1.event, 'reload');
      assert.equal(evB1.event, 'reload');
      await waitQuietAll();
      assert.equal(sseIso.events.length, 0, 'isolated-app should NOT reload when common-ui changes');

      // 2. Saving shared-domain restarts api-a first (waitForReady), then reloads web-a (NOT web-b or isolated-app)
      sseA.clear();
      sseB.clear();
      sseIso.clear();
      const restartsBefore = dev.backends[0].getRestartCount();
      const sharedFile = path.join(dirs.sharedDomainDir, 'index.ts');
      fs.writeFileSync(sharedFile, `export const SHARED_VERSION: string = 'v2';\n`, 'utf8');

      const evA2 = await sseA.waitForEvent((e) => e.event === 'reload');
      assert.equal(evA2.event, 'reload');
      assert.ok(dev.backends[0].getRestartCount() >= restartsBefore + 1);
      await waitQuietAll();
      assert.equal(sseB.events.length, 0, 'web-b does not depend on shared-domain');
      assert.equal(sseIso.events.length, 0, 'isolated-app does not depend on shared-domain');

      // Verify api-a is actually serving the updated shared-domain value right after reload fired!
      const apiRes = await fetch(`http://127.0.0.1:${portA}/api/ping`);
      const apiJson = await apiRes.json();
      assert.equal(apiJson.shared, 'v2');

      // 3. Saving backend file in api-a restarts api-a and reloads linked web-a!
      sseA.clear();
      const apiMain = path.join(dirs.apiDir, 'main.ts');
      fs.writeFileSync(
        apiMain,
        fs.readFileSync(apiMain, 'utf8').replace('api-v1', 'api-v2'),
        'utf8',
      );

      const evA3 = await sseA.waitForEvent((e) => e.event === 'reload');
      assert.equal(evA3.event, 'reload');
      const apiRes2 = await fetch(`http://127.0.0.1:${portA}/api/ping`);
      const apiJson2 = await apiRes2.json();
      assert.equal(apiJson2.tag, 'api-v2');

      // 4. Saving an imported SCSS partial (_tokens.scss) emits `event: css` for parent `/styles.scss` (no full reload!)
      await waitQuietAll();
      sseA.clear();
      const partialFile = path.join(dirs.webADir, '_tokens.scss');
      fs.writeFileSync(partialFile, `$accent: #ff5500;\n`, 'utf8');

      const evCss = await sseA.waitForEvent((e) => e.event === 'css');
      assert.equal(evCss.event, 'css');
      assert.ok(evCss.data.files.includes('/styles.scss'), `Expected /styles.scss in ${JSON.stringify(evCss.data)}`);
      await waitQuietAll();
      assert.equal(sseA.events.some((e) => e.event === 'reload'), false);

      // 5. Saving a broken .tsx file pushes `event: error` with structured code frame (no reload); fixing emits reload
      sseA.clear();
      const appAFile = path.join(dirs.webADir, 'app.tsx');
      fs.writeFileSync(appAFile, `export function App() { return <div><span>unclosed; }\n`, 'utf8');

      const evErr = await sseA.waitForEvent((e) => e.event === 'error');
      assert.equal(evErr.event, 'error');
      assert.equal(evErr.data.project, 'web-a');
      assert.ok(evErr.data.message);
      await waitQuietAll();
      assert.equal(sseA.events.some((e) => e.event === 'reload'), false);

      sseA.clear();
      fs.writeFileSync(
        appAFile,
        `import { SHARED_VERSION } from '@acme/shared-domain';\nimport { UI_LABEL } from '@acme/common-ui';\nexport function App() { return <div>{SHARED_VERSION} {UI_LABEL}</div>; }\n`,
        'utf8',
      );
      const evRecovered = await sseA.waitForEvent((e) => e.event === 'reload');
      assert.equal(evRecovered.event, 'reload');

      // 6. Dynamic graph refresh: isolated-app adds an import to @acme/common-ui -> future edits to common-ui now reload isolated-app too!
      await waitQuietAll();
      sseIso.clear();
      const isoAppFile = path.join(dirs.isoDir, 'app.tsx');
      fs.writeFileSync(
        isoAppFile,
        `import { UI_LABEL } from '@acme/common-ui';\nexport function Isolated() { return <p>{UI_LABEL}</p>; }\n`,
        'utf8',
      );
      await sseIso.waitForEvent((e) => e.event === 'reload');

      await waitQuietAll();
      sseIso.clear();
      fs.writeFileSync(commonFile, `export const UI_LABEL: string = 'Now Linked Everywhere';\n`, 'utf8');
      const evIsoNow = await sseIso.waitForEvent((e) => e.event === 'reload');
      assert.equal(evIsoNow.event, 'reload');
    } finally {
      sseA.close();
      sseB.close();
      sseIso.close();
      await dev.close();
    }
  });

  it('warns and skips conflicting ports without silent auto-porting (both duplicate session ports and externally occupied ports)', async () => {
    const wsDir = makeTempDir('port-conflict');
    const sharedBusyPort = await getFreePort();
    const okPort = await getFreePort();
    const externalBusyPort = await getFreePort();

    // Occupy externalBusyPort
    const blocker = net.createServer();
    await new Promise((r) => blocker.listen(externalBusyPort, '127.0.0.1', r));

    // Confirm checkPortAvailable detects it
    const probeBusy = await checkPortAvailable('127.0.0.1', externalBusyPort);
    assert.equal(probeBusy.ok, false);

    fs.writeFileSync(
      path.join(wsDir, 'nulweld.json'),
      JSON.stringify({
        name: 'conflict-ws',
        version: '0.1.0',
        workspace: { version: 1, scope: 'conf' },
      }),
      'utf8',
    );

    const makeApp = (name, port) => {
      const dir = path.join(wsDir, 'apps', name);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(
        path.join(dir, 'project.json'),
        JSON.stringify({
          name,
          projectType: 'application',
          runtime: 'browser',
          targets: { dev: { executor: 'nulweld:dev', options: { port } } },
        }),
        'utf8',
      );
      fs.writeFileSync(path.join(dir, 'index.html'), `<!DOCTYPE html><html><body>${name}</body></html>`, 'utf8');
    };

    makeApp('app-first', sharedBusyPort);
    makeApp('app-dup', sharedBusyPort); // collides in-session with app-first
    makeApp('app-ext', externalBusyPort); // collides with external blocker
    makeApp('app-ok', okPort);

    let dev = null;
    try {
      dev = await startWorkspaceDev({
        targets: ['app-first', 'app-dup', 'app-ext', 'app-ok'],
        workspaceRoot: wsDir,
        cwd: wsDir,
        silent: true,
        interactive: false,
      });

      // Only app-first and app-ok started on their EXACT ports (zero auto-porting!)
      const startedNames = dev.frontends.map((f) => f.projectName);
      assert.deepEqual(startedNames, ['app-first', 'app-ok']);
      assert.equal(dev.frontends[0].port, sharedBusyPort);
      assert.equal(dev.frontends[1].port, okPort);

      // Both conflicting apps were skipped with clear reasons
      const skippedNames = dev.skipped.map((s) => s.name);
      assert.deepEqual(skippedNames, ['app-dup', 'app-ext']);
      assert.match(dev.skipped[0].reason, /already assigned/i);
      assert.match(dev.skipped[1].reason, /already in use/i);
    } finally {
      if (dev) await dev.close();
      await new Promise((r) => blocker.close(() => r()));
    }
  });

  it('preserves CSS hot-swap without restarting SSR-linked backend in SPA mode, ignores *.test.ts, keeps unrelated TSX errors visible on CSS save, and surfaces backend crash stderr', async () => {
    const wsDir = makeTempDir('ssr-edge-hot-swap');
    const [portWeb, portApi] = await Promise.all([getFreePort(), getFreePort()]);

    fs.writeFileSync(
      path.join(wsDir, 'nulweld.json'),
      JSON.stringify({
        name: 'ssr-edge-test',
        version: '0.1.0',
        imports: {},
        workspace: { version: 1, scope: 'acme' },
      }),
      'utf8',
    );

    const webDir = path.join(wsDir, 'apps', 'web');
    const apiDir = path.join(wsDir, 'apps', 'api');
    fs.mkdirSync(webDir, { recursive: true });
    fs.mkdirSync(apiDir, { recursive: true });

    fs.writeFileSync(
      path.join(webDir, 'project.json'),
      JSON.stringify({
        name: 'web',
        projectType: 'application',
        runtime: 'browser',
        targets: {
          dev: { executor: 'nulweld:dev', options: { port: portWeb, apiProject: 'api', apiPort: portApi } },
        },
      }),
      'utf8',
    );
    fs.writeFileSync(
      path.join(webDir, 'index.html'),
      '<!DOCTYPE html><html><head><link rel="stylesheet" href="/styles.scss"></head><body><script type="module" src="/app.tsx"></script></body></html>',
      'utf8',
    );
    fs.writeFileSync(path.join(webDir, 'styles.scss'), 'body { color: #111; }\n', 'utf8');
    fs.writeFileSync(path.join(webDir, 'app.tsx'), 'export function App() { return <div>OK</div>; }\n', 'utf8');

    // Backend declares SSR edge to `web` (just like apps/erp-api -> apps/erp-web)
    fs.writeFileSync(
      path.join(apiDir, 'project.json'),
      JSON.stringify({
        name: 'api',
        projectType: 'application',
        runtime: 'node',
        ssr: { project: 'web', entry: 'apps/web/app.tsx' },
        targets: {
          dev: { executor: 'nulweld:server', options: { entry: 'apps/api/main.ts', port: portApi, watch: true } },
        },
      }),
      'utf8',
    );
    const validApiMain = [
      "import http from 'node:http';",
      `const port = Number(process.env.PORT || ${portApi});`,
      "const host = process.env.HOST || '127.0.0.1';",
      'const server = http.createServer((_req, res) => {',
      "  res.writeHead(200, { 'Content-Type': 'application/json' });",
      "  res.end(JSON.stringify({ ok: true }));",
      '});',
      'server.listen(port, host);',
      '',
    ].join('\n');
    fs.writeFileSync(path.join(apiDir, 'main.ts'), validApiMain, 'utf8');

    const dev = await startWorkspaceDev({
      targets: ['web'],
      workspaceRoot: wsDir,
      cwd: wsDir,
      silent: true,
      interactive: false,
    });
    const sse = await connectSse(`http://127.0.0.1:${portWeb}`);
    const waitQuiet = (quietMs = 90) => waitForQuiet(() => sse.events.length, { quietMs });

    try {
      await waitQuiet();
      const restarts0 = dev.backends[0].getRestartCount();

      // 1. Editing styles.scss in SPA mode MUST hot-swap CSS and MUST NOT restart SSR-linked `api`
      sse.clear();
      fs.writeFileSync(path.join(webDir, 'styles.scss'), 'body { color: #222; }\n', 'utf8');
      const cssEv = await sse.waitForEvent((e) => e.event === 'css');
      assert.equal(cssEv.event, 'css');
      assert.equal(cssEv.data.clearError, true);
      assert.equal(dev.backends[0].getRestartCount(), restarts0, 'CSS edit must NOT restart backend');
      await waitQuiet();
      assert.equal(sse.events.some((e) => e.event === 'reload'), false);

      // 2. Editing app.tsx in SPA mode reloads `web` without restarting `api`
      sse.clear();
      fs.writeFileSync(path.join(webDir, 'app.tsx'), 'export function App() { return <div>V2</div>; }\n', 'utf8');
      await sse.waitForEvent((e) => e.event === 'reload');
      assert.equal(dev.backends[0].getRestartCount(), restarts0, 'SPA .tsx edit must NOT restart backend');

      // 3. Editing *.test.ts is ignored (neither reload nor backend restart)
      await waitQuiet();
      sse.clear();
      fs.writeFileSync(path.join(webDir, 'app.test.ts'), 'export const t = 1;\n', 'utf8');
      await waitQuiet(180);
      assert.equal(sse.events.length, 0, 'Test file edits should not trigger dev reload');
      assert.equal(dev.backends[0].getRestartCount(), restarts0);

      // 4. Per-file error retention: broken app.tsx error stays active when valid styles.scss is saved
      sse.clear();
      fs.writeFileSync(path.join(webDir, 'app.tsx'), 'export function App() { return <div><span>broken; }\n', 'utf8');
      await sse.waitForEvent((e) => e.event === 'error');

      await waitQuiet();
      sse.clear();
      fs.writeFileSync(path.join(webDir, 'styles.scss'), 'body { color: #333; }\n', 'utf8');
      const cssWhileBroken = await sse.waitForEvent((e) => e.event === 'css');
      assert.equal(cssWhileBroken.data.clearError, false, 'Valid CSS save must not dismiss unrelated TSX error');
      assert.equal(sse.events.some((e) => e.event === 'clear-error'), false);

      // Fix app.tsx -> error clears and browser reloads
      await waitQuiet();
      sse.clear();
      fs.writeFileSync(path.join(webDir, 'app.tsx'), 'export function App() { return <div>Fixed</div>; }\n', 'utf8');
      await sse.waitForEvent((e) => e.event === 'reload');

      // 5. Backend syntax crash surfaces real SyntaxError headline & source frame over SSE overlay
      await waitQuiet();
      sse.clear();
      fs.writeFileSync(path.join(apiDir, 'main.ts'), 'const broken = (;\n', 'utf8');
      const beErr = await sse.waitForEvent((e) => e.event === 'error', 6000);
      assert.equal(beErr.data.kind, 'Backend Restart Error');
      assert.match(beErr.data.message, /SyntaxError/i);
      assert.ok(beErr.data.file?.endsWith('main.ts'));

      // Restore valid backend -> recovers cleanly
      await waitQuiet();
      sse.clear();
      fs.writeFileSync(path.join(apiDir, 'main.ts'), validApiMain, 'utf8');
      await sse.waitForEvent((e) => e.event === 'reload', 6000);
    } finally {
      sse.close();
      await dev.close();
    }
  });

  it('drains piped stdout in silent mode without deadlocking and coalesces concurrent backend restarts', async () => {
    const dir = makeTempDir('silent-stdout-coalesce');
    const port = await getFreePort();
    const entry = path.join(dir, 'server.mjs');
    const markerFile = path.join(dir, 'marker.txt');
    fs.writeFileSync(markerFile, 'v1', 'utf8');
    fs.writeFileSync(
      entry,
      `import fs from 'node:fs';
import http from 'node:http';
// Write > 128 KB to stdout immediately to verify piped stdout never blocks in silent mode
for (let i = 0; i < 200; i++) {
  process.stdout.write('LOG_LINE_' + i + '_' + 'x'.repeat(700) + '\\n');
}
const tag = fs.readFileSync(${JSON.stringify(markerFile)}, 'utf8').trim();
const server = http.createServer((_req, res) => {
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ tag }));
});
server.listen(Number(process.env.PORT), process.env.HOST || '127.0.0.1');
`,
      'utf8',
    );

    const backend = await startBackendServer({
      entry,
      port,
      stdio: 'pipe',
      silent: true,
      waitForReady: true,
    });
    try {
      const r1 = await (await fetch(`${backend.url}/`)).json();
      assert.equal(r1.tag, 'v1');

      // Trigger two overlapping restarts while updating marker to v2 before the second call
      const p1 = backend.restart('first', { waitForReady: true });
      fs.writeFileSync(markerFile, 'v2', 'utf8');
      const p2 = backend.restart('second', { waitForReady: true });
      await Promise.all([p1, p2]);

      const r2 = await (await fetch(`${backend.url}/`)).json();
      assert.equal(r2.tag, 'v2', 'Coalesced restart must pick up latest edit instead of dropping it');
      assert.ok(backend.getRestartCount() >= 2);
    } finally {
      await backend.close();
    }
  });

  it('dispatches TTY keyboard shortcuts and restores raw mode on detach', () => {
    const events = [];
    const stdin = new EventEmitter();
    stdin.isTTY = true;
    stdin.isRaw = false;
    stdin.rawModes = [];
    stdin.paused = false;
    stdin.resumed = false;
    stdin.setRawMode = (flag) => {
      stdin.isRaw = flag;
      stdin.rawModes.push(flag);
    };
    stdin.resume = () => { stdin.resumed = true; };
    stdin.pause = () => { stdin.paused = true; };

    const detach = attachInteractiveShortcuts({
      stdin,
      onReload: () => events.push('reload'),
      onRestart: () => events.push('restart'),
      onOpen: () => events.push('open'),
      onClear: () => events.push('clear'),
      onGraph: () => events.push('graph'),
      onToggleVerbose: () => events.push('verbose'),
      onHelp: () => events.push('help'),
      onQuit: () => events.push('quit'),
    });

    assert.equal(stdin.isRaw, true);
    assert.equal(stdin.resumed, true);

    stdin.emit('data', Buffer.from('\x1b[A')); // arrow escape ignored
    stdin.emit('data', Buffer.from('r'));
    stdin.emit('data', Buffer.from('S'));
    stdin.emit('data', Buffer.from('o'));
    stdin.emit('data', Buffer.from('c'));
    stdin.emit('data', Buffer.from('g'));
    stdin.emit('data', Buffer.from('v'));
    stdin.emit('data', Buffer.from('?'));
    stdin.emit('data', Buffer.from('q'));
    stdin.emit('data', Buffer.from('x\u0003')); // batched Ctrl+C

    assert.deepEqual(events, ['reload', 'restart', 'open', 'clear', 'graph', 'verbose', 'help', 'quit', 'quit']);

    detach();
    assert.equal(stdin.isRaw, false);
    assert.equal(stdin.paused, true);

    // Events after detach are ignored
    stdin.emit('data', Buffer.from('r'));
    assert.equal(events.length, 9);
  });

  it('HIGH: drains pendingRestart even after an earlier restart throws, prunes stale SCSS partial edges, and watches atomic root nulweld.json renames', async () => {
    // 1. Drain pendingRestart after a failed runRestartOnce
    const dir = makeTempDir('drain-after-throw');
    const port = await getFreePort();
    const entry = path.join(dir, 'server.mjs');
    const validSrc = (tag) => `import http from 'node:http';
const s = http.createServer((_req, res) => { res.writeHead(200); res.end(${JSON.stringify(tag)}); });
s.listen(Number(process.env.PORT), process.env.HOST || '127.0.0.1');
`;
    fs.writeFileSync(entry, validSrc('v1'), 'utf8');
    const backend = await startBackendServer({
      entry,
      port,
      stdio: 'pipe',
      silent: true,
      waitForReady: true,
      readyTimeoutMs: 2500,
    });
    try {
      assert.equal(await (await fetch(`${backend.url}/`)).text(), 'v1');
      // Write crashing entry and start restart #1, immediately fix entry and queue restart #2
      fs.writeFileSync(entry, 'process.exit(1);\n', 'utf8');
      const p1 = backend.restart('broken-first', { waitForReady: true });
      fs.writeFileSync(entry, validSrc('recovered-v2'), 'utf8');
      const p2 = backend.restart('fixed-second', { waitForReady: true });
      await Promise.all([p1, p2]);

      const body = await (await fetch(`${backend.url}/`)).text();
      assert.equal(body, 'recovered-v2', 'Queued pendingRestart must drain and recover even when first restart failed');
    } finally {
      await backend.close();
    }

    // 2. Stale scssPartialMap edges are pruned & atomic root nulweld.json rename triggers reload
    const wsDir = makeTempDir('scss-prune-atomic');
    const webPort = await getFreePort();
    const appDir = path.join(wsDir, 'apps', 'web');
    fs.mkdirSync(appDir, { recursive: true });
    const rootCfgPath = path.join(wsDir, 'nulweld.json');
    fs.writeFileSync(
      rootCfgPath,
      JSON.stringify({ name: 'prune-ws', version: '0.1.0', imports: {}, workspace: { version: 1, scope: 'p' } }),
      'utf8',
    );
    fs.writeFileSync(
      path.join(appDir, 'project.json'),
      JSON.stringify({
        name: 'web',
        projectType: 'application',
        runtime: 'browser',
        targets: { dev: { executor: 'nulweld:dev', options: { port: webPort } } },
      }),
      'utf8',
    );
    fs.writeFileSync(path.join(appDir, 'index.html'), '<!DOCTYPE html><html><head><link rel="stylesheet" href="/a.scss"><link rel="stylesheet" href="/b.scss"></head><body>ok</body></html>', 'utf8');
    const partialFile = path.join(appDir, '_old.scss');
    const scssA = path.join(appDir, 'a.scss');
    const scssB = path.join(appDir, 'b.scss');
    fs.writeFileSync(partialFile, '$c: #111;\n', 'utf8');
    fs.writeFileSync(scssA, "@use './old';\n.a { color: old.$c; }\n", 'utf8');
    fs.writeFileSync(scssB, "@use './old';\n.b { color: old.$c; }\n", 'utf8');

    const dev = await startWorkspaceDev({
      targets: ['web'],
      workspaceRoot: wsDir,
      cwd: wsDir,
      silent: true,
      interactive: false,
    });
    const sse = await connectSse(`http://127.0.0.1:${webPort}`);
    try {
      await waitForQuiet(() => sse.events.length);

      // Remove `@use './old'` from a.scss -> stale edge `_old.scss -> a.scss` must be pruned while `_old.scss -> b.scss` remains
      sse.clear();
      fs.writeFileSync(scssA, '.a { color: #222; }\n', 'utf8');
      await sse.waitForEvent((e) => e.event === 'css');
      await waitForQuiet(() => sse.events.length);

      sse.clear();
      fs.writeFileSync(partialFile, '$c: #333;\n', 'utf8');
      const partialEv = await sse.waitForEvent((e) => e.event === 'css');
      assert.ok(partialEv.data.files.includes('/b.scss'), 'b.scss still uses _old.scss');
      assert.equal(
        partialEv.data.files.includes('/a.scss'),
        false,
        `Stale edge to /a.scss must be pruned, got: ${JSON.stringify(partialEv.data.files)}`,
      );

      // Atomic temp-file + rename over root nulweld.json must still trigger reload via non-recursive rootDir watcher
      await waitForQuiet(() => sse.events.length);
      sse.clear();
      const tmpCfg = path.join(wsDir, 'nulweld.json.tmp');
      fs.writeFileSync(
        tmpCfg,
        JSON.stringify({ name: 'prune-ws', version: '0.1.0', imports: { '@demo/x': '/x.js' }, workspace: { version: 1, scope: 'p' } }),
        'utf8',
      );
      fs.renameSync(tmpCfg, rootCfgPath);
      const cfgReload = await sse.waitForEvent((e) => e.event === 'reload');
      assert.equal(cfgReload.event, 'reload');
    } finally {
      sse.close();
      await dev.close();
    }
  });
});
