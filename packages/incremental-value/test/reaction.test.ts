import { Emitter } from '@llvkagami/event';
import { DisposableStore, toDisposable } from '@llvkagami/lifecycle';
import { describe, expect, it, vi } from 'vitest';
import {
  ComputedValue,
  EventScheduler,
  Reaction,
  RESET_VALUE,
  Transaction,
  WritableValue,
  type IScheduler,
} from '../src/index.js';
import { advanceGlobalEpoch } from '../src/transaction.js';

describe('Reaction.autorun (E1, E4, E5)', () => {
  it('[E1] runs immediately, re-runs on changes, and stops when disposed', () => {
    const a = new WritableValue(234);

    let val = 0;
    const sub = Reaction.autorun((reader) => {
      val = a.read(reader);
    });

    expect(val).toBe(234);

    a.set(939);
    expect(val).toBe(939);

    sub.dispose();

    a.set(2342);
    expect(val).toBe(939);
    expect(a.get()).toBe(2342);
  });

  it('[E1] detaches from its parents when disposed', () => {
    const a = new WritableValue(1);
    const fn = vi.fn((reader) => {
      a.read(reader);
    });

    const sub = Reaction.autorun(fn);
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
    const a = new WritableValue(1.2);
    const floored = new ComputedValue((reader) => Math.floor(a.read(reader)));
    const effect = vi.fn((reader) => {
      floored.read(reader);
    });
    const sub = Reaction.autorun(effect);

    expect(effect).toHaveBeenCalledTimes(1);

    a.set(1.2);
    expect(effect).toHaveBeenCalledTimes(1);

    a.set(1.5);
    expect(effect).toHaveBeenCalledTimes(1);

    a.set(2.3);
    expect(effect).toHaveBeenCalledTimes(2);
    sub.dispose();
  });

  it('[E5] passes lastReactedEpoch, enabling incremental reactions', () => {
    const a = new WritableValue<number, number>(1, {
      historyLength: 5,
      computeDiff: (prev, next) => next - prev,
    });

    const collected: Array<number[] | RESET_VALUE> = [];
    const sub = Reaction.autorun((reader, lastReactedEpoch) => {
      collected.push(a.readDiffSince(reader, lastReactedEpoch));
    });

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
    const a = new WritableValue(1);
    const fn = vi.fn((reader) => {
      a.read(reader);
    });

    const r = new Reaction(fn);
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
    const atomA = new WritableValue(1);
    const atomB = new WritableValue(1);
    const fn = vi.fn((reader) => {
      atomA.read(reader);
      atomB.read(reader);
    });

    const r = new Reaction(fn);
    r.start();
    expect(fn).toHaveBeenCalledTimes(1);

    const tx = new Transaction();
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
    const a = new WritableValue(1);
    const fn = vi.fn((reader) => {
      a.read(reader);
    });
    const r = new Reaction(fn);

    r._maybeScheduleEffect();
    expect(fn).not.toHaveBeenCalled();

    r.start();
    expect(fn).toHaveBeenCalledTimes(1);

    advanceGlobalEpoch();
    r._maybeScheduleEffect();
    expect(fn).toHaveBeenCalledTimes(1);
    r.dispose();
  });

  it('[E2] start() inside a reaction phase runs the reaction if a computed parent changed while stopped', () => {
    const a = new WritableValue(1, { name: 'a' });
    const c = new ComputedValue((reader) => a.read(reader) * 2, { name: 'c' });
    const seen: number[] = [];
    const r = new Reaction((reader) => {
      seen.push(c.read(reader));
    });

    r.start();
    expect(seen).toEqual([2]);
    r.stop();

    a.set(5);

    const trigger = new WritableValue(0, { name: 'trigger' });
    const outer = Reaction.autorun((reader) => {
      if (trigger.read(reader) === 1) {
        r.start();
      }
    });
    trigger.set(1);

    expect(seen).toEqual([2, 10]);
    expect(c.get()).toBe(10);

    outer.dispose();
    r.dispose();
  });

  it('[E2][E9] a reaction that captured no parents does not re-run on start() after unrelated changes', () => {
    const unrelated = new WritableValue(0);
    const fn = vi.fn();
    const r = new Reaction(fn);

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
    const a = new WritableValue(1);
    const tick = new Emitter<void>();
    const scheduler = new EventScheduler(tick.event);
    let runs = 0;

    const r = Reaction.autorun(
      (reader) => {
        a.read(reader);
        runs++;
      },
      { scheduler }
    );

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
    tick.dispose();
  });

  it('[E6] getScheduleCount() counts scheduling events and fires onDidSchedule even if never executed', () => {
    const a = new WritableValue(1);
    let numReactions = 0;
    let numScheduledEvents = 0;
    const noopScheduler: IScheduler = {
      schedule: () => {},
    };

    const r = new Reaction(
      (reader) => {
        a.read(reader);
        numReactions++;
      },
      { scheduler: noopScheduler }
    );
    r.onDidSchedule(() => {
      numScheduledEvents++;
    });

    r.attach();
    r.execute();
    expect(r.getScheduleCount()).toBe(0);
    expect(numScheduledEvents).toBe(0);
    expect(numReactions).toBe(1);

    a.set(2);
    expect(r.getScheduleCount()).toBe(1);
    expect(numScheduledEvents).toBe(1);
    expect(numReactions).toBe(1);

    a.set(3);
    expect(r.getScheduleCount()).toBe(2);
    expect(numScheduledEvents).toBe(2);
    expect(numReactions).toBe(1);

    r.dispose();
  });

  it('[E8] attach() refreshes stale computed parents before re-attaching', () => {
    const a = new WritableValue(1, { name: 'a' });
    const c = new ComputedValue((reader) => a.read(reader) * 2, { name: 'c' });
    const seen: number[] = [];
    const r = new Reaction((reader) => {
      seen.push(c.read(reader));
    });

    r.attach();
    r.execute();
    r.detach();
    a.set(5);

    const trigger = new WritableValue(0);
    const outer = Reaction.autorun((reader) => {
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

  it('manages per-run getStore(), getDelayedStore(), options.store, and synchronous disposeReaction()', () => {
    const a = new WritableValue(1);
    const events: string[] = [];
    const ownerStore = new DisposableStore();

    Reaction.autorun(
      (reader) => {
        const current = a.read(reader);
        events.push(`run:${current}`);
        reader.getStore().add(toDisposable(() => events.push(`store-dispose:${current}`)));
        reader
          .getDelayedStore()
          .add(toDisposable(() => events.push(`delayed-dispose:${current}`)));
      },
      { store: ownerStore }
    );

    expect(events).toEqual(['run:1']);

    a.set(2);
    // `store` from run 1 disposes BEFORE run 2; `delayedStore` from run 1 disposes AFTER run 2.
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
    const b = new WritableValue(10);
    let selfDisposedRuns = 0;
    let innerStoreDisposed = false;
    const selfSub = Reaction.autorun((reader) => {
      selfDisposedRuns++;
      b.read(reader);
      reader.getStore().add(
        toDisposable(() => {
          innerStoreDisposed = true;
        })
      );
      reader.disposeReaction();
      b.read(reader);
    });

    expect(selfSub.isDisposed()).toBe(true);
    expect(innerStoreDisposed).toBe(true);
    expect(b._children.isEmpty()).toBe(true);
    b.set(20);
    expect(selfDisposedRuns).toBe(1);
  });
});
