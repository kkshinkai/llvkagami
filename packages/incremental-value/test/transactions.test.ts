import { describe, expect, it, vi } from 'vitest';
import { ComputedValue, Reaction, Transaction, WritableValue } from '../src/index.js';

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe('Transaction synchronous semantics (T1–T10, EP6)', () => {
  it('[T2][T3][T4][T6] batches changes, defers reactions, and rolls back on abort()', () => {
    const firstName = new WritableValue('John');
    const lastName = new WritableValue('Doe');

    let numTimesComputed = 0;
    const fullName = new ComputedValue((reader) => {
      numTimesComputed++;
      return `${firstName.read(reader)} ${lastName.read(reader)}`;
    });

    let numTimesReacted = 0;
    let observedName = '';
    const sub = Reaction.autorun((reader) => {
      observedName = fullName.read(reader);
      numTimesReacted++;
    });

    expect(numTimesReacted).toBe(1);
    expect(numTimesComputed).toBe(1);
    expect(observedName).toBe('John Doe');

    const tx = new Transaction();
    try {
      expect(Transaction.isInTransaction()).toBe(true);
      expect(tx.isActive()).toBe(true);

      firstName.set('Wilbur');
      expect(numTimesComputed).toBe(1);
      expect(numTimesReacted).toBe(1);
      expect(observedName).toBe('John Doe');

      lastName.set('Jones');
      expect(fullName.get()).toBe('Wilbur Jones');
      expect(numTimesComputed).toBe(2);
      expect(numTimesReacted).toBe(1);
      expect(observedName).toBe('John Doe');

      tx.abort();
      expect(tx.isActive()).toBe(false);
    } finally {
      tx.dispose();
    }

    expect(Transaction.isInTransaction()).toBe(false);
    expect(numTimesComputed).toBe(3);
    expect(numTimesReacted).toBe(2);
    expect(fullName.get()).toBe('John Doe');
    expect(observedName).toBe('John Doe');
    sub.dispose();
  });

  it('[EP6] advances the global epoch when aborted even if nothing was written', () => {
    const startEpoch = Transaction.getCurrentEpoch();
    const tx = new Transaction();
    try {
      tx.abort();
    } finally {
      tx.dispose();
    }
    expect(Transaction.getCurrentEpoch()).toBeGreaterThan(startEpoch);
  });

  it('[T5] dispose() automatically aborts when an exception skips commit() or on early return', () => {
    const a = new WritableValue('a');

    expect(() => {
      const tx = new Transaction();
      try {
        a.set('b');
        throw new Error('blah');
      } finally {
        tx.dispose();
      }
    }).toThrow('blah');

    expect(a.get()).toBe('a');

    // Early return before `commit()` also aborts via `finally { tx.dispose(); }`
    const runEarlyReturn = (): string => {
      const tx = new Transaction();
      try {
        a.set('c');
        return 'early';
      } finally {
        tx.dispose();
      }
    };

    expect(runEarlyReturn()).toBe('early');
    expect(a.get()).toBe('a');
  });

  it('[T7] nested transactions roll back independently and fold committed baselines into parent', () => {
    const atomA = new WritableValue(0);
    const atomB = new WritableValue(0);

    // Outer commits, middle aborts (undoing committed inner)
    const outer = new Transaction();
    try {
      atomA.set(1);
      atomB.set(-1);

      const middle = new Transaction();
      try {
        atomA.set(2);
        atomB.set(-2);

        const inner = new Transaction();
        try {
          atomA.set(3);
          atomB.set(-3);
          inner.commit();
        } finally {
          inner.dispose();
        }

        middle.abort();
      } finally {
        middle.dispose();
      }

      outer.commit();
    } finally {
      outer.dispose();
    }

    expect(atomA.get()).toBe(1);
    expect(atomB.get()).toBe(-1);

    // Outer aborts after inner committed
    const outer2 = new Transaction();
    try {
      const inner2 = new Transaction();
      try {
        atomA.set(99);
        inner2.commit();
      } finally {
        inner2.dispose();
      }
      outer2.abort();
    } finally {
      outer2.dispose();
    }

    expect(atomA.get()).toBe(1);
  });

  it('[T7] an outer rollback undoes an inner transaction committed during the reaction phase', () => {
    const trigger = new WritableValue(0);
    const a = new WritableValue('a');
    const b = new WritableValue('b');

    const sub = Reaction.autorun((reader) => {
      if (trigger.read(reader) === 0) {
        return;
      }
      const outer = new Transaction();
      try {
        b.set('B');
        const inner = new Transaction();
        try {
          a.set('A');
          inner.commit();
        } finally {
          inner.dispose();
        }
        outer.abort();
      } finally {
        outer.dispose();
      }
    });

    trigger.set(1);
    expect(a.get()).toBe('a');
    expect(b.get()).toBe('b');
    sub.dispose();
  });

  it('[T1][T8] Transaction.joinOrBegin() joins an active transaction without nesting', () => {
    const a = new WritableValue('a');

    const outer = Transaction.joinOrBegin();
    try {
      a.set('b');
      try {
        const joined = Transaction.joinOrBegin();
        try {
          a.set('c');
          throw new Error('inner');
        } finally {
          joined.dispose();
        }
      } catch (err: any) {
        expect(err.message).toBe('inner');
      }
      expect(a.get()).toBe('c');
      outer.commit();
    } finally {
      outer.dispose();
    }

    expect(a.get()).toBe('c');
  });

  it('[T10] throws Transaction boundaries overlap if an outer transaction settles before an inner one', () => {
    const outer = new Transaction();
    const inner = new Transaction();

    expect(() => outer.commit()).toThrow('Transaction boundaries overlap');
    inner.dispose();
    outer.dispose();
    expect(Transaction.isInTransaction()).toBe(false);
  });
});

describe('Transaction.deferAsyncEffects (AT1–AT6)', () => {
  it('[AT1][AT6] defers reactions across awaits, keeps ComputedValues fresh, and returns result', async () => {
    const a = new WritableValue(0);
    const b = new WritableValue(0);
    const sum = new ComputedValue((reader) => a.read(reader) + b.read(reader));
    const effectCalls = vi.fn();

    const sub = Reaction.autorun((reader) => {
      a.read(reader);
      b.read(reader);
      effectCalls();
    });
    expect(effectCalls).toHaveBeenCalledTimes(1);

    const outcome = await Transaction.deferAsyncEffects(async () => {
      a.set(1);
      expect(sum.get()).toBe(1);
      expect(effectCalls).toHaveBeenCalledTimes(1);
      await delay(2);
      b.set(2);
      expect(sum.get()).toBe(3);
      expect(effectCalls).toHaveBeenCalledTimes(1);
      return 'done';
    });

    expect(outcome).toBe('done');
    expect(effectCalls).toHaveBeenCalledTimes(2);
    expect(sum.get()).toBe(3);
    sub.dispose();
  });

  it('[AT2] rejects if called during a synchronous transaction, while allowing sync transactions inside', async () => {
    const a = new WritableValue(0);
    let asyncPromise!: Promise<void>;

    const syncTx = new Transaction();
    try {
      asyncPromise = Transaction.deferAsyncEffects(async () => {
        a.set(2);
      });
      a.set(1);
      syncTx.commit();
    } finally {
      syncTx.dispose();
    }

    await expect(asyncPromise).rejects.toThrow(
      'deferAsyncEffects cannot be called during a sync transaction'
    );

    await Transaction.deferAsyncEffects(async () => {
      a.set(10);
      const inner = new Transaction();
      try {
        a.set(20);
        inner.commit();
      } finally {
        inner.dispose();
      }
      expect(a.get()).toBe(20);
    });
    expect(a.get()).toBe(20);
  });

  it('[AT3][AT4][T6] merges concurrent async transactions and rolls back atomically on error', async () => {
    const a = new WritableValue(1);
    const b = new WritableValue(1);
    const seen: string[] = [];
    const sub = Reaction.autorun((reader) => {
      seen.push(`${a.read(reader)},${b.read(reader)}`);
    });
    seen.length = 0;

    await expect(
      Transaction.deferAsyncEffects(async () => {
        a.set(2);
        await Transaction.deferAsyncEffects(async () => {
          b.set(2);
          await delay(2);
          throw new Error('boom');
        });
      })
    ).rejects.toThrow('boom');

    expect(a.get()).toBe(1);
    expect(b.get()).toBe(1);
    expect(seen).toEqual(['1,1']);
    sub.dispose();

    // Concurrent merged async transactions succeed together
    const x = new WritableValue(0);
    const y = new WritableValue(0);
    const [r1, r2] = await Promise.all([
      Transaction.deferAsyncEffects(async () => {
        x.set(1);
        await delay(5);
        return 'r1';
      }),
      Transaction.deferAsyncEffects(async () => {
        y.set(2);
        await delay(2);
        return 'r2';
      }),
    ]);

    expect([r1, r2]).toEqual(['r1', 'r2']);
    expect(x.get()).toBe(1);
    expect(y.get()).toBe(2);
  });

  it('[AT5] waits for an active reaction phase to finish before starting', async () => {
    const a = new WritableValue(0);
    const b = new WritableValue(0);
    let pendingAsync!: Promise<void>;

    const sub = Reaction.autorun((reader) => {
      const current = a.read(reader);
      pendingAsync = Transaction.deferAsyncEffects(async () => {
        await delay(1);
        b.set(current + 1);
      });
    });

    await pendingAsync;
    expect(b.get()).toBe(1);

    a.set(1);
    await pendingAsync;
    expect(b.get()).toBe(2);
    sub.dispose();
  });
});
