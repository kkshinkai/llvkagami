import { EqualityComparer } from '@llvkagami/incremental-value';
import { describe, expect, it } from 'vitest';
import {
  createEmptyRecordsDiff,
  isRecordsDiffEmpty,
  reverseRecordsDiff,
  squashRecordDiffs,
  squashRecordDiffsMutable,
  Store,
  type RecordsDiff,
} from '../src/index.js';
import { ReviewComment } from './review-comment.js';

const id1 = Store.createId(ReviewComment, '1');
const id2 = Store.createId(ReviewComment, '2');
const id3 = Store.createId(ReviewComment, '3');
const id4 = Store.createId(ReviewComment, '4');

function makeDiff(
  added: Record<string, ReviewComment> = {},
  updated: Record<string, [ReviewComment, ReviewComment]> = {},
  removed: Record<string, ReviewComment> = {}
): RecordsDiff<ReviewComment> {
  return { added, updated, removed } as RecordsDiff<ReviewComment>;
}

describe('RecordsDiff (D)', () => {
  it('[D1] createEmptyRecordsDiff and isRecordsDiffEmpty detect emptiness', () => {
    const empty = createEmptyRecordsDiff<ReviewComment>();
    expect(empty).toEqual({ added: {}, updated: {}, removed: {} });
    expect(isRecordsDiffEmpty(empty)).toBe(true);

    const n1 = new ReviewComment(id1, 'a');
    const n2 = new ReviewComment(id1, 'b');
    expect(isRecordsDiffEmpty(makeDiff({ [n1.id]: n1 }))).toBe(false);
    expect(isRecordsDiffEmpty(makeDiff({}, { [n1.id]: [n1, n2] }))).toBe(false);
    expect(isRecordsDiffEmpty(makeDiff({}, {}, { [n1.id]: n1 }))).toBe(false);
  });

  it('[D2] reverseRecordsDiff swaps added/removed, reverses tuples, and owns its collections', () => {
    const added = new ReviewComment(id1, 'added');
    const from = new ReviewComment(id2, 'old');
    const to = new ReviewComment(id2, 'new');
    const removed = new ReviewComment(id3, 'removed');

    const input = makeDiff({ [added.id]: added }, { [from.id]: [from, to] }, { [removed.id]: removed });
    const reversed = reverseRecordsDiff(input);

    expect(reversed).toEqual(
      makeDiff({ [removed.id]: removed }, { [from.id]: [to, from] }, { [added.id]: added })
    );

    squashRecordDiffsMutable(reversed, [makeDiff({ [id4]: new ReviewComment(id4, 'x') })]);
    expect(input).toEqual(
      makeDiff({ [added.id]: added }, { [from.id]: [from, to] }, { [removed.id]: removed })
    );
  });

  it('[D3] squashRecordDiffs collapses transitions and honors IEquatable cancellation', () => {
    const v1 = new ReviewComment(id1, 'v1');
    const v2 = new ReviewComment(id1, 'v2');
    const v3 = new ReviewComment(id1, 'v3');
    const v1Clone = new ReviewComment(id1, 'v1');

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
    const v1 = new ReviewComment(id1, 'v1');
    const v2 = new ReviewComment(id1, 'v2');
    const v3 = new ReviewComment(id1, 'v3');
    const sharedTuple: [ReviewComment, ReviewComment] = [v1, v2];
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
