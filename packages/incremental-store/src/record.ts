/**
 * Branded string primary key uniquely identifying a record of type `R` inside a {@link Store}.
 *
 * The brand property is `readonly` so `RecordId<SpecificRecord>` is covariant and assignable to
 * `RecordId<UnionRecord>` or `RecordId<AnyRecord>`, while rejecting accidental assignment between
 * unrelated record types such as `RecordId<StickyNote>` and `RecordId<Arrow>`.
 *
 * @example
 * ```ts
 * type StickyNoteId = RecordId<StickyNote>;
 * type ArrowId = RecordId<Arrow>;
 * type BoardRecordId = RecordId<StickyNote | Arrow>;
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
 * By default, `Store.put`, `RecordsDiff` squashing, and `afterChange` deduplicate records by strict
 * reference identity (`EqualityComparer.strict`). Register a per-table `EqualityComparer<S>` via
 * `store.getTable(RecordClass, { isEqual: EqualityComparer.forEquatable() })` to enable value-based
 * deduplication across distinct instances of that record type.
 *
 * @example
 * ```ts
 * export class StickyNote implements IRecord<'sticky', RecordId<StickyNote>>, IEquatable<StickyNote> {
 *   public static readonly type = 'sticky' as const;
 *   public readonly type = StickyNote.type;
 *   public readonly id: RecordId<StickyNote>;
 *   private readonly _text: string;
 *
 *   public constructor(id: RecordId<StickyNote>, text: string) {
 *     this.id = id;
 *     this._text = text;
 *   }
 *
 *   public getText(): string {
 *     return this._text;
 *   }
 *
 *   public equals(other: StickyNote): boolean {
 *     return this.id === other.id && this._text === other._text;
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
 * Extracts the branded `RecordId` type from a record type `R`.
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
 * Passing a `RecordClass<S>` to `store.getTable(StickyNote)` or `Store.createId(StickyNote)` binds the
 * table view or primary-key helper without repeating string literals at call sites.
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
