import { describe, expect, it } from 'vitest';
import { ArraySet } from '../src/array-set.js';
import { attach, detach, equals, haveParentsChanged } from '../src/helpers.js';
import {
  AbstractIncrementalValue,
  ComputedValue,
  ConstantValue,
  Reaction,
  WritableValue,
} from '../src/index.js';
import type { GraphChildNode } from '../src/types.js';

function createChild(): GraphChildNode {
  return {
    _parents: [],
    _parentEpochs: [],
    _parentSet: new ArraySet(),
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
      expect(haveParentsChanged(createChild())).toBe(false);
    });

    it('returns true when a parent epoch has changed', () => {
      const parent = new WritableValue(1, { name: 'parent' });
      const oldEpoch = parent.getLastChangedEpoch();

      const child = createChild();
      child._parents.push(parent);
      child._parentEpochs.push(oldEpoch);

      parent.set(2);
      expect(haveParentsChanged(child)).toBe(true);
    });

    it('returns true when any parent changed among multiple parents', () => {
      const parent1 = new WritableValue(1, { name: 'parent1' });
      const parent2 = new WritableValue(2, { name: 'parent2' });

      const child = createChild();
      child._parents.push(parent1, parent2);
      child._parentEpochs.push(parent1.getLastChangedEpoch(), parent2.getLastChangedEpoch());

      parent2.set(3);
      expect(haveParentsChanged(child)).toBe(true);
    });
  });

  describe('attach & detach [CAP7]', () => {
    it('adds and removes children cleanly', () => {
      const parent = new WritableValue(1, { name: 'parent' });
      const child = createChild();

      expect(parent._children.size()).toBe(0);
      attach(parent, child);
      expect(parent._children.size()).toBe(1);
      expect(Array.from(parent._children)).toContain(child);

      detach(parent, child);
      expect(parent._children.size()).toBe(0);
    });

    it('children set is empty unless something is actively listening', () => {
      const base = new WritableValue(1, { name: 'base' });
      expect(base._children.isEmpty()).toBe(true);

      const r = new Reaction((reader) => {
        base.read(reader);
      });
      r.start();
      expect(base._children.isEmpty()).toBe(false);

      r.stop();
      expect(base._children.isEmpty()).toBe(true);
    });
  });

  describe('equals [EQ1, EQ2]', () => {
    it('[EQ1] returns true for identical references and Object.is cases', () => {
      const obj = { a: 1 };
      expect(equals(obj, obj)).toBe(true);
      expect(equals(1, 1)).toBe(true);
      expect(equals(NaN, NaN)).toBe(true);
    });

    it('[EQ1] returns false for different values', () => {
      expect(equals(1, 2)).toBe(false);
      expect(equals({ id: 1 }, { id: 1 })).toBe(false);
    });

    it('[EQ1] consults the first value custom equals method', () => {
      const obj1 = {
        id: 1,
        equals: (other: any) => Boolean(other && other.id === 1),
      };
      const obj2 = { id: 1, name: 'test' };
      expect(equals(obj1, obj2)).toBe(true);
    });

    it('[EQ2] does not consult the second value equals method', () => {
      const obj1 = { id: 1 };
      const obj2 = { id: 1, equals: () => true };
      expect(equals(obj1, obj2)).toBe(false);
    });
  });

  describe('type guards [G1]', () => {
    const w = new WritableValue(1);
    const c = new ComputedValue((reader) => w.read(reader) * 2);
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

    it('[G1] AbstractIncrementalValue.is matches all incremental value subclasses', () => {
      expect(AbstractIncrementalValue.is(w)).toBe(true);
      expect(AbstractIncrementalValue.is(c)).toBe(true);
      expect(AbstractIncrementalValue.is(k)).toBe(true);
      for (const item of nonValues) {
        expect(AbstractIncrementalValue.is(item)).toBe(false);
      }
    });
  });
});
