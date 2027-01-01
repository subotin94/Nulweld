import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  createServer,
  defineModule,
  defineController,
  route,
  sse,
  SchedulerService,
  SchedulerModule,
} from '../../packages/server/index.js';

describe('scheduler failure reporting', () => {
  it('reports a failed job through onError and keeps running', async () => {
    const seen = [];
    const svc = new SchedulerService({ onError: (err, job) => seen.push([err.message, job.name, job.type]) });
    svc.addInterval('boom', 60_000, () => {
      throw new Error('job-failed');
    });
    const res = await svc.trigger('boom');
    assert.equal(res.error.message, 'job-failed');
    assert.deepEqual(seen, [['job-failed', 'boom', 'interval']]);
    await svc.stopAll();
  });

  it('logs to console.error by default and survives a throwing onError', async (t) => {
    const logged = [];
    t.mock.method(console, 'error', (...args) => logged.push(args));
    const svc = new SchedulerService();
    svc.addInterval('quiet-no-more', 60_000, async () => {
      throw new Error('silent-before');
    });
    await svc.trigger('quiet-no-more');
    assert.equal(logged.length, 1);
    assert.match(String(logged[0][0]), /Scheduled job "quiet-no-more" failed/);
    assert.equal(logged[0][1].message, 'silent-before');
    await svc.stopAll();

    const throwing = new SchedulerService({
      onError: () => {
        throw new Error('reporter-broke');
      },
    });
    throwing.addInterval('j', 60_000, () => {
      throw new Error('x');
    });
    assert.equal((await throwing.trigger('j')).error.message, 'x');
    await throwing.stopAll();
  });

  it('SchedulerModule.forRoot passes onError through', async () => {
    const seen = [];
    const app = await createServer(
      defineModule({
        name: 'SchedApp',
        imports: [
          SchedulerModule.forRoot({
            onError: (err, job) => seen.push(`${job.name}:${err.message}`),
            jobs: [{ name: 'mod-job', intervalMs: 60_000, handler: () => Promise.reject(new Error('nope')) }],
          }),
        ],
      }),
    );
    try {
      await app.get(SchedulerService).trigger('mod-job');
      assert.deepEqual(seen, ['mod-job:nope']);
    } finally {
      await app.close();
    }
  });
});

describe('graceful shutdown with open event streams', () => {
  it('close() ends a connected SSE client instead of waiting for the drain timeout', async () => {
    let cleanedUp = false;
    const Events = defineController('/events', {
      setup() {
        return {
          stream: route.get('/', ({ signal }) =>
            sse(
              async function* (streamSignal) {
                try {
                  yield { event: 'hello', data: 1 };
                  await new Promise((resolve) => streamSignal.addEventListener('abort', resolve, { once: true }));
                } finally {
                  cleanedUp = true;
                }
              },
              { signal, heartbeatMs: 0 },
            ),
          ),
        };
      },
    });
    const app = await createServer(defineModule({ name: 'SseShutdownApp', controllers: [Events] }), {
      drainTimeoutMs: 8000,
    });
    const info = await app.listen(0, '127.0.0.1');
    const res = await fetch(`${info.url}/events`);
    const reader = res.body.getReader();
    const first = await reader.read();
    assert.match(new TextDecoder().decode(first.value), /event: hello/);

    const started = Date.now();
    await app.close();
    const elapsed = Date.now() - started;
    assert.ok(elapsed < 3000, `close() took ${elapsed} ms with an open event stream`);
    await reader.read().catch(() => {});
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(cleanedUp, true, 'the stream generator was cleaned up');
  });
});
