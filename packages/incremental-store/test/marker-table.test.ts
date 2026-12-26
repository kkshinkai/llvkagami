import {
  Autorun,
  IncrementalContext,
  WritableValue,
  type IReader,
} from '@llvkagami/incremental-value';
import { DisposableStore } from '@llvkagami/lifecycle';
import { afterEach, beforeEach, describe, expect, expectTypeOf, it, vi } from 'vitest';
import {
  Store,
  type HistoryEntry,
  type IdOf,
  type IRecord,
  type RecordId,
  type StoreQuery,
  type StoreTable,
} from '../src/index.js';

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

interface ISourceFile extends IRecord<'file', RecordId<ISourceFile>> {
  readonly path: string;
  readonly lineCount: number;
}

interface IBookmarkedRange extends IRecord<'range', RecordId<IBookmarkedRange>> {
  readonly startId: MarkerId;
  readonly endId: MarkerId;
}

type WorkspaceRecord = AbstractMarker | ISourceFile | IBookmarkedRange;

describe('Editor bookmarks and breakpoints', () => {
  let context: IncrementalContext;
  let store: Store<WorkspaceRecord>;
  let disposables: DisposableStore;

  beforeEach(() => {
    context = new IncrementalContext();
    disposables = new DisposableStore();
    store = disposables.add(new Store<WorkspaceRecord>(context));
  });

  afterEach(() => {
    disposables.dispose();
  });

  it('finds all markers for one file and removes a mixed selection', () => {
    const markers = store.getTable(AbstractMarker);
    const byFile = markers.createIndex((marker) => marker.getFilePath());
    const byEnabled = markers.createIndex((marker) =>
      marker instanceof Breakpoint ? marker.isEnabled() : undefined
    );
    const bookmark = new Bookmark(markers.createId('start'), 'Main.java', 8);
    const breakpoint = new Breakpoint(markers.createId('run'), 'Main.java', 15, true);
    const disabled = new Breakpoint(markers.createId('init'), 'Main.java', 23, false);
    const other = new Breakpoint(markers.createId('parse'), 'Parser.java', 12, true);
    store.put([bookmark, breakpoint, disabled, other]);

    const inMain = byFile.equalTo('Main.java');
    const enabled = markers.createQuery(inMain.and(byEnabled.equalTo(true)));
    expect(new Set(markers.readRecords(inMain, undefined))).toEqual(
      new Set([bookmark, breakpoint, disabled])
    );
    expect(enabled.readFirstRecord(undefined)?.getLineNumber()).toBe(15);
    expect(markers.readIds(byEnabled.equalTo(false), undefined)).toEqual(new Set([disabled.id]));

    const selection = new Set<MarkerId>([bookmark.id, breakpoint.id]);
    store.remove([...selection]);
    expect(enabled.readCount(undefined)).toBe(0);
    expect(markers.readRecords(inMain, undefined)).toEqual([disabled]);
    expect(markers.readRecords(byFile.equalTo('Parser.java'), undefined)).toEqual([other]);
  });

  it('keeps the full table type when a subclass inherits the same discriminator', () => {
    const markers = store.getTable(AbstractMarker);
    const viaSubclass = store.getTable(Breakpoint);
    expect(viaSubclass).toBe(markers);
    expectTypeOf(viaSubclass).toEqualTypeOf<StoreTable<AbstractMarker>>();
    expectTypeOf(store.getTable('marker')).toEqualTypeOf<StoreTable<AbstractMarker>>();
    expectTypeOf(store.getTable<Breakpoint>('marker')).toEqualTypeOf<StoreTable<AbstractMarker>>();
    expectTypeOf(markers.createId()).toEqualTypeOf<MarkerId>();
    expectTypeOf<IdOf<AbstractMarker | ISourceFile>>().toEqualTypeOf<
      MarkerId | RecordId<ISourceFile>
    >();
  });

  it('uses the supplied record type when the store has no declared record union', () => {
    const open = disposables.add(new Store(context));
    expectTypeOf(open.getTable(AbstractMarker)).toEqualTypeOf<StoreTable<AbstractMarker>>();
    expectTypeOf(open.getTable<ISourceFile>('file')).toEqualTypeOf<StoreTable<ISourceFile>>();
  });

  it('keeps the active file query stable when another file gains a breakpoint', () => {
    const markers = store.getTable(AbstractMarker);
    const byFile = markers.createIndex((marker) => marker.getFilePath());
    const byLine = markers.createIndex((marker) => marker.getLineNumber());
    const bookmark = new Bookmark(markers.createId('start'), 'Main.java', 8);
    const first = new Breakpoint(markers.createId('first'), 'Main.java', 15, true);
    const second = new Breakpoint(markers.createId('second'), 'Parser.java', 15, true);
    store.put([bookmark, first]);

    const activeFilePath = new WritableValue(context, 'Main.java');
    const visible: StoreQuery<AbstractMarker> = markers.createQuery((reader) =>
      byFile.equalTo(activeFilePath.read(reader))
    );
    const renders: (readonly AbstractMarker[])[] = [];
    disposables.add(
      new Autorun(context, (reader) => {
        renders.push(visible.readRecords(reader));
      })
    );
    expect(new Set(renders[0])).toEqual(new Set([bookmark, first]));
    expect(visible.readCount(undefined)).toBe(2);

    store.put([second]);
    expect(renders).toHaveLength(1);
    expect(visible.readRecords(undefined)).toBe(renders[0]);
    const atLine = byFile.equalTo('Main.java').and(byLine.equalTo(15));
    expect(markers.readRecords(atLine, undefined)).toEqual([first]);
    expect(markers.readFirstRecord(atLine, undefined)).toBe(first);

    store.remove([bookmark.id]);
    expect(renders[1]).toEqual([first]);
    activeFilePath.set('Parser.java');
    expect(renders[2]).toEqual([second]);
    expect(visible.readFirstRecord(undefined)).toBe(second);
    expect(visible.readIds(undefined)).toEqual(new Set([second.id]));
    activeFilePath.set('Lexer.java');
    expect(renders[3]).toEqual([]);
    expect(visible.readFirstRecord(undefined)).toBeUndefined();
    expect(visible.readCount(undefined)).toBe(0);
  });

  it('[CC1] [CC2] [CC5] caches a line count that depends on two bookmarks', () => {
    const markers = store.getTable(AbstractMarker);
    const ranges = store.getTable('range');
    const startId = markers.createId('start');
    const endId = markers.createId('end');
    const rangeId = ranges.createId('body');
    store.put([new Bookmark(startId, 'Main.java', 10), new Bookmark(endId, 'Main.java', 20)]);

    const derive = vi.fn((range: IBookmarkedRange, reader: IReader) => {
      const start = store.read(range.startId, reader);
      const end = store.read(range.endId, reader);
      if (start === undefined || end === undefined) {
        return undefined;
      }
      return { lineCount: end.getLineNumber() - start.getLineNumber() + 1 };
    });
    const cache = ranges.createComputedCache('rangeSize', derive, {
      areResultsEqual: (a, b) => a.lineCount === b.lineCount,
    });

    expect(cache.read(rangeId, undefined)).toBeUndefined();
    expect(derive).not.toHaveBeenCalled();

    const observed: ({ lineCount: number } | undefined)[] = [];
    disposables.add(
      new Autorun(context, (reader) => {
        observed.push(cache.read(rangeId, reader));
      })
    );
    expect(observed).toEqual([undefined]);

    store.put([{ id: rangeId, type: 'range', startId, endId }]);
    expect(observed).toEqual([undefined, { lineCount: 11 }]);
    const cached = cache.read(rangeId, undefined);
    expect(cache.read(rangeId, undefined)).toBe(cached);
    expect(derive).toHaveBeenCalledTimes(1);

    // Inserting five lines before the range leaves its length unchanged.
    const tx = store.beginTransaction();
    try {
      store.put([new Bookmark(startId, 'Main.java', 15)]);
      store.put([new Bookmark(endId, 'Main.java', 25)]);
      tx.commit();
    } finally {
      tx.dispose();
    }
    expect(derive).toHaveBeenCalledTimes(2);
    expect(cache.read(rangeId, undefined)).toBe(cached);
    expect(observed).toHaveLength(2);

    store.put([new Bookmark(endId, 'Main.java', 26)]);
    expect(observed).toEqual([undefined, { lineCount: 11 }, { lineCount: 12 }]);
  });

  it('clamps marker positions and clears markers when their file is deleted', () => {
    const markers = store.getTable(AbstractMarker);
    const files = store.getTable('file');
    const byPath = files.createIndex((file) => file.path);
    const byFile = markers.createIndex((marker) => marker.getFilePath());

    const clamp = (marker: AbstractMarker): AbstractMarker => {
      const path = marker.getFilePath();
      const file = files.readFirstRecord(byPath.equalTo(path), undefined);
      if (file === undefined || marker.getLineNumber() <= file.lineCount) {
        return marker;
      }
      return marker instanceof Breakpoint
        ? new Breakpoint(marker.id, path, file.lineCount, marker.isEnabled())
        : new Bookmark(marker.id, path, file.lineCount);
    };

    disposables.add(
      markers.onWillCreate((marker, source) => (source === 'user' ? clamp(marker) : marker))
    );
    disposables.add(
      markers.onWillUpdate((_prev, next, source) => (source === 'user' ? clamp(next) : next))
    );
    disposables.add(
      files.onDidDelete((file) => {
        store.remove([...markers.readIds(byFile.equalTo(file.path), undefined)]);
      })
    );

    const file: ISourceFile = {
      id: files.createId('main'),
      type: 'file',
      path: 'Main.java',
      lineCount: 20,
    };
    const bookmark = new Bookmark(markers.createId('start'), file.path, 24);
    const breakpoint = new Breakpoint(markers.createId('run'), file.path, 12, true);
    const other = new Bookmark(markers.createId('parse'), 'Parser.java', 5);
    store.put([file]);
    store.put([bookmark, breakpoint, other]);
    expect(store.read(bookmark.id, undefined)?.getLineNumber()).toBe(20);
    expect(store.read(breakpoint.id, undefined)).toBe(breakpoint);
    store.put([new Breakpoint(breakpoint.id, file.path, 25, true)]);
    expect(store.read(breakpoint.id, undefined)).toEqual(
      new Breakpoint(breakpoint.id, file.path, 20, true)
    );

    const history: HistoryEntry<WorkspaceRecord>[] = [];
    disposables.add(store.onDidChange((entry) => history.push(entry)));
    store.remove([file.id]);
    expect(store.readHas(file.id, undefined)).toBe(false);
    expect(markers.readAllRecords(undefined)).toEqual([other]);
    expect(history).toHaveLength(1);
    expect(new Set(Object.keys(history[0].changes.removed))).toEqual(
      new Set([file.id, bookmark.id, breakpoint.id])
    );
  });

  it('reports a removed file and its dependent breakpoint in separate passes of one commit', () => {
    const files = store.getTable('file');
    const markers = store.getTable(AbstractMarker);
    const file: ISourceFile = {
      id: files.createId('main'),
      type: 'file',
      path: 'Main.java',
      lineCount: 20,
    };
    const breakpoint = new Breakpoint(markers.createId('run'), file.path, 12, true);
    store.put([file, breakpoint]);

    const log: string[] = [];
    const pending: HistoryEntry<WorkspaceRecord>[] = [];
    const committed: HistoryEntry<WorkspaceRecord>[] = [];
    disposables.add(store.onDidChange(({ source }) => log.push(`history:${source}`)));
    disposables.add(files.onDidDelete(() => log.push('file')));
    disposables.add(markers.onDidDelete(() => log.push('marker')));
    disposables.add(
      store.onWillCommit((changes) => {
        if (changes.removed[file.id]) {
          store.remove([breakpoint.id]);
        }
      })
    );
    disposables.add(
      store.onWillCommit((changes, source) => {
        log.push(`will:${source}:${store.isInTransaction()}`);
        pending.push({ changes, source });
      })
    );
    disposables.add(
      store.onDidCommit((entry) => {
        log.push(`did:${entry.source}:${store.isInTransaction()}`);
        committed.push(entry);
      })
    );

    const tx = store.beginTransaction({ source: 'remote' });
    try {
      store.remove([file.id]);
      tx.commit();
    } finally {
      tx.dispose();
    }
    expect(log).toEqual([
      'file', 'will:remote:true', 'marker', 'will:user:true',
      'did:remote:false', 'history:remote', 'history:user',
    ]);
    expect(pending[0].changes.removed).toEqual({ [file.id]: file });
    expect(pending[1].changes.removed).toEqual({ [breakpoint.id]: breakpoint });
    expect(committed).toHaveLength(1);
    expect(committed[0].changes.removed).toEqual({
      [file.id]: file,
      [breakpoint.id]: breakpoint,
    });
  });
});
