import { describe, expect, it, vi } from 'vitest';
import { CaptureSession } from '../src/capture.js';
import { GLOBAL_START_EPOCH } from '../src/constants.js';
import {
  Autorun,
  ComputedValue,
  IncrementalContext,
  Reaction,
  WritableValue,
  type IReader,
} from '../src/index.js';
import type { GraphChildNode } from '../src/types.js';

function createEmptyChild(
  context: IncrementalContext,
  overrides: Partial<GraphChildNode> = {}
): GraphChildNode {
  return {
    _context: context,
    _parentEpochs: GLOBAL_START_EPOCH,
    _parents: [],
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
    const context = new IncrementalContext();
    const a = new WritableValue(context, 1, { name: 'a' });
    const b = new WritableValue(context, 2, { name: 'b' });

    const r = new Reaction(context, (reader) => {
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
    const context = new IncrementalContext();
    const which = new WritableValue(context, true, { name: 'which' });
    const b = new WritableValue(context, 1, { name: 'b' });
    const c = new WritableValue(context, 2, { name: 'c' });

    let runs = 0;
    const sub = new Autorun(context, (reader) => {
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

  it('[CAP4][CAP8] capture contexts nest and store single-parent epochs inline', () => {
    const context = new IncrementalContext();
    const a = new WritableValue(context, 1, { name: 'a' });
    const double = new ComputedValue(context, (reader) => a.read(reader) * 2, { name: 'double' });

    const r = new Reaction(context, (reader) => {
      double.read(reader);
    });
    r.start();

    expect(r._parents).toEqual([double]);
    expect(double._parents).toEqual([a]);
    expect(double._parentEpochs).toBe(a._getLastChangedEpoch());
    expect(r._parentEpochs).toBe(double._getLastChangedEpoch());
    r.stop();
  });

  it('[CAP7] liveness propagates transitively up the graph', () => {
    const context = new IncrementalContext();
    const a = new WritableValue(context, 1, { name: 'a' });
    const c = new ComputedValue(context, (reader) => a.read(reader), { name: 'c' });

    c.read(undefined);
    expect(a._children.isEmpty()).toBe(true);
    expect(c._children.isEmpty()).toBe(true);

    const r = new Reaction(context, (reader) => {
      c.read(reader);
    });
    r.start();

    expect(a._children.isEmpty()).toBe(false);
    expect(c._children.isEmpty()).toBe(false);

    r.stop();

    expect(a._children.isEmpty()).toBe(true);
    expect(c._children.isEmpty()).toBe(true);
  });

  it('[CAP7] keeps shared parents live until the last listener stops and refreshes on restart', () => {
    const context = new IncrementalContext();
    const input = new WritableValue(context, 0, { name: 'input' });
    const shared = new ComputedValue(context, (reader) => input.read(reader), { name: 'shared' });
    const seen: number[] = [];

    const first = new Autorun(context, (reader) => {
      shared.read(reader);
    });
    const second = new Reaction(context, (reader) => {
      seen.push(shared.read(reader));
    });
    second.start();

    first.dispose();
    input.set(1);
    expect(seen).toEqual([0, 1]);

    second.stop();
    expect(input._children.isEmpty()).toBe(true);
    input.set(2);
    second.start();
    input.set(3);
    expect(seen).toEqual([0, 1, 2, 3]);
    second.dispose();
  });

  it('[CAP8] reuses stable subscriptions while updating observed epochs without re-attaching', () => {
    const context = new IncrementalContext();
    const a = new WritableValue(context, 1, { name: 'a' });
    const b = new WritableValue(context, 2, { name: 'b' });
    const sum = new ComputedValue(context, (reader) => a.read(reader) + b.read(reader), {
      name: 'sum',
    });
    const seen: number[] = [];
    const sub = new Autorun(context, (reader) => {
      seen.push(sum.read(reader));
    });

    const addA = vi.spyOn(a._children, 'add');
    const addB = vi.spyOn(b._children, 'add');

    a.set(3);
    b.set(4);
    expect(seen).toEqual([3, 5, 7]);
    expect(sum._parentEpochs).toEqual([a._getLastChangedEpoch(), b._getLastChangedEpoch()]);
    expect(addA).not.toHaveBeenCalled();
    expect(addB).not.toHaveBeenCalled();

    sub.dispose();
  });

  it('[CAP3] keeps the first epoch when a repeated read follows a write', () => {
    const context = new IncrementalContext();
    const shared = new WritableValue(context, 0, { name: 'shared' });
    const items = Array.from(
      { length: 16 },
      (_, i) => new WritableValue(context, i, { name: 'item' })
    );
    const seen: number[] = [];

    const sub = new Autorun(context, (reader) => {
      seen.push(shared.read(reader));
      for (const item of items) {
        item.read(reader);
        shared.read(reader);
      }
      shared.set(1);
      shared.read(reader);
    });

    expect(seen).toEqual([0, 1]);
    sub.dispose();
  });

  it('[CAP2][CAP3] reconciles a reordered prefix and a dropped suffix even after a throw', () => {
    const context = new IncrementalContext();
    const reorder = new WritableValue(context, false, { name: 'reorder' });
    const inputs = Array.from(
      { length: 16 },
      (_, i) => new WritableValue(context, i, { name: 'input' })
    );
    const sum = new ComputedValue(
      context,
      (reader) => {
        if (!reorder.read(reader)) {
          return inputs.reduce((n, input) => n + input.read(reader), 0);
        }
        const first = inputs[12].read(reader);
        for (const input of inputs.slice(0, 10)) {
          input.read(reader);
        }
        inputs[12].read(reader);
        inputs[3].read(reader);
        if (first === 12) {
          throw new Error('retry');
        }
        return first;
      },
      { name: 'sum' }
    );

    const seen: Array<number | string> = [];
    const sub = new Autorun(context, (reader) => {
      try {
        seen.push(sum.read(reader));
      } catch (err) {
        seen.push((err as Error).message);
      }
    });

    reorder.set(true);
    expect(sum._parents).toEqual([reorder, inputs[12], ...inputs.slice(0, 10)]);
    expect(inputs[15]._children.isEmpty()).toBe(true);

    inputs[12].set(100);
    expect(seen).toEqual([120, 'retry', 100]);

    sub.dispose();
    expect(inputs.every((input) => input._children.isEmpty())).toBe(true);
  });

  it('[CAP7] restores matching edges when refreshing a parent runs the effect during attach', () => {
    const context = new IncrementalContext();
    const a = new WritableValue(context, 0, { name: 'a' });
    const dirty = new WritableValue(context, false, { name: 'dirty' });
    const tail = new WritableValue(context, 0, { name: 'tail' });
    const other = new WritableValue(context, 0, { name: 'other' });
    const refresh = new ComputedValue(
      context,
      (reader) => {
        if (dirty.read(reader)) {
          a.set(1);
        }
        return 0;
      },
      { name: 'refresh' }
    );

    const log: number[] = [];
    const r = new Reaction(context, (reader) => {
      const active = a.read(reader);
      if (active) {
        other.read(reader);
      } else {
        refresh.read(reader);
      }
      log.push(tail.read(reader));
      if (active) {
        tail.set(1);
      }
    });

    r.start();
    r.stop();
    dirty.set(true);
    r.attach();
    expect(log).toEqual([0, 0, 1]);

    r.stop();
    expect(refresh.isActivelyListening()).toBe(false);
    r.dispose();
  });

  it('[CAP7] releases a displaced parent when the effect detaches mid-capture', () => {
    const context = new IncrementalContext();
    const x = new WritableValue(context, 0, { name: 'x' });
    const a = new ComputedValue(context, (reader) => x.read(reader), { name: 'a' });
    const b = new WritableValue(context, 0, { name: 'b' });
    let phase = 0;

    const r = new Reaction(context, (reader) => {
      if (phase === 0) {
        a.read(reader);
      }
      if (phase < 2) {
        b.read(reader);
      }
      if (phase === 1) {
        r.detach();
      }
      a.read(reader);
    });

    r.attach();
    r.execute();
    phase++;
    r.execute();
    phase++;
    r.execute();

    expect(a.isActivelyListening()).toBe(false);

    const seen: number[] = [];
    const sub = new Autorun(context, (reader) => {
      seen.push(a.read(reader));
    });
    x.set(1);
    expect(seen).toEqual([0, 1]);

    sub.dispose();
    r.dispose();
  });

  it('[CAP2] rechecks a replacement dependency after a parent refresh runs the reader', () => {
    const context = new IncrementalContext();
    const trigger = new WritableValue(context, false, { name: 'trigger' });
    const replacement = new WritableValue(context, 0, { name: 'replacement' });
    context._advanceEpoch();
    let switched = false;
    const seen: number[] = [];

    const first = new ComputedValue(
      context,
      (refReader) => {
        if (trigger.read(refReader)) {
          switched = true;
          effectReaction.execute();
        }
        return -1;
      },
      { name: 'first' }
    );

    const effectReaction = new Reaction(context, (reader) => {
      if (!switched) {
        seen.push(first.read(reader));
        return;
      }
      seen.push(replacement.read(reader));
      replacement.set(1);
    });

    effectReaction.attach();
    effectReaction.execute();
    trigger.set(true);
    effectReaction.detach();
    expect(seen).toEqual([-1, 0, 1]);
    effectReaction.dispose();
  });

  it('[CAP5][CAP6] untracked read(undefined) skips capture without disturbing active reader', () => {
    const context = new IncrementalContext();
    const atomA = new WritableValue(context, 1, { name: 'a' });
    const atomB = new WritableValue(context, 1, { name: 'b' });
    const atomC = new WritableValue(context, 1, { name: 'c' });

    const child = new ComputedValue(context, (reader) => {
      return atomA.read(reader) + atomB.read(reader) + atomC.read(undefined);
    });

    let lastValue: number | undefined;
    let numReactions = 0;

    const sub = new Autorun(context, (reader) => {
      numReactions++;
      lastValue = child.read(reader) + atomC.read(undefined) - atomC.read(undefined);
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
    const context = new IncrementalContext();
    const a = new WritableValue(context, 1);
    let leakedReader: IReader | undefined;

    const c = new ComputedValue(context, (reader) => {
      leakedReader = reader;
      return a.read(reader);
    });

    expect(c.read(undefined)).toBe(1);
    expect(() => a.read(leakedReader)).toThrow(
      'The reader object cannot be used outside its compute or reaction function'
    );
    expect(() => a.readDiff(leakedReader!)).toThrow(
      'The reader object cannot be used outside its compute or reaction function'
    );
    expect(() => leakedReader!.hasChanged(a)).toThrow(
      'The reader object cannot be used outside its compute or reaction function'
    );
    expect(() => leakedReader!.traceChanges()).toThrow(
      'The reader object cannot be used outside its compute or reaction function'
    );
  });
});

describe('CaptureSession inline and array epoch reuse (CAP8, internal)', () => {
  it('[CAP8] keeps one epoch inline across repeated reads and empty captures', () => {
    const context = new IncrementalContext();
    const a = new WritableValue(context, 1);
    const child = createEmptyChild(context);
    const originalParents = child._parents;
    const firstEpoch = a._getLastChangedEpoch();

    let session = new CaptureSession(child);
    session.captureParent(a);
    a.set(2);
    session.captureParent(a);
    session.finish();

    expect(child._parents).toBe(originalParents);
    expect(child._parents).toEqual([a]);
    expect(child._parentEpochs).toBe(firstEpoch);

    session = new CaptureSession(child);
    session.finish();
    expect(child._parents).toEqual([]);
    expect(child._parentEpochs).toBe(GLOBAL_START_EPOCH);

    session = new CaptureSession(child);
    session.captureParent(a);
    session.finish();
    expect(child._parentEpochs).toBe(a._getLastChangedEpoch());
  });

  it('[CAP8] preserves the first epoch when promoting to an array and reuses arrays across runs', () => {
    const context = new IncrementalContext();
    const atomA = new WritableValue(context, 1);
    const atomAEpoch = context._epoch;
    context._advanceEpoch();
    const atomB = new WritableValue(context, 1);
    const atomBEpoch = context._epoch;
    context._advanceEpoch();
    const atomC = new WritableValue(context, 1);
    const atomCEpoch = context._epoch;

    const child = createEmptyChild(context);
    const originalParents = child._parents;

    let session = new CaptureSession(child);
    session.captureParent(atomA);
    atomA.set(2);
    session.captureParent(atomB);
    session.captureParent(atomC);
    session.finish();

    const allocatedParentEpochs = child._parentEpochs;
    expect(Array.isArray(allocatedParentEpochs)).toBe(true);
    expect(child._parents).toEqual([atomA, atomB, atomC]);
    expect(child._parents).toBe(originalParents);
    expect(child._parentEpochs).toEqual([atomAEpoch, atomBEpoch, atomCEpoch]);

    const atomANewEpoch = atomA._getLastChangedEpoch();
    session = new CaptureSession(child);
    session.captureParent(atomB);
    session.captureParent(atomA);
    session.finish();
    expect(child._parents).toEqual([atomB, atomA]);
    expect(child._parentEpochs).toEqual([atomBEpoch, atomANewEpoch]);
    expect(child._parents).toBe(originalParents);
    expect(child._parentEpochs).toBe(allocatedParentEpochs);

    session = new CaptureSession(child);
    session.finish();
    expect(child._parents).toEqual([]);
    expect(child._parentEpochs).toEqual([]);
    expect(child._parents).toBe(originalParents);
    expect(child._parentEpochs).toBe(allocatedParentEpochs);

    session = new CaptureSession(child);
    session.captureParent(atomC);
    session.finish();
    expect(child._parents).toEqual([atomC]);
    expect(child._parentEpochs).toEqual([atomCEpoch]);
    expect(child._parents).toBe(originalParents);
    expect(child._parentEpochs).toBe(allocatedParentEpochs);
  });
});
