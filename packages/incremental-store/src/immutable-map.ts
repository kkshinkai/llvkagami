function smi(i32: number): number {
  return ((i32 >>> 1) & 0x40000000) | (i32 & 0xbfffffff);
}

const defaultValueOf = Object.prototype.valueOf;

function hash(input: unknown): number {
  if (input === null || input === undefined) {
    return hashNullish(input);
  }

  if (
    (typeof input === 'object' || typeof input === 'function') &&
    typeof (input as { hashCode?: unknown }).hashCode === 'function'
  ) {
    return smi((input as { hashCode(self: unknown): number }).hashCode(input));
  }

  const v = valueOf(input);

  if (v === null || v === undefined) {
    return hashNullish(v);
  }

  switch (typeof v) {
    case 'boolean':
      return v ? 0x42108421 : 0x42108420;
    case 'number':
      return hashNumber(v);
    case 'string':
      return cachedHashString(v);
    case 'object':
    case 'function':
      return hashJsObject(v);
    case 'symbol':
      return hashSymbol(v);
    case 'bigint':
      return hashString(v.toString());
    default:
      throw new Error(`Value type ${typeof v} cannot be hashed.`);
  }
}

function hashNullish(nullish: null | undefined): number {
  return nullish === null ? 0x42108422 : 0x42108423;
}

function hashNumber(n: number): number {
  if (n !== n || n === Infinity || n === -Infinity) {
    return 0;
  }
  let hashed = n | 0;
  if (hashed !== n) {
    hashed ^= n * 0xffffffff;
  }
  let remaining = n;
  while (remaining > 0xffffffff) {
    remaining /= 0xffffffff;
    hashed ^= remaining;
  }
  return smi(hashed);
}

function cachedHashString(str: string): number {
  let hashed = stringHashCache[str];
  if (hashed === undefined) {
    hashed = hashString(str);
    if (stringHashCacheCount === STRING_HASH_CACHE_SIZE) {
      stringHashCacheCount = 0;
      stringHashCache = Object.create(null) as Record<string, number>;
    }
    stringHashCache[str] = hashed;
    stringHashCacheCount++;
  }
  return hashed;
}

function hashString(str: string): number {
  let hashed = 0;
  for (let i = 0; i < str.length; i++) {
    hashed = (31 * hashed + str.charCodeAt(i)) | 0;
  }
  return smi(hashed);
}

function hashSymbol(sym: symbol): number {
  let hashed = symbolMap[sym];
  if (hashed !== undefined) {
    return hashed;
  }
  hashed = nextHash();
  symbolMap[sym] = hashed;
  return hashed;
}

function hashJsObject(obj: object): number {
  let hashed = objectHashWeakMap.get(obj);
  if (hashed !== undefined) {
    return hashed;
  }
  hashed = nextHash();
  objectHashWeakMap.set(obj, hashed);
  return hashed;
}

function valueOf(input: unknown): unknown {
  if (
    (typeof input === 'object' || typeof input === 'function') &&
    input !== null &&
    (input as { valueOf?: unknown }).valueOf !== defaultValueOf &&
    typeof (input as { valueOf?: unknown }).valueOf === 'function'
  ) {
    return (input as { valueOf(self: unknown): unknown }).valueOf(input);
  }
  return input;
}

function nextHash(): number {
  const generated = ++objectHashUid;
  if (objectHashUid & 0x40000000) {
    objectHashUid = 0;
  }
  return generated;
}

const objectHashWeakMap = new WeakMap<object, number>();
const symbolMap: Record<symbol, number> = Object.create(null) as Record<symbol, number>;
let objectHashUid = 0;

// Null-prototype object so keys named after `Object.prototype` properties ('constructor',
// 'toString', '__proto__', etc.) miss the cache rather than reading inherited properties.
let stringHashCache: Record<string, number> = Object.create(null) as Record<string, number>;
let stringHashCacheCount = 0;
const STRING_HASH_CACHE_SIZE = 24_000;

const SHIFT = 5;
const SIZE = 1 << SHIFT;
const MASK = SIZE - 1;
const MAX_ARRAY_MAP_SIZE = SIZE / 4;
const MAX_BITMAP_INDEXED_SIZE = SIZE / 2;
const MIN_HASH_ARRAY_MAP_SIZE = SIZE / 4;

const NOT_SET: unique symbol = Symbol('NOT_SET');
type NotSet = typeof NOT_SET;

interface BooleanRef {
  value: boolean;
}

function makeRef(): BooleanRef {
  return { value: false };
}

function setRef(ref?: BooleanRef): void {
  if (ref !== undefined) {
    ref.value = true;
  }
}

function copyArray<T>(arr: readonly T[], offset = 0): T[] {
  return arr.slice(offset);
}

// Key equality follows SameValueZero (matching `Map` and upstream Immutable.js):
// `NaN` equals `NaN`, and `+0` equals `-0`.
function sameValueZero(a: unknown, b: unknown): boolean {
  return a === b || (a !== a && b !== b);
}

class OwnerId {}

/**
 * Persistent immutable Hash Array Mapped Trie (HAMT) map backing `AtomMap`.
 *
 * @internal
 */
export class ImmutableMap<K, V> implements Iterable<[K, V]> {
  /** @internal */
  public _root: MapNode<K, V> | undefined;
  public size!: number;
  /** @internal */
  public _ownerId: OwnerId | undefined;
  /** @internal */
  public _hash: number | undefined;
  /** @internal */
  public _altered!: boolean;

  public constructor(value?: Iterable<readonly [K, V]> | null) {
    if (value === undefined || value === null) {
      return emptyMap<K, V>();
    }
    if (value instanceof ImmutableMap) {
      return value as ImmutableMap<K, V>;
    }
    return emptyMap<K, V>().withMutations((map) => {
      for (const [k, v] of value) {
        map.set(k, v);
      }
    });
  }

  public has(k: K): boolean {
    return this._root !== undefined && this._root.get(0, undefined, k, NOT_SET) !== NOT_SET;
  }

  public get(k: K): V | undefined;
  public get<TDefault>(k: K, notSetValue: TDefault): V | TDefault;
  public get<TDefault>(k: K, notSetValue?: TDefault): V | TDefault | undefined {
    if (this._root === undefined) {
      return notSetValue;
    }
    const found = this._root.get(0, undefined, k, NOT_SET);
    return found === NOT_SET ? notSetValue : found;
  }

  public set(k: K, v: V): ImmutableMap<K, V> {
    return updateMap(this, k, v);
  }

  public delete(k: K): ImmutableMap<K, V> {
    return updateMap(this, k, NOT_SET);
  }

  public deleteAll(keys: Iterable<K>): ImmutableMap<K, V> {
    return this.withMutations((map) => {
      for (const key of keys) {
        map.delete(key);
      }
    });
  }

  /** @internal */
  public _ensureOwner(ownerId: OwnerId | undefined): this {
    if (ownerId === this._ownerId) {
      return this;
    }
    if (ownerId === undefined) {
      if (this.size === 0) {
        return emptyMap<K, V>() as this;
      }
      this._ownerId = undefined;
      this._altered = false;
      return this;
    }
    return makeMap(this.size, this._root, ownerId, this._hash) as this;
  }

  public withMutations(fn: (mutable: this) => void): this {
    const mutable = this.asMutable();
    fn(mutable);
    return mutable.wasAltered() ? mutable._ensureOwner(this._ownerId) : this;
  }

  /** @internal */
  public wasAltered(): boolean {
    return this._altered;
  }

  /** @internal */
  public asMutable(): this {
    return this._ownerId !== undefined ? this : this._ensureOwner(new OwnerId());
  }

  public [Symbol.iterator](): Iterator<[K, V]> {
    return new MapIterator<K, V, [K, V]>(this, ITERATE_ENTRIES, false);
  }

  public entries(): Iterable<[K, V]> {
    return new MapIterator<K, V, [K, V]>(this, ITERATE_ENTRIES, false);
  }

  public keys(): Iterable<K> {
    return new MapIterator<K, V, K>(this, ITERATE_KEYS, false);
  }

  public values(): Iterable<V> {
    return new MapIterator<K, V, V>(this, ITERATE_VALUES, false);
  }
}

type MapNode<K, V> =
  | ArrayMapNode<K, V>
  | BitmapIndexedNode<K, V>
  | HashArrayMapNode<K, V>
  | HashCollisionNode<K, V>
  | ValueNode<K, V>;

class ArrayMapNode<K, V> {
  public ownerId: OwnerId | undefined;
  public entries: [K, V][];

  public constructor(ownerId: OwnerId | undefined, entries: [K, V][]) {
    this.ownerId = ownerId;
    this.entries = entries;
  }

  public get(
    _shift: number,
    _keyHash: number | undefined,
    key: K,
    notSetValue: V | NotSet
  ): V | NotSet {
    const entries = this.entries;
    for (let i = 0, len = entries.length; i < len; i++) {
      if (sameValueZero(key, entries[i][0])) {
        return entries[i][1];
      }
    }
    return notSetValue;
  }

  public update(
    ownerId: OwnerId | undefined,
    _shift: number,
    _keyHash: number | undefined,
    key: K,
    value: V | NotSet,
    didChangeSize?: BooleanRef,
    didAlter?: BooleanRef
  ): MapNode<K, V> | undefined {
    const removed = value === NOT_SET;

    const entries = this.entries;
    let idx = 0;
    const len = entries.length;
    for (; idx < len; idx++) {
      if (sameValueZero(key, entries[idx][0])) {
        break;
      }
    }
    const exists = idx < len;

    if (exists ? entries[idx][1] === value : removed) {
      return this;
    }

    setRef(didAlter);
    if (removed || !exists) {
      setRef(didChangeSize);
    }

    if (removed && entries.length === 1) {
      return undefined;
    }

    if (!exists && !removed && entries.length >= MAX_ARRAY_MAP_SIZE) {
      return createNodes(ownerId, entries, key, value);
    }

    const isEditable = ownerId !== undefined && ownerId === this.ownerId;
    const newEntries = isEditable ? entries : copyArray(entries);

    if (exists) {
      if (removed) {
        if (idx === len - 1) {
          newEntries.pop();
        } else {
          newEntries[idx] = newEntries.pop()!;
        }
      } else {
        newEntries[idx] = [key, value];
      }
    } else if (!removed) {
      newEntries.push([key, value]);
    }

    if (isEditable) {
      this.entries = newEntries;
      return this;
    }

    return new ArrayMapNode(ownerId, newEntries);
  }
}

class BitmapIndexedNode<K, V> {
  public ownerId: OwnerId | undefined;
  public bitmap: number;
  public nodes: MapNode<K, V>[];

  public constructor(ownerId: OwnerId | undefined, bitmap: number, nodes: MapNode<K, V>[]) {
    this.ownerId = ownerId;
    this.bitmap = bitmap;
    this.nodes = nodes;
  }

  public get(
    shift: number,
    keyHash: number | undefined,
    key: K,
    notSetValue: V | NotSet
  ): V | NotSet {
    const resolvedHash = keyHash === undefined ? hash(key) : keyHash;
    const bit = 1 << ((shift === 0 ? resolvedHash : resolvedHash >>> shift) & MASK);
    const bitmap = this.bitmap;
    return (bitmap & bit) === 0
      ? notSetValue
      : this.nodes[popCount(bitmap & (bit - 1))].get(
          shift + SHIFT,
          resolvedHash,
          key,
          notSetValue
        );
  }

  public update(
    ownerId: OwnerId | undefined,
    shift: number,
    keyHash: number | undefined,
    key: K,
    value: V | NotSet,
    didChangeSize?: BooleanRef,
    didAlter?: BooleanRef
  ): MapNode<K, V> | undefined {
    const resolvedHash = keyHash === undefined ? hash(key) : keyHash;
    const keyHashFrag = (shift === 0 ? resolvedHash : resolvedHash >>> shift) & MASK;
    const bit = 1 << keyHashFrag;
    const bitmap = this.bitmap;
    const exists = (bitmap & bit) !== 0;

    if (!exists && value === NOT_SET) {
      return this;
    }

    const idx = popCount(bitmap & (bit - 1));
    const nodes = this.nodes;
    const node = exists ? nodes[idx] : undefined;
    const newNode = updateNode(
      node,
      ownerId,
      shift + SHIFT,
      resolvedHash,
      key,
      value,
      didChangeSize,
      didAlter
    );

    if (newNode === node) {
      return this;
    }

    if (!exists && newNode !== undefined && nodes.length >= MAX_BITMAP_INDEXED_SIZE) {
      return expandNodes(ownerId, nodes, bitmap, keyHashFrag, newNode);
    }

    if (exists && newNode === undefined && nodes.length === 2 && isLeafNode(nodes[idx ^ 1])) {
      return nodes[idx ^ 1];
    }

    if (exists && newNode !== undefined && nodes.length === 1 && isLeafNode(newNode)) {
      return newNode;
    }

    const isEditable = ownerId !== undefined && ownerId === this.ownerId;
    const newBitmap = exists ? (newNode !== undefined ? bitmap : bitmap ^ bit) : bitmap | bit;
    const newNodes = exists
      ? newNode !== undefined
        ? setAt(nodes, idx, newNode, isEditable)
        : spliceOut(nodes, idx, isEditable)
      : spliceIn(nodes, idx, newNode!, isEditable);

    if (isEditable) {
      this.bitmap = newBitmap;
      this.nodes = newNodes;
      return this;
    }

    return new BitmapIndexedNode(ownerId, newBitmap, newNodes);
  }
}

class HashArrayMapNode<K, V> {
  public ownerId: OwnerId | undefined;
  public count: number;
  public nodes: (MapNode<K, V> | undefined)[];

  public constructor(
    ownerId: OwnerId | undefined,
    count: number,
    nodes: (MapNode<K, V> | undefined)[]
  ) {
    this.ownerId = ownerId;
    this.count = count;
    this.nodes = nodes;
  }

  public get(
    shift: number,
    keyHash: number | undefined,
    key: K,
    notSetValue: V | NotSet
  ): V | NotSet {
    const resolvedHash = keyHash === undefined ? hash(key) : keyHash;
    const idx = (shift === 0 ? resolvedHash : resolvedHash >>> shift) & MASK;
    const node = this.nodes[idx];
    return node !== undefined
      ? node.get(shift + SHIFT, resolvedHash, key, notSetValue)
      : notSetValue;
  }

  public update(
    ownerId: OwnerId | undefined,
    shift: number,
    keyHash: number | undefined,
    key: K,
    value: V | NotSet,
    didChangeSize?: BooleanRef,
    didAlter?: BooleanRef
  ): MapNode<K, V> | undefined {
    const resolvedHash = keyHash === undefined ? hash(key) : keyHash;
    const idx = (shift === 0 ? resolvedHash : resolvedHash >>> shift) & MASK;
    const removed = value === NOT_SET;
    const nodes = this.nodes;
    const node = nodes[idx];

    if (removed && node === undefined) {
      return this;
    }

    const newNode = updateNode(
      node,
      ownerId,
      shift + SHIFT,
      resolvedHash,
      key,
      value,
      didChangeSize,
      didAlter
    );
    if (newNode === node) {
      return this;
    }

    let newCount = this.count;
    if (node === undefined) {
      newCount++;
    } else if (newNode === undefined) {
      newCount--;
      if (newCount < MIN_HASH_ARRAY_MAP_SIZE) {
        return packNodes(ownerId, nodes, newCount, idx);
      }
    }

    const isEditable = ownerId !== undefined && ownerId === this.ownerId;
    const newNodes = setAt(nodes, idx, newNode, isEditable);

    if (isEditable) {
      this.count = newCount;
      this.nodes = newNodes;
      return this;
    }

    return new HashArrayMapNode(ownerId, newCount, newNodes);
  }
}

class HashCollisionNode<K, V> {
  public ownerId: OwnerId | undefined;
  public keyHash: number;
  public entries: [K, V][];

  public constructor(ownerId: OwnerId | undefined, keyHash: number, entries: [K, V][]) {
    this.ownerId = ownerId;
    this.keyHash = keyHash;
    this.entries = entries;
  }

  public get(
    _shift: number,
    _keyHash: number | undefined,
    key: K,
    notSetValue: V | NotSet
  ): V | NotSet {
    const entries = this.entries;
    for (let i = 0, len = entries.length; i < len; i++) {
      if (sameValueZero(key, entries[i][0])) {
        return entries[i][1];
      }
    }
    return notSetValue;
  }

  public update(
    ownerId: OwnerId | undefined,
    shift: number,
    keyHash: number | undefined,
    key: K,
    value: V | NotSet,
    didChangeSize?: BooleanRef,
    didAlter?: BooleanRef
  ): MapNode<K, V> {
    const resolvedHash = keyHash === undefined ? hash(key) : keyHash;
    const removed = value === NOT_SET;

    if (resolvedHash !== this.keyHash) {
      if (removed) {
        return this;
      }
      setRef(didAlter);
      setRef(didChangeSize);
      return mergeIntoNode(this, ownerId, shift, resolvedHash, [key, value]);
    }

    const entries = this.entries;
    let idx = 0;
    const len = entries.length;
    for (; idx < len; idx++) {
      if (sameValueZero(key, entries[idx][0])) {
        break;
      }
    }
    const exists = idx < len;

    if (exists ? entries[idx][1] === value : removed) {
      return this;
    }

    setRef(didAlter);
    if (removed || !exists) {
      setRef(didChangeSize);
    }

    if (removed && len === 2) {
      return new ValueNode(ownerId, this.keyHash, entries[idx ^ 1]);
    }

    const isEditable = ownerId !== undefined && ownerId === this.ownerId;
    const newEntries = isEditable ? entries : copyArray(entries);

    if (exists) {
      if (removed) {
        if (idx === len - 1) {
          newEntries.pop();
        } else {
          newEntries[idx] = newEntries.pop()!;
        }
      } else {
        newEntries[idx] = [key, value];
      }
    } else if (!removed) {
      newEntries.push([key, value]);
    }

    if (isEditable) {
      this.entries = newEntries;
      return this;
    }

    return new HashCollisionNode(ownerId, this.keyHash, newEntries);
  }
}

class ValueNode<K, V> {
  public ownerId: OwnerId | undefined;
  public keyHash: number | undefined;
  public entry: [K, V];

  public constructor(ownerId: OwnerId | undefined, keyHash: number | undefined, entry: [K, V]) {
    this.ownerId = ownerId;
    this.keyHash = keyHash;
    this.entry = entry;
  }

  public get(
    _shift: number,
    _keyHash: number | undefined,
    key: K,
    notSetValue: V | NotSet
  ): V | NotSet {
    return sameValueZero(key, this.entry[0]) ? this.entry[1] : notSetValue;
  }

  public update(
    ownerId: OwnerId | undefined,
    shift: number,
    keyHash: number | undefined,
    key: K,
    value: V | NotSet,
    didChangeSize?: BooleanRef,
    didAlter?: BooleanRef
  ): MapNode<K, V> | undefined {
    const removed = value === NOT_SET;
    const keyMatch = sameValueZero(key, this.entry[0]);
    if (keyMatch ? value === this.entry[1] : removed) {
      return this;
    }

    setRef(didAlter);

    if (removed) {
      setRef(didChangeSize);
      return undefined;
    }

    if (keyMatch) {
      if (ownerId !== undefined && ownerId === this.ownerId) {
        this.entry[1] = value;
        return this;
      }
      return new ValueNode(ownerId, this.keyHash, [key, value]);
    }

    setRef(didChangeSize);
    return mergeIntoNode(this, ownerId, shift, keyHash ?? hash(key), [key, value]);
  }
}

interface IteratorStackFrame<K, V> {
  node: MapNode<K, V>;
  index: number;
  prev: IteratorStackFrame<K, V> | undefined;
}

function createIteratorFrame<K, V>(
  node: MapNode<K, V>,
  prev?: IteratorStackFrame<K, V>
): IteratorStackFrame<K, V> {
  return {
    node,
    index: 0,
    prev,
  };
}

const ITERATE_KEYS = 0;
const ITERATE_VALUES = 1;
const ITERATE_ENTRIES = 2;

type IterationType = typeof ITERATE_KEYS | typeof ITERATE_VALUES | typeof ITERATE_ENTRIES;

class MapIterator<K, V, TResult> implements Iterator<TResult>, Iterable<TResult> {
  private _stack: IteratorStackFrame<K, V> | undefined;
  private readonly _type: IterationType;
  private readonly _reverse: boolean;

  public constructor(map: ImmutableMap<K, V>, type: IterationType, reverse: boolean) {
    this._type = type;
    this._reverse = reverse;
    this._stack = map._root !== undefined ? createIteratorFrame(map._root) : undefined;
  }

  public [Symbol.iterator](): Iterator<TResult> {
    return this;
  }

  public next(): IteratorResult<TResult> {
    const type = this._type;
    let stack = this._stack;
    while (stack !== undefined) {
      const node = stack.node;
      const index = stack.index++;
      if (node instanceof ValueNode) {
        if (index === 0) {
          return formatIteratorValue<K, V, TResult>(type, node.entry);
        }
      } else if (node instanceof ArrayMapNode || node instanceof HashCollisionNode) {
        const maxIndex = node.entries.length - 1;
        if (index <= maxIndex) {
          return formatIteratorValue<K, V, TResult>(
            type,
            node.entries[this._reverse ? maxIndex - index : index]
          );
        }
      } else {
        const maxIndex = node.nodes.length - 1;
        if (index <= maxIndex) {
          const subNode = node.nodes[this._reverse ? maxIndex - index : index];
          if (subNode !== undefined) {
            if (subNode instanceof ValueNode) {
              return formatIteratorValue<K, V, TResult>(type, subNode.entry);
            }
            stack = this._stack = createIteratorFrame(subNode, stack);
          }
          continue;
        }
      }
      stack = this._stack = stack.prev;
    }
    return iteratorDone();
  }
}

function formatIteratorValue<K, V, TResult>(
  type: IterationType,
  entry: [K, V]
): IteratorResult<TResult> {
  const value = (
    type === ITERATE_KEYS ? entry[0] : type === ITERATE_VALUES ? entry[1] : [entry[0], entry[1]]
  ) as TResult;
  return { value, done: false };
}

/**
 * @internal
 */
export function iteratorDone(): IteratorReturnResult<undefined> {
  return { value: undefined, done: true };
}

function makeMap<K, V>(
  size: number,
  root?: MapNode<K, V>,
  ownerId?: OwnerId,
  hashCode?: number
): ImmutableMap<K, V> {
  const map = Object.create(ImmutableMap.prototype) as ImmutableMap<K, V>;
  map.size = size;
  map._root = root;
  map._ownerId = ownerId;
  map._hash = hashCode;
  map._altered = false;
  return map;
}

let EMPTY_MAP: ImmutableMap<unknown, unknown> | undefined;

/**
 * Returns the shared empty `ImmutableMap` singleton.
 *
 * @internal
 */
export function emptyMap<K, V>(): ImmutableMap<K, V> {
  if (EMPTY_MAP === undefined) {
    EMPTY_MAP = makeMap(0);
  }
  return EMPTY_MAP as ImmutableMap<K, V>;
}

function updateMap<K, V>(map: ImmutableMap<K, V>, k: K, v: V | NotSet): ImmutableMap<K, V> {
  let newRoot: MapNode<K, V> | undefined;
  let newSize: number;
  if (map._root === undefined) {
    if (v === NOT_SET) {
      return map;
    }
    newSize = 1;
    newRoot = new ArrayMapNode(map._ownerId, [[k, v]]);
  } else {
    const didChangeSize = makeRef();
    const didAlter = makeRef();
    newRoot = updateNode(map._root, map._ownerId, 0, undefined, k, v, didChangeSize, didAlter);
    if (!didAlter.value) {
      return map;
    }
    newSize = map.size + (didChangeSize.value ? (v === NOT_SET ? -1 : 1) : 0);
  }
  if (map._ownerId !== undefined) {
    map.size = newSize;
    map._root = newRoot;
    map._hash = undefined;
    map._altered = true;
    return map;
  }
  return newRoot !== undefined ? makeMap(newSize, newRoot) : emptyMap();
}

function updateNode<K, V>(
  node: MapNode<K, V> | undefined,
  ownerId: OwnerId | undefined,
  shift: number,
  keyHash: number | undefined,
  key: K,
  value: V | NotSet,
  didChangeSize?: BooleanRef,
  didAlter?: BooleanRef
): MapNode<K, V> | undefined {
  if (node === undefined) {
    if (value === NOT_SET) {
      return undefined;
    }
    setRef(didAlter);
    setRef(didChangeSize);
    return new ValueNode(ownerId, keyHash, [key, value]);
  }
  return node.update(ownerId, shift, keyHash, key, value, didChangeSize, didAlter);
}

function isLeafNode<K, V>(node: MapNode<K, V>): boolean {
  return node instanceof ValueNode || node instanceof HashCollisionNode;
}

function mergeIntoNode<K, V>(
  node: ValueNode<K, V> | HashCollisionNode<K, V>,
  ownerId: OwnerId | undefined,
  shift: number,
  keyHash: number,
  entry: [K, V]
): MapNode<K, V> {
  const existingHash =
    node.keyHash ?? hash(node instanceof ValueNode ? node.entry[0] : undefined);
  if (existingHash === keyHash) {
    if (node instanceof HashCollisionNode) {
      return new HashCollisionNode(ownerId, keyHash, [...node.entries, entry]);
    }
    return new HashCollisionNode(ownerId, keyHash, [node.entry, entry]);
  }

  const idx1 = (shift === 0 ? existingHash : existingHash >>> shift) & MASK;
  const idx2 = (shift === 0 ? keyHash : keyHash >>> shift) & MASK;

  let nodes: MapNode<K, V>[];
  if (idx1 === idx2) {
    nodes = [mergeIntoNode(node, ownerId, shift + SHIFT, keyHash, entry)];
  } else {
    const newNode = new ValueNode(ownerId, keyHash, entry);
    nodes = idx1 < idx2 ? [node, newNode] : [newNode, node];
  }

  return new BitmapIndexedNode(ownerId, (1 << idx1) | (1 << idx2), nodes);
}

function createNodes<K, V>(
  ownerId: OwnerId | undefined,
  entries: readonly [K, V][],
  key: K,
  value: V
): MapNode<K, V> {
  const editableOwner = ownerId ?? new OwnerId();
  let node: MapNode<K, V> = new ValueNode(editableOwner, hash(key), [key, value]);
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    node = node.update(editableOwner, 0, undefined, entry[0], entry[1])!;
  }
  return node;
}

function packNodes<K, V>(
  ownerId: OwnerId | undefined,
  nodes: readonly (MapNode<K, V> | undefined)[],
  count: number,
  excluding: number
): BitmapIndexedNode<K, V> {
  let bitmap = 0;
  let packedIdx = 0;
  const packedNodes = new Array<MapNode<K, V>>(count);
  for (let i = 0, bit = 1, len = nodes.length; i < len; i++, bit <<= 1) {
    const node = nodes[i];
    if (node !== undefined && i !== excluding) {
      bitmap |= bit;
      packedNodes[packedIdx++] = node;
    }
  }
  return new BitmapIndexedNode(ownerId, bitmap, packedNodes);
}

function expandNodes<K, V>(
  ownerId: OwnerId | undefined,
  nodes: readonly MapNode<K, V>[],
  bitmap: number,
  including: number,
  node: MapNode<K, V>
): HashArrayMapNode<K, V> {
  let count = 0;
  let remainingBitmap = bitmap;
  const expandedNodes = new Array<MapNode<K, V> | undefined>(SIZE);
  for (let i = 0; remainingBitmap !== 0; i++, remainingBitmap >>>= 1) {
    expandedNodes[i] = remainingBitmap & 1 ? nodes[count++] : undefined;
  }
  expandedNodes[including] = node;
  return new HashArrayMapNode(ownerId, count + 1, expandedNodes);
}

function popCount(x: number): number {
  let v = x;
  v -= (v >> 1) & 0x55555555;
  v = (v & 0x33333333) + ((v >> 2) & 0x33333333);
  v = (v + (v >> 4)) & 0x0f0f0f0f;
  v += v >> 8;
  v += v >> 16;
  return v & 0x7f;
}

function setAt<T>(array: T[], idx: number, val: T, canEdit: boolean): T[] {
  const newArray = canEdit ? array : copyArray(array);
  newArray[idx] = val;
  return newArray;
}

function spliceIn<T>(array: T[], idx: number, val: T, canEdit: boolean): T[] {
  const newLen = array.length + 1;
  if (canEdit && idx + 1 === newLen) {
    array[idx] = val;
    return array;
  }
  const newArray = new Array<T>(newLen);
  let after = 0;
  for (let i = 0; i < newLen; i++) {
    if (i === idx) {
      newArray[i] = val;
      after = -1;
    } else {
      newArray[i] = array[i + after];
    }
  }
  return newArray;
}

function spliceOut<T>(array: T[], idx: number, canEdit: boolean): T[] {
  const newLen = array.length - 1;
  if (canEdit && idx === newLen) {
    array.pop();
    return array;
  }
  const newArray = new Array<T>(newLen);
  let after = 0;
  for (let i = 0; i < newLen; i++) {
    if (i === idx) {
      after = 1;
    }
    newArray[i] = array[i + after];
  }
  return newArray;
}
