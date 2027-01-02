// Executable expectations for the target behavior. The v33 observations and
// native Zotero replays are separate from this check of the specification.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test, type TestContext } from 'node:test';
import matrix from '../docs/indexing/matrix.json';
import { sqlite } from './helpers/sqlite-db';

type Scenario = typeof matrix.cases[number];
type Facts = typeof matrix.profiles.new;
const profiles: Record<string, Facts> = matrix.profiles;
const effects: Record<string, { set: Partial<Facts> }> = matrix.effects;
const cases = new Map(matrix.cases.map(row => [row.id, row]));

// An independent reading of the state definitions. A date alone cannot
// distinguish lost passages from a verified empty read (T113 vs T124).
function state(f: Facts): string {
  if (['child', 'removed', 'access_lost'].includes(f.context)) return 'OUT';
  if (['loading', 'unresolved'].includes(f.context)) return 'WAIT';
  assert.equal(f.context, 'parent');
  if (f.X) return 'N8';
  if (!f.K) return 'UNKNOWN';
  if (f.R) return f.H ? 'N7' : f.P ? 'N2' : 'N1';
  if (f.U || f.E) return 'N6';
  if (f.H && f.P && !f.V) return f.L ? 'N4' : 'N3';
  if (!f.P && !f.L && !f.V && !f.H) return 'N0';
  if (!f.P && !f.L && f.V && f.H) return 'N5';
  return 'UNKNOWN';
}

function priority(f: Facts) {
  const rule = matrix.priorities.find(p => Object.entries(p.when).every(([key, value]) => {
    const actual = f[key as keyof Facts];
    return Array.isArray(value) ? value.includes(actual) : value === actual;
  }));
  assert.ok(rule, JSON.stringify(f));
  assert.equal(rule.outcome, state(f), rule.id);
  return rule;
}

function apply(f: Facts, effect: string): Facts {
  assert.ok(effects[effect], effect);
  if (f.X && matrix.blocked_effects_when_excluded.includes(effect)) return f;
  return { ...f, ...effects[effect].set };
}

function csvField(value: Scenario[keyof Scenario]): string {
  const text = Array.isArray(value) ? value.join(', ') : String(value ?? '');
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

test('the CSV is the complete projection of 127 decisions and one rejected example', () => {
  const [header, ...lines] = readFileSync('docs/indexing/cases.csv', 'utf8').trimEnd().split(/\r?\n/);
  const columns = header.split(',') as (keyof Scenario)[];
  assert.deepEqual([...columns].sort(), Object.keys(matrix.cases[0]).sort());
  assert.equal(matrix.cases.length, 128);
  assert.equal(lines.length, matrix.cases.length);
  assert.equal(new Set(matrix.cases.map(c => c.family)).size, 17);
  assert.deepEqual(new Set(matrix.cases.map(c => c.priority)), new Set(matrix.priorities.map(p => p.id)));
  for (const [i, row] of matrix.cases.entries()) {
    assert.equal(row.id, `T${String(i + 1).padStart(2, '0')}`);
    assert.equal(row.status, row.id === 'T102' ? 'rejected' : 'agreed');
    assert.equal(lines[i], columns.map(k => csvField(row[k])).join(','), row.id);
  }
});

for (const row of matrix.cases) {
  test(`${row.id} ${row.event} (${row.effective_request})`, () => {
    for (const request of [row.initial_request, row.effective_request]) {
      assert.match(request, /^[AB]:[RIT][+-]$/);
    }
    assert.equal(priority(profiles[row.initial_profile]).outcome, row.initial_state);
    if (row.initial_request === row.effective_request && row.effect !== 'context') {
      assert.equal(row.initial_profile, row.target_profile);
    }
    // Choose the target's own evidence before applying a change of request.
    const before = profiles[row.target_profile];
    const after = apply(before, row.effect);
    const rule = priority(after);
    assert.equal(rule.id, row.priority);
    assert.equal(rule.outcome, row.expected, row.check);

    switch (row.effect) {
      case 'success': case 'capped': case 'verified_empty': case 'confirm_equivalence': case 'concurrent_change':
        assert.deepEqual([after.H, after.R, after.U], [1, 0, Number(row.effect === 'concurrent_change')]);
        break;
      case 'fail_with_passages': case 'fail_without_passages': case 'partial_progress':
      case 'remove_confirmed_source': case 'defer_replacement': case 'rejected_split_write':
        assert.deepEqual([after.H, after.L, after.U, after.R], [before.H, before.L, before.U, 1]);
        break;
      case 'notify': assert.deepEqual(after, { ...before, U: 1 }); break;
      case 'widen': assert.deepEqual(after, { ...before, E: 1 }); break;
      case 'exclude': case 'include': assert.deepEqual(after, { ...before, X: Number(row.effect === 'exclude') }); break;
      case 'remove': assert.deepEqual(after, profiles.removed); break;
      case 'rollback': case 'retry_unchanged': case 'unchanged': case 'select': case 'narrow': case 'context':
        assert.deepEqual(after, before);
        break;
      default: assert.fail(`Missing expectation for ${row.effect}`);
    }
  });
}

test('the six requests include every matching source and only relevant notifications', () => {
  const inventory: Record<string, number> = matrix.example_inventory;
  const expected = { 'R-': 1, 'R+': 5, 'I-': 3, 'I+': 7, 'T-': 6, 'T+': 10 };
  const modes: Record<string, string> = { R: 'abstract', I: 'intermediate', T: 'full' };
  for (const [code, config] of Object.entries(matrix.configurations)) {
    assert.equal(config.indexing_mode, modes[code[0]]);
    assert.equal(config.include_child_notes, Number(code.endsWith('+')));
    assert.equal(config.sources.reduce((n, type) => n + inventory[type], 0), expected[code as keyof typeof expected]);
  }
  const affected = (types: string[]) => Object.entries(matrix.configurations)
    .filter(([, config]) => types.some(type => config.sources.includes(type))).map(([code]) => code).sort();
  const changes = matrix.notifications;
  assert.deepEqual(affected(changes.Summary), Object.keys(expected).sort());
  assert.deepEqual(affected(changes['HTML snapshot']), ['I+', 'I-', 'T+', 'T-']);
  assert.deepEqual(affected(changes['PDF or supplement']), ['T+', 'T-']);
  assert.deepEqual(affected(changes['Child note']), ['I+', 'R+', 'T+']);
  assert.deepEqual(affected(changes.EPUB), []);
});

test('a confirmed reduction flags the wider request without erasing its history', () => {
  for (const [reduce, resume] of [['T41', 'T42'], ['T46', 'T47'], ['T125', 'T126']]) {
    const narrow = cases.get(reduce)!;
    const back = cases.get(resume)!;
    assert.equal(narrow.initial_request, back.effective_request);
    assert.equal(narrow.effective_request, back.initial_request);
    const affected = { ...profiles[narrow.initial_profile], U: 1 };
    assert.deepEqual(affected, profiles[back.target_profile], resume);
    assert.equal(state(affected), back.expected);
  }
});

test('exclusion suspends reads but retains pending changes and incidents', () => {
  const excluded = profiles.excluded_partial;
  for (const effect of ['success', 'capped', 'verified_empty', 'partial_progress', 'fail_without_passages']) {
    assert.deepEqual(apply(excluded, effect), excluded);
  }
  const notified = apply(excluded, 'notify');
  assert.equal(state(notified), 'N8');
  assert.deepEqual(apply(notified, 'include'), profiles.initial_retry_changed);
});

test('the first full-text sequence uses the prior success of each request separately', () => {
  const history = new Map([['A:R-', profiles.covered], ['A:T-', profiles.no_success]]);
  const states = matrix.first_full_text_example.map(id => {
    const row = cases.get(id)!;
    const prior = history.get(row.effective_request)!;
    assert.deepEqual(prior, profiles[row.target_profile], id);
    const after = apply(prior, row.effect);
    history.set(row.effective_request, after);
    return state(after);
  });
  assert.deepEqual(states, ['N6', 'N2', 'N2', 'N3', 'N7']);
  assert.equal(state(history.get('A:R-')!), 'N3');
});

test('T112–T115: unknown history and the contributions of two distinct parents', () => {
  const counts = (f: Facts) => [f.P, Number(['N3', 'N4', 'N5'].includes(state(f))), f.R];
  const result = (id: string) => {
    const row = cases.get(id)!;
    return apply(profiles[row.target_profile], row.effect);
  };
  assert.deepEqual(counts(result('T112')), [1, 0, 0]);
  assert.deepEqual(counts(result('T113')), [0, 0, 0]);
  assert.deepEqual(counts(result('T124')), [0, 1, 0]);
  const first = { library: 'user', key: 'ITEM0001', title: 'Survey', facts: result('T114') };
  const second = { ...first, key: 'ITEM0002', facts: result('T115') };
  const unique = new Map([first, second, first].map(p => [p.library + '/' + p.key, counts(p.facts)]));
  assert.deepEqual([...unique.values()], [matrix.counts.per_parent.N3, matrix.counts.per_parent.N2]);
  assert.deepEqual([...unique.values()].reduce((a, b) => a.map((n, i) => n + b[i])), [2, 1, 1]);
});

// Compare the input to the future fingerprint, independently of its encoding.
type Source = { type: string; key: string; passages: { text: string; page?: number }[] };
function fingerprintInput(title: string, abstract: string, sources: Source[]) {
  const compare = (a: string, b: string) => a === b ? 0 : a < b ? -1 : 1;
  const sorted = [...sources].sort((a, b) => compare(a.type, b.type) || compare(a.key, b.key));
  return JSON.stringify([title, abstract, sorted.map(({ type, key, passages }) =>
    [type, key, passages.map(p => [p.text, p.page ?? null])])]);
}

test('T21, T128: the fingerprint follows source identity, order within sources and verified locations', () => {
  const first = { text: 'A', page: 1 }, last = { text: 'B', page: 2 };
  const pdf = { type: 'pdf', key: 'PDF00001', passages: [first, first, last] };
  const supplement = { ...pdf, key: 'PDF00002', passages: [last] };
  const note = { type: 'note', key: 'NOTE0001', passages: [{ text: 'A' }] };
  const title = 'Long title '.repeat(50);
  const sources = [pdf, supplement, note];
  const input = fingerprintInput(title, 'Abstract', sources);
  assert.equal(fingerprintInput(title, 'Abstract', [note, supplement, pdf]), input);
  assert.notEqual(fingerprintInput(title + '!', 'Abstract', sources), input);
  assert.notEqual(fingerprintInput(title, 'Edited', sources), input);
  for (const change of [
    { ...pdf, passages: [first, last] },
    { ...pdf, passages: [last, first, first] },
    { ...pdf, passages: [first, first, { ...last, page: 3 }] },
    { ...pdf, passages: [...pdf.passages, { text: 'More', page: 3 }] },
  ]) assert.notEqual(fingerprintInput(title, 'Abstract', [change, supplement, note]), input);
  assert.notEqual(fingerprintInput(title, 'Abstract', [pdf, supplement, { ...note, key: 'NOTE0002' }]), input);
  assert.notEqual(fingerprintInput(title, 'Abstract', [pdf, supplement, { ...note, type: 'html' }]), input);
  const limit = cases.get('T21')!;
  assert.deepEqual(apply(profiles.limited, limit.effect), profiles.limited);
});

// Examples against the proposed schema, before a v34 writer exists.
function referenceIndex(t: TestContext) {
  const db = new sqlite.DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec("PRAGMA foreign_keys=ON; ATTACH ':memory:' AS zotseek");
  db.exec(readFileSync('docs/schema/v34.sql', 'utf8'));
  db.exec(`
    INSERT INTO zotseek.items VALUES (1, 'user', 'ITEM0001', 'Original', NULL);
    INSERT INTO zotseek.models VALUES (1, 'A', 2);
    INSERT INTO zotseek.chunks (item_pk, chunk_index, model_pk, source_type, chunk_text, text_source,
      embedding, attachment_key, page_number, note_key) VALUES
      (1, 0, 1, 'summary', 'Original', 'summary', 'AACAPwAAAAA=', NULL, NULL, NULL),
      (1, 1, 1, 'pdf', 'Body', 'content', 'AAAAAAAAgD8=', 'PDF00001', 3, NULL),
      (1, 2, 1, 'note', 'Note', 'note', 'AACAPwAAgD8=', NULL, NULL, 'NOTE0001');
  `);
  return db;
}

test('T92, T96, T128: only ordinary passes may skip an unchanged item', t => {
  const db = referenceIndex(t);
  db.exec(`
    INSERT INTO zotseek.item_models VALUES
      (1, 1, 'full', 0, '2027-01-01T10:00:00Z', 'first', 0, 0, 0),
      (1, 1, 'full', 1, '2027-01-01T10:00:00Z', 'with-notes', 0, 0, 0);
    INSERT INTO zotseek.models VALUES (2, 'B', 2);
    INSERT INTO zotseek.chunks (item_pk, chunk_index, model_pk, source_type, chunk_text, text_source, embedding)
      VALUES (1, 0, 2, 'summary', 'Original', 'summary', 'AACAPwAAAAA=');
  `);
  const matching = db.prepare(`
    SELECT 1 FROM zotseek.item_models im
    WHERE item_pk=1 AND model_pk=1 AND indexing_mode='full' AND include_child_notes=0
      AND indexed_at IS NOT NULL AND content_hash=? AND needs_update=0 AND needs_retry=0
      AND EXISTS (SELECT 1 FROM zotseek.chunks c WHERE c.item_pk=im.item_pk AND c.model_pk=im.model_pk
                  AND c.source_type IN ('summary','html','pdf'))
  `);
  const skip = (hash: string, repair = false) => !repair && matching.all(hash).length > 0;
  assert.ok(skip('first'));
  assert.ok(!skip('with-notes'));
  db.exec('UPDATE zotseek.item_models SET needs_update=1 WHERE include_child_notes=0');
  assert.ok(!skip('first'));
  db.exec('UPDATE zotseek.item_models SET needs_update=0, needs_retry=1 WHERE include_child_notes=0');
  assert.ok(!skip('first'));
  // An ordinary pass can miss a loss among surviving passages. Repair must reread.
  db.exec("UPDATE zotseek.item_models SET needs_retry=0; DELETE FROM zotseek.chunks WHERE source_type='pdf'");
  assert.ok(skip('first'));
  assert.ok(!skip('first', true));
  db.exec("DELETE FROM zotseek.chunks WHERE model_pk=1 AND source_type='summary'");
  assert.ok(!skip('first'), 'a disabled note and another model’s summary do not count');
});

test('T98–T100: only verified equivalence establishes a new success', t => {
  const db = referenceIndex(t);
  for (const id of ['T99', 'T100']) {
    const setting = cases.get(id)!;
    assert.equal(setting.effective_request, setting.initial_request);
    assert.deepEqual(apply(profiles.covered, setting.effect), profiles.covered);
  }
  const verify = cases.get('T98')!;
  assert.equal(verify.initial_request, cases.get('T99')!.effective_request);
  assert.equal(verify.effective_request, 'A:I-');
  db.exec(`
    DELETE FROM zotseek.chunks WHERE source_type <> 'summary';
    INSERT INTO zotseek.item_models VALUES (1, 1, 'abstract', 0, '2027-01-01T10:00:00Z', 'first', 0, 0, 0);
  `);
  const passages = () => db.prepare('SELECT * FROM zotseek.chunks ORDER BY chunk_index').all();
  const original = passages();
  assert.deepEqual(original.map(c => c.source_type), ['summary']);
  // With the same parent and model, only a fresh, incident-free Summary
  // can cover Intermediate when there are no attached snapshots.
  const confirm = (snapshots: number) => db.prepare(`
    INSERT INTO zotseek.item_models
    SELECT item_pk, model_pk, 'intermediate', 0, '2027-01-01T11:00:00Z', 'verified', was_truncated, 0, 0
    FROM zotseek.item_models
    WHERE item_pk=1 AND model_pk=1 AND indexing_mode='abstract' AND include_child_notes=0
      AND indexed_at IS NOT NULL AND content_hash='first' AND needs_retry=0 AND needs_update=0 AND ?=0
    RETURNING indexing_mode
  `).all(snapshots);
  assert.deepEqual(confirm(1), []);
  db.exec('UPDATE zotseek.item_models SET needs_retry=1');
  assert.deepEqual(confirm(0), []);
  db.exec('UPDATE zotseek.item_models SET needs_retry=0');
  assert.equal(confirm(0).length, 1);
  assert.deepEqual(passages(), original);
  const rows = db.prepare('SELECT * FROM zotseek.item_models ORDER BY indexing_mode').all();
  assert.deepEqual(rows.map(r => [r.indexing_mode, r.indexed_at, r.content_hash]), [
    ['abstract', '2027-01-01T10:00:00Z', 'first'], ['intermediate', '2027-01-01T11:00:00Z', 'verified'],
  ]);
});

test('T101 and T102 both show N7, but only the intact snapshot passes the refresh check', t => {
  const db = referenceIndex(t);
  db.exec(`INSERT INTO zotseek.item_models VALUES (1, 1, 'full', 1, '2027-01-01T10:00:00Z', 'first', 0, 1, 0)`);
  const snapshot = () => db.prepare(`
    SELECT i.title, i.abstract, im.indexed_at, im.content_hash, c.*
    FROM zotseek.items i JOIN zotseek.item_models im USING(item_pk)
    JOIN zotseek.chunks c USING(item_pk, model_pk)
    WHERE im.indexing_mode='full' AND im.include_child_notes=1 ORDER BY c.chunk_index
  `).all();
  const verified = snapshot();
  assert.equal(verified.length, 3);
  for (const id of ['T101', 'T102']) {
    const row = cases.get(id)!;
    assert.equal(row.expected, 'N7');
    assert.equal(matrix.states.N7.symbol, '⚠︎');
    db.exec('BEGIN; UPDATE zotseek.item_models SET needs_retry=1');
    if (row.effect === 'rejected_split_write') db.exec(`
      UPDATE zotseek.items SET title='Edited';
      UPDATE zotseek.chunks SET chunk_text='Edited', embedding='AAAAAAAAgD8=' WHERE source_type='summary';
    `);
    const [stored] = db.prepare(`SELECT indexed_at IS NOT NULL AS H, needs_retry AS R,
      needs_update AS U, EXISTS(SELECT 1 FROM zotseek.chunks) AS P FROM zotseek.item_models`).all();
    assert.equal(state({ ...profiles.new, ...stored }), 'N7');
    const check = () => assert.deepEqual(snapshot(), verified);
    if (row.status === 'rejected') assert.throws(check, assert.AssertionError);
    else check();
    db.exec('ROLLBACK');
  }
});
