import {
  EqualityComparer,
  type IEquatable,
  type IReader,
} from '@llvkagami/incremental-value';
import type { AnyRecord, IdOf } from './record.js';
import { intersectSets } from './set-utils.js';
import type { StoreIndex, StoreMultiValueIndex } from './store-index.js';
import type { StoreTable } from './store-table.js';

type ConditionClause<S extends AnyRecord> =
  | {
      readonly index: StoreIndex<S, any>;
      readonly operator: 'equalTo' | 'notEqualTo' | 'greaterThan';
      readonly target: unknown;
    }
  | {
      readonly index: StoreMultiValueIndex<S, any>;
      readonly operator: 'contains';
      readonly target: unknown;
    };

/**
 * Immutable conjunction of index predicates. A condition describes which records match.
 * Pass it to {@link StoreTable.readRecords} for an immediate read or to
 * {@link StoreTable.createQuery} to maintain the matching set across reads.
 *
 * Every index in a condition must belong to the target table. Equivalent conditions compare
 * equal when they use the same indexes, operators and targets in the same order.
 *
 * @example
 * ```ts
 * const markers = store.getTable(AbstractMarker);
 * const byFile = markers.createIndex(marker => marker.getFilePath());
 * const byEnabled = markers.createIndex(marker =>
 *   marker instanceof Breakpoint ? marker.isEnabled() : undefined
 * );
 * const condition = byFile.equalTo('Main.java').and(byEnabled.equalTo(true));
 * const snapshot = markers.readRecords(condition, undefined);
 * ```
 */
export class StoreCondition<S extends AnyRecord> implements IEquatable<StoreCondition<S>> {
  private static readonly _ALL = new StoreCondition<AnyRecord>([]);
  private readonly _clauses: readonly ConditionClause<S>[];

  /**
   * Returns a match-all condition for record type `S` with zero filter clauses.
   */
  public static all<S extends AnyRecord>(): StoreCondition<S> {
    return StoreCondition._ALL as unknown as StoreCondition<S>;
  }

  /**
   * Combines zero or more conditions into a single conjunctive (`AND`) condition.
   */
  public static and<S extends AnyRecord>(
    ...conditions: readonly StoreCondition<S>[]
  ): StoreCondition<S> {
    if (conditions.length === 0) {
      return StoreCondition.all<S>();
    }
    if (conditions.length === 1) {
      return conditions[0];
    }
    const clauses: ConditionClause<S>[] = [];
    for (let i = 0; i < conditions.length; i++) {
      const condition = conditions[i];
      for (let j = 0; j < condition._clauses.length; j++) {
        clauses.push(condition._clauses[j]);
      }
    }
    if (clauses.length === 0) {
      return StoreCondition.all<S>();
    }
    return new StoreCondition<S>(clauses);
  }

  /**
   * @internal
   */
  public static _fromClause<S extends AnyRecord>(clause: ConditionClause<S>): StoreCondition<S> {
    return new StoreCondition<S>([clause]);
  }

  private constructor(clauses: readonly ConditionClause<S>[]) {
    this._clauses = clauses;
  }

  /**
   * Returns a new `StoreCondition<S>` requiring both `this` and `other` to match.
   */
  public and(other: StoreCondition<S>): StoreCondition<S> {
    if (this._clauses.length === 0) {
      return other;
    }
    if (other._clauses.length === 0) {
      return this;
    }
    return new StoreCondition<S>([...this._clauses, ...other._clauses]);
  }

  /**
   * Returns `true` when this condition carries no filter clauses and matches every record of type `S`.
   */
  public isMatchAll(): boolean {
    return this._clauses.length === 0;
  }

  /**
   * Tests whether `record` satisfies every clause in this condition directly via each clause's index
   * extractor.
   *
   * These rules also apply when evaluating indexes.
   * - Extracted `undefined` values never match `equalTo`, `notEqualTo`, or `greaterThan`.
   * - `greaterThan` matches only `number` values strictly greater than the target threshold.
   * - `contains` matches when at least one defined key equals the target.
   */
  public matches(record: S): boolean {
    for (let i = 0; i < this._clauses.length; i++) {
      const clause = this._clauses[i];
      if (clause.operator === 'contains') {
        if (!clause.index._contains(record, clause.target)) {
          return false;
        }
        continue;
      }
      const actual = clause.index._extract(record);
      if (actual === undefined) {
        return false;
      }
      switch (clause.operator) {
        case 'equalTo':
          if (!EqualityComparer.strict(actual, clause.target)) {
            return false;
          }
          break;
        case 'notEqualTo':
          if (EqualityComparer.strict(actual, clause.target)) {
            return false;
          }
          break;
        case 'greaterThan':
          if (typeof actual !== 'number' || !(actual > (clause.target as number))) {
            return false;
          }
          break;
      }
    }
    return true;
  }

  /**
   * Structural value equality comparing clause count, index identity, operator, and target
   * value (`SameValueZero`).
   */
  public equals(other: StoreCondition<S>): boolean {
    if (this === other) {
      return true;
    }
    if (!(other instanceof StoreCondition) || this._clauses.length !== other._clauses.length) {
      return false;
    }
    for (let i = 0; i < this._clauses.length; i++) {
      const a = this._clauses[i];
      const b = other._clauses[i];
      if (
        a.index !== b.index ||
        a.operator !== b.operator ||
        !EqualityComparer.strict(a.target, b.target)
      ) {
        return false;
      }
    }
    return true;
  }

  /**
   * Check every clause before evaluation, including those an empty intersection would skip.
   * @internal
   */
  public _validateOwner(table: StoreTable<S>): void {
    for (const { index, operator } of this._clauses) {
      if (index.getTable() === table) {
        continue;
      }
      const kind = operator === 'contains' ? 'StoreMultiValueIndex' : 'StoreIndex';
      if (index.getContext() !== table.getContext()) {
        throw new Error(
          `StoreCondition cannot use ${kind} "${index.getName()}" belonging to a different IncrementalContext.`
        );
      }
      if (index.getRecordType() !== table.getType()) {
        throw new Error(
          `StoreCondition for record type "${table.getType()}" cannot use ${kind} for record type "${index.getRecordType()}".`
        );
      }
      throw new Error(
        `StoreCondition cannot use ${kind} "${index.getName()}" belonging to a different Store.`
      );
    }
  }

  /**
   * Executes all clauses against their backing index maps, intersecting matching ID
   * sets and short-circuiting as soon as any clause matches zero records.
   *
   * Returns a fresh `Set<IdOf<S>>` owned by the caller. For an empty match-all condition (`clauses`
   * empty), returns an empty set (callers check {@link isMatchAll} first when match-all semantics
   * are desired).
   *
   * @internal
   */
  public _execute(reader: IReader | undefined): Set<IdOf<S>> {
    if (this._clauses.length === 0) {
      return new Set<IdOf<S>>();
    }

    const perClauseSets: ReadonlySet<IdOf<S>>[] = [];
    for (let i = 0; i < this._clauses.length; i++) {
      const clause = this._clauses[i];
      const indexMap = clause.index.read(reader);

      if (clause.operator === 'equalTo' || clause.operator === 'contains') {
        const bucket = indexMap.get(clause.target);
        if (bucket === undefined || bucket.size === 0) {
          return new Set<IdOf<S>>();
        }
        perClauseSets.push(bucket);
      } else if (clause.operator === 'notEqualTo') {
        const matched = new Set<IdOf<S>>();
        for (const [key, bucket] of indexMap) {
          if (!EqualityComparer.strict(key, clause.target)) {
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
