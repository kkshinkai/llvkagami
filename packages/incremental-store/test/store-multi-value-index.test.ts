import {
  Autorun,
  IncrementalContext,
  RESET_VALUE,
  WritableValue,
} from '@llvkagami/incremental-value';
import { DisposableStore } from '@llvkagami/lifecycle';
import { afterEach, beforeEach, describe, expect, expectTypeOf, it, vi } from 'vitest';
import {
  Store,
  StoreCondition,
  StoreMultiValueIndex,
  type IndexMap,
  type IRecord,
  type RecordId,
  type StoreTable,
} from '../src/index.js';

class SourceFile implements IRecord<'file', RecordId<SourceFile>> {
  public static readonly type = 'file' as const;
  public readonly type = SourceFile.type;
  public readonly id: RecordId<SourceFile>;
  private readonly _projectId: string;
  private readonly _imports: readonly string[] | undefined;

  public constructor(id: RecordId<SourceFile>, projectId: string, imports?: readonly string[]) {
    this.id = id;
    this._projectId = projectId;
    this._imports = imports;
  }

  public getProjectId(): string {
    return this._projectId;
  }

  public getImportedModuleNames(): readonly string[] | undefined {
    return this._imports;
  }

  public withImports(imports?: readonly string[]): SourceFile {
    return new SourceFile(this.id, this._projectId, imports);
  }
}

interface IProject extends IRecord<'project', RecordId<IProject>> {
  readonly dependencies: ReadonlySet<string>;
}

describe('StoreTable.createMultiValueIndex', () => {
  let context: IncrementalContext;
  let disposables: DisposableStore;
  let store: Store<SourceFile | IProject>;
  let files: StoreTable<SourceFile>;

  beforeEach(() => {
    context = new IncrementalContext();
    disposables = new DisposableStore();
    store = disposables.add(new Store<SourceFile | IProject>(context));
    files = store.getTable(SourceFile);
  });

  afterEach(() => {
    disposables.dispose();
  });

  it('indexes distinct names lazily and leaves ordinary array keys intact', () => {
    const modules = ['event', 'lifecycle', 'event'];
    const a = new SourceFile(files.createId('a'), 'editor', modules);
    const b = new SourceFile(files.createId('b'), 'editor', ['event']);
    const empty = new SourceFile(files.createId('empty'), 'editor', []);
    const missing = new SourceFile(files.createId('missing'), 'editor');
    const projects = store.getTable('project');
    store.put([
      a,
      b,
      empty,
      missing,
      { type: 'project', id: projects.createId(), dependencies: new Set(['unrelated']) },
    ]);

    const extract = vi.fn((file: SourceFile) => file.getImportedModuleNames());
    const byImport = files.createMultiValueIndex(extract, { name: 'imports' });
    expectTypeOf(byImport).toEqualTypeOf<StoreMultiValueIndex<SourceFile, string>>();
    expectTypeOf(byImport.contains).parameter(0).toEqualTypeOf<string>();
    expect(byImport).toBeInstanceOf(StoreMultiValueIndex);
    expect(byImport.getTable()).toBe(files);
    expect(byImport.getRecordType()).toBe('file');
    expect(byImport.getName()).toBe('imports');
    expect(extract).not.toHaveBeenCalled();

    const map = byImport.read(undefined);
    expectTypeOf(map).toEqualTypeOf<IndexMap<SourceFile, string>>();
    expect(map).toEqual(
      new Map([
        ['event', new Set([a.id, b.id])],
        ['lifecycle', new Set([a.id])],
      ])
    );
    expect(byImport.read(undefined)).toBe(map);
    expect(extract).toHaveBeenCalledTimes(4);

    const single = files.createIndex((file) => file.getImportedModuleNames());
    expect(single.read(undefined).get(modules)).toEqual(new Set([a.id]));
    expect(single.read(undefined).get([...modules])).toBeUndefined();
  });

  it('emits net bucket changes and preserves snapshots across edits, deletion and recreation', () => {
    const a = new SourceFile(files.createId('a'), 'editor', ['event', 'lifecycle']);
    const b = new SourceFile(files.createId('b'), 'core', ['event']);
    store.put([a, b]);
    const extract = vi.fn((file: SourceFile) => file.getImportedModuleNames());
    const index = files.createMultiValueIndex(extract);
    const before = index.read(undefined);
    const revision = context.getRevision();
    extract.mockClear();

    store.put([a.withImports(['lifecycle', 'event', 'lifecycle'])]);
    expect(index.read(undefined)).toBe(before);
    expect(index.getDiffSince(revision)).toEqual([]);
    expect(extract).toHaveBeenCalledTimes(2);

    store.put([a.withImports(['event', 'store', 'store'])]);
    const after = index.read(undefined);
    expect(after.get('event')).toBe(before.get('event'));
    expect(after.has('lifecycle')).toBe(false);
    expect(before.get('lifecycle')).toEqual(new Set([a.id]));
    expect(before.has('store')).toBe(false);
    expect(index.getDiffSince(revision)).toEqual([
      new Map([
        ['lifecycle', { removed: new Set([a.id]) }],
        ['store', { added: new Set([a.id]) }],
      ]),
    ]);

    store.put([a.withImports()]);
    expect(index.read(undefined)).toEqual(new Map([['event', new Set([b.id])]]));
    store.put([a.withImports(['event', 'event'])]);
    expect(index.read(undefined).get('event')).toEqual(new Set([a.id, b.id]));
    store.remove([a.id, b.id]);
    expect(index.read(undefined).size).toBe(0);
    store.put([a]);
    expect(index.read(undefined).get('lifecycle')).toEqual(new Set([a.id]));
  });

  it('combines membership with other keys and single-value filters', () => {
    const a = new SourceFile(files.createId('a'), 'editor', ['event', 'store']);
    const b = new SourceFile(files.createId('b'), 'core', ['event', 'store']);
    const c = new SourceFile(files.createId('c'), 'editor', ['event']);
    store.put([a, b, c]);
    const byProject = files.createIndex((file) => file.getProjectId());
    const byImport = files.createMultiValueIndex((file) => file.getImportedModuleNames());
    const both = byImport.contains('event').and(byImport.contains('store'));
    const inEditor = byProject.equalTo('editor');
    const condition = StoreCondition.and(inEditor, both);

    expect(condition.equals(inEditor.and(both))).toBe(true);
    expect(byImport.contains('event').equals(byImport.contains('store'))).toBe(false);
    expect(condition.matches(a)).toBe(true);
    expect(condition.matches(b)).toBe(false);
    expect(condition.matches(c)).toBe(false);
    expect(files.readIds(both, undefined)).toEqual(new Set([a.id, b.id]));
    expect(files.readFirstRecord(condition, undefined)).toBe(a);
    expect(files.readRecords(condition, undefined)).toEqual([a]);

    const query = files.createQuery(condition);
    expect(query.readRecords(undefined)).toEqual([a]);
    const revision = context.getRevision();
    const edited = c.withImports(['store', 'event']);
    store.put([a.withImports(['store']), edited]);
    expect(query.readRecords(undefined)).toEqual([edited]);
    expect(query.getIdHistory().getDiffSince(revision)).toEqual([
      { added: new Set([c.id]), removed: new Set([a.id]) },
    ]);
  });

  it('tracks a changing module and isolates ID readers from unrelated edits', () => {
    const byImport = files.createMultiValueIndex((file) => file.getImportedModuleNames());
    const moduleName = new WritableValue(context, 'event');
    const query = files.createQuery((reader) => byImport.contains(moduleName.read(reader)));
    const event = byImport.contains('event');
    const memberships: ReadonlySet<RecordId<SourceFile>>[] = [];
    const snapshots: (readonly SourceFile[])[] = [];
    disposables.add(
      new Autorun(context, (reader) => {
        memberships.push(query.readIds(reader));
      })
    );
    disposables.add(
      new Autorun(context, (reader) => {
        snapshots.push(files.readRecords(event, reader));
      })
    );

    const a = new SourceFile(files.createId('a'), 'editor', ['event']);
    const b = new SourceFile(files.createId('b'), 'editor', ['store']);
    expect(query.readCount(undefined)).toBe(0);
    store.put([a]);
    expect(query.readFirstRecord(undefined)).toBe(a);
    const original = query.readRecords(undefined);
    store.put([b]);
    expect(query.readRecords(undefined)).toBe(original);
    const edited = a.withImports(['event', 'lifecycle']);
    store.put([edited]);
    expect(query.readRecords(undefined)).toEqual([edited]);
    expect(snapshots.at(-1)).toEqual([edited]);
    expect(memberships).toEqual([new Set(), new Set([a.id])]);

    moduleName.set('store');
    expect(query.readFirstRecord(undefined)).toBe(b);
    store.remove([b.id]);
    expect(query.readCount(undefined)).toBe(0);
    expect(memberships).toEqual([new Set(), new Set([a.id]), new Set([b.id]), new Set()]);
  });

  it('uses Map equality and ignores undefined keys in both lookup and record matching', () => {
    const ref = { name: 'module' };
    const a = new SourceFile(files.createId('a'), 'editor', ['event']);
    const b = new SourceFile(files.createId('b'), 'editor');
    const index = files.createMultiValueIndex(function* (file) {
      yield undefined;
      if (file.getImportedModuleNames() !== undefined) {
        yield NaN;
        yield -0;
        yield null;
        yield ref;
        yield NaN;
      }
    });
    expectTypeOf(index.contains).parameter(0).toEqualTypeOf<number | null | typeof ref>();
    store.put([a, b]);
    const before = index.read(undefined);
    expect(before.size).toBe(4);
    expect(index.contains(NaN).equals(index.contains(NaN))).toBe(true);
    expect(index.contains(ref).matches(a)).toBe(true);
    expect(index.contains({ ...ref }).matches(a)).toBe(false);
    expect(files.readIds(index.contains({ ...ref }), undefined).size).toBe(0);
    for (const key of [NaN, 0, null, ref]) {
      const condition = index.contains(key);
      expect(condition.matches(a)).toBe(true);
      expect(condition.matches(b)).toBe(false);
      expect(files.readRecords(condition, undefined)).toEqual([a]);
    }
    const query = files.createQuery(index.contains(NaN));
    expect(query.readCount(undefined)).toBe(1);
    store.put([a.withImports(), b.withImports(['event'])]);
    expect(query.readIds(undefined)).toEqual(new Set([b.id]));
    expect(index.read(undefined).get(NaN)).toEqual(new Set([b.id]));
  });

  it('accepts immutable sets and cancels changes between reads', () => {
    const projects = store.getTable('project');
    const project: IProject = {
      id: projects.createId('editor'),
      type: 'project',
      dependencies: new Set(['event', 'store']),
    };
    const index = projects.createMultiValueIndex((record) => record.dependencies);
    const query = projects.createQuery(index.contains('event'));
    store.put([project]);
    const initial = index.read(undefined);
    const revision = context.getRevision();
    expect(query.readCount(undefined)).toBe(1);
    store.put([{ ...project, dependencies: new Set(['store']) }]);
    expect(query.readCount(undefined)).toBe(0);
    store.put([project]);
    expect(query.readCount(undefined)).toBe(1);
    expect(index.read(undefined)).toBe(initial);
    expect(index.getDiffSince(revision)).toEqual([]);
    expect(project.dependencies).toEqual(new Set(['event', 'store']));
  });

  it('rebuilds after a rollback and after the table history expires', () => {
    const file = new SourceFile(files.createId(), 'editor', ['event']);
    const index = files.createMultiValueIndex((record) => record.getImportedModuleNames());
    const query = files.createQuery(index.contains('event'));
    store.put([file]);
    expect(query.readCount(undefined)).toBe(1);
    const tx = store.beginTransaction();
    try {
      store.put([file.withImports(['aborted'])]);
      expect(query.readCount(undefined)).toBe(0);
      expect(index.read(undefined).has('aborted')).toBe(true);
      tx.abort();
    } finally {
      tx.dispose();
    }
    store.put([file.withImports(['event', 'lifecycle'])]);
    expect(query.readCount(undefined)).toBe(1);
    expect(index.read(undefined).has('aborted')).toBe(false);

    const history = files.history();
    const revision = context.getRevision();
    for (let i = 0; i < 105; i++) {
      store.put([file.withImports(['store', String(i)])]);
      history.read(undefined);
    }
    expect(history.getDiffSince(revision)).toBe(RESET_VALUE);
    expect(index.read(undefined)).toEqual(
      new Map([
        ['store', new Set([file.id])],
        ['104', new Set([file.id])],
      ])
    );
    expect(query.readCount(undefined)).toBe(0);
    store.put([file]);
    expect(query.readCount(undefined)).toBe(1);
  });

  it('rejects foreign indexes before short-circuiting a condition', () => {
    const other = disposables.add(new Store<SourceFile>(context));
    const isolated = disposables.add(new Store<SourceFile>(new IncrementalContext()));
    const foreign = other
      .getTable(SourceFile)
      .createMultiValueIndex((file) => file.getImportedModuleNames())
      .contains('event');
    const differentContext = isolated
      .getTable(SourceFile)
      .createMultiValueIndex((file) => file.getImportedModuleNames())
      .contains('event');
    const local = files.createIndex((file) => file.getProjectId()).equalTo('missing');
    expect(() => files.readIds(local.and(foreign), undefined)).toThrow('different Store');
    expect(() => files.createQuery(foreign)).toThrow('different Store');
    expect(() => files.createQuery(() => foreign).readIds(undefined)).toThrow('different Store');
    expect(() => files.readRecords(differentContext, undefined)).toThrow(
      'different IncrementalContext'
    );
    const projects = store.getTable('project');
    const dependency = projects.createMultiValueIndex((project) => project.dependencies);
    expect(() =>
      // @ts-expect-error Conditions from another table must also fail at runtime.
      files.readRecords(dependency.contains('event'), undefined)
    ).toThrow('record type "project"');
  });
});
