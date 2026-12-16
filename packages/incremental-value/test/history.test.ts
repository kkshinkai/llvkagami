import { describe, expect, it, vi } from 'vitest';
import {
  Autorun,
  ComputedValue,
  ConstantValue,
  EMPTY_ARRAY,
  IncrementalContext,
  RESET_VALUE,
  UNINITIALIZED,
  WithDiff,
  WritableValue,
  type IIncrementalValueWithDiff,
  type IReader,
} from '../src/index.js';

describe('WritableValue history (H)', () => {
  it('[H1] only exists when historyLength is provided', () => {
    const context = new IncrementalContext();
    const computeDiff = vi.fn((a: number, b: number) => b - a);
    const a = new WritableValue<number, number>(context, 1, { computeDiff });
    const startRev = context.getRevision();

    a.set(2);

    expect(computeDiff).not.toHaveBeenCalled();
    expect(a.getDiffSince(startRev)).toBe(RESET_VALUE);
  });

  it('[H2][H5] records computeDiff diffs and returns RESET_VALUE when buffer capacity is exceeded', () => {
    const context = new IncrementalContext();
    const a = new WritableValue<number, number>(context, 1, {
      historyLength: 3,
      computeDiff: (prev, next) => next - prev,
    });
    const startRev = context.getRevision();

    expect(a.getDiffSince(startRev)).toEqual([]);

    a.set(5);
    expect(a.getDiffSince(startRev)).toEqual([4]);

    a.set(10);
    expect(a.getDiffSince(startRev)).toEqual([4, 5]);

    a.set(20);
    expect(a.getDiffSince(startRev)).toEqual([4, 5, 10]);

    a.set(30);
    expect(a.getDiffSince(startRev)).toEqual(RESET_VALUE);
  });

  it('[H2] prefers an explicit diff passed to set over computeDiff', () => {
    const context = new IncrementalContext();
    const computeDiff = vi.fn((a: number, b: number) => b - a);
    const a = new WritableValue<number, number>(context, 1, { historyLength: 3, computeDiff });
    const startRev = context.getRevision();

    a.set(5, 100);
    expect(computeDiff).not.toHaveBeenCalled();
    expect(a.getDiffSince(startRev)).toEqual([100]);

    a.set(6);
    expect(computeDiff).toHaveBeenCalledTimes(1);
    expect(a.getDiffSince(startRev)).toEqual([100, 1]);
  });

  it('[H2] passes only previousValue and nextValue to computeDiff without leaking raw epochs', () => {
    const context = new IncrementalContext();
    const calls: Array<{ readonly args: readonly unknown[] }> = [];
    const a = new WritableValue<number, number>(context, 1, {
      historyLength: 3,
      computeDiff: (...args: unknown[]) => {
        calls.push({ args });
        return (args[1] as number) - (args[0] as number);
      },
    });

    a.set(5);

    expect(calls).toEqual([{ args: [1, 5] }]);
  });

  it('[H2][C2] a ComputedValue read inside computeDiff still sees the change afterwards', () => {
    const context = new IncrementalContext();
    let c!: ComputedValue<number>;
    const a = new WritableValue<number, number>(context, 1, {
      historyLength: 10,
      computeDiff: (prev, next) => {
        c.read(undefined);
        return next - prev;
      },
    });
    c = new ComputedValue(context, (reader) => a.read(reader) * 2);
    const seen: number[] = [];
    const sub = new Autorun(context, (reader) => {
      seen.push(c.read(reader));
    });

    const beforeSetRev = context.getRevision();
    a.set(2);

    expect(c.read(undefined)).toBe(4);
    expect(seen).toEqual([2, 4]);
    expect(a.getDiffSince(beforeSetRev)).toEqual([1]);
    sub.dispose();
  });

  it('[H2] records an explicit null diff rather than treating it as missing', () => {
    const context = new IncrementalContext();
    const a = new WritableValue<number, number | null>(context, 1, { historyLength: 3 });
    const startRev = a.getLastChangedRevision();
    a.set(2, 1);
    a.set(3, null);
    expect(a.getDiffSince(startRev)).toEqual([1, null]);
  });

  it('[H4] clears the history buffer if no diff can be determined', () => {
    const context = new IncrementalContext();
    const a = new WritableValue<number, number>(context, 1, { historyLength: 3 });
    const startRev = context.getRevision();

    a.set(5, 4);
    expect(a.getDiffSince(startRev)).toEqual([4]);

    a.set(6);
    expect(a.getDiffSince(startRev)).toEqual(RESET_VALUE);
  });

  it('[H5] returns the shared EMPTY_ARRAY instance when nothing changed since the revision', () => {
    const context = new IncrementalContext();
    const a = new WritableValue<number, number>(context, 1, {
      historyLength: 3,
      computeDiff: (prev, next) => next - prev,
    });
    a.set(2);
    expect(a.getDiffSince(context.getRevision())).toBe(EMPTY_ARRAY);
  });

  it('[H6] readDiff(reader) and reader.hasChanged(v) capture dependencies while getDiffSince does not', () => {
    const context = new IncrementalContext();
    const a = new WritableValue<number, number>(context, 1, {
      historyLength: 3,
      computeDiff: (prev, next) => next - prev,
    });
    const b = new WritableValue<number, number>(context, 1, {
      historyLength: 3,
      computeDiff: (prev, next) => next - prev,
    });
    const c = new WritableValue<number>(context, 10);
    const k = new ConstantValue(99);
    const startRev = context.getRevision();

    const changedLog: Array<[boolean, boolean]> = [];
    const effect = vi.fn((reader: IReader) => {
      a.readDiff(reader);
      b.getDiffSince(startRev);
      changedLog.push([reader.hasChanged(c), reader.hasChanged(k)]);
    });
    const sub = new Autorun(context, effect);

    expect(effect).toHaveBeenCalledTimes(1);
    expect(changedLog).toEqual([[true, true]]);

    // Changing `b` does not trigger the reaction because `b.getDiffSince` did not capture.
    b.set(2);
    expect(effect).toHaveBeenCalledTimes(1);

    // Changing `a` triggers the reaction; `c` and `k` did not change in this step.
    a.set(2);
    expect(effect).toHaveBeenCalledTimes(2);
    expect(changedLog).toEqual([
      [true, true],
      [false, false],
    ]);

    // Changing `c` triggers the reaction because `reader.hasChanged(c)` captured `c`.
    c.set(20);
    expect(effect).toHaveBeenCalledTimes(3);
    expect(changedLog[2]).toEqual([true, false]);
    sub.dispose();
  });

  it('[A6] maintains history independently of other values', () => {
    const context = new IncrementalContext();
    const a = new WritableValue<number, number>(context, 1, {
      historyLength: 3,
      computeDiff: (prev, next) => next - prev,
    });
    const b = new WritableValue<number, number>(context, 1, {
      historyLength: 3,
      computeDiff: (prev, next) => next - prev,
    });
    const startRev = context.getRevision();

    b.set(-5);
    b.set(-10);
    b.set(-20);
    expect(b.getDiffSince(startRev)).toEqual([-6, -5, -10]);
    expect(b.getDiffSince(context.getRevision())).toEqual([]);

    expect(a.getDiffSince(startRev)).toEqual([]);
    a.set(5);
    expect(a.getDiffSince(startRev)).toEqual([4]);
    expect(b.getDiffSince(startRev)).toEqual([-6, -5, -10]);
    expect(b.getDiffSince(context.getRevision())).toEqual([]);
  });

  it('[H7] keeps recording inside transactions and [T9] clears when aborted', () => {
    const context = new IncrementalContext();
    const a = new WritableValue<number, number>(context, 1, {
      historyLength: 3,
      computeDiff: (prev, next) => next - prev,
    });
    const startRev = context.getRevision();

    const tx1 = context.beginTransaction();
    try {
      expect(a.getDiffSince(startRev)).toEqual([]);
      a.set(5);
      expect(a.getDiffSince(startRev)).toEqual([4]);
      a.set(10);
      expect(a.getDiffSince(startRev)).toEqual([4, 5]);
      a.set(20);
      expect(a.getDiffSince(startRev)).toEqual([4, 5, 10]);
      tx1.commit();
    } finally {
      tx1.dispose();
    }
    expect(a.getDiffSince(startRev)).toEqual([4, 5, 10]);

    const beforeAbortRev = context.getRevision();
    const tx2 = context.beginTransaction();
    try {
      expect(a.getDiffSince(beforeAbortRev)).toEqual([]);
      a.set(25);
      expect(a.getDiffSince(beforeAbortRev)).toEqual([5]);
      tx2.abort();
    } finally {
      tx2.dispose();
    }
    expect(a.getDiffSince(beforeAbortRev)).toEqual(RESET_VALUE);
    expect(a.getDiffSince(startRev)).toEqual(RESET_VALUE);
  });
});

describe('ComputedValue history (H)', () => {
  it('[H3][H5] records computeDiff diffs and returns RESET_VALUE when buffer capacity is exceeded', () => {
    const context = new IncrementalContext();
    const startRev = context.getRevision();
    const a = new WritableValue(context, 1);

    const derivation = new ComputedValue<number, number>(context, (reader) => a.read(reader) * 2, {
      historyLength: 3,
      computeDiff: (prev, next) => next - prev,
    });

    derivation.read(undefined);
    expect(derivation.getDiffSince(startRev)).toHaveLength(0);

    a.set(2);
    expect(derivation.getDiffSince(startRev)).toEqual([2]);

    a.set(3);
    expect(derivation.getDiffSince(startRev)).toEqual([2, 2]);

    a.set(5);
    expect(derivation.getDiffSince(startRev)).toEqual([2, 2, 4]);

    a.set(6);
    expect(derivation.getDiffSince(startRev)).toEqual(RESET_VALUE);
  });

  it('[H3][H8] prefers WithDiff.of over computeDiff, and get() unwraps the value', () => {
    const context = new IncrementalContext();
    const a = new WritableValue(context, 1);
    const computeDiff = vi.fn((prev: number, next: number) => `+${next - prev}`);

    const derivation = new ComputedValue<number, string>(
      context,
      (reader, prev: number | UNINITIALIZED) => {
        const next = a.read(reader) * 2;
        if (ComputedValue.isUninitialized(prev)) {
          return next;
        }
        return WithDiff.of(next, `+${next - prev}`);
      },
      { historyLength: 3, computeDiff }
    );

    expect(derivation.read(undefined)).toBe(2);
    const startRev = context.getRevision();

    a.set(2);
    expect(derivation.read(undefined)).toBe(4);
    expect(derivation.getDiffSince(startRev)).toEqual(['+2']);
    expect(computeDiff).not.toHaveBeenCalled();

    a.set(5);
    expect(derivation.read(undefined)).toBe(10);
    expect(derivation.getDiffSince(startRev)).toEqual(['+2', '+6']);
    expect(computeDiff).not.toHaveBeenCalled();
  });

  it('[H3][C5] records no history entry for initial computation or equal recomputations', () => {
    const context = new IncrementalContext();
    const startRev = context.getRevision();
    const a = new WritableValue(context, 1);
    const floor = vi.fn((n: number) => Math.floor(n));
    const derivation = new ComputedValue<number, number>(
      context,
      (reader) => floor(a.read(reader)),
      {
        historyLength: 3,
        computeDiff: (prev, next) => next - prev,
      }
    );

    expect(derivation.read(undefined)).toBe(1);
    expect(derivation.getDiffSince(startRev)).toHaveLength(0);

    a.set(1.2);
    expect(derivation.read(undefined)).toBe(1);
    expect(derivation.getDiffSince(startRev)).toHaveLength(0);
    expect(floor).toHaveBeenCalledTimes(2);

    a.set(1.9);
    expect(derivation.read(undefined)).toBe(1);
    expect(derivation.getDiffSince(startRev)).toHaveLength(0);
    expect(floor).toHaveBeenCalledTimes(3);

    a.set(2.3);
    expect(derivation.read(undefined)).toBe(2);
    expect(derivation.getDiffSince(startRev)).toEqual([1]);
    expect(floor).toHaveBeenCalledTimes(4);
  });

  it('[H7] is not cleared by an aborted transaction: records round-trip entries normally', () => {
    const context = new IncrementalContext();
    const a = new WritableValue(context, 1);
    const b = new WritableValue(context, 1);
    const c = new ComputedValue<number, number>(
      context,
      (reader) => a.read(reader) + b.read(reader),
      {
        historyLength: 3,
        computeDiff: (prev, next) => next - prev,
      }
    );

    const startRev = context.getRevision();

    const tx = context.beginTransaction();
    try {
      expect(c.getDiffSince(startRev)).toEqual([]);
      a.set(2);
      b.set(2);
      expect(c.getDiffSince(startRev)).toEqual([2]);
      tx.abort();
    } finally {
      tx.dispose();
    }

    expect(c.getDiffSince(startRev)).toEqual([2, -2]);
  });

  it('[H5] returns RESET_VALUE for a revision captured before the first computation', () => {
    const context = new IncrementalContext();
    const preFirstEvalRev = context.getRevision();
    const a = new WritableValue(context, 1);
    a.set(2);
    const b = new WritableValue(context, 1);
    const c = new ComputedValue<number, number>(
      context,
      (reader) => a.read(reader) + b.read(reader),
      {
        historyLength: 3,
        computeDiff: (prev, next) => next - prev,
      }
    );

    expect(c.getDiffSince(preFirstEvalRev)).toEqual(RESET_VALUE);
  });
});

type RecordDifference =
  | { readonly type: 'CHANGE'; readonly key: string; readonly value: number }
  | { readonly type: 'CREATE'; readonly key: string; readonly value: number }
  | { readonly type: 'REMOVE'; readonly key: string };

function createIncrementalRecordMapper<TOut>(
  context: IncrementalContext,
  source: IIncrementalValueWithDiff<Record<string, number>, RecordDifference[]>,
  mapper: (value: number, key: string) => TOut
): ComputedValue<Record<string, TOut>> {
  const computeFromScratch = (reader: IReader): Record<string, TOut> => {
    const input = source.read(reader);
    return Object.fromEntries(Object.entries(input).map(([k, v]) => [k, mapper(v, k)]));
  };

  return new ComputedValue(context, (reader, previousValue) => {
    if (ComputedValue.isUninitialized(previousValue)) {
      return computeFromScratch(reader);
    }
    const diff = source.readDiff(reader);
    if (diff === RESET_VALUE) {
      return computeFromScratch(reader);
    }
    if (diff.length === 0) {
      return previousValue;
    }

    const latestInput = source.read(reader);
    const result: Record<string, TOut> = { ...previousValue };
    const changedKeys = new Set<string>();

    for (const patch of diff) {
      for (const change of patch) {
        if (changedKeys.has(change.key)) {
          continue;
        }
        switch (change.type) {
          case 'CHANGE':
          case 'CREATE':
            changedKeys.add(change.key);
            if (change.key in latestInput) {
              result[change.key] = mapper(latestInput[change.key], change.key);
            }
            break;
          case 'REMOVE':
            delete result[change.key];
            break;
        }
      }
    }

    return result;
  });
}

describe('incremental derivations end-to-end', () => {
  it('[C4][H5][H6] applies upstream diffs incrementally via readDiff(reader) without recomputing untouched keys', () => {
    const context = new IncrementalContext();
    const nodes = new WritableValue<Record<string, number>, RecordDifference[]>(
      context,
      { a: 1, b: 2, c: 3, d: 4, e: 5 },
      {
        historyLength: 10,
        computeDiff: (prev, next) => {
          const diffs: RecordDifference[] = [];
          for (const key in prev) {
            if (!(key in next)) {
              diffs.push({ type: 'REMOVE', key });
            } else if (prev[key] !== next[key]) {
              diffs.push({ type: 'CHANGE', key, value: next[key] });
            }
          }
          for (const key in next) {
            if (!(key in prev)) {
              diffs.push({ type: 'CREATE', key, value: next[key] });
            }
          }
          return diffs;
        },
      }
    );

    const mapper = vi.fn((val: number) => val * 2);
    const doubledNodes = createIncrementalRecordMapper(context, nodes, mapper);

    expect(doubledNodes.read(undefined)).toEqual({ a: 2, b: 4, c: 6, d: 8, e: 10 });
    expect(mapper).toHaveBeenCalledTimes(5);

    nodes.update((ns) => ({ ...ns, a: 10 }));
    expect(doubledNodes.read(undefined)).toEqual({ a: 20, b: 4, c: 6, d: 8, e: 10 });
    expect(mapper).toHaveBeenCalledTimes(6);

    nodes.update(({ d: _d, ...others }) => others);
    expect(doubledNodes.read(undefined)).toEqual({ a: 20, b: 4, c: 6, e: 10 });
    expect(mapper).toHaveBeenCalledTimes(6);

    nodes.update((ns) => ({ ...ns, f: 50, g: 60 }));
    expect(doubledNodes.read(undefined)).toEqual({ a: 20, b: 4, c: 6, e: 10, f: 100, g: 120 });
    expect(mapper).toHaveBeenCalledTimes(8);

    nodes.set({ ...nodes.read(undefined) });
    expect(doubledNodes.read(undefined)).toEqual({ a: 20, b: 4, c: 6, e: 10, f: 100, g: 120 });
    expect(mapper).toHaveBeenCalledTimes(8);

    nodes.update((ns) => ({ ...ns, a: 1 }));
    nodes.update((ns) => ({ ...ns, b: 9 }));
    nodes.update((ns) => ({ ...ns, c: 17 }));
    nodes.update(({ f: _f, g: _g, ...others }) => ({ ...others }));
    nodes.update((ns) => ({ ...ns, d: 4 }));
    nodes.update((ns) => ({ ...ns, a: 4 }));

    expect(mapper).toHaveBeenCalledTimes(8);
    expect(doubledNodes.read(undefined)).toEqual({ a: 8, b: 18, c: 34, d: 8, e: 10 });
    expect(mapper).toHaveBeenCalledTimes(12);
  });
});
