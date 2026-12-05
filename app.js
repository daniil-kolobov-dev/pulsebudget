(() => {
  'use strict';
  const { parseCsv, simulate, explainJob, SCENARIOS } = globalThis.Pulsebudget;
  const $ = id => document.getElementById(id);
  const input = { scenario: $('scenario'), horizon: $('horizon'), scale: $('scale'), csv: $('csv') };
  const plot = $('chart');
  const format = new Intl.NumberFormat('en-US', { maximumFractionDigits: 3 });
  const ms = us => us === null ? '—' : format.format(us / 1000);
  const stamp = us => `${ms(us)} ms`;
  const pct = value => `${(value * 100).toFixed(1)}%`;
  const indexSort = (a, b) => b.priority - a.priority || a.index - b.index;
  const SVG = 'http://www.w3.org/2000/svg';
  const tones = ['sea', 'blue', 'gold', 'violet', 'pine', 'rust'];
  const state = { report: null, selected: null, page: 0, stale: false, kind: '' };

  function option(value, title) {
    const el = document.createElement('option');
    el.value = value;
    el.textContent = title;
    return el;
  }
  function svg(parent, tag, attrs = {}, label) {
    const el = document.createElementNS(SVG, tag);
    for (const [name, value] of Object.entries(attrs)) el.setAttribute(name, value);
    if (label !== undefined) el.textContent = label;
    parent.append(el);
    return el;
  }
  const threadLabel = j => `${state.report.tasks[j.task].name} #${j.seq}`;
  const rank = (r) => r.tasks.map((t, index) => ({ ...t, index })).sort(indexSort);
  const zone = () => {
    const factor = Number($('zoom').value);
    const horizon = state.report.horizon;
    const size = Math.ceil(horizon / factor);
    const max = Math.ceil(horizon / size) - 1;
    state.page = Math.min(state.page, max);
    return { size, max, from: state.page * size, to: Math.min(horizon, (state.page + 1) * size) };
  };

  function timeline() {
    if (!state.report) return;
    const r = state.report;
    const { from, to, max } = zone();
    $('back').disabled = state.page === 0;
    $('forward').disabled = state.page >= max;
    $('range').textContent = `${ms(from)}–${stamp(to)} of ${stamp(r.horizon)} · ${r.tasks.length} ${r.tasks.length === 1 ? 'thread' : 'threads'} + idle`;
    const lanes = rank(r);
    const lookup = new Map(lanes.map((lane, i) => [lane.index, i]));
    const W = Math.max(550, plot.parentElement.clientWidth);
    const left = W < 620 ? 119 : 152, right = W - 22;
    const top = 13, row = 42, floor = top + (lanes.length + 1) * row, H = floor + 33;
    const x = (time) => left + (time - from) / (to - from) * (right - left);
    const y = lane => top + lane * row;
    plot.setAttribute('viewBox', `0 0 ${W} ${H}`);
    plot.replaceChildren();
    svg(plot, 'desc', {}, `Dispatch from ${ms(from)} to ${stamp(to)}. Inspect jobs using the Job selector below.`);
    const defs = svg(plot, 'defs');
    for (const [i, t] of [...lanes, { name: 'Idle', priority: 0 }].entries()) {
      const py = y(i);
      svg(plot, 'rect', { x: left, y: py, width: right - left, height: row, class: i % 2 ? 'lane-alt' : 'lane' });
      svg(plot, 'path', { d: `M0 ${py + row} H${right}`, class: 'lane-line' });
      const clip = svg(defs, 'clipPath', { id: `clip-${i}` });
      svg(clip, 'rect', { x: 1, y: py, width: left - 13, height: row });
      const label = svg(plot, 'text', { x: 1, y: py + 17, class: 'lane-name', 'clip-path': `url(#clip-${i})` }, t.name);
      svg(label, 'title', {}, t.name);
      svg(plot, 'text', { x: 1, y: py + 32, class: 'lane-prio' }, `P${t.priority}`);
    }
    const tickCount = Math.min(6, to - from);
    for (let i = 0; i <= tickCount; i++) {
      const time = from + Math.round((to - from) * i / tickCount);
      const px = x(time);
      svg(plot, 'path', { d: `M${px} ${top} V${floor + 4}`, class: 'time-grid' });
      svg(plot, 'text', { x: px, y: floor + 19, class: 'axis', 'text-anchor': i === 0 ? 'start' : i === tickCount ? 'end' : 'middle' }, ms(time));
    }
    svg(plot, 'text', { x: left - 10, y: floor + 19, class: 'axis', 'text-anchor': 'end' }, 'ms');

    const chosen = state.selected;
    if (chosen && chosen.release < to && chosen.due >= from) {
      const px = x(Math.max(chosen.release, from));
      svg(plot, 'rect', { x: px, y: y(lookup.get(chosen.task)), width: Math.max(0, x(Math.min(chosen.due, to)) - px), height: row, class: 'job-window' });
    }
    for (const s of r.segments) {
      if (s.end <= from || s.start >= to) continue;
      const j = s.job;
      const lane = j ? lookup.get(j.task) : lanes.length;
      const px = x(Math.max(s.start, from));
      const width = x(Math.min(s.end, to)) - px;
      const cls = !j ? 'bar idle' : `bar ${tones[lane % tones.length]}${j === chosen ? ' selected' : ''}`;
      if (!j) {
        svg(plot, 'rect', { x: px, y: y(lane) + 15, width, height: 12, rx: 2, class: cls });
      } else {
        const block = svg(plot, 'g', { 'data-job': j.id, class: 'job-block' });
        svg(block, 'rect', { x: px, y: y(lane) + 12, width, height: 18, rx: 2, class: cls });
        if (width >= 26) svg(block, 'text', { x: px + width / 2, y: y(lane) + 25, class: 'bar-label', 'text-anchor': 'middle' }, `#${j.seq}`);
        svg(block, 'title', {}, `${threadLabel(j)} · running ${ms(s.start)}–${stamp(s.end)}`);
      }
    }
    for (const j of r.jobs) {
      const py = y(lookup.get(j.task));
      if (j.due >= from && j.due <= to) {
        const px = x(j.due), miss = j.outcome === 'miss';
        const group = svg(plot, 'g', { 'data-job': j.id, class: 'job-block mark-block' });
        svg(group, 'rect', { x: px - 3.5, y: py + 3, width: 7, height: 32, class: 'marker-hit' });
        svg(group, 'path', { d: `M${px} ${py + 7} v27`, class: miss ? 'miss-line' : 'due-line' });
        if (miss) svg(group, 'path', { d: `M${px} ${py + 3} l4 4 -4 4 -4 -4 Z`, class: 'miss-diamond' });
        svg(group, 'title', {}, `${threadLabel(j)} · ${miss ? 'missed ' : ''}deadline at ${stamp(j.due)}`);
      }
      if (j.release >= from && j.release <= to) {
        const px = x(j.release);
        const tri = svg(plot, 'path', { d: `M${px} ${py + 31} l4 6 h-8 Z`, 'data-job': j.id, class: 'release-mark job-block' });
        svg(tri, 'title', {}, `${threadLabel(j)} · released at ${stamp(j.release)}`);
      }
    }
  }

  function inspector() {
    const r = state.report, j = state.selected;
    const badge = $('outcome');
    $('breakdown').replaceChildren();
    badge.className = 'outcome mono';
    if (!j) {
      badge.textContent = '';
      $('job-facts').textContent = '';
      $('insight').textContent = 'No releases in this window. Extend the window or move a thread’s first-release offset earlier.';
      return;
    }
    badge.classList.add(j.outcome);
    badge.textContent = { met: 'ON TIME', miss: 'MISSED', open: 'NOT YET DUE' }[j.outcome];
    $('job-facts').textContent = `Release ${ms(j.release)} · First run ${ms(j.start)} · Due ${ms(j.due)} · Finish ${ms(j.finish)} (ms)`;
    const usage = explainJob(r, j);
    const buckets = [ ['own', 'Selected job'], ['higher', 'Higher priority'], ['peer', 'FIFO peers'], ['backlog', 'Earlier jobs, same thread'] ];
    const list = document.createElement('dl');
    list.className = 'usage';
    for (const [key, label] of buckets) {
      const pair = document.createElement('div');
      pair.className = key;
      const dt = document.createElement('dt'), dd = document.createElement('dd');
      dt.textContent = label;
      dd.textContent = stamp(usage[key]);
      pair.append(dt, dd);
      list.append(pair);
    }
    $('breakdown').append(list);
    const unserved = j.cost - usage.own;
    const mainDelay = buckets.slice(1).sort((a, b) => usage[b[0]] - usage[a[0]])[0][0];
    const cause = {
      higher: 'Most waiting time went to higher-priority work.',
      peer: 'Most waiting time went to equal-priority threads already ahead in the FIFO queue.',
      backlog: 'Most waiting time went to earlier releases of the same thread.'
    };
    const delay = usage[mainDelay] ? ` ${cause[mainDelay]}` : '';
    let comment;
    if (j.outcome === 'miss') {
      comment = `${stamp(unserved)} of ${stamp(j.cost)} CPU budget remained at the deadline.${delay}`;
      if (j.cost > j.due - j.release) comment += ' The budget alone exceeds the relative deadline.';
    } else if (j.finish !== null) comment = `Finished with ${stamp(j.due - j.finish)} of deadline slack.${delay}`;
    else comment = `${stamp(unserved)} of CPU budget remained at the window edge. This deadline was not assessed.${delay}`;
    $('insight').textContent = `${comment}`;
  }

  function selectJob(job, reveal = false) {
    state.selected = job || null;
    if (job) {
      $('job').value = job.id;
      if (reveal) {
        const anchor = job.outcome === 'miss' ? job.due : job.start ?? job.release;
        state.page = Math.floor(Math.max(0, Math.min(anchor, state.report.horizon - 1)) / zone().size);
      }
    }
    inspector();
    timeline();
  }

  function updateResults() {
    const r = state.report;
    const demand = $('demand');
    const percent = r.utilization * 100;
    demand.textContent = percent >= 10000 ? `${percent.toExponential(1)}%` : pct(r.utilization);
    demand.title = `${format.format(percent)}% of one CPU`;
    demand.classList.toggle('warn', r.utilization > 1 + 1e-12);
    $('occupied').textContent = pct(r.busy / r.horizon);
    $('busy-note').textContent = `${ms(r.busy)} of ${stamp(r.horizon)} busy`;
    $('misses').textContent = r.dueCount ? String(r.missCount) : '—';
    $('misses').classList.toggle('warn', r.missCount > 0);
    $('due-note').textContent = r.dueCount ? `of ${r.dueCount} due in window` : 'No deadlines in window';
    $('preemptions').textContent = String(r.preemptions);
    $('priority-note').hidden = !r.tasks.some(t => t.priority >= 64);
    $('release-count').textContent = `${format.format(r.jobs.length)} ${r.jobs.length === 1 ? 'JOB' : 'JOBS'} RELEASED`;
    const rows = document.createDocumentFragment();
    for (const t of rank(r)) {
      const row = document.createElement('tr');
      const name = document.createElement('th');
      name.scope = 'row'; name.textContent = t.name;
      row.append(name);
      const cells = [t.priority, ms(t.cost), `${t.missCount} / ${t.dueCount}`, t.unfinished, ms(t.worstResponse), ms(t.minSlack)];
      for (const [i, value] of cells.entries()) {
        const cell = document.createElement('td');
        cell.textContent = value;
        if ((i === 2 && t.missCount) || (i === 5 && t.minSlack < 0)) cell.className = 'warn';
        row.append(cell);
      }
      rows.append(row);
    }
    $('task-rows').replaceChildren(rows);
    const opts = document.createDocumentFragment();
    for (const j of r.jobs) opts.append(option(j.id, `${threadLabel(j)} · ${stamp(j.release)}${j.outcome === 'miss' ? ' · missed' : ''}`));
    if (!r.jobs.length) opts.append(option('', 'No released jobs'));
    $('job').replaceChildren(opts);
    $('job').disabled = !r.jobs.length;
    $('jump').disabled = !r.firstMiss;
    selectJob(r.firstMiss || r.jobs[0]);
  }

  function badgeText() {
    const badge = $('run-badge');
    badge.textContent = state.stale ? 'LAST VALID RUN' : state.report ? `${state.kind} · ${stamp(state.report.horizon)}` : 'AWAITING RUN';
    badge.classList.toggle('stale', state.stale);
  }
  function inputError() {
    $('error').hidden = true;
    for (const key of ['csv', 'horizon', 'scale']) input[key].removeAttribute('aria-invalid');
  }
  function run() {
    inputError();
    const source = SCENARIOS.find(s => s.id === input.scenario.value);
    let next;
    try {
      next = simulate(parseCsv(input.csv.value), { horizon: input.horizon.value, budgetScale: input.scale.value });
    } catch (error) {
      const field = /^Window/.test(error.message) ? input.horizon : /^Budget scale/.test(error.message) ? input.scale : input.csv;
      if (!/^More than/.test(error.message)) field.setAttribute('aria-invalid', 'true');
      $('error').textContent = error.message;
      $('error').hidden = false;
      $('setup-status').textContent = state.report ? 'Results still show the last valid run.' : 'Fix the inputs to run the simulation.';
      state.stale = Boolean(state.report);
      badgeText();
      return;
    }
    state.report = next;
    state.stale = false;
    state.kind = source.csv === input.csv.value.trim() && source.horizon === Number(input.horizon.value) && Number(input.scale.value) === 100 ? 'SYNTHETIC' : 'EDITED';
    state.page = 0;
    $('zoom').value = '1';
    badgeText();
    updateResults();
    $('setup-status').textContent = `Run complete · ${format.format(next.jobs.length)} releases · ${next.missCount} missed.`;
  }
  function loadScenario() {
    const s = SCENARIOS.find(s => s.id === input.scenario.value);
    input.horizon.value = s.horizon;
    input.scale.value = 100;
    input.csv.value = s.csv;
    $('scenario-note').textContent = s.note;
    run();
  }

  for (const s of SCENARIOS) input.scenario.append(option(s.id, s.title));
  $('settings').addEventListener('submit', e => { e.preventDefault(); run(); });
  input.scenario.addEventListener('change', loadScenario);
  $('reset').addEventListener('click', loadScenario);
  for (const key of ['csv', 'horizon', 'scale']) {
    input[key].addEventListener('input', () => {
      inputError();
      state.stale = true;
      badgeText();
      $('setup-status').textContent = 'Inputs changed. Run to update results.';
    });
  }
  $('job').addEventListener('change', () => selectJob(state.report.jobs.find(j => j.id === $('job').value), true));
  $('jump').addEventListener('click', () => selectJob(state.report.firstMiss, true));
  plot.addEventListener('click', e => {
    const hit = e.target.closest('[data-job]');
    if (hit) selectJob(state.report.jobs.find(j => j.id === hit.dataset.job));
  });
  for (const [id, by] of [['back', -1], ['forward', 1]]) $(id).addEventListener('click', () => { state.page += by; timeline(); });
  $('zoom').addEventListener('change', () => selectJob(state.selected, true));
  let plotWidth = 0;
  new ResizeObserver(([entry]) => {
    const width = entry.target.clientWidth;
    if (width !== plotWidth) { plotWidth = width; timeline(); }
  }).observe(plot.parentElement);
  loadScenario();
})();
