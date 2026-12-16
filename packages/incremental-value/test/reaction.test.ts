import { Emitter } from '@llvkagami/event';
import { DisposableStore, toDisposable } from '@llvkagami/lifecycle';
import { describe, expect, it, vi } from 'vitest';
import {
  Autorun,
  ComputedValue,
  EventScheduler,
  IncrementalContext,
  Reaction,
  RESET_VALUE,
  WritableValue,
  type IScheduler,
} from '../src/index.js';

describe('Autorun (E1, E4, E5)', () => {
  it('[E1] runs immediately, re-runs on changes, and stops when disposed', () => {
    const context = new IncrementalContext();
    const a = new WritableValue(context, 234);

    let val = 0;
    const sub = new Autorun(context, (reader) => {
      val = a.read(reader);
    });

    expect(sub.getContext()).toBe(context);
    expect(val).toBe(234);

    a.set(939);
    expect(val).toBe(939);

    sub.dispose();
    expect(sub.isDisposed()).toBe(true);

    a.set(2342);
    expect(val).toBe(939);
    expect(a.read(undefined)).toBe(2342);
  });

  it('[E1] detaches from its parents when disposed', () => {
    const context = new IncrementalContext();
    const a = new WritableValue(context, 1);
    const fn = vi.fn((reader) => {
      a.read(reader);
    });

    const sub = new Autorun(context, fn);
    expect(a._children.isEmpty()).toBe(false);

    a.set(8);
    expect(fn).toHaveBeenCalledTimes(2);

    sub.dispose();
    expect(a._children.isEmpty()).toBe(true);

    a.set(2);
    a.set(3);
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it('[E4] does not re-run when a parent or computed parent produces an equal value', () => {
    const context = new IncrementalContext();
    const a = new WritableValue(context, 1.2);
    const floored = new ComputedValue(context, (reader) => Math.floor(a.read(reader)));
    const effect = vi.fn((reader) => {
      floored.read(reader);
    });
    const sub = new Autorun(context, effect);

    expect(effect).toHaveBeenCalledTimes(1);

    a.set(1.2);
    expect(effect).toHaveBeenCalledTimes(1);

    a.set(1.5);
    expect(effect).toHaveBeenCalledTimes(1);

    a.set(2.3);
    expect(effect).toHaveBeenCalledTimes(2);
    sub.dispose();
  });

  it('[E5] reads incremental diffs via value.readDiff(reader) without exposing raw epochs', () => {
    const context = new IncrementalContext();
    const a = new WritableValue<number, number>(context, 1, {
      historyLength: 5,
      computeDiff: (prev, next) => next - prev,
    });

    const collected: Array<number[] | RESET_VALUE> = [];
    const argCounts: number[] = [];
    const sub = new Autorun(context, function onCountDiff(reader) {
      argCounts.push(arguments.length);
      collected.push(a.readDiff(reader));
    });

    expect(sub.getName()).toBe('onCountDiff');
    expect(argCounts).toEqual([1]);
    expect(collected).toEqual([RESET_VALUE]);

    a.set(3);
    expect(collected).toEqual([RESET_VALUE, [2]]);

    a.set(6);
    expect(collected).toEqual([RESET_VALUE, [2], [3]]);

    sub.dispose();
  });
});

describe('Reaction start/stop controller (E2, E3, E9)', () => {
  it('[E2] starts, stops, and only re-runs on start() if a parent changed or force is true', () => {
    const context = new IncrementalContext();
    const a = new WritableValue(context, 1);
    const fn = vi.fn((reader) => {
      a.read(reader);
    });

    const r = new Reaction(context, fn);
    expect(r.getContext()).toBe(context);
    expect(r.isActivelyListening()).toBe(false);

    r.start();
    expect(r.isActivelyListening()).toBe(true);
    expect(fn).toHaveBeenCalledTimes(1);

    r.stop();
    expect(r.isActivelyListening()).toBe(false);

    r.start();
    expect(r.isActivelyListening()).toBe(true);
    expect(fn).toHaveBeenCalledTimes(1);

    r.stop();
    a.set(2);
    r.start();
    expect(fn).toHaveBeenCalledTimes(2);

    r.stop();
    r.start({ force: true });
    expect(fn).toHaveBeenCalledTimes(3);
    r.dispose();
  });

  it('[E3] runs once per transaction even when several parents changed', () => {
    const context = new IncrementalContext();
    const atomA = new WritableValue(context, 1);
    const atomB = new WritableValue(context, 1);
    const fn = vi.fn((reader) => {
      atomA.read(reader);
      atomB.read(reader);
    });

    const r = new Reaction(context, fn);
    r.start();
    expect(fn).toHaveBeenCalledTimes(1);

    const tx = context.beginTransaction();
    try {
      atomA.set(2);
      atomB.set(2);
      tx.commit();
    } finally {
      tx.dispose();
    }

    expect(fn).toHaveBeenCalledTimes(2);
    r.dispose();
  });

  it('[E9] _maybeScheduleEffect is a no-op when stopped or when parents have not changed', () => {
    const context = new IncrementalContext();
    const a = new WritableValue(context, 1);
    const fn = vi.fn((reader) => {
      a.read(reader);
    });
    const r = new Reaction(context, fn);

    r._maybeScheduleEffect();
    expect(fn).not.toHaveBeenCalled();

    r.start();
    expect(fn).toHaveBeenCalledTimes(1);

    context._advanceEpoch();
    r._maybeScheduleEffect();
    expect(fn).toHaveBeenCalledTimes(1);
    r.dispose();
  });

  it('[E2] start() inside a reaction phase runs the reaction if a computed parent changed while stopped', () => {
    const context = new IncrementalContext();
    const a = new WritableValue(context, 1, { name: 'a' });
    const c = new ComputedValue(context, (reader) => a.read(reader) * 2, { name: 'c' });
    const seen: number[] = [];
    const r = new Reaction(context, (reader) => {
      seen.push(c.read(reader));
    });

    r.start();
    expect(seen).toEqual([2]);
    r.stop();

    a.set(5);

    const trigger = new WritableValue(context, 0, { name: 'trigger' });
    const outer = new Autorun(context, (reader) => {
      if (trigger.read(reader) === 1) {
        r.start();
      }
    });
    trigger.set(1);

    expect(seen).toEqual([2, 10]);
    expect(c.read(undefined)).toBe(10);

    outer.dispose();
    r.dispose();
  });

  it('[E2][E9] a reaction that captured no parents does not re-run on start() after unrelated changes', () => {
    const context = new IncrementalContext();
    const unrelated = new WritableValue(context, 0);
    const fn = vi.fn();
    const r = new Reaction(context, fn);

    r.start();
    expect(fn).toHaveBeenCalledTimes(1);

    r.stop();
    unrelated.set(1);
    r.start();
    expect(fn).toHaveBeenCalledTimes(1);

    r.start({ force: true });
    expect(fn).toHaveBeenCalledTimes(2);
    r.dispose();
  });
});

describe('custom IScheduler, EventScheduler, and attach/detach (E6, E7, E8)', () => {
  it('[E6][E7] EventScheduler decouples scheduling from execution via @llvkagami/event and skips detached runs', () => {
    const context = new IncrementalContext();
    const a = new WritableValue(context, 1);
    const tick = new Emitter<void>();
    const scheduler = new EventScheduler(tick.event);
    let runs = 0;

    const r = new Reaction(
      context,
      (reader) => {
        a.read(reader);
        runs++;
      },
      { scheduler }
    );
    r.start();

    expect(r.getScheduleCount()).toBe(1);
    expect(runs).toBe(0);

    tick.fire();
    expect(runs).toBe(1);

    // Coalesces multiple mutations before tick fires into a single frame execution.
    a.set(2);
    a.set(3);
    expect(runs).toBe(1);

    tick.fire();
    expect(runs).toBe(2);

    // Detaching before tick fires makes the deferred callback a no-op [E7].
    a.set(4);
    r.stop();
    tick.fire();
    expect(runs).toBe(2);

    r.dispose();
    scheduler.dispose();
    tick.dispose();
  });

  it('[E6] getScheduleCount() counts scheduling events even if never executed', () => {
    const context = new IncrementalContext();
    const a = new WritableValue(context, 1);
    let numReactions = 0;
    const noopScheduler: IScheduler = {
      schedule: () => {},
    };

    const r = new Reaction(
      context,
      (reader) => {
        a.read(reader);
        numReactions++;
      },
      { scheduler: noopScheduler }
    );

    r.attach();
    r.execute();
    expect(r.getScheduleCount()).toBe(0);
    expect(numReactions).toBe(1);

    a.set(2);
    expect(r.getScheduleCount()).toBe(1);
    expect(numReactions).toBe(1);

    a.set(3);
    expect(r.getScheduleCount()).toBe(2);
    expect(numReactions).toBe(1);

    r.dispose();
  });

  it('[E8] attach() refreshes stale computed parents before re-attaching', () => {
    const context = new IncrementalContext();
    const a = new WritableValue(context, 1, { name: 'a' });
    const c = new ComputedValue(context, (reader) => a.read(reader) * 2, { name: 'c' });
    const seen: number[] = [];
    const r = new Reaction(context, (reader) => {
      seen.push(c.read(reader));
    });

    r.attach();
    r.execute();
    r.detach();
    a.set(5);

    const trigger = new WritableValue(context, 0);
    const outer = new Autorun(context, (reader) => {
      if (trigger.read(reader) === 1) {
        r.attach();
        r._maybeScheduleEffect();
      }
    });
    trigger.set(1);

    expect(seen).toEqual([2, 10]);
    outer.dispose();
    r.dispose();
  });

  it('manages per-run getStore(), getDelayedStore(), external DisposableStore registration, and synchronous disposeReaction()', () => {
    const context = new IncrementalContext();
    const a = new WritableValue(context, 1);
    const events: string[] = [];
    const ownerStore = new DisposableStore();

    ownerStore.add(
      new Autorun(context, (reader) => {
        const current = a.read(reader);
        events.push(`run:${current}`);
        reader.getStore().add(toDisposable(() => events.push(`store-dispose:${current}`)));
        reader
          .getDelayedStore()
          .add(toDisposable(() => events.push(`delayed-dispose:${current}`)));
      })
    );

    expect(events).toEqual(['run:1']);

    a.set(2);
    expect(events).toEqual(['run:1', 'store-dispose:1', 'run:2', 'delayed-dispose:1']);

    ownerStore.dispose();
    expect(events).toEqual([
      'run:1',
      'store-dispose:1',
      'run:2',
      'delayed-dispose:1',
      'store-dispose:2',
      'delayed-dispose:2',
    ]);

    // Synchronous self-disposal on initial run cleans up stores and detaches immediately.
    const b = new WritableValue<number, number>(context, 10, {
      historyLength: 4,
      computeDiff: (prev, next) => next - prev,
    });
    let selfDisposedRuns = 0;
    let innerStoreDisposed = false;
    const selfSub = new Autorun(context, (reader) => {
      selfDisposedRuns++;
      b.read(reader);
      reader.getStore().add(
        toDisposable(() => {
          innerStoreDisposed = true;
        })
      );
      reader.disposeReaction();
      expect(b.read(reader)).toBe(10);
      expect(b.readDiff(reader)).toBe(RESET_VALUE);
      expect(reader.hasChanged(b)).toBe(true);
    });

    expect(selfSub.isDisposed()).toBe(true);
    expect(innerStoreDisposed).toBe(true);
    expect(b._children.isEmpty()).toBe(true);
    b.set(20);
    expect(selfDisposedRuns).toBe(1);
  });
});
