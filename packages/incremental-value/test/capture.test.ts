import { describe, expect, it } from 'vitest';
import { ArraySet } from '../src/array-set.js';
import { CaptureSession } from '../src/capture.js';
import { ComputedValue, Reaction, WritableValue, type IReader } from '../src/index.js';
import { advanceGlobalEpoch, getGlobalEpoch } from '../src/transaction.js';
import type { GraphChildNode } from '../src/types.js';

function createEmptyChild(overrides: Partial<GraphChildNode> = {}): GraphChildNode {
  return {
    _parentEpochs: [],
    _parents: [],
    _parentSet: new ArraySet(),
    _isEffectNode: false,
    _lastTraversedEpoch: 0,
    _debugAncestorEpochs: null,
    getName: () => 'test-child',
    isActivelyListening: () => false,
    ...overrides,
  };
}

describe('dependency capture (CAP)', () => {
  it('[CAP1][CAP3] captures each dereferenced value once, in first-dereference order', () => {
    const a = new WritableValue(1, { name: 'a' });
    const b = new WritableValue(2, { name: 'b' });

    const r = new Reaction((reader) => {
      a.read(reader);
      a.read(reader);
      b.read(reader);
      a.read(reader);
    });
    r.start();

    expect(r._parents).toEqual([a, b]);
    r.stop();
  });

  it('[CAP2] parent set is exactly the values read in the latest run', () => {
    const which = new WritableValue(true, { name: 'which' });
    const b = new WritableValue(1, { name: 'b' });
    const c = new WritableValue(2, { name: 'c' });

    let runs = 0;
    const sub = Reaction.autorun((reader) => {
      runs++;
      if (which.read(reader)) {
        b.read(reader);
      } else {
        c.read(reader);
      }
    });
    expect(runs).toBe(1);

    c.set(3);
    expect(runs).toBe(1);

    which.set(false);
    expect(runs).toBe(2);

    b.set(10);
    expect(runs).toBe(2);

    c.set(4);
    expect(runs).toBe(3);

    sub.dispose();
  });

  it('[CAP4] capture contexts nest: a reaction captures a ComputedValue, not its parents', () => {
    const a = new WritableValue(1, { name: 'a' });
    const double = new ComputedValue((reader) => a.read(reader) * 2, { name: 'double' });

    const r = new Reaction((reader) => {
      double.read(reader);
    });
    r.start();

    expect(r._parents).toEqual([double]);
    expect(double._parents).toEqual([a]);
    r.stop();
  });

  it('[CAP7] liveness propagates transitively up the graph', () => {
    const a = new WritableValue(1, { name: 'a' });
    const c = new ComputedValue((reader) => a.read(reader), { name: 'c' });

    c.get();
    expect(a._children.isEmpty()).toBe(true);
    expect(c._children.isEmpty()).toBe(true);

    const r = new Reaction((reader) => {
      c.read(reader);
    });
    r.start();

    expect(a._children.isEmpty()).toBe(false);
    expect(c._children.isEmpty()).toBe(false);

    r.stop();

    expect(a._children.isEmpty()).toBe(true);
    expect(c._children.isEmpty()).toBe(true);
  });

  it('[CAP5][CAP6] untracked get() / read(undefined) skips capture without disturbing active reader', () => {
    const atomA = new WritableValue(1, { name: 'a' });
    const atomB = new WritableValue(1, { name: 'b' });
    const atomC = new WritableValue(1, { name: 'c' });

    const child = new ComputedValue((reader) => {
      return atomA.read(reader) + atomB.read(reader) + atomC.get();
    });

    let lastValue: number | undefined;
    let numReactions = 0;

    const sub = Reaction.autorun((reader) => {
      numReactions++;
      lastValue = child.read(reader) + atomC.read(undefined) - atomC.get();
    });

    expect(lastValue).toBe(3);
    expect(numReactions).toBe(1);

    atomA.set(2);
    expect(lastValue).toBe(4);
    expect(numReactions).toBe(2);

    atomB.set(2);
    expect(lastValue).toBe(5);
    expect(numReactions).toBe(3);

    atomC.set(2);
    expect(lastValue).toBe(5);
    expect(numReactions).toBe(3);

    sub.dispose();
  });

  it('throws if an expired reader is used after its callback exits', () => {
    const a = new WritableValue(1);
    let leakedReader: IReader | undefined;

    const c = new ComputedValue((reader) => {
      leakedReader = reader;
      return a.read(reader);
    });

    expect(c.get()).toBe(1);
    expect(() => a.read(leakedReader)).toThrow(
      'The reader object cannot be used outside its compute or reaction function'
    );
    expect(() => leakedReader!.traceChanges()).toThrow(
      'The reader object cannot be used outside its compute or reaction function'
    );
  });
});

describe('CaptureSession array reuse (CAP8, internal)', () => {
  it('[CAP8] reuses parentEpochs and parents arrays without reallocating', () => {
    const a = new WritableValue(1);
    const startEpoch = getGlobalEpoch();

    const child = createEmptyChild();
    const originalParentEpochs = child._parentEpochs;
    const originalParents = child._parents;

    const session = new CaptureSession(child);
    session.captureParent(a);
    session.finish();

    expect(child._parentEpochs).toBe(originalParentEpochs);
    expect(child._parents).toBe(originalParents);
    expect(child._parentEpochs).toEqual([startEpoch]);
    expect(child._parents).toEqual([a]);
  });

  it('[CAP8] reorders and shrinks parent arrays in place across runs', () => {
    const atomA = new WritableValue(1);
    const atomAEpoch = getGlobalEpoch();
    advanceGlobalEpoch();
    const atomB = new WritableValue(1);
    const atomBEpoch = getGlobalEpoch();
    advanceGlobalEpoch();
    const atomC = new WritableValue(1);
    const atomCEpoch = getGlobalEpoch();

    const child = createEmptyChild();
    const originalParents = child._parents;
    const originalParentEpochs = child._parentEpochs;

    let session = new CaptureSession(child);
    session.captureParent(atomA);
    session.captureParent(atomB);
    session.captureParent(atomC);
    session.finish();
    expect(child._parents).toEqual([atomA, atomB, atomC]);
    expect(child._parents).toBe(originalParents);

    session = new CaptureSession(child);
    session.captureParent(atomB);
    session.captureParent(atomA);
    session.finish();
    expect(child._parents).toEqual([atomB, atomA]);
    expect(child._parentEpochs).toEqual([atomBEpoch, atomAEpoch]);
    expect(child._parents).toBe(originalParents);

    session = new CaptureSession(child);
    session.finish();
    expect(child._parents).toEqual([]);
    expect(child._parentEpochs).toEqual([]);
    expect(child._parents).toBe(originalParents);
    expect(child._parentEpochs).toBe(originalParentEpochs);

    session = new CaptureSession(child);
    session.captureParent(atomC);
    session.finish();
    expect(child._parents).toEqual([atomC]);
    expect(child._parentEpochs).toEqual([atomCEpoch]);
    expect(child._parents).toBe(originalParents);
    expect(child._parentEpochs).toBe(originalParentEpochs);
  });
});
