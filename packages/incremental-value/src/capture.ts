import type { RESET_VALUE } from './constants.js';
import { attach, detach, isGraphParentNode } from './helpers.js';
import type {
  GraphChildNode,
  GraphParentNode,
  IIncrementalValueWithDiff,
  IReader,
} from './types.js';

/**
 * Explicit single-execution dependency capture session passed as `IReader` to a `ComputedValue` or
 * `Reaction` callback.
 *
 * Reuses `child._parents` and `child._parentEpochs` in place without reallocating arrays, shrinks
 * them when fewer dependencies are read, detaches stale dependencies on `finish()`, and permanently
 * invalidates itself when the callback exits so escaped reader references fail fast.
 *
 * @internal
 */
export class CaptureSession implements IReader {
  protected readonly _child: GraphChildNode;
  private _offset = 0;
  private _maybeRemoved: GraphParentNode[] | undefined = undefined;
  private _isValid = true;

  public constructor(child: GraphChildNode) {
    this._child = child;
    if (child._debugAncestorEpochs !== null) {
      const previousAncestorEpochs = child._debugAncestorEpochs;
      child._debugAncestorEpochs = null;
      for (let i = 0, n = child._parents.length; i < n; i++) {
        child._parents[i]._evaluateWithoutCapture(true);
      }
      logChangedAncestors(child, previousAncestorEpochs);
    }
    child._parentSet.clear();
  }

  public read<T>(value: IIncrementalValueWithDiff<T, any>): T {
    this._ensureValid();
    if (!isGraphParentNode<T, any>(value)) {
      return value.get();
    }
    try {
      return value._evaluateWithoutCapture(false);
    } finally {
      if (this._isValid) {
        this.captureParent(value);
      }
    }
  }

  public readDiffSince<T, TDiff>(
    value: IIncrementalValueWithDiff<T, TDiff>,
    epoch: number
  ): RESET_VALUE | TDiff[] {
    this._ensureValid();
    if (!isGraphParentNode<T, TDiff>(value)) {
      return value.getDiffSince(epoch);
    }
    value._evaluateWithoutCapture(true);
    this.captureParent(value);
    return value._getDiffSinceWithoutCapture(epoch);
  }

  public traceChanges(): void {
    this._ensureValid();
    this._child._debugAncestorEpochs = new Map<GraphParentNode, number>();
  }

  public captureParent(parent: GraphParentNode): void {
    const child = this._child;
    if (child._parentSet.has(parent)) {
      return;
    }

    child._parentSet.add(parent);
    if (child.isActivelyListening()) {
      attach(parent, child);
    }

    if (this._offset < child._parents.length) {
      const displaced = child._parents[this._offset];
      if (displaced !== parent) {
        if (this._maybeRemoved === undefined) {
          this._maybeRemoved = [displaced];
        } else {
          this._maybeRemoved.push(displaced);
        }
      }
    }

    child._parents[this._offset] = parent;
    child._parentEpochs[this._offset] = parent.getLastChangedEpoch();
    this._offset++;
  }

  public finish(): void {
    this._isValid = false;
    const child = this._child;

    if (this._offset < child._parents.length) {
      for (let i = this._offset, n = child._parents.length; i < n; i++) {
        const removedCandidate = child._parents[i];
        if (!child._parentSet.has(removedCandidate)) {
          detach(removedCandidate, child);
        }
      }
      child._parents.length = this._offset;
      child._parentEpochs.length = this._offset;
    }

    if (this._maybeRemoved !== undefined) {
      for (let i = 0, n = this._maybeRemoved.length; i < n; i++) {
        const removedCandidate = this._maybeRemoved[i];
        if (!child._parentSet.has(removedCandidate)) {
          detach(removedCandidate, child);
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
}

function captureAncestorEpochs(
  child: GraphChildNode,
  ancestorEpochs: Map<GraphParentNode, number>
): void {
  for (let i = 0, n = child._parents.length; i < n; i++) {
    const parent = child._parents[i];
    ancestorEpochs.set(parent, child._parentEpochs[i]);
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
    if (parent.getLastChangedEpoch() !== ancestorEpochs.get(parent)) {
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
