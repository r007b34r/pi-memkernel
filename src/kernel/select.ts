// Ring-0 selection: greedy Log-Det (D-optimal) subset choice over candidate vectors, plus
// one-hop entity diffusion. Ported in spirit from MemKernel's v0.5 selection stage.

export interface Candidate {
  vec: Float32Array;
  score: number;
}

/** Peak-normalized relevance a_j = exp((s_j - s_max) / tau) in (0, 1]. */
export function normalizeRelevance(scores: number[], tau = 0.5): number[] {
  const max = Math.max(...scores, 0);
  if (max <= 0) return scores.map(() => 0);
  return scores.map((s) => Math.exp((s - max) / tau));
}

/**
 * Greedy Log-Det selection: at each step pick the candidate that maximizes
 * log(1 + a_j * ||r_j||^2), where r_j is the part of the candidate vector orthogonal to the
 * already selected span. Returns the selected indices in pick order.
 */
export function logDetSelect(candidates: Candidate[], k: number, tau = 0.5): number[] {
  const n = candidates.length;
  if (n === 0 || k <= 0) return [];
  const a = normalizeRelevance(
    candidates.map((c) => c.score),
    tau,
  );
  // Residuals of every candidate against the selected orthonormal basis (Gram-Schmidt).
  const residuals = candidates.map((c) => Float32Array.from(c.vec));
  const picked: number[] = [];
  const used = new Array<boolean>(n).fill(false);
  while (picked.length < Math.min(k, n)) {
    let best = -1;
    let bestGain = 0;
    for (let j = 0; j < n; j++) {
      if (used[j]) continue;
      let norm2 = 0;
      const r = residuals[j];
      for (let d = 0; d < r.length; d++) norm2 += r[d] * r[d];
      if (norm2 <= 1e-6) continue;
      const gain = Math.log1p(a[j] * norm2);
      if (gain > bestGain) {
        bestGain = gain;
        best = j;
      }
    }
    if (best < 0 || bestGain <= 0) break;
    used[best] = true;
    picked.push(best);
    const basis = residuals[best];
    let norm = 0;
    for (let d = 0; d < basis.length; d++) norm += basis[d] * basis[d];
    if (norm <= 1e-9) continue;
    const inv = 1 / Math.sqrt(norm);
    for (let d = 0; d < basis.length; d++) basis[d] *= inv;
    for (let j = 0; j < n; j++) {
      if (used[j]) continue;
      const r = residuals[j];
      let dot = 0;
      for (let d = 0; d < r.length; d++) dot += r[d] * basis[d];
      for (let d = 0; d < r.length; d++) r[d] -= dot * basis[d];
    }
  }
  return picked;
}

/** One-hop boost: an item gets score credit for sharing entities with the query's entity matches. */
export function diffuseByEntities(
  scores: number[],
  itemEntities: string[][],
  queryEntities: Set<string>,
  alpha = 0.15,
): number[] {
  if (queryEntities.size === 0) return scores;
  const out = scores.slice();
  for (let i = 0; i < itemEntities.length; i++) {
    const shared = itemEntities[i].filter((name) => queryEntities.has(name)).length;
    if (shared > 0) out[i] += alpha * shared * Math.max(...scores, 0);
  }
  return out;
}
