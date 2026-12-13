import {
  ComputedValue,
  type IEquatable,
  type IncrementalContext,
  type IReader,
  type UNINITIALIZED,
  type ValueOptions,
  type WithDiff,
} from '@llvkagami/incremental-value';
import type { AnyRecord, IdOf } from './record.js';
import { intersectSets, type CollectionDiff } from './set-utils.js';

/**
 * Read-only secondary index mapping each distinct extracted property value `TKey` to the set of
 * record IDs currently holding that value.
 */
export type IndexMap<S extends AnyRecord, TKey> = ReadonlyMap<TKey, ReadonlySet<IdOf<S>>>;

/**
 * Incremental diff emitted by a {@link StoreIndex}, mapping each affected property value `TKey`
 * to the {@link CollectionDiff} of record IDs added to or removed from that value's bucket.
 */
export type IndexDiff<S extends AnyRecord, TKey> = ReadonlyMap<TKey, CollectionDiff<IdOf<S>>>;

function sameValueZero(a: unknown, b: unknown): boolean {
  return a === b || (a !== a && b !== b);
}

type QueryOperator = 'eq' | 'neq' | 'gt';

interface QueryClause<S extends AnyRecord> {
  readonly index: StoreIndex<S, any>;
  readonly operator: QueryOperator;
  readonly target: unknown;
}

/**
 * Reactive secondary index created via {@link StoreTable.index}.
 *
 * Extends {@link ComputedValue} directly so callers can invoke `get()`, `read(reader)`,
 * `readDiff(reader)`, `getDiffSince(revision)`, or `keepObserved(store)` without an extra wrapper,
 * while also exposing strongly typed criterion builders ({@link eq}, {@link neq}, {@link gt}) for
 * index-backed {@link StoreQuery} execution.
 *
 * Records for which the extractor returns `undefined` are omitted from the index. When the last
 * record holding a given key is updated or deleted, that key's bucket is removed from the map.
 */
export class StoreIndex<S extends AnyRecord, TKey> extends ComputedValue<
  IndexMap<S, TKey>,
  IndexDiff<S, TKey>
> {
  private readonly _recordType: S['type'];
  private readonly _extractor: (record: S) => TKey | undefined;

  public constructor(
    context: IncrementalContext,
    recordType: S['type'],
    extractor: (record: S) => TKey | undefined,
    compute: (
      reader: IReader,
      previousValue: IndexMap<S, TKey> | UNINITIALIZED
    ) => IndexMap<S, TKey> | WithDiff<IndexMap<S, TKey>, IndexDiff<S, TKey>>,
    options?: ValueOptions<IndexMap<S, TKey>, IndexDiff<S, TKey>>
  ) {
    super(context, compute, options);
    this._recordType = recordType;
    this._extractor = extractor;
  }

  /**
   * Returns the record `type` discriminator indexed by this `StoreIndex`.
   */
  public getRecordType(): S['type'] {
    return this._recordType;
  }

  /**
   * @internal
   */
  public _extract(record: S): TKey | undefined {
    return this._extractor(record);
  }

  /**
   * Creates an index-backed equality query matching records whose extracted value equals `value`
   * (using `SameValueZero`, matching JavaScript `Map` key semantics).
   */
  public eq(value: TKey): StoreQuery<S> {
    return StoreQuery._fromClause<S>({
      index: this,
      operator: 'eq',
      target: value,
    });
  }

  /**
   * Creates an index-backed inequality query matching records whose extracted value is defined
   * (not `undefined`) and does not equal `value`.
   */
  public neq(value: TKey): StoreQuery<S> {
    return StoreQuery._fromClause<S>({
      index: this,
      operator: 'neq',
      target: value,
    });
  }

  /**
   * Creates an index-backed greater-than query matching records whose extracted numeric value is
   * strictly greater than `value`. Statically restricted to numeric indexes.
   */
  public gt(this: StoreIndex<S, number>, value: number): StoreQuery<S> {
    return StoreQuery._fromClause<S>({
      index: this,
      operator: 'gt',
      target: value,
    });
  }
}

/**
 * Immutable conjunctive (`AND`) query over one or more {@link StoreIndex} instances of record type
 * `S`.
 *
 * Implements {@link IEquatable} so dynamic query expressions inside `table.ids(reader => ...)` or
 * `table.records(reader => ...)` automatically deduplicate when reactive inputs produce an
 * equivalent query.
 *
 * @example
 * ```ts
 * const stickies = store.table(StickyNote);
 * const byColor = stickies.index((note) => note.getColor());
 * const byX = stickies.index((note) => note.getX());
 *
 * const rightYellowNotes = stickies.records(() => byColor.eq('yellow').and(byX.gt(200)));
 * ```
 */
export class StoreQuery<S extends AnyRecord> implements IEquatable<StoreQuery<S>> {
  private static readonly _ALL = new StoreQuery<AnyRecord>([]);

  /**
   * Returns a match-all query for record type `S` with zero filter clauses.
   */
  public static all<S extends AnyRecord>(): StoreQuery<S> {
    return StoreQuery._ALL as unknown as StoreQuery<S>;
  }

  /**
   * Combines zero or more queries into a single conjunctive (`AND`) query.
   */
  public static and<S extends AnyRecord>(...queries: readonly StoreQuery<S>[]): StoreQuery<S> {
    if (queries.length === 0) {
      return StoreQuery.all<S>();
    }
    if (queries.length === 1) {
      return queries[0];
    }
    const clauses: QueryClause<S>[] = [];
    for (let i = 0; i < queries.length; i++) {
      const q = queries[i];
      for (let j = 0; j < q._clauses.length; j++) {
        clauses.push(q._clauses[j]);
      }
    }
    if (clauses.length === 0) {
      return StoreQuery.all<S>();
    }
    return new StoreQuery<S>(clauses);
  }

  /**
   * @internal
   */
  public static _fromClause<S extends AnyRecord>(clause: QueryClause<S>): StoreQuery<S> {
    return new StoreQuery<S>([clause]);
  }

  private readonly _clauses: readonly QueryClause<S>[];

  private constructor(clauses: readonly QueryClause<S>[]) {
    this._clauses = clauses;
  }

  /**
   * Returns a new `StoreQuery<S>` requiring both `this` and `other` to match.
   */
  public and(other: StoreQuery<S>): StoreQuery<S> {
    if (this._clauses.length === 0) {
      return other;
    }
    if (other._clauses.length === 0) {
      return this;
    }
    return new StoreQuery<S>([...this._clauses, ...other._clauses]);
  }

  /**
   * Returns `true` when this query carries no filter clauses and matches every record of type `S`.
   */
  public isMatchAll(): boolean {
    return this._clauses.length === 0;
  }

  /**
   * Tests whether `record` satisfies every clause in this query directly via each clause's index
   * extractor.
   *
   * Semantics strictly agree with index-backed execution:
   * - Extracted `undefined` values never match `eq`, `neq`, or `gt`.
   * - `gt` matches only `number` values strictly greater than the target threshold.
   */
  public matches(record: S): boolean {
    for (let i = 0; i < this._clauses.length; i++) {
      const clause = this._clauses[i];
      const actual = clause.index._extract(record);
      if (actual === undefined) {
        return false;
      }
      switch (clause.operator) {
        case 'eq':
          if (!sameValueZero(actual, clause.target)) {
            return false;
          }
          break;
        case 'neq':
          if (sameValueZero(actual, clause.target)) {
            return false;
          }
          break;
        case 'gt':
          if (typeof actual !== 'number' || !(actual > (clause.target as number))) {
            return false;
          }
          break;
      }
    }
    return true;
  }

  /**
   * Structural value equality comparing clause count, `StoreIndex` identity, operator, and target
   * value (`SameValueZero`).
   */
  public equals(other: StoreQuery<S>): boolean {
    if (this === other) {
      return true;
    }
    if (!(other instanceof StoreQuery) || this._clauses.length !== other._clauses.length) {
      return false;
    }
    for (let i = 0; i < this._clauses.length; i++) {
      const a = this._clauses[i];
      const b = other._clauses[i];
      if (
        a.index !== b.index ||
        a.operator !== b.operator ||
        !sameValueZero(a.target, b.target)
      ) {
        return false;
      }
    }
    return true;
  }

  /**
   * Validates that every clause belongs to `expectedContext` and `expectedType`.
   *
   * @internal
   */
  public _validateOwner(expectedContext: IncrementalContext, expectedType: S['type']): void {
    for (let i = 0; i < this._clauses.length; i++) {
      const index = this._clauses[i].index;
      if (index.getContext() !== expectedContext) {
        throw new Error(
          `StoreQuery cannot use StoreIndex "${index.getName()}" belonging to a different IncrementalContext.`
        );
      }
      if (index.getRecordType() !== expectedType) {
        throw new Error(
          `StoreQuery for record type "${expectedType}" cannot use StoreIndex for record type "${index.getRecordType()}".`
        );
      }
    }
  }

  /**
   * Executes all clauses against their backing {@link StoreIndex} maps, intersecting matching ID
   * sets and short-circuiting as soon as any clause matches zero records.
   *
   * Returns a fresh `Set<IdOf<S>>` owned by the caller. For an empty match-all query (`clauses`
   * empty), returns an empty set (callers check {@link isMatchAll} first when match-all semantics
   * are desired).
   *
   * @internal
   */
  public _execute(): Set<IdOf<S>> {
    if (this._clauses.length === 0) {
      return new Set<IdOf<S>>();
    }

    const perClauseSets: ReadonlySet<IdOf<S>>[] = [];
    for (let i = 0; i < this._clauses.length; i++) {
      const clause = this._clauses[i];
      const indexMap = clause.index.get();

      if (clause.operator === 'eq') {
        const bucket = indexMap.get(clause.target);
        if (bucket === undefined || bucket.size === 0) {
          return new Set<IdOf<S>>();
        }
        perClauseSets.push(bucket);
      } else if (clause.operator === 'neq') {
        const matched = new Set<IdOf<S>>();
        for (const [key, bucket] of indexMap) {
          if (!sameValueZero(key, clause.target)) {
            for (const id of bucket) {
              matched.add(id);
            }
          }
        }
        if (matched.size === 0) {
          return new Set<IdOf<S>>();
        }
        perClauseSets.push(matched);
      } else {
        const threshold = clause.target as number;
        const matched = new Set<IdOf<S>>();
        for (const [key, bucket] of indexMap) {
          if (typeof key === 'number' && key > threshold) {
            for (const id of bucket) {
              matched.add(id);
            }
          }
        }
        if (matched.size === 0) {
          return new Set<IdOf<S>>();
        }
        perClauseSets.push(matched);
      }
    }

    return intersectSets(perClauseSets);
  }
}
