// Line diff (LCS) with common prefix/suffix trimming and a size cap.

const MAX_CELLS = 2000000;

export function diffLines(aText, bText) {
  const a = aText === '' ? [] : aText.split('\n');
  const b = bText === '' ? [] : bText.split('\n');

  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) { endA--; endB--; }

  const ops = [];
  for (let i = 0; i < start; i++) ops.push({ t: 'ctx', text: a[i] });

  const midA = a.slice(start, endA);
  const midB = b.slice(start, endB);
  const mid = midA.length * midB.length <= MAX_CELLS
    ? lcsDiff(midA, midB)
    : crudeDiff(midA, midB);

  let ai = start + 1;
  let bi = start + 1;
  for (const op of mid) {
    if (op.t === 'ctx') { op.a = ai++; op.b = bi++; }
    else if (op.t === 'del') { op.a = ai++; op.b = null; }
    else { op.a = null; op.b = bi++; }
    ops.push(op);
  }
  for (let i = 0; i < a.length - endA; i++) {
    ops.push({ t: 'ctx', a: endA + i + 1, b: endB + i + 1, text: a[endA + i] });
  }
  return ops;
}

function lcsDiff(a, b) {
  const n = a.length;
  const m = b.length;
  const w = m + 1;
  const dp = new Int32Array((n + 1) * w);
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i * w + j] = a[i] === b[j]
        ? dp[(i + 1) * w + j + 1] + 1
        : Math.max(dp[(i + 1) * w + j], dp[i * w + j + 1]);
    }
  }
  const ops = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) { ops.push({ t: 'ctx', text: a[i] }); i++; j++; }
    else if (dp[(i + 1) * w + j] >= dp[i * w + j + 1]) { ops.push({ t: 'del', text: a[i] }); i++; }
    else { ops.push({ t: 'add', text: b[j] }); j++; }
  }
  while (i < n) ops.push({ t: 'del', text: a[i++] });
  while (j < m) ops.push({ t: 'add', text: b[j++] });
  return ops;
}

function crudeDiff(a, b) {
  const ops = [];
  for (const line of a) ops.push({ t: 'del', text: line });
  for (const line of b) ops.push({ t: 'add', text: line });
  return ops;
}

export function diffStats(ops) {
  let add = 0;
  let del = 0;
  for (const op of ops) {
    if (op.t === 'add') add++;
    else if (op.t === 'del') del++;
  }
  return { add, del };
}

// Group ops into hunks with N context lines around every change.
export function toHunks(ops, ctx = 3) {
  const keep = new Set();
  ops.forEach((op, i) => {
    if (op.t === 'ctx') return;
    const from = Math.max(0, i - ctx);
    const to = Math.min(ops.length - 1, i + ctx);
    for (let j = from; j <= to; j++) keep.add(j);
  });

  const hunks = [];
  let cur = null;
  ops.forEach((op, i) => {
    if (!keep.has(i)) { cur = null; return; }
    if (!cur) { cur = { ops: [] }; hunks.push(cur); }
    cur.ops.push(op);
  });

  for (const h of hunks) {
    const aNums = h.ops.map((o) => o.a).filter((n) => n != null);
    const bNums = h.ops.map((o) => o.b).filter((n) => n != null);
    h.aStart = aNums.length ? aNums[0] : 0;
    h.aLen = aNums.length;
    h.bStart = bNums.length ? bNums[0] : 0;
    h.bLen = bNums.length;
    h.header = '@@ -' + h.aStart + ',' + h.aLen + ' +' + h.bStart + ',' + h.bLen + ' @@';
  }
  return hunks;
}
