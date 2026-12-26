# Llvkagami Incremental Store

Context-isolated in-memory incremental object and record store with persistent HAMT maps, typed table views, secondary indexes, lifecycle hooks, per-record derived caches, and savepoint-capable transactions for TypeScript.

## Install

```bash
npm install @llvkagami/incremental-store
```

## Overview

- **Record contract**: `IRecord`, `RecordId`, `IdOf`, `RecordFromId`, `RecordClass`, `AnyRecord`, `isRecord`
- **Reactive collections**: `AtomMap`, `AtomSet`, `CollectionDiff`, `IncrementalSetConstructor`, `intersectSets`, `diffSets`
- **Store & transactions**: `Store`, `StoreTable`, `StoreTransaction`, `StoreChangeRecorder`, `HistoryEntry`
- **Indexes, queries & caches**: `StoreIndex`, `StoreCondition`, `StoreQuery`, `IndexMap`, `IndexDiff`, `IComputedCache`
- **Record diffs & hooks**: `RecordsDiff`, `createEmptyRecordsDiff`, `isRecordsDiffEmpty`, `reverseRecordsDiff`, `squashRecordDiffs`, `squashRecordDiffsMutable`, `ChangeSource`, `StoreBefore*Handler`, `StoreAfter*Handler`, `StoreOperationCompleteHandler`

Both immutable `class` instances and immutable plain objects implementing `IRecord` (`readonly id` and `readonly type`) can be stored directly without serialization schemas or wrapper envelopes. Detailed API contracts, transaction rollback rules, and examples are documented in the JSDoc comments shipped with the type declarations.

Use `table.readRecords(condition, reader)` for an immediate selection. Pass `undefined` as the reader for an untracked snapshot. Use `table.createQuery(condition)` to share incremental results across reads. A query also accepts a function of the reader for changing filters.

## Example

```ts
import {
  Autorun,
  EqualityComparer,
  IncrementalContext,
  type IEquatable,
} from '@llvkagami/incremental-value';
import {
  Store,
  type IRecord,
  type RecordId,
} from '@llvkagami/incremental-store';

class StickyNote implements IRecord<'sticky', RecordId<StickyNote>>, IEquatable<StickyNote> {
  public static readonly type = 'sticky' as const;
  public readonly type = StickyNote.type;
  public readonly id: RecordId<StickyNote>;
  private readonly _text: string;
  private readonly _color: 'yellow' | 'blue';

  public constructor(id: RecordId<StickyNote>, text: string, color: 'yellow' | 'blue') {
    this.id = id;
    this._text = text;
    this._color = color;
  }

  public getText(): string {
    return this._text;
  }

  public getColor(): 'yellow' | 'blue' {
    return this._color;
  }

  public equals(other: StickyNote): boolean {
    return this.id === other.id && this._text === other._text && this._color === other._color;
  }
}

const context = new IncrementalContext();
const store = new Store<StickyNote>(context);
const stickies = store.getTable(StickyNote, {
  isEqual: EqualityComparer.forEquatable(),
});
const byColor = stickies.createIndex((note) => note.getColor());
const yellow = byColor.equalTo('yellow');
const yellowNotes = stickies.createQuery(yellow);

const sub = new Autorun(context, (reader) => {
  console.log(yellowNotes.readRecords(reader).map((note) => note.getText()));
});

const tx = store.beginTransaction();
try {
  store.put([new StickyNote(stickies.createId('1'), 'Write docs', 'yellow')]);
  tx.commit();
} finally {
  tx.dispose();
}

const snapshot = stickies.readRecords(yellow, undefined);
console.log(snapshot.length);

sub.dispose();
store.dispose();
```

## License

[MIT](../../LICENSE)

Derived from [tldraw](https://github.com/tldraw/tldraw) (`packages/store`), Copyright (c) 2024 tldraw Inc., and [Immutable.js](https://github.com/immutable-js/immutable-js), Copyright (c) 2014-present Lee Byron and other contributors, both licensed under the MIT License.
