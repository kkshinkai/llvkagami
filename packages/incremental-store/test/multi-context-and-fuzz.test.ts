import {
  ComputedValue,
  EqualityComparer,
  IncrementalContext,
  Reaction,
  RESET_VALUE,
  WritableValue,
  type IEquatable,
} from '@llvkagami/incremental-value';
import { DisposableStore } from '@llvkagami/lifecycle';
import { describe, expect, it, test } from 'vitest';
import {
  AtomMap,
  AtomSet,
  Store,
  type CollectionDiff,
  type IdOf,
  type IndexDiff,
  type IRecord,
  type RecordId,
} from '../src/index.js';

class Author implements IRecord<'author', RecordId<Author>>, IEquatable<Author> {
  public static readonly type = 'author' as const;
  public readonly type = Author.type;
  public readonly id: RecordId<Author>;
  private readonly _name: string;
  private readonly _age: number;

  public constructor(id: RecordId<Author>, name: string, age = 23) {
    this.id = id;
    this._name = name;
    this._age = age;
  }

  public getName(): string {
    return this._name;
  }

  public getAge(): number {
    return this._age;
  }

  public withName(name: string): Author {
    return new Author(this.id, name, this._age);
  }

  public withAge(age: number): Author {
    return new Author(this.id, this._name, age);
  }

  public equals(other: Author): boolean {
    return this.id === other.id && this._name === other._name && this._age === other._age;
  }
}

class Book implements IRecord<'book', RecordId<Book>>, IEquatable<Book> {
  public static readonly type = 'book' as const;
  public readonly type = Book.type;
  public readonly id: RecordId<Book>;
  private readonly _title: string;
  private readonly _authorId: RecordId<Author>;

  public constructor(id: RecordId<Book>, title: string, authorId: RecordId<Author>) {
    this.id = id;
    this._title = title;
    this._authorId = authorId;
  }

  public getTitle(): string {
    return this._title;
  }

  public getAuthorId(): RecordId<Author> {
    return this._authorId;
  }

  public withTitle(title: string): Book {
    return new Book(this.id, title, this._authorId);
  }

  public withAuthorId(authorId: RecordId<Author>): Book {
    return new Book(this.id, this._title, authorId);
  }

  public equals(other: Book): boolean {
    return (
      this.id === other.id &&
      this._title === other._title &&
      this._authorId === other._authorId
    );
  }
}

type LibraryRecord = Author | Book;

describe('Multi-IncrementalContext isolation', () => {
  it('rejects cross-context readers and cross-store/cross-table StoreIndex queries while isolating transactions', () => {
    const disposables = new DisposableStore();
    try {
      const ctxA = new IncrementalContext();
      const ctxB = new IncrementalContext();

      const mapA = new AtomMap<string, number>(ctxA, [['k', 1]]);
      const setA = new AtomSet<string>(ctxA, ['v']);
      const storeA = disposables.add(new Store<LibraryRecord>(ctxA));
      const storeB = disposables.add(new Store<LibraryRecord>(ctxB));

      const authorsA = storeA.getTable(Author);
      const booksA = storeA.getTable(Book);
      const authorsB = storeB.getTable(Author);

      const aId = authorsA.createId('1');
      storeA.put([new Author(aId, 'Le Guin', 40)]);
      storeB.put([new Author(aId, 'Asimov', 50)]);

      const indexA = authorsA.createIndex((a) => a.getName());
      const cacheA = authorsA.createComputedCache('upper', (a) => a.getName().toUpperCase());

      // Untracked `read(..., undefined)` works freely across contexts
      const untrackedFromB = new ComputedValue(ctxB, () => ({
        fromMap: mapA.read('k', undefined),
        fromSet: setA.readHas('v', undefined),
        fromStore: storeA.read(aId, undefined)?.getName(),
        fromIndex: indexA.read(undefined).get('Le Guin')?.size,
        fromCache: cacheA.read(aId, undefined),
      }));
      expect(untrackedFromB.read(undefined)).toEqual({
        fromMap: 1,
        fromSet: true,
        fromStore: 'Le Guin',
        fromIndex: 1,
        fromCache: 'LE GUIN',
      });

      // Tracked reads with a `reader` belonging to `ctxB` fail immediately!
      expect(() =>
        new ComputedValue(ctxB, (reader) => mapA.read('k', reader)).read(undefined)
      ).toThrow('IncrementalContext');
      expect(() =>
        new ComputedValue(ctxB, (reader) => mapA.read('missing', reader)).read(undefined)
      ).toThrow('IncrementalContext');
      expect(() =>
        new ComputedValue(ctxB, (reader) => setA.readHas('v', reader)).read(undefined)
      ).toThrow('IncrementalContext');
      expect(() =>
        new ComputedValue(ctxB, (reader) => storeA.read(aId, reader)).read(undefined)
      ).toThrow('IncrementalContext');
      expect(() =>
        new ComputedValue(ctxB, (reader) => indexA.read(reader)).read(undefined)
      ).toThrow('IncrementalContext');
      expect(() =>
        new ComputedValue(ctxB, (reader) => cacheA.read(aId, reader)).read(undefined)
      ).toThrow('IncrementalContext');

      // Both immediate and maintained queries reject foreign indexes.
      expect(() => authorsB.readRecords(indexA.equalTo('Le Guin'), undefined)).toThrow(
        'different IncrementalContext'
      );
      expect(() =>
        authorsB.createQuery(() => indexA.equalTo('Le Guin')).readIds(undefined)
      ).toThrow('different IncrementalContext');

      expect(() =>
        // @ts-expect-error The table also rejects conditions of another record type at runtime.
        booksA.readRecords(indexA.equalTo('Le Guin'), undefined)
      ).toThrow('cannot use StoreIndex for record type "author"');

      // Aborting a transaction on `storeA` never affects `storeB`
      const txA = storeA.beginTransaction();
      try {
        storeA.update(aId, (a) => a.withName('TemporaryA'));
        storeB.update(aId, (a) => a.withName('CommittedB'));
        txA.abort();
      } finally {
        txA.dispose();
      }

      expect(storeA.read(aId, undefined)?.getName()).toBe('Le Guin');
      expect(storeB.read(aId, undefined)?.getName()).toBe('CommittedB');
    } finally {
      disposables.dispose();
    }
  });
});

// Deterministic state-machine fuzzing adapted from upstream `recordStoreFuzzing.test.ts`,
// extended with immutable classes and randomized nested transaction commit/abort rounds.

const BOOK_TITLES = [
  'Breakfast of Champions',
  'Slaughterhouse-Five',
  "Cat's Cradle",
  'The Sirens of Titan',
  'Mother Night',
  'Galapagos',
  'Bluebeard',
  'Hocus Pocus',
  'Player Piano',
  'The Caves of Steel',
  'The Martian Chronicles',
] as const;

const AUTHOR_NAMES = [
  'Kurt Vonnegut',
  'Douglas Adams',
  'Isaac Asimov',
  'Ray Bradbury',
  'Robert A. Heinlein',
  'Arthur C. Clarke',
  'Frank Herbert',
  'J.R.R. Tolkien',
  'Philip K. Dick',
  'Ursula K. Le Guin',
  'William Gibson',
] as const;

function createRng(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state * 9301 + 49297) % 233280;
    return state / 233280;
  };
}

function recreateIndexFromDiffs<TKey, TId extends RecordId<any>>(
  diffs: readonly IndexDiff<any, TKey>[]
): Map<TKey, Set<TId>> {
  const result = new Map<TKey, Set<TId>>();
  for (const diff of diffs) {
    for (const [key, changes] of diff) {
      const bucket = result.get(key) ?? new Set<TId>();
      if (changes.added !== undefined) {
        for (const id of changes.added) {
          bucket.add(id as TId);
        }
      }
      if (changes.removed !== undefined) {
        for (const id of changes.removed) {
          bucket.delete(id as TId);
        }
      }
      if (bucket.size === 0) {
        result.delete(key);
      } else {
        result.set(key, bucket);
      }
    }
  }
  return result;
}

function recreateSetFromDiffs<T>(diffs: readonly CollectionDiff<T>[]): Set<T> {
  const result = new Set<T>();
  for (const diff of diffs) {
    if (diff.added !== undefined) {
      for (const item of diff.added) {
        result.add(item);
      }
    }
    if (diff.removed !== undefined) {
      for (const item of diff.removed) {
        result.delete(item);
      }
    }
  }
  return result;
}

const bookIdSort = (a: Book, b: Book): number => a.id.localeCompare(b.id);

function runFuzzSeed(seed: number, includeRollbacks: boolean): void {
  const context = new IncrementalContext();
  const store = new Store<LibraryRecord>(context);
  try {
    const authors = store.getTable(Author, {
      isEqual: EqualityComparer.forEquatable(),
    });
    const books = store.getTable(Book, {
      isEqual: EqualityComparer.forEquatable(),
    });

    const authorNameIndex = authors.createIndex((a) => a.getName());
    const bookAuthorIdIndex = books.createIndex((b) => b.getAuthorId());
    const bookTitleIndex = books.createIndex((b) => b.getTitle());

    // Referential integrity cascade: deleting an author removes their books
    authors.onBeforeDelete((author) => {
      const authoredBookIds = bookAuthorIdIndex.read(undefined).get(author.id);
      if (authoredBookIds !== undefined && authoredBookIds.size > 0) {
        store.remove([...authoredBookIds]);
      }
    });

    const rand = createRng(seed);
    const pickBookTitle = (): string => BOOK_TITLES[Math.floor(rand() * BOOK_TITLES.length)];
    const pickAuthorName = (): string => AUTHOR_NAMES[Math.floor(rand() * AUTHOR_NAMES.length)];

    const authorIdParam = new WritableValue<RecordId<Author>>(
      context,
      authors.createId('does-not-exist')
    );
    const bookTitleParam = new WritableValue<string>(context, pickBookTitle());
    const authorNameParam = new WritableValue<string>(context, pickAuthorName());

    const booksByAuthorQuery = books.createQuery((reader) =>
      bookAuthorIdIndex.equalTo(authorIdParam.read(reader))
    );
    const booksByTitleQuery = books.createQuery((reader) =>
      bookTitleIndex.equalTo(bookTitleParam.read(reader))
    );
    const authorIdsNotNameQuery = authors.createQuery((reader) =>
      authorNameIndex.notEqualTo(authorNameParam.read(reader))
    );

    const accumulatedAuthorNameDiffs: IndexDiff<Author, string>[] = [];
    const accumulatedBookAuthorDiffs: IndexDiff<Book, RecordId<Author>>[] = [];
    const accumulatedAuthorNotNameSetDiffs: CollectionDiff<IdOf<Author>>[] = [];

    let latestBooksByAuthor: readonly Book[] = [];
    let latestBooksByTitle: readonly Book[] = [];
    let latestAuthorIdsNotName: ReadonlySet<RecordId<Author>> = new Set();
    let isFirstCheck = true;

    const checker = new Reaction(context, (reader) => {
      const d1 = reader.readDiff(authorNameIndex);
      const d2 = reader.readDiff(bookAuthorIdIndex);
      const d3 = reader.readDiff(authorIdsNotNameQuery.getIdHistory());
      latestBooksByAuthor = booksByAuthorQuery.readRecords(reader);
      latestBooksByTitle = booksByTitleQuery.readRecords(reader);
      latestAuthorIdsNotName = authorIdsNotNameQuery.readIds(reader);

      if (!includeRollbacks) {
        if (d1 === RESET_VALUE || d2 === RESET_VALUE || d3 === RESET_VALUE) {
          if (!isFirstCheck) {
            throw new Error(`Unexpected RESET_VALUE in non-rollback fuzz seed ${seed}`);
          }
          isFirstCheck = false;
          return;
        }
        accumulatedAuthorNameDiffs.push(...d1);
        accumulatedBookAuthorDiffs.push(...d2);
        accumulatedAuthorNotNameSetDiffs.push(...d3);
      }
      isFirstCheck = false;
    });
    checker.execute();

    const deletedPool = new Set<LibraryRecord>();
    let idCounter = 0;

    const performSingleRandomMutation = (): void => {
      const liveAuthors = store
        .readAllRecords(undefined)
        .filter((r): r is Author => r.type === Author.type);
      const liveBooks = store
        .readAllRecords(undefined)
        .filter((r): r is Book => r.type === Book.type);

      const category = Math.floor(rand() * 3);
      if (category === 0 && liveAuthors.length > 0) {
        // Book operation
        const op = Math.floor(rand() * 5);
        if (op === 0 || liveBooks.length === 0) {
          const recycled =
            rand() < 0.3
              ? [...deletedPool].find(
                  (r): r is Book =>
                    r.type === Book.type && store.readHas(r.getAuthorId(), undefined)
                )
              : undefined;
          if (recycled !== undefined) {
            deletedPool.delete(recycled);
            store.put([recycled]);
          } else {
            const owner = liveAuthors[Math.floor(rand() * liveAuthors.length)];
            store.put([
              new Book(books.createId(`b_${++idCounter}`), pickBookTitle(), owner.id),
            ]);
          }
        } else if (op === 1) {
          const target = liveBooks[Math.floor(rand() * liveBooks.length)];
          deletedPool.add(target);
          store.remove([target.id]);
        } else if (op === 2 || op === 3) {
          const target = liveBooks[Math.floor(rand() * liveBooks.length)];
          store.put([target.withTitle(pickBookTitle())]);
        } else {
          const target = liveBooks[Math.floor(rand() * liveBooks.length)];
          const newOwner = liveAuthors[Math.floor(rand() * liveAuthors.length)];
          store.put([target.withAuthorId(newOwner.id)]);
        }
      } else if (category === 1 || liveAuthors.length === 0) {
        // Author operation
        const op = Math.floor(rand() * 5);
        if (op === 0 || liveAuthors.length === 0) {
          const recycled =
            rand() < 0.3
              ? [...deletedPool].find((r): r is Author => r.type === Author.type)
              : undefined;
          if (recycled !== undefined) {
            deletedPool.delete(recycled);
            store.put([recycled]);
          } else {
            store.put([
              new Author(
                authors.createId(`a_${++idCounter}`),
                pickAuthorName(),
                Math.floor(rand() * 90)
              ),
            ]);
          }
        } else if (op === 1) {
          const target = liveAuthors[Math.floor(rand() * liveAuthors.length)];
          deletedPool.add(target);
          store.remove([target.id]);
        } else if (op === 2 || op === 3) {
          const target = liveAuthors[Math.floor(rand() * liveAuthors.length)];
          store.put([target.withName(pickAuthorName())]);
        } else {
          const target = liveAuthors[Math.floor(rand() * liveAuthors.length)];
          store.put([target.withAge(Math.floor(rand() * 100))]);
        }
      } else {
        // Query param update
        if (rand() > 0.5 && liveAuthors.length > 0) {
          const picked = liveAuthors[Math.floor(rand() * liveAuthors.length)];
          authorIdParam.set(picked.id);
        } else {
          bookTitleParam.set(pickBookTitle());
        }
      }
    };

    const numSteps = 150;
    for (let step = 0; step < numSteps; step++) {
      if (includeRollbacks && rand() < 0.25) {
        const tx = store.beginTransaction();
        try {
          performSingleRandomMutation();
          if (rand() < 0.5) {
            // Read mid-transaction before rolling back to exercise QH4!
            authorNameIndex.read(undefined);
            booksByAuthorQuery.readRecords(undefined);
            authorIdsNotNameQuery.readIds(undefined);
          }
          if (rand() < 0.6) {
            tx.abort();
          } else {
            tx.commit();
          }
        } finally {
          tx.dispose();
        }
      } else {
        performSingleRandomMutation();
      }

      if (rand() > 0.5) {
        checker.execute();

        const freshAuthorNameIdx = authors.createIndex((a) => a.getName()).read(undefined);
        const freshBookAuthorIdx = books.createIndex((b) => b.getAuthorId()).read(undefined);

        expect(authorNameIndex.read(undefined)).toEqual(freshAuthorNameIdx);
        expect(bookAuthorIdIndex.read(undefined)).toEqual(freshBookAuthorIdx);

        if (!includeRollbacks) {
          expect(
            recreateIndexFromDiffs<string, RecordId<Author>>(accumulatedAuthorNameDiffs)
          ).toEqual(freshAuthorNameIdx);
          expect(
            recreateIndexFromDiffs<RecordId<Author>, RecordId<Book>>(accumulatedBookAuthorDiffs)
          ).toEqual(freshBookAuthorIdx);
          expect(recreateSetFromDiffs(accumulatedAuthorNotNameSetDiffs)).toEqual(
            latestAuthorIdsNotName
          );
        }

        const expectedBooksByAuthor = store
          .readAllRecords(undefined)
          .filter(
            (r): r is Book =>
              r.type === Book.type && r.getAuthorId() === authorIdParam.read(undefined)
          )
          .sort(bookIdSort);
        expect([...latestBooksByAuthor].sort(bookIdSort)).toEqual(expectedBooksByAuthor);
        const byAuthor = bookAuthorIdIndex.equalTo(authorIdParam.read(undefined));
        expect([...books.readRecords(byAuthor, undefined)].sort(bookIdSort)).toEqual(
          expectedBooksByAuthor
        );

        const expectedBooksByTitle = store
          .readAllRecords(undefined)
          .filter(
            (r): r is Book =>
              r.type === Book.type && r.getTitle() === bookTitleParam.read(undefined)
          )
          .sort(bookIdSort);
        expect([...latestBooksByTitle].sort(bookIdSort)).toEqual(expectedBooksByTitle);

        const expectedAuthorsNotName = new Set(
          store
            .readAllRecords(undefined)
            .filter(
              (r): r is Author =>
                r.type === Author.type && r.getName() !== authorNameParam.read(undefined)
            )
            .map((a) => a.id)
        );
        expect(latestAuthorIdsNotName).toEqual(expectedAuthorsNotName);
      }
    }

    checker.dispose();
  } finally {
    store.dispose();
  }
}

describe('Deterministic state-machine fuzzing', () => {
  const deterministicSeeds = [
    1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 128383, 894844, 436077,
  ];

  for (const seed of deterministicSeeds) {
    test(`incremental diff & query parity (seed ${seed})`, () => {
      runFuzzSeed(seed, false);
    });
  }

  const rollbackSeeds = [101, 202, 303, 404, 505, 128383, 894844, 436077];
  for (const seed of rollbackSeeds) {
    test(`transactional commit/abort rollback parity (seed ${seed})`, () => {
      runFuzzSeed(seed, true);
    });
  }
});
