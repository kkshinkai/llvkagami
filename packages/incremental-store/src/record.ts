/**
 * Branded string primary key uniquely identifying a record of type `R` inside a {@link Store}.
 *
 * Bookmarks and breakpoints can inherit `id: MarkerId` from `AbstractMarker` and appear in
 * the same selection. Use {@link IdOf} to combine IDs from different tables.
 *
 * @example
 * ```ts
 * type MarkerId = RecordId<AbstractMarker>;
 * const selection = new Set<MarkerId>([bookmark.id, breakpoint.id]);
 * ```
 */
export type RecordId<R extends IRecord<string, any> = IRecord<string, any>> = string & {
  readonly __record__: R;
};

/**
 * Minimal structural contract implemented directly by every immutable `class` entity or immutable
 * plain-object record stored in a {@link Store}.
 *
 * No wrapper envelope is allocated around stored instances, and no serialization or schema metadata
 * is attached to records. Callers must treat stored records as immutable values and replace records
 * with new instances on update.
 *
 * By default, `Store.put`, `RecordsDiff` squashing, and `onDidUpdate` deduplicate records by strict
 * reference identity (`EqualityComparer.strict`). Register a per-table `EqualityComparer<S>` via
 * `store.getTable(recordClass, { isEqual: EqualityComparer.forEquatable() })` to enable value-based
 * deduplication across distinct instances of that record type.
 *
 * @example
 * ```ts
 * type MarkerId = RecordId<AbstractMarker>;
 *
 * abstract class AbstractMarker implements IRecord<'marker', MarkerId> {
 *   public static readonly type = 'marker' as const;
 *   public readonly type = AbstractMarker.type;
 *   public readonly id: MarkerId;
 *   private readonly _filePath: string;
 *   private readonly _lineNumber: number;
 *
 *   public constructor(id: MarkerId, filePath: string, lineNumber: number) {
 *     this.id = id;
 *     this._filePath = filePath;
 *     this._lineNumber = lineNumber;
 *   }
 *
 *   public getFilePath(): string {
 *     return this._filePath;
 *   }
 *
 *   public getLineNumber(): number {
 *     return this._lineNumber;
 *   }
 * }
 * ```
 */
export interface IRecord<
  TType extends string = string,
  TId extends RecordId<any> = RecordId<any>,
> {
  readonly id: TId;
  readonly type: TType;
}

/**
 * Base record constraint matching any {@link IRecord}.
 */
export type AnyRecord = IRecord<string, RecordId<any>>;

/**
 * Extracts the declared ID type of a record. For a union of records from different tables,
 * use `IdOf<A | B>` to get the union of their IDs. `RecordId<A | B>` brands a single ID
 * with the whole union.
 *
 * @example
 * ```ts
 * type WorkspaceRecordId = IdOf<AbstractMarker | SourceFile>; // MarkerId | SourceFileId
 * ```
 */
export type IdOf<R extends AnyRecord> = R['id'];

/**
 * Extracts the record type `R` associated with a branded `RecordId` type `K`.
 */
export type RecordFromId<K extends RecordId<any>> = K extends RecordId<infer R> ? R : never;

/**
 * Constructor signature for an immutable record class carrying a `static readonly type`
 * discriminator matching `R['type']`.
 *
 * Use `store.getTable(AbstractMarker)` and `Store.createId(AbstractMarker)` for all classes
 * that inherit the same `type`. The store uses this string to identify the table.
 */
export type RecordClass<R extends AnyRecord> = (abstract new (...args: any[]) => R) & {
  readonly type: R['type'];
};

/**
 * Type guard returning `true` when `value` is a non-null object carrying string `id` and `type`
 * properties.
 */
export function isRecord(value: unknown): value is AnyRecord {
  return (
    typeof value === 'object' &&
    value !== null &&
    'id' in value &&
    'type' in value &&
    typeof (value as { id: unknown }).id === 'string' &&
    typeof (value as { type: unknown }).type === 'string'
  );
}

/**
 * @internal
 */
export function resolveRecordType<S extends AnyRecord>(
  target: RecordClass<S> | S['type']
): S['type'] {
  return typeof target === 'string' ? target : target.type;
}
