import { describe, expect, it } from 'vitest';
import { haveParentsChanged } from '../src/helpers.js';
import {
  Autorun,
  ComputedValue,
  IncrementalContext,
  Reaction,
  RESET_VALUE,
  WritableValue,
} from '../src/index.js';

describe('ComputedValue error handling (CE)', () => {
  it('[CE1] caches thrown values until a parent changes', () => {
    const context = new IncrementalContext();
    let numComputations = 0;
    const a = new WritableValue(context, 1);
    const b = new ComputedValue(context, (reader) => {
      numComputations++;
      if (a.read(reader) === 2) {
        throw new Error('test');
      }
      return a.read(reader);
    });

    expect(b.read(undefined)).toBe(1);
    expect(numComputations).toBe(1);

    a.set(2);

    expect(() => b.read(undefined)).toThrow('test');
    expect(numComputations).toBe(2);
    expect(() => b.read(undefined)).toThrow('test');
    expect(numComputations).toBe(2);
    expect(() => b.read(undefined)).toThrow('test');
    expect(numComputations).toBe(2);

    a.set(3);

    expect(b.read(undefined)).toBe(3);
    expect(b.read(undefined)).toBe(3);
  });

  it('[CE1] caches a throw from the very first computation too', () => {
    const context = new IncrementalContext();
    let numComputations = 0;
    const a = new WritableValue(context, 1);
    const b = new ComputedValue(context, (reader) => {
      numComputations++;
      if (a.read(reader) === 1) {
        throw new Error('test');
      }
      return a.read(reader);
    });

    expect(() => b.read(undefined)).toThrow('test');
    expect(() => b.read(undefined)).toThrow('test');
    expect(() => b.read(undefined)).toThrow('test');
    expect(numComputations).toBe(1);

    new WritableValue(context, 0).set(1);
    expect(() => b.read(undefined)).toThrow('test');
    expect(numComputations).toBe(1);

    a.set(2);
    expect(b.read(undefined)).toBe(2);
    expect(numComputations).toBe(2);
  });

  it('[CE2] entering the error state notifies reactions, but consecutive errors do not', () => {
    const context = new IncrementalContext();
    const a = new WritableValue(context, 1);
    let numComputations = 0;
    const b = new ComputedValue(context, (reader) => {
      numComputations++;
      if (a.read(reader) % 2 === 0) {
        throw new Error('test');
      }
      return a.read(reader);
    });

    let numReactions = 0;
    const sub = new Autorun(context, (reader) => {
      try {
        b.read(reader);
      } catch {
        // Ignore expected error.
      }
      numReactions++;
    });

    expect(numReactions).toBe(1);
    expect(numComputations).toBe(1);

    a.set(2);
    expect(numReactions).toBe(2);
    expect(numComputations).toBe(2);

    a.set(4);
    expect(numComputations).toBe(3);
    expect(numReactions).toBe(2);

    a.set(3);
    expect(numComputations).toBe(4);
    expect(numReactions).toBe(3);

    sub.dispose();
  });

  it('[CE3] discards previous value on error so recovery receives UNINITIALIZED and RESET_VALUE diffs', () => {
    const context = new IncrementalContext();
    const a = new WritableValue<number, number>(context, 1, {
      historyLength: 8,
      computeDiff: (prev, next) => next - prev,
    });
    const previousValues: unknown[] = [];
    const seenDiffs: Array<number[] | RESET_VALUE> = [];
    const b = new ComputedValue(context, (reader, prev) => {
      previousValues.push(prev);
      seenDiffs.push(a.readDiff(reader));
      if (a.read(reader) === 2) {
        throw new Error('test');
      }
      return a.read(reader);
    });

    expect(b.read(undefined)).toBe(1);

    a.set(2);
    expect(() => b.read(undefined)).toThrow('test');

    a.set(3);
    expect(b.read(undefined)).toBe(3);

    expect(previousValues.map(ComputedValue.isUninitialized)).toEqual([true, false, true]);
    expect(previousValues[1]).toBe(1);
    expect(seenDiffs).toEqual([RESET_VALUE, [1], RESET_VALUE]);
  });

  it('[CE4] clears the history buffer when an error is thrown', () => {
    const context = new IncrementalContext();
    const a = new WritableValue(context, 1);
    const b = new ComputedValue<number, number>(
      context,
      (reader) => {
        if (a.read(reader) === 5) {
          throw new Error('test');
        }
        return a.read(reader);
      },
      {
        historyLength: 10,
        computeDiff: (prev, next) => next - prev,
      }
    );

    expect(b.read(undefined)).toBe(1);
    const startRev = context.getRevision();

    a.set(2);
    expect(b.read(undefined)).toBe(2);
    expect(b.getDiffSince(startRev)).toEqual([1]);

    a.set(4);
    expect(b.read(undefined)).toBe(4);
    expect(b.getDiffSince(startRev)).toEqual([1, 2]);

    a.set(5);
    expect(() => b.read(undefined)).toThrow('test');
    expect(b.getDiffSince(startRev)).toEqual(RESET_VALUE);
    const errorRev = context.getRevision();

    a.set(6);
    expect(b.read(undefined)).toBe(6);
    const recoveryRev = context.getRevision();
    expect(b.getDiffSince(errorRev)).toEqual(RESET_VALUE);
    expect(b.getDiffSince(recoveryRev)).toEqual([]);

    a.set(7);
    expect(b.read(undefined)).toBe(7);
    expect(b.getDiffSince(errorRev)).toEqual(RESET_VALUE);
    expect(b.getDiffSince(recoveryRev)).toEqual([1]);
  });

  it('[CE5] haveParentsChanged does not throw if a parent is throwing', () => {
    const context = new IncrementalContext();
    const a = new WritableValue(context, 1);
    const reaction = new Reaction(context, (reader) => {
      a.read(reader);
      throw new Error('test');
    });

    expect(() => {
      reaction.attach();
      reaction.execute();
    }).toThrow('test');

    expect(haveParentsChanged(reaction)).toBe(false);

    expect(() => a.set(2)).toThrow('test');
    expect(haveParentsChanged(reaction)).toBe(false);
    reaction.dispose();
  });
});

describe('reactions that throw (CE6)', () => {
  it('[CE6] does not roll back a WritableValue write', () => {
    const context = new IncrementalContext();
    const a = new WritableValue(context, 1);
    const sub = new Autorun(context, (reader) => {
      if (a.read(reader) === 2) {
        throw new Error('test');
      }
    });

    expect(() => a.set(2)).toThrow('test');
    expect(a.read(undefined)).toBe(2);
    sub.dispose();
  });

  it('[CE6] does not roll back a committed transaction when a reaction throws on commit', () => {
    const context = new IncrementalContext();
    const a = new WritableValue(context, 1);
    const b = new WritableValue(context, 2);

    const sub = new Autorun(context, (reader) => {
      if (a.read(reader) + b.read(reader) === 4) {
        throw new Error('test');
      }
    });

    expect(() => {
      const tx = context.beginTransaction();
      try {
        a.set(3);
        b.set(1);
        tx.commit();
      } finally {
        tx.dispose();
      }
    }).toThrow('test');

    expect(a.read(undefined)).toBe(3);
    expect(b.read(undefined)).toBe(1);
    sub.dispose();
  });
});
