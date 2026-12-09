import type { GraphChildNode, GraphParentNode } from './types.js';

function isChildNode(node: unknown): node is GraphChildNode {
  return Boolean(node && typeof node === 'object' && '_parents' in node);
}

/**
 * Checks whether `node` is an internal stateful `GraphParentNode`.
 *
 * Context-free `ConstantValue` instances do not carry `_children` and return `false`.
 *
 * @internal
 */
export function isGraphParentNode<T, TDiff>(node: unknown): node is GraphParentNode<T, TDiff> {
  return Boolean(node && typeof node === 'object' && '_children' in node);
}

/**
 * Reads the recorded epoch for `child._parents[index]`, supporting inline single-parent epoch
 * storage (`number`) as well as multi-parent arrays (`number[]`).
 *
 * @internal
 */
export function getParentEpoch(child: GraphChildNode, index: number): number {
  const epochs = child._parentEpochs;
  return typeof epochs === 'number' ? epochs : epochs[index];
}

/**
 * Default change-detection equality: `===`, then `Object.is` (matching `NaN` with `NaN`), then
 * `a.equals(b)` if the previous value `a` defines a callable `equals` method.
 *
 * Asymmetric by design: only the previous value's `equals` method is consulted.
 *
 * @internal
 */
export function equals(a: any, b: any): boolean {
  return (
    a === b ||
    Object.is(a, b) ||
    Boolean(a && b && typeof a.equals === 'function' && a.equals(b))
  );
}

/**
 * Returns `true` if any parent in `child._parents` changed since `child` recorded its epoch.
 * Stops at the first changed parent without refreshing subsequent parents.
 *
 * @internal
 */
export function haveParentsChanged(child: GraphChildNode): boolean {
  for (let i = 0, n = child._parents.length; i < n; i++) {
    const parent = child._parents[i];
    parent._evaluateWithoutCapture(true);
    // Refreshing a parent can re-enter `child` and replace its recorded epochs; read dynamically.
    if (parent._getLastChangedEpoch() !== getParentEpoch(child, i)) {
      return true;
    }
  }
  return false;
}

/**
 * Removes `child` from `parent._children`, recursively detaching intermediate computed parents
 * once their last active listener disappears, and notifies leaf hooks on `1 -> 0` transitions.
 *
 * @internal
 */
export function detach(parent: GraphParentNode, child: GraphChildNode): void {
  if (!parent._children.remove(child)) {
    return;
  }

  if (parent._children.isEmpty() && isChildNode(parent)) {
    for (let i = 0, n = parent._parents.length; i < n; i++) {
      detach(parent._parents[i], parent);
    }
  }

  if (parent._children.isEmpty()) {
    parent._notifyLastChildRemoved();
  }
}

/**
 * Adds `child` to `parent._children`, recursively attaching intermediate computed parents on the
 * `0 -> 1` first-listener transition so upstream invalidations reach `child`, and notifies leaf
 * hooks on `0 -> 1` transitions.
 *
 * Precondition: `parent` must already be up to date (or handle `0 -> 1` staleness) before `attach`
 * is called.
 *
 * @internal
 */
export function attach(parent: GraphParentNode, child: GraphChildNode): void {
  const wasEmpty = parent._children.isEmpty();
  if (!parent._children.add(child)) {
    return;
  }

  // Only the first listener needs to attach the upstream graph; the last listener detaches it.
  if (isChildNode(parent) && parent._children.size() === 1) {
    for (let i = 0, n = parent._parents.length; i < n; i++) {
      attach(parent._parents[i], parent);
    }
  }

  if (wasEmpty) {
    parent._notifyFirstChildAdded();
  }
}
