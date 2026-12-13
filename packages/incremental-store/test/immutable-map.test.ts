import { describe, expect, it } from 'vitest';
import { emptyMap, ImmutableMap } from '../src/immutable-map.js';

describe('ImmutableMap (IM)', () => {
  it('[IM1] set returns a new map and leaves the original unchanged', () => {
    const map = new ImmutableMap([['key', 'value']]);
    const next = map.set('key', 'newValue');

    expect(next.get('key')).toBe('newValue');
    expect(map.get('key')).toBe('value');

    const withExtra = map.set('other', 'x');
    expect(withExtra.size).toBe(2);
    expect(map.size).toBe(1);
  });

  it('[IM1] delete returns a new map without the key, leaving the original unchanged', () => {
    const map = new ImmutableMap([
      ['a', 1],
      ['b', 2],
    ]);
    const next = map.delete('a');

    expect(next.size).toBe(1);
    expect(next.get('a')).toBeUndefined();
    expect(next.has('a')).toBe(false);
    expect(next.get('b')).toBe(2);
    expect(next.has('b')).toBe(true);

    expect(map.size).toBe(2);
    expect(map.get('a')).toBe(1);
  });

  it('[IM2] get returns the value, undefined for missing keys, or notSetValue', () => {
    const map = new ImmutableMap<string, number | undefined>([
      ['a', 1],
      ['undef', undefined],
    ]);

    expect(map.get('a')).toBe(1);
    expect(map.get('missing')).toBeUndefined();
    expect(map.get('missing', 42)).toBe(42);
    expect(map.get('a', 42)).toBe(1);
    expect(map.has('undef')).toBe(true);
    expect(map.get('undef', 42)).toBeUndefined();
    expect(map.has('missing')).toBe(false);
  });

  it('[IM2] emptyMap has zero size and returns the shared singleton', () => {
    const empty1 = emptyMap<string, number>();
    const empty2 = emptyMap<string, number>();
    expect(empty1).toBe(empty2);
    expect(empty1.size).toBe(0);
    expect(empty1.get('anything')).toBeUndefined();
  });

  it('[IM3] object keys (including null-prototype objects) and symbols are hashed by identity', () => {
    const obj1 = { id: 1 };
    const obj2 = { id: 2 };
    const nullProto = Object.create(null) as object;
    const sym = Symbol('k');

    let map = new ImmutableMap<object | symbol, string>();
    map = map.set(obj1, 'first');
    map = map.set(obj2, 'second');
    map = map.set(nullProto, 'nullProto');
    map = map.set(sym, 'symbol');

    expect(map.size).toBe(4);
    expect(map.get(obj1)).toBe('first');
    expect(map.get(obj2)).toBe('second');
    expect(map.get(nullProto)).toBe('nullProto');
    expect(map.get(sym)).toBe('symbol');
    expect(map.get({ id: 1 })).toBeUndefined();
  });

  it('[IM3] supports custom hashCode objects including hash collisions', () => {
    class CollidingKey {
      public readonly label: string;
      public constructor(label: string) {
        this.label = label;
      }
      public hashCode(): number {
        return 777;
      }
    }

    const k1 = new CollidingKey('one');
    const k2 = new CollidingKey('two');
    const k3 = new CollidingKey('three');

    let map = new ImmutableMap<CollidingKey, number>();
    map = map.set(k1, 1).set(k2, 2).set(k3, 3);
    expect(map.size).toBe(3);
    expect(map.get(k1)).toBe(1);
    expect(map.get(k2)).toBe(2);
    expect(map.get(k3)).toBe(3);

    map = map.delete(k2);
    expect(map.size).toBe(2);
    expect(map.get(k2)).toBeUndefined();
    expect(map.get(k1)).toBe(1);
    expect(map.get(k3)).toBe(3);

    map = map.delete(k1);
    expect(map.size).toBe(1);
    expect(map.get(k3)).toBe(3);
  });

  it('[IM3] duplicate keys in constructor keep the last value', () => {
    const map = new ImmutableMap([
      ['a', 1],
      ['a', 2],
      ['a', 3],
    ]);
    expect(map.size).toBe(1);
    expect(map.get('a')).toBe(3);
  });

  it('[IM3] string keys named after Object.prototype members and SameValueZero numbers work', () => {
    const keys = [
      'a',
      'b',
      'c',
      'd',
      'e',
      'f',
      'g',
      'h',
      'constructor',
      'toString',
      '__proto__',
      'hasOwnProperty',
      '',
    ];
    let strMap = new ImmutableMap<string, number>();
    keys.forEach((key, idx) => {
      strMap = strMap.set(key, idx);
    });
    expect(strMap.size).toBe(keys.length);
    keys.forEach((key, idx) => {
      expect(strMap.get(key)).toBe(idx);
    });

    let numMap = new ImmutableMap<number, string>();
    numMap = numMap.set(0, 'zero').set(Number.NaN, 'nan');
    expect(numMap.get(-0)).toBe('zero');
    expect(numMap.set(-0, 'neg').size).toBe(2);
    expect(numMap.get(Number.NaN)).toBe('nan');
  });

  it('[IM4] withMutations batches changes and returns same instance when unaltered', () => {
    const map = new ImmutableMap([['a', 1]]);
    const updated = map.withMutations((mutable) => {
      mutable.set('b', 2);
      mutable.set('c', 3);
      mutable.delete('a');
    });

    expect(updated.size).toBe(2);
    expect(updated.get('a')).toBeUndefined();
    expect(updated.get('b')).toBe(2);
    expect(updated.get('c')).toBe(3);
    expect(map.size).toBe(1);

    const same = map.withMutations(() => {});
    expect(same).toBe(map);
  });

  it('[IM5] deleteAll removes all specified keys', () => {
    const map = new ImmutableMap([
      ['a', 1],
      ['b', 2],
      ['c', 3],
    ]);
    const smaller = map.deleteAll(['a', 'c', 'missing']);
    expect(smaller.size).toBe(1);
    expect(smaller.get('b')).toBe(2);
    expect(smaller.get('a')).toBeUndefined();
  });

  it('[IM6] entries, keys, values, iteration, and deep tries are consistent', () => {
    let map = new ImmutableMap<number, number>();
    for (let i = 0; i < 300; i++) {
      map = map.set(i, i * 2);
    }
    expect(map.size).toBe(300);
    for (let i = 0; i < 300; i++) {
      expect(map.get(i)).toBe(i * 2);
    }
    const entries = Array.from(map.entries());
    expect(entries).toHaveLength(300);
    expect(Array.from(map)).toEqual(entries);
    expect(new Set(map.keys()).size).toBe(300);
    expect(new Set(map.values()).size).toBe(300);

    for (let i = 0; i < 290; i++) {
      map = map.delete(i);
    }
    expect(map.size).toBe(10);
    for (let i = 290; i < 300; i++) {
      expect(map.get(i)).toBe(i * 2);
    }
  });
});
