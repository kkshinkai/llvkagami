import { EMPTY_ARRAY, RESET_VALUE } from './constants.js';

type RangeTuple<TDiff> = [fromEpoch: number, toEpoch: number, diff: TDiff];

/**
 * Fixed-capacity circular buffer storing contiguous `[fromEpoch, toEpoch, diff]` entries.
 *
 * Pushing `RESET_VALUE` or `undefined` clears the entire buffer so a missing intermediate diff can
 * never leave an undetected gap in subsequent `getChangesSince` queries.
 *
 * @internal
 */
export class HistoryBuffer<TDiff> {
  private readonly _capacity: number;
  private _index = 0;
  public readonly buffer: Array<RangeTuple<TDiff> | undefined>;

  public constructor(capacity: number) {
    this._capacity = capacity;
    this.buffer = new Array<RangeTuple<TDiff> | undefined>(capacity);
  }

  public pushEntry(
    lastComputedEpoch: number,
    currentEpoch: number,
    diff: TDiff | RESET_VALUE | undefined
  ): void {
    if (diff === RESET_VALUE || diff === undefined) {
      this.clear();
      return;
    }

    this.buffer[this._index] = [lastComputedEpoch, currentEpoch, diff];
    this._index = (this._index + 1) % this._capacity;
  }

  public clear(): void {
    this._index = 0;
    this.buffer.fill(undefined);
  }

  public getChangesSince(sinceEpoch: number): RESET_VALUE | TDiff[] {
    const capacity = this._capacity;
    const index = this._index;
    const buffer = this.buffer;

    for (let i = 0; i < capacity; i++) {
      const offset = (index - 1 + capacity - i) % capacity;
      const entry = buffer[offset];
      if (!entry) {
        return RESET_VALUE;
      }

      const [fromEpoch, toEpoch] = entry;

      if (i === 0 && sinceEpoch >= toEpoch) {
        return EMPTY_ARRAY as unknown as TDiff[];
      }

      if (fromEpoch <= sinceEpoch && sinceEpoch < toEpoch) {
        const length = i + 1;
        const result = new Array<TDiff>(length);
        for (let j = 0; j < length; j++) {
          result[j] = buffer[(offset + j) % capacity]![2];
        }
        return result;
      }
    }

    return RESET_VALUE;
  }
}
