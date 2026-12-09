/**
 * Starting sentinel epoch before any value has been initialized or checked.
 *
 * @internal
 */
export const GLOBAL_START_EPOCH = -1;

/**
 * Sentinel returned by `readDiff` / `getDiffSince` (and accepted from `ComputeDiff`) when a
 * contiguous diff sequence cannot be reconstructed and downstream consumers must rebuild from the
 * current value instead.
 *
 * Reasons `RESET_VALUE` is returned:
 * - The value has no history buffer configured (`historyLength` was omitted).
 * - More changes occurred since the baseline point than `historyLength` can retain.
 * - A change occurred without a diff (or explicitly returned `RESET_VALUE`), clearing the buffer.
 * - A transaction modifying a writable value was aborted, or a computed value threw an error.
 * - The baseline predates the first evaluation of a computed value, or the reader is executing an
 *   effect for the first time.
 *
 * @example
 * ```ts
 * const diffs = edges.readDiff(reader);
 * if (diffs === RESET_VALUE) {
 *   return rebuildIndex(edges.read(reader));
 * }
 * ```
 */
export const RESET_VALUE: unique symbol = Symbol('RESET_VALUE');

/**
 * Type of the {@link RESET_VALUE} sentinel symbol.
 */
export type RESET_VALUE = typeof RESET_VALUE;

/**
 * Sentinel passed as `previousValue` to a {@link ComputedValue} compute callback on its very first
 * evaluation, and again on the first evaluation after recovering from a thrown error.
 *
 * Narrow with `previousValue === UNINITIALIZED` or `ComputedValue.isUninitialized(previousValue)`.
 */
export const UNINITIALIZED: unique symbol = Symbol('UNINITIALIZED');

/**
 * Type of the {@link UNINITIALIZED} sentinel symbol.
 */
export type UNINITIALIZED = typeof UNINITIALIZED;

/**
 * Shared frozen empty array returned by `readDiff` / `getDiffSince` whenever no changes have
 * occurred since the requested point in time.
 */
export const EMPTY_ARRAY: readonly never[] = Object.freeze([]);
