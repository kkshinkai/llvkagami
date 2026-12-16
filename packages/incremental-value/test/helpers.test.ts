import { describe, expect, it } from 'vitest';
import { GLOBAL_START_EPOCH } from '../src/constants.js';
import { attach, detach, haveParentsChanged } from '../src/helpers.js';
import {
  AbstractIncrementalValue,
  ComputedValue,
  ConstantValue,
  EqualityComparer,
  IncrementalContext,
  Reaction,
  WritableValue,
  type IEquatable,
} from '../src/index.js';
import type { GraphChildNode } from '../src/types.js';

function createChild(context: IncrementalContext): GraphChildNode {
  return {
    _context: context,
    _parents: [],
    _parentEpochs: GLOBAL_START_EPOCH,
    _isEffectNode: false,
    _lastTraversedEpoch: 0,
    _debugAncestorEpochs: null,
    getName: () => 'test-child',
    isActivelyListening: () => true,
  };
}

describe('helpers and type guards', () => {
  describe('haveParentsChanged', () => {
    it('returns false when no parents exist', () => {
      const context = new IncrementalContext();
      expect(haveParentsChanged(createChild(context))).toBe(false);
    });

    it('returns true when a single inline parent epoch has changed', () => {
      const context = new IncrementalContext();
      const parent = new WritableValue(context, 1, { name: 'parent' });
      const oldEpoch = parent._getLastChangedEpoch();

      const child = createChild(context);
      child._parents.push(parent);
      child._parentEpochs = oldEpoch;

      parent.set(2);
      expect(haveParentsChanged(child)).toBe(true);
    });

    it('returns true when any parent changed among multiple parents', () => {
      const context = new IncrementalContext();
      const parent1 = new WritableValue(context, 1, { name: 'parent1' });
      const parent2 = new WritableValue(context, 2, { name: 'parent2' });

      const child = createChild(context);
      child._parents.push(parent1, parent2);
      child._parentEpochs = [parent1._getLastChangedEpoch(), parent2._getLastChangedEpoch()];

      parent2.set(3);
      expect(haveParentsChanged(child)).toBe(true);
    });
  });

  describe('attach & detach [CAP7]', () => {
    it('adds and removes children cleanly', () => {
      const context = new IncrementalContext();
      const parent = new WritableValue(context, 1, { name: 'parent' });
      const child = createChild(context);

      expect(parent._children.size()).toBe(0);
      attach(parent, child);
      expect(parent._children.size()).toBe(1);
      expect(Array.from(parent._children)).toContain(child);

      detach(parent, child);
      expect(parent._children.size()).toBe(0);
    });

    it('children set is empty unless something is actively listening', () => {
      const context = new IncrementalContext();
      const base = new WritableValue(context, 1, { name: 'base' });
      expect(base._children.isEmpty()).toBe(true);

      const r = new Reaction(context, (reader) => {
        base.read(reader);
      });
      r.start();
      expect(base._children.isEmpty()).toBe(false);

      r.stop();
      expect(base._children.isEmpty()).toBe(true);
    });
  });

  describe('EqualityComparer [EQ1, EQ2]', () => {
    class Point implements IEquatable<Point> {
      public readonly x: number;
      public readonly y: number;

      public constructor(x: number, y: number) {
        this.x = x;
        this.y = y;
      }

      public equals(other: Point): boolean {
        return this.x === other.x && this.y === other.y;
      }
    }

    it('[EQ1] EqualityComparer.strict uses === and NaN self-equality without probing .equals()', () => {
      const obj = { a: 1 };
      expect(EqualityComparer.strict(obj, obj)).toBe(true);
      expect(EqualityComparer.strict(1, 1)).toBe(true);
      expect(EqualityComparer.strict(NaN, NaN)).toBe(true);
      expect(EqualityComparer.strict(+0, -0)).toBe(true);
      expect(EqualityComparer.strict(1, 2)).toBe(false);
      expect(EqualityComparer.strict({ id: 1 }, { id: 1 })).toBe(false);

      const p1 = new Point(1, 2);
      const p2 = new Point(1, 2);
      expect(EqualityComparer.strict(p1, p2)).toBe(false);
    });

    it('[EQ2] EqualityComparer.forEquatable, forNullable, and forArray compose cleanly', () => {
      const pointEq = EqualityComparer.forEquatable<Point>();
      expect(pointEq(new Point(1, 2), new Point(1, 2))).toBe(true);
      expect(pointEq(new Point(1, 2), new Point(1, 3))).toBe(false);

      const nullablePointEq = EqualityComparer.forNullable(pointEq);
      expect(nullablePointEq(null, null)).toBe(true);
      expect(nullablePointEq(undefined, undefined)).toBe(true);
      expect(nullablePointEq(null, undefined)).toBe(false);
      expect(nullablePointEq(new Point(1, 2), null)).toBe(false);
      expect(nullablePointEq(null, new Point(1, 2))).toBe(false);
      expect(nullablePointEq(new Point(1, 2), new Point(1, 2))).toBe(true);

      const arrayPointEq = EqualityComparer.forArray(pointEq);
      expect(arrayPointEq([new Point(1, 2)], [new Point(1, 2)])).toBe(true);
      expect(arrayPointEq([new Point(1, 2)], [new Point(1, 3)])).toBe(false);
      expect(arrayPointEq([new Point(1, 2)], [])).toBe(false);

      const strictArrayEq = EqualityComparer.forArray<number>();
      expect(strictArrayEq([1, NaN], [1, NaN])).toBe(true);
      expect(strictArrayEq([1, 2], [1, 3])).toBe(false);
    });
  });

  describe('type guards [G1] and custom AbstractIncrementalValue subclasses', () => {
    const context = new IncrementalContext();
    const w = new WritableValue(context, 1);
    const c = new ComputedValue(context, (reader) => w.read(reader) * 2);
    const k = new ConstantValue(5);
    const nonValues = [null, undefined, 0, 1, NaN, 'hello', {}, [], () => {}, Symbol('s')];

    it('[G1] WritableValue.is matches only WritableValue instances', () => {
      expect(WritableValue.is(w)).toBe(true);
      expect(WritableValue.is(c)).toBe(false);
      expect(WritableValue.is(k)).toBe(false);
      for (const item of nonValues) {
        expect(WritableValue.is(item)).toBe(false);
      }
    });

    it('[G1] ComputedValue.is matches only ComputedValue instances', () => {
      expect(ComputedValue.is(c)).toBe(true);
      expect(ComputedValue.is(w)).toBe(false);
      expect(ComputedValue.is(k)).toBe(false);
      for (const item of nonValues) {
        expect(ComputedValue.is(item)).toBe(false);
      }
    });

    it('[G1] ConstantValue.is matches only ConstantValue instances', () => {
      expect(ConstantValue.is(k)).toBe(true);
      expect(ConstantValue.is(w)).toBe(false);
      expect(ConstantValue.is(c)).toBe(false);
      for (const item of nonValues) {
        expect(ConstantValue.is(item)).toBe(false);
      }
    });

    it('[G1] AbstractIncrementalValue.is matches stateful subclasses and supports custom subclasses', () => {
      class StaticContextValue extends AbstractIncrementalValue<number> {
        private readonly _val: number;
        public constructor(ctx: IncrementalContext, val: number) {
          super(ctx);
          this._val = val;
        }
        public getName(): string {
          return 'StaticContextValue';
        }
        public _evaluateWithoutCapture(): number {
          return this._val;
        }
      }

      const custom = new StaticContextValue(context, 99);
      expect(AbstractIncrementalValue.is(w)).toBe(true);
      expect(AbstractIncrementalValue.is(c)).toBe(true);
      expect(AbstractIncrementalValue.is(custom)).toBe(true);
      expect(AbstractIncrementalValue.is(k)).toBe(false);
      expect(custom.map((n) => n + 1).read(undefined)).toBe(100);
      expect(custom.getLastChangedRevision().getContext()).toBe(context);
      for (const item of nonValues) {
        expect(AbstractIncrementalValue.is(item)).toBe(false);
      }
    });
  });
});
