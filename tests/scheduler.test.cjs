const test = require('node:test');
const assert = require('node:assert/strict');
const { parseCsv, simulate, explainJob, SCENARIOS } = require('../scheduler.js');

const header = 'task,priority,period_ms,budget_ms,deadline_ms,offset_ms';
const run = (rows, horizon = 10, budgetScale = 100) =>
  simulate(parseCsv(`${header}\n${rows}`), { horizon, budgetScale });
const timeline = r => r.segments.map(s => [s.start / 1000, s.end / 1000, s.job?.id ?? 'idle']);

test('CSV accepts BOM, CRLF, quoted names and exact fractional milliseconds', () => {
  const [task] = parseCsv(`\uFEFF${header}\r\n"Read, ""sensor""",62,10,0.125,4,0.001\r\n`);
  assert.deepEqual(task, { name: 'Read, "sensor"', priority: 62, period: 10000, budget: 125, deadline: 4000, offset: 1 });
});

test('CSV reports header, malformed quotes and field count errors', () => {
  assert.throws(() => parseCsv('a,b\n1,2'), /Header/);
  assert.throws(() => parseCsv(`"${header}"\nA,30,20,1,5,0`), /Header/);
  assert.throws(() => run('"oops,30,20,1,5,0'), /Line 2: unclosed quote/);
  assert.throws(() => run('"oops"x,30,20,1,5,0'), /Line 2: unexpected/);
  assert.throws(() => run('A,30,20,1,5'), /Line 2: expected 6/);
});

test('CSV rejects duplicate names, reserved priorities, and invalid time values', () => {
  assert.throws(() => run('A,30,20,1,5,0\nA,30,20,1,5,0'), /duplicate task/);
  for (const p of [0, 254, 255, 1.5]) assert.throws(() => run(`A,${p},20,1,5,0`), /priority/);
  for (const c of [0, -1, '1e2', '1.0001', '', 'Infinity']) assert.throws(() => run(`A,30,20,${c},5,0`), /budget_ms/);
});

test('a higher numeric priority preempts and the interrupted job resumes', () => {
  const r = run('Low,10,20,4,8,0\nHigh,30,20,2,5,1');
  assert.deepEqual(timeline(r), [[0,1,'0:1'],[1,3,'1:1'],[3,6,'0:1'],[6,10,'idle']]);
  assert.equal(r.preemptions, 1);
  assert.equal(r.jobs[0].finish, 6000);
});

test('equal-priority READY threads queue behind a preempted peer', () => {
  const r = run('A,20,20,4,10,0\nB,20,20,1,10,1\nHigh,40,20,2,10,2');
  assert.deepEqual(timeline(r), [[0,2,'0:1'],[2,4,'2:1'],[4,6,'0:1'],[6,7,'1:1'],[7,10,'idle']]);
});

test('simultaneous equal-priority releases are deterministic in CSV order', () => {
  const r = run('B,20,20,1,10,0\nA,20,20,1,10,0');
  assert.deepEqual(timeline(r), [[0,1,'0:1'],[1,2,'1:1'],[2,10,'idle']]);
});

test('equal priority arrivals neither time-slice nor split the running span', () => {
  const r = run('A,30,20,6,10,0\nB,30,20,1,10,3');
  assert.deepEqual(timeline(r), [[0,6,'0:1'],[6,7,'1:1'],[7,10,'idle']]);
  assert.equal(r.preemptions, 0);
});

test('a thread with backlog catches up serially without yielding to a peer', () => {
  const r = run('A,30,2,3,2,0\nB,30,20,1,4,1', 7);
  assert.deepEqual(timeline(r), [[0,3,'0:1'],[3,6,'0:2'],[6,7,'0:3']]);
  assert.equal(r.jobs.find(j => j.id === '0:2').start, 3000);
  assert.equal(r.jobs.find(j => j.id === '1:1').start, null);
});

test('same-thread release at the exact finish time does not yield to FIFO peers', () => {
  const r = run('A,30,3,3,3,0\nB,30,20,1,10,1', 7);
  assert.deepEqual(timeline(r), [[0,3,'0:1'],[3,6,'0:2'],[6,7,'0:3']]);
  assert.equal(r.jobs[0].outcome, 'met');
});

test('simultaneous completion and release are not counted as preemption', () => {
  const r = run('A,20,20,3,3,0\nB,40,20,2,3,3');
  assert.equal(r.preemptions, 0);
  assert.equal(r.jobs[0].outcome, 'met');
  assert.equal(r.jobs[0].finish, r.jobs[0].due);
});

test('due-at-cutoff unfinished jobs miss; later deadlines stay out of the denominator', () => {
  const r = run('A,30,20,20,10,0\nB,20,20,1,20,0\nC,30,20,1,10,10');
  assert.deepEqual(r.jobs.map(j => j.outcome), ['miss','open']);
  assert.equal(r.dueCount, 1);
  assert.equal(r.missCount, 1);
  assert.equal(r.firstMiss.id, '0:1');
  assert.equal(r.jobs[0].finish, null);
});

test('early completion with a due date beyond the window is not counted as due', () => {
  const r = run('A,30,20,1,20,0');
  assert.equal(r.jobs[0].outcome, 'met');
  assert.equal(r.dueCount, 0);
  assert.equal(r.tasks[0].worstResponse, 1000);
});

test('idle spans and occupancy include the leading and trailing idle time', () => {
  const r = run('A,20,20,1,5,3');
  assert.deepEqual(timeline(r), [[0,3,'idle'],[3,4,'0:1'],[4,10,'idle']]);
  assert.equal(r.busy, 1000);
  assert.equal(r.utilization, 0.05);
});

test('an empty release window is entirely idle with no assessed jobs', () => {
  const r = run('A,20,20,1,5,10');
  assert.deepEqual(timeline(r), [[0,10,'idle']]);
  assert.equal(r.dueCount, 0);
  assert.equal(r.jobs.length, 0);
});

test('deadline review distinguishes self backlog, higher and same priority work', () => {
  const r = run('Self,20,2,4,3,0\nPeer,20,30,3,20,0\nHigh,50,30,1,10,2', 7);
  const j = r.jobs.find(j => j.id === '0:2');
  assert.deepEqual(explainJob(r, j), { start: 2000, end: 5000, own: 0, backlog: 2000, higher: 1000, peer: 0, lower: 0, idle: 0 });
  const p = r.jobs.find(j => j.id === '1:1');
  assert.equal(explainJob(r, p).peer, 6000);
});

test('miss explanation excludes execution after deadline even if the job later completes', () => {
  const r = run('A,40,20,3,2,0');
  assert.equal(r.jobs[0].outcome, 'miss');
  assert.equal(r.tasks[0].minSlack, -1000);
  assert.equal(explainJob(r, r.jobs[0]).own, 2000);
});

test('stress scaling rounds up to a microsecond and leaves period and deadline unchanged', () => {
  const r = run('A,30,20,0.003,10,0', 10, 125);
  assert.equal(r.jobs[0].cost, 4);
  assert.equal(r.jobs[0].due, 10000);
  assert.equal(r.jobs[0].finish, 4);
});

test('input and workload caps fail before constructing an oversized timeline', () => {
  assert.throws(() => run('A,30,0.001,1,1,0', 100), /3,000 releases/);
  assert.throws(() => run('A,30,10,1,1,0', 0), /Window/);
  assert.throws(() => run('A,30,10,1,1,0', 100, 300), /Budget scale/);
  assert.throws(() => run(Array.from({ length: 13 }, (_, i) => `T${i},30,10,1,1,0`).join('\n')), /12 tasks/);
});

test('shipped examples demonstrate nominal operation, FIFO ties, low-load misses and overload', () => {
  const results = SCENARIOS.map(s => simulate(parseCsv(s.csv), { horizon: s.horizon }));
  assert.equal(results[0].missCount, 0);
  assert.ok(results[0].preemptions > 0);
  assert.ok(results[1].preemptions > 0);
  assert.ok(results[2].missCount > 0 && results[2].utilization < 1);
  assert.ok(results[3].missCount > 0 && results[3].utilization > 1);
});

test('generated schedules conserve CPU time and never run a lower-priority ready job', () => {
  let seed = 1927;
  function random(n) { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed % n; }
  for (let k = 0; k < 48; k++) {
    const rows = Array.from({ length: 4 }, (_, i) => `T${i},${1 + random(4)},${2 + random(9)},${1 + random(7)},${1 + random(12)},${random(6)}`).join('\n');
    const r = run(rows, 30);
    const delivered = new Map();
    let cursor = 0;
    for (const s of r.segments) {
      assert.equal(s.start, cursor);
      assert.ok(s.end > s.start);
      cursor = s.end;
      for (let t = s.start; t < s.end; t += 1000) {
        const ready = r.jobs.filter(j => j.release <= t && (j.finish === null || j.finish > t));
        if (ready.length) {
          assert.ok(ready.includes(s.job));
          assert.equal(s.job.priority, Math.max(...ready.map(j => j.priority)));
          assert.ok(!ready.some(j => j.task === s.job.task && j.seq < s.job.seq));
        } else assert.equal(s.job, null);
      }
      if (s.job) delivered.set(s.job.id, (delivered.get(s.job.id) || 0) + s.end - s.start);
    }
    assert.equal(cursor, r.horizon);
    assert.equal([...delivered.values()].reduce((a, b) => a + b, 0), r.busy);
    for (const j of r.jobs) assert.equal(delivered.get(j.id) || 0, j.cost - j.remaining);
  }
});
