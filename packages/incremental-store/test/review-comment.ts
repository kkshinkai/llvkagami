import type { IEquatable } from '@llvkagami/incremental-value';
import type { IRecord, RecordId } from '../src/index.js';

export class ReviewComment
  implements IRecord<'comment', RecordId<ReviewComment>>, IEquatable<ReviewComment>
{
  public static readonly type = 'comment' as const;
  public readonly type = ReviewComment.type;
  public readonly id: RecordId<ReviewComment>;
  private readonly _text: string;
  private readonly _line: number;
  private readonly _column: number;
  private readonly _locked: boolean;

  public constructor(
    id: RecordId<ReviewComment>,
    text: string,
    line = 0,
    column = 0,
    locked = false
  ) {
    this.id = id;
    this._text = text;
    this._line = line;
    this._column = column;
    this._locked = locked;
  }

  public getText(): string {
    return this._text;
  }

  public getLine(): number {
    return this._line;
  }

  public getColumn(): number {
    return this._column;
  }

  public isLocked(): boolean {
    return this._locked;
  }

  public withText(text: string): ReviewComment {
    return new ReviewComment(this.id, text, this._line, this._column, this._locked);
  }

  public withPosition(line: number, column: number): ReviewComment {
    return new ReviewComment(this.id, this._text, line, column, this._locked);
  }

  public equals(other: ReviewComment): boolean {
    return (
      this.id === other.id &&
      this._text === other._text &&
      this._line === other._line &&
      this._column === other._column &&
      this._locked === other._locked
    );
  }
}
