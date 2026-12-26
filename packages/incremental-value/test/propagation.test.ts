import { describe, expect, it, vi } from 'vitest';
import {
  Autorun,
  ComputedValue,
  IncrementalContext,
  Reaction,
  RESET_VALUE,
  WritableValue,
  type IReader,
} from '../src/index.js';

describe('change propagation (P)', () => {
  it('[P1] runs reactions synchronously before set returns', () => {
    const context = new IncrementalContext();
    const a = new WritableValue(context, 1);
    let observed = 0;

    const sub = new Autorun(context, (reader) => {
      observed = a.read(reader);
    });

    a.set(2);
    expect(observed).toBe(2);
    sub.dispose();
  });

  it('[P2] reaches reactions through chains of ComputedValues only along listening edges', () => {
    const context = new IncrementalContext();
    const a = new WritableValue(context, 1);
    const double = vi.fn((reader: IReader) => a.read(reader) * 2);
    const c1 = new ComputedValue(context, double);
    const c2 = new ComputedValue(context, (reader) => c1.read(reader) + 1);

    let last = 0;
    const sub = new Autorun(context, (reader) => {
      last = c2.read(reader);
    });

    expect(last).toBe(3);

    a.set(2);
    expect(last).toBe(5);

    sub.dispose();

    a.set(3);
    expect(last).toBe(5);
    expect(double).toHaveBeenCalledTimes(2);
  });

  it('[P3] runs a reaction once per change in a diamond-shaped graph', () => {
    const context = new IncrementalContext();
    const a = new WritableValue(context, 1);
    const left = new ComputedValue(context, (reader) => a.read(reader) + 1);
    const right = new ComputedValue(context, (reader) => a.read(reader) * 2);

    const effect = vi.fn((reader: IReader) => {
      left.read(reader);
      right.read(reader);
    });
    const sub = new Autorun(context, effect);

    expect(effect).toHaveBeenCalledTimes(1);

    a.set(2);
    expect(effect).toHaveBeenCalledTimes(2);
    sub.dispose();
  });
});

describe('setting values during the reaction phase (P3, P4, P5, P6, P7)', () => {
  it('[P3][P4][P6] schedules a deferred listener once across multiple writes in one pass', () => {
    const context = new IncrementalContext();
    const trigger = new WritableValue(context, 0, { name: 'trigger' });
    const a = new WritableValue(context, 0, { name: 'a' });
    const b = new WritableValue(context, 0, { name: 'b' });
    const pending: Array<() => void> = [];
    const seen: number[] = [];

    const readerSub = new Autorun(
      context,
      (reader) => {
        seen.push(a.read(reader) + b.read(reader));
      },
      {
        name: 'reader',
        scheduler: {
          schedule: (execute) => pending.push(execute),
        },
      }
    );
    pending.pop()!();

    const writerSub = new Autorun(
      context,
      (reader) => {
        const value = trigger.read(reader);
        a.set(value);
        const tx = context.beginTransaction();
        try {
          b.set(value);
          tx.commit();
        } finally {
          tx.dispose();
        }
      },
      { name: 'writer' }
    );

    trigger.set(1);
    expect(pending).toHaveLength(1);
    pending.pop()!();
    expect(seen).toEqual([0, 2]);

    writerSub.dispose();
    readerSub.dispose();
  });

  it('[P4] allows reactions to set WritableValues', () => {
    const context = new IncrementalContext();
    const a = new WritableValue(context, 0);
    const b = new WritableValue(context, 0);

    const sub = new Autorun(context, (reader) => {
      b.set(a.read(reader) + 1);
    });

    expect(a.read(undefined)).toBe(0);
    expect(b.read(undefined)).toBe(1);
    sub.dispose();
  });

  it('[P5][P8] throws if a reaction enters an infinite update loop', () => {
    expect(() => {
      const context = new IncrementalContext();
      const a = new WritableValue(context, 0);
      new Autorun(context, (reader) => {
        a.set(a.read(reader) + 1);
      });
    }).toThrow('Reaction update depth limit exceeded');

    const context2 = new IncrementalContext();
    const b = new WritableValue(context2, 1);
    const r = new Reaction(context2, (reader) => {
      if (b.read(reader) < Number.POSITIVE_INFINITY) {
        b.update((val) => val + 1);
      }
    });
    expect(() => r.start()).toThrow('Reaction update depth limit exceeded');
  });

  it('[P4][P6] converges across transactions opened inside reactions', () => {
    const context = new IncrementalContext();
    const a = new WritableValue(context, 0);

    const sub = new Autorun(context, (reader) => {
      const scope = context.joinOrBeginTransaction();
      try {
        if (a.read(reader) < 10) {
          a.set(a.read(reader) + 1);
        }
        scope.commit();
      } finally {
        scope.dispose();
      }
    });

    expect(a.read(undefined)).toBe(10);
    sub.dispose();
  });

  it('[P7] keeps ComputedValues fresh when read after writes inside a reaction', () => {
    const context = new IncrementalContext();
    const a = new WritableValue(context, 0);
    const b = new WritableValue(context, 0);
    const c = new ComputedValue(context, (reader) => b.read(reader) * 2);

    let cValue = 0;
    const sub1 = new Autorun(context, (reader) => {
      b.set(a.read(reader) + 1);
      cValue = c.read(reader);
    });

    expect(a.read(undefined)).toBe(0);
    expect(b.read(undefined)).toBe(1);
    expect(cValue).toBe(2);

    const tx = context.joinOrBeginTransaction();
    try {
      a.set(1);
      tx.commit();
    } finally {
      tx.dispose();
    }
    expect(cValue).toBe(4);
    sub1.dispose();

    const x = new WritableValue(context, 0);
    const y = new WritableValue(context, 1);
    const z = new WritableValue(context, 0);
    const d = new ComputedValue(context, (reader) => x.read(reader) * 2);

    let dValue = 0;
    const sub2 = new Autorun(context, (reader) => {
      x.set(y.read(reader));
      z.set(x.read(reader));
      dValue = d.read(reader);
    });

    expect(dValue).toBe(2);
    y.set(2);
    expect(dValue).toBe(4);
    sub2.dispose();
  });

  it('[P6] supports nested and aborted transactions during a reaction and defers chained effects', () => {
    const context = new IncrementalContext();
    const a = new WritableValue(context, 0);
    const b = new WritableValue(context, 0);
    const c = new WritableValue(context, 0);

    const aChanged = vi.fn();
    const bChanged = vi.fn();
    const cChanged = vi.fn();

    const subA = new Autorun(context, (reader) => {
      a.read(reader);
      aChanged();
    });

    const subB = new Autorun(context, (reader) => {
      const tx = context.beginTransaction();
      try {
        a.set(b.read(reader) + 1);
        tx.commit();
      } finally {
        tx.dispose();
      }
      bChanged();
    });

    const subC = new Autorun(context, (reader) => {
      const tx = context.beginTransaction();
      try {
        b.set(c.read(reader) + 1);
        tx.commit();
      } finally {
        tx.dispose();
      }
      cChanged();
    });

    expect(aChanged).toHaveBeenCalledTimes(3);
    expect(bChanged).toHaveBeenCalledTimes(2);
    expect(cChanged).toHaveBeenCalledTimes(1);
    expect(a.read(undefined)).toBe(2);

    cChanged.mockImplementationOnce(() => {
      expect(b.read(undefined)).toBe(2);
      expect(a.read(undefined)).toBe(2);
    });

    c.set(1);
    expect(a.read(undefined)).toBe(3);
    expect(cChanged).toHaveBeenCalledTimes(2);

    subA.dispose();
    subB.dispose();
    subC.dispose();
  });

  it('[P6][T2][P7] actively-listening and incremental ComputedValues read inside a transaction during a reaction see in-transaction values', () => {
    const context = new IncrementalContext();
    const log = new WritableValue<number[], number[]>(context, [], {
      name: 'log',
      historyLength: 10,
      computeDiff: (prev, next) => next.slice(prev.length),
    });
    const sum = new ComputedValue<number>(context, (reader, prev) => {
      if (ComputedValue.isUninitialized(prev)) {
        return log.read(reader).reduce((acc, n) => acc + n, 0);
      }
      const diffs = log.readDiff(reader);
      if (diffs === RESET_VALUE) {
        return log.read(reader).reduce((acc, n) => acc + n, 0);
      }
      let total = prev;
      for (const patch of diffs) {
        for (const n of patch) {
          total += n;
        }
      }
      return total;
    });

    const listener = new Autorun(context, (reader) => {
      sum.read(reader);
    });

    const trigger = new WritableValue(context, 0);
    const seen: number[] = [];
    let done = false;
    const driver = new Autorun(context, (reader) => {
      if (trigger.read(reader) === 0 || done) {
        return;
      }
      done = true;
      const scope = context.joinOrBeginTransaction();
      try {
        log.update((items) => [...items, 10]);
        seen.push(sum.read(undefined));
        scope.commit();
      } finally {
        scope.dispose();
      }
    });

    trigger.set(1);
    expect(seen).toEqual([10]);

    log.update((items) => [...items, 5]);
    expect(sum.read(undefined)).toBe(15);

    driver.dispose();
    listener.dispose();
  });

  it('[C2][E6] a ComputedValue traversed for a deferred reaction is not served stale to a subsequent reaction', () => {
    const context = new IncrementalContext();
    const a = new WritableValue(context, 0);
    const b = new WritableValue(context, 0);
    const c = new ComputedValue(context, (reader) => a.read(reader));
    const deferred: Array<() => void> = [];

    const r = new Reaction(
      context,
      (reader) => {
        b.read(reader);
        c.read(reader);
      },
      {
        scheduler: {
          schedule: (execute) => deferred.push(execute),
        },
      }
    );
    r.attach();
    r.execute();

    const tx = context.beginTransaction();
    try {
      b.set(1);
      a.set(1);
      tx.commit();
    } finally {
      tx.dispose();
    }

    const z = new WritableValue(context, 0);
    const seen: number[] = [];
    const sub = new Autorun(context, (reader) => {
      if (z.read(reader) > 0) {
        seen.push(c.read(reader));
      }
    });
    z.set(1);

    expect(seen).toEqual([1]);
    expect(c.read(undefined)).toBe(1);

    deferred.forEach((execute) => execute());
    expect(c.read(undefined)).toBe(1);

    sub.dispose();
    r.dispose();
  });
});

describe('reactions that set values outside the reaction phase (P8)', () => {
  it.each([
    [
      'new Autorun',
      (ctx: IncrementalContext, fn: (reader: IReader) => void) => new Autorun(ctx, fn),
    ],
    [
      'Reaction.start',
      (ctx: IncrementalContext, fn: (reader: IReader) => void) => {
        const r = new Reaction(ctx, fn);
        r.start();
        return r;
      },
    ],
    [
      'Reaction.execute',
      (ctx: IncrementalContext, fn: (reader: IReader) => void) => {
        const r = new Reaction(ctx, fn);
        r.attach();
        r.execute();
        return r;
      },
    ],
  ])(
    '[P8] a first run via %s that sets one of its own parents re-runs sequentially instead of nesting',
    (_, start) => {
      const context = new IncrementalContext();
      const initialized = new WritableValue(context, false, { name: 'initialized' });
      const b = new WritableValue(context, 0, { name: 'b' });
      const log: string[] = [];

      const handle = start(context, (reader) => {
        log.push('start');
        if (!initialized.read(reader)) {
          initialized.set(true);
        }
        log.push(`b=${b.read(reader)}`);
        log.push('end');
      });

      expect(log).toEqual(['start', 'b=0', 'end', 'start', 'b=0', 'end']);

      b.set(1);
      expect(log.slice(6)).toEqual(['start', 'b=1', 'end']);
      handle.dispose();
    }
  );

  it('[P8][E4][E7] handles dropped parents, mid-run detach, and first-run throws without re-entering', () => {
    const context = new IncrementalContext();
    const a = new WritableValue(context, 0);
    let readsA = true;
    let runs = 0;

    const r1 = new Reaction(context, (reader) => {
      runs++;
      if (readsA) {
        a.read(reader);
      } else {
        a.set(1);
      }
    });
    r1.attach();
    r1.execute();

    readsA = false;
    r1.execute();
    expect(r1.getScheduleCount()).toBe(1);
    expect(runs).toBe(2);
    r1.dispose();

    // Mid-run detach skips extra run [E7]
    const b = new WritableValue(context, 0);
    let detachRuns = 0;
    const r2 = new Reaction(context, (reader) => {
      detachRuns++;
      b.set(b.read(reader) + 1);
      r2.detach();
    });
    r2.attach();
    r2.execute();
    expect(r2.getScheduleCount()).toBe(1);
    expect(detachRuns).toBe(1);
    r2.dispose();

    // First-run throw is not re-entered
    const c = new WritableValue(context, 0);
    let throwRuns = 0;
    const r3 = new Reaction(context, (reader) => {
      throwRuns++;
      c.set(c.read(reader) + 1);
      throw new Error('boom');
    });
    r3.attach();
    expect(() => r3.execute()).toThrow('boom');
    expect(r3.getScheduleCount()).toBe(1);
    expect(throwRuns).toBe(1);
    r3.dispose();
  });
});
