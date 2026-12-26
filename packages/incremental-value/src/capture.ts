import { EMPTY_ARRAY, GLOBAL_START_EPOCH, RESET_VALUE } from './constants.js';
import { attach, detach, getParentEpoch, isGraphParentNode } from './helpers.js';
import type {
  GraphChildNode,
  GraphParentNode,
  IIncrementalValueWithDiff,
  IReader,
} from './types.js';

// Scan short prefixes directly before spending an allocation on a membership Set.
const LINEAR_SEARCH_LIMIT = 8;

/**
 * Explicit single-execution dependency capture tracker passed as `IReader` to a `ComputedValue`,
 * `Autorun`, or `Reaction` callback.
 *
 * Reuses `child._parents`, inline/array `child._parentEpochs`, and existing reverse-edge
 * subscriptions in O(1) with zero allocations while dependencies stay in first-read order,
 * reconciles reordered or dropped dependencies on `finish()`, enforces `IncrementalContext`
 * isolation before evaluating or attaching, and permanently invalidates itself when the callback
 * exits so escaped reader references fail fast.
 *
 * @internal
 */
export class CaptureSession implements IReader {
  protected readonly _child: GraphChildNode;
  private readonly _baselineEpoch: number;
  private _offset = 0;
  private _duplicate: GraphParentNode | undefined = undefined;
  private _displaced: GraphParentNode[] | undefined = undefined;
  private _seen: Set<GraphParentNode> | undefined = undefined;
  private _isValid = true;

  public constructor(child: GraphChildNode, baselineEpoch = GLOBAL_START_EPOCH) {
    this._child = child;
    this._baselineEpoch = baselineEpoch;
    if (child._debugAncestorEpochs !== null) {
      const previousAncestorEpochs = child._debugAncestorEpochs;
      child._debugAncestorEpochs = null;
      for (let i = 0, n = child._parents.length; i < n; i++) {
        child._parents[i]._evaluateWithoutCapture(true);
      }
      logChangedAncestors(child, previousAncestorEpochs);
    }
  }

  public read<T>(value: IIncrementalValueWithDiff<T, any>): T {
    this._ensureValid();
    if (!isGraphParentNode<T, any>(value)) {
      return value.read(undefined);
    }
    this._ensureSameContext(value);
    try {
      return value._evaluateWithoutCapture(false);
    } finally {
      if (this._isValid) {
        this.captureParent(value);
      }
    }
  }

  public readDiff<T, TDiff>(value: IIncrementalValueWithDiff<T, TDiff>): RESET_VALUE | TDiff[] {
    this._ensureValid();
    if (!isGraphParentNode<T, TDiff>(value)) {
      return this._baselineEpoch === GLOBAL_START_EPOCH
        ? RESET_VALUE
        : (EMPTY_ARRAY as unknown as TDiff[]);
    }
    this._ensureSameContext(value);
    value._evaluateWithoutCapture(true);
    this.captureParent(value);
    return value._getDiffSinceWithoutCapture(this._baselineEpoch);
  }

  public hasChanged(value: IIncrementalValueWithDiff<any, any>): boolean {
    this._ensureValid();
    if (!isGraphParentNode(value)) {
      return this._baselineEpoch === GLOBAL_START_EPOCH;
    }
    this._ensureSameContext(value);
    value._evaluateWithoutCapture(true);
    this.captureParent(value);
    return this._baselineEpoch < value._getLastChangedEpoch();
  }

  public traceChanges(): void {
    this._ensureValid();
    this._child._debugAncestorEpochs = new Map<GraphParentNode, number>();
  }

  public captureParent(parent: GraphParentNode): void {
    this._ensureSameContext(parent);
    const child = this._child;
    const offset = this._offset;
    const previous = child._parents[offset];

    if (previous === parent && this._displaced === undefined && !child._isAttaching) {
      this._seen?.add(parent);
    } else {
      if (this._isDuplicate(parent)) {
        return;
      }
      if (child.isActivelyListening()) {
        attach(parent, child);
      }
      if (previous !== parent) {
        if (previous !== undefined) {
          if (this._displaced === undefined) {
            this._displaced = [previous];
          } else {
            this._displaced.push(previous);
          }
        }
        child._parents[offset] = parent;
      }
    }

    const parentEpoch = parent._getLastChangedEpoch();
    const epochs = child._parentEpochs;
    if (typeof epochs === 'number') {
      child._parentEpochs = offset === 0 ? parentEpoch : [epochs, parentEpoch];
    } else {
      epochs[offset] = parentEpoch;
    }
    this._offset = offset + 1;
  }

  public finish(): void {
    this._isValid = false;
    const child = this._child;
    const parents = child._parents;
    const offset = this._offset;
    const displaced = this._displaced;

    // Until a slot is overwritten, the captured prefix and the unused suffix are disjoint.
    // After a reorder, either list can contain a retained parent.
    if (offset < parents.length) {
      for (let i = offset; i < parents.length; i++) {
        if (displaced === undefined || !this._hasCaptured(parents[i])) {
          detach(parents[i], child);
        }
      }
      parents.length = offset;
      if (typeof child._parentEpochs === 'number') {
        child._parentEpochs = GLOBAL_START_EPOCH;
      } else {
        child._parentEpochs.length = offset;
      }
    }

    if (displaced !== undefined) {
      // A stop/detach during capture only saw the current slots; a displaced parent may still
      // hold `child` even if it was read again later after `child` stopped listening.
      const active = child.isActivelyListening();
      for (let i = 0; i < displaced.length; i++) {
        const parent = displaced[i];
        if (!active || !this._hasCaptured(parent)) {
          detach(parent, child);
        }
      }
    }

    if (child._debugAncestorEpochs !== null) {
      captureAncestorEpochs(child, child._debugAncestorEpochs);
    }
  }

  protected _ensureValid(): void {
    if (!this._isValid) {
      throw new Error('The reader object cannot be used outside its compute or reaction function');
    }
  }

  protected _ensureSameContext(parent: GraphParentNode): void {
    if (parent._context !== this._child._context) {
      throw new Error(
        `Cannot read '${parent.getName()}' from a different IncrementalContext than '${this._child.getName()}'`
      );
    }
  }

  private _hasCaptured(parent: GraphParentNode): boolean {
    if (this._seen !== undefined) {
      return this._seen.has(parent);
    }
    const parents = this._child._parents;
    for (let i = 0; i < this._offset; i++) {
      if (parents[i] === parent) {
        return true;
      }
    }
    return false;
  }

  private _isDuplicate(parent: GraphParentNode): boolean {
    const parents = this._child._parents;
    const offset = this._offset;
    if (this._duplicate === parent || (offset > 0 && parents[offset - 1] === parent)) {
      return true;
    }

    if (this._seen === undefined) {
      if (
        (offset < LINEAR_SEARCH_LIMIT || this._duplicate === undefined) &&
        this._hasCaptured(parent)
      ) {
        this._duplicate = parent;
        return true;
      }
      if (offset < LINEAR_SEARCH_LIMIT) {
        return false;
      }
      this._seen = new Set<GraphParentNode>(parents.slice(0, offset));
    }

    const size = this._seen.size;
    this._seen.add(parent);
    return this._seen.size === size;
  }
}

function captureAncestorEpochs(
  child: GraphChildNode,
  ancestorEpochs: Map<GraphParentNode, number>
): void {
  for (let i = 0, n = child._parents.length; i < n; i++) {
    const parent = child._parents[i];
    ancestorEpochs.set(parent, getParentEpoch(child, i));
    if (parent._isComputedNode) {
      captureAncestorEpochs(parent as unknown as GraphChildNode, ancestorEpochs);
    }
  }
}

interface ChangeTree {
  [nodeName: string]: ChangeTree | null;
}

function collectChangedAncestors(
  child: GraphChildNode,
  ancestorEpochs: Map<GraphParentNode, number>
): ChangeTree {
  const tree: ChangeTree = {};
  for (let i = 0, n = child._parents.length; i < n; i++) {
    const parent = child._parents[i];
    if (!ancestorEpochs.has(parent)) {
      continue;
    }
    if (parent._getLastChangedEpoch() !== ancestorEpochs.get(parent)) {
      if (parent._isComputedNode) {
        tree[parent.getName()] = collectChangedAncestors(
          parent as unknown as GraphChildNode,
          ancestorEpochs
        );
      } else {
        tree[parent.getName()] = null;
      }
    }
  }
  return tree;
}

function logChangedAncestors(
  child: GraphChildNode,
  ancestorEpochs: Map<GraphParentNode, number>
): void {
  const tree = collectChangedAncestors(child, ancestorEpochs);
  if (Object.keys(tree).length === 0) {
    console.log(`Reaction(${child.getName()}) was executed manually.`);
    return;
  }

  let output = child._isEffectNode
    ? `Reaction(${child.getName()}) is executing because:`
    : `ComputedValue(${child.getName()}) is recomputing because:`;

  const appendBranch = (branch: ChangeTree, indent: number): void => {
    const prefix = `\n${' '.repeat(indent)}↳ `;
    for (const [name, subTree] of Object.entries(branch)) {
      if (subTree !== null) {
        output += `${prefix}ComputedValue(${name}) changed`;
        appendBranch(subTree, indent + 2);
      } else {
        output += `${prefix}WritableValue(${name}) changed`;
      }
    }
  };

  appendBranch(tree, 1);
  console.log(output);
}
