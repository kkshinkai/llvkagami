import { EqualityComparer, type IEquatable } from '@llvkagami/incremental-value';
import { describe, expect, it } from 'vitest';
import {
  createEmptyRecordsDiff,
  isRecordsDiffEmpty,
  reverseRecordsDiff,
  squashRecordDiffs,
  squashRecordDiffsMutable,
  type IRecord,
  type RecordId,
  type RecordsDiff,
} from '../src/index.js';

class StickyNote implements IRecord<'sticky', RecordId<StickyNote>>, IEquatable<StickyNote> {
  public static readonly type = 'sticky' as const;
  public readonly type = StickyNote.type;
  public readonly id: RecordId<StickyNote>;
  private readonly _text: string;

  public constructor(id: string, text: string) {
    this.id = id as RecordId<StickyNote>;
    this._text = text;
  }

  public getText(): string {
    return this._text;
  }

  public equals(other: StickyNote): boolean {
    return this.id === other.id && this._text === other._text;
  }
}

function makeDiff(
  added: Record<string, StickyNote> = {},
  updated: Record<string, [StickyNote, StickyNote]> = {},
  removed: Record<string, StickyNote> = {}
): RecordsDiff<StickyNote> {
  return { added, updated, removed } as RecordsDiff<StickyNote>;
}

describe('RecordsDiff (D)', () => {
  it('[D1] createEmptyRecordsDiff and isRecordsDiffEmpty detect emptiness', () => {
    const empty = createEmptyRecordsDiff<StickyNote>();
    expect(empty).toEqual({ added: {}, updated: {}, removed: {} });
    expect(isRecordsDiffEmpty(empty)).toBe(true);

    const n1 = new StickyNote('sticky:1', 'a');
    const n2 = new StickyNote('sticky:1', 'b');
    expect(isRecordsDiffEmpty(makeDiff({ [n1.id]: n1 }))).toBe(false);
    expect(isRecordsDiffEmpty(makeDiff({}, { [n1.id]: [n1, n2] }))).toBe(false);
    expect(isRecordsDiffEmpty(makeDiff({}, {}, { [n1.id]: n1 }))).toBe(false);
  });

  it('[D2] reverseRecordsDiff swaps added/removed, reverses tuples, and owns its collections', () => {
    const added = new StickyNote('sticky:1', 'added');
    const from = new StickyNote('sticky:2', 'old');
    const to = new StickyNote('sticky:2', 'new');
    const removed = new StickyNote('sticky:3', 'removed');

    const input = makeDiff({ [added.id]: added }, { [from.id]: [from, to] }, { [removed.id]: removed });
    const reversed = reverseRecordsDiff(input);

    expect(reversed).toEqual(
      makeDiff({ [removed.id]: removed }, { [from.id]: [to, from] }, { [added.id]: added })
    );

    squashRecordDiffsMutable(reversed, [makeDiff({ 'sticky:4': new StickyNote('sticky:4', 'x') })]);
    expect(input).toEqual(
      makeDiff({ [added.id]: added }, { [from.id]: [from, to] }, { [removed.id]: removed })
    );
  });

  it('[D3] squashRecordDiffs collapses transitions and honors IEquatable cancellation', () => {
    const v1 = new StickyNote('sticky:1', 'v1');
    const v2 = new StickyNote('sticky:1', 'v2');
    const v3 = new StickyNote('sticky:1', 'v3');
    const v1Clone = new StickyNote('sticky:1', 'v1');

    // add -> update => add(final)
    expect(
      squashRecordDiffs([makeDiff({ [v1.id]: v1 }), makeDiff({}, { [v1.id]: [v1, v2] })])
    ).toEqual(makeDiff({ [v1.id]: v2 }));

    // add -> remove => empty
    expect(
      squashRecordDiffs([makeDiff({ [v1.id]: v1 }), makeDiff({}, {}, { [v1.id]: v1 })])
    ).toEqual(createEmptyRecordsDiff());

    // update -> update => update(initialFrom, finalTo)
    expect(
      squashRecordDiffs([
        makeDiff({}, { [v1.id]: [v1, v2] }),
        makeDiff({}, { [v1.id]: [v2, v3] }),
      ])
    ).toEqual(makeDiff({}, { [v1.id]: [v1, v3] }));

    // By default (strict reference equality), distinct instances stay in `updated`
    expect(
      squashRecordDiffs([
        makeDiff({}, { [v1.id]: [v1, v2] }),
        makeDiff({}, { [v1.id]: [v2, v1Clone] }),
      ])
    ).toEqual(makeDiff({}, { [v1.id]: [v1, v1Clone] }));

    // With explicit `isEqual: EqualityComparer.forEquatable()`, value-equal instances cancel out
    expect(
      squashRecordDiffs(
        [
          makeDiff({}, { [v1.id]: [v1, v2] }),
          makeDiff({}, { [v1.id]: [v2, v1Clone] }),
        ],
        { isEqual: EqualityComparer.forEquatable() }
      )
    ).toEqual(createEmptyRecordsDiff());

    // update -> remove => remove(initialFrom)
    expect(
      squashRecordDiffs([
        makeDiff({}, { [v1.id]: [v1, v2] }),
        makeDiff({}, {}, { [v1.id]: v2 }),
      ])
    ).toEqual(makeDiff({}, {}, { [v1.id]: v1 }));

    // remove -> add distinct => update
    expect(
      squashRecordDiffs([makeDiff({}, {}, { [v1.id]: v1 }), makeDiff({ [v1.id]: v2 })])
    ).toEqual(makeDiff({}, { [v1.id]: [v1, v2] }));

    // remove -> add IEquatable-equal class instance with explicit comparer => cancels out
    expect(
      squashRecordDiffs([makeDiff({}, {}, { [v1.id]: v1 }), makeDiff({ [v1.id]: v1Clone })], {
        isEqual: EqualityComparer.forEquatable(),
      })
    ).toEqual(createEmptyRecordsDiff());
  });

  it('[D4] preserves input diffs by default and clones tuples under mutateFirstDiff', () => {
    const v1 = new StickyNote('sticky:1', 'v1');
    const v2 = new StickyNote('sticky:1', 'v2');
    const v3 = new StickyNote('sticky:1', 'v3');
    const sharedTuple: [StickyNote, StickyNote] = [v1, v2];
    const first = makeDiff({}, { [v1.id]: sharedTuple });
    const second = makeDiff({}, { [v1.id]: [v2, v3] });

    const immutableResult = squashRecordDiffs([first, second]);
    expect(immutableResult).not.toBe(first);
    expect(sharedTuple).toEqual([v1, v2]);

    const mutated = squashRecordDiffs([first, second], { mutateFirstDiff: true });
    expect(mutated).toBe(first);
    expect(mutated.updated[v1.id]).toEqual([v1, v3]);
    expect(sharedTuple).toEqual([v1, v2]);

    expect(squashRecordDiffs([], { mutateFirstDiff: true })).toEqual(createEmptyRecordsDiff());
  });
});
