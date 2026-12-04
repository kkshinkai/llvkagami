import { describe, expect, it, vi } from 'vitest';
import {
  ComputedValue,
  Reaction,
  Transaction,
  WritableValue,
  type IReader,
} from '../src/index.js';

describe('change propagation (P)', () => {
  it('[P1] runs reactions synchronously before set returns', () => {
    const a = new WritableValue(1);
    let observed = 0;

    const sub = Reaction.autorun((reader) => {
      observed = a.read(reader);
    });

    a.set(2);
    expect(observed).toBe(2);
    sub.dispose();
  });

  it('[P2] reaches reactions through chains of ComputedValues only along listening edges', () => {
    const a = new WritableValue(1);
    const double = vi.fn((reader: IReader) => a.read(reader) * 2);
    const c1 = new ComputedValue(double);
    const c2 = new ComputedValue((reader) => c1.read(reader) + 1);

    let last = 0;
    const sub = Reaction.autorun((reader) => {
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
    const a = new WritableValue(1);
    const left = new ComputedValue((reader) => a.read(reader) + 1);
    const right = new ComputedValue((reader) => a.read(reader) * 2);

    const effect = vi.fn((reader: IReader) => {
      left.read(reader);
      right.read(reader);
    });
    const sub = Reaction.autorun(effect);

    expect(effect).toHaveBeenCalledTimes(1);

    a.set(2);
    expect(effect).toHaveBeenCalledTimes(2);
    sub.dispose();
  });
});

describe('setting values during the reaction phase (P4, P5, P6, P7)', () => {
  it('[P4] allows reactions to set WritableValues', () => {
    const a = new WritableValue(0);
    const b = new WritableValue(0);

    const sub = Reaction.autorun((reader) => {
      b.set(a.read(reader) + 1);
    });

    expect(a.get()).toBe(0);
    expect(b.get()).toBe(1);
    sub.dispose();
  });

  it('[P5][P8] throws if a reaction enters an infinite update loop', () => {
    expect(() => {
      const a = new WritableValue(0);
      Reaction.autorun((reader) => {
        a.set(a.read(reader) + 1);
      });
    }).toThrow('Reaction update depth limit exceeded');

    const b = new WritableValue(1);
    const r = new Reaction((reader) => {
      if (b.read(reader) < Number.POSITIVE_INFINITY) {
        b.update((val) => val + 1);
      }
    });
    expect(() => r.start()).toThrow('Reaction update depth limit exceeded');
  });

  it('[P4][P6] converges across transactions opened inside reactions', () => {
    const a = new WritableValue(0);

    const sub = Reaction.autorun((reader) => {
      const scope = Transaction.joinOrBegin();
      try {
        if (a.read(reader) < 10) {
          a.set(a.read(reader) + 1);
        }
        scope.commit();
      } finally {
        scope.dispose();
      }
    });

    expect(a.get()).toBe(10);
    sub.dispose();
  });

  it('[P7] keeps ComputedValues fresh when read after writes inside a reaction', () => {
    const a = new WritableValue(0);
    const b = new WritableValue(0);
    const c = new ComputedValue((reader) => b.read(reader) * 2);

    let cValue = 0;
    const sub1 = Reaction.autorun((reader) => {
      b.set(a.read(reader) + 1);
      cValue = c.read(reader);
    });

    expect(a.get()).toBe(0);
    expect(b.get()).toBe(1);
    expect(cValue).toBe(2);

    const tx = Transaction.joinOrBegin();
    try {
      a.set(1);
      tx.commit();
    } finally {
      tx.dispose();
    }
    expect(cValue).toBe(4);
    sub1.dispose();

    const x = new WritableValue(0);
    const y = new WritableValue(1);
    const z = new WritableValue(0);
    const d = new ComputedValue((reader) => x.read(reader) * 2);

    let dValue = 0;
    const sub2 = Reaction.autorun((reader) => {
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
    const a = new WritableValue(0);
    const b = new WritableValue(0);
    const c = new WritableValue(0);

    const aChanged = vi.fn();
    const bChanged = vi.fn();
    const cChanged = vi.fn();

    const subA = Reaction.autorun((reader) => {
      a.read(reader);
      aChanged();
    });

    const subB = Reaction.autorun((reader) => {
      const tx = new Transaction();
      try {
        a.set(b.read(reader) + 1);
        tx.commit();
      } finally {
        tx.dispose();
      }
      bChanged();
    });

    const subC = Reaction.autorun((reader) => {
      const tx = new Transaction();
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
    expect(a.get()).toBe(2);

    cChanged.mockImplementationOnce(() => {
      expect(b.get()).toBe(2);
      expect(a.get()).toBe(2);
    });

    c.set(1);
    expect(a.get()).toBe(3);
    expect(cChanged).toHaveBeenCalledTimes(2);

    subA.dispose();
    subB.dispose();
    subC.dispose();
  });

  it('[P6][T2][P7] actively-listening and incremental ComputedValues read inside a transaction during a reaction see in-transaction values', () => {
    const log = new WritableValue<number[], number[]>([], {
      name: 'log',
      historyLength: 10,
      computeDiff: (prev, next) => next.slice(prev.length),
    });
    const sum = new ComputedValue<number>((reader, prev, lastComputedEpoch) => {
      if (ComputedValue.isUninitialized(prev)) {
        return log.read(reader).reduce((acc, n) => acc + n, 0);
      }
      const diffs = log.readDiffSince(reader, lastComputedEpoch);
      if (typeof diffs === 'symbol') {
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

    const listener = Reaction.autorun((reader) => {
      sum.read(reader);
    });

    const trigger = new WritableValue(0);
    const seen: number[] = [];
    let done = false;
    const driver = Reaction.autorun((reader) => {
      if (trigger.read(reader) === 0 || done) {
        return;
      }
      done = true;
      const scope = Transaction.joinOrBegin();
      try {
        log.update((items) => [...items, 10]);
        seen.push(sum.get());
        scope.commit();
      } finally {
        scope.dispose();
      }
    });

    trigger.set(1);
    expect(seen).toEqual([10]);

    log.update((items) => [...items, 5]);
    expect(sum.get()).toBe(15);

    driver.dispose();
    listener.dispose();
  });

  it('[C2][E6] a ComputedValue traversed for a deferred reaction is not served stale to a subsequent reaction', () => {
    const a = new WritableValue(0);
    const b = new WritableValue(0);
    const c = new ComputedValue((reader) => a.read(reader));
    const deferred: Array<() => void> = [];

    const r = new Reaction(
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

    const tx = new Transaction();
    try {
      b.set(1);
      a.set(1);
      tx.commit();
    } finally {
      tx.dispose();
    }

    const z = new WritableValue(0);
    const seen: number[] = [];
    const sub = Reaction.autorun((reader) => {
      if (z.read(reader) > 0) {
        seen.push(c.read(reader));
      }
    });
    z.set(1);

    expect(seen).toEqual([1]);
    expect(c.get()).toBe(1);

    deferred.forEach((execute) => execute());
    expect(c.get()).toBe(1);

    sub.dispose();
    r.dispose();
  });
});

describe('reactions that set values outside the reaction phase (P8)', () => {
  it.each([
    [
      'Reaction.autorun',
      (fn: (reader: IReader) => void) => Reaction.autorun(fn),
    ],
    [
      'Reaction.start',
      (fn: (reader: IReader) => void) => {
        const r = new Reaction(fn);
        r.start();
        return r;
      },
    ],
    [
      'Reaction.execute',
      (fn: (reader: IReader) => void) => {
        const r = new Reaction(fn);
        r.attach();
        r.execute();
        return r;
      },
    ],
  ])(
    '[P8] a first run via %s that sets one of its own parents re-runs sequentially instead of nesting',
    (_, start) => {
      const initialized = new WritableValue(false, { name: 'initialized' });
      const b = new WritableValue(0, { name: 'b' });
      const log: string[] = [];

      const handle = start((reader) => {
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
    const a = new WritableValue(0);
    let readsA = true;
    let runs = 0;

    const r1 = new Reaction((reader) => {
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
    const b = new WritableValue(0);
    let detachRuns = 0;
    const r2 = new Reaction((reader) => {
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
    const c = new WritableValue(0);
    let throwRuns = 0;
    const r3 = new Reaction((reader) => {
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
