/**
 * W5.3 claim-dependency cycle check (P10: cycles are errors). Given the
 * existing depends_on edges on a problem and a proposed new edge, decide whether
 * the new edge would close a cycle. The DAG invariant is enforced at write time
 * — this is the pure check the route runs before committing an edge.
 *
 * An edge `claim -> dependsOn` means `claim` depends on `dependsOn`; a cycle is
 * a path from `dependsOn` back to `claim` through existing edges.
 */

export interface ClaimDepEdge {
  readonly claimId: string;
  readonly dependsOnClaimId: string;
}

/**
 * Walk `dependenciesOf` from `dependsOnClaimId` using an O(V + E) index-pointer
 * BFS; returns true iff `claimId` is reachable (closing a cycle).
 */
function canReach(
  dependenciesOf: ReadonlyMap<string, readonly string[]>,
  start: string,
  target: string,
): boolean {
  if (start === target) return true;
  const seen = new Set<string>([start]);
  const queue: string[] = [start];
  for (let head = 0; head < queue.length; head += 1) {
    const current = queue[head] as string;
    const deps = dependenciesOf.get(current);
    if (deps === undefined) continue;
    for (const dependency of deps) {
      if (dependency === target) return true;
      if (!seen.has(dependency)) {
        seen.add(dependency);
        queue.push(dependency);
      }
    }
  }
  return false;
}

function buildAdjacencyMap(edges: readonly ClaimDepEdge[]): Map<string, string[]> {
  const dependenciesOf = new Map<string, string[]>();
  for (const edge of edges) {
    let list = dependenciesOf.get(edge.claimId);
    if (list === undefined) {
      list = [];
      dependenciesOf.set(edge.claimId, list);
    }
    list.push(edge.dependsOnClaimId);
  }
  return dependenciesOf;
}

/**
 * True exactly when adding `claimId -> dependsOnClaimId` would close a cycle.
 * Walks the existing edges from `dependsOnClaimId`; if `claimId` is reachable,
 * the new edge closes a loop. Pure over the edge set.
 */
export function wouldCreateCycle(
  existing: readonly ClaimDepEdge[],
  claimId: string,
  dependsOnClaimId: string,
): boolean {
  if (claimId === dependsOnClaimId) return true;
  // Index: a claim -> the claims it depends on. Adding `claimId` depends-on
  // `dependsOnClaimId` closes a cycle exactly when `claimId` is reachable from
  // `dependsOnClaimId` by following depends-on edges.
  return canReach(buildAdjacencyMap(existing), dependsOnClaimId, claimId);
}

/**
 * Validate a set of proposed edges against the existing edges: each must not
 * close a cycle. Returns the first offending edge, or null when all are clean.
 * Reuses one incremental adjacency map across proposed edges.
 */
export function firstCyclicEdge(
  existing: readonly ClaimDepEdge[],
  proposed: readonly ClaimDepEdge[],
): ClaimDepEdge | null {
  if (proposed.length === 0) return null;
  const dependenciesOf = buildAdjacencyMap(existing);
  for (const edge of proposed) {
    if (edge.claimId === edge.dependsOnClaimId) return edge;
    if (canReach(dependenciesOf, edge.dependsOnClaimId, edge.claimId)) {
      return edge;
    }
    let list = dependenciesOf.get(edge.claimId);
    if (list === undefined) {
      list = [];
      dependenciesOf.set(edge.claimId, list);
    }
    list.push(edge.dependsOnClaimId);
  }
  return null;
}
