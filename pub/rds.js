// RDS pages: databases (with monitoring graphs), parameter groups, option
// groups, and reserved instances for both RDS and EC2 (what each reservation
// covers right now, what it costs, when it ends). Read-only: changes to RDS
// are "Open in AWS" links.
import {
  rdsSearchText, rdsConsoleUrl, coveringReservations, coveredShare, reservationUse, riCost, riEnd, daysLeft, termText,
  dbBilled, day,
} from './rdsmodel.js';
import { chip, stateBadge, tree, N } from './ec2.js';
import { monitorPanel } from './charts.js';
import { costBox, costChart } from './cost.js';

let D; // h, api, S, render, regionName, shownRegions, regionErrors, groupName, inboundSection

export function initRds(deps) {
  D = deps;
}

/** List routes of the RDS pages (and EC2 reservations). */
export const RDS_ROUTES = { databases: 'db', 'db-reserved': 'dbri', 'param-groups': 'dbpg', 'option-groups': 'dbog', reserved: 'ri' };

export const rdsLink = (region, kind, id) => ({
  db: `#/r/${region}/db/${encodeURIComponent(id)}`,
  dbpg: `#/pg/${region}/${encodeURIComponent(id)}`,
  dbog: `#/og/${region}/${encodeURIComponent(id)}`,
  dbri: '#/db-reserved',
  ri: '#/reserved',
}[kind]);

const ICON = { db: '🛢', dbpg: '⚙', dbog: '🧩', dbri: '🎟', ri: '🎟' };
const LABEL = { db: 'Database', dbpg: 'Parameter group', dbog: 'Option group', dbri: 'RDS reservation', ri: 'EC2 reservation' };
const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
const when = (iso) => (iso ? new Date(iso).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' }) : '');
const money = (v, cur = 'USD') => (cur === 'USD' ? `$${v.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}` : `${v.toFixed(2)} ${cur}`);
const muted = (t) => D.h('span', { class: 'muted' }, t);
const pct = (x) => `${Math.round(x * 100)}%`;

/** A link to an RDS thing by name. */
export function rdsChip(ix, kind, id, note) {
  const { h } = D;
  if (!id) return null;
  const known = kind === 'db' ? ix.rds.dbs.has(id) : kind === 'dbpg' ? ix.rds.paramGroups.has(id) : kind === 'dbog' ? ix.rds.optionGroups.has(id) : true;
  if (!known) return h('span', { class: 'tag unknown', title: note || 'not found' }, `${ICON[kind]} ${id}`);
  return h('a', { class: `tag ${kind}`, href: rdsLink(ix.region, kind, id), title: LABEL[kind] }, `${ICON[kind]} ${id}`, note ? muted(` ${note}`) : null);
}

function regionSections(render) {
  const { h, S } = D;
  const out = [D.regionErrors()];
  for (const region of D.shownRegions()) {
    const ix = S.ix[region];
    if (!ix) {
      if (S.loading.has(region)) out.push(h('section', null, h('h2', null, D.regionName(region)), muted('Loading…')));
      continue;
    }
    out.push(render(region, ix));
  }
  return out;
}

function failedCalls(ix, ops) {
  return ix.raw.warnings.filter((w) => ops.some((op) => w.startsWith(`${op} failed`))).map((w) => D.h('div', { class: 'alert soft' }, w,
    D.h('div', { class: 'small' }, 'The AWS key may need the new permissions in iam-policy.json.')));
}

function sortable(kind, cols, items, ix) {
  const { h, S } = D;
  const sort = S.sort[kind] || { i: 0, dir: 1 };
  const key = cols[sort.i]?.sort || cols[0].sort;
  const rows = items.map((it) => [key(ix, it), it]).sort((a, b) => (a[0] > b[0] ? 1 : a[0] < b[0] ? -1 : 0) * sort.dir).map((x) => x[1]);
  return {
    rows,
    head: h('thead', null, h('tr', null, cols.map((c, i) => h('th', {
      class: `sortable${c.cls ? ` ${c.cls}` : ''}`, onclick: () => { S.sort[kind] = { i, dir: sort.i === i ? -sort.dir : 1 }; D.render(); },
    }, c.label, sort.i === i ? (sort.dir > 0 ? ' ▲' : ' ▼') : '')))),
  };
}

function rowLink(link) {
  return (e) => { if (!e.target.closest('a, button')) location.hash = link; };
}

function warnBadges(ix, kind, id) {
  const ws = ix.rdsWarnings.filter((w) => w.kind === kind && w.id === id && w.level !== 'info');
  return ws.length ? D.h('div', null, ws.map((w) => D.h('span', { class: `badge ${w.level === 'high' ? 'high' : 'medium'}`, title: w.text }, w.text.replace(/ \(.*/, '').replace(/;.*/, '')))) : null;
}

// ---------------------------------------------------------------- databases

function dbName(d) {
  return d.tags?.Name && d.tags.Name !== d.id ? d.tags.Name : '';
}

function coverCell(ix, kind, id, billed = true) {
  const { h } = D;
  if (!billed) return muted('stopped');
  const share = coveredShare(ix, kind, id);
  if (share === null) return muted('—');
  if (share >= 0.999) return h('span', { class: 'badge good', title: coveringReservations(ix, kind, id).map((c) => c.ri.id).join('\n') }, 'reserved');
  if (share > 0) return h('span', { class: 'badge busy', title: `${pct(share)} covered by a reservation` }, `${pct(share)} reserved`);
  return h('span', { class: 'badge off' }, 'on demand');
}

function dbColumns() {
  const { h } = D;
  const C = (label, cell, sort, cls) => ({ label, cell, sort, cls });
  return [
    C('Database', (ix, d) => [h('a', { href: rdsLink(ix.region, 'db', d.id), class: 'name' }, d.id), dbName(d) ? muted(` ${dbName(d)}`) : null,
      h('div', { class: 'id' }, [d.host, d.port].filter(Boolean).join(':') || ''), warnBadges(ix, 'db', d.id)], (ix, d) => d.id.toLowerCase()),
    C('Engine', (ix, d) => [d.engine, muted(` ${d.version || ''}`)], (ix, d) => `${d.engine} ${d.version}`),
    C('Class', (ix, d) => h('span', { class: 'mono small' }, d.class, d.pending?.class ? muted(` → ${d.pending.class}`) : null), (ix, d) => d.class),
    C('Status', (ix, d) => stateBadge(d.status), (ix, d) => d.status),
    C('Storage', (ix, d) => h('span', { class: 'nowrap' }, `${d.storage} GiB ${d.storageType}`, d.maxStorage ? muted(` ↑${d.maxStorage}`) : null), (ix, d) => d.storage, 'num'),
    C('Multi-AZ', (ix, d) => (d.multiAz ? 'yes' : muted('no')), (ix, d) => d.multiAz),
    C('Security groups', (ix, d) => h('div', { class: 'chips' }, d.groups.map((g) => chip(ix, 'group', g))), (ix, d) => d.groups.map((g) => D.groupName(ix.groups.get(g))).join()),
    C('Billing', (ix, d) => coverCell(ix, 'db', d.id, dbBilled(d)), (ix, d) => coveredShare(ix, 'db', d.id) ?? -1),
  ];
}

export function viewDbList() {
  const { h, S } = D;
  const q = S.q.trim().toLowerCase();
  const cols = dbColumns();
  return [regionSections((region, ix) => {
    const items = ix.raw.dbs.filter((d) => !q || rdsSearchText(ix, 'db', d).includes(q));
    const { rows, head } = sortable('db', cols, items, ix);
    return h('section', null,
      h('h2', null, D.regionName(region), muted(` ${region} · ${items.length}`)),
      failedCalls(ix, ['DescribeDBInstances']),
      items.length ? h('table', { class: 'list' }, head, h('tbody', null, rows.map((d) => h('tr', { class: 'row', onclick: rowLink(rdsLink(region, 'db', d.id)) },
        cols.map((c) => h('td', { class: c.cls || '' }, c.cell(ix, d))))))) : h('p', { class: 'muted pad' }, q ? 'Nothing matches.' : 'No databases here.'));
  })];
}

function dbFacts(ix, d) {
  const vpc = d.vpcId && ix.vpcs.get(d.vpcId);
  const yes = (b) => (b ? 'yes' : 'no');
  return [
    ['Engine', `${d.engine} ${d.version}${d.pending?.version ? ` (→ ${d.pending.version} at next maintenance)` : ''}`],
    ['Class', `${d.class}${d.pending?.class ? ` (→ ${d.pending.class} at next maintenance)` : ''}`],
    ['Status', d.status],
    ['Endpoint', d.host && `${d.host}:${d.port}`],
    ['Database name', d.dbName],
    ['Storage', `${d.storage} GiB ${d.storageType}${d.iops ? ` · ${d.iops} IOPS` : ''}${d.throughput ? ` · ${d.throughput} MB/s` : ''}${d.maxStorage ? ` · grows to ${d.maxStorage} GiB` : ''}`],
    ['Encrypted', yes(d.encrypted)],
    ['Multi-AZ', d.multiAz ? `yes (${d.az}${d.secondaryAz ? `, standby ${d.secondaryAz}` : ''})` : `no (${d.az || '—'})`],
    ['VPC', vpc ? `${vpc.name || (vpc.isDefault ? 'default VPC' : vpc.id)} · ${vpc.cidrs.join(', ')}` : d.vpcId],
    ['Publicly accessible', yes(d.public)],
    ['Backups', d.backupRetention ? `${plural(d.backupRetention, 'day')} · window ${d.backupWindow || '—'} UTC` : 'off'],
    ['Restorable to', when(d.latestRestorable)],
    ['Maintenance window', d.maintenanceWindow && `${d.maintenanceWindow} UTC`],
    ['Minor upgrades', d.autoMinorUpgrade ? 'automatic' : 'manual'],
    ['Deletion protection', yes(d.deletionProtection)],
    ['Certificate', d.caCert && `${d.caCert}${d.caValidTill ? ` · valid until ${day(d.caValidTill)}` : ''}`],
    ['IAM sign-in', d.iamAuth ? 'on' : ''],
    ['Performance Insights', d.performanceInsights ? 'on' : 'off'],
    ['Enhanced monitoring', d.monitoringInterval ? `every ${d.monitoringInterval} s` : 'off'],
    ['Logs to CloudWatch', (d.logExports || []).join(', ')],
    ['Licence', d.license],
    ['Created', when(d.created)],
  ];
}

function dbTree(ix, d) {
  const { h } = D;
  const subnetName = (id) => {
    const s = ix.ec2?.subnets.get(id);
    return s ? `${s.name || s.id} ${s.cidr}${s.az ? ` (${s.az})` : ''}` : id;
  };
  const covers = coveringReservations(ix, 'db', d.id);
  const share = coveredShare(ix, 'db', d.id);
  return N([h('b', null, `🛢 ${d.id}`), muted(` (${[d.engine, d.class, d.status].join(' · ')})`)], [
    N(['Security groups ', d.groups.length ? d.groups.map((g) => chip(ix, 'group', g)) : muted('none')]),
    N(['Parameter group'], d.paramGroups.map((p) => N([rdsChip(ix, 'dbpg', p.name), p.status === 'in-sync' ? muted(' in sync') : h('span', { class: 'warn-text' }, ` ${p.status}`)]))),
    d.optionGroups.length ? N(['Option group'], d.optionGroups.map((o) => N([rdsChip(ix, 'dbog', o.name), muted(` ${o.status}`)]))) : null,
    N(['Subnet group ', h('code', null, d.subnetGroup || '—')], (d.subnets || []).map((s) => N(muted(subnetName(s))))),
    d.replicaOf ? N(['Read replica of ', ix.rds.dbs.has(d.replicaOf) ? rdsChip(ix, 'db', d.replicaOf) : h('code', null, d.replicaOf)]) : null,
    d.replicas.length ? N(['Read replicas'], d.replicas.map((r) => N(ix.rds.dbs.has(r) ? rdsChip(ix, 'db', r) : h('code', null, r)))) : null,
    !dbBilled(d) ? N(muted('Stopped: not billed for the instance (storage still is)'))
      : covers.length ? N([`Reserved${share < 0.999 ? ` (${pct(share)} of it)` : ''}`], covers.map((c) => N([h('a', { class: 'tag dbri', href: '#/db-reserved' }, `🎟 ${c.ri.count} × ${c.ri.class} ${c.ri.product}${c.ri.multiAz ? ' Multi-AZ' : ''}`), muted(` ends ${day(riEnd(c.ri))}`)])))
        : N(h('span', { class: 'muted' }, 'On demand (no reservation covers it)')),
  ]);
}

export function viewDb(region, id) {
  const { h, S } = D;
  const ix = S.ix[region];
  const back = h('a', { href: '#/databases' }, 'Databases');
  if (!ix) return S.loading.has(region) ? muted('Loading…') : [D.regionErrors(), h('p', { class: 'pad' }, 'Region not loaded.')];
  const d = ix.rds.dbs.get(id);
  if (!d) return [h('div', { class: 'crumbs' }, back, ' / ', D.regionName(region)), h('p', { class: 'pad' }, `Database ${id} is not in ${D.regionName(region)}, or this account cannot see it.`)];
  const res = ix.resources.find((r) => r.kind === 'db' && r.id === id);
  const ws = ix.rdsWarnings.filter((w) => w.kind === 'db' && w.id === id);
  const otherTags = Object.entries(d.tags || {}).filter(([k]) => k !== 'Name');
  return [
    h('div', { class: 'crumbs' }, back, ' / ', D.regionName(region)),
    h('div', { class: 'head' },
      h('div', null,
        h('h1', null, '🛢 ', d.id, stateBadge(d.status)),
        h('div', { class: 'id' }, dbName(d) ? `${dbName(d)} · ` : '', `${d.engine} ${d.version} · ${d.class}${d.multiAz ? ' · Multi-AZ' : ''}`)),
      h('div', { class: 'head-side' },
        h('div', { class: 'head-actions' },
          h('a', { class: 'btn', href: rdsConsoleUrl(region, 'db', d.id), target: '_blank', rel: 'noopener noreferrer', title: 'Opens the AWS console in a new tab' }, 'Open in AWS ↗')),
        costBox(region, 'db', d))),
    ws.map((w) => h('div', { class: `alert soft ${w.level}` }, w.text)),
    costChart(region, 'db', d),
    monitorPanel(region, d),
    h('section', null, h('h2', null, 'How it connects'), tree(dbTree(ix, d))),
    h('section', null, h('h2', null, 'Settings'), h('dl', { class: 'kv' }, dbFacts(ix, d).filter(([, v]) => v).map(([k, v]) => [h('dt', null, k), h('dd', null, v)]))),
    res ? D.inboundSection(region, ix, res) : null,
    otherTags.length ? h('section', null, h('h2', null, 'Tags'), h('dl', { class: 'kv' }, otherTags.map(([k, v]) => [h('dt', null, k), h('dd', null, v)]))) : null,
    h('p', { class: 'muted small console-note' }, 'Modify, reboot, snapshot, restore, stop and delete: ',
      h('a', { href: rdsConsoleUrl(region, 'db', d.id), target: '_blank', rel: 'noopener noreferrer' }, 'in the AWS console ↗'), '. This site does not change databases.'),
  ];
}

// ---------------------------------------------------------------- parameter groups

export function viewParamGroups() {
  const { h, S } = D;
  const q = S.q.trim().toLowerCase();
  const C = (label, cell, sort, cls) => ({ label, cell, sort, cls });
  const cols = [
    C('Parameter group', (ix, p) => [h('a', { href: rdsLink(ix.region, 'dbpg', p.id), class: 'name' }, p.id), p.id.startsWith('default.') ? muted(' AWS default') : null], (ix, p) => p.id.toLowerCase()),
    C('Family', (ix, p) => h('span', { class: 'mono small' }, p.family), (ix, p) => p.family),
    C('Description', (ix, p) => h('span', { class: 'small' }, p.description), (ix, p) => p.description),
    C('Used by', (ix, p) => {
      const l = ix.rds.dbsByParam.get(p.id) || [];
      return l.length ? h('div', { class: 'chips' }, l.map((d) => rdsChip(ix, 'db', d.id))) : h('span', { class: p.id.startsWith('default.') ? 'muted' : 'warn-text' }, 'nothing');
    }, (ix, p) => (ix.rds.dbsByParam.get(p.id) || []).length),
  ];
  return [regionSections((region, ix) => {
    const items = ix.raw.dbParamGroups.filter((p) => !q || rdsSearchText(ix, 'dbpg', p).includes(q));
    const { rows, head } = sortable('dbpg', cols, items, ix);
    return h('section', null,
      h('h2', null, D.regionName(region), muted(` ${region} · ${items.length}`)),
      failedCalls(ix, ['DescribeDBParameterGroups']),
      items.length ? h('table', { class: 'list' }, head, h('tbody', null, rows.map((p) => h('tr', { class: 'row', onclick: rowLink(rdsLink(region, 'dbpg', p.id)) },
        cols.map((c) => h('td', { class: c.cls || '' }, c.cell(ix, p))))))) : h('p', { class: 'muted pad' }, q ? 'Nothing matches.' : 'No parameter groups here.'));
  })];
}

const paramCache = new Map(); // region|group -> {data} | {error} | {loading}
const paramView = { mode: 'changed', q: '' };

export function viewParamGroup(region, name) {
  const { h, S } = D;
  const ix = S.ix[region];
  const back = h('a', { href: '#/param-groups' }, 'Parameter groups');
  if (!ix) return S.loading.has(region) ? muted('Loading…') : D.regionErrors();
  const p = ix.rds.paramGroups.get(name);
  if (!p) return [h('div', { class: 'crumbs' }, back, ' / ', D.regionName(region)), h('p', { class: 'pad' }, `Parameter group ${name} is not in ${D.regionName(region)}.`)];
  const key = `${region}|${name}`;
  const c = paramCache.get(key);
  if (!c) {
    paramCache.set(key, { loading: true });
    D.api('rds-params', { query: { region, group: name, defaults: '1' } })
      .then((data) => { paramCache.set(key, { data }); D.render(); }, (e) => { paramCache.set(key, { error: e.message }); D.render(); });
  }
  const users = ix.rds.dbsByParam.get(name) || [];
  const tableBox = h('div');
  const draw = () => tableBox.replaceChildren(...[paramTable(c?.data)].filter(Boolean));
  if (c?.data) draw();
  return [
    h('div', { class: 'crumbs' }, back, ' / ', D.regionName(region)),
    h('div', { class: 'head' },
      h('div', null, h('h1', null, '⚙ ', p.id), h('div', { class: 'id' }, p.family), p.description ? h('p', { class: 'desc' }, p.description) : null),
      h('div', { class: 'head-actions' },
        h('button', { type: 'button', class: 'btn', onclick: () => { paramCache.delete(key); D.render(); } }, 'Reload'),
        h('a', { class: 'btn', href: rdsConsoleUrl(region, 'dbpg', p.id), target: '_blank', rel: 'noopener noreferrer' }, 'Open in AWS ↗'))),
    ix.rdsWarnings.filter((w) => w.kind === 'dbpg' && w.id === name).map((w) => h('div', { class: `alert soft ${w.level}` }, w.text)),
    h('div', { class: 'facts' }, h('div', null, h('h3', null, 'Used by'),
      h('div', { class: 'chips' }, users.length ? users.map((d) => [rdsChip(ix, 'db', d.id), (() => {
        const st = d.paramGroups.find((x) => x.name === name)?.status;
        return st && st !== 'in-sync' ? h('span', { class: 'warn-text small' }, ` ${st} `) : null;
      })()]) : muted('no database')))),
    c?.error ? h('div', { class: 'alert soft' }, c.error, /AccessDenied|not authorized/i.test(c.error) ? h('div', { class: 'small' }, 'The AWS key needs rds:DescribeDBParameters (see iam-policy.json).') : null)
      : c?.data ? [paramFilterBar(c.data, draw), tableBox] : muted('Loading parameters…'),
    h('p', { class: 'muted small console-note' }, 'Change parameter values ', h('a', { href: rdsConsoleUrl(region, 'dbpg', p.id), target: '_blank', rel: 'noopener noreferrer' }, 'in the AWS console ↗'),
      '. Values marked “static” take effect after the database reboots.'),
  ];
}

function paramFilterBar(data, draw) {
  const { h } = D;
  const changed = data.params.filter((x) => x.source === 'user').length;
  const seg = h('div', { class: 'seg', role: 'group', 'aria-label': 'Which parameters' },
    [['changed', `Changed here (${changed})`], ['all', `All (${data.params.length})`], ['modifiable', 'Modifiable']].map(([v, t]) => h('button', {
      type: 'button', class: `seg-b${paramView.mode === v ? ' on' : ''}`, 'aria-pressed': String(paramView.mode === v),
      onclick: (e) => {
        paramView.mode = v;
        for (const b of e.target.parentNode.children) b.classList.toggle('on', b === e.target);
        draw();
      },
    }, t)));
  return h('div', { class: 'listbar' }, seg,
    h('input', { type: 'search', class: 'filter', placeholder: 'Filter parameters…', value: paramView.q, 'aria-label': 'Filter parameters', oninput: (e) => { paramView.q = e.target.value; draw(); } }),
    data.defaultsError ? h('span', { class: 'muted small' }, `Engine defaults not shown: ${data.defaultsError}`) : null);
}

function paramTable(data) {
  const { h } = D;
  if (!data) return null;
  const q = paramView.q.trim().toLowerCase();
  let list = data.params;
  if (paramView.mode === 'changed') list = list.filter((x) => x.source === 'user');
  if (paramView.mode === 'modifiable') list = list.filter((x) => x.modifiable);
  if (q) list = list.filter((x) => `${x.name} ${x.value ?? ''} ${x.description}`.toLowerCase().includes(q));
  const defs = data.defaults;
  if (!list.length) return h('p', { class: 'muted pad' }, paramView.mode === 'changed' && !q ? 'Nothing is changed from the engine defaults in this group.' : 'Nothing matches.');
  return h('table', { class: 'list params' },
    h('thead', null, h('tr', null, h('th', null, 'Parameter'), h('th', null, 'Value'), defs ? h('th', null, 'Engine default') : null, h('th', null, 'Applies'), h('th', null, 'Allowed'))),
    h('tbody', null, list.map((x) => {
      const def = defs ? defs[x.name] : undefined;
      const differs = x.source === 'user' && def !== undefined && def !== x.value;
      return h('tr', { class: x.source === 'user' ? 'changed-row' : '' },
        h('td', null, h('span', { class: 'mono' }, x.name), x.source === 'user' ? h('span', { class: 'sugg' }, 'changed') : null,
          h('div', { class: 'muted small' }, x.description)),
        h('td', { class: 'mono small wrap' }, x.value ?? muted('(engine default)')),
        defs ? h('td', { class: `mono small wrap${differs ? ' was' : ''}` }, def ?? muted('—')) : null,
        h('td', { class: 'small nowrap' }, x.applyType, x.modifiable ? '' : muted(' · fixed')),
        h('td', { class: 'mono small wrap muted' }, x.allowed));
    })));
}

// ---------------------------------------------------------------- option groups

export function viewOptionGroups() {
  const { h, S } = D;
  const q = S.q.trim().toLowerCase();
  const C = (label, cell, sort, cls) => ({ label, cell, sort, cls });
  const cols = [
    C('Option group', (ix, o) => [h('a', { href: rdsLink(ix.region, 'dbog', o.id), class: 'name' }, o.id), o.id.startsWith('default:') ? muted(' AWS default') : null], (ix, o) => o.id.toLowerCase()),
    C('Engine', (ix, o) => `${o.engine} ${o.majorVersion}`, (ix, o) => `${o.engine} ${o.majorVersion}`),
    C('Options', (ix, o) => (o.options.length ? h('div', { class: 'chips' }, o.options.map((x) => h('span', { class: 'tag' }, x.name))) : muted('none')), (ix, o) => o.options.length),
    C('Used by', (ix, o) => {
      const l = ix.rds.dbsByOption.get(o.id) || [];
      return l.length ? h('div', { class: 'chips' }, l.map((d) => rdsChip(ix, 'db', d.id))) : h('span', { class: o.id.startsWith('default:') ? 'muted' : 'warn-text' }, 'nothing');
    }, (ix, o) => (ix.rds.dbsByOption.get(o.id) || []).length),
  ];
  return [regionSections((region, ix) => {
    const items = ix.raw.dbOptionGroups.filter((o) => !q || rdsSearchText(ix, 'dbog', o).includes(q));
    const { rows, head } = sortable('dbog', cols, items, ix);
    return h('section', null,
      h('h2', null, D.regionName(region), muted(` ${region} · ${items.length}`)),
      failedCalls(ix, ['DescribeOptionGroups']),
      items.length ? h('table', { class: 'list' }, head, h('tbody', null, rows.map((o) => h('tr', { class: 'row', onclick: rowLink(rdsLink(region, 'dbog', o.id)) },
        cols.map((c) => h('td', { class: c.cls || '' }, c.cell(ix, o))))))) : h('p', { class: 'muted pad' }, q ? 'Nothing matches.' : 'No option groups here.'));
  })];
}

export function viewOptionGroup(region, name) {
  const { h, S } = D;
  const ix = S.ix[region];
  const back = h('a', { href: '#/option-groups' }, 'Option groups');
  if (!ix) return S.loading.has(region) ? muted('Loading…') : D.regionErrors();
  const o = ix.rds.optionGroups.get(name);
  if (!o) return [h('div', { class: 'crumbs' }, back, ' / ', D.regionName(region)), h('p', { class: 'pad' }, `Option group ${name} is not in ${D.regionName(region)}.`)];
  const users = ix.rds.dbsByOption.get(name) || [];
  return [
    h('div', { class: 'crumbs' }, back, ' / ', D.regionName(region)),
    h('div', { class: 'head' },
      h('div', null, h('h1', null, '🧩 ', o.id), h('div', { class: 'id' }, `${o.engine} ${o.majorVersion}`), o.description ? h('p', { class: 'desc' }, o.description) : null),
      h('div', { class: 'head-actions' }, h('a', { class: 'btn', href: rdsConsoleUrl(region, 'dbog', o.id), target: '_blank', rel: 'noopener noreferrer' }, 'Open in AWS ↗'))),
    ix.rdsWarnings.filter((w) => w.kind === 'dbog' && w.id === name).map((w) => h('div', { class: `alert soft ${w.level}` }, w.text)),
    h('div', { class: 'facts' }, h('div', null, h('h3', null, 'Used by'), h('div', { class: 'chips' }, users.length ? users.map((d) => rdsChip(ix, 'db', d.id)) : muted('no database')))),
    h('section', null, h('h2', null, 'Options', muted(` · ${o.options.length}`)),
      o.options.length ? h('table', { class: 'list' },
        h('thead', null, h('tr', null, h('th', null, 'Option'), h('th', null, 'Version'), h('th', null, 'Port'), h('th', null, 'Security groups'), h('th', null, 'Settings'))),
        h('tbody', null, o.options.map((x) => h('tr', null,
          h('td', null, h('b', null, x.name), x.permanent ? h('span', { class: 'sugg' }, 'permanent') : x.persistent ? h('span', { class: 'sugg' }, 'persistent') : null,
            h('div', { class: 'muted small' }, x.description)),
          h('td', { class: 'mono small' }, x.version || ''),
          h('td', { class: 'mono small' }, x.port ?? ''),
          h('td', null, h('div', { class: 'chips' }, x.groups.map((g) => chip(ix, 'group', g)))),
          h('td', null, x.settings.length ? h('dl', { class: 'kv tight' }, x.settings.map((st) => [h('dt', { title: st.description }, st.name),
            h('dd', null, st.value || muted('(empty)'), st.default !== null && st.default !== undefined && st.default !== st.value ? muted(` · default ${st.default || '(empty)'}`) : null)])) : muted('—')))))) : h('p', { class: 'muted pad' }, 'No options: the engine runs as is.')),
    h('p', { class: 'muted small console-note' }, 'Add or remove options ', h('a', { href: rdsConsoleUrl(region, 'dbog', o.id), target: '_blank', rel: 'noopener noreferrer' }, 'in the AWS console ↗'), '.'),
  ];
}

// ---------------------------------------------------------------- reservations

const riView = { ended: false };

/** Reserved instances: kind 'ri' for EC2, 'dbri' for RDS. */
export function viewReserved(kind) {
  const { h, S } = D;
  const q = S.q.trim().toLowerCase();
  const isDb = kind === 'dbri';
  const what = isDb ? 'database' : 'instance';
  const typeOf = (r) => (isDb ? r.class : r.type);
  let endedTotal = 0;
  const out = regionSections((region, ix) => {
    const all = (isDb ? ix.raw.dbReserved : ix.raw.reservedInstances).filter((r) => !q || rdsSearchText(ix, kind, r).includes(q));
    const live = all.filter((r) => r.state !== 'retired');
    const ended = all.filter((r) => r.state === 'retired');
    endedTotal += ended.length;
    const shown = riView.ended ? [...live, ...ended] : live;
    shown.sort((a, b) => (a.state === 'retired') - (b.state === 'retired') || String(riEnd(a)).localeCompare(String(riEnd(b))));
    const cover = isDb ? ix.rds.rdsCover : ix.rds.ec2Cover;
    const active = live.filter((r) => r.state === 'active');
    const monthly = active.reduce((t, r) => t + riCost(r).monthly, 0);
    const units = cover.pools.reduce((t, p) => t + p.units, 0);
    const used = cover.pools.reduce((t, p) => t + (p.units - p.left), 0);
    const soon = active.filter((r) => (daysLeft(r) ?? 999) <= 90).length;
    const uncovered = cover.running.filter((x) => (cover.share.get(x.id) ?? 0) < 0.999);
    const failed = failedCalls(ix, [isDb ? 'DescribeReservedDBInstances' : 'DescribeReservedInstances']);
    if (!all.length && !failed.length && !cover.running.length) return null;
    return h('section', null,
      h('h2', null, D.regionName(region), muted(` ${region} · ${plural(active.length, 'active reservation')}`)),
      failed,
      active.length ? h('div', { class: 'tiles' },
        tile('Paid for', `${money(monthly)}`, 'a month, upfront spread over the term'),
        tile('In use now', units ? pct(used / units) : '—', `of the reserved capacity${units - used > 1e-6 ? ` · ${Math.round(((units - used) / units) * 100)}% idle` : ''}`, units && used / units < 0.999 ? 'warn' : ''),
        tile('Ending within 90 days', String(soon), soon ? 'renew or let lapse' : 'none', soon ? 'warn' : ''),
        tile(`Running on demand`, String(uncovered.length), uncovered.length ? `${what}${uncovered.length === 1 ? '' : 's'} not (fully) covered` : `every ${what} is covered`)) : null,
      shown.length ? h('table', { class: 'list' },
        h('thead', null, h('tr', null, h('th', null, 'Reservation'), h('th', null, 'Term'), h('th', null, 'Payment'), h('th', { class: 'num' }, 'Per month'), h('th', null, 'Covers now'))),
        h('tbody', null, shown.map((r) => riRow(ix, kind, r)))) : h('p', { class: 'muted pad' }, q ? 'Nothing matches.' : `No ${isDb ? 'RDS' : 'EC2'} reservations here.`),
      uncovered.length ? [h('h3', { class: 'gap' }, `Running without a reservation`),
        h('table', { class: 'list' },
          h('thead', null, h('tr', null, h('th', null, isDb ? 'Database' : 'Instance'), h('th', null, isDb ? 'Class' : 'Type'), h('th', null, isDb ? 'Engine' : 'Platform'), h('th', null, 'Running since'), h('th', null, 'Covered'))),
          h('tbody', null, uncovered.map((x) => h('tr', null,
            h('td', null, isDb ? rdsChip(ix, 'db', x.id) : chip(ix, 'instance', x.id)),
            h('td', { class: 'mono small' }, isDb ? x.class : x.type, isDb && x.multiAz ? muted(' Multi-AZ') : null),
            h('td', { class: 'small' }, isDb ? x.engine : x.platform || 'Linux/UNIX'),
            h('td', { class: 'small nowrap' }, day(isDb ? x.created : x.launchTime)),
            h('td', null, coverCell(ix, isDb ? 'db' : 'instance', x.id))))))] : null);
  });
  return [
    h('div', { class: 'listbar' },
      h('label', { class: 'check' }, h('input', { type: 'checkbox', checked: riView.ended, onchange: (e) => { riView.ended = e.target.checked; D.render(); } }), ' Show ended reservations'),
      h('span', { class: 'muted small' }, `“Covers now” matches reservations with what is running at this moment, using AWS's size flexibility (${isDb ? 'MySQL, MariaDB, PostgreSQL: any size in the family; Multi-AZ counts double' : 'regional Linux reservations: any size in the family'}). AWS applies the discount hour by hour across the account, so treat it as a good estimate.`)),
    out,
    endedTotal && !riView.ended ? h('p', { class: 'muted small' }, `${plural(endedTotal, 'ended reservation')} hidden.`) : null,
    h('p', { class: 'muted small console-note' }, 'Buy, renew, exchange or sell reservations ',
      h('a', { href: rdsConsoleUrl(D.shownRegions()[0] || 'us-east-1', kind, ''), target: '_blank', rel: 'noopener noreferrer' }, 'in the AWS console ↗'), '.'),
  ];

  function tile(label, value, sub, cls = '') {
    return h('div', { class: `tile ${cls}` }, h('div', { class: 'tile-l' }, label), h('div', { class: 'tile-v' }, value), h('div', { class: 'tile-s muted small' }, sub));
  }

  function riRow(ix, k, r) {
    const cost = riCost(r);
    const left = daysLeft(r);
    const use = reservationUse(ix, isDb ? 'db' : 'instance', r.id);
    const end = riEnd(r);
    const startT = Date.parse(r.start);
    const endT = Date.parse(end);
    const done = Math.max(0, Math.min(1, (Date.now() - startT) / (endT - startT)));
    const ws = ix.rdsWarnings.filter((w) => w.kind === k && w.id === r.id && w.level !== 'info');
    const name = isDb ? `${r.count} × ${r.class}` : `${r.count} × ${r.type}`;
    return h('tr', { class: r.state === 'retired' ? 'ended' : '' },
      h('td', null,
        h('b', null, `🎟 ${name}`), ' ', stateBadge(r.state),
        h('div', { class: 'small' }, isDb ? `${r.product}${r.multiAz ? ' · Multi-AZ' : ''}` : `${r.product} · ${r.scope === 'Availability Zone' ? r.az : 'any zone'}${r.offeringClass ? ` · ${r.offeringClass}` : ''}${r.tenancy && r.tenancy !== 'default' ? ` · ${r.tenancy}` : ''}`),
        h('div', { class: 'id' }, isDb ? r.id : r.tags?.Name ? `${r.tags.Name} · ${r.id}` : r.id),
        ws.map((w) => h('span', { class: `badge ${w.level === 'high' ? 'high' : 'medium'}`, title: w.text }, w.text.replace(/ \(.*/, '').replace(/;.*/, '')))),
      h('td', { class: 'small' },
        h('div', { class: 'nowrap' }, `${day(r.start)} → ${day(end)}`),
        h('div', { class: 'meter', title: `${pct(done)} of the term has passed` }, h('span', { class: `meter-bar${left !== null && left <= 30 && r.state === 'active' ? ' warn' : ''}`, dataset: { w: done } })),
        h('div', { class: 'muted' }, termText(r.duration), r.state === 'active' && left !== null ? ` · ${left} day${left === 1 ? '' : 's'} left` : '')),
      h('td', { class: 'small' }, r.offering, h('div', { class: 'muted' }, cost.upfront ? `${money(cost.upfront, cost.currency)} upfront` : 'nothing upfront',
        cost.hourly ? ` · ${money(cost.hourly * (r.count || 1), cost.currency)}/h` : '')),
      h('td', { class: 'num' }, r.state === 'retired' ? muted('—') : money(cost.monthly, cost.currency), r.state === 'retired' ? null : h('div', { class: 'muted small' }, `${money(cost.effectiveHourly, cost.currency)}/h effective`)),
      h('td', null, use ? [
        h('div', { class: 'meter wide', title: `${use.used.toFixed(2)} of ${use.units} units in use${use.flex ? ' (size-flexible units)' : ''}` }, h('span', { class: `meter-bar ${use.used < use.units - 1e-6 ? 'idle' : 'full'}`, dataset: { w: use.units ? use.used / use.units : 0 } })),
        h('div', { class: 'small muted' }, use.units ? `${pct(use.used / use.units)} used${use.flex ? ` · ${use.units} units` : ''}` : ''),
        h('div', { class: 'chips' }, use.covers.map((c) => [isDb ? rdsChip(ix, 'db', c.id) : chip(ix, 'instance', c.id), c.share < 0.999 ? muted(` ${pct(c.share)}`) : null])),
      ] : r.state === 'retired' ? muted('ended') : muted('—')));
  }
}

/** Sets meter widths (CSSOM, so the page's strict CSP allows it). */
export function sizeMeters(root) {
  for (const el of root.querySelectorAll('.meter-bar[data-w]')) el.style.width = `${Math.round(Number(el.dataset.w) * 100)}%`;
}

// ---------------------------------------------------------------- warnings

export function rdsWarningRows(region, kinds) {
  const { h } = D;
  const ix = D.S.ix[region];
  const list = (ix?.rdsWarnings || []).filter((w) => !kinds || kinds.includes(w.kind));
  return list.map((w) => h('tr', null,
    h('td', null, h('span', { class: `badge ${w.level}` }, w.level === 'info' ? 'tidy-up' : w.level)),
    h('td', null, w.kind === 'ri' || w.kind === 'dbri'
      ? h('a', { class: `tag ${w.kind}`, href: rdsLink(region, w.kind, w.id) }, `🎟 ${riLabel(ix, w.kind, w.id)}`)
      : rdsChip(ix, w.kind, w.id), h('div', { class: 'muted small' }, LABEL[w.kind])),
    h('td', null, w.text)));
}

function riLabel(ix, kind, id) {
  const r = (kind === 'ri' ? ix.raw.reservedInstances : ix.raw.dbReserved).find((x) => x.id === id);
  if (!r) return id;
  return `${r.count} × ${kind === 'ri' ? r.type : r.class}`;
}

