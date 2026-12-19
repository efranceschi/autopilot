"use strict";
/*
 * Three-way merge of one conflicting stretch, line by line, the way merge tools
 * do it (VS Code's "Accept Combination", JetBrains' "Resolve simple conflicts",
 * KDiff3's automatic merge): each side is compared with the code both started
 * from (the base), and what each side changed is applied once. Lines both sides
 * kept appear once; lines both added at the same place appear one after the
 * other; only lines both sides changed differently are a real clash.
 */

/** The stretches where `side` differs from `base`: base[s..e) became `lines`. */
function mergeSideHunks(base, side) {
  const n = base.length, m = side.length;
  if (n * m > 4_000_000) return [{ s: 0, e: n, lines: side.slice() }];
  const L = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) L[i][j] = base[i] === side[j] ? L[i + 1][j + 1] + 1 : Math.max(L[i + 1][j], L[i][j + 1]);
  const out = [];
  let i = 0, j = 0, cur = null;
  const close = () => { if (cur) { out.push(cur); cur = null; } };
  while (i < n || j < m) {
    if (i < n && j < m && base[i] === side[j]) { close(); i++; j++; continue; }
    if (!cur) cur = { s: i, e: i, lines: [] };
    if (j < m && (i >= n || L[i][j + 1] >= L[i + 1][j])) cur.lines.push(side[j++]);
    else { i++; cur.e = i; }
  }
  close();
  return out;
}

/** `base[lo..hi)` with a side's own changes in that range applied. */
function mergeApply(base, lo, hi, hunks) {
  const out = [];
  let pos = lo;
  for (const h of hunks) { out.push(...base.slice(pos, h.s), ...h.lines); pos = h.e; }
  out.push(...base.slice(pos, hi));
  return out;
}

/**
 * Both sides of a stretch joined. `first`: which side's lines come first where
 * both changed the same place. `clash`: some lines were changed by both sides
 * in different ways (they are kept one after the other, for a person to look).
 * Without a base, the sides are simply put one after the other.
 */
function mergeBoth(seg, first = "ours") {
  const [a, b] = first === "ours" ? [seg.ours, seg.theirs] : [seg.theirs, seg.ours];
  if (!seg.base) return { lines: [...a, ...b], clash: true };
  const base = seg.base;
  const A = mergeSideHunks(base, a), B = mergeSideHunks(base, b);
  const out = [];
  let clash = false, i = 0, pa = 0, pb = 0;
  while (i <= base.length) {
    const startsHere = (H, p) => p < H.length && H[p].s === i;
    if (!startsHere(A, pa) && !startsHere(B, pb)) {
      if (i < base.length) out.push(base[i]);
      i++;
      continue;
    }
    // Every change of either side touching base[lo..hi), grown until nothing else overlaps.
    const lo = i;
    let hi = i;
    const mineA = [], mineB = [];
    for (let grew = true; grew;) {
      grew = false;
      while (pa < A.length && (A[pa].s < hi || A[pa].s === lo)) { hi = Math.max(hi, A[pa].e); mineA.push(A[pa++]); grew = true; }
      while (pb < B.length && (B[pb].s < hi || B[pb].s === lo)) { hi = Math.max(hi, B[pb].e); mineB.push(B[pb++]); grew = true; }
    }
    const va = mineA.length ? mergeApply(base, lo, hi, mineA) : null;
    const vb = mineB.length ? mergeApply(base, lo, hi, mineB) : null;
    if (!va) out.push(...vb);
    else if (!vb) out.push(...va);
    else if (va.length === vb.length && va.every((x, k) => x === vb[k])) out.push(...va);
    else if (hi === lo) out.push(...va, ...vb); // both only added lines here: one after the other
    else { clash = true; out.push(...va, ...vb); }
    i = hi;
    if (hi === lo) { if (i < base.length) out.push(base[i]); i++; }
  }
  return { lines: out, clash };
}

/** The pick that is safe without reading the code ("ours", "theirs", "both"), or null when a person has to look. */
function mergeSuggest(seg) {
  const norm = (a) => a.map((x) => x.trim()).filter(Boolean);
  const o = norm(seg.ours), t = norm(seg.theirs), b = seg.base ? norm(seg.base) : null;
  const same = (x, y) => x.length === y.length && x.every((v, i) => v === y[i]);
  const has = (big, small) => small.every((v) => big.includes(v));
  if (same(o, t)) return "ours";
  if (b && same(o, b)) return "theirs";
  if (b && same(t, b)) return "ours";
  if (b && !mergeBoth(seg).clash) return "both"; // the changes do not touch the same lines
  if (has(t, o)) return "theirs";
  if (has(o, t)) return "ours";
  return null;
}
