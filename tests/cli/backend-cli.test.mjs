import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import net from 'node:net';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  startBackendServer,
  startDevServer,
  buildProject,
  dbGenerate,
  dbMigrate,
  dbRevert,
  dbStatus,
  dbSeed,
  auditProject,
  isNodeAllowedFile,
} from '../../packages/cli/nulweld.mjs';
import { DataSource } from '../../packages/orm/index.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '../..');
const CLI_ENTRY = path.join(REPO_ROOT, 'packages', 'cli', 'nulweld.mjs');
const ORM_IMPORT = pathToFileURL(path.join(REPO_ROOT, 'packages', 'orm', 'index.js')).href;
const SERVER_IMPORT = pathToFileURL(path.join(REPO_ROOT, 'packages', 'server', 'index.js')).href;
const DECORATORS_IMPORT = pathToFileURL(path.join(REPO_ROOT, 'packages', 'server', 'decorators.js')).href;

const tempDirs = [];

function makeTempDir(prefix = 'nulweld-be-cli-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

after(() => {
  for (const dir of tempDirs) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // Ignore transient Windows file-lock races during tmp cleanup
    }
  }
});

function rawHttpRequest(port, rawPath, { method = 'GET', headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: rawPath, method, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        resolve({
          status: res.statusCode,
          headers: res.headers,
          body: Buffer.concat(chunks).toString('utf8'),
        });
      });
    });
    req.on('error', reject);
    if (body !== null) req.write(body);
    req.end();
  });
}

function encodeClientMaskedTextFrame(text) {
  const payload = Buffer.from(text, 'utf8');
  const mask = crypto.randomBytes(4);
  const header = Buffer.alloc(payload.length < 126 ? 6 : 8);
  header[0] = 0x81; // FIN + text opcode
  let offset = 2;
  if (payload.length < 126) {
    header[1] = 0x80 | payload.length;
  } else {
    header[1] = 0x80 | 126;
    header.writeUInt16BE(payload.length, 2);
    offset = 4;
  }
  mask.copy(header, offset);
  const masked = Buffer.alloc(payload.length);
  for (let i = 0; i < payload.length; i++) {
    masked[i] = payload[i] ^ mask[i & 3];
  }
  return Buffer.concat([header, masked]);
}

function decodeServerTextFrame(buf) {
  if (buf.length < 2) return null;
  const opcode = buf[0] & 0x0f;
  const lenByte = buf[1] & 0x7f;
  let offset = 2;
  let payloadLen = lenByte;
  if (lenByte === 126) {
    if (buf.length < 4) return null;
    payloadLen = buf.readUInt16BE(2);
    offset = 4;
  }
  if (buf.length < offset + payloadLen) return null;
  return {
    opcode,
    text: buf.subarray(offset, offset + payloadLen).toString('utf8'),
  };
}

function rawUpgradeRequest(port, rawPath, extraHeaders = {}) {
  return new Promise((resolve, reject) => {
    const key = crypto.randomBytes(16).toString('base64');
    const sock = net.connect({ host: '127.0.0.1', port }, () => {
      const lines = [
        `GET ${rawPath} HTTP/1.1`,
        `Host: 127.0.0.1:${port}`,
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Key: ${key}`,
        'Sec-WebSocket-Version: 13',
        ...Object.entries(extraHeaders).map(([k, v]) => `${k}: ${v}`),
        '',
        '',
      ];
      sock.write(lines.join('\r\n'));
    });

    let buf = Buffer.alloc(0);
    const onData = (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      const headerEnd = buf.indexOf('\r\n\r\n');
      if (headerEnd !== -1) {
        sock.off('data', onData);
        const headText = buf.subarray(0, headerEnd).toString('utf8');
        const rest = buf.subarray(headerEnd + 4);
        const statusLine = headText.split('\r\n')[0] || '';
        const statusMatch = statusLine.match(/HTTP\/1\.1\s+(\d+)/);
        const status = statusMatch ? Number(statusMatch[1]) : 0;
        resolve({ status, headText, rest, socket: sock, key });
      }
    };
    sock.on('data', onData);
    sock.on('error', reject);
  });
}

describe('CLI ORM database lifecycle (`db:generate`, `db:migrate`, `db:status`, `db:revert`, `db:seed`)', () => {
  it('generates, migrates, inspects status, seeds idempotently, introspects --from-db, and reverts against a temp SQLite DB', async () => {
    const workDir = makeTempDir('orm-cli-');
    const dbPath = path.join(workDir, 'test.sqlite');
    const migrationsDir = path.join(workDir, 'migrations');
    const seedersDir = path.join(workDir, 'seeders');
    fs.mkdirSync(seedersDir, { recursive: true });

    const configPath = path.join(workDir, 'nulweld.orm.config.ts');
    fs.writeFileSync(
      configPath,
      `import { DataSource, defineEntity, col } from ${JSON.stringify(ORM_IMPORT)};

export const TaskEntity = defineEntity({
  name: 'Task',
  table: 'tasks',
  columns: {
    id: col.int().primaryKey().autoIncrement(),
    title: col.varchar(120).notNull(),
    done: col.boolean().default(false),
  },
});

export default {
  dataSource: new DataSource({
    type: 'sqlite',
    database: ${JSON.stringify(dbPath)},
    entities: [TaskEntity],
  }),
  entities: [TaskEntity],
  migrationsDir: './migrations',
  seedersDir: './seeders',
  snapshotPath: './.nulweld-orm-snapshot.json',
};
`,
      'utf8'
    );

    fs.writeFileSync(
      path.join(seedersDir, '01_initial_tasks.ts'),
      `import { TaskEntity } from '../nulweld.orm.config.ts';

export default {
  name: 'initial-tasks',
  once: true,
  async run({ getRepository }: any) {
    const repo = getRepository(TaskEntity);
    await repo.insert({ title: 'Ship CLI', done: true });
    await repo.insert({ title: 'Write tests', done: false });
  },
};
`,
      'utf8'
    );

    // 1. Offline db:generate creates timestamped .ts migration + snapshot
    const gen = await dbGenerate({
      name: 'create_tasks',
      config: configPath,
      cwd: workDir,
      workspaceRoot: REPO_ROOT,
      silent: true,
    });
    assert.equal(gen.hasChanges, true);
    assert.ok(gen.filePath && fs.existsSync(gen.filePath));
    assert.ok(gen.filePath.endsWith('.ts'));
    assert.ok(fs.existsSync(path.join(workDir, '.nulweld-orm-snapshot.json')));

    // 2. db:status before migrate: 0 applied, 1 pending
    const statusBefore = await dbStatus({ config: configPath, cwd: workDir, workspaceRoot: REPO_ROOT, silent: true });
    assert.equal(statusBefore.applied.length, 0);
    assert.equal(statusBefore.pending.length, 1);
    assert.equal(statusBefore.pending[0].name, gen.migrationName);

    // 3. db:migrate executes the generated .ts migration natively
    const migrated = await dbMigrate({ config: configPath, cwd: workDir, workspaceRoot: REPO_ROOT, silent: true });
    assert.equal(migrated.applied.length, 1);
    assert.equal(migrated.applied[0].name, gen.migrationName);

    // 4. db:status after migrate: 1 applied, 0 pending
    const statusAfter = await dbStatus({ config: configPath, cwd: workDir, workspaceRoot: REPO_ROOT, silent: true });
    assert.equal(statusAfter.applied.length, 1);
    assert.equal(statusAfter.pending.length, 0);

    // 5. db:generate --from-db detects live schema already matches entities
    const fromDbGen = await dbGenerate({
      name: 'check_sync',
      config: configPath,
      fromDb: true,
      cwd: workDir,
      workspaceRoot: REPO_ROOT,
      silent: true,
    });
    assert.equal(fromDbGen.hasChanges, false);
    assert.equal(fromDbGen.filePath, null);

    // 6. db:seed runs idempotently (once: true)
    const seed1 = await dbSeed({ config: configPath, cwd: workDir, workspaceRoot: REPO_ROOT, silent: true });
    assert.deepEqual(seed1.executed, ['initial-tasks']);
    assert.deepEqual(seed1.skipped, []);

    const seed2 = await dbSeed({
      name: 'initial-tasks',
      config: configPath,
      cwd: workDir,
      workspaceRoot: REPO_ROOT,
      silent: true,
    });
    assert.deepEqual(seed2.executed, []);
    assert.deepEqual(seed2.skipped, ['initial-tasks']);

    // Verify rows actually persisted in SQLite
    const verifyDs = new DataSource({ type: 'sqlite', database: dbPath });
    await verifyDs.initialize();
    try {
      const rows = await verifyDs.query('SELECT title, done FROM tasks ORDER BY id ASC');
      assert.equal(rows.rows.length, 2);
      assert.equal(rows.rows[0].title, 'Ship CLI');
      assert.equal(rows.rows[1].title, 'Write tests');
    } finally {
      await verifyDs.destroy();
    }

    // Reject unknown seeder name
    await assert.rejects(
      () => dbSeed({ name: 'does-not-exist', config: configPath, cwd: workDir, workspaceRoot: REPO_ROOT, silent: true }),
      /not found/i
    );

    // 7. CLI subprocess `db:status` returns exit code 0
    const cliStatus = spawnSync(
      process.execPath,
      [CLI_ENTRY, 'db:status', '--config', configPath],
      { cwd: workDir, encoding: 'utf8' }
    );
    assert.equal(cliStatus.status, 0, cliStatus.stderr);
    assert.ok(cliStatus.stdout.includes(gen.migrationName));

    // 8. db:revert drops table and returns migration to pending
    const reverted = await dbRevert({ config: configPath, steps: 1, cwd: workDir, workspaceRoot: REPO_ROOT, silent: true });
    assert.equal(reverted.reverted.length, 1);
    assert.equal(reverted.reverted[0].name, gen.migrationName);

    const statusReverted = await dbStatus({ config: configPath, cwd: workDir, workspaceRoot: REPO_ROOT, silent: true });
    assert.equal(statusReverted.applied.length, 0);
    assert.equal(statusReverted.pending.length, 1);
    assert.ok(fs.existsSync(migrationsDir));
  });
});

describe('CLI `build --api` ahead-of-time decorator lowering & zero-runtime-compile server output', () => {
  it('builds static frontend AND lowers decorated TypeScript server into dist/server/ runnable directly without --import hooks', async () => {
    const ws = makeTempDir('build-fullstack-');
    const webDir = path.join(ws, 'web');
    const serverDir = path.join(ws, 'server');
    const outDir = path.join(ws, 'dist');
    fs.mkdirSync(webDir, { recursive: true });
    fs.mkdirSync(serverDir, { recursive: true });

    fs.writeFileSync(
      path.join(webDir, 'index.html'),
      '<!DOCTYPE html><html><head><title>FS</title></head><body><script type="module" src="/app.ts"></script></body></html>',
      'utf8'
    );
    fs.writeFileSync(
      path.join(webDir, 'app.ts'),
      'export const boot = (msg: string): string => msg.toUpperCase();\n',
      'utf8'
    );

    fs.writeFileSync(
      path.join(serverDir, 'tasks.service.ts'),
      `import { Injectable } from ${JSON.stringify(DECORATORS_IMPORT)};

@Injectable()
export class TasksService {
  list(): Array<{ id: number; title: string }> {
    return [{ id: 1, title: 'AOT compiled' }];
  }
}
`,
      'utf8'
    );

    fs.writeFileSync(
      path.join(serverDir, 'tasks.controller.ts'),
      `import { Controller, Get } from ${JSON.stringify(DECORATORS_IMPORT)};
import { TasksService } from './tasks.service.ts';

@Controller('/api/tasks')
export class TasksController {
  constructor(private readonly tasksService: TasksService) {}

  @Get('/')
  getAll() {
    return { items: this.tasksService.list() };
  }
}
`,
      'utf8'
    );

    const serverEntry = path.join(serverDir, 'main.ts');
    fs.writeFileSync(
      serverEntry,
      `import { createServer } from ${JSON.stringify(SERVER_IMPORT)};
import { Module } from ${JSON.stringify(DECORATORS_IMPORT)};
import { TasksService } from './tasks.service.ts';
import { TasksController } from './tasks.controller.ts';

@Module({
  controllers: [TasksController],
  providers: [TasksService],
})
export class AppModule {}

export async function createBuiltApp() {
  return createServer(AppModule, { logger: false });
}
`,
      'utf8'
    );

    const built = await buildProject({
      dir: webDir,
      out: outDir,
      api: serverEntry,
      workspaceRoot: REPO_ROOT,
      silent: true,
    });

    // Frontend static assets isolated under <out>/client/ & hashed identically
    assert.match(built.manifest['/app.js'], /^\/app\.[0-9a-f]{8}\.js$/);
    assert.equal(built.clientOutDir, path.join(outDir, 'client'));
    assert.ok(fs.existsSync(path.join(outDir, 'client', 'index.html')));
    assert.equal(fs.existsSync(path.join(outDir, 'index.html')), false);

    // Server compiled into <out>/server/ with zero .ts left & lowered decorators
    assert.ok(built.serverBuild);
    assert.equal(built.serverBuild.entry, path.join(outDir, 'server', 'main.js'));
    assert.ok(fs.existsSync(path.join(outDir, 'server', 'main.js')));
    assert.ok(fs.existsSync(path.join(outDir, 'server', 'tasks.controller.js')));
    assert.ok(fs.existsSync(path.join(outDir, 'server', 'tasks.service.js')));

    const ctrlJs = fs.readFileSync(path.join(outDir, 'server', 'tasks.controller.js'), 'utf8');
    assert.ok(!ctrlJs.includes('@Controller'));
    assert.ok(!ctrlJs.includes('@Get'));
    assert.ok(ctrlJs.includes('__nulweldParamTypes'));
    assert.ok(ctrlJs.includes('this.tasksService = tasksService'));
    assert.ok(ctrlJs.includes('./tasks.service.js'));
    assert.ok(!ctrlJs.includes('./tasks.service.ts'));

    // Execute the compiled JS directly in plain Node with ZERO decorator loader hook!
    const compiledMod = await import(pathToFileURL(built.serverBuild.entry).href);
    const app = await compiledMod.createBuiltApp();
    try {
      const res = await app.fetch('/api/tasks');
      assert.equal(res.status, 200);
      const data = await res.json();
      assert.deepEqual(data, { items: [{ id: 1, title: 'AOT compiled' }] });
    } finally {
      await app.close();
    }
  });

  it('rebases decorator runtime helper import exactly once across nested workspace depths (regression)', async () => {
    const tmpBase = path.join(REPO_ROOT, '.nulweld', 'tmp');
    fs.mkdirSync(tmpBase, { recursive: true });
    const nestedWs = fs.mkdtempSync(path.join(tmpBase, 'verify-cli-depth-'));
    try {
      const webDir = path.join(nestedWs, 'web');
      const serverDir = path.join(nestedWs, 'server');
      const outDir = path.join(nestedWs, 'dist');
      fs.mkdirSync(webDir, { recursive: true });
      fs.mkdirSync(serverDir, { recursive: true });

      fs.writeFileSync(path.join(webDir, 'index.html'), '<!DOCTYPE html><html><body>ok</body></html>', 'utf8');
      const serverEntry = path.join(serverDir, 'main.ts');
      // Relative imports from <repo>/.nulweld/tmp/verify-cli-depth-xxx/server/main.ts (depth 4 -> compiled to depth 5 in dist/server/)
      fs.writeFileSync(
        serverEntry,
        `import { createServer } from '../../../../packages/server/index.js';
import { Module, Controller, Get, Injectable } from '../../../../packages/server/decorators.js';

@Injectable()
class DepthService {
  ping(): string { return 'depth-ok'; }
}

@Controller('/api/depth')
class DepthController {
  constructor(private readonly svc: DepthService) {}
  @Get('/')
  check() { return { status: this.svc.ping() }; }
}

@Module({ controllers: [DepthController], providers: [DepthService] })
export class DepthModule {}

export const boot = () => createServer(DepthModule, { logger: false });
`,
        'utf8'
      );

      const built = await buildProject({
        dir: webDir,
        out: outDir,
        api: serverEntry,
        workspaceRoot: REPO_ROOT,
        silent: true,
      });

      const compiledCode = fs.readFileSync(built.serverBuild.entry, 'utf8');
      // Output is at <repo>/.nulweld/tmp/verify-cli-depth-xxx/dist/server/main.js -> packages/server/decorators.js is ../../../../../packages/server/decorators.js
      assert.ok(
        compiledCode.includes('../../../../../packages/server/decorators.js'),
        `Expected single-rebased ../../../../../packages/server/decorators.js, got:\n${compiledCode}`
      );
      assert.ok(!compiledCode.includes('../../../../../../packages/server/decorators.js'));

      const mod = await import(pathToFileURL(built.serverBuild.entry).href);
      const app = await mod.boot();
      try {
        const res = await app.fetch('/api/depth');
        assert.equal(res.status, 200);
        assert.deepEqual(await res.json(), { status: 'depth-ok' });
      } finally {
        await app.close();
      }
    } finally {
      fs.rmSync(nestedWs, { recursive: true, force: true });
    }
  });
});

describe('CLI `server` runner (`--decorators`, `--watch`) & full-stack `dev --api` HTTP + WS proxy', () => {
  it('runs a decorated server entry via startBackendServer(--decorators, --watch) and restarts on edit', async () => {
    const ws = makeTempDir('server-runner-');
    const entryPath = path.join(ws, 'server.ts');

    const writeServer = (version) => {
      fs.writeFileSync(
        entryPath,
        `import { createServer } from ${JSON.stringify(SERVER_IMPORT)};
import { Module, Controller, Get } from ${JSON.stringify(DECORATORS_IMPORT)};

@Controller('/api')
class InfoController {
  @Get('/version')
  version() {
    return { version: ${JSON.stringify(version)} };
  }
}

@Module({ controllers: [InfoController] })
class AppModule {}

const app = await createServer(AppModule, { logger: false });
await app.listen({ port: Number(process.env.PORT || 0), host: process.env.HOST || '127.0.0.1' });
`,
        'utf8'
      );
    };

    writeServer('v1');

    const runner = await startBackendServer({
      entry: entryPath,
      port: 0,
      host: '127.0.0.1',
      decorators: true,
      watch: true,
      cwd: ws,
      workspaceRoot: REPO_ROOT,
      stdio: 'pipe',
      silent: true,
      waitForReady: true,
    });

    try {
      const res1 = await rawHttpRequest(runner.port, '/api/version');
      assert.equal(res1.status, 200);
      assert.deepEqual(JSON.parse(res1.body), { version: 'v1' });

      // Trigger restart explicitly and verify updated source is served
      writeServer('v2');
      await runner.restart('test edit');

      // Poll briefly until restarted process listens again
      let v2Body = null;
      for (let attempt = 0; attempt < 40; attempt++) {
        try {
          const r = await rawHttpRequest(runner.port, '/api/version');
          if (r.status === 200) {
            const parsed = JSON.parse(r.body);
            if (parsed.version === 'v2') {
              v2Body = parsed;
              break;
            }
          }
        } catch {
          // still restarting
        }
        await new Promise((r) => setTimeout(r, 75));
      }
      assert.deepEqual(v2Body, { version: 'v2' });
      assert.ok(runner.getRestartCount() >= 1);
    } finally {
      await runner.close();
    }
  });

  it('runs an entry whose bootstrap sits behind an "is this the main module" guard', async () => {
    const ws = makeTempDir('server-guarded-main-');
    const entryPath = path.join(ws, 'main.ts');
    fs.writeFileSync(
      entryPath,
      `import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createServer, defineModule, defineController, route } from ${JSON.stringify(SERVER_IMPORT)};

const Api = defineController('/api', { setup: () => ({ ping: route.get('/ping', () => ({ pong: true })) }) });
export const AppModule = defineModule({ name: 'GuardedApp', controllers: [Api] });

export async function bootstrap() {
  const app = await createServer(AppModule, { logger: false });
  await app.listen({ port: Number(process.env.PORT || 0), host: process.env.HOST || '127.0.0.1' });
  return app;
}

const isMain = Boolean(process.argv[1]) && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) await bootstrap();
`,
      'utf8'
    );

    const runner = await startBackendServer({
      entry: entryPath,
      port: 0,
      host: '127.0.0.1',
      cwd: ws,
      workspaceRoot: REPO_ROOT,
      stdio: 'pipe',
      silent: true,
      waitForReady: true,
    });
    try {
      const res = await rawHttpRequest(runner.port, '/api/ping');
      assert.equal(res.status, 200);
      assert.deepEqual(JSON.parse(res.body), { pong: true });
    } finally {
      await runner.close();
    }
  });

  it('launches full-stack dev --api with HTTP proxy (/api, /__devtools, /admin, /health), RFC 6455 WS upgrade proxy (/ws/*), traversal/SSRF blocks, and clean shutdown', async () => {
    const ws = makeTempDir('dev-fullstack-');
    const webDir = path.join(ws, 'web');
    const serverDir = path.join(ws, 'server');
    fs.mkdirSync(webDir, { recursive: true });
    fs.mkdirSync(serverDir, { recursive: true });

    fs.writeFileSync(path.join(ws, 'secret.txt'), 'NEVER_LEAK', 'utf8');
    fs.writeFileSync(
      path.join(webDir, 'index.html'),
      '<!DOCTYPE html><html><head><title>Fullstack</title></head><body><div id="root">web</div></body></html>',
      'utf8'
    );

    const serverEntry = path.join(serverDir, 'main.ts');
    fs.writeFileSync(
      serverEntry,
      `import {
  createServer,
  defineModule,
  defineController,
  defineGateway,
  route,
  HealthModule,
} from ${JSON.stringify(SERVER_IMPORT)};

const ApiController = defineController('/api', {
  setup() {
    return {
      list: route.get('/orders', (ctx) => {
        ctx.setHeader('x-content-type-options', 'nosniff');
        ctx.setHeader('referrer-policy', 'no-referrer');
        return { items: ['ORD-1'] };
      }),
      create: route.post('/orders', ({ body }) => ({ created: body })),
    };
  },
});

const DevToolsStub = defineController('/__devtools', {
  setup() {
    return { ping: route.get('/ping', () => ({ portal: 'devtools' })) };
  },
});

const AdminStub = defineController('/admin', {
  setup() {
    return { ping: route.get('/ping', () => ({ portal: 'admin' })) };
  },
});

const EchoGateway = defineGateway('/ws/echo', {
  onMessage(client, data) {
    client.send('echo:' + String(data));
  },
});

const AppModule = defineModule({
  name: 'FullstackTestModule',
  imports: [HealthModule.forRoot()],
  controllers: [ApiController, DevToolsStub, AdminStub],
  gateways: [EchoGateway],
});

const app = await createServer(AppModule, { logger: false });
await app.listen({ port: Number(process.env.PORT || 0), host: process.env.HOST || '127.0.0.1' });
`,
      'utf8'
    );

    const dev = await startDevServer({
      dir: webDir,
      port: 0,
      host: '127.0.0.1',
      api: serverEntry,
      apiPort: 0,
      workspaceRoot: REPO_ROOT,
      apiStdio: 'pipe',
      silent: true,
    });

    const backendPort = dev.apiPort;
    assert.ok(backendPort > 0);

    try {
      // 1. Frontend HTML served directly
      const webRes = await rawHttpRequest(dev.port, '/');
      assert.equal(webRes.status, 200);
      assert.ok(webRes.body.includes('<div id="root">web</div>'));

      // 2. Auto-proxied HTTP GET & POST across /api, /__devtools, /admin, /health
      const apiGet = await new Promise((resolve, reject) => {
        const req = http.request({ host: '127.0.0.1', port: dev.port, path: '/api/orders', method: 'GET' }, (res) => {
          const chunks = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => {
            resolve({
              status: res.statusCode,
              headers: res.headers,
              rawHeaders: res.rawHeaders,
              body: Buffer.concat(chunks).toString('utf8'),
            });
          });
        });
        req.on('error', reject);
        req.end();
      });
      assert.equal(apiGet.status, 200);
      assert.deepEqual(JSON.parse(apiGet.body), { items: ['ORD-1'] });
      // Regression: upstream security headers must NOT be duplicated with mixed-case fallback copies on the wire
      const xctoCount = apiGet.rawHeaders.filter((h, idx) => idx % 2 === 0 && h.toLowerCase() === 'x-content-type-options').length;
      const refPolCount = apiGet.rawHeaders.filter((h, idx) => idx % 2 === 0 && h.toLowerCase() === 'referrer-policy').length;
      assert.equal(xctoCount, 1, `Expected 1 x-content-type-options header, got rawHeaders: ${JSON.stringify(apiGet.rawHeaders)}`);
      assert.equal(refPolCount, 1, `Expected 1 referrer-policy header, got rawHeaders: ${JSON.stringify(apiGet.rawHeaders)}`);
      assert.equal(apiGet.headers['referrer-policy'], 'no-referrer');

      const apiPost = await rawHttpRequest(dev.port, '/api/orders', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ orderNumber: 'ORD-77' }),
      });
      assert.equal(apiPost.status, 200);
      assert.deepEqual(JSON.parse(apiPost.body), { created: { orderNumber: 'ORD-77' } });

      const dtRes = await rawHttpRequest(dev.port, '/__devtools/ping');
      assert.equal(dtRes.status, 200);
      assert.deepEqual(JSON.parse(dtRes.body), { portal: 'devtools' });

      const adminRes = await rawHttpRequest(dev.port, '/admin/ping');
      assert.equal(adminRes.status, 200);
      assert.deepEqual(JSON.parse(adminRes.body), { portal: 'admin' });

      const healthRes = await rawHttpRequest(dev.port, '/health/live');
      assert.equal(healthRes.status, 200);

      // 3. Security: single/double-encoded traversal, control chars & protocol-relative SSRF blocked with 403 before proxying
      for (const unsafe of [
        '/api/../../secret.txt',
        '/admin/%2e%2e/secret.txt',
        '/api/%252e%252e/secret.txt',
        '/api/%255c..%255csecret.txt',
        '/api/bad%0d%0aheader',
        '/api/bad%00null',
        '//evil.example/api/orders',
      ]) {
        const res = await rawHttpRequest(dev.port, unsafe);
        assert.equal(res.status, 403, `Expected 403 for ${unsafe}, got ${res.status}`);
        assert.ok(!res.body.includes('NEVER_LEAK'));
      }

      // 4. Live RFC 6455 WebSocket upgrade & bidirectional framed exchange via /ws/echo
      const ws = await rawUpgradeRequest(dev.port, '/ws/echo');
      try {
        assert.equal(ws.status, 101, `Expected 101 Switching Protocols, got ${ws.headText}`);
        const expectedAccept = crypto
          .createHash('sha1')
          .update(ws.key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11')
          .digest('base64');
        assert.ok(ws.headText.includes(expectedAccept));

        const reply = await new Promise((resolve, reject) => {
          let buf = ws.rest;
          const tryDecode = () => {
            const decoded = decodeServerTextFrame(buf);
            if (decoded) {
              ws.socket.off('data', onChunk);
              resolve(decoded.text);
            }
          };
          const onChunk = (chunk) => {
            buf = Buffer.concat([buf, chunk]);
            tryDecode();
          };
          ws.socket.on('data', onChunk);
          ws.socket.on('error', reject);
          ws.socket.write(encodeClientMaskedTextFrame('hello-fullstack'));
          tryDecode();
        });
        assert.equal(reply, 'echo:hello-fullstack');
      } finally {
        ws.socket.destroy();
      }

      // 5. Security on WS upgrades: single/double-encoded traversal blocked with 403, non-/ws blocked with 404
      for (const badWs of ['/ws/../../secret', '/ws/%252e%252e/secret', '/ws/bad%0d%0a']) {
        const res = await rawUpgradeRequest(dev.port, badWs);
        res.socket.destroy();
        assert.equal(res.status, 403, `Expected 403 for WS ${badWs}, got ${res.status}`);
      }

      const badWsPath = await rawUpgradeRequest(dev.port, '/api/orders');
      badWsPath.socket.destroy();
      assert.equal(badWsPath.status, 404);
    } finally {
      await dev.close();
    }

    // 6. Confirm backend child process actually shut down when dev.close() finished
    await assert.rejects(() => rawHttpRequest(backendPort, '/health/live'));
  });
});

describe('CLI `audit` browser vs Node package boundary enforcement', () => {
  it('allows node:* and @nulweld/* in Node-side backend packages while strictly forbidding node:* in browser packages and packages/*/client/', () => {
    const ws = makeTempDir('audit-boundaries-');

    const write = (rel, content) => {
      const full = path.join(ws, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, content, 'utf8');
    };

    write(
      'nulweld.json',
      JSON.stringify({
        name: 'boundary-test',
        imports: {
          '@nulweld/web': '/packages/core/index.js',
          '@nulweld/schema': '/packages/schema/index.js',
          '@nulweld/http': '/packages/http/index.js',
        },
      })
    );
    write('package.json', JSON.stringify({ name: 'ws', private: true, dependencies: {}, devDependencies: {} }));

    // Workspace package manifests so audit discovers @nulweld/* workspace packages
    for (const [dir, name] of [
      ['core', '@nulweld/web'],
      ['schema', '@nulweld/schema'],
      ['orm', '@nulweld/orm'],
      ['server', '@nulweld/server'],
      ['devtools', '@nulweld/devtools'],
      ['admin', '@nulweld/admin'],
    ]) {
      write(
        `packages/${dir}/package.json`,
        JSON.stringify({ name, version: '0.1.0', engines: { node: '>=24.0.0' }, dependencies: {}, devDependencies: {}, exports: { '.': './index.js' } })
      );
    }

    // Valid Node-side files importing node:* and workspace @nulweld/* packages
    write('packages/orm/driver.js', "import { DatabaseSync } from 'node:sqlite';\nexport { DatabaseSync };\n");
    write('packages/server/app.js', "import http from 'node:http';\nexport { http };\n");
    write('packages/devtools/index.js', "import fs from 'node:fs';\nexport { fs };\n");
    write('packages/admin/index.js', "import path from 'node:path';\nexport { path };\n");
    write(
      'demo-fullstack/server/main.ts',
      "import path from 'node:path';\nimport { createServer } from '@nulweld/server';\nimport { DataSource } from '@nulweld/orm';\nexport { path, createServer, DataSource };\n"
    );

    // Valid browser-side files (type-only import from @nulweld/server is erased, @nulweld/schema is in nulweld.json)
    write(
      'demo-fullstack/web/app.tsx',
      "import { s } from '@nulweld/schema';\nimport type { RouteDescriptor } from '@nulweld/server';\nexport const x: RouteDescriptor | null = null;\nexport const App = () => <div>{String(Boolean(s))}</div>;\n"
    );
    write('packages/devtools/client/app.js', "import { s } from '@nulweld/schema';\nexport { s };\n");
    write('packages/admin/client/app.js', "import { s } from '@nulweld/schema';\nexport { s };\n");
    write('packages/styles/sync-styles.mjs', "import fs from 'node:fs';\nexport { fs };\n");

    const clean = auditProject({ dir: ws, silent: true });
    assert.equal(clean.ok, true, `Expected clean boundary audit, got: ${JSON.stringify(clean.violations)}`);

    // Now verify every browser-only boundary rejects node:* imports
    const browserTargets = [
      'packages/core/leak.js',
      'packages/router/leak.js',
      'packages/i18n/leak.js',
      'packages/http/leak.js',
      'packages/schema/leak.js',
      'packages/components/leak.js',
      'packages/styles/leak.js',
      'packages/devtools/client/leak.js',
      'packages/admin/client/leak.js',
      'demo/leak.ts',
      'demo-fullstack/web/leak.tsx',
    ];

    for (const rel of browserTargets) {
      assert.equal(isNodeAllowedFile(rel, path.extname(rel)), false, `${rel} must NOT be Node-allowed`);
      write(rel, "import fs from 'node:fs';\nexport const leaked = fs;\n");
    }

    // Browser runtime import of backend-only @nulweld/orm must ALSO fail!
    write('demo-fullstack/web/bad-orm.ts', "import { DataSource } from '@nulweld/orm';\nexport { DataSource };\n");

    const dirty = auditProject({ dir: ws, silent: true });
    assert.equal(dirty.ok, false);
    const flaggedFiles = new Set(dirty.violations.map((v) => v.file));
    for (const rel of browserTargets) {
      assert.ok(flaggedFiles.has(rel), `Expected audit to flag node:* import in ${rel}`);
    }
    assert.ok(flaggedFiles.has('demo-fullstack/web/bad-orm.ts'), 'Expected audit to flag runtime @nulweld/orm in web/');
  });
});

describe('CLI backend lifecycle, AOT enum/external-ts compilation, WS proxy hardening, IPv6, and ORM CLI validation', () => {
  it('build --api compiles decorated server .ts containing enum/namespace AND bundles imported local .ts files outside serverRootDir', async () => {
    const ws = makeTempDir('build-enum-ext-');
    const webDir = path.join(ws, 'web');
    const sharedDir = path.join(ws, 'shared');
    const serverDir = path.join(ws, 'server');
    const outDir = path.join(ws, 'dist');
    fs.mkdirSync(webDir, { recursive: true });
    fs.mkdirSync(sharedDir, { recursive: true });
    fs.mkdirSync(serverDir, { recursive: true });

    fs.writeFileSync(path.join(webDir, 'index.html'), '<!DOCTYPE html><html><body>ok</body></html>', 'utf8');
    fs.writeFileSync(
      path.join(sharedDir, 'status.ts'),
      `export enum JobStatus {
  Pending = 'pending',
  Ready = 'ready',
}
export function formatStatus(s: JobStatus): string {
  return 'status:' + s;
}
`,
      'utf8'
    );

    const serverEntry = path.join(serverDir, 'main.ts');
    fs.writeFileSync(
      serverEntry,
      `import { createServer } from ${JSON.stringify(SERVER_IMPORT)};
import { Module, Controller, Get } from ${JSON.stringify(DECORATORS_IMPORT)};
import { JobStatus, formatStatus } from '../shared/status.ts';

export enum ServerMode {
  Prod = 'prod',
}

@Controller('/api/status')
class StatusController {
  @Get('/')
  getStatus() {
    return { mode: ServerMode.Prod, state: formatStatus(JobStatus.Ready) };
  }
}

@Module({ controllers: [StatusController] })
export class StatusModule {}

export const boot = () => createServer(StatusModule, { logger: false });
`,
      'utf8'
    );

    const built = await buildProject({
      dir: webDir,
      out: outDir,
      api: serverEntry,
      workspaceRoot: ws,
      silent: true,
    });

    assert.ok(built.serverBuild);
    assert.ok(fs.existsSync(path.join(outDir, 'server', '__external', 'shared', 'status.js')));
    const mainJs = fs.readFileSync(built.serverBuild.entry, 'utf8');
    assert.ok(!mainJs.includes('../shared/status.ts'));
    assert.ok(mainJs.includes('__external/shared/status.js'));
    assert.ok(!mainJs.includes('enum ServerMode'));

    // Run directly in plain Node with zero decorator hooks
    const mod = await import(pathToFileURL(built.serverBuild.entry).href);
    const app = await mod.boot();
    try {
      const res = await app.fetch('/api/status');
      assert.equal(res.status, 200);
      assert.deepEqual(await res.json(), { mode: 'prod', state: 'status:ready' });
    } finally {
      await app.close();
    }
  });

  it('cleans up spawned children, watchers, and apiServer when waitForTcpPort or server.listen fails', async () => {
    const ws = makeTempDir('cleanup-fail-');
    const webDir = path.join(ws, 'web');
    fs.mkdirSync(webDir, { recursive: true });
    fs.writeFileSync(path.join(webDir, 'index.html'), '<!DOCTYPE html><html><body>ok</body></html>', 'utf8');

    // 1. startBackendServer fails waitForReady when child exits immediately
    const crashEntry = path.join(ws, 'crash.mjs');
    fs.writeFileSync(crashEntry, 'process.exit(1);\n', 'utf8');
    await assert.rejects(
      () =>
        startBackendServer({
          entry: crashEntry,
          port: 0,
          watch: true,
          decorators: false,
          cwd: ws,
          stdio: 'pipe',
          silent: true,
          waitForReady: true,
          readyTimeoutMs: 1000,
        }),
      /exited before listening/i
    );

    // 2. startBackendServer fails waitForReady timeout on silent non-listening script and terminates child
    const hangEntry = path.join(ws, 'hang.mjs');
    fs.writeFileSync(hangEntry, 'setInterval(() => {}, 10000);\n', 'utf8');
    await assert.rejects(
      () =>
        startBackendServer({
          entry: hangEntry,
          port: 0,
          watch: true,
          decorators: false,
          cwd: ws,
          stdio: 'pipe',
          silent: true,
          waitForReady: true,
          readyTimeoutMs: 250,
        }),
      /Timed out waiting/i
    );

    // 3. startDevServer hitting EADDRINUSE closes watchers & heartbeat cleanly
    const occupied = net.createServer();
    await new Promise((r) => occupied.listen(0, '127.0.0.1', r));
    const busyPort = occupied.address().port;
    try {
      await assert.rejects(
        () => startDevServer({ dir: webDir, port: busyPort, host: '127.0.0.1', workspaceRoot: ws, silent: true }),
        (err) => err && err.code === 'EADDRINUSE'
      );
    } finally {
      await new Promise((r) => occupied.close(() => r()));
    }
  });

  it('brackets IPv6 --host ::1 URLs, rejects invalid --port values, and strips spoofed WS proxy forwarding headers', async () => {
    const ws = makeTempDir('ws-ipv6-port-');
    const webDir = path.join(ws, 'web');
    fs.mkdirSync(webDir, { recursive: true });
    fs.writeFileSync(path.join(webDir, 'index.html'), '<!DOCTYPE html><html><body>ok</body></html>', 'utf8');

    // Invalid ports rejected
    await assert.rejects(() => startDevServer({ dir: webDir, port: Number('abc'), silent: true }), /Invalid --port/i);
    await assert.rejects(() => startDevServer({ dir: webDir, port: -1, silent: true }), /Invalid --port/i);
    await assert.rejects(() => startDevServer({ dir: webDir, port: 70000, silent: true }), /Invalid --port/i);
    const badCli = spawnSync(process.execPath, [CLI_ENTRY, 'dev', webDir, '--port', 'notaport'], { encoding: 'utf8' });
    assert.notEqual(badCli.status, 0);
    assert.match(badCli.stderr, /Invalid --port/i);

    // IPv6 ::1 dev server formats bracketed URL and serves requests cleanly
    let ipv6Dev = null;
    try {
      ipv6Dev = await startDevServer({ dir: webDir, port: 0, host: '::1', workspaceRoot: ws, silent: true });
      assert.match(ipv6Dev.url, /^http:\/\/\[::1\]:\d+$/);
      const res = await fetch(`${ipv6Dev.url}/`);
      assert.equal(res.status, 200);
    } catch (err) {
      // Skip only if environment has IPv6 loopback disabled
      if (err?.code !== 'EADDRNOTAVAIL' && err?.code !== 'EAFNOSUPPORT') throw err;
    } finally {
      if (ipv6Dev) await ipv6Dev.close();
    }

    // WS proxy strips client-spoofed X-Forwarded-Host / X-Forwarded-Proto and does not emit 502 after 101 upgrade
    let capturedUpgradeHead = '';
    const rawUpstream = net.createServer((sock) => {
      sock.on('error', () => {});
      let buf = '';
      sock.on('data', (chunk) => {
        buf += chunk.toString('utf8');
        if (buf.includes('\r\n\r\n')) {
          capturedUpgradeHead = buf.split('\r\n\r\n')[0];
          sock.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n');
          // Abruptly reset connection after upgrade to verify proxy does not inject mid-stream HTTP 502 bytes
          setTimeout(() => {
            if (typeof sock.resetAndDestroy === 'function') sock.resetAndDestroy();
            else sock.destroy();
          }, 30);
        }
      });
    });
    await new Promise((r) => rawUpstream.listen(0, '127.0.0.1', r));
    const upPort = rawUpstream.address().port;

    const dev = await startDevServer({
      dir: webDir,
      port: 0,
      host: '127.0.0.1',
      proxy: `http://127.0.0.1:${upPort}`,
      workspaceRoot: ws,
      silent: true,
    });
    try {
      const wsRes = await rawUpgradeRequest(dev.port, '/ws/check', {
        'X-Forwarded-Host': 'evil.attacker.example',
        'X-Forwarded-Proto': 'https',
      });
      assert.equal(wsRes.status, 101);
      const trailingChunks = [wsRes.rest];
      await new Promise((resolve) => {
        wsRes.socket.on('data', (c) => trailingChunks.push(c));
        wsRes.socket.on('close', resolve);
        wsRes.socket.on('error', resolve);
      });
      const trailing = Buffer.concat(trailingChunks).toString('utf8');
      assert.ok(!trailing.includes('502 Bad Gateway'), 'Must not corrupt upgraded WS stream with HTTP 502');
      assert.ok(!capturedUpgradeHead.includes('evil.attacker.example'), 'Spoofed X-Forwarded-Host must be stripped');
      assert.ok(!/X-Forwarded-Proto:\s*https/i.test(capturedUpgradeHead), 'Spoofed X-Forwarded-Proto must be stripped');
      assert.match(capturedUpgradeHead, /X-Forwarded-Proto:\s*http/i);
    } finally {
      await dev.close();
      await new Promise((r) => rawUpstream.close(() => r()));
    }
  });

  it('validates db:revert --steps, rejects db:seed <missing> with 0 seeders, and exits cleanly with pre-initialized DataSource', async () => {
    const workDir = makeTempDir('orm-cli-edge-');
    const dbPath = path.join(workDir, 'edge.sqlite');
    const configPath = path.join(workDir, 'nulweld.orm.config.mjs');
    fs.writeFileSync(
      configPath,
      `import { DataSource } from ${JSON.stringify(ORM_IMPORT)};
const ds = new DataSource({ type: 'sqlite', database: ${JSON.stringify(dbPath)} });
await ds.initialize();
export default { dataSource: ds, migrations: [], seeders: [] };
`,
      'utf8'
    );

    // Invalid --steps values must throw instead of silently reverting 1 migration
    for (const badSteps of [0, -1, Number.NaN, 'abc', 1.5]) {
      await assert.rejects(
        () => dbRevert({ config: configPath, steps: badSteps, cwd: workDir, workspaceRoot: REPO_ROOT, silent: true }),
        /Invalid --steps/i
      );
    }

    // db:seed <missing> must reject even when project has 0 seeders
    await assert.rejects(
      () => dbSeed({ name: 'missing-seeder', config: configPath, cwd: workDir, workspaceRoot: REPO_ROOT, silent: true }),
      /Seeder "missing-seeder" not found/i
    );

    // Subprocess db:status with pre-initialized DataSource must exit cleanly without hanging
    const cliRes = spawnSync(
      process.execPath,
      [CLI_ENTRY, 'db:status', '--config', configPath],
      { cwd: workDir, encoding: 'utf8', timeout: 8000 }
    );
    assert.equal(cliRes.status, 0, cliRes.stderr);
    assert.equal(cliRes.signal, null);
  });

  it('CRITICAL/HIGH: hardens WS upgrade (method/upgrade/key/hop-by-hop/101-gate/Origin/Host) and HTTP proxy (hop-by-hop/XFF/body-cap/upstream-reset)', async () => {
    const ws = makeTempDir('ws-http-proxy-hardened-');
    const webDir = path.join(ws, 'web');
    fs.mkdirSync(webDir, { recursive: true });
    fs.writeFileSync(path.join(webDir, 'index.html'), '<!DOCTYPE html><html><body>ok</body></html>', 'utf8');

    // 1. Raw TCP mock upstream for WS upgrade tests (captures forwarded headers and smuggled head bytes)
    let lastWsRaw = '';
    let receivedAfterHeaders = '';
    let wsMode = 'reject-401';
    const rawWsUpstream = net.createServer((sock) => {
      sock.on('error', () => {});
      let buf = '';
      let responded = false;
      sock.on('data', (chunk) => {
        const text = chunk.toString('utf8');
        if (!responded) {
          buf += text;
          const idx = buf.indexOf('\r\n\r\n');
          if (idx !== -1) {
            responded = true;
            lastWsRaw = buf.slice(0, idx);
            receivedAfterHeaders = buf.slice(idx + 4);
            if (wsMode === 'reject-401') {
              sock.write('HTTP/1.1 401 Unauthorized\r\nContent-Length: 6\r\nConnection: close\r\n\r\nDenied');
              sock.end();
            } else {
              sock.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n');
            }
          }
        } else {
          receivedAfterHeaders += text;
        }
      });
    });
    await new Promise((r) => rawWsUpstream.listen(0, '127.0.0.1', r));
    const wsUpPort = rawWsUpstream.address().port;

    const devWs = await startDevServer({
      dir: webDir,
      port: 0,
      host: '127.0.0.1',
      proxy: `http://127.0.0.1:${wsUpPort}`,
      workspaceRoot: ws,
      silent: true,
    });

    const sendRawSocket = (port, payload) =>
      new Promise((resolve, reject) => {
        const sock = net.connect({ host: '127.0.0.1', port }, () => {
          sock.write(payload);
        });
        const chunks = [];
        sock.on('data', (c) => chunks.push(c));
        sock.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
        sock.on('close', () => resolve(Buffer.concat(chunks).toString('utf8')));
        sock.on('error', reject);
      });

    try {
      const validKey = crypto.randomBytes(16).toString('base64');

      // Non-GET upgrade -> 400 Bad Request
      const postUp = await sendRawSocket(
        devWs.port,
        `POST /ws/echo HTTP/1.1\r\nHost: 127.0.0.1:${devWs.port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${validKey}\r\n\r\n`,
      );
      assert.match(postUp, /^HTTP\/1\.1 400 Bad Request/i);

      // Non-websocket Upgrade header -> 400 Bad Request
      const h2cUp = await sendRawSocket(
        devWs.port,
        `GET /ws/echo HTTP/1.1\r\nHost: 127.0.0.1:${devWs.port}\r\nUpgrade: h2c\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${validKey}\r\n\r\n`,
      );
      assert.match(h2cUp, /^HTTP\/1\.1 400 Bad Request/i);

      // Missing/invalid Sec-WebSocket-Key -> 400 Bad Request
      const badKeyUp = await sendRawSocket(
        devWs.port,
        `GET /ws/echo HTTP/1.1\r\nHost: 127.0.0.1:${devWs.port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: not-a-key\r\n\r\n`,
      );
      assert.match(badKeyUp, /^HTTP\/1\.1 400 Bad Request/i);

      // Cross-origin Origin & invalid Host on WS upgrade -> 403 Forbidden
      const badOriginUp = await sendRawSocket(
        devWs.port,
        `GET /ws/echo HTTP/1.1\r\nHost: 127.0.0.1:${devWs.port}\r\nOrigin: http://evil.example\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${validKey}\r\n\r\n`,
      );
      assert.match(badOriginUp, /^HTTP\/1\.1 403 Forbidden/i);

      const badHostUp = await sendRawSocket(
        devWs.port,
        `GET /ws/echo HTTP/1.1\r\nHost: evil.example\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${validKey}\r\n\r\n`,
      );
      assert.match(badHostUp, /^HTTP\/1\.1 403 Forbidden/i);

      // Non-101 upstream response (401): smuggled `head` bytes MUST NOT reach upstream, and hop-by-hop/XFF/CL/TE headers MUST be stripped
      wsMode = 'reject-401';
      lastWsRaw = '';
      receivedAfterHeaders = '';
      const non101Res = await sendRawSocket(
        devWs.port,
        [
          'GET /ws/echo HTTP/1.1',
          `Host: 127.0.0.1:${devWs.port}`,
          `Origin: http://127.0.0.1:${devWs.port}`,
          'Upgrade: websocket',
          'Connection: Upgrade, X-Hop-Secret',
          `Sec-WebSocket-Key: ${validKey}`,
          'X-Hop-Secret: leak-me',
          'X-Forwarded-For: 9.9.9.9',
          'Keep-Alive: timeout=5',
          'Proxy-Authorization: secret',
          '',
          'SMUGGLED_HEAD_PAYLOAD',
        ].join('\r\n'),
      );
      assert.match(non101Res, /^HTTP\/1\.1 401 Unauthorized/i);
      assert.ok(non101Res.includes('Denied'));
      assert.equal(receivedAfterHeaders, '', 'Non-101 upgrade must NEVER forward head/smuggled bytes to upstream');
      assert.equal(/x-hop-secret/i.test(lastWsRaw), false, 'Connection-nominated hop header must be stripped');
      assert.equal(/9\.9\.9\.9/.test(lastWsRaw), false, 'Spoofed client X-Forwarded-For must be stripped from WS upgrade');
      assert.match(lastWsRaw, /X-Forwarded-For:\s*(?:127\.0\.0\.1|::ffff:127\.0\.0\.1|::1)/i, 'WS upgrade must forward authentic client X-Forwarded-For');
      assert.equal(/keep-alive|proxy-authorization|content-length|transfer-encoding/i.test(lastWsRaw), false);
    } finally {
      await devWs.close();
      await new Promise((r) => rawWsUpstream.close(() => r()));
    }

    // 2. HTTP proxy hardening: hop-by-hop stripping on req & res, XFF overwrite, body cap 413, and upstream crash resilience
    let capturedReqHeaders = null;
    const httpUp = http.createServer((req, res) => {
      if (req.url === '/api/headers') {
        capturedReqHeaders = { ...req.headers };
        res.writeHead(200, {
          'Content-Type': 'application/json',
          Connection: 'keep-alive, x-res-hop',
          'Keep-Alive': 'timeout=999',
          'Proxy-Authenticate': 'Basic realm="upstream"',
          'X-Res-Hop': 'strip-from-response',
          'X-Safe-Header': 'kept',
        });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      if (req.url === '/api/reset') {
        res.writeHead(200, { 'Content-Type': 'text/plain', 'Content-Length': '1000' });
        res.write('partial');
        setTimeout(() => req.socket.destroy(), 15);
        return;
      }
      res.writeHead(200);
      res.end('ok');
    });
    await new Promise((r) => httpUp.listen(0, '127.0.0.1', r));
    const httpUpPort = httpUp.address().port;

    const devHttp = await startDevServer({
      dir: webDir,
      port: 0,
      host: '127.0.0.1',
      proxy: `http://127.0.0.1:${httpUpPort}`,
      workspaceRoot: ws,
      silent: true,
    });
    try {
      const hdrRes = await rawHttpRequest(devHttp.port, '/api/headers', {
        headers: {
          Connection: 'keep-alive, x-req-hop',
          'X-Req-Hop': 'must-be-stripped',
          'Keep-Alive': 'timeout=999',
          'Proxy-Authorization': 'Basic c2VjcmV0',
          'X-Forwarded-For': '8.8.8.8',
          'X-Client-Safe': 'preserved',
        },
      });
      assert.equal(hdrRes.status, 200);
      assert.equal(capturedReqHeaders['x-req-hop'], undefined);
      assert.equal(capturedReqHeaders['keep-alive'], undefined);
      assert.equal(capturedReqHeaders['proxy-authorization'], undefined);
      assert.equal(capturedReqHeaders['x-client-safe'], 'preserved');
      assert.equal(capturedReqHeaders['x-forwarded-for'] !== '8.8.8.8', true);
      assert.match(String(capturedReqHeaders['x-forwarded-for']), /127\.0\.0\.1|::1/);
      assert.equal(hdrRes.headers['x-res-hop'], undefined);
      assert.equal(hdrRes.headers['proxy-authenticate'], undefined);
      assert.notEqual(hdrRes.headers['keep-alive'], 'timeout=999');
      assert.equal(hdrRes.headers['x-safe-header'], 'kept');

      // Oversized Content-Length rejected with 413 Payload Too Large
      const tooBigRes = await rawHttpRequest(devHttp.port, '/api/headers', {
        method: 'POST',
        headers: { 'Content-Length': String(30 * 1024 * 1024) },
      });
      assert.equal(tooBigRes.status, 413);

      // Abrupt upstream reset mid-response must NOT crash dev server
      await rawHttpRequest(devHttp.port, '/api/reset').catch(() => {});
      const stillAlive = await rawHttpRequest(devHttp.port, '/');
      assert.equal(stillAlive.status, 200);
    } finally {
      await devHttp.close();
      await new Promise((r) => httpUp.close(() => r()));
    }
  });

  it('HIGH: db CLI validates --format, preserves pre-initialized DataSource, and loads migrations/seeders selectively; compileServerProject resolves extensionless/.js->.ts and excludes tests/manifests', async () => {
    const workDir = makeTempDir('orm-selective-');
    const dbPath = path.join(workDir, 'sel.sqlite');
    const migDir = path.join(workDir, 'migrations');
    const seedDir = path.join(workDir, 'seeders');
    fs.mkdirSync(migDir, { recursive: true });
    fs.mkdirSync(seedDir, { recursive: true });

    // Broken seeder file should NOT crash dbStatus/dbMigrate/dbGenerate!
    fs.writeFileSync(path.join(seedDir, '99_broken.ts'), 'throw new Error("SEEDER_SHOULD_NOT_LOAD");\n', 'utf8');
    const ds = new DataSource({ type: 'sqlite', database: dbPath });
    await ds.initialize();
    const cfgPath = path.join(workDir, 'orm.config.mjs');
    fs.writeFileSync(
      cfgPath,
      `import { DataSource, defineEntity, col } from ${JSON.stringify(ORM_IMPORT)};
export const Item = defineEntity({ name: 'Item', table: 'items', columns: { id: col.int().primaryKey().autoIncrement() } });
export const sharedDs = new DataSource({ type: 'sqlite', database: ${JSON.stringify(dbPath)}, entities: [Item] });
await sharedDs.initialize();
export default { dataSource: sharedDs, entities: [Item], migrationsDir: './migrations', seedersDir: './seeders' };
`,
      'utf8',
    );
    await ds.destroy();

    // 1. Invalid --format rejected
    for (const badFmt of ['py', 'sql', '', true]) {
      await assert.rejects(
        () => dbGenerate({ name: 'bad_fmt', config: cfgPath, format: badFmt, cwd: workDir, workspaceRoot: REPO_ROOT, silent: true }),
        /Invalid --format/i,
      );
    }

    // 2. dbGenerate & dbStatus succeed without loading broken seeder file, and support format: 'mjs'
    const genMjs = await dbGenerate({
      name: 'init_items',
      config: cfgPath,
      format: 'mjs',
      cwd: workDir,
      workspaceRoot: REPO_ROOT,
      silent: true,
    });
    assert.equal(genMjs.hasChanges, true);
    assert.ok(genMjs.filePath.endsWith('.mjs'));

    const status = await dbStatus({ config: cfgPath, cwd: workDir, workspaceRoot: REPO_ROOT, silent: true });
    assert.equal(status.pending.length, 1);

    // 3. Pre-initialized DataSource stays initialized when dbStatus finishes
    const keepOpenCfg = path.join(workDir, 'keep-open.mjs');
    fs.writeFileSync(
      keepOpenCfg,
      `import { DataSource } from ${JSON.stringify(ORM_IMPORT)};
globalThis.__nulweldTestKeepOpenDs = new DataSource({ type: 'sqlite', database: ${JSON.stringify(dbPath)} });
await globalThis.__nulweldTestKeepOpenDs.initialize();
export default { dataSource: globalThis.__nulweldTestKeepOpenDs, migrations: [], seeders: [] };
`,
      'utf8',
    );
    try {
      await dbStatus({ config: keepOpenCfg, cwd: workDir, workspaceRoot: REPO_ROOT, silent: true });
      assert.equal(globalThis.__nulweldTestKeepOpenDs.isInitialized, true, 'Pre-initialized DataSource must not be destroyed');
    } finally {
      if (globalThis.__nulweldTestKeepOpenDs?.isInitialized) {
        await globalThis.__nulweldTestKeepOpenDs.destroy();
      }
      delete globalThis.__nulweldTestKeepOpenDs;
    }

    // 4. Broken migration file does NOT crash dbSeed
    fs.writeFileSync(path.join(migDir, '99_broken_mig.ts'), 'throw new Error("MIG_SHOULD_NOT_LOAD");\n', 'utf8');
    fs.writeFileSync(
      path.join(seedDir, '99_broken.ts'),
      'export default { name: "ok-seed", async run() {} };\n',
      'utf8',
    );
    const seedRes = await dbSeed({ config: cfgPath, cwd: workDir, workspaceRoot: REPO_ROOT, silent: true });
    assert.deepEqual(seedRes.executed, ['ok-seed']);

    // 5. compileServerProject resolves extensionless + .js->.ts imports and excludes tests & manifests
    const srvWs = makeTempDir('srv-extless-');
    const webDir = path.join(srvWs, 'web');
    const sharedDir = path.join(srvWs, 'shared', 'utils');
    const srvDir = path.join(srvWs, 'server');
    const outDir = path.join(srvWs, 'dist');
    fs.mkdirSync(webDir, { recursive: true });
    fs.mkdirSync(sharedDir, { recursive: true });
    fs.mkdirSync(srvDir, { recursive: true });
    fs.writeFileSync(path.join(webDir, 'index.html'), '<!DOCTYPE html><html><body>ok</body></html>', 'utf8');
    fs.writeFileSync(path.join(sharedDir, 'index.ts'), 'export const tag = (s: string): string => `[${s}]`;\n', 'utf8');
    fs.writeFileSync(path.join(srvDir, 'helper.ts'), 'export const greet = (n: string): string => `hi ${n}`;\n', 'utf8');
    fs.writeFileSync(path.join(srvDir, 'extra.ts'), 'export const num: number = 7;\n', 'utf8');
    fs.writeFileSync(path.join(srvDir, 'helper.test.ts'), 'export const testOnly = true;\n', 'utf8');
    fs.writeFileSync(path.join(srvDir, 'helper.spec.ts'), 'export const specOnly = true;\n', 'utf8');
    fs.writeFileSync(path.join(srvDir, 'project.json'), '{"name":"srv"}\n', 'utf8');
    fs.writeFileSync(path.join(srvDir, 'tsconfig.json'), '{}\n', 'utf8');
    fs.writeFileSync(path.join(srvDir, 'nulweld.json'), '{}\n', 'utf8');
    fs.writeFileSync(path.join(srvDir, 'nulweld.lock.json'), '{}\n', 'utf8');
    const srvEntry = path.join(srvDir, 'main.ts');
    fs.writeFileSync(
      srvEntry,
      `import { greet } from './helper';\nimport { num } from './extra.js';\nimport { tag } from '../shared/utils';\nexport const run = () => tag(greet('world') + ':' + num);\n`,
      'utf8',
    );

    const built = await buildProject({ dir: webDir, out: outDir, api: srvEntry, workspaceRoot: srvWs, silent: true });
    const outFiles = new Set(built.serverBuild.files.map((f) => f.output));
    assert.equal(outFiles.has('helper.test.js'), false);
    assert.equal(outFiles.has('helper.spec.js'), false);
    assert.equal(outFiles.has('project.json'), false);
    assert.equal(outFiles.has('tsconfig.json'), false);
    assert.equal(outFiles.has('nulweld.json'), false);
    assert.equal(outFiles.has('nulweld.lock.json'), false);

    const compiledMod = await import(pathToFileURL(built.serverBuild.entry).href);
    assert.equal(compiledMod.run(), '[hi world:7]');
  });

  it('M-23 & Low dev-server: allows colons on proxied /api/* & /ws/* routes while blocking static colons, and broadcasts Backend Crash overlay via SSE', async () => {
    const ws = makeTempDir('dev-colon-crash-');
    const webDir = path.join(ws, 'web');
    const apiDir = path.join(ws, 'api');
    fs.mkdirSync(webDir, { recursive: true });
    fs.mkdirSync(apiDir, { recursive: true });
    fs.writeFileSync(path.join(webDir, 'index.html'), '<!DOCTYPE html><html><body>ok</body></html>', 'utf8');

    // 1. Proxied /api/orders/ORD:123 succeeds while static /index.html:Zone.Identifier returns 403
    const mockApi = http.createServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ url: req.url }));
    });
    await new Promise((r) => mockApi.listen(0, '127.0.0.1', r));
    const mockPort = mockApi.address().port;

    const devProxy = await startDevServer({
      dir: webDir,
      port: 0,
      host: '127.0.0.1',
      proxy: `http://127.0.0.1:${mockPort}`,
      workspaceRoot: ws,
      silent: true,
    });
    try {
      const apiColonRes = await fetch(`${devProxy.url}/api/orders/ORD:123?mode=a:b`);
      assert.equal(apiColonRes.status, 200);
      const apiBody = await apiColonRes.json();
      assert.equal(apiBody.url, '/api/orders/ORD:123?mode=a:b');

      const staticColonRes = await fetch(`${devProxy.url}/index.html:Zone.Identifier`);
      assert.equal(staticColonRes.status, 403);
    } finally {
      await devProxy.close();
      await new Promise((r) => mockApi.close(() => r()));
    }

    // 2. Post-startup backend crash broadcasts `event: error` with kind "Backend Crash" over /__nulweld_hmr SSE
    const crashEntry = path.join(apiDir, 'main.mjs');
    fs.writeFileSync(
      crashEntry,
      `import http from 'node:http';
const port = Number(process.env.PORT || 0);
const srv = http.createServer((req, res) => {
  if (req.url === '/api/crash-now') {
    res.writeHead(200);
    res.end('crashing');
    setTimeout(() => {
      console.error('Simulated post-startup backend failure');
      process.exit(2);
    }, 30);
    return;
  }
  res.writeHead(200);
  res.end('ok');
});
srv.listen(port, process.env.HOST || '127.0.0.1');
`,
      'utf8',
    );

    const devCrash = await startDevServer({
      dir: webDir,
      port: 0,
      host: '127.0.0.1',
      api: crashEntry,
      apiPort: 0,
      decorators: false,
      apiStdio: 'pipe',
      workspaceRoot: ws,
      silent: true,
    });

    try {
      let sseChunks = '';
      const ssePromise = new Promise((resolve, reject) => {
        const req = http.get(`${devCrash.url}/__nulweld_hmr`, (res) => {
          res.setEncoding('utf8');
          res.on('data', (chunk) => {
            sseChunks += chunk;
            if (sseChunks.includes('event: error') && sseChunks.includes('Backend Crash')) {
              req.destroy();
              resolve(sseChunks);
            }
          });
          res.on('error', () => resolve(sseChunks));
        });
        req.on('error', (err) => {
          if (sseChunks.includes('Backend Crash')) resolve(sseChunks);
          else reject(err);
        });
        setTimeout(() => {
          req.destroy();
          resolve(sseChunks);
        }, 4000);
      });

      // Wait briefly for SSE subscription, then trigger post-startup backend crash
      await new Promise((r) => setTimeout(r, 120));
      const trig = await fetch(`${devCrash.url}/api/crash-now`);
      assert.equal(trig.status, 200);

      const received = await ssePromise;
      assert.ok(received.includes('event: error'), `Expected SSE error event on backend crash, got: ${received}`);
      assert.ok(received.includes('Backend Crash'), `Expected Backend Crash overlay payload, got: ${received}`);
    } finally {
      await devCrash.close();
    }
  });
});
