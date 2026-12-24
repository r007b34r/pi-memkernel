// Fixed-byte five-zone layout, ported from MemKernel cpp/src/mk_store.cpp (compute_layout).

export const K_MIN_CAPACITY_BYTES = 32 * 1024;
export const K_TOKEN_BYTES = 3;
export const K_PAGE_HEADER_BYTES = 4;
export const K_DEFAULT_PAGE_TOKENS = 16;
export const K_INDEX_META_BYTES = 8;
export const K_ITEM_ENTRY_BYTES = 28;
export const K_ENT_ENTRY_BYTES = 14;
export const K_NAME_BYTES_PER_ENT = 15;
export const K_EDGE_ENTRY_BYTES = 4;
export const K_REF_TX_BYTES = 2816;
export const K_REF_AVAIL = 32768 - K_REF_TX_BYTES;
export const K_BASE_E = 112;
export const K_BASE_G = 384;
export const K_BASE_I = 72;
export const K_BASE_M = 112;
export const K_REF_DIM = 64;
export const K_NONE = 0xffff;

export interface LayoutConfig {
  capacityBytes: number;
  pageTokens?: number;
  dim?: number;
  txBytes?: number;
  indexMult?: number;
  entMult?: number;
  edgeMult?: number;
  itemMult?: number;
}

export interface Layout {
  capacityBytes: number;
  pageTokens: number;
  pageBytes: number;
  dim: number;
  indexEntryBytes: number;
  P: number;
  I: number;
  M: number;
  E: number;
  G: number;
  nameArenaBytes: number;
  txBytes: number;
  pagePoolBytes: number;
  indexBytes: number;
  itemBytes: number;
  entBytes: number;
  edgeBytes: number;
  graphBytes: number;
  layoutBytes: number;
  slackBytes: number;
}

export function defaultTxBytes(capacityBytes: number): number {
  if (capacityBytes <= 65536) return 2816;
  const scaledTx = Math.floor(capacityBytes / 32) & ~63;
  return Math.min(32768, Math.max(2816, scaledTx));
}

function scaled(base: number, avail: number, mult: number): number {
  if (mult === 1) return Math.floor((base * avail) / K_REF_AVAIL);
  return Math.floor((base * mult * avail) / K_REF_AVAIL + 1e-9);
}

export function computeLayout(cfg: LayoutConfig): Layout {
  const cap = cfg.capacityBytes;
  if (!Number.isFinite(cap) || cap < K_MIN_CAPACITY_BYTES) {
    throw new RangeError("capacityBytes below minimum 32 KB (32768 B)");
  }
  const pageTokens = cfg.pageTokens ?? K_DEFAULT_PAGE_TOKENS;
  const dim = cfg.dim ?? 64;
  const txBytes = cfg.txBytes ?? defaultTxBytes(cap);
  if (cap <= txBytes) throw new RangeError("capacityBytes <= txBytes");
  const avail = cap - txBytes;

  const E = Math.min(K_NONE - 1, Math.max(16, scaled(K_BASE_E, avail, cfg.entMult ?? 1)));
  const G = Math.min(K_NONE - 1, Math.max(32, scaled(K_BASE_G, avail, cfg.edgeMult ?? 1)));
  const I = Math.min(K_NONE - 1, Math.max(16, scaled(K_BASE_I, avail, cfg.indexMult ?? 1)));
  const M = Math.min(K_NONE - 1, Math.max(24, scaled(K_BASE_M, avail, cfg.itemMult ?? 1)));
  const pageBytes = K_PAGE_HEADER_BYTES + pageTokens * K_TOKEN_BYTES;
  const indexEntryBytes = dim + K_INDEX_META_BYTES;
  // Keep the index zone's byte share fixed when dim grows: fewer slots, same budget.
  const refIndexBytes = I * (K_REF_DIM + K_INDEX_META_BYTES);
  const effectiveI = Math.max(16, Math.min(I, Math.floor(refIndexBytes / indexEntryBytes)));
  const nameArenaBytes = E * K_NAME_BYTES_PER_ENT;
  const fixed =
    effectiveI * indexEntryBytes +
    M * K_ITEM_ENTRY_BYTES +
    E * K_ENT_ENTRY_BYTES +
    nameArenaBytes +
    G * K_EDGE_ENTRY_BYTES;
  if (avail <= fixed || avail - fixed < pageBytes * 8) {
    throw new RangeError("insufficient page space for capacity");
  }
  const P = Math.min(K_NONE - 1, Math.floor((avail - fixed) / pageBytes));
  const pagePoolBytes = P * pageBytes;
  const indexBytes = effectiveI * indexEntryBytes;
  const itemBytes = M * K_ITEM_ENTRY_BYTES;
  const entBytes = E * K_ENT_ENTRY_BYTES;
  const edgeBytes = G * K_EDGE_ENTRY_BYTES;
  const graphBytes = entBytes + nameArenaBytes + edgeBytes;
  const layoutBytes = pagePoolBytes + indexBytes + itemBytes + graphBytes + txBytes;
  if (layoutBytes > cap) throw new RangeError("computed layout exceeds capacity");
  return {
    capacityBytes: cap,
    pageTokens,
    pageBytes,
    dim,
    indexEntryBytes,
    P,
    I: effectiveI,
    M,
    E,
    G,
    nameArenaBytes,
    txBytes,
    pagePoolBytes,
    indexBytes,
    itemBytes,
    entBytes,
    edgeBytes,
    graphBytes,
    layoutBytes,
    slackBytes: cap - layoutBytes,
  };
}
