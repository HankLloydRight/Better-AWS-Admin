// What an EC2 instance or RDS database costs: a box with what it costs now
// (on demand, reserved, or part of each), on demand and 1- and 3-year
// reserved by the month and year, and a chart of every size in its family.
// List prices come from api.php?a=prices (the AWS Price List), compute only.
import { sizeUnits, splitType, coveringReservations, coveredShare, reservationUse, riCost, dbBilled } from './rdsmodel.js';

let D; // helpers from app.js: h, api, render

export function initCost(deps) {
  D = deps;
}

const SVG = 'http://www.w3.org/2000/svg';
const HOURS_MONTH = 730;
const HOURS_YEAR = 8760;
const PAY_ORDER = ['No Upfront', 'Partial Upfront', 'All Upfront'];

/** Platforms the price list has (EC2 PlatformDetails); others are priced as Linux. */
const EC2_OS = new Set(['Linux/UNIX', 'Red Hat Enterprise Linux', 'Red Hat Enterprise Linux with HA', 'SUSE Linux', 'Ubuntu Pro', 'Windows',
  'Windows with SQL Server Standard', 'Windows with SQL Server Enterprise', 'Windows with SQL Server Web',
  'Linux with SQL Server Standard', 'Linux with SQL Server Enterprise', 'Linux with SQL Server Web']);

// ---------------------------------------------------------------- no DOM

/** The prices query for an instance ('instance') or database ('db'). */
export function priceQuery(region, kind, it) {
  if (kind === 'db') {
    return { region, service: 'rds', family: splitType(it.class).family, engine: it.engine, license: it.license || '', multiAz: it.multiAz ? '1' : '0' };
  }
  const os = EC2_OS.has(it.platform) ? it.platform : 'Linux/UNIX';
  return { region, service: 'ec2', family: splitType(it.type).family, os };
}

/** Effective hourly price of a reservation offering: upfront spread over the term, plus the hourly fee. */
export const effHourly = (o) => o.upfront / (o.years * HOURS_YEAR) + o.hourly;

/** The reserved offering shown for a term: No Upfront if offered, else Partial, else All. */
export function pickReserved(size, years) {
  const opts = (size?.reserved || []).filter((o) => o.years === years);
  for (const p of PAY_ORDER) {
    const o = opts.find((x) => x.payment === p);
    if (o) return o;
  }
  return opts[0] || null;
}

/**
 * What it costs per hour right now: the covered share at the reservation's
 * effective rate (scaled by size when the reservation is size-flexible),
 * the rest at the on-demand price. {billed, share, hourly (null if the
 * on-demand price is needed but unknown)}.
 */
export function nowHourly(ix, kind, it, onDemand) {
  const billed = kind === 'db' ? dbBilled(it) : it.state === 'running';
  if (!billed) return { billed: false, share: 0, hourly: 0 };
  const share = coveredShare(ix, kind, it.id) ?? 0;
  const type = kind === 'db' ? it.class : it.type;
  const units = (sizeUnits(splitType(type).size) ?? 0) * (kind === 'db' && it.multiAz ? 2 : 1);
  let reserved = 0;
  for (const c of coveringReservations(ix, kind, it.id)) {
    const each = riCost(c.ri).effectiveHourly / (c.ri.count || 1);
    const riUnits = (sizeUnits(splitType(kind === 'db' ? c.ri.class : c.ri.type).size) ?? 0) * (kind === 'db' && c.ri.multiAz ? 2 : 1);
    const flex = reservationUse(ix, kind, c.ri.id)?.flex;
    reserved += flex && riUnits && units ? c.share * each * (units / riUnits) : c.share * each;
  }
  const rest = 1 - share;
  if (rest > 1e-6 && !(onDemand > 0)) return { billed: true, share, hourly: null };
  return { billed: true, share, hourly: reserved + (rest > 1e-6 ? rest * onDemand : 0) };
}

/** Sizes in price order, with hourly on-demand and effective reserved prices. */
export function familyRows(data) {
  return (data?.sizes || []).map((s) => {
    const r1 = pickReserved(s, 1);
    const r3 = pickReserved(s, 3);
    return { type: s.type, onDemand: s.onDemand, r1: r1 ? effHourly(r1) : null, r3: r3 ? effHourly(r3) : null, units: s.units ?? sizeUnits(splitType(s.type).size), ecu: s.ecu ?? null, vcpu: s.vcpu ?? null, memory: s.memory ?? null };
  }).sort((a, b) => a.onDemand - b.onDemand);
}

/** Chart units: hours in each, and how a value is written. */
export const PER = {
  hour: { hours: 1, label: 'hour', short: '/h', adj: 'Hourly' },
  month: { hours: HOURS_MONTH, label: 'month', short: '/mo', adj: 'Monthly' },
  year: { hours: HOURS_YEAR, label: 'year', short: '/yr', adj: 'Yearly' },
};

/** An hourly price to 4 decimals, as AWS lists them: $0.0960, $1.8016. */
export const hourMoney = (v) => (v === 0 ? '$0' : `${money(Math.trunc(v)).replace(/\.\d+$/, '')}.${v.toFixed(4).split('.')[1]}`);

/** "2 vCPU · 8 GiB", or what is known of it. */
export function specText(r) {
  return [r.vcpu ? `${r.vcpu} vCPU` : '', r.memory ? `${gibText(r.memory)} GiB` : '', r.units ? `${numText(r.units)} ${r.units === 1 ? 'unit' : 'units'}` : '',
    r.ecu ? `${numText(r.ecu)} ECU` : ''].filter(Boolean).join(' · ');
}
const numText = (n) => String(Number(n.toFixed(3)));
const gibText = (g) => (g >= 1000 ? g.toLocaleString('en-US') : String(Number(g.toFixed(3))));

/** An axis label: no trailing zeros ($0.05, $0.125, $1,000). */
export function tickMoney(v) {
  if (v > 0 && v < 100) return `$${String(Number(v.toFixed(4)))}`;
  return money(v);
}

// ---------------------------------------------------------------- loading

const cache = new Map(); // query string -> {data} | {error} | {loading}

function prices(q) {
  const key = new URLSearchParams(q).toString();
  let c = cache.get(key);
  if (!c) {
    c = { loading: true };
    cache.set(key, c);
    D.api('prices', { query: q }).then((data) => { cache.set(key, { data }); D.render(); }, (e) => { cache.set(key, { error: e.message }); D.render(); });
  }
  return c;
}

// ---------------------------------------------------------------- the box

/** $1,234 for large amounts, $12.34 under $100, $0.0960 for hourly prices under $1. */
export function money(v) {
  const d = v === 0 ? 0 : v < 1 && v > 0 ? 4 : v < 100 ? 2 : 0;
  const [int, frac] = Math.abs(v).toFixed(d).split('.');
  return `${v < 0 ? '-' : ''}$${int.replace(/\B(?=(\d{3})+(?!\d))/g, ',')}${frac ? `.${frac}` : ''}`;
}
const pct = (x) => `${Math.round(x * 100)}%`;

/** The cost box for the right of a detail page's header. */
export function costBox(region, kind, it) {
  const { h } = D;
  const q = priceQuery(region, kind, it);
  const c = prices(q);
  const type = kind === 'db' ? it.class : it.type;
  const size = c.data?.sizes.find((s) => s.type === type) || null;
  const ix = D.S.ix[region];
  const now = nowHourly(ix, kind, it, size?.onDemand);

  const row = (label, sub, hourly, cls) => h('tr', { class: cls || '' },
    h('th', { scope: 'row' }, label, sub ? h('div', { class: 'muted small' }, sub) : null),
    h('td', { class: 'num' }, hourly === null ? '—' : hourMoney(hourly)),
    h('td', { class: 'num' }, hourly === null ? '—' : money(hourly * HOURS_MONTH)),
    h('td', { class: 'num' }, hourly === null ? '—' : money(hourly * HOURS_YEAR)));

  const nowLabel = !now.billed ? 'Stopped' : now.share >= 0.999 ? 'Reserved' : now.share > 0 ? `${pct(now.share)} reserved` : 'On demand';
  const nowSub = !now.billed ? (kind === 'db' ? 'not billed for the instance; storage still is' : 'not billed; its disks still are')
    : now.share > 0 ? 'reservation’s effective rate' : null;
  const rows = [row(h('span', null, 'Now · ', h('b', null, nowLabel)), nowSub, now.hourly, 'now')];
  if (size) {
    rows.push(row('On demand', null, size.onDemand));
    for (const years of [1, 3]) {
      const o = pickReserved(size, years);
      if (!o) continue;
      const e = effHourly(o);
      rows.push(row(`${years}-yr reserved`, `${o.payment}${o.upfront ? ` · ${money(o.upfront)} upfront` : ''} · saves ${pct(1 - e / size.onDemand)}`, e));
    }
  }
  let note;
  if (c.error) {
    note = h('div', { class: 'alert soft small' }, 'Prices: ', c.error,
      /AccessDenied|not authorized/i.test(c.error) ? h('div', null, 'The AWS key needs pricing:GetProducts (see iam-policy.json).') : null);
  } else if (c.loading) {
    note = h('p', { class: 'muted small' }, 'Loading prices…');
  } else if (!size) {
    note = h('p', { class: 'muted small' }, `No list price for ${type} (${c.data.what}) in ${region}.`);
  }
  return h('div', { class: 'cost-box' },
    h('table', { class: 'cost-table' },
      h('thead', null, h('tr', null, h('th', null, 'Cost'), h('th', { class: 'num' }, 'Hour'), h('th', { class: 'num' }, 'Month'), h('th', { class: 'num' }, 'Year'))),
      h('tbody', null, rows)),
    note,
    h('p', { class: 'muted small cost-foot' }, `${c.data?.what || (kind === 'db' ? it.engine : q.os)} · ${region} · compute only, list prices, ${HOURS_MONTH} h a month`,
      kind === 'instance' && it.platform && !EC2_OS.has(it.platform) ? ` (priced as Linux; platform is ${it.platform})` : ''));
}

// ---------------------------------------------------------------- the chart

const UNITS_HELP = 'Units are AWS\u2019s normalization factor (small = 1, large = 4, xlarge = 8 …): a reservation covers that many units of any size in the family.';

// Cost by size starts hidden; its button cycles Table -> Chart -> Hide.
// Kept while the page is open, not between visits.
export const VIEW_NEXT = { hidden: 'table', table: 'chart', chart: 'hidden' };
const VIEW_BUTTON = { hidden: 'Table', table: 'Chart', chart: 'Hide' };
let view = 'hidden';
const PER_KEY = 'sg-admin-cost-per';
let per = (() => { try { return PER[localStorage.getItem(PER_KEY)] ? localStorage.getItem(PER_KEY) : 'month'; } catch { return 'month'; } })();

function svg(tag, attrs, ...kids) {
  const el = document.createElementNS(SVG, tag);
  for (const [k, v] of Object.entries(attrs || {})) if (v !== null && v !== undefined && v !== false) el.setAttribute(k, v);
  for (const k of kids.flat(Infinity)) if (k) el.append(k instanceof Node ? k : document.createTextNode(String(k)));
  return el;
}

/** A horizontal bar from x0 to x1, rounded at its data end only. */
function bar(x0, x1, y, hgt, cls) {
  const r = Math.min(4, hgt / 2, Math.max(0, x1 - x0));
  return svg('path', { class: cls, d: `M${x0},${y}H${x1 - r}Q${x1},${y} ${x1},${y + r}V${y + hgt - r}Q${x1},${y + hgt} ${x1 - r},${y + hgt}H${x0}Z` });
}

function niceStep(max) {
  const raw = max / 5;
  const p = 10 ** Math.floor(Math.log10(raw));
  return [1, 2, 2.5, 5, 10].map((m) => m * p).find((s) => s >= raw);
}

/** The section with monthly cost of every size of the family, this one marked. */
export function costChart(region, kind, it) {
  const { h } = D;
  const q = priceQuery(region, kind, it);
  const c = prices(q);
  if (!c.data) return null; // the box says why
  const rows = familyRows(c.data);
  if (rows.length < 2) return null;
  const type = kind === 'db' ? it.class : it.type;
  const hasR1 = rows.some((r) => r.r1 !== null);

  const head = h('div', { class: 'sechead' },
    h('h2', null, 'Cost by size', h('span', { class: 'muted' }, ` · ${q.family} · ${c.data.what}`)),
    h('div', { class: 'cost-legend small' },
      view !== 'chart' ? null : h('span', null, h('i', { class: 'sw od' }), 'On demand'),
      view !== 'chart' || !hasR1 ? null : h('span', null, h('i', { class: 'sw r1' }), '1-yr reserved'),
      view !== 'chart' ? null : h('div', { class: 'seg small', role: 'group', 'aria-label': 'Cost per' }, Object.entries(PER).map(([k, u]) => h('button', {
        type: 'button', class: `seg-b${per === k ? ' on' : ''}`, 'aria-pressed': String(per === k),
        onclick: () => { per = k; try { localStorage.setItem(PER_KEY, k); } catch { /* private mode */ } D.render(); },
      }, `Per ${u.label}`))),
      h('button', { type: 'button', class: 'btn small', 'aria-expanded': String(view !== 'hidden'), title: `Show ${VIEW_NEXT[view] === 'hidden' ? 'nothing' : `the ${VIEW_NEXT[view]}`}`, onclick: () => { view = VIEW_NEXT[view]; D.render(); } }, VIEW_BUTTON[view])));

  if (view === 'hidden') {
    return h('section', { class: 'cost-chart' }, head);
  }

  if (view === 'table') {
    const hasEcu = rows.some((r) => r.ecu);
    return h('section', { class: 'cost-chart' }, head,
      h('table', { class: 'list cost-list' },
        h('thead', null,
          h('tr', null, h('th', { rowspan: 2 }, 'Size'), h('th', { rowspan: 2, class: 'num' }, 'vCPU'), h('th', { rowspan: 2, class: 'num' }, 'Memory'),
            h('th', { rowspan: 2, class: 'num', title: UNITS_HELP }, 'Units'), hasEcu ? h('th', { rowspan: 2, class: 'num', title: 'EC2 Compute Units: AWS\u2019s old relative CPU rating; not given for current generations' }, 'ECU') : null,
            h('th', { class: 'num grp', colspan: 3 }, 'On demand'), h('th', { class: 'num grp', colspan: 2 }, '1-yr reserved'), h('th', { class: 'num grp', colspan: 2 }, '3-yr reserved')),
          h('tr', null, ['hour', 'month', 'year', 'hour', 'month', 'hour', 'month'].map((u) => h('th', { class: 'num' }, `per ${u}`)))),
        h('tbody', null, rows.map((r) => {
          const cell = (v, k) => h('td', { class: 'num' }, v === null ? '—' : k === 'hour' ? hourMoney(v) : money(v * PER[k].hours));
          return h('tr', { class: r.type === type ? 'current' : '' },
            h('td', null, r.type, r.type === type ? h('span', { class: 'muted' }, ' (this one)') : null),
            h('td', { class: 'num' }, r.vcpu ?? '—'), h('td', { class: 'num' }, r.memory ? `${gibText(r.memory)} GiB` : '—'),
            h('td', { class: 'num' }, r.units ? numText(r.units) : '—'), hasEcu ? h('td', { class: 'num' }, r.ecu ? numText(r.ecu) : '—') : null,
            cell(r.onDemand, 'hour'), cell(r.onDemand, 'month'), cell(r.onDemand, 'year'),
            cell(r.r1, 'hour'), cell(r.r1, 'month'), cell(r.r3, 'hour'), cell(r.r3, 'month'));
        }))),
      h('p', { class: 'muted small' }, 'Reserved prices are effective rates: the upfront payment spread over the term, plus the hourly fee. ', UNITS_HELP,
        hasEcu ? ' ECU is AWS\u2019s older relative CPU rating.' : ''));
  }

  const u = PER[per];
  const val = (v) => v * u.hours;
  const fmt = (v) => (per === 'hour' ? hourMoney(v) : money(v));
  const W = 640, L = 118, R = 96, top = 6, rowH = hasR1 ? 30 : 22, barH = 10, gap = 2;
  const H = top + rows.length * rowH + 22;
  const max = Math.max(...rows.map((r) => val(r.onDemand)));
  const step = niceStep(max);
  const axisMax = Math.ceil(max / step) * step;
  const x = (v) => L + (v / axisMax) * (W - L - R);
  const ticks = [];
  for (let i = 0; i * step <= axisMax * (1 + 1e-9); i++) ticks.push(i * step);

  const g = svg('svg', { viewBox: `0 0 ${W} ${H}`, class: 'cost-svg', role: 'img', 'aria-label': `${u.adj} cost of each ${q.family} size; ${type} is this one` },
    ticks.map((v) => [
      svg('line', { class: v === 0 ? 'axis' : 'grid', x1: x(v), x2: x(v), y1: top - 4, y2: H - 18 }),
      svg('text', { class: 'tick', x: x(v), y: H - 4, 'text-anchor': 'middle' }, tickMoney(v)),
    ]),
    rows.map((r, i) => {
      const y = top + i * rowH;
      const mine = r.type === type;
      const by = y + (rowH - (hasR1 ? barH * 2 + gap : barH)) / 2;
      const all = (v) => `${hourMoney(v)}/h · ${money(v * HOURS_MONTH)}/mo · ${money(v * HOURS_YEAR)}/yr`;
      const tip = `${r.type}${specText(r) ? ` (${specText(r)})` : ''}\nOn demand: ${all(r.onDemand)}${r.r1 !== null ? `\n1-yr reserved: ${all(r.r1)}` : ''}${r.r3 !== null ? `\n3-yr reserved: ${all(r.r3)}` : ''}`;
      return svg('g', { class: `cost-row${mine ? ' current' : ''}` },
        svg('title', null, tip),
        svg('rect', { class: 'hit', x: 0, y, width: W, height: rowH }),
        svg('text', { class: 'lbl', x: L - 8, y: y + rowH / 2, 'text-anchor': 'end', 'dominant-baseline': 'central' }, splitType(r.type).size, mine ? ' ◂' : ''),
        bar(L, x(val(r.onDemand)), by, barH, 'od'),
        r.r1 !== null ? bar(L, x(val(r.r1)), by + barH + gap, barH, 'r1') : null,
        mine ? svg('text', { class: 'val', x: x(val(r.onDemand)) + 6, y: by + barH / 2, 'dominant-baseline': 'central' }, `${fmt(val(r.onDemand))}${u.short}`) : null,
        mine && r.r1 !== null ? svg('text', { class: 'val', x: x(val(r.r1)) + 6, y: by + barH + gap + barH / 2, 'dominant-baseline': 'central' }, `${fmt(val(r.r1))}${u.short}`) : null);
    }));

  return h('section', { class: 'cost-chart' }, head,
    h('div', { class: 'cost-plot' }, g),
    h('p', { class: 'muted small' }, `${u.adj} list price of each ${q.family} size in ${region}${per === 'month' ? ` (${HOURS_MONTH} h)` : ''}, cheapest first; ◂ marks ${type}. `,
      hasR1 ? '1-yr reserved uses No Upfront where offered (else Partial), upfront spread over the term. ' : '',
      'Hover a row for the numbers. Changing size is ', h('b', null, 'in the AWS console'), '.'));
}
