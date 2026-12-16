import { describe, expect, it, vi } from 'vitest';
import {
  Autorun,
  ComputedValue,
  ConstantValue,
  EMPTY_ARRAY,
  IncrementalContext,
  RESET_VALUE,
  WritableValue,
} from '../src/index.js';

describe('multi-instance IncrementalContext isolation', () => {
  it('throws immediately before evaluating or attaching when a reader reads a stateful node from another context', () => {
    const contextA = new IncrementalContext();
    const contextB = new IncrementalContext();

    const atomB = new WritableValue<number, number>(contextB, 10, {
      name: 'atomB',
      historyLength: 4,
      computeDiff: (prev, next) => next - prev,
    });
    const computeSpyB = vi.fn(() => 99);
    const computedB = new ComputedValue(contextB, computeSpyB, { name: 'computedB' });

    const crossRead = new ComputedValue(
      contextA,
      (reader) => {
        return computedB.read(reader);
      },
      { name: 'crossRead' }
    );

    expect(() => crossRead.read(undefined)).toThrow(
      "Cannot read 'computedB' from a different IncrementalContext than 'crossRead'"
    );
    // Must reject BEFORE evaluating `computedB` or adding `crossRead` to `computedB._children`.
    expect(computeSpyB).not.toHaveBeenCalled();
    expect(computedB._children.isEmpty()).toBe(true);
    expect(crossRead._parents).toEqual([]);

    expect(
      () =>
        new Autorun(
          contextA,
          (reader) => {
            atomB.readDiff(reader);
          },
          { name: 'crossDiff' }
        )
    ).toThrow("Cannot read 'atomB' from a different IncrementalContext than 'crossDiff'");
    expect(atomB._children.isEmpty()).toBe(true);

    expect(
      () =>
        new Autorun(
          contextA,
          (reader) => {
            reader.hasChanged(atomB);
          },
          { name: 'crossChanged' }
        )
    ).toThrow("Cannot read 'atomB' from a different IncrementalContext than 'crossChanged'");
    expect(atomB._children.isEmpty()).toBe(true);
  });

  it('allows untracked get() / read(undefined) across contexts without creating dependency edges', () => {
    const contextA = new IncrementalContext();
    const contextB = new IncrementalContext();

    const sourceB = new WritableValue(contextB, 10, { name: 'sourceB' });
    const derivedB = new ComputedValue(contextB, (reader) => sourceB.read(reader) * 2);
    const triggerA = new WritableValue(contextA, 1, { name: 'triggerA' });

    const snapshotInA = new ComputedValue(contextA, (reader) => {
      return triggerA.read(reader) + derivedB.read(undefined) + sourceB.read(undefined) - sourceB.read(undefined);
    });

    const seenA: number[] = [];
    const subA = new Autorun(contextA, (reader) => {
      seenA.push(snapshotInA.read(reader));
    });

    expect(seenA).toEqual([21]);
    expect(sourceB._children.isEmpty()).toBe(true);
    expect(derivedB.isActivelyListening()).toBe(false);

    // Mutating contextB does NOT trigger contextA's Autorun because no cross-context edge exists.
    sourceB.set(20);
    expect(seenA).toEqual([21]);

    // When contextA recomputes for its own dependency, it reads contextB's latest value cleanly.
    triggerA.set(2);
    expect(seenA).toEqual([21, 42]);

    subA.dispose();
  });

  it('allows a single context-free ConstantValue to be read across multiple contexts simultaneously', () => {
    const sharedConstant = new ConstantValue(5, 'SHARED_FACTOR');
    const contextA = new IncrementalContext();
    const contextB = new IncrementalContext();

    const valueA = new WritableValue(contextA, 2);
    const valueB = new WritableValue(contextB, 3);

    const productA = new ComputedValue(
      contextA,
      (reader) => valueA.read(reader) * sharedConstant.read(reader)
    );
    const productB = new ComputedValue(
      contextB,
      (reader) => valueB.read(reader) * sharedConstant.read(reader)
    );

    const diffsA: Array<readonly never[] | RESET_VALUE> = [];
    const subA = new Autorun(contextA, (reader) => {
      productA.read(reader);
      diffsA.push(sharedConstant.readDiff(reader));
    });
    const subB = new Autorun(contextB, (reader) => {
      productB.read(reader);
    });

    expect(productA.read(undefined)).toBe(10);
    expect(productB.read(undefined)).toBe(15);
    expect(diffsA).toEqual([RESET_VALUE]);

    valueA.set(4);
    expect(productA.read(undefined)).toBe(20);
    expect(diffsA).toEqual([RESET_VALUE, EMPTY_ARRAY]);
    expect(sharedConstant.getDiffSince(contextA.getRevision())).toBe(EMPTY_ARRAY);
    expect(sharedConstant.getDiffSince(contextB.getRevision())).toBe(EMPTY_ARRAY);

    subA.dispose();
    subB.dispose();
  });

  it('rejects Revision tokens used across different IncrementalContext instances', () => {
    const contextA = new IncrementalContext();
    const contextB = new IncrementalContext();

    const atomA = new WritableValue<number, number>(contextA, 1, {
      name: 'atomA',
      historyLength: 4,
      computeDiff: (prev, next) => next - prev,
    });
    const computedA = new ComputedValue<number, number>(contextA, (reader) => atomA.read(reader), {
      name: 'computedA',
      historyLength: 4,
      computeDiff: (prev, next) => next - prev,
    });

    const revA = contextA.getRevision();
    const revB = contextB.getRevision();

    expect(revA.equals(revB)).toBe(false);
    expect(() => revA.compareTo(revB)).toThrow(
      'Cannot compare revisions from different IncrementalContext instances'
    );
    expect(() => atomA.getDiffSince(revB)).toThrow(
      "Revision belongs to a different IncrementalContext than 'atomA'"
    );
    expect(() => computedA.getDiffSince(revB)).toThrow(
      "Revision belongs to a different IncrementalContext than 'computedA'"
    );
  });

  it('isolates transactions, rollback baselines, and nested reaction flushes across contexts', () => {
    const contextA = new IncrementalContext();
    const contextB = new IncrementalContext();

    const a = new WritableValue(contextA, 'a0');
    const b = new WritableValue(contextB, 'b0');
    const logB: string[] = [];
    const subB = new Autorun(contextB, (reader) => {
      logB.push(b.read(reader));
    });

    // Aborting a transaction on contextA does not roll back or defer writes made to contextB.
    const txA = contextA.beginTransaction();
    try {
      expect(contextA.isInTransaction()).toBe(true);
      expect(contextB.isInTransaction()).toBe(false);

      a.set('a1');
      b.set('b1');
      // contextB flushed immediately even while contextA is mid-transaction!
      expect(logB).toEqual(['b0', 'b1']);

      txA.abort();
    } finally {
      txA.dispose();
    }

    expect(a.read(undefined)).toBe('a0');
    expect(b.read(undefined)).toBe('b1');

    // A reaction running inside contextA mutating contextB flushes contextB without corrupting contextA's queues.
    const chainedA = new WritableValue(contextA, 'c0');
    const logChainedA: string[] = [];
    const subChainedA = new Autorun(contextA, (reader) => {
      logChainedA.push(chainedA.read(reader));
    });
    const subBridge = new Autorun(contextA, (reader) => {
      const val = a.read(reader);
      if (val === 'a2') {
        b.set('b2');
        chainedA.set('c2');
      }
    });

    a.set('a2');
    expect(b.read(undefined)).toBe('b2');
    expect(logB).toEqual(['b0', 'b1', 'b2']);
    expect(logChainedA).toEqual(['c0', 'c2']);

    subBridge.dispose();
    subChainedA.dispose();
    subB.dispose();
  });
});
