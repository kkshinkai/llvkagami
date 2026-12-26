import {
  Autorun,
  ComputedValue,
  EqualityComparer,
  IncrementalContext,
} from '@llvkagami/incremental-value';
import { DisposableStore } from '@llvkagami/lifecycle';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  isRecord,
  Store,
  type HistoryEntry,
  type IRecord,
  type RecordId,
} from '../src/index.js';
import { ReviewComment } from './review-comment.js';

interface IEditorSettings extends IRecord<'settings', RecordId<IEditorSettings>> {
  readonly tabSize: number;
  readonly insertSpaces: boolean;
}

type WorkspaceRecord = ReviewComment | IEditorSettings;

describe('Records & IDs (R, RT)', () => {
  it('[R1] isRecord checks for non-null objects with string id and type', () => {
    const commentId = Store.createId(ReviewComment, 'n1');
    const comment = new ReviewComment(commentId, 'Hello', 10, 20);
    const plain: IEditorSettings = {
      id: Store.createId<IEditorSettings>('settings', 'default'),
      type: 'settings',
      tabSize: 4,
      insertSpaces: true,
    };

    expect(isRecord(comment)).toBe(true);
    expect(isRecord(plain)).toBe(true);
    expect(isRecord(null)).toBe(false);
    expect(isRecord(undefined)).toBe(false);
    expect(isRecord('comment:1')).toBe(false);
    expect(isRecord(42)).toBe(false);
    expect(isRecord({})).toBe(false);
    expect(isRecord({ id: 'comment:1' })).toBe(false);
    expect(isRecord({ type: 'comment' })).toBe(false);
    expect(isRecord({ id: 123, type: 'comment' })).toBe(false);
  });

  it('[R2] [RT5] Store.createId, isId, and parseId support both RecordClass and string type', () => {
    const generatedId = Store.createId(ReviewComment);
    expect(Store.isId(ReviewComment, generatedId)).toBe(true);
    expect(Store.isId<IEditorSettings>('settings', generatedId)).toBe(false);
    expect(Store.isId(ReviewComment, undefined)).toBe(false);
    expect(Store.parseId(ReviewComment, generatedId).length).toBeGreaterThan(0);

    const customId = Store.createId(ReviewComment, 'welcome');
    expect(customId).toBe('comment:welcome');
    expect(Store.parseId(ReviewComment, customId)).toBe('welcome');

    const settingsId = Store.createId<IEditorSettings>('settings', 'main');
    expect(settingsId).toBe('settings:main');
    expect(Store.isId<IEditorSettings>('settings', settingsId)).toBe(true);
    expect(Store.parseId<IEditorSettings>('settings', settingsId)).toBe('main');

    const wrongId = settingsId as unknown as RecordId<ReviewComment>;
    expect(() => Store.parseId(ReviewComment, wrongId)).toThrow(
      'does not belong to record type "comment"'
    );
  });
});

describe('Store: reading, writing, transactions, and caches (S, CC)', () => {
  let context: IncrementalContext;
  let store: Store<WorkspaceRecord>;
  let disposables: DisposableStore;

  beforeEach(() => {
    context = new IncrementalContext();
    store = new Store<WorkspaceRecord>(context);
    disposables = new DisposableStore();
    disposables.add(store);
  });

  afterEach(() => {
    disposables.dispose();
  });

  it('[S1] [S2] coexists with immutable classes and plain objects without freezing or wrapping', () => {
    expect(store.readAllRecords(undefined)).toEqual([]);

    const commentId = Store.createId(ReviewComment, '1');
    const comment = new ReviewComment(commentId, 'First', 100, 200);
    const settings: IEditorSettings = {
      id: Store.createId<IEditorSettings>('settings', 'main'),
      type: 'settings',
      tabSize: 4,
      insertSpaces: true,
    };

    const seeded = disposables.add(
      new Store<WorkspaceRecord>(context, { initialRecords: [comment, settings] })
    );
    expect(seeded.readAllRecords(undefined)).toEqual([comment, settings]);
    // Direct instance identity preserved (no wrapper envelope, no Object.freeze forced)
    expect(seeded.read(commentId, undefined)).toBe(comment);
    expect(seeded.read(commentId, undefined) instanceof ReviewComment).toBe(true);
    expect(Object.isFrozen(seeded.read(commentId, undefined))).toBe(false);
    expect(seeded.read(settings.id, undefined)).toBe(settings);
  });

  it('[S2] [S3] [S4] [S5] put, update, remove, clear, and explicit per-table EqualityComparer deduplication', () => {
    const comments = store.getTable(ReviewComment, {
      isEqual: EqualityComparer.forEquatable(),
    });
    expect(() =>
      store.getTable(ReviewComment, { isEqual: (a, b) => a.id === b.id })
    ).toThrow('already configured with a different isEqual comparer');

    const id1 = comments.createId('1');
    const id2 = comments.createId('2');
    const n1 = new ReviewComment(id1, 'A', 0, 0);
    const n2 = new ReviewComment(id2, 'B', 10, 10);

    const changes: HistoryEntry<WorkspaceRecord>[] = [];
    disposables.add(store.onDidChange((entry) => changes.push(entry)));

    store.put([n1, n2]);
    expect(changes).toHaveLength(1);
    expect(store.read(id1, undefined)).toBe(n1);
    expect(store.readHas(id2, undefined)).toBe(true);

    // Putting an identical reference or an equal ReviewComment on a table configured with
    // `EqualityComparer.forEquatable()` is a complete no-op (S3)
    store.put([n1, new ReviewComment(id1, 'A', 0, 0)]);
    expect(changes).toHaveLength(1);
    expect(store.read(id1, undefined)).toBe(n1);

    // The unrelated settings table still uses strict reference equality.
    const settings: IEditorSettings = {
      id: Store.createId<IEditorSettings>('settings', 'main'),
      type: 'settings',
      tabSize: 4,
      insertSpaces: true,
    };
    const clone = { ...settings };
    store.put([settings]);
    expect(changes).toHaveLength(2);
    store.put([clone]);
    expect(changes).toHaveLength(3);
    expect(store.read(settings.id, undefined)).toBe(clone);

    // update returns true for existing records and false for missing records without logging
    const errorSpy = vi.spyOn(console, 'error');
    expect(store.update(comments.createId('missing'), (n) => n)).toBe(false);
    expect(errorSpy).not.toHaveBeenCalled();
    errorSpy.mockRestore();

    expect(store.update(id1, (n) => n.withText('A2'))).toBe(true);
    expect(store.read(id1, undefined)?.getText()).toBe('A2');
    expect(changes).toHaveLength(4);

    // Removing missing ID produces no history entry (S5)
    store.remove([comments.createId('missing')]);
    expect(changes).toHaveLength(4);

    store.remove([id1]);
    expect(store.readHas(id1, undefined)).toBe(false);
    expect(store.readHas(id2, undefined)).toBe(true);
    expect(changes).toHaveLength(5);

    store.clear();
    expect(store.readAllRecords(undefined)).toEqual([]);
    expect(changes).toHaveLength(6);
  });

  it('[S6] [S11] tracked read(id, reader) vs untracked read(id, undefined), and non-capturing put/remove', () => {
    const comments = store.getTable(ReviewComment);
    const id1 = comments.createId('1');
    const id2 = comments.createId('2');
    store.put([new ReviewComment(id1, 'One', 0, 0), new ReviewComment(id2, 'Two', 0, 0)]);

    const trackedTexts: (string | undefined)[] = [];
    let untrackedRuns = 0;

    disposables.add(
      new Autorun(context, (reader) => {
        trackedTexts.push(store.read(id1, reader)?.getText());
      })
    );
    disposables.add(
      new Autorun(context, () => {
        untrackedRuns++;
        void store.read(id1, undefined);
        void store.readHas(id1, undefined);
        void store.readAllRecords(undefined);
      })
    );

    // Updating id2 does not trigger reader of id1
    store.update(id2, (n) => n.withText('Two-updated'));
    expect(trackedTexts).toEqual(['One']);
    expect(untrackedRuns).toBe(1);

    store.update(id1, (n) => n.withText('One-updated'));
    expect(trackedTexts).toEqual(['One', 'One-updated']);
    expect(untrackedRuns).toBe(1);

    // A reaction that writes to the store via put/remove does not capture unrelated changes (S11)
    let writerRuns = 0;
    disposables.add(
      new Autorun(context, () => {
        writerRuns++;
        store.put([new ReviewComment(id1, `Written-${writerRuns}`, 0, 0)]);
      })
    );
    store.update(id2, (n) => n.withText('Two-again'));
    expect(writerRuns).toBe(1);
  });

  it('[S12] folds repeated IDs within a single put call', () => {
    const comments = store.getTable(ReviewComment, {
      isEqual: EqualityComparer.forEquatable(),
    });
    const id1 = comments.createId('1');
    const id2 = comments.createId('2');
    const initial1 = new ReviewComment(id1, 'Start', 0, 0);
    store.put([initial1]);

    const recorded: HistoryEntry<WorkspaceRecord>[] = [];
    disposables.add(store._addHistoryInterceptor((entry) => recorded.push(entry)));
    const afterChange = vi.fn();
    disposables.add(comments.onAfterChange(afterChange));

    // Repeated updates in one put record a single update from pre-put record to final record
    store.put([initial1.withText('Middle'), initial1.withText('End')]);
    expect(recorded).toHaveLength(1);
    expect(recorded[0].changes.updated[id1][0]).toBe(initial1);
    expect((recorded[0].changes.updated[id1][1] as ReviewComment).getText()).toBe('End');

    // Created then updated in one put records a single addition
    store.put([new ReviewComment(id2, 'Draft', 0, 0), new ReviewComment(id2, 'Final', 5, 5)]);
    expect(recorded).toHaveLength(2);
    expect((recorded[1].changes.added[id2] as ReviewComment).getText()).toBe('Final');
    expect(recorded[1].changes.updated).toEqual({});

    // Changed and changed back to a table-equal value within one put records nothing
    const current1 = store.read(id1, undefined)!;
    afterChange.mockClear();
    store.put([current1.withText('Transient'), new ReviewComment(id1, 'End', 0, 0)]);
    expect(recorded).toHaveLength(2);
    expect(afterChange).not.toHaveBeenCalled();
    expect(store.read(id1, undefined)).toBe(current1);
  });

  it('supports nested StoreTransaction independent savepoint rollback of data and after* hooks', () => {
    const comments = store.getTable(ReviewComment);
    const idOuter = comments.createId('outer');
    const idInnerRolledBack = comments.createId('inner_aborted');
    const idInnerCommitted = comments.createId('inner_committed');

    const afterCreatedIds: string[] = [];
    disposables.add(comments.onAfterCreate((comment) => afterCreatedIds.push(comment.id)));

    const changeEntries: HistoryEntry<WorkspaceRecord>[] = [];
    disposables.add(store.onDidChange((entry) => changeEntries.push(entry)));

    const outerTx = store.beginTransaction();
    try {
      store.put([new ReviewComment(idOuter, 'Outer', 0, 0)]);

      // Inner transaction #1 rolls back via dispose() without commit()
      const innerAborted = store.beginTransaction();
      try {
        store.put([new ReviewComment(idInnerRolledBack, 'RolledBack', 10, 10)]);
        store.update(idOuter, (n) => n.withText('CorruptedByInner'));
        expect(store.readHas(idInnerRolledBack, undefined)).toBe(true);
      } finally {
        innerAborted.dispose();
      }

      expect(store.readHas(idInnerRolledBack, undefined)).toBe(false);
      expect(store.read(idOuter, undefined)?.getText()).toBe('Outer');

      // Inner transaction #2 commits into outerTx
      const innerCommitted = store.beginTransaction();
      try {
        store.put([new ReviewComment(idInnerCommitted, 'Kept', 20, 20)]);
        innerCommitted.commit();
      } finally {
        innerCommitted.dispose();
      }

      // No after* or onDidChange fired yet before outerTx commits
      expect(afterCreatedIds).toEqual([]);
      expect(changeEntries).toEqual([]);

      outerTx.commit();
    } finally {
      outerTx.dispose();
    }

    expect(afterCreatedIds).toEqual([idOuter, idInnerCommitted]);
    expect(changeEntries).toHaveLength(1);
    expect(Object.keys(changeEntries[0].changes.added)).toEqual([idOuter, idInnerCommitted]);
  });

  it('[CC3] [CC6] skips unrelated edits and refreshes an undefined result after recreation', () => {
    const comments = store.getTable(ReviewComment);
    const n1Id = comments.createId('n1');
    store.put([new ReviewComment(n1Id, 'Source', 10, 20)]);

    // [CC3] areRecordsEqual skips derive when non-relevant fields change
    const deriveArgs: unknown[] = [];
    const equalArgs: unknown[] = [];
    const optionalSubtitleCache = comments.createComputedCache(
      'subtitle',
      (comment) => {
        deriveArgs.push(comment);
        return comment.getText().includes(':') ? comment.getText().split(':')[1] : undefined;
      },
      {
        areRecordsEqual: (a, b) => {
          equalArgs.push(a, b);
          return a.getText() === b.getText();
        },
      }
    );

    const seenSubtitles: (string | undefined)[] = [];
    const subtitleView = new ComputedValue(context, (reader) =>
      optionalSubtitleCache.read(n1Id, reader)
    );
    disposables.add(
      new Autorun(context, (reader) => {
        seenSubtitles.push(subtitleView.read(reader));
      })
    );
    expect(seenSubtitles).toEqual([undefined]);
    expect(deriveArgs).toHaveLength(1);

    // Position change is ignored by areRecordsEqual
    store.update(n1Id, (n) => n.withPosition(500, 500));
    expect(deriveArgs).toHaveLength(1);

    // [CC6] Delete n1Id (whose derived subtitle was `undefined`) and recreate with subtitle `'sub'`:
    // neither derive nor areRecordsEqual ever sees UNINITIALIZED, and reader wakes up on recreation!
    store.remove([n1Id]);
    store.put([new ReviewComment(n1Id, 'Title:sub', 0, 0)]);
    expect(seenSubtitles.at(-1)).toBe('sub');
    for (const arg of [...deriveArgs, ...equalArgs]) {
      expect(arg instanceof ReviewComment).toBe(true);
    }
  });
});
