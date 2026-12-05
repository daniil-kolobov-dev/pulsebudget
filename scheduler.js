/* Shared browser / Node model. All internal times are integer microseconds. */
(function (root) {
  'use strict';
  const HEADER = 'task,priority,period_ms,budget_ms,deadline_ms,offset_ms';
  const LIMITS = Object.freeze({ tasks: 12, jobs: 3000, window: 5000, time: 60000 });

  function parseLine(line, num) {
    const fields = [];
    let token = '', state = 'plain';
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (state === 'quoted') {
        if (ch !== '"') token += ch;
        else if (line[i + 1] === '"') { token += '"'; i++; }
        else state = 'closed';
      } else if (ch === ',') {
        fields.push(token.trim()); token = ''; state = 'plain';
      } else if (state === 'closed') {
        if (!/\s/.test(ch)) throw new Error(`Line ${num}: unexpected character after closing quote.`);
      } else if (ch === '"') {
        if (token.trim()) throw new Error(`Line ${num}: unexpected quote inside a field.`);
        token = ''; state = 'quoted';
      } else token += ch;
    }
    if (state === 'quoted') throw new Error(`Line ${num}: unclosed quote (one task per line).`);
    fields.push(token.trim());
    return fields;
  }

  function micros(text, label, min, max) {
    const s = String(text).trim();
    const match = /^(\d+)(?:\.(\d{1,3}))?$/.exec(s);
    const value = match ? Number(match[1]) * 1000 + Number((match[2] || '').padEnd(3, '0')) : NaN;
    if (!Number.isSafeInteger(value) || value < min || value > max * 1000) {
      throw new Error(`${label} must be ${min / 1000}–${max} ms (up to 3 decimal places).`);
    }
    return value;
  }

  function parseCsv(text) {
    if (typeof text !== 'string' || text.length > 24000) throw new Error('CSV must be text up to 24,000 characters.');
    const lines = text.replace(/^\uFEFF/, '').split(/\r\n|\n|\r/).map((line, i) => ({ line, num: i + 1 })).filter(r => r.line.trim());
    const columns = HEADER.split(',');
    const fields = lines.length ? parseLine(lines[0].line, lines[0].num) : [];
    if (fields.length !== columns.length || fields.some((name, i) => name !== columns[i])) throw new Error(`Header must be: ${HEADER}`);
    const rows = lines.slice(1);
    if (!rows.length) throw new Error('Add at least one task below the header.');
    if (rows.length > LIMITS.tasks) throw new Error('Use no more than 12 tasks.');
    const names = new Set();
    return rows.map(({ line, num }) => {
      const fields = parseLine(line, num);
      if (fields.length !== 6) throw new Error(`Line ${num}: expected 6 fields, found ${fields.length}.`);
      const [name, p, t, c, d, o] = fields;
      if (!name || [...name].length > 40 || /[\p{Cc}\p{Cf}]/u.test(name)) throw new Error(`Line ${num}: task name must be 1–40 printable characters.`);
      if (names.has(name)) throw new Error(`Line ${num}: duplicate task name “${name}”.`);
      names.add(name);
      const priority = Number(p);
      if (!/^\d+$/.test(p) || priority < 1 || priority > 253) throw new Error(`Line ${num}: priority must be an integer from 1 to 253 (model range).`);
      const time = (value, label, min = 1) => micros(value, `Line ${num}: ${label}`, min, LIMITS.time);
      return { name, priority, period: time(t, 'period_ms'), budget: time(c, 'budget_ms'), deadline: time(d, 'deadline_ms'), offset: time(o, 'offset_ms', 0) };
    });
  }

  // Each CSV row is one thread, not one independently runnable thread per release.
  // If it overruns, that thread processes queued releases serially without a yield.
  function simulate(tasks, { horizon: windowMs, budgetScale = 100 }) {
    const horizon = micros(windowMs, 'Window', 1, LIMITS.window);
    const scale = Number(budgetScale);
    if (!/^\d+$/.test(String(budgetScale).trim()) || scale < 25 || scale > 250) throw new Error('Budget scale must be a whole percentage from 25 to 250.');
    const threadRows = tasks.map((task, i) => ({ ...task, i, cost: Math.ceil(task.budget * scale / 100), queue: [], next: 0 }));
    const count = threadRows.reduce((n, t) => n + Math.max(0, Math.ceil((horizon - t.offset) / t.period)), 0);
    if (count > LIMITS.jobs) throw new Error('More than 3,000 releases. Shorten the window or use longer periods.');
    const jobs = [];
    for (const t of threadRows) {
      for (let release = t.offset, seq = 1; release < horizon; release += t.period, seq++) {
        jobs.push({ id: `${t.i}:${seq}`, task: t.i, seq, priority: t.priority, release, due: release + t.deadline,
          cost: t.cost, remaining: t.cost, start: null, finish: null });
      }
    }
    jobs.sort((a, b) => a.release - b.release || a.task - b.task);

    const ready = [];
    const segments = [];
    let now = 0, ix = 0, running = null, preemptions = 0, busy = 0;
    function enqueue(thread, front = false) {
      const at = ready.findIndex(other => front ? other.priority <= thread.priority : other.priority < thread.priority);
      if (at === -1) ready.push(thread);
      else ready.splice(at, 0, thread);
    }
    function record(end, job) {
      const last = segments.at(-1);
      if (last && last.job === job) last.end = end;
      else segments.push({ start: now, end, job });
      now = end;
    }
    while (now < horizon) {
      const finishedHere = running && running.queue[running.next - 1]?.finish === now;
      while (ix < jobs.length && jobs[ix].release === now) {
        const job = jobs[ix++];
        const thread = threadRows[job.task];
        if (thread !== running && thread.queue.length === thread.next) enqueue(thread);
        thread.queue.push(job);
      }
      // At an absolute release timestamp, an already-running thread need not sleep.
      if (running && running.next === running.queue.length) running = null;
      if (running && ready[0]?.priority > running.priority) {
        enqueue(running, true);
        running = null;
        if (!finishedHere) preemptions++;
      }
      if (!running) running = ready.shift() || null;
      const nextRelease = jobs[ix]?.release ?? horizon;
      if (!running) { record(nextRelease, null); continue; }
      const job = running.queue[running.next];
      if (job.start === null) job.start = now;
      const end = Math.min(nextRelease, now + job.remaining, horizon);
      job.remaining -= end - now;
      busy += end - now;
      record(end, job);
      if (!job.remaining) {
        job.finish = now;
        running.next++;
      }
    }

    const stats = tasks.map((t, i) => ({ ...t, cost: threadRows[i].cost, released: 0, dueCount: 0, missCount: 0,
      unfinished: 0, worstResponse: null, minSlack: null }));
    let dueCount = 0, missCount = 0, firstMiss = null, unfinished = 0;
    for (const j of jobs) {
      const t = stats[j.task];
      t.released++;
      j.outcome = j.finish !== null && j.finish <= j.due ? 'met' : j.due <= horizon ? 'miss' : 'open';
      if (j.finish === null) { t.unfinished++; unfinished++; }
      else {
        const response = j.finish - j.release, slack = j.due - j.finish;
        t.worstResponse = Math.max(t.worstResponse ?? response, response);
        t.minSlack = Math.min(t.minSlack ?? slack, slack);
      }
      if (j.due <= horizon) { t.dueCount++; dueCount++; }
      if (j.outcome === 'miss') {
        t.missCount++; missCount++;
        if (!firstMiss || j.due < firstMiss.due) firstMiss = j;
      }
    }
    return { horizon, segments, jobs, tasks: stats, busy, preemptions, dueCount, missCount, firstMiss, unfinished,
      utilization: threadRows.reduce((sum, t) => sum + t.cost / t.period, 0) };
  }

  function explainJob(result, job) {
    const start = job.release;
    const end = Math.min(job.due, job.finish ?? result.horizon);
    const summary = { start, end, own: 0, backlog: 0, higher: 0, peer: 0, lower: 0, idle: 0 };
    for (const s of result.segments) {
      const length = Math.min(s.end, end) - Math.max(s.start, start);
      if (length <= 0) continue;
      const other = s.job;
      const key = !other ? 'idle' : other === job ? 'own' : other.task === job.task ? 'backlog' :
        other.priority > job.priority ? 'higher' : other.priority === job.priority ? 'peer' : 'lower';
      summary[key] += length;
    }
    return summary;
  }

  function scenario(id, title, note, horizon, rows) {
    return Object.freeze({ id, title, note, horizon, csv: `${HEADER}\n${rows.join('\n')}` });
  }
  const SCENARIOS = Object.freeze([
    scenario('nominal', 'Nominal control loop', 'Sensor capture interrupts lower-priority work; all deadlines in the window are met at 100% budget.', 60,
      ['Sensor capture,60,10,2,5,0', 'Control loop,50,15,4,10,1', 'Telemetry,30,20,5,18,3', 'Logger,15,30,4,28,0']),
    scenario('fifo', 'FIFO tie & resume', 'Decode and Upload share a priority. Upload waits while Decode resumes after the Watchdog preempts it.', 24,
      ['Decode,35,12,5,10,0', 'Upload,35,12,3,11,1', 'Watchdog,60,12,2,3,2']),
    scenario('deadline', 'Tight deadline', 'A short actuator deadline misses even though average budget demand is only 40%. Inspect its first deadline.', 50,
      ['Sensor capture,60,10,3,5,0', 'Actuator,50,20,2,3,1']),
    scenario('overload', 'Sustained overload', 'Demand exceeds one CPU. Low-priority work queues up; late jobs are not discarded.', 60,
      ['Sensor capture,60,10,4,8,0', 'Control loop,50,15,6,11,1', 'Telemetry,30,20,7,15,3', 'Logger,15,30,4,25,0'])
  ]);
  const api = Object.freeze({ parseCsv, simulate, explainJob, SCENARIOS });
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.Pulsebudget = api;
})(globalThis);
