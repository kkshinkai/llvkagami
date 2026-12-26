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
- **Indexes, queries & caches**: `StoreIndex`, `StoreMultiValueIndex`, `StoreCondition`, `StoreQuery`, `IndexMap`, `IndexDiff`, `IComputedCache`
- **Record diffs**: `RecordsDiff`, `createEmptyRecordsDiff`, `isRecordsDiffEmpty`, `reverseRecordsDiff`, `squashRecordDiffs`, `squashRecordDiffsMutable`, `ChangeSource`

Both immutable `class` instances and immutable plain objects implementing `IRecord` (`readonly id` and `readonly type`) can be stored directly without serialization schemas or wrapper envelopes. Detailed API contracts, transaction rollback rules, and examples are documented in the JSDoc comments shipped with the type declarations.

Use `table.readRecords(condition, reader)` for an immediate selection. Pass `undefined` as the reader for an untracked snapshot. Use `table.createQuery(condition)` to share incremental results across reads. A query also accepts a function of the reader for changing filters.

## Transaction hooks

| Scope | Before | After |
| --- | --- | --- |
| Record creation | `table.onWillCreate` | `table.onDidCreate` |
| Record update | `table.onWillUpdate` | `table.onDidUpdate` |
| Record deletion | `table.onWillDelete` | `table.onDidDelete` |
| Store commit | `store.onWillCommit` | `store.onDidCommit` |

Table hooks run inside the transaction. Once they settle, `onWillCommit` receives the net additions, updates and removals. Writes from this hook trigger another pass with just the new changes.

Suppose the store contains a source file and a breakpoint in that file. Removing the file triggers a second pass for the breakpoint, followed by a single commit.

```ts
const cleanup = store.onWillCommit((changes, source) => {
  if (source === 'user' && changes.removed[file.id]) {
    store.remove([breakpoint.id]);
  }
});
const audit = store.onDidCommit(({ changes }) => {
  console.log(Object.keys(changes.removed));
});

store.remove([file.id]); // One commit includes both the file and its breakpoint.
cleanup.dispose();
audit.dispose();
```

`onDidCommit` reports each non-empty commit immediately. Use `onDidChange` for history grouped by source. Its optional `historyScheduler` can combine multiple commits.

## Example · Editor bookmarks and breakpoints

Bookmarks and breakpoints inherit `type = 'marker'` from `AbstractMarker`, so one index finds both in the active file. Their shared `MarkerId` type lets the editor remove a mixed selection in one call.

```ts
import { IncrementalContext } from '@llvkagami/incremental-value';
import { Store, type IRecord, type RecordId } from '@llvkagami/incremental-store';

type MarkerId = RecordId<AbstractMarker>;

abstract class AbstractMarker implements IRecord<'marker', MarkerId> {
  public static readonly type = 'marker' as const;
  public readonly type = AbstractMarker.type;
  public readonly id: MarkerId;
  private readonly _filePath: string;
  private readonly _lineNumber: number;

  public constructor(id: MarkerId, filePath: string, lineNumber: number) {
    this.id = id;
    this._filePath = filePath;
    this._lineNumber = lineNumber;
  }

  public getFilePath(): string {
    return this._filePath;
  }

  public getLineNumber(): number {
    return this._lineNumber;
  }
}

class Bookmark extends AbstractMarker {}

class Breakpoint extends AbstractMarker {
  private readonly _enabled: boolean;

  public constructor(id: MarkerId, filePath: string, lineNumber: number, enabled: boolean) {
    super(id, filePath, lineNumber);
    this._enabled = enabled;
  }

  public isEnabled(): boolean {
    return this._enabled;
  }
}

const store = new Store<AbstractMarker>(new IncrementalContext());
const markers = store.getTable(AbstractMarker);
const byFile = markers.createIndex((marker) => marker.getFilePath());

// A disabled breakpoint has the key false. Returning undefined skips bookmarks.
const byEnabled = markers.createIndex((marker) =>
  marker instanceof Breakpoint ? marker.isEnabled() : undefined
);

const bookmark = new Bookmark(markers.createId(), 'Main.java', 8);
const breakpoint = new Breakpoint(markers.createId(), 'Main.java', 15, true);
const disabled = new Breakpoint(markers.createId(), 'Main.java', 23, false);
store.put([bookmark, breakpoint, disabled]);

const inMain = byFile.equalTo('Main.java');
console.log(markers.readRecords(inMain, undefined).length); // 3

const enabled = markers.createQuery(inMain.and(byEnabled.equalTo(true)));
console.log(enabled.readFirstRecord(undefined)?.getLineNumber()); // 15

const selection = new Set<MarkerId>([bookmark.id, breakpoint.id]);
store.remove([...selection]);
console.log(enabled.readCount(undefined)); // 0
store.dispose();
```

## Example · Find module references

One file can import several modules. Use `createMultiValueIndex` to look it up by any import name. Repeated imports count once per file.

```ts
import { IncrementalContext } from '@llvkagami/incremental-value';
import { Store, type IRecord, type RecordId } from '@llvkagami/incremental-store';

interface ISourceFile extends IRecord<'file', RecordId<ISourceFile>> {
  readonly imports: readonly string[];
}

const store = new Store<ISourceFile>(new IncrementalContext());
const files = store.getTable('file');
const byImport = files.createMultiValueIndex((file) => file.imports);
const references = files.createQuery(byImport.contains('@llvkagami/event'));

const id = files.createId('editor.ts');
store.put([{ id, type: 'file', imports: ['@llvkagami/event', '@llvkagami/lifecycle'] }]);
console.log(references.readCount(undefined)); // 1

store.put([{ id, type: 'file', imports: ['@llvkagami/lifecycle'] }]);
console.log(references.readCount(undefined)); // 0
store.dispose();
```

## License

[MIT](../../LICENSE)

Derived from [tldraw](https://github.com/tldraw/tldraw) (`packages/store`), Copyright (c) 2024 tldraw Inc., and [Immutable.js](https://github.com/immutable-js/immutable-js), Copyright (c) 2014-present Lee Byron and other contributors, both licensed under the MIT License.
