// #223 · Target counting examples for A6/A7. These fixtures model the resolved
// inventory and usable evidence available to a client, independently of v33.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import matrix from '../docs/indexing/matrix.json';

type Facts = typeof matrix.profiles.new;
type Mode = keyof typeof matrix.configurations;
type Request = `${'A' | 'B'}:${Mode}`;
type Passage = { model: string; source: string; usable?: boolean };
const profiles: Record<string, Facts> = matrix.profiles;
const effects: Record<string, { set: Partial<Facts> }> = matrix.effects;
const cases = new Map(matrix.cases.map(row => [row.id, row]));

function paper(...ids: string[]) {
  const history = new Map<string, Facts>();
  const passages: Passage[] = [];
  let context = 'parent';
  for (const id of ids) {
    const row = cases.get(id)!;
    assert.equal(row.status, 'agreed');
    const facts = { ...profiles[row.target_profile], ...effects[row.effect].set };
    context = facts.context;
    history.set(row.effective_request, facts);
    // By default a searchable scenario has a summary. Tests can supply
    // specific shared passages to exercise the model and source filters.
    if (facts.P) passages.push({ model: row.effective_request[0], source: 'summary' });
  }
  return { library: 'user', key: 'ITEM0001', title: 'Survey', context, history, passages, book: false };
}

type Parent = ReturnType<typeof paper>;

function counts(selection: Parent[], request: Request = 'A:T-', hideBooks = false) {
  const model = request[0];
  const { sources } = matrix.configurations[request.slice(2) as Mode];
  const parents = new Map(selection.map(p => [p.library + '/' + p.key, p]));
  let total = 0, searchable = 0, covered = 0, pending = 0;
  let scopeComplete = true;
  for (const p of parents.values()) {
    if (p.context === 'loading' || p.context === 'unresolved') scopeComplete = false;
    if (p.context !== 'parent' || (hideBooks && p.book)) continue;
    const f = p.history.get(request) ?? profiles.new;
    total++;
    const usable = p.passages.some(c => c.model === model && sources.includes(c.source) && c.usable !== false);
    if (usable) searchable++;
    if (f.R) pending++;
    // A prior success alone does not establish current coverage. The tag
    // masks the diagnosis but leaves the underlying facts intact.
    const empty = f.V && !f.L && !usable;
    if (f.K && f.H && !f.E && !f.U && !f.R && (empty || (usable && !f.V))) covered++;
  }
  return { total, scopeComplete, searchable, covered, pending, ready: searchable > 0 };
}

test('A7 contributions agree with the matrix for every ordinary parent state', () => {
  const contributions: Record<string, (number | string)[] | string> = matrix.counts.per_parent;
  const specialCases: string[] = [];
  for (const row of matrix.cases) {
    if (row.status !== 'agreed') continue;
    const expected = contributions[row.expected];
    if (!Array.isArray(expected)) {
      specialCases.push(row.id);
      continue;
    }
    const parent = paper(row.id);
    const result = counts([parent], row.effective_request as Request);
    const { P } = parent.history.get(row.effective_request)!;
    assert.deepEqual([result.searchable, result.covered, result.pending],
      expected.map(value => value === 'P' ? P : value), row.id);
    assert.equal(result.ready, Boolean(P), row.id);
  }
  // Each exceptional state needs its own assertion below.
  assert.deepEqual(specialCases.sort(),
    ['T09', 'T51', 'T53', 'T56', 'T105', 'T107', 'T108', 'T109', 'T110', 'T112', 'T113'].sort());
});

test('one parent can be ready without coverage, or covered without being ready', () => {
  for (const id of ['T03', 'T04', 'T36', 'T63', 'T122']) {
    assert.deepEqual(counts([paper(id)]),
      { total: 1, scopeComplete: true, searchable: 1, covered: 0, pending: 1, ready: true }, id);
  }
  for (const id of ['T12', 'T124']) {
    assert.deepEqual(counts([paper(id)]),
      { total: 1, scopeComplete: true, searchable: 0, covered: 1, pending: 0, ready: false }, id);
  }
});

test('T112–T113: missing historical evidence cannot certify an empty read after restart', () => {
  const missing = { total: 1, scopeComplete: true, searchable: 0, covered: 0, pending: 0, ready: false };
  assert.deepEqual(counts([paper('T113')]), missing);
  assert.deepEqual(counts([paper('T112')]), { ...missing, searchable: 1, ready: true });
});

test('T114–T115: only one of two same-title failures recovers in this pass', () => {
  const first = paper('T03');
  const second = { ...paper('T115'), key: 'ITEM0002' };
  const recovered = paper('T114');
  recovered.passages.push({ model: 'A', source: 'pdf' }, { model: 'A', source: 'pdf' });
  const before = { total: 2, scopeComplete: true, searchable: 2, covered: 0, pending: 2, ready: true };
  assert.deepEqual(counts([first, second]), before);
  assert.deepEqual(counts([recovered, second]), { ...before, covered: 1, pending: 1 });
});

test('deduplicate overlapping selections by both keys and include parents outside the index', () => {
  const one = paper('T05');
  const group = { ...paper('T03'), library: 'group:42' };
  const unindexed = { ...paper(), key: 'ITEM0003' };
  assert.deepEqual(counts([one, group, one, group, unindexed]),
    { total: 3, scopeComplete: true, searchable: 2, covered: 1, pending: 1, ready: true });
});

test('T51, T116: exclusion masks an incident, filtering removes the book from the denominator', () => {
  const excluded = paper('T51');
  const book = { ...paper('T116'), book: true };
  assert.deepEqual(counts([excluded], 'A:T-', true), counts([paper('T03')]));
  for (const id of ['T09', 'T56']) assert.deepEqual(counts([paper(id)]), counts([paper('T05')]));
  assert.deepEqual(counts([paper('T53')]), counts([paper('T06')]));
  assert.deepEqual(counts([book], 'A:R-', true), counts([]));
  assert.equal(counts([book], 'A:R-').covered, 1);
});

test('T105–T108: pending resolution differs from lost access even with cached passages', () => {
  const empty = { total: 0, scopeComplete: true, searchable: 0, covered: 0, pending: 0, ready: false };
  assert.deepEqual(counts([]), empty);
  const local = paper('T05');
  const group = { ...paper('T106', 'T01'), library: 'group:42' };
  assert.deepEqual(counts([paper('T109'), paper('T110')]), empty);
  for (const id of ['T105', 'T107', 'T108']) {
    const inaccessible = { ...group, context: paper(id).context };
    const scopeComplete = id === 'T108';
    assert.deepEqual(counts([inaccessible]), { ...empty, scopeComplete });
    assert.deepEqual(counts([inaccessible], 'A:R-'), { ...empty, scopeComplete });
    assert.deepEqual(counts([local, inaccessible]), { ...counts([local]), scopeComplete });
  }
  assert.equal(counts([local, group]).searchable, 2);
});

test('the active model, mode and note setting select independent histories', () => {
  const parent = paper('T01', 'T44', 'T36', 'T60');
  assert.equal(counts([parent], 'A:R-').covered, 1);
  assert.equal(counts([parent], 'A:R+').pending, 1);
  assert.equal(counts([parent], 'A:T-').pending, 1);
  assert.deepEqual(counts([parent], 'B:T-'),
    { total: 1, scopeComplete: true, searchable: 0, covered: 0, pending: 1, ready: false });
});

test('hide out-of-scope or unusable passages before any deletion', () => {
  const parent = paper('T45');
  parent.passages = [{ model: 'A', source: 'note' }, { model: 'A', source: 'summary', usable: false }];
  assert.equal(counts([parent], 'A:R+').ready, true);
  assert.equal(counts([parent], 'A:R-').ready, false);
  parent.passages.push({ model: 'A', source: 'pdf' });
  assert.equal(counts([parent], 'A:I-').ready, false);
  assert.equal(counts([parent], 'A:T-').ready, true);
  parent.passages.push({ model: 'A', source: 'html' });
  assert.equal(counts([parent], 'A:I-').ready, true);
  assert.equal(counts([parent], 'A:R-').ready, false);
});
