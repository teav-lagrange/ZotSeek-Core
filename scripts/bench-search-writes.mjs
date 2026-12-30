// Standalone scheduling model for #193. Real SQLite rows, virtual milliseconds.
// Run with Node 22.13+ or 26. No plugin, network or Zotero profile is involved.
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';

const loadMs = 60;
const budgetMs = 200;
const writes = 150;
const arrivals = Array.from({ length: 15 }, (_, i) => 7 + 211 * i);
const horizon = arrivals.at(-1) + budgetMs;
const policies = ['no search', 'pause', 'retry', 'pause on retry'];

function run(interval, policy) {
  const db = new DatabaseSync(':memory:');
  try {
    // Both coordinates and the text change on every commit. The winner of
    // each alternating unit query rotates, making a stale hit observable.
    db.exec(`CREATE TABLE papers(id INTEGER PRIMARY KEY, rev INTEGER, x INTEGER, y INTEGER, passage TEXT);
      WITH RECURSIVE ids(i) AS (VALUES(0) UNION ALL SELECT i+1 FROM ids WHERE i<15)
      INSERT INTO papers SELECT i, 0, i, (i+7)%16, printf('paper %d rev 0',i) FROM ids`);
    const change = db.prepare(`UPDATE papers SET rev = rev+1, x = (x+1)%16, y = (y+3)%16,
      passage = printf('paper %d rev %d',id,rev+1)`);
    const vectors = db.prepare('SELECT id, rev, x, y FROM papers');
    const text = db.prepare('SELECT rev, passage FROM papers WHERE id=?');
    let revision = 0;
    let next = interval;
    let last = 0;
    let maxGap = 0;
    let progress = 0;
    const commit = () => {
      db.exec('BEGIN');
      change.run();
      db.exec('COMMIT');
      revision++;
      if (next <= horizon) progress++;
      maxGap = Math.max(maxGap, next - last);
      last = next;
      next += interval;
    };
    const advance = time => {
      while (next <= time) commit();
    };

    let stale = 0;
    let success = 0;
    const latencies = [];
    for (const [i, start] of arrivals.entries()) {
      if (policy === 'no search') break;
      advance(start);
      const axis = i % 2 ? 'y' : 'x';
      const load = (at, pause) => {
        const rows = vectors.all();
        const hit = rows.reduce((a, b) => a[axis] > b[axis] ? a : b);
        const end = at + loadMs;
        if (pause) next = Math.max(next, end); // Postpone only a due commit.
        else advance(end);

        const current = text.get(hit.id);
        if (hit.rev !== revision) {
          assert.notEqual(current.rev, hit.rev);
          stale++;
          return false;
        }
        // Check the score, identity and actual passage before publication.
        assert.equal(current.rev, hit.rev);
        assert.equal(current.passage, `paper ${hit.id} rev ${hit.rev}`);
        assert.equal(hit[axis], 15);
        assert.equal((hit.id + (axis === 'x' ? revision : 3 * revision + 7)) % 16, 15);
        return true;
      };

      let end = start + loadMs;
      let ok = load(start, policy === 'pause');
      if (!ok) {
        // One retry starts immediately after the next completed batch.
        end = next + loadMs;
        assert.ok(end <= start + budgetMs);
        commit();
        ok = load(last, policy === 'pause on retry');
      }
      if (ok) success++;
      latencies.push(end - start); // Includes bounded failures.
    }

    assert.ok(horizon < writes * interval && revision < writes, 'writer ended during the request window');
    while (revision < writes) commit();
    assert.equal(revision, writes);
    assert.ok(maxGap <= interval + loadMs);
    assert.equal(db.prepare('PRAGMA quick_check').get().quick_check, 'ok');
    latencies.sort((a, b) => a - b);
    const median = latencies[Math.floor(latencies.length / 2)];
    return {
      interval, policy, success: latencies.length ? success : null, stale,
      medianMs: median ?? null, maxMs: latencies.at(-1) ?? null,
      writerMs: last, slowdownPct: +(100 * (last / (writes * interval) - 1)).toFixed(2),
      progress, maxGapMs: maxGap,
    };
  } finally {
    db.close();
  }
}

for (const interval of [80, 50, 25]) {
  for (const policy of policies) console.log(JSON.stringify(run(interval, policy)));
}
