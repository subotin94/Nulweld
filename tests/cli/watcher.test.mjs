import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import net from 'node:net';
import { EventEmitter } from 'node:events';
import { pathToFileURL } from 'node:url';
import {
  startWorkspaceDev,
  startBackendServer,
  startDevServer,
  attachInteractiveShortcuts,
  parseDevTargetSpec,
  checkPortAvailable,
  loadWorkspace,
  buildProjectGraph,
} from '../../packages/cli/nulweld.mjs';
import { updateProjectGraphForFiles } from '../../packages/cli/lib/graph.mjs';
import { shouldIgnoreWatchPath } from '../../packages/cli/lib/utils.mjs';
import { HMR_CLIENT_SCRIPT, WATCHED_EXTENSIONS, SERVER_WATCH_EXTENSIONS } from '../../packages/cli/lib/constants.mjs';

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

    let sseA = null;
    let sseB = null;
    let sseIso = null;
    try {
      sseA = await connectSse(`http://127.0.0.1:${portA}`);
      sseB = await connectSse(`http://127.0.0.1:${portB}`);
      sseIso = await connectSse(`http://127.0.0.1:${portIso}`);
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
      sseA?.close();
      sseB?.close();
      sseIso?.close();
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
    let sse = null;
    try {
      sse = await connectSse(`http://127.0.0.1:${portWeb}`);
      const waitQuiet = (quietMs = 90) => waitForQuiet(() => sse.events.length, { quietMs });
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
      sse?.close();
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
    let sse = null;
    try {
      sse = await connectSse(`http://127.0.0.1:${webPort}`);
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
      sse?.close();
      await dev.close();
    }
  });

  it('pre-warms dev compile cache on save, serves conditional 304 Not Modified, invalidates on partial/error edits, and incrementally updates project graph', async () => {
    const wsDir = makeTempDir('fast-cache-inc-graph');
    const webPort = await getFreePort();
    const appDir = path.join(wsDir, 'apps', 'web');
    const libDir = path.join(wsDir, 'libs', 'shared');
    fs.mkdirSync(appDir, { recursive: true });
    fs.mkdirSync(libDir, { recursive: true });

    fs.writeFileSync(
      path.join(wsDir, 'nulweld.json'),
      JSON.stringify({
        name: 'cache-ws',
        version: '0.1.0',
        imports: {},
        workspace: { version: 1, scope: 'acme' },
      }),
      'utf8',
    );
    fs.writeFileSync(
      path.join(libDir, 'project.json'),
      JSON.stringify({
        name: 'shared',
        projectType: 'library',
        runtime: 'isomorphic',
        entry: 'libs/shared/index.ts',
        importPath: '@acme/shared',
      }),
      'utf8',
    );
    fs.writeFileSync(path.join(libDir, 'index.ts'), `export const TAG: string = 'shared-v1';\n`, 'utf8');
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
    fs.writeFileSync(
      path.join(appDir, 'index.html'),
      '<!DOCTYPE html><html><head><link rel="stylesheet" href="/styles.scss"></head><body><script type="module" src="/app.tsx"></script></body></html>',
      'utf8',
    );
    const partialPath = path.join(appDir, '_vars.scss');
    const scssPath = path.join(appDir, 'styles.scss');
    const tsxPath = path.join(appDir, 'app.tsx');
    fs.writeFileSync(partialPath, '$fg: #111111;\n', 'utf8');
    fs.writeFileSync(scssPath, "@use './vars';\nbody { color: vars.$fg; }\n", 'utf8');
    fs.writeFileSync(tsxPath, 'export function App() { return <div>v1</div>; }\n', 'utf8');

    // 1. Unit-verify incremental graph add/remove/delete without rescanning untouched projects
    const ws = loadWorkspace(wsDir, { rootDir: wsDir });
    const g = buildProjectGraph(ws);
    assert.equal(g.dependencies.web.has('shared'), false);

    fs.writeFileSync(
      tsxPath,
      `import { TAG } from '@acme/shared';\nexport function App() { return <div>{TAG}</div>; }\n`,
      'utf8',
    );
    const addRes = updateProjectGraphForFiles(ws, g, [tsxPath]);
    assert.equal(addRes.edgesChanged, true);
    assert.equal(g.dependencies.web.has('shared'), true);
    assert.equal(g.dependents.shared.has('web'), true);

    fs.writeFileSync(tsxPath, 'export function App() { return <div>v1</div>; }\n', 'utf8');
    const rmRes = updateProjectGraphForFiles(ws, g, [tsxPath]);
    assert.equal(rmRes.edgesChanged, true);
    assert.equal(g.dependencies.web.has('shared'), false);
    assert.equal(g.dependents.shared.has('web'), false);

    // 2. Live dev server + pre-warmed compile cache + ETag 304 + invalidation on partial & syntax error
    const dev = await startWorkspaceDev({
      targets: ['web'],
      workspaceRoot: wsDir,
      cwd: wsDir,
      silent: true,
      interactive: false,
    });
    const fe = dev.frontends[0];
    let sse = null;
    try {
      sse = await connectSse(`http://127.0.0.1:${webPort}`);
      await waitForQuiet(() => sse.events.length);

      // Startup primeScssDependencyMap already pre-warmed /styles.scss -> first fetch is a cache HIT (0 misses!)
      const statsBeforeCss = fe.getCacheStats();
      const cssRes1 = await fetch(`http://127.0.0.1:${webPort}/styles.scss`);
      assert.equal(cssRes1.status, 200);
      assert.equal(cssRes1.headers.get('cache-control'), 'no-cache');
      const cssEtag1 = cssRes1.headers.get('etag');
      assert.ok(cssEtag1 && cssEtag1.startsWith('W/"'));
      assert.match(await cssRes1.text(), /#111111/);
      assert.equal(fe.getCacheStats().hits, statsBeforeCss.hits + 1, 'Startup SCSS prime should avoid cold compile');

      // Conditional 304 Not Modified on matching If-None-Match
      const css304 = await fetch(`http://127.0.0.1:${webPort}/styles.scss`, {
        headers: { 'if-none-match': cssEtag1 },
      });
      assert.equal(css304.status, 304);
      assert.equal(css304.headers.get('etag'), cssEtag1);
      assert.ok(fe.getCacheStats().notModified >= 1);

      // Edit SCSS partial -> watcher pre-warms /styles.scss -> old ETag gets fresh 200 with updated CSS & new ETag
      sse.clear();
      fs.writeFileSync(partialPath, '$fg: #22cc88;\n', 'utf8');
      await sse.waitForEvent((e) => e.event === 'css');
      const hitsBeforeHotCss = fe.getCacheStats().hits;
      const cssRes2 = await fetch(`http://127.0.0.1:${webPort}/styles.scss`, {
        headers: { 'if-none-match': cssEtag1 },
      });
      assert.equal(cssRes2.status, 200);
      assert.notEqual(cssRes2.headers.get('etag'), cssEtag1);
      assert.match(await cssRes2.text(), /#22cc88/);
      assert.equal(fe.getCacheStats().hits, hitsBeforeHotCss + 1, 'Watcher validation should pre-warm SCSS cache');

      // Edit app.tsx -> watcher pre-warms /app.tsx -> first HTTP fetch after reload is a cache HIT (0 double compile!)
      await waitForQuiet(() => sse.events.length);
      sse.clear();
      fs.writeFileSync(tsxPath, 'export function App() { return <div>v2-prewarmed</div>; }\n', 'utf8');
      await sse.waitForEvent((e) => e.event === 'reload');

      const hitsBeforeTsx = fe.getCacheStats().hits;
      const missesBeforeTsx = fe.getCacheStats().misses;
      const tsxRes1 = await fetch(`http://127.0.0.1:${webPort}/app.tsx`);
      assert.equal(tsxRes1.status, 200);
      const tsxEtag1 = tsxRes1.headers.get('etag');
      assert.ok(tsxEtag1);
      assert.match(await tsxRes1.text(), /v2-prewarmed/);
      assert.equal(fe.getCacheStats().hits, hitsBeforeTsx + 1, 'Watcher compile-on-save should pre-warm TSX cache');
      assert.equal(fe.getCacheStats().misses, missesBeforeTsx, 'Pre-warmed TSX fetch must not recompile');

      // Conditional 304 on unchanged TSX
      const tsx304 = await fetch(`http://127.0.0.1:${webPort}/app.tsx`, {
        headers: { 'if-none-match': tsxEtag1 },
      });
      assert.equal(tsx304.status, 304);

      // Broken TSX edit (same byte length as v2-prewarmed) invalidates cache immediately via invalidateFile
      await waitForQuiet(() => sse.events.length);
      sse.clear();
      const cacheSizeBeforeBroken = fe.getCacheStats().size;
      const brokenSameLenSrc = 'export function App() { return <div><span>unclosed_err; }\n';
      assert.equal(
        Buffer.byteLength(brokenSameLenSrc, 'utf8'),
        Buffer.byteLength('export function App() { return <div>v2-prewarmed</div>; }\n', 'utf8'),
      );
      fs.writeFileSync(tsxPath, brokenSameLenSrc, 'utf8');
      await sse.waitForEvent((e) => e.event === 'error');
      assert.equal(
        fe.getCacheStats().size,
        cacheSizeBeforeBroken - 1,
        'Broken edit must evict cached app.tsx immediately before HTTP fetch',
      );
      const brokenRes = await fetch(`http://127.0.0.1:${webPort}/app.tsx`, {
        headers: { 'if-none-match': tsxEtag1 },
      });
      assert.equal(brokenRes.status, 500, 'Broken edit must invalidate cached valid compile output');

      // Verify IDE temp/dotdir files are ignored by watcher while .env remains watched, and HMR script closes EventSource cleanly
      const allWatchExts = new Set([...WATCHED_EXTENSIONS, ...SERVER_WATCH_EXTENSIONS]);
      assert.equal(shouldIgnoreWatchPath('.vscode/settings.json', allWatchExts), true);
      assert.equal(shouldIgnoreWatchPath('.idea/workspace.xml', allWatchExts), true);
      assert.equal(shouldIgnoreWatchPath('apps/web/.#app.tsx', allWatchExts), true);
      assert.equal(shouldIgnoreWatchPath('apps/api/.env', allWatchExts), false);
      assert.equal(shouldIgnoreWatchPath('apps/api/.env.local', allWatchExts), false);
      assert.match(HMR_CLIENT_SCRIPT, /pagehide/);
      assert.match(HMR_CLIENT_SCRIPT, /es\.close\(\)/);
    } finally {
      sse?.close();
      await dev.close();
    }
  });

  it('M-2: normalizes encoded/cased pathnames before mount, proxy, HMR, and SSR dispatch and enforces /libs/ runtime isolation', async () => {
    const wsDir = makeTempDir('m2-norm-libs');
    fs.writeFileSync(
      path.join(wsDir, 'nulweld.json'),
      JSON.stringify({
        name: 'm2-ws',
        version: '0.1.0',
        imports: {},
        workspace: { version: 1, scope: 'm2' },
      }),
      'utf8',
    );
    const sharedDir = path.join(wsDir, 'libs', 'shared');
    const nodeLibDir = path.join(wsDir, 'libs', 'node-secret');
    const webDir = path.join(wsDir, 'apps', 'web');
    fs.mkdirSync(sharedDir, { recursive: true });
    fs.mkdirSync(nodeLibDir, { recursive: true });
    fs.mkdirSync(webDir, { recursive: true });

    fs.writeFileSync(
      path.join(sharedDir, 'project.json'),
      JSON.stringify({
        name: 'shared',
        projectType: 'library',
        runtime: 'isomorphic',
        entry: 'libs/shared/index.ts',
        importPath: '@m2/shared',
      }),
      'utf8',
    );
    fs.writeFileSync(path.join(sharedDir, 'index.ts'), 'export const OK = 1;\n', 'utf8');
    fs.writeFileSync(path.join(sharedDir, 'index.test.ts'), 'export const SECRET_TEST = 1;\n', 'utf8');

    fs.writeFileSync(
      path.join(nodeLibDir, 'project.json'),
      JSON.stringify({
        name: 'node-secret',
        projectType: 'library',
        runtime: 'node',
        entry: 'libs/node-secret/secret.ts',
        importPath: '@m2/node-secret',
      }),
      'utf8',
    );
    fs.writeFileSync(path.join(nodeLibDir, 'secret.ts'), 'export const DB_PASS = "top-secret";\n', 'utf8');

    fs.writeFileSync(
      path.join(webDir, 'project.json'),
      JSON.stringify({
        name: 'web',
        projectType: 'application',
        runtime: 'browser',
      }),
      'utf8',
    );
    fs.writeFileSync(path.join(webDir, 'index.html'), '<!DOCTYPE html><html><body>web</body></html>', 'utf8');

    // A: appDir contains libsDir (same as `startDevServer({ dir: '.' })`)
    const rootDev = await startDevServer({
      dir: wsDir,
      workspaceRoot: wsDir,
      port: 0,
      silent: true,
    });
    try {
      const okRes = await fetch(`${rootDev.url}/libs/shared/index.ts`);
      assert.equal(okRes.status, 200);

      for (const blockedPath of [
        '/libs/shared/index.test.ts',
        '/%6cibs/shared/index.test.ts',
        '/%6cibs/node-secret/secret.ts',
        '/%6cibs/node-secret/secret.js',
        '/%6cibs/node-secret/secret',
        '/%2flibs/node-secret/secret.ts',
        '/%2e/libs/node-secret/secret.ts',
      ]) {
        const res = await fetch(`${rootDev.url}${blockedPath}`);
        assert.equal(res.status, 403, `Expected 403 for ${blockedPath}, got ${res.status}`);
      }
      if (process.platform === 'win32' || process.platform === 'darwin') {
        for (const casedPath of ['/LIBS/shared/index.test.ts', '/LIBS/node-secret/secret.ts']) {
          const res = await fetch(`${rootDev.url}${casedPath}`);
          assert.equal(res.status, 403, `Expected 403 for ${casedPath}, got ${res.status}`);
        }
      }
    } finally {
      await rootDev.close();
    }

    // B: SSR mode must NOT misroute encoded /%61pi/..., /%5f_devtools, /%6cibs/..., or /%5f_nulweld_hmr into proxySsrHtmlRequest
    const upstreamHits = [];
    const upstream = http.createServer((req, res) => {
      upstreamHits.push(req.url);
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!DOCTYPE html><html><body>UPSTREAM:${req.url}</body></html>`);
    });
    await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
    const upstreamPort = upstream.address().port;

    const ssrDev = await startDevServer({
      dir: webDir,
      workspaceRoot: wsDir,
      port: 0,
      proxy: `http://127.0.0.1:${upstreamPort}`,
      ssr: true,
      silent: true,
    });
    try {
      const htmlHeaders = { Accept: 'text/html' };

      // Normal extensionless page goes through proxySsrHtmlRequest -> injects HMR client script
      const pageRes = await fetch(`${ssrDev.url}/orders`, { headers: htmlHeaders });
      assert.equal(pageRes.status, 200);
      assert.match(await pageRes.text(), /__nulweld_hmr_client/);

      // Encoded proxy prefixes go through proxyRequest (NOT proxySsrHtmlRequest, so no HMR HTML rewrite)
      const apiRes = await fetch(`${ssrDev.url}/%61pi/orders`, { headers: htmlHeaders });
      assert.equal(apiRes.status, 200);
      assert.doesNotMatch(await apiRes.text(), /__nulweld_hmr_client/);

      const devtoolsRes = await fetch(`${ssrDev.url}/%5f_devtools`, { headers: htmlHeaders });
      assert.equal(devtoolsRes.status, 200);
      assert.doesNotMatch(await devtoolsRes.text(), /__nulweld_hmr_client/);

      // Encoded /libs/ path with Accept: text/html must NOT fall through to SSR proxy
      const hitsBeforeLibs = upstreamHits.length;
      const libsRes = await fetch(`${ssrDev.url}/%6cibs/node-secret/secret`, { headers: htmlHeaders });
      assert.equal(libsRes.status, 403);
      assert.equal(upstreamHits.length, hitsBeforeLibs, 'Encoded /libs/ request must not hit SSR upstream');

      // Encoded HMR endpoint must resolve to SSE stream, not SSR proxy
      const hitsBeforeHmr = upstreamHits.length;
      const hmrStatusAndType = await new Promise((resolve, reject) => {
        const req = http.get(`${ssrDev.url}/%5f_nulweld_hmr`, { headers: htmlHeaders }, (res) => {
          const out = { status: res.statusCode, contentType: res.headers['content-type'] || '' };
          req.destroy();
          res.destroy();
          resolve(out);
        });
        req.on('error', reject);
      });
      assert.equal(hmrStatusAndType.status, 200);
      assert.match(hmrStatusAndType.contentType, /text\/event-stream/);
      assert.equal(upstreamHits.length, hitsBeforeHmr, 'Encoded /__nulweld_hmr must not hit SSR upstream');
    } finally {
      await ssrDev.close();
      await new Promise((r) => upstream.close(() => r()));
    }
  });

  it('M-3: skips compileCache insertion on TOCTOU concurrent edits in primeCompiledCache and sendFile (TSX & SCSS)', async () => {
    const dir = makeTempDir('m3-toctou');
    const appFile = path.join(dir, 'app.tsx');
    const raceTsx = path.join(dir, 'race.tsx');
    const partialFile = path.join(dir, '_vars.scss');
    const scssFile = path.join(dir, 'styles.scss');
    const racePartial = path.join(dir, '_race-tokens.scss');
    const raceScss = path.join(dir, 'race.scss');

    fs.writeFileSync(path.join(dir, 'index.html'), '<!DOCTYPE html><html><body>ok</body></html>', 'utf8');
    fs.writeFileSync(appFile, 'export const APP = "v1";\n', 'utf8');
    fs.writeFileSync(raceTsx, 'export const RACE = "v1";\n', 'utf8');
    fs.writeFileSync(partialFile, '$c: #111111;\n', 'utf8');
    fs.writeFileSync(scssFile, "@use './vars';\nbody { color: vars.$c; }\n", 'utf8');
    fs.writeFileSync(racePartial, '$rc: #aa0000;\n', 'utf8');
    fs.writeFileSync(raceScss, "@use './race-tokens' as rt;\nbody { color: rt.$rc; }\n", 'utf8');

    const dev = await startDevServer({
      dir,
      workspaceRoot: dir,
      port: 0,
      managedWatch: true,
      silent: true,
    });
    try {
      // 1. primeCompiledCache rejects stale TSX stat
      const stApp1 = fs.statSync(appFile, { bigint: true });
      fs.writeFileSync(appFile, 'export const APP = "v2-updated-on-disk";\n', 'utf8');
      dev.primeCompiledCache(appFile, {
        kind: 'tsx',
        mtimeNs: stApp1.mtimeNs,
        size: stApp1.size,
        code: 'export const APP = "STALE_PRIMED";\n',
      });
      const appBody = await (await fetch(`${dev.url}/app.tsx`)).text();
      assert.match(appBody, /v2-updated-on-disk/);
      assert.doesNotMatch(appBody, /STALE_PRIMED/);

      // 2. primeCompiledCache rejects stale SCSS dependency snapshot even when entry stat is unchanged
      const stEntry = fs.statSync(scssFile, { bigint: true });
      const stPartial1 = fs.statSync(partialFile, { bigint: true });
      fs.writeFileSync(partialFile, '$c: #00cc44;\n', 'utf8');
      const nextTime = new Date(Date.now() + 2000);
      fs.utimesSync(partialFile, nextTime, nextTime);
      dev.primeCompiledCache(scssFile, {
        kind: 'scss',
        mtimeNs: stEntry.mtimeNs,
        size: stEntry.size,
        code: 'body { color: #dead00; }\n',
        dependencies: [partialFile],
        depSnapshots: [{ path: path.resolve(partialFile), mtimeNs: stPartial1.mtimeNs, size: stPartial1.size }],
      });
      const cssBody = await (await fetch(`${dev.url}/styles.scss`)).text();
      assert.match(cssBody, /#00cc44/);
      assert.doesNotMatch(cssBody, /#dead00/);

      // 3. sendFile skips caching TSX when file mutates between stBefore and stAfter
      const origReadFileSync = fs.readFileSync;
      const realRaceTsx = fs.realpathSync(raceTsx);
      let injectedTsxRace = false;
      fs.readFileSync = function patchedRead(filePath, ...rest) {
        const res = origReadFileSync.call(fs, filePath, ...rest);
        if (!injectedTsxRace && typeof filePath === 'string' && path.resolve(filePath) === realRaceTsx) {
          injectedTsxRace = true;
          fs.writeFileSync(raceTsx, 'export const RACE = "v2-after-race";\n', 'utf8');
          const bumped = new Date(Date.now() + 3000);
          fs.utimesSync(raceTsx, bumped, bumped);
        }
        return res;
      };
      try {
        const r1 = await fetch(`${dev.url}/race.tsx`);
        assert.equal(r1.status, 200);
        assert.match(await r1.text(), /v1/);
      } finally {
        fs.readFileSync = origReadFileSync;
      }
      assert.equal(injectedTsxRace, true);
      const r2 = await fetch(`${dev.url}/race.tsx`);
      assert.equal(r2.status, 200);
      assert.match(await r2.text(), /v2-after-race/, 'sendFile must not cache V1 output under V2 stat');

      // 4. sendFile skips caching SCSS when partial mutates during compileScss
      // Warm once so dependency is known, then invalidate and race on the next compile
      const warmCss = await (await fetch(`${dev.url}/race.scss`)).text();
      assert.match(warmCss, /#aa0000/);
      dev.invalidateFile(raceScss);

      const realRacePartial = fs.realpathSync(racePartial);
      let injectedScssRace = false;
      fs.readFileSync = function patchedScssRead(filePath, ...rest) {
        const res = origReadFileSync.call(fs, filePath, ...rest);
        if (!injectedScssRace && typeof filePath === 'string' && path.resolve(filePath) === realRacePartial) {
          injectedScssRace = true;
          fs.writeFileSync(racePartial, '$rc: #0077ff;\n', 'utf8');
          const bumped = new Date(Date.now() + 4000);
          fs.utimesSync(racePartial, bumped, bumped);
        }
        return res;
      };
      try {
        const s1 = await fetch(`${dev.url}/race.scss`);
        assert.equal(s1.status, 200);
        assert.match(await s1.text(), /#aa0000/);
      } finally {
        fs.readFileSync = origReadFileSync;
      }
      assert.equal(injectedScssRace, true);
      const s2 = await fetch(`${dev.url}/race.scss`);
      assert.equal(s2.status, 200);
      assert.match(await s2.text(), /#0077ff/, 'sendFile must not cache stale SCSS under mutated partial stat');
    } finally {
      await dev.close();
    }
  });

  it('M-4: handles SCSS partial invalidation, stale-edge pruning, webPath mapping, and ../partial compilation under symlinked/junctioned workspace roots', async () => {
    const baseDir = makeTempDir('m4-symlink');
    const realWs = path.join(baseDir, 'real-ws');
    const linkWs = path.join(baseDir, 'link-ws');
    const webPort = await getFreePort();
    const realAppDir = path.join(realWs, 'apps', 'web');
    const realSubDir = path.join(realAppDir, 'sub');
    fs.mkdirSync(realSubDir, { recursive: true });

    fs.writeFileSync(
      path.join(realWs, 'nulweld.json'),
      JSON.stringify({ name: 'sym-ws', version: '0.1.0', imports: {}, workspace: { version: 1, scope: 'sym' } }),
      'utf8',
    );
    fs.writeFileSync(
      path.join(realAppDir, 'project.json'),
      JSON.stringify({
        name: 'web',
        projectType: 'application',
        runtime: 'browser',
        targets: { dev: { executor: 'nulweld:dev', options: { port: webPort } } },
      }),
      'utf8',
    );
    fs.writeFileSync(
      path.join(realAppDir, 'index.html'),
      '<!DOCTYPE html><html><head><link rel="stylesheet" href="/a.scss"><link rel="stylesheet" href="/b.scss"><link rel="stylesheet" href="/sub/nested.scss"></head><body>ok</body></html>',
      'utf8',
    );
    fs.writeFileSync(path.join(realAppDir, '_tokens.scss'), '$accent: #112233;\n', 'utf8');
    fs.writeFileSync(path.join(realAppDir, '_old.scss'), '$old: #445566;\n', 'utf8');
    fs.writeFileSync(path.join(realAppDir, 'a.scss'), "@use './old';\n.a { color: old.$old; }\n", 'utf8');
    fs.writeFileSync(path.join(realAppDir, 'b.scss'), "@use './old';\n.b { color: old.$old; }\n", 'utf8');
    fs.writeFileSync(path.join(realSubDir, 'nested.scss'), "@use '../tokens';\n.nested { color: tokens.$accent; }\n", 'utf8');

    try {
      fs.symlinkSync(realWs, linkWs, process.platform === 'win32' ? 'junction' : 'dir');
    } catch {
      return; // Skip only if platform denies both symlinks and junctions
    }

    const linkAppDir = path.join(linkWs, 'apps', 'web');
    const dev = await startWorkspaceDev({
      targets: ['web'],
      workspaceRoot: linkWs,
      cwd: linkWs,
      silent: true,
      interactive: false,
    });
    let sse = null;
    try {
      const fe = dev.frontends[0];
      sse = await connectSse(`http://127.0.0.1:${webPort}`);
      await waitForQuiet(() => sse.events.length);

      // webPathForDiskFile resolves BOTH logical (symlinked) and realpath disk paths
      assert.equal(fe.webPathForDiskFile(path.join(linkAppDir, 'a.scss')), '/a.scss');
      assert.equal(fe.webPathForDiskFile(path.join(realAppDir, 'a.scss')), '/a.scss');
      assert.equal(fe.webPathForDiskFile(path.join(realSubDir, 'nested.scss')), '/sub/nested.scss');

      // Fetch /a.scss and /sub/nested.scss (exercising sendFile recordScssDeps with realFile vs logical path)
      const nestedRes1 = await fetch(`http://127.0.0.1:${webPort}/sub/nested.scss`);
      assert.equal(nestedRes1.status, 200);
      assert.match(await nestedRes1.text(), /#112233/);
      const aRes1 = await fetch(`http://127.0.0.1:${webPort}/a.scss`);
      assert.equal(aRes1.status, 200);

      // Edit _tokens.scss -> nested.scss (`@use '../tokens'`) must compile cleanly (no SCSS path traversal error!) & hot-swap
      sse.clear();
      fs.writeFileSync(path.join(linkAppDir, '_tokens.scss'), '$accent: #ee6600;\n', 'utf8');
      const tokEv = await sse.waitForEvent((e) => e.event === 'css' || e.event === 'error');
      assert.equal(tokEv.event, 'css', `Expected css hot-swap, got: ${JSON.stringify(tokEv)}`);
      assert.ok(tokEv.data.files.includes('/sub/nested.scss'), `Expected /sub/nested.scss in ${JSON.stringify(tokEv.data)}`);
      const nestedRes2 = await fetch(`http://127.0.0.1:${webPort}/sub/nested.scss`);
      assert.match(await nestedRes2.text(), /#ee6600/);

      // Remove `@use './old'` from a.scss -> editing _old.scss must prune stale edge to /a.scss while keeping /b.scss
      await waitForQuiet(() => sse.events.length);
      sse.clear();
      fs.writeFileSync(path.join(linkAppDir, 'a.scss'), '.a { color: #999; }\n', 'utf8');
      await sse.waitForEvent((e) => e.event === 'css');
      await waitForQuiet(() => sse.events.length);

      sse.clear();
      fs.writeFileSync(path.join(linkAppDir, '_old.scss'), '$old: #00aa88;\n', 'utf8');
      const oldEv = await sse.waitForEvent((e) => e.event === 'css');
      assert.ok(oldEv.data.files.includes('/b.scss'), `Expected /b.scss in ${JSON.stringify(oldEv.data)}`);
      assert.equal(
        oldEv.data.files.includes('/a.scss'),
        false,
        `Stale edge to /a.scss must be pruned under symlinked workspace root, got: ${JSON.stringify(oldEv.data)}`,
      );
    } finally {
      sse?.close();
      await dev.close();
    }
  });

  it('M-5: detects same-mtime, same-size edits to .env, non-manifest .json, and .svg via content hashing', async () => {
    const wsDir = makeTempDir('m5-same-tick-hash');
    const [portWeb, portApi] = await Promise.all([getFreePort(), getFreePort()]);
    const webDir = path.join(wsDir, 'apps', 'web');
    const apiDir = path.join(wsDir, 'apps', 'api');
    fs.mkdirSync(webDir, { recursive: true });
    fs.mkdirSync(apiDir, { recursive: true });

    fs.writeFileSync(
      path.join(wsDir, 'nulweld.json'),
      JSON.stringify({ name: 'm5-ws', version: '0.1.0', imports: {}, workspace: { version: 1, scope: 'm5' } }),
      'utf8',
    );
    fs.writeFileSync(
      path.join(webDir, 'project.json'),
      JSON.stringify({
        name: 'web',
        projectType: 'application',
        runtime: 'browser',
        targets: { dev: { executor: 'nulweld:dev', options: { port: portWeb, apiProject: 'api', apiPort: portApi } } },
      }),
      'utf8',
    );
    fs.writeFileSync(
      path.join(apiDir, 'project.json'),
      JSON.stringify({
        name: 'api',
        projectType: 'application',
        runtime: 'node',
        targets: { dev: { executor: 'nulweld:server', options: { entry: 'apps/api/main.ts', port: portApi, watch: true } } },
      }),
      'utf8',
    );
    const dataJson = path.join(webDir, 'data.json');
    const iconSvg = path.join(webDir, 'icon.svg');
    const envFile = path.join(apiDir, '.env');
    fs.writeFileSync(path.join(webDir, 'index.html'), '<!DOCTYPE html><html><body>m5</body></html>', 'utf8');
    fs.writeFileSync(dataJson, '{"v":"1"}\n', 'utf8');
    fs.writeFileSync(iconSvg, '<svg id="a"/>\n', 'utf8');
    fs.writeFileSync(envFile, 'TAG=aaaa\n', 'utf8');
    fs.writeFileSync(
      path.join(apiDir, 'main.ts'),
      `import fs from 'node:fs';
import http from 'node:http';
const envVal = fs.readFileSync(${JSON.stringify(envFile)}, 'utf8').trim();
const server = http.createServer((_req, res) => {
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ envVal }));
});
server.listen(Number(process.env.PORT), process.env.HOST || '127.0.0.1');
`,
      'utf8',
    );

    const dev = await startWorkspaceDev({
      targets: ['web'],
      workspaceRoot: wsDir,
      cwd: wsDir,
      silent: true,
      interactive: false,
    });
    let sse = null;
    try {
      sse = await connectSse(`http://127.0.0.1:${portWeb}`);
      await waitForQuiet(() => sse.events.length);

      // 1. Prime snapshot for data.json with a pinned exact-second mtime, then overwrite with same byte length AND identical mtimeNs
      const pinnedJsonTime = new Date(Math.floor(Date.now() / 1000) * 1000 - 5000);
      sse.clear();
      fs.writeFileSync(dataJson, '{"v":"2"}\n', 'utf8');
      fs.utimesSync(dataJson, pinnedJsonTime, pinnedJsonTime);
      await sse.waitForEvent((e) => e.event === 'reload');
      const stJson1 = fs.statSync(dataJson, { bigint: true });
      await waitForQuiet(() => sse.events.length);

      sse.clear();
      fs.writeFileSync(dataJson, '{"v":"3"}\n', 'utf8');
      fs.utimesSync(dataJson, pinnedJsonTime, pinnedJsonTime);
      const stJson2 = fs.statSync(dataJson, { bigint: true });
      assert.equal(stJson2.mtimeNs, stJson1.mtimeNs, 'test setup requires identical mtimeNs');
      assert.equal(stJson2.size, stJson1.size, 'test setup requires identical byte size');
      await sse.waitForEvent((e) => e.event === 'reload');
      assert.equal((await (await fetch(`http://127.0.0.1:${portWeb}/data.json`)).json()).v, '3');

      // 2. Same for icon.svg
      const pinnedSvgTime = new Date(Math.floor(Date.now() / 1000) * 1000 - 4000);
      await waitForQuiet(() => sse.events.length);
      sse.clear();
      fs.writeFileSync(iconSvg, '<svg id="b"/>\n', 'utf8');
      fs.utimesSync(iconSvg, pinnedSvgTime, pinnedSvgTime);
      await sse.waitForEvent((e) => e.event === 'reload');
      const stSvg1 = fs.statSync(iconSvg, { bigint: true });
      await waitForQuiet(() => sse.events.length);

      sse.clear();
      fs.writeFileSync(iconSvg, '<svg id="c"/>\n', 'utf8');
      fs.utimesSync(iconSvg, pinnedSvgTime, pinnedSvgTime);
      const stSvg2 = fs.statSync(iconSvg, { bigint: true });
      assert.equal(stSvg2.mtimeNs, stSvg1.mtimeNs);
      assert.equal(stSvg2.size, stSvg1.size);
      await sse.waitForEvent((e) => e.event === 'reload');
      assert.match(await (await fetch(`http://127.0.0.1:${portWeb}/icon.svg`)).text(), /id="c"/);

      // 3. Same for backend .env -> must restart api and serve updated value
      const pinnedEnvTime = new Date(Math.floor(Date.now() / 1000) * 1000 - 3000);
      await waitForQuiet(() => sse.events.length);
      sse.clear();
      fs.writeFileSync(envFile, 'TAG=bbbb\n', 'utf8');
      fs.utimesSync(envFile, pinnedEnvTime, pinnedEnvTime);
      await sse.waitForEvent((e) => e.event === 'reload', 6000);
      const stEnv1 = fs.statSync(envFile, { bigint: true });
      await waitForQuiet(() => sse.events.length);

      sse.clear();
      fs.writeFileSync(envFile, 'TAG=cccc\n', 'utf8');
      fs.utimesSync(envFile, pinnedEnvTime, pinnedEnvTime);
      const stEnv2 = fs.statSync(envFile, { bigint: true });
      assert.equal(stEnv2.mtimeNs, stEnv1.mtimeNs);
      assert.equal(stEnv2.size, stEnv1.size);
      await sse.waitForEvent((e) => e.event === 'reload', 6000);
      const apiRes = await (await fetch(`http://127.0.0.1:${portWeb}/api/env`)).json();
      assert.equal(apiRes.envVal, 'TAG=cccc');
    } finally {
      sse?.close();
      await dev.close();
    }
  });

  it('M-6: terminates backend grandchild subprocess tree on Windows close() without orphaning', { skip: process.platform !== 'win32' }, async () => {
    const dir = makeTempDir('m6-win-tree');
    const port = await getFreePort();
    const entry = path.join(dir, 'server.mjs');
    const pidFile = path.join(dir, 'grandchild.pid');
    fs.writeFileSync(
      entry,
      `import fs from 'node:fs';
import http from 'node:http';
import { spawn } from 'node:child_process';
const gc = spawn(process.execPath, ['-e', 'setInterval(() => {}, 60000);'], { stdio: 'ignore', detached: true, windowsHide: true });
gc.unref();
fs.writeFileSync(${JSON.stringify(pidFile)}, String(gc.pid), 'utf8');
const server = http.createServer((_req, res) => { res.writeHead(200); res.end('ok'); });
server.listen(Number(process.env.PORT), process.env.HOST || '127.0.0.1');
`,
      'utf8',
    );

    let grandchildPid = 0;
    const backend = await startBackendServer({
      entry,
      port,
      stdio: 'pipe',
      silent: true,
      waitForReady: true,
    });
    try {
      await waitForCondition(() => fs.existsSync(pidFile) && Number(fs.readFileSync(pidFile, 'utf8').trim()) > 0, {
        label: 'grandchild pid file',
      });
      grandchildPid = Number(fs.readFileSync(pidFile, 'utf8').trim());
      // Confirm grandchild is alive before teardown
      assert.doesNotThrow(() => process.kill(grandchildPid, 0));

      await backend.close();

      // Grandchild must be terminated by taskkill /T /F
      let stillAlive = true;
      try {
        process.kill(grandchildPid, 0);
      } catch (err) {
        if (err && err.code === 'ESRCH') stillAlive = false;
      }
      assert.equal(stillAlive, false, `Grandchild PID ${grandchildPid} was orphaned on Windows backend close()`);
    } finally {
      await backend.close();
      if (grandchildPid > 0) {
        try { process.kill(grandchildPid, 'SIGKILL'); } catch {}
      }
    }
  });

  it('L-1: attaches upgrade socket error listener immediately, guards pre-101 writes, and avoids duplicate error listeners', async () => {
    const dir = makeTempDir('l1-upgrade');
    fs.writeFileSync(path.join(dir, 'index.html'), '<!DOCTYPE html><html><body>ok</body></html>', 'utf8');

    const upstream = net.createServer((sock) => {
      sock.on('error', () => {});
      sock.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
    });
    await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
    const upstreamPort = upstream.address().port;

    const dev = await startDevServer({
      dir,
      workspaceRoot: dir,
      port: 0,
      proxy: `http://127.0.0.1:${upstreamPort}`,
      managedWatch: true,
      silent: true,
    });
    try {
      // 1. Pre-101 write guard & immediate error listener on rejected upgrade (unwritable/destroyed socket)
      const makeMockSocket = ({ destroyed = false, writable = true } = {}) => {
        const sock = new EventEmitter();
        sock.destroyed = destroyed;
        sock.writable = writable;
        sock.writes = [];
        sock.write = (chunk) => {
          sock.writes.push(String(chunk));
          return true;
        };
        sock.destroy = () => {
          sock.destroyed = true;
          sock.writable = false;
        };
        return sock;
      };

      const unwritableSock = makeMockSocket({ destroyed: false, writable: false });
      dev.server.emit(
        'upgrade',
        { url: '/ws/test', method: 'GET', headers: { host: 'evil.example' }, socket: {} },
        unwritableSock,
        Buffer.alloc(0),
      );
      assert.equal(unwritableSock.listenerCount('error'), 1, 'upgrade handler must attach error listener immediately');
      assert.equal(unwritableSock.writes.length, 0, 'must not write pre-101 response to non-writable socket');
      assert.doesNotThrow(() => unwritableSock.emit('error', new Error('ECONNRESET')));

      // 2. Valid proxied upgrade hands off error listener cleanly with no duplicates
      const validSock = makeMockSocket({ destroyed: false, writable: true });
      validSock.pipe = () => validSock;
      validSock.end = (cb) => { if (cb) cb(); };
      dev.server.emit(
        'upgrade',
        {
          url: '/ws/chat',
          method: 'GET',
          headers: {
            host: `127.0.0.1:${dev.port}`,
            upgrade: 'websocket',
            connection: 'Upgrade',
            'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==',
          },
          rawHeaders: [],
          socket: { remoteAddress: '127.0.0.1' },
        },
        validSock,
        Buffer.alloc(0),
      );
      assert.equal(validSock.listenerCount('error'), 1, 'proxied upgrade must swap error listener without duplicates');
      assert.doesNotThrow(() => validSock.emit('error', new Error('ECONNRESET')));
    } finally {
      await dev.close();
      await new Promise((r) => upstream.close(() => r()));
    }
  });

  it('L-2: HMR_CLIENT_SCRIPT omits beforeunload, closes on pagehide, and reconnects on BFCache pageshow', async () => {
    assert.doesNotMatch(HMR_CLIENT_SCRIPT, /\bbeforeunload\b/);
    assert.match(HMR_CLIENT_SCRIPT, /\bpagehide\b/);
    assert.match(HMR_CLIENT_SCRIPT, /\bpageshow\b/);
    assert.match(HMR_CLIENT_SCRIPT, /\.persisted\b/);

    // Execute the actual script body in an isolated temp ESM module with mocked window + EventSource (no eval/new Function)
    const dir = makeTempDir('l2-bfcache');
    const scriptBody = HMR_CLIENT_SCRIPT
      .replace(/^<script[^>]*>\s*/i, '')
      .replace(/\s*<\/script>\s*$/i, '');
    const runnerPath = path.join(dir, 'hmr-client-probe.mjs');
    fs.writeFileSync(
      runnerPath,
      `export function runHmrClientProbe() {
  const windowListeners = new Map();
  const created = [];
  class MockEventSource {
    constructor(url) {
      this.url = url;
      this.closed = false;
      this.listeners = new Map();
      created.push(this);
    }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push(fn);
    }
    close() {
      this.closed = true;
    }
  }
  const prevWin = globalThis.window;
  const prevDoc = globalThis.document;
  const prevLoc = globalThis.location;
  const prevEs = globalThis.EventSource;
  globalThis.EventSource = MockEventSource;
  globalThis.location = { href: 'http://127.0.0.1:4200/', origin: 'http://127.0.0.1:4200', reload() {} };
  globalThis.document = { getElementById: () => null, querySelectorAll: () => [] };
  globalThis.window = {
    addEventListener(type, fn) {
      if (!windowListeners.has(type)) windowListeners.set(type, []);
      windowListeners.get(type).push(fn);
    },
  };
  try {
${scriptBody}
    const emit = (type, ev) => {
      for (const fn of windowListeners.get(type) || []) fn(ev);
    };
    const countAfterInit = created.length;
    emit('pageshow', { persisted: false });
    const countAfterNonPersistedShow = created.length;
    emit('pagehide', { persisted: true });
    const firstClosedOnPagehide = created[0]?.closed === true;
    emit('pageshow', { persisted: true });
    const countAfterPersistedShow = created.length;
    const secondOpen = created[1]?.closed === false;
    return {
      hasBeforeUnload: windowListeners.has('beforeunload'),
      countAfterInit,
      countAfterNonPersistedShow,
      firstClosedOnPagehide,
      countAfterPersistedShow,
      secondOpen,
    };
  } finally {
    globalThis.window = prevWin;
    globalThis.document = prevDoc;
    globalThis.location = prevLoc;
    globalThis.EventSource = prevEs;
  }
}
`,
      'utf8',
    );
    const mod = await import(pathToFileURL(runnerPath).href);
    const res = mod.runHmrClientProbe();
    assert.equal(res.hasBeforeUnload, false, 'HMR client must not register beforeunload');
    assert.equal(res.countAfterInit, 1);
    assert.equal(res.countAfterNonPersistedShow, 1, 'non-persisted pageshow must not duplicate EventSource');
    assert.equal(res.firstClosedOnPagehide, true, 'pagehide must close EventSource');
    assert.equal(res.countAfterPersistedShow, 2, 'BFCache persisted pageshow must reconnect EventSource');
    assert.equal(res.secondOpen, true);
  });

  it('L-3: evicts and destroys stalled SSE clients exceeding 1 MB write buffer while keeping healthy clients alive', async () => {
    const dir = makeTempDir('l3-sse-backpressure');
    fs.writeFileSync(path.join(dir, 'index.html'), '<!DOCTYPE html><html><body>ok</body></html>', 'utf8');

    const dev = await startDevServer({
      dir,
      workspaceRoot: dir,
      port: 0,
      managedWatch: true,
      silent: true,
    });
    let healthySse = null;
    let stalledSock = null;
    try {
      healthySse = await connectSse(dev.url);

      // Connect a raw TCP client to /__nulweld_hmr and pause reading so server writes accumulate in socket buffer
      stalledSock = await new Promise((resolve, reject) => {
        const s = net.connect({ host: '127.0.0.1', port: dev.port }, () => {
          s.pause();
          s.write(`GET /__nulweld_hmr HTTP/1.1\r\nHost: 127.0.0.1:${dev.port}\r\n\r\n`);
          resolve(s);
        });
        s.on('error', () => {});
        s.once('error', reject);
      });
      await waitForCondition(() => dev.getClientCount() === 2, { label: 'both SSE clients registered' });

      // Push SSE events while healthySse actively drains; stalledSock backs up past 1 MB and is evicted & destroyed
      const bigMsg = 'X'.repeat(256 * 1024);
      for (let i = 0; i < 48 && dev.getClientCount() > 1; i++) {
        healthySse.clear();
        dev.broadcastError({ file: 'big.tsx', message: `${i}:${bigMsg}` });
        await healthySse.waitForEvent((e) => e.event === 'error' && e.data?.message?.startsWith(`${i}:`));
      }
      assert.equal(dev.getClientCount(), 1, 'stalled SSE client exceeding 1 MB buffer must be evicted');

      healthySse.clear();
      dev.broadcastReload('recovered.tsx');
      const ev = await healthySse.waitForEvent((e) => e.event === 'reload');
      assert.equal(ev.data.file, 'recovered.tsx');
    } finally {
      stalledSock?.destroy();
      healthySse?.close();
      await dev.close();
    }
  });
});
