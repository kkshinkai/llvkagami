import { describe, expect, it } from 'vitest';
import {
  Autorun,
  ComputedValue,
  IncrementalContext,
  WritableValue,
} from '../src/index.js';

describe('IncrementalContext transactions (T1–T10, EP6)', () => {
  it('[T2][T3][T4][T6] batches changes, defers reactions, and rolls back on abort()', () => {
    const context = new IncrementalContext();
    const firstName = new WritableValue(context, 'John');
    const lastName = new WritableValue(context, 'Doe');

    let numTimesComputed = 0;
    const fullName = new ComputedValue(context, (reader) => {
      numTimesComputed++;
      return `${firstName.read(reader)} ${lastName.read(reader)}`;
    });

    let numTimesReacted = 0;
    let observedName = '';
    const sub = new Autorun(context, (reader) => {
      observedName = fullName.read(reader);
      numTimesReacted++;
    });

    expect(numTimesReacted).toBe(1);
    expect(numTimesComputed).toBe(1);
    expect(observedName).toBe('John Doe');

    const tx = context.beginTransaction();
    try {
      expect(tx.getContext()).toBe(context);
      expect(context.isInTransaction()).toBe(true);
      expect(tx.isActive()).toBe(true);

      firstName.set('Wilbur');
      expect(numTimesComputed).toBe(1);
      expect(numTimesReacted).toBe(1);
      expect(observedName).toBe('John Doe');

      lastName.set('Jones');
      expect(fullName.read(undefined)).toBe('Wilbur Jones');
      expect(numTimesComputed).toBe(2);
      expect(numTimesReacted).toBe(1);
      expect(observedName).toBe('John Doe');

      tx.abort();
      expect(tx.isActive()).toBe(false);
    } finally {
      tx.dispose();
    }

    expect(context.isInTransaction()).toBe(false);
    expect(numTimesComputed).toBe(3);
    expect(numTimesReacted).toBe(2);
    expect(fullName.read(undefined)).toBe('John Doe');
    expect(observedName).toBe('John Doe');
    sub.dispose();
  });

  it('[EP6] advances the context revision when aborted even if nothing was written', () => {
    const context = new IncrementalContext();
    const startRev = context.getRevision();
    const tx = context.beginTransaction();
    try {
      tx.abort();
    } finally {
      tx.dispose();
    }
    expect(context.getRevision().compareTo(startRev)).toBe(1);
  });

  it('[T5] dispose() automatically aborts when an exception skips commit() or on early return', () => {
    const context = new IncrementalContext();
    const a = new WritableValue(context, 'a');

    expect(() => {
      const tx = context.beginTransaction();
      try {
        a.set('b');
        throw new Error('blah');
      } finally {
        tx.dispose();
      }
    }).toThrow('blah');

    expect(a.read(undefined)).toBe('a');

    const runEarlyReturn = (): string => {
      const tx = context.beginTransaction();
      try {
        a.set('c');
        return 'early';
      } finally {
        tx.dispose();
      }
    };

    expect(runEarlyReturn()).toBe('early');
    expect(a.read(undefined)).toBe('a');
  });

  it('[T7] nested transactions roll back independently and fold committed baselines into parent', () => {
    const context = new IncrementalContext();
    const atomA = new WritableValue(context, 0);
    const atomB = new WritableValue(context, 0);

    const outer = context.beginTransaction();
    try {
      atomA.set(1);
      atomB.set(-1);

      const middle = context.beginTransaction();
      try {
        atomA.set(2);
        atomB.set(-2);

        const inner = context.beginTransaction();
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

    expect(atomA.read(undefined)).toBe(1);
    expect(atomB.read(undefined)).toBe(-1);

    const outer2 = context.beginTransaction();
    try {
      const inner2 = context.beginTransaction();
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

    expect(atomA.read(undefined)).toBe(1);
  });

  it('[T7] an outer rollback undoes an inner transaction committed during the reaction phase', () => {
    const context = new IncrementalContext();
    const trigger = new WritableValue(context, 0);
    const a = new WritableValue(context, 'a');
    const b = new WritableValue(context, 'b');

    const sub = new Autorun(context, (reader) => {
      if (trigger.read(reader) === 0) {
        return;
      }
      const outer = context.beginTransaction();
      try {
        b.set('B');
        const inner = context.beginTransaction();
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
    expect(a.read(undefined)).toBe('a');
    expect(b.read(undefined)).toBe('b');
    sub.dispose();
  });

  it('[T1][T8] joinOrBeginTransaction() joins an active transaction with a shared zero-allocation scope', () => {
    const context = new IncrementalContext();
    const a = new WritableValue(context, 'a');

    const outer = context.joinOrBeginTransaction();
    try {
      const joined1 = context.joinOrBeginTransaction();
      const joined2 = context.joinOrBeginTransaction();
      expect(joined1).toBe(joined2);
      joined1.commit();
      joined1.dispose();

      a.set('b');
      try {
        const joined3 = context.joinOrBeginTransaction();
        try {
          a.set('c');
          throw new Error('inner');
        } finally {
          joined3.dispose();
        }
      } catch (err: any) {
        expect(err.message).toBe('inner');
      }
      expect(a.read(undefined)).toBe('c');
      outer.commit();
    } finally {
      outer.dispose();
    }

    expect(a.read(undefined)).toBe('c');
  });

  it('[T10] throws Transaction boundaries overlap if an outer transaction settles before an inner one', () => {
    const context = new IncrementalContext();
    const outer = context.beginTransaction();
    const inner = context.beginTransaction();

    expect(() => outer.commit()).toThrow('Transaction boundaries overlap');
    inner.dispose();
    outer.dispose();
    expect(context.isInTransaction()).toBe(false);
  });

  it('rejects settling an already settled Transaction twice', () => {
    const context = new IncrementalContext();
    const tx = context.beginTransaction();
    tx.commit();
    expect(() => tx.commit()).toThrow('Transaction has already settled');
    expect(() => tx.abort()).toThrow('Transaction has already settled');
    tx.dispose();
  });
});
