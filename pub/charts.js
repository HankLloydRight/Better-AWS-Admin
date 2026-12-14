// Monitoring graphs for one database: CloudWatch metrics drawn as SVG line
// charts, one per unit, with a shared crosshair, drag-to-zoom, presets and a
// custom time range, period and statistic, an overlay of the previous period,
// auto-refresh, and a table / CSV of every chart.
//
// The panel is kept between page renders (the app redraws the whole page on
// every change), so its settings, zoom and data survive a region reload.
import {
  CHARTS, DEFAULT_CHARTS, RANGES, PERIODS, autoPeriod, minPeriod, periodText, fmtValue, niceTicks, summarize, rdsConsoleUrl,
} from './rdsmodel.js';

const SVG = 'http://www.w3.org/2000/svg';
const STORE = 'sg.monitor';
const STATS = [['Average', 'Average'], ['Maximum', 'Maximum'], ['Minimum', 'Minimum'], ['Sum', 'Sum']];
const PAD = { l: 58, r: 14, t: 12, b: 24 };

let D; // h, api from app.js
export function initCharts(deps) {
  D = deps;
}

function settings() {
  const def = { range: '1d', custom: null, period: 'auto', stat: 'Average', compare: false, charts: DEFAULT_CHARTS, cols: 2, utc: false, live: false };
  try {
    const s = { ...def, ...JSON.parse(localStorage.getItem(STORE) || '{}') };
    if (!RANGES.some(([k]) => k === s.range)) s.range = def.range;
    if (!Array.isArray(s.charts)) s.charts = def.charts;
    return s;
  } catch {
    return def;
  }
}

function svg(tag, attrs = {}, ...kids) {
  const el = document.createElementNS(SVG, tag);
  for (const [k, v] of Object.entries(attrs)) if (v !== null && v !== undefined && v !== false) el.setAttribute(k, v);
  for (const k of kids.flat()) if (k) el.append(k instanceof Node ? k : document.createTextNode(String(k)));
  return el;
}

const nowSec = () => Math.floor(Date.now() / 1000);

let current = null; // the one panel on screen: {key, mon}

/** The monitoring section for a database page. Reuses the panel if it is the same database. */
export function monitorPanel(region, db) {
  const key = `${region}|${db.id}`;
  if (current?.key === key) {
    current.mon.db = db;
    return current.mon.el;
  }
  current?.mon.destroy();
  const mon = new Monitor(region, db);
  current = { key, mon };
  return mon.el;
}

class Monitor {
  constructor(region, db) {
    this.region = region;
    this.db = db;
    this.s = settings();
    this.data = null; // {series, period, start, end}
    this.prev = null;
    this.error = null;
    this.loading = false;
    this.seq = 0;
    this.hoverT = null;
    this.zoomStack = [];
    this.tables = new Set();
    this.cards = new Map();
    this.showCustom = !!this.s.custom;
    const { h } = D;
    this.controls = h('div', { class: 'mon-controls' });
    this.status = h('div', { class: 'mon-status muted small', role: 'status' });
    this.grid = h('div', { class: 'mon-grid' });
    this.el = h('section', { class: 'monitor' },
      h('div', { class: 'sechead' }, h('h2', null, 'Monitoring', h('span', { class: 'muted' }, ' · CloudWatch')),
        h('a', { class: 'small', href: rdsConsoleUrl(region, 'metrics', db.id), target: '_blank', rel: 'noopener noreferrer' }, 'Open in CloudWatch ↗')),
      this.controls, this.status, this.grid);
    this.resize = new ResizeObserver(() => {
      cancelAnimationFrame(this.raf);
      this.raf = requestAnimationFrame(() => this.drawAll());
    });
    this.resize.observe(this.grid);
    this.timer = setInterval(() => this.tick(), 60e3);
    this.renderControls();
    this.renderGrid();
    this.fetch();
  }

  destroy() {
    clearInterval(this.timer);
    this.resize.disconnect();
    this.seq++;
  }

  save() {
    // A zoom or custom range is for this visit only; presets are remembered.
    localStorage.setItem(STORE, JSON.stringify({ ...this.s, custom: null }));
  }

  tick() {
    if (!this.el.isConnected) {
      // Left the page: stop for good once the page is another database's.
      if (current?.mon !== this) this.destroy();
      return;
    }
    if (this.s.live && !this.s.custom && !this.loading) this.fetch();
  }

  // ------------------------------------------------------------ time

  window() {
    if (this.s.custom) return { ...this.s.custom };
    const span = RANGES.find(([k]) => k === this.s.range)[1];
    const end = nowSec();
    return { start: end - span, end };
  }

  period(w = this.window()) {
    const min = minPeriod(w.start, w.end);
    if (this.s.period === 'auto') return Math.max(autoPeriod(w.start, w.end), min);
    return Math.max(Number(this.s.period), min);
  }

  fmtTime(t, withDate = true) {
    const o = { hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZone: this.s.utc ? 'UTC' : undefined };
    if (withDate) Object.assign(o, { month: 'short', day: 'numeric' });
    return new Date(t * 1000).toLocaleString([], o) + (this.s.utc && withDate ? ' UTC' : '');
  }

  fmtDay(t) {
    return new Date(t * 1000).toLocaleDateString([], { month: 'short', day: 'numeric', timeZone: this.s.utc ? 'UTC' : undefined });
  }

  /** A datetime-local value for t, in local time or UTC as the page shows. */
  toInput(t) {
    const d = new Date(t * 1000);
    const p = (n) => String(n).padStart(2, '0');
    return this.s.utc
      ? `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())}T${p(d.getUTCHours())}:${p(d.getUTCMinutes())}`
      : `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
  }

  fromInput(v) {
    if (!v) return null;
    const t = Date.parse(this.s.utc ? `${v}:00Z` : v);
    return Number.isNaN(t) ? null : Math.floor(t / 1000);
  }

  // ------------------------------------------------------------ data

  charts() {
    return CHARTS.filter((c) => !c.when || c.when(this.db));
  }

  shown() {
    return this.charts().filter((c) => this.s.charts.includes(c.key));
  }

  async fetch() {
    const shown = this.shown();
    const w = this.window();
    const period = this.period(w);
    const metrics = [...new Set(shown.flatMap((c) => c.metrics.map(([m]) => m)))];
    const seq = ++this.seq;
    if (!metrics.length) {
      this.data = null;
      this.renderStatus();
      this.renderGrid();
      return;
    }
    this.loading = true;
    this.el.classList.add('loading');
    this.renderStatus();
    const ask = (start, end) => D.api('rds-metrics', {
      query: { region: this.region, id: this.db.id, metrics: metrics.join(','), start, end, period, stat: this.s.stat },
    });
    try {
      const span = w.end - w.start;
      const canCompare = this.s.compare && w.start - span > nowSec() - 455 * 86400;
      const [data, prev] = await Promise.all([ask(w.start, w.end), canCompare ? ask(w.start - span, w.end - span) : null]);
      if (seq !== this.seq) return;
      this.data = data;
      this.prev = prev;
      this.error = null;
      this.fetchedAt = Date.now();
    } catch (e) {
      if (seq !== this.seq) return;
      this.error = e.message;
    }
    this.loading = false;
    this.el.classList.remove('loading');
    this.renderStatus();
    this.renderGrid();
  }

  set(patch, refetch = true) {
    Object.assign(this.s, patch);
    this.save();
    this.renderControls();
    if (refetch) this.fetch();
    else {
      this.renderStatus();
      this.renderGrid();
    }
  }

  zoomTo(start, end) {
    start = Math.floor(start);
    end = Math.ceil(end);
    if (end - start < 300) {
      const mid = (start + end) / 2;
      start = Math.floor(mid - 150);
      end = Math.ceil(mid + 150);
    }
    this.zoomStack.push(this.s.custom ? { ...this.s.custom } : { range: this.s.range });
    this.showCustom = true;
    this.set({ custom: { start, end } });
  }

  zoomOut() {
    const back = this.zoomStack.pop();
    if (!back) return;
    if (back.range) {
      this.showCustom = false;
      this.set({ custom: null, range: back.range });
    } else this.set({ custom: back });
  }

  // ------------------------------------------------------------ controls

  renderControls() {
    const { h } = D;
    const s = this.s;
    const w = this.window();
    const period = this.period(w);
    const min = minPeriod(w.start, w.end);
    const presets = h('div', { class: 'seg', role: 'group', 'aria-label': 'Time range' },
      RANGES.map(([k]) => h('button', {
        type: 'button', class: `seg-b${!s.custom && s.range === k ? ' on' : ''}`, 'aria-pressed': String(!s.custom && s.range === k),
        onclick: () => { this.zoomStack = []; this.showCustom = false; this.set({ range: k, custom: null }); },
      }, k)),
      h('button', { type: 'button', class: `seg-b${s.custom || this.showCustom ? ' on' : ''}`, onclick: () => { this.showCustom = !this.showCustom; this.renderControls(); } }, 'Custom…'));

    const from = h('input', { type: 'datetime-local', value: this.toInput(w.start), 'aria-label': 'From' });
    const to = h('input', { type: 'datetime-local', value: this.toInput(w.end), 'aria-label': 'To' });
    const err = h('span', { class: 'bad small' });
    const custom = this.showCustom ? h('form', {
      class: 'mon-custom',
      onsubmit: (e) => {
        e.preventDefault();
        const a = this.fromInput(from.value);
        const b = this.fromInput(to.value);
        if (!a || !b || b <= a) { err.textContent = 'From must be before To.'; return; }
        if (a < nowSec() - 455 * 86400) { err.textContent = 'CloudWatch keeps 15 months.'; return; }
        this.zoomStack = [];
        this.set({ custom: { start: a, end: Math.min(b, nowSec()) } });
      },
    }, h('label', null, 'From ', from), h('label', null, 'To ', to), h('button', { type: 'submit', class: 'btn small' }, 'Apply'),
    s.custom ? h('button', { type: 'button', class: 'btn small ghost', onclick: () => { this.zoomStack = []; this.showCustom = false; this.set({ custom: null }); } }, 'Back to live') : null, err) : null;

    const sel = (label, value, opts, on) => h('label', { class: 'mon-sel' }, label, ' ',
      h('select', { onchange: (e) => on(e.target.value) }, opts.map(([v, t, dis]) => h('option', { value: v, selected: String(v) === String(value), disabled: dis }, t))));
    const toggle = (label, on, set, title) => h('label', { class: 'check', title }, h('input', { type: 'checkbox', checked: on, onchange: (e) => set(e.target.checked) }), ` ${label}`);

    const periodOpts = [['auto', `Auto (${periodText(period)})`], ...PERIODS.map((p) => [p, periodText(p), p < min])];
    this.controls.replaceChildren(...[
      h('div', { class: 'mon-row' },
        presets,
        sel('Every', s.period, periodOpts, (v) => this.set({ period: v === 'auto' ? 'auto' : Number(v) })),
        sel('Show', s.stat, STATS, (v) => this.set({ stat: v })),
        toggle('Previous period', s.compare, (v) => this.set({ compare: v }), 'Draw the period just before this one as a dashed line, lined up with it'),
        toggle('Auto-refresh', s.live, (v) => this.set({ live: v }, false), 'Reload every minute (not for a custom range or zoom)'),
        h('div', { class: 'seg small', role: 'group', 'aria-label': 'Time zone' },
          [[false, 'Local'], [true, 'UTC']].map(([v, t]) => h('button', { type: 'button', class: `seg-b${s.utc === v ? ' on' : ''}`, onclick: () => this.set({ utc: v }, false) }, t))),
        h('div', { class: 'seg small', role: 'group', 'aria-label': 'Layout' },
          [[2, '▦ Grid'], [1, '▤ Wide']].map(([v, t]) => h('button', { type: 'button', class: `seg-b${s.cols === v ? ' on' : ''}`, onclick: () => this.set({ cols: v }, false) }, t))),
        h('button', { type: 'button', class: 'btn small', title: 'Reload the graphs from CloudWatch', onclick: () => this.fetch() }, 'Reload')),
      custom,
      h('div', { class: 'mon-row mon-pick' }, h('span', { class: 'muted small' }, 'Graphs:'),
        this.charts().map((c) => h('button', {
          type: 'button', class: `pick${s.charts.includes(c.key) ? ' on' : ''}`, 'aria-pressed': String(s.charts.includes(c.key)),
          onclick: () => {
            const on = s.charts.includes(c.key);
            this.set({ charts: on ? s.charts.filter((k) => k !== c.key) : [...s.charts, c.key] });
          },
        }, c.title)),
        h('button', { type: 'button', class: 'btn small ghost', onclick: () => this.set({ charts: this.charts().map((c) => c.key) }) }, 'All'),
        h('button', { type: 'button', class: 'btn small ghost', onclick: () => this.set({ charts: DEFAULT_CHARTS }) }, 'Default')),
    ].filter(Boolean));
  }

  renderStatus() {
    const { h } = D;
    const w = this.data ? { start: this.data.start, end: this.data.end } : this.window();
    const p = this.data?.period ?? this.period();
    this.status.replaceChildren(
      `${this.fmtTime(w.start)} – ${this.fmtTime(w.end)} · ${periodText(p)} ${(this.data?.stat || this.s.stat).toLowerCase()}`,
      this.s.custom ? h('span', null, ' · ', h('button', { type: 'button', class: 'linkish', onclick: () => this.zoomOut(), disabled: !this.zoomStack.length }, '← zoom out'),
        ' ', h('button', { type: 'button', class: 'linkish', onclick: () => { this.zoomStack = []; this.showCustom = false; this.set({ custom: null }); } }, 'reset')) : ' · drag across a graph to zoom in',
      this.s.compare && this.data && !this.prev ? ' · previous period is older than CloudWatch keeps' : '',
      this.loading ? h('span', { class: 'spin' }, ' · loading…') : this.fetchedAt ? ` · updated ${new Date(this.fetchedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}` : '',
      this.s.live && !this.s.custom ? ' · refreshing every minute' : '',
    );
  }

  // ------------------------------------------------------------ charts

  renderGrid() {
    const { h } = D;
    this.grid.className = `mon-grid cols-${this.s.cols}`;
    this.cards.clear();
    const shown = this.shown();
    if (this.error) {
      this.grid.replaceChildren(h('div', { class: 'alert soft' }, this.error,
        /AccessDenied|not authorized/i.test(this.error) ? h('div', { class: 'small' }, 'The AWS key needs cloudwatch:GetMetricData (see iam-policy.json).') : null));
      return;
    }
    if (!shown.length) {
      this.grid.replaceChildren(h('p', { class: 'muted pad' }, 'Pick a graph above.'));
      return;
    }
    if (!this.data) {
      this.grid.replaceChildren(h('p', { class: 'muted pad' }, 'Loading graphs…'));
      return;
    }
    this.grid.replaceChildren(...shown.map((c) => this.card(c)));
    this.drawAll();
  }

  seriesOf(c) {
    const span = this.data.end - this.data.start;
    return c.metrics.map(([m, label], i) => ({
      metric: m, label, cls: `s${i + 1}`,
      pts: this.data.series[m] || [],
      prev: this.prev ? (this.prev.series[m] || []).map(([t, v]) => [t + span, v]) : null,
    }));
  }

  card(c) {
    const { h } = D;
    const series = this.seriesOf(c);
    const sums = series.map((s) => summarize(s.pts));
    const prevSums = series.map((s) => (s.prev ? summarize(s.prev) : null));
    const unit = c.unit;
    const ref = c.ref ? c.ref(this.db) : null;
    const legend = series.length > 1 || this.prev ? h('div', { class: 'legend' },
      series.map((s) => h('span', { class: 'lg' }, h('i', { class: `key ${s.cls}` }), s.label)),
      this.prev ? h('span', { class: 'lg' }, h('i', { class: 'key dash' }), 'previous period') : null) : null;
    const stats = h('div', { class: 'mstat' }, series.map((s, i) => {
      const sm = sums[i];
      if (!sm) return null;
      const ps = prevSums[i];
      const delta = ps && ps.avg ? (sm.avg - ps.avg) / Math.abs(ps.avg) : null;
      return h('div', { class: 'mstat-row' },
        series.length > 1 ? h('span', { class: 'muted' }, `${s.label} `) : null,
        h('b', { title: `Latest, at ${this.fmtTime(sm.lastT)}` }, fmtValue(unit, sm.last)),
        h('span', { class: 'muted small' }, ` · min ${fmtValue(unit, sm.min)} · avg ${fmtValue(unit, sm.avg)} · max ${fmtValue(unit, sm.max)}`),
        delta !== null && Number.isFinite(delta) ? h('span', { class: 'muted small', title: 'Average compared with the previous period' }, ` · ${delta >= 0 ? '+' : '−'}${Math.abs(delta * 100).toFixed(0)}% vs before`) : null);
    }));
    const plot = h('div', { class: 'mplot' });
    const tip = h('div', { class: 'mtip', hidden: true, role: 'tooltip' });
    plot.append(tip);
    const showTable = this.tables.has(c.key);
    const card = h('div', { class: 'mcard' },
      h('div', { class: 'mhead' },
        h('div', { class: 'mtitle' }, h('h3', null, c.title, ref ? h('span', { class: 'muted ref-note' }, ` · ${ref.label}`) : null), legend),
        h('div', { class: 'mbtns' },
          h('button', { type: 'button', class: 'btn small ghost', 'aria-pressed': String(showTable), onclick: () => { if (showTable) this.tables.delete(c.key); else this.tables.add(c.key); this.renderGrid(); } }, showTable ? 'Graph' : 'Table'),
          h('button', { type: 'button', class: 'btn small ghost', title: 'Download as CSV', onclick: () => this.csv(c) }, 'CSV'))),
      stats,
      showTable ? this.table(c, series) : plot);
    if (!showTable) this.cards.set(c.key, { c, series, plot, tip, ref });
    return card;
  }

  table(c, series) {
    const { h } = D;
    const times = [...new Set(series.flatMap((s) => s.pts.map(([t]) => t)))].sort((a, b) => b - a);
    const look = series.map((s) => new Map(s.pts));
    const prevLook = series.map((s) => (s.prev ? new Map(s.prev) : null));
    return h('div', { class: 'mtable' }, times.length ? h('table', { class: 'list' },
      h('thead', null, h('tr', null, h('th', null, `Time${this.s.utc ? ' (UTC)' : ''}`), series.map((s, i) => [h('th', { class: 'num' }, s.label), prevLook[i] ? h('th', { class: 'num' }, `${s.label}, before`) : null]))),
      h('tbody', null, times.map((t) => h('tr', null, h('td', { class: 'nowrap' }, this.fmtTime(t)),
        series.map((s, i) => [h('td', { class: 'num' }, fmtValue(c.unit, look[i].get(t))), prevLook[i] ? h('td', { class: 'num' }, fmtValue(c.unit, prevLook[i].get(t))) : null])))))
      : h('p', { class: 'muted pad' }, 'No data in this range.'));
  }

  csv(c) {
    const series = this.seriesOf(c);
    const times = [...new Set(series.flatMap((s) => s.pts.map(([t]) => t)))].sort((a, b) => a - b);
    const look = series.map((s) => new Map(s.pts));
    const prev = series.map((s) => (s.prev ? new Map(s.prev) : null));
    const head = ['time_utc', ...series.flatMap((s, i) => [s.metric, prev[i] ? `${s.metric}_previous_period` : null]).filter(Boolean)];
    const rows = times.map((t) => [new Date(t * 1000).toISOString(), ...series.flatMap((s, i) => [look[i].get(t) ?? '', prev[i] ? prev[i].get(t) ?? '' : null]).filter((x) => x !== null)]);
    const text = [head, ...rows].map((r) => r.join(',')).join('\n') + '\n';
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([text], { type: 'text/csv' }));
    a.download = `${this.db.id}-${c.key}-${new Date(this.data.start * 1000).toISOString().slice(0, 16).replace(':', '')}.csv`;
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  }

  drawAll() {
    if (!this.data) return;
    for (const card of this.cards.values()) this.draw(card);
  }

  draw(card) {
    const { c, series, plot, tip, ref } = card;
    const W = Math.max(280, plot.clientWidth || 560);
    const H = this.s.cols === 1 ? 260 : 200;
    const { start, end, period } = this.data;
    const X0 = PAD.l, X1 = W - PAD.r, Y0 = PAD.t, Y1 = H - PAD.b;

    let hi = 0;
    for (const s of series) for (const [, v] of [...s.pts, ...(s.prev || [])]) if (v > hi) hi = v;
    const useRef = ref && hi >= ref.value * 0.25;
    if (useRef) hi = Math.max(hi, ref.value);
    if (c.max && hi > c.max * 0.5) hi = c.max;
    if (hi === 0) hi = c.unit === 'percent' ? 100 : 1;
    const ticks = niceTicks(0, hi, this.s.cols === 1 ? 5 : 4, c.unit);
    const top = ticks[ticks.length - 1];
    const sx = (t) => X0 + ((t - start) / (end - start)) * (X1 - X0);
    const sy = (v) => Y1 - (v / top) * (Y1 - Y0);
    const tx = (x) => start + ((x - X0) / (X1 - X0)) * (end - start);

    const g = svg('svg', { width: W, height: H, viewBox: `0 0 ${W} ${H}`, class: 'chart', role: 'img', tabindex: '0',
      'aria-label': `${c.title}, ${this.fmtTime(start)} to ${this.fmtTime(end)}. Use the Table button for the values.` });

    // Grid and axes: hairlines, recessive.
    for (const t of ticks) {
      g.append(svg('line', { x1: X0, x2: X1, y1: sy(t), y2: sy(t), class: t === 0 ? 'axis' : 'grid' }));
      g.append(svg('text', { x: X0 - 8, y: sy(t) + 4, class: 'tick', 'text-anchor': 'end' }, fmtValue(c.unit, t, true)));
    }
    for (const t of this.timeTicks(start, end, X1 - X0)) {
      g.append(svg('line', { x1: sx(t.t), x2: sx(t.t), y1: Y1, y2: Y1 + 4, class: 'axis' }));
      g.append(svg('text', { x: sx(t.t), y: H - 6, class: `tick${t.strong ? ' strong' : ''}`, 'text-anchor': 'middle' }, t.label));
    }
    if (useRef) {
      g.append(svg('line', { x1: X0, x2: X1, y1: sy(ref.value), y2: sy(ref.value), class: 'refline' }));
      g.append(svg('text', { x: X1 - 4, y: sy(ref.value) - 4, class: 'tick', 'text-anchor': 'end' }, ref.label));
    }

    // Lines: a gap in the data is a gap in the line.
    const path = (pts) => {
      let d = '';
      let last = null;
      const dots = [];
      pts.forEach(([t, v], i) => {
        const brk = last === null || t - last > period * 2.5;
        d += `${brk ? 'M' : 'L'}${sx(t).toFixed(1)},${sy(v).toFixed(1)}`;
        const next = pts[i + 1];
        if (brk && (!next || next[0] - t > period * 2.5)) dots.push([t, v]);
        last = t;
      });
      return { d, dots };
    };
    let any = false;
    for (const s of series) {
      if (s.prev?.length) {
        const p = path(s.prev);
        g.append(svg('path', { d: p.d, class: `line prev ${s.cls}` }));
      }
    }
    for (const s of series) {
      if (!s.pts.length) continue;
      any = true;
      const p = path(s.pts);
      g.append(svg('path', { d: p.d, class: `line ${s.cls}` }));
      for (const [t, v] of p.dots) g.append(svg('circle', { cx: sx(t), cy: sy(v), r: 2.5, class: `dot ${s.cls}` }));
    }
    if (!any) g.append(svg('text', { x: (X0 + X1) / 2, y: (Y0 + Y1) / 2, class: 'empty', 'text-anchor': 'middle' }, 'No data in this range'));

    // Hover layer, zoom selection, and the crosshair.
    const sel = svg('rect', { y: Y0, height: Y1 - Y0, class: 'zoomsel', visibility: 'hidden' });
    const cross = svg('g', { class: 'cross', visibility: 'hidden' });
    const hit = svg('rect', { x: X0, y: 0, width: X1 - X0, height: H, class: 'hit' });
    g.append(sel, cross, hit);

    let drag = null;
    const xOf = (e) => {
      const r = g.getBoundingClientRect();
      return Math.max(X0, Math.min(X1, e.clientX - r.left));
    };
    hit.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      drag = { x0: xOf(e) };
      hit.setPointerCapture(e.pointerId);
    });
    hit.addEventListener('pointermove', (e) => {
      const x = xOf(e);
      if (drag) {
        const a = Math.min(drag.x0, x);
        sel.setAttribute('x', a);
        sel.setAttribute('width', Math.abs(x - drag.x0));
        sel.setAttribute('visibility', Math.abs(x - drag.x0) > 3 ? 'visible' : 'hidden');
      }
      this.setHover(tx(x));
    });
    hit.addEventListener('pointerup', (e) => {
      if (!drag) return;
      const x = xOf(e);
      const d0 = drag.x0;
      drag = null;
      sel.setAttribute('visibility', 'hidden');
      if (Math.abs(x - d0) > 8) this.zoomTo(tx(Math.min(d0, x)), tx(Math.max(d0, x)));
    });
    hit.addEventListener('pointerleave', () => { if (!drag) this.setHover(null); });
    hit.addEventListener('dblclick', () => this.zoomOut());
    g.addEventListener('keydown', (e) => {
      const step = period;
      if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
        e.preventDefault();
        const base = this.hoverT ?? end;
        this.setHover(Math.max(start, Math.min(end, base + (e.key === 'ArrowLeft' ? -step : step))));
      } else if (e.key === 'Escape') this.setHover(null);
    });
    g.addEventListener('blur', () => this.setHover(null));

    card.geo = { sx, sy, X0, X1, Y0, Y1, W, cross, tip };
    plot.querySelector('svg')?.remove();
    plot.prepend(g);
    this.drawHover(card);
  }

  timeTicks(start, end, width) {
    const steps = [300, 900, 1800, 3600, 3 * 3600, 6 * 3600, 12 * 3600, 86400, 2 * 86400, 7 * 86400, 14 * 86400, 30 * 86400];
    const want = Math.max(2, Math.floor(width / 95));
    const step = steps.find((s) => (end - start) / s <= want) || steps[steps.length - 1];
    // Ticks on round local (or UTC) times.
    const off = this.s.utc ? 0 : -new Date(start * 1000).getTimezoneOffset() * 60;
    const first = Math.ceil((start + off) / step) * step - off;
    const out = [];
    for (let t = first; t <= end; t += step) {
      const local = t + off;
      const midnight = local % 86400 === 0;
      out.push({ t, label: step >= 86400 || midnight ? this.fmtDay(t) : this.fmtTime(t, false), strong: midnight && step < 86400 });
    }
    return out;
  }

  setHover(t) {
    this.hoverT = t;
    for (const card of this.cards.values()) this.drawHover(card);
  }

  drawHover(card) {
    const geo = card.geo;
    if (!geo) return;
    const { cross, tip, sx, sy, Y0, Y1, W } = geo;
    const t = this.hoverT;
    if (t === null || !this.data) {
      cross.setAttribute('visibility', 'hidden');
      tip.hidden = true;
      return;
    }
    const near = (pts) => {
      if (!pts?.length) return null;
      let lo = 0, hi = pts.length - 1;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (pts[mid][0] < t) lo = mid + 1; else hi = mid;
      }
      const cand = [pts[lo], pts[lo - 1]].filter(Boolean);
      const best = cand.sort((a, b) => Math.abs(a[0] - t) - Math.abs(b[0] - t))[0];
      return Math.abs(best[0] - t) <= this.data.period * 1.5 ? best : null;
    };
    const rows = card.series.map((s) => ({ s, p: near(s.pts), q: near(s.prev) }));
    const at = rows.find((r) => r.p)?.p?.[0] ?? rows.find((r) => r.q)?.q?.[0];
    if (at === undefined) {
      cross.setAttribute('visibility', 'hidden');
      tip.hidden = true;
      return;
    }
    const x = sx(at);
    cross.replaceChildren(svg('line', { x1: x, x2: x, y1: Y0, y2: Y1, class: 'crossline' }),
      ...rows.filter((r) => r.p).map((r) => svg('circle', { cx: x, cy: sy(r.p[1]), r: 4, class: `marker ${r.s.cls}` })));
    cross.setAttribute('visibility', 'visible');

    const { h } = D;
    const span = this.data.end - this.data.start;
    tip.replaceChildren(
      h('div', { class: 'tip-time' }, this.fmtTime(at)),
      ...rows.map((r) => h('div', { class: 'tip-row' },
        h('i', { class: `key ${r.s.cls}` }), h('b', null, r.p ? fmtValue(card.c.unit, r.p[1]) : '—'), ' ', h('span', { class: 'muted' }, r.s.label),
        r.q ? h('div', { class: 'muted small tip-prev' }, `before: ${fmtValue(card.c.unit, r.q[1])} at ${this.fmtTime(r.q[0] - span)}`) : null)));
    tip.hidden = false;
    const tw = tip.offsetWidth || 160;
    tip.style.left = `${x + 14 + tw > W ? Math.max(0, x - 14 - tw) : x + 14}px`;
    tip.style.top = `${Y0 + 4}px`;
  }
}
