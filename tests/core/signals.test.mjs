import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { signal, computed, effect, batch, untrack, h, render } from '../../packages/core/index.js';
import { createReactiveScope } from '../../packages/core/signals.js';
import { MockDocument } from './_mock-dom.mjs';

describe('signals — fine-grained reactivity', () => {
  it('reads, writes, peeks, and uses Object.is equality', () => {
    const count = signal(0);
    assert.equal(count.value, 0);
    assert.equal(count.peek(), 0);

    let calls = 0;
    const unsub = count.subscribe(() => { calls++; });

    count.value = 0; // same value -> no notification
    assert.equal(calls, 0);

    count.value = 1;
    assert.equal(count.value, 1);
    assert.equal(calls, 1);

    // NaN equality via Object.is
    const num = signal(NaN);
    let nanCalls = 0;
    num.subscribe(() => { nanCalls++; });
    num.value = NaN;
    assert.equal(nanCalls, 0);

    unsub();
    count.value = 2;
    assert.equal(calls, 1);
  });

  it('subscribe receives (nextValue, prevValue) and cleans up on unsubscribe', () => {
    const name = signal('Alice');
    const log = [];
    const unsub = name.subscribe((next, prev) => log.push([prev, next]));

    name.value = 'Bob';
    name.value = 'Charlie';
    unsub();
    name.value = 'Dave';

    assert.deepEqual(log, [
      ['Alice', 'Bob'],
      ['Bob', 'Charlie'],
    ]);
  });

  it('computed is lazy, memoized, and read-only', () => {
    const a = signal(2);
    let computeRuns = 0;
    const doubled = computed(() => {
      computeRuns++;
      return a.value * 2;
    });

    // Lazy: has not computed yet
    assert.equal(computeRuns, 0);
    assert.equal(doubled.value, 4);
    assert.equal(computeRuns, 1);

    // Memoized when unobserved
    assert.equal(doubled.value, 4);
    assert.equal(doubled.peek(), 4);
    assert.equal(computeRuns, 1);

    // Recomputes lazily only when read after change
    a.value = 5;
    assert.equal(computeRuns, 1);
    assert.equal(doubled.value, 10);
    assert.equal(computeRuns, 2);

    // Read-only enforcement
    assert.throws(() => {
      doubled.value = 99;
    }, TypeError);
  });

  it('solves diamond dependencies with zero glitches', () => {
    const a = signal(1);
    const b = computed(() => a.value * 2);
    const c = computed(() => a.value * 3);
    let dRuns = 0;
    const d = computed(() => {
      dRuns++;
      return b.value + c.value;
    });

    const seen = [];
    const dispose = effect(() => {
      seen.push(d.value);
    });

    assert.deepEqual(seen, [5]);
    assert.equal(dRuns, 1);

    a.value = 2;
    // d must compute ONCE with (4 + 6 = 10), never with stale intermediate (4 + 3 = 7)
    assert.deepEqual(seen, [5, 10]);
    assert.equal(dRuns, 2);

    a.value = 10;
    assert.deepEqual(seen, [5, 10, 50]);
    assert.equal(dRuns, 3);

    dispose();
  });

  it('avoids redundant downstream recomputation when intermediate computed value does not change', () => {
    const n = signal(1);
    const isPositive = computed(() => n.value > 0);
    let labelRuns = 0;
    const label = computed(() => {
      labelRuns++;
      return isPositive.value ? 'positive' : 'non-positive';
    });
    let effectRuns = 0;
    const dispose = effect(() => {
      effectRuns++;
      void label.value;
    });

    assert.equal(labelRuns, 1);
    assert.equal(effectRuns, 1);

    // n changes from 1 -> 2, isPositive stays true -> label & effect MUST NOT re-run
    n.value = 2;
    assert.equal(labelRuns, 1);
    assert.equal(effectRuns, 1);

    // n changes from 2 -> -1, isPositive flips to false -> label & effect run once
    n.value = -1;
    assert.equal(labelRuns, 2);
    assert.equal(effectRuns, 2);
    assert.equal(label.value, 'non-positive');

    dispose();
  });

  it('tracks dynamic branch dependencies and unsubscribes from inactive branches', () => {
    const useA = signal(true);
    const a = signal('A1');
    const b = signal('B1');

    let runs = 0;
    const seen = [];
    const dispose = effect(() => {
      runs++;
      seen.push(useA.value ? a.value : b.value);
    });

    assert.deepEqual(seen, ['A1']);
    assert.equal(runs, 1);

    // Changing b while useA === true must NOT trigger effect
    b.value = 'B2';
    assert.equal(runs, 1);

    // Flip to branch B
    useA.value = false;
    assert.deepEqual(seen, ['A1', 'B2']);
    assert.equal(runs, 2);

    // Changing a while useA === false must NOT trigger effect
    a.value = 'A2';
    assert.equal(runs, 2);

    b.value = 'B3';
    assert.deepEqual(seen, ['A1', 'B2', 'B3']);
    assert.equal(runs, 3);

    dispose();
  });

  it('cleans up upstream subscriptions completely when effect is disposed (zero leaks)', () => {
    const root = signal(1);
    const c1 = computed(() => root.value + 1);
    const c2 = computed(() => c1.value * 2);

    let last = 0;
    const dispose = effect(() => {
      last = c2.value;
    });

    assert.equal(last, 4);
    assert.equal(root._subs.size, 1);

    dispose();
    assert.equal(root._subs.size, 0);

    // Calling dispose again is idempotent
    dispose();
    root.value = 100;
    assert.equal(last, 4);
    // Unobserved computed still produces fresh value on read
    assert.equal(c2.value, 202);
  });

  it('effect runs cleanup before every re-run and on dispose', () => {
    const id = signal(1);
    const events = [];

    const dispose = effect(() => {
      const currentId = id.value;
      events.push(`setup:${currentId}`);
      return () => {
        events.push(`cleanup:${currentId}`);
      };
    });

    assert.deepEqual(events, ['setup:1']);

    id.value = 2;
    assert.deepEqual(events, ['setup:1', 'cleanup:1', 'setup:2']);

    id.value = 3;
    assert.deepEqual(events, ['setup:1', 'cleanup:1', 'setup:2', 'cleanup:2', 'setup:3']);

    dispose();
    assert.deepEqual(events, ['setup:1', 'cleanup:1', 'setup:2', 'cleanup:2', 'setup:3', 'cleanup:3']);
  });

  it('batch coalesces multiple updates, supports nesting, and recovers from errors', () => {
    const first = signal('Ada');
    const last = signal('Lovelace');
    const full = computed(() => `${first.value} ${last.value}`);

    const seen = [];
    const dispose = effect(() => {
      seen.push(full.value);
    });
    assert.deepEqual(seen, ['Ada Lovelace']);

    const ret = batch(() => {
      first.value = 'Grace';
      batch(() => {
        last.value = 'Hopper';
      });
      // Still inside outer batch — effect has not run yet
      assert.deepEqual(seen, ['Ada Lovelace']);
      return 'ok';
    });

    assert.equal(ret, 'ok');
    assert.deepEqual(seen, ['Ada Lovelace', 'Grace Hopper']);

    // Reverting to original value inside batch triggers 0 notifications on subscribe
    const subSeen = [];
    const unsub = full.subscribe((v) => subSeen.push(v));
    batch(() => {
      first.value = 'Temp';
      first.value = 'Grace';
    });
    assert.deepEqual(subSeen, []);
    unsub();

    // Error inside batch still decrements batchDepth and flushes prior writes
    assert.throws(() => {
      batch(() => {
        first.value = 'Alan';
        throw new Error('boom');
      });
    }, /boom/);
    assert.equal(seen[seen.length - 1], 'Alan Hopper');

    // Subsequent updates still work normally
    last.value = 'Turing';
    assert.equal(seen[seen.length - 1], 'Alan Turing');

    dispose();
  });

  it('untrack reads signals without creating dependencies', () => {
    const tracked = signal(1);
    const untrackedSig = signal(10);
    const seen = [];

    const dispose = effect(() => {
      const a = tracked.value;
      const b = untrack(() => untrackedSig.value);
      seen.push(a + b);
    });

    assert.deepEqual(seen, [11]);

    untrackedSig.value = 20;
    assert.deepEqual(seen, [11]); // did not re-run

    tracked.value = 2;
    assert.deepEqual(seen, [11, 22]); // picked up latest untracked value

    dispose();
  });

  it('detects computed cycles, recovers from computed errors, and guards infinite effect loops', () => {
    const cyclic = computed(() => cyclic.value + 1);
    assert.throws(() => {
      void cyclic.value;
    }, /Cycle detected/);

    const divisor = signal(0);
    const ratio = computed(() => {
      if (divisor.value === 0) throw new Error('div-by-zero');
      return 100 / divisor.value;
    });
    assert.throws(() => void ratio.value, /div-by-zero/);
    divisor.value = 4;
    assert.equal(ratio.value, 25);

    const loop = signal(0);
    assert.throws(() => {
      effect(() => {
        loop.value = loop.value + 1;
      });
    }, /Maximum reactive update depth/);
  });

  it('keeps reactive graph healthy after caught MAX_FLUSH_ITERATIONS error', () => {
    const a = signal(0);
    const doubled = computed(() => a.value * 2);
    const healthyLog = [];
    const disposeHealthy = effect(() => {
      healthyLog.push(doubled.value);
    });
    assert.deepEqual(healthyLog, [0]);

    const triggerLoop = signal(false);
    const disposeLoop = effect(() => {
      if (triggerLoop.value) {
        a.value = a.value + 1;
      }
    });

    assert.throws(() => {
      batch(() => {
        triggerLoop.value = true;
        a.value = 1;
      });
    }, /Maximum reactive update depth/);

    // Dispose runaway loop effect and verify healthy downstream computed + effect still propagate!
    disposeLoop();
    triggerLoop.value = false;
    const before = healthyLog.length;
    a.value = 50;
    assert.equal(doubled.value, 100);
    assert.equal(healthyLog[healthyLog.length - 1], 100);
    assert.ok(healthyLog.length > before, 'healthy effect must resume firing after caught MAX_FLUSH_ITERATIONS');

    a.value = 60;
    assert.equal(healthyLog[healthyLog.length - 1], 120);
    disposeHealthy();
  });

  it('clears stranded queue items on effect throw without breaking future updates', () => {
    const a = signal(0);
    const b = signal(0);
    const z = signal(0);
    const bComputed = computed(() => b.value * 10);

    const bLog = [];
    const zLog = [];
    const d1 = effect(() => {
      if (a.value === 1) throw new Error('effect-a-boom');
    });
    const d2 = effect(() => {
      bLog.push(bComputed.value);
    });
    const d3 = effect(() => {
      zLog.push(z.value);
    });

    assert.deepEqual(bLog, [0]);
    assert.deepEqual(zLog, [0]);

    // Trigger both effect1 (throws) and effect2 in one batch
    assert.throws(() => {
      batch(() => {
        a.value = 1;
        b.value = 1;
      });
    }, /effect-a-boom/);

    const bCountAfterThrow = bLog.length;

    // Writing to completely unrelated signal `z` must NOT execute stranded `effect2`!
    z.value = 99;
    assert.deepEqual(zLog, [0, 99]);
    assert.equal(bLog.length, bCountAfterThrow, 'stranded effect2 must not run on unrelated signal write');

    // Subsequent write to `b` MUST still propagate through `bComputed` to `effect2`!
    b.value = 2;
    assert.equal(bLog[bLog.length - 1], 20);

    d1();
    d2();
    d3();
  });

  it('a throwing effect does not discard other effects queued in the same flush', () => {
    const a = signal(0);
    const b = signal(0);
    const seen = [];
    const d1 = effect(() => {
      if (a.value === 1) throw new Error('first-boom');
    });
    const d2 = effect(() => {
      seen.push(b.value);
    });
    const d3 = effect(() => {
      if (a.value === 1) throw new Error('second-boom');
    });

    assert.throws(() => {
      batch(() => {
        a.value = 1;
        b.value = 5;
      });
    }, /first-boom/, 'the first error is the one rethrown');
    assert.deepEqual(seen, [0, 5], 'the healthy effect still ran in the failing flush');

    d1();
    d2();
    d3();
  });

  it('does not leak subscriber on throwing initial effect or cyclic _addSub, and allows catching consumers to recover from throwing computed', () => {
    const src = signal(0);
    let computeCalls = 0;
    const risky = computed(() => {
      computeCalls++;
      if (src.value === 0) throw new Error('initial-fail');
      return src.value * 3;
    });

    // Uncaught throwing initial effect must auto-dispose (zero zombie subscriptions)
    assert.throws(() => {
      effect(() => {
        void risky.value;
      });
    }, /initial-fail/);

    assert.equal(risky._subs.size, 0, 'failed initial effect must not leak subscriber on computed');
    assert.equal(risky._active, false);
    assert.equal(src._subs.size, 0, 'failed initial effect must not leak upstream subscription');

    // Cached error while clean: repeated reads do NOT recompute until upstream changes
    const callsBeforeRepeat = computeCalls;
    assert.throws(() => void risky.value, /initial-fail/);
    assert.throws(() => void risky.peek(), /initial-fail/);
    assert.equal(computeCalls, callsBeforeRepeat, 'clean errored computed must throw cached error without recomputing');

    // Direct _addSub when _refresh() genuinely throws (cycle error) must leave zero leaked subscribers
    const cyclic = computed(() => {
      void src.value;
      return cyclic.value + 1;
    });
    const fakeSub = { _disposed: false, _state: 0, _isComputed: false, _notify() {} };
    assert.throws(() => {
      cyclic._addSub(fakeSub);
    }, /Cycle detected/);
    assert.equal(cyclic._subs.size, 0, 'failed _addSub must not leak subscriber');
    assert.equal(cyclic._active, false);
    assert.equal(src._subs.size, 0, 'failed _addSub must not leak upstream subscription');

    // Consumer catching computed error on initial run stays subscribed, preserves cleanup, and recovers
    const seen = [];
    const cleanups = [];
    const dispose = effect(() => {
      try {
        const val = risky.value;
        seen.push(val);
        return () => cleanups.push(`ok:${val}`);
      } catch (err) {
        seen.push(`err:${err.message}`);
        return () => cleanups.push('err-cleanup');
      }
    });
    assert.deepEqual(seen, ['err:initial-fail']);

    // Recover once underlying signal becomes valid
    src.value = 7;
    assert.deepEqual(seen, ['err:initial-fail', 21]);
    assert.deepEqual(cleanups, ['err-cleanup']);

    // Transition back into error, then recover to the SAME value (21) -> must still notify!
    src.value = 0;
    assert.deepEqual(seen, ['err:initial-fail', 21, 'err:initial-fail']);
    assert.deepEqual(cleanups, ['err-cleanup', 'ok:21']);

    src.value = 7;
    assert.deepEqual(seen, ['err:initial-fail', 21, 'err:initial-fail', 21]);
    assert.deepEqual(cleanups, ['err-cleanup', 'ok:21', 'err-cleanup']);

    src.value = 8;
    assert.deepEqual(seen, ['err:initial-fail', 21, 'err:initial-fail', 21, 24]);

    dispose();
    assert.equal(src._subs.size, 0);
  });

  it('disposes throwing initial effect immediately so future signal writes never re-invoke zombie effect', () => {
    const count = signal(0);
    let runs = 0;
    assert.throws(() => {
      effect(() => {
        runs++;
        void count.value;
        throw new Error('effect-init-fail');
      });
    }, /effect-init-fail/);

    assert.equal(runs, 1);
    assert.equal(count._subs.size, 0, 'throwing initial effect must dispose its signal subscription');
    count.value = 1;
    count.value = 2;
    assert.equal(runs, 1, 'disposed throwing initial effect must not run on later writes');

    // Same for throwing subscribe() on a failing computed
    const bad = computed(() => {
      void count.value;
      throw new Error('sub-init-fail');
    });
    assert.throws(() => bad.subscribe(() => {}), /sub-init-fail/);
    assert.equal(bad._subs.size, 0);
    assert.equal(count._subs.size, 0);
  });

  it('keeps consumer subscribed when an active computed throws uncaught during update and recovers on later write', () => {
    const num = signal(2);
    const derived = computed(() => {
      if (num.value === 0) throw new Error('zero-error');
      return 100 / num.value;
    });
    const chained = computed(() => derived.value + 1);
    const log = [];
    const dispose = effect(() => {
      log.push(chained.value);
    });
    assert.deepEqual(log, [51]);

    // Trigger uncaught computed error during update
    assert.throws(() => {
      num.value = 0;
    }, /zero-error/);

    // Consumer MUST still be subscribed and recover when num becomes valid again
    num.value = 4;
    assert.deepEqual(log, [51, 26]);

    // Transitioning back to previous value (2 -> 51) after error also recovers
    assert.throws(() => {
      num.value = 0;
    }, /zero-error/);
    num.value = 2;
    assert.deepEqual(log, [51, 26, 51]);

    dispose();
    assert.equal(num._subs.size, 0);
  });

  it('does not leak signal subscriptions on dynamic computed cycles (H-13) and rolls back reconcileDeps on _addSub error', () => {
    const flag = signal(false);
    const newDep = signal(1);

    const a = computed(() => {
      if (!flag.value) return 0;
      void newDep.value;
      return b.value + 1;
    });
    const b = computed(() => {
      if (!flag.value) return 0;
      return a.value + 1;
    });

    // 1. Effect reading flag + catching dynamic cycle in `a` must NEVER leak `newDep._subs`
    const seen = [];
    const dispose = effect(() => {
      void flag.value;
      try {
        seen.push(a.value);
      } catch (err) {
        seen.push(`err:${err.message}`);
      }
    });
    assert.deepEqual(seen, [0]);
    assert.equal(newDep._subs.size, 0);

    flag.value = true;
    assert.equal(seen.length, 2);
    assert.match(seen[1], /Cycle detected/);
    assert.equal(newDep._subs.size, 0, 'newDep must not retain leaked subscription after dynamic cycle');

    // Breaking the cycle recovers cleanly
    flag.value = false;
    assert.equal(seen[seen.length - 1], 0);
    assert.equal(a.value, 0);

    // Re-enter cycle then dispose -> zero subscriptions anywhere
    flag.value = true;
    dispose();
    assert.equal(newDep._subs.size, 0, 'newDep._subs.size must be 0 after effect disposal');
    assert.equal(flag._subs.size, 0, 'flag._subs.size must be 0 after effect disposal');
    assert.equal(a._subs.size, 0);
    assert.equal(b._subs.size, 0);

    // 2. Effect reading ONLY `a.value` (uncaught dynamic cycle) also leaves zero leaked subscriptions on newDep
    flag.value = false;
    const disposeUncaught = effect(() => {
      void a.value;
    });
    assert.throws(() => {
      flag.value = true;
    }, /Cycle detected/);
    assert.equal(newDep._subs.size, 0, 'uncaught dynamic cycle must not leak newDep subscription');
    disposeUncaught();
    assert.equal(newDep._subs.size, 0);
    assert.equal(flag._subs.size, 0);
    assert.equal(a._subs.size, 0);
    assert.equal(b._subs.size, 0);

    // 3. After cycle cleared, `a` still computes cleanly without corruption
    flag.value = false;
    assert.equal(a.value, 0);
  });

  it('detects newly-read signal mutations inside ReactiveScopeNode.run() even when scope started CLEAN', () => {
    const s = signal('v1');
    let invalidations = 0;
    const scope = createReactiveScope(() => {
      invalidations++;
    }, 1);

    // During initial run(), `scope` is CLEAN and not yet in `s._subs`.
    // Mutating `s` after reading it must still be detected by `hasDepsChanged(this._deps)`!
    let sawDuringRun = '';
    batch(() => {
      scope.run(() => {
        sawDuringRun = s.value;
        s.value = 'v2';
      });
    });

    assert.equal(sawDuringRun, 'v1');
    assert.equal(invalidations, 1, 'ReactiveScopeNode.run() must schedule rerun when a newly-read signal changes mid-run');

    scope.dispose();
    assert.equal(s._subs.size, 0);
  });

  it('preserves established EffectNode and ReactiveScopeNode subscriptions across dynamic computed cycles and recovers once cleared (M-1)', () => {
    const mode = signal('normal');
    const base = signal(10);

    const a = computed(() => {
      if (mode.value === 'cycle') return b.value + 1;
      return base.value * 2;
    });
    const b = computed(() => {
      if (mode.value === 'cycle') return a.value + 1;
      return 0;
    });

    // 1. Established EffectNode preserves deps when dynamic cycle throws CYCLE_ERROR and recovers cleanly
    const seen = [];
    const dispose = effect(() => {
      seen.push(a.value);
    });
    assert.deepEqual(seen, [20]);

    assert.throws(() => {
      mode.value = 'cycle';
    }, /Cycle detected/);

    // Clear cycle with a new value -> established effect MUST still be subscribed and re-run!
    batch(() => {
      mode.value = 'normal';
      base.value = 15;
    });
    assert.deepEqual(seen, [20, 30], 'established effect must recover after dynamic cycle clears');

    // Subsequent updates also fire normally
    base.value = 21;
    assert.deepEqual(seen, [20, 30, 42]);

    dispose();
    assert.equal(mode._subs.size, 0);
    assert.equal(base._subs.size, 0);
    assert.equal(a._subs.size, 0);

    // 2. Mounted VDOM component (ReactiveScopeNode) preserves deps across dynamic cycle and recovers cleanly
    const doc = new MockDocument();
    const container = doc.createElement('div');
    mode.value = 'normal';
    base.value = 5;

    function Display() {
      return h('span', null, `val=${a.value}`);
    }

    render(h(Display), container);
    assert.equal(container.textContent, 'val=10');

    assert.throws(() => {
      mode.value = 'cycle';
    }, /Cycle detected/);

    batch(() => {
      mode.value = 'normal';
      base.value = 9;
    });
    assert.equal(container.textContent, 'val=18', 'mounted component ReactiveScopeNode must recover after dynamic cycle clears');

    base.value = 12;
    assert.equal(container.textContent, 'val=24');

    render(null, container);
    assert.equal(mode._subs.size, 0);
    assert.equal(base._subs.size, 0);
    assert.equal(a._subs.size, 0);
  });

  it('M-4: re-runs effect() and ReactiveScopeNode after breaking a dynamic computed() cycle even when computed recovers to its pre-cycle value', () => {
    const toggle = signal(false);
    const a = computed(() => (toggle.value ? b.value : 1));
    const b = computed(() => a.value);

    // 1. EffectNode recovers when computed returns to exact pre-cycle value (1)
    const seen = [];
    let cleanups = 0;
    const dispose = effect(() => {
      seen.push(a.value);
      return () => {
        cleanups++;
      };
    });
    assert.deepEqual(seen, [1]);
    assert.equal(cleanups, 0);

    assert.throws(() => {
      toggle.value = true;
    }, /Cycle detected/);
    assert.equal(cleanups, 1, 'effect cleanup ran before failing execution');

    // Break cycle back to exact pre-cycle value 1 -> effect MUST re-run!
    toggle.value = false;
    assert.deepEqual(seen, [1, 1], 'effect must re-run when computed recovers to its pre-cycle value');

    dispose();
    assert.equal(cleanups, 2, 're-run effect must register a fresh cleanup invoked on dispose');
    assert.equal(toggle._subs.size, 0);
    assert.equal(a._subs.size, 0);

    // 2. ReactiveScopeNode recovers when computed returns to exact pre-cycle value (42)
    const toggle2 = signal(false);
    const a2 = computed(() => (toggle2.value ? b2.value : 42));
    const b2 = computed(() => a2.value);
    const observed = [];
    const scope2 = createReactiveScope(() => {
      scope2.run(() => {
        observed.push(a2.value);
      });
    }, 1);

    scope2.run(() => {
      observed.push(a2.value);
    });
    assert.deepEqual(observed, [42]);

    assert.throws(() => {
      toggle2.value = true;
    }, /Cycle detected/);
    assert.deepEqual(observed, [42]);

    toggle2.value = false;
    assert.deepEqual(observed, [42, 42], 'ReactiveScopeNode must re-run when computed recovers to its pre-cycle value');

    scope2.dispose();
    assert.equal(toggle2._subs.size, 0);
    assert.equal(a2._subs.size, 0);
  });

  it('M-1: EffectNode._execute() clears stale self-invalidation after branch switch and cleanup mutations without spurious double runs', () => {
    // 1. Branch switch drops `oldDep` while mutating `oldDep` inside the same effect body -> must NOT re-run spuriously
    const flag = signal(true);
    const oldDep = signal(1);
    const runs = [];

    const dispose1 = effect(() => {
      if (flag.value) {
        runs.push(`on:${oldDep.value}`);
      } else {
        oldDep.value = 99;
        runs.push('off');
      }
    });
    assert.deepEqual(runs, ['on:1']);

    flag.value = false;
    assert.deepEqual(runs, ['on:1', 'off'], 'effect switching away from oldDep and mutating it must run only once');
    assert.equal(oldDep._subs.size, 0, 'untracked oldDep must be unsubscribed');

    // Further writes to oldDep must not trigger the effect
    oldDep.value = 100;
    assert.deepEqual(runs, ['on:1', 'off']);
    dispose1();
    assert.equal(flag._subs.size, 0);

    // 2. Cleanup mutating a previously tracked dependency before re-run must not schedule a duplicate run
    const trigger = signal(0);
    const shared = signal('a');
    const seen = [];
    const dispose2 = effect(() => {
      const t = trigger.value;
      const s = shared.value;
      seen.push(`${t}:${s}`);
      return () => {
        if (t === 0) {
          shared.value = 'b';
        }
      };
    });
    assert.deepEqual(seen, ['0:a']);

    trigger.value = 1;
    assert.deepEqual(seen, ['0:a', '1:b'], 'cleanup mutation read by the current run must not cause a second run');
    dispose2();
    assert.equal(trigger._subs.size, 0);
    assert.equal(shared._subs.size, 0);

    // 3. Genuine self-invalidation on a STILL-tracked dependency still re-runs as expected
    const counter = signal(0);
    const selfRuns = [];
    const dispose3 = effect(() => {
      const c = counter.value;
      selfRuns.push(c);
      if (c === 1) {
        counter.value = 2;
      }
    });
    assert.deepEqual(selfRuns, [0]);
    counter.value = 1;
    assert.deepEqual(selfRuns, [0, 1, 2], 'genuine self-invalidation on tracked dep must still re-run');
    dispose3();
    assert.equal(counter._subs.size, 0);

    // 4. Self-invalidation of a tracked computed that now throws on refresh is preserved via `changed = this._state !== CLEAN`
    const src = signal(1);
    const derived = computed(() => {
      if (src.value < 0) throw new Error('neg-boom');
      return src.value * 10;
    });
    const observed = [];
    const dispose4 = effect(() => {
      try {
        const val = derived.value;
        observed.push(val);
        if (val === 20) {
          src.value = -1;
        }
      } catch (err) {
        observed.push(`err:${err.message}`);
      }
    });
    assert.deepEqual(observed, [10]);
    src.value = 2;
    assert.deepEqual(
      observed,
      [10, 20, 'err:neg-boom'],
      'effect must re-run when it invalidates a tracked computed into a throwing state',
    );
    dispose4();
    assert.equal(src._subs.size, 0);
  });

  it('M-12: catching effect() recovers when a dynamic computed cycle breaks later in the same flush', () => {
    const toggle = signal(false);
    const a = computed(() => (toggle.value ? b.value : 42));
    const b = computed(() => (toggle.value ? a.value : 0));

    const seen = [];
    // Effect 1: catches cycle reading ONLY `a.value`
    const dispose1 = effect(() => {
      try {
        seen.push(a.value);
      } catch (err) {
        seen.push(`cycle:${err.message}`);
      }
    });
    // Effect 2: runs after Effect 1 in the SAME flush and breaks the cycle immediately
    const dispose2 = effect(() => {
      if (toggle.value) {
        toggle.value = false;
      }
    });

    assert.deepEqual(seen, [42]);

    toggle.value = true;
    assert.equal(toggle.value, false);
    assert.equal(seen.length, 3, 'catching effect must re-run after sibling breaks cycle in same flush');
    assert.match(seen[1], /^cycle:Cycle detected/);
    assert.equal(seen[2], 42);

    dispose1();
    dispose2();
    assert.equal(toggle._subs.size, 0);
    assert.equal(a._subs.size, 0);
    assert.equal(b._subs.size, 0);
  });

  it('M-13: computed() catching a dynamic cycle evaluates its catch branch without throwing in hasDepsChanged() and retains its dependency', () => {
    const toggle = signal(false);
    const a = computed(() => (toggle.value ? b.value : 42));
    const b = computed(() => (toggle.value ? a.value : 0));
    const safe = computed(() => {
      try {
        return a.value;
      } catch (err) {
        return `caught:${err.message}`;
      }
    });

    // 1. Unobserved catching computed
    assert.equal(safe.value, 42);
    toggle.value = true;
    assert.match(String(safe.value), /^caught:Cycle detected/);
    toggle.value = false;
    assert.equal(safe.value, 42, 'unobserved catching computed must retain dep on `a` and recover');

    // 2. Observed catching computed (via effect) + recovery to exact pre-cycle value
    const log = [];
    const dispose = effect(() => {
      log.push(safe.value);
    });
    assert.deepEqual(log, [42]);

    toggle.value = true;
    assert.equal(log.length, 2);
    assert.match(String(log[1]), /^caught:Cycle detected/);

    toggle.value = false;
    assert.deepEqual(log, [42, log[1], 42], 'observed catching computed must stay subscribed and recover');

    // 3. Observed catching computed when cycle breaks in the SAME flush (M-12 + M-13)
    const disposeBreaker = effect(() => {
      if (toggle.value) {
        toggle.value = false;
      }
    });
    const lenBefore = log.length;
    toggle.value = true;
    assert.equal(log.length, lenBefore + 2);
    assert.match(String(log[lenBefore]), /^caught:Cycle detected/);
    assert.equal(log[lenBefore + 1], 42);

    dispose();
    disposeBreaker();
    assert.equal(toggle._subs.size, 0);
    assert.equal(a._subs.size, 0);
    assert.equal(b._subs.size, 0);
    assert.equal(safe._subs.size, 0);
  });

  it('M-11: leaf effect() and component render scopes newly subscribing to a computed() mid-cycle recover once the cycle breaks', () => {
    const toggle = signal(false);
    const a = computed(() => (toggle.value ? b.value : 1));
    const b = computed(() => a.value);

    // Establish a._deps (`toggle`) before entering the dynamic cycle
    assert.equal(a.value, 1);
    toggle.value = true;

    // 1. Mount a brand-new effect() while `a` is already mid-cycle (catching CYCLE_ERROR)
    const seen = [];
    const dispose = effect(() => {
      try {
        seen.push(a.value);
      } catch (err) {
        seen.push(`cycle:${err.message}`);
      }
    });
    assert.equal(seen.length, 1);
    assert.match(String(seen[0]), /^cycle:Cycle detected/);

    // Breaking the cycle MUST re-run the newly subscribed effect and recover with value 1
    toggle.value = false;
    assert.deepEqual(seen, [seen[0], 1]);

    dispose();
    assert.equal(toggle._subs.size, 0);
    assert.equal(a._subs.size, 0);
    assert.equal(b._subs.size, 0);

    // 2. Mount a brand-new VDOM component (ReactiveScopeNode) while `a` is already mid-cycle
    toggle.value = true;
    const doc = new MockDocument();
    const container = doc.createElement('div');
    function Display() {
      try {
        return h('span', null, `val=${a.value}`);
      } catch {
        return h('span', null, 'cycle-fallback');
      }
    }

    render(h(Display), container);
    assert.equal(container.textContent, 'cycle-fallback');

    toggle.value = false;
    assert.equal(container.textContent, 'val=1', 'newly mounted component scope must recover once cycle breaks');

    render(null, container);
    assert.equal(toggle._subs.size, 0);
    assert.equal(a._subs.size, 0);
    assert.equal(b._subs.size, 0);
  });
});
