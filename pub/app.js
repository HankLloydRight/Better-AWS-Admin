// Better AWS SG Admin: a clearer front end for AWS security groups, EC2 and RDS.
import { parseCidr, hostCidr, isEveryone } from './cidr.js';
import {
  indexRegion, describeTarget, describeCidr, formatPorts, portsText, parsePorts, ruleTarget,
  groupName, effectiveInbound, groupSearchText, PORT_NAMES,
} from './model.js';
import { signIn, enroll, passkeyError, passkeysSupported } from './auth.js';
import { indexEc2 } from './ec2model.js';
import {
  initEc2, LIST_ROUTES, viewList, viewItem, actions, consoleNote, descriptionLine, warningRows, logTarget, logWhat, itemLink,
} from './ec2.js';
import { indexRds } from './rdsmodel.js';
import {
  initRds, RDS_ROUTES, viewDbList, viewDb, viewParamGroups, viewParamGroup, viewOptionGroups, viewOptionGroup, viewReserved,
  rdsWarningRows, sizeMeters,
} from './rds.js';
import { initCharts } from './charts.js';
import { initCost } from './cost.js';

// The public demo (tools/build-demo.sh) marks its page with data-demo and
// answers every request in the browser with made-up data instead of api.php.
const DEMO = document.documentElement.hasAttribute('data-demo') ? await import('./demo/mock-api.js') : null;

const S = {
  me: null, // whoami response
  identity: null,
  ix: {}, // region -> indexed inventory
  errors: {}, // region -> message
  loading: new Set(),
  region: localStorage.getItem('sg.region') || 'all',
  q: '',
  edit: null, // draft while editing one group
  sort: {}, // list kind -> {i: column, dir: 1 | -1}
  unnamedOnly: false,
  svc: 'ec2', // which service's tabs show: ec2 or rds
};

const $ = (sel, el = document) => el.querySelector(sel);

/** Element builder. Text is always set as text, never parsed as HTML. */
function h(tag, attrs, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === null || v === undefined || v === false) continue;
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'class') el.className = v;
    else if (k === 'dataset') Object.assign(el.dataset, v);
    else if (v === true) el.setAttribute(k, '');
    else el.setAttribute(k, v);
  }
  for (const kid of kids.flat(Infinity)) {
    if (kid === null || kid === undefined || kid === false) continue;
    el.append(kid instanceof Node ? kid : String(kid));
  }
  return el;
}

async function api(action, { query = {}, body } = {}, retried = false) {
  let status, data;
  if (DEMO) {
    ({ status, data } = await DEMO.request(action, query, body));
  } else {
    const url = `api.php?${new URLSearchParams({ a: action, ...query })}`;
    const opts = body
      ? { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-SG-Admin': '1' }, body: JSON.stringify(body) }
      : {};
    const res = await fetch(url, opts);
    status = res.status;
    try {
      data = await res.json();
    } catch {
      throw Object.assign(new Error(`Server error (${status})`), { status });
    }
  }
  // Sign-in ended (it lasts a day): ask for the passkey, then repeat the
  // request, so nothing in progress (such as unsaved edits) is lost.
  if (status === 401 && data.auth && !retried) {
    await askSignIn();
    return api(action, { query, body }, true);
  }
  if (status >= 400) throw Object.assign(new Error(data.error || `Error ${status}`), { status, data });
  return data;
}

function ctx() {
  return {
    myIp: S.me?.who.ip,
    serverIp: S.me?.serverIp,
    labels: S.me?.labels,
    cloudflare: S.me?.cloudflare,
    sensitivePorts: S.me?.sensitivePorts,
  };
}

function regionList() {
  return Object.keys(S.me?.regions || {});
}

function shownRegions() {
  return S.region === 'all' ? regionList() : [S.region];
}

function regionName(r) {
  return S.me?.regions[r] || r;
}

async function loadRegion(region) {
  S.loading.add(region);
  delete S.errors[region];
  render();
  try {
    S.ix[region] = indexRds(indexEc2(indexRegion(await api('inventory', { query: { region } }), ctx()), ctx()), ctx());
  } catch (e) {
    S.errors[region] = e.message;
    delete S.ix[region];
  }
  S.loading.delete(region);
  render();
}

function loadAll() {
  return Promise.all(regionList().map(loadRegion));
}

// ---------------------------------------------------------------- chrome

function renderChrome(tab) {
  for (const a of document.querySelectorAll('.tabs a')) {
    a.classList.toggle('on', a.dataset.tab === tab);
    a.hidden = !a.dataset.svc.split(' ').includes(S.svc);
  }
  for (const a of document.querySelectorAll('#svc a')) {
    a.classList.toggle('on', a.dataset.svc === S.svc);
    a.setAttribute('aria-current', a.dataset.svc === S.svc ? 'true' : 'false');
  }
  const box = $('#regions');
  box.replaceChildren(
    ...['all', ...regionList()].map((r) =>
      h('button', {
        type: 'button', class: `chip${S.region === r ? ' on' : ''}`, 'aria-pressed': String(S.region === r),
        onclick: () => { S.region = r; localStorage.setItem('sg.region', r); render(); },
      }, r === 'all' ? 'All regions' : regionName(r)),
    ),
  );
  const warns = shownRegions().flatMap((r) => [...(S.ix[r]?.warnings || []), ...(S.ix[r]?.ec2Warnings || []), ...(S.ix[r]?.rdsWarnings || [])]).filter((w) => w.level !== 'info');
  const wc = $('#warn-count');
  wc.hidden = !warns.length;
  wc.textContent = warns.length;
  wc.classList.toggle('high', warns.some((w) => w.level === 'high'));

  const who = S.me?.who;
  $('#whoami').replaceChildren(
    who ? h('span', null, 'You: ', h('b', null, who.passkey || who.email || 'signed in'), ` from ${who.ip}`) : '',
    S.me?.expires ? h('span', null, ` · signed in until ${timeText(S.me.expires)} `,
      h('button', { type: 'button', class: 'btn small ghost', onclick: signOut }, 'Sign out')) : '',
    S.identity ? h('span', null, ` · AWS account ${S.identity.account} as ${S.identity.arn.split(':').pop()}`) : '',
    S.loading.size ? h('span', { class: 'spin' }, ` · loading ${[...S.loading].map(regionName).join(', ')}…`) : '',
  );
}

function regionErrors() {
  return shownRegions()
    .filter((r) => S.errors[r])
    .map((r) => h('div', { class: 'alert' },
      h('b', null, `${regionName(r)}: `), S.errors[r], ' ',
      h('button', { type: 'button', class: 'btn small', onclick: () => loadRegion(r) }, 'Retry')));
}

// ---------------------------------------------------------------- small parts

function targetCell(ix, r) {
  const d = describeTarget(ix, r, ctx());
  const raw = ruleTarget(r);
  const showRaw = !r.refGroup || d.kind === 'unknown';
  return h('div', { class: 'target' },
    d.text ? (d.link ? h('a', { href: d.link, class: `tag ${d.kind}`, title: d.title }, d.text) : h('span', { class: `tag ${d.kind}`, title: d.title || '' }, d.text)) : null,
    showRaw && raw !== d.text ? h('code', null, raw) : null);
}

function expiresChip(r) {
  if (!r.expires) return null;
  const t = Date.parse(r.expires);
  const left = t - Date.now();
  const text = left <= 0 ? 'expired' : left < 3600e3 ? `${Math.ceil(left / 60e3)} min left` : left < 48 * 3600e3 ? `${Math.round(left / 3600e3)} h left` : `until ${new Date(t).toLocaleDateString()}`;
  return h('span', { class: `tag expires${left <= 0 ? ' bad' : ''}`, title: `Removed automatically at ${new Date(t).toLocaleString()}` }, '⏱ ', text);
}

function warnIcon(ix, rule) {
  const ws = ix.warnings.filter((w) => w.ruleId === rule.id);
  if (!ws.length) return null;
  const level = ws.some((w) => w.level === 'high') ? 'high' : ws.some((w) => w.level === 'medium') ? 'medium' : 'info';
  return h('span', { class: `warn-dot ${level}`, title: ws.map((w) => w.text).join('\n') }, level === 'info' ? 'i' : '!');
}

function usedChips(ix, gid, max = 4) {
  const used = ix.usedBy.get(gid) || [];
  if (!used.length) return h('span', { class: 'muted' }, 'nothing');
  const chips = used.slice(0, max).map((u) => resChip(ix, u));
  if (used.length > max) chips.push(h('span', { class: 'muted' }, ` +${used.length - max} more`));
  return chips;
}

function resChip(ix, u) {
  const icon = { instance: '🖥', db: '🛢', eni: '🔌' }[u.kind];
  return h('a', { class: `tag res${u.thisServer ? ' self' : ''}`, href: itemLink(ix.region, u.kind, u.id), title: `${u.id} · ${u.sub || ''}` },
    `${icon} ${u.name}`, u.thisServer ? ' (this server)' : '');
}

function portsSummary(ix, gid) {
  const rules = (ix.rulesByGroup.get(gid) || []).filter((r) => !r.egress);
  if (!rules.length) return h('span', { class: 'muted' }, 'none');
  const seen = new Map();
  for (const r of rules) {
    const key = r.proto === '-1' ? 'all' : r.proto === 'tcp' || r.proto === 'udp' ? (r.from === r.to ? `${r.from}` : `${r.from}-${r.to}`) : r.proto.toUpperCase();
    const world = isEveryone(parseCidr(r.cidr4 || r.cidr6));
    seen.set(key, (seen.get(key) || false) || world);
  }
  return [...seen].map(([k, world]) => h('span', { class: `port${world ? ' world' : ''}`, title: world ? 'Open to the internet' : '' }, k));
}

// ---------------------------------------------------------------- groups list

function viewGroups() {
  const q = S.q.trim().toLowerCase();
  const sections = [];
  for (const region of shownRegions()) {
    const ix = S.ix[region];
    if (!ix) {
      if (S.loading.has(region)) sections.push(h('section', null, h('h2', null, regionName(region)), h('p', { class: 'muted pad' }, 'Loading…')));
      continue;
    }
    const groups = ix.raw.groups.filter((g) => !q || groupSearchText(ix, g).includes(q));
    const byVpc = new Map();
    for (const g of groups) {
      if (!byVpc.has(g.vpcId)) byVpc.set(g.vpcId, []);
      byVpc.get(g.vpcId).push(g);
    }
    sections.push(h('section', null,
      h('h2', null, regionName(region), h('span', { class: 'muted' }, ` ${region} · ${groups.length} group${groups.length === 1 ? '' : 's'}`)),
      ix.raw.warnings.filter((w) => SG_CALLS.some((op) => w.startsWith(`${op} failed`))).map((w) => h('div', { class: 'alert soft' }, w)),
      groups.length ? h('table', { class: 'list' },
        h('thead', null, h('tr', null, h('th', null, 'Group'), h('th', null, 'Inbound ports'), h('th', null, 'Used by'), h('th', { class: 'num' }, 'Rules'), h('th', null, ''))),
        [...byVpc].map(([vpcId, gs]) => h('tbody', null,
          byVpc.size > 1 || vpcId ? h('tr', { class: 'sub' }, h('td', { colspan: 5 }, vpcLabel(ix, vpcId))) : null,
          gs.map((g) => {
            const rules = ix.rulesByGroup.get(g.id) || [];
            const ws = ix.warnings.filter((w) => w.groupId === g.id);
            const link = `#/g/${region}/${g.id}`;
            return h('tr', { class: 'row', onclick: (e) => { if (!e.target.closest('a')) location.hash = link; } },
              h('td', null, h('a', { href: link, class: 'name' }, groupName(g)), h('div', { class: 'id' }, g.id, g.tagName && g.tagName !== g.name ? ` · ${g.name}` : '')),
              h('td', { class: 'ports' }, portsSummary(ix, g.id)),
              h('td', null, usedChips(ix, g.id)),
              h('td', { class: 'num' }, `${rules.filter((r) => !r.egress).length} in · ${rules.filter((r) => r.egress).length} out`),
              h('td', null, warnBadge(ws)));
          }),
        )),
      ) : h('p', { class: 'muted pad' }, q ? 'No groups match.' : 'No security groups here.'),
    ));
  }
  return [regionErrors(), sections];
}

// AWS calls the security-group pages depend on; the EC2 pages report their own.
const SG_CALLS = ['DescribeSecurityGroups', 'DescribeSecurityGroupRules', 'DescribeNetworkInterfaces', 'DescribeInstances', 'DescribeDBInstances', 'DescribeVpcs', 'DescribeManagedPrefixLists'];

function vpcLabel(ix, vpcId) {
  if (!vpcId) return 'EC2-Classic';
  const v = ix.vpcs.get(vpcId);
  return [h('b', null, v?.name || (v?.isDefault ? 'default VPC' : vpcId)), h('span', { class: 'muted' }, ` ${vpcId}${v ? ` · ${v.cidrs.join(', ')}` : ''}`)];
}

function warnBadge(ws) {
  const real = ws.filter((w) => w.level !== 'info');
  if (!real.length) return null;
  const high = real.some((w) => w.level === 'high');
  return h('span', { class: `badge ${high ? 'high' : 'medium'}`, title: real.map((w) => w.text).join('\n') }, `${real.length} warning${real.length > 1 ? 's' : ''}`);
}

// ---------------------------------------------------------------- one group

function viewGroup(region, gid) {
  const ix = S.ix[region];
  if (!ix) return S.loading.has(region) ? h('p', { class: 'muted pad' }, 'Loading…') : [regionErrors(), h('p', { class: 'pad' }, 'Region not loaded.')];
  const g = ix.groups.get(gid);
  if (!g) return h('p', { class: 'pad' }, `Group ${gid} not found in ${regionName(region)}. `, h('a', { href: '#/groups' }, 'Back to groups'));
  const editing = S.edit && S.edit.groupId === gid && S.edit.region === region;
  const refBy = [...(ix.refBy.get(gid) || [])].map((id) => ix.groups.get(id)).filter(Boolean);
  const ws = ix.warnings.filter((w) => w.groupId === gid && !w.ruleId);

  return [
    h('div', { class: 'crumbs' }, h('a', { href: '#/groups' }, 'Security groups'), ' / ', regionName(region)),
    h('div', { class: 'head' },
      h('div', null,
        h('h1', null, groupName(g)),
        h('div', { class: 'id' }, h('code', null, g.id), g.tagName && g.tagName !== g.name ? ` · name ${g.name}` : '', ' · ', vpcLabel(ix, g.vpcId)),
        descriptionLine('group', g)),
      editing ? null : h('div', { class: 'head-actions' },
        h('button', { type: 'button', class: 'btn primary', onclick: () => startEdit(region, gid) }, 'Edit rules'),
        actions(region, 'group', g))),
    ws.map((w) => h('div', { class: `alert soft ${w.level}` }, w.text)),
    h('div', { class: 'facts' },
      h('div', null, h('h3', null, 'Used by'), h('div', { class: 'chips' }, usedChips(ix, gid, 50))),
      h('div', null, h('h3', null, 'Allowed in by other groups'),
        h('div', { class: 'chips' }, refBy.length ? refBy.map((o) => h('a', { class: 'tag group', href: `#/g/${region}/${o.id}` }, groupName(o))) : h('span', { class: 'muted' }, 'none')))),
    editing ? editTables(ix, g) : [ruleTable(ix, g, false), ruleTable(ix, g, true), consoleNote(region, 'group', g)],
  ];
}

function ruleTable(ix, g, egress) {
  const rules = (ix.rulesByGroup.get(g.id) || []).filter((r) => r.egress === egress);
  return h('section', { class: 'rules' },
    h('h2', null, egress ? 'Outbound' : 'Inbound', h('span', { class: 'muted' }, egress ? ' · where it may connect to' : ' · who may connect')),
    rules.length ? h('table', { class: 'list' },
      h('thead', null, h('tr', null, h('th', null, 'Port'), h('th', null, egress ? 'To' : 'From'), h('th', null, 'Description'), h('th', null, ''))),
      h('tbody', null, rules.map((r) => h('tr', { id: `rule-${r.id}` },
        h('td', { class: 'nowrap' }, formatPorts(r)),
        h('td', null, targetCell(ix, r)),
        h('td', null, r.description || h('span', { class: 'muted' }, '—')),
        h('td', { class: 'nowrap right' }, expiresChip(r), warnIcon(ix, r), h('span', { class: 'id', title: 'Rule id' }, r.id)))))) :
      h('p', { class: 'muted pad' }, egress ? 'No outbound rules: it cannot start any connections.' : 'No inbound rules: nothing can connect to it.'),
  );
}

// ---------------------------------------------------------------- editing

let rowKey = 0;

function startEdit(region, gid) {
  const ix = S.ix[region];
  const rules = ix.rulesByGroup.get(gid) || [];
  S.edit = {
    region, groupId: gid,
    base: rules.map((r) => ({ id: r.id, fp: r.fp })),
    rows: rules.map((r) => ({
      key: ++rowKey, orig: r, id: r.id, egress: r.egress, proto: r.proto, ports: portsText(r),
      target: ruleTarget(r), description: r.description, expiresHours: 0, removed: false,
    })),
  };
  render();
}

function newRow(egress, preset = {}) {
  return { key: ++rowKey, orig: null, id: null, egress, proto: 'tcp', ports: '', target: '', description: '', expiresHours: 0, removed: false, ...preset };
}

function rowRule(row) {
  const p = parsePorts(row.proto, row.ports);
  const t = row.target.trim();
  const c = parseCidr(t);
  const isRef = /^sg-[0-9a-f]+$/.test(t);
  const isPl = /^pl-[0-9a-f]+$/.test(t);
  let error = p.error || null;
  if (!error && !t) error = 'Needs a source';
  else if (!error && !c && !isRef && !isPl) error = 'Address, sg-… or pl-…';
  if (!error && c && ['icmpv6'].includes(row.proto) && !c.v6) error = 'ICMPv6 needs an IPv6 range';
  if (!error && !/^[a-zA-Z0-9. _\-:/()#,@[\]+=&;{}!$*]*$/.test(row.description)) error = 'Description has characters AWS does not allow';
  return {
    error,
    rule: {
      id: row.id, groupId: S.edit?.groupId, egress: row.egress, proto: row.proto, from: p.from ?? -1, to: p.to ?? -1,
      cidr4: c && !c.v6 ? t : null, cidr6: c && c.v6 ? t : null,
      prefixList: isPl ? t : null, refGroup: isRef ? t : null,
      description: row.description.trim(), expiresHours: row.expiresHours,
    },
    key: c ? c.key : t,
  };
}

function rowChanged(row) {
  if (!row.orig) return true;
  const { rule, key } = rowRule(row);
  const o = row.orig;
  const oc = parseCidr(o.cidr4 || o.cidr6);
  return rule.proto !== o.proto || rule.from !== o.from || rule.to !== o.to || rule.description !== o.description ||
    key !== (oc ? oc.key : ruleTarget(o));
}

function pendingChanges() {
  const e = S.edit;
  if (!e) return { add: [], modify: [], remove: [], errors: 0 };
  const add = [], modify = [], remove = [];
  let errors = 0;
  for (const row of e.rows) {
    if (row.removed) { if (row.orig) remove.push(row); continue; }
    if (!rowChanged(row)) continue;
    if (rowRule(row).error) errors++;
    (row.orig ? modify : add).push(row);
  }
  return { add, modify, remove, errors };
}

function hasPendingChanges() {
  const p = pendingChanges();
  return p.add.length + p.modify.length + p.remove.length > 0;
}

function editTables(ix, g) {
  const e = S.edit;
  const p = pendingChanges();
  const count = p.add.length + p.modify.length + p.remove.length;
  const myIp = S.me.who.ip;
  return [
    h('div', { class: 'editbar' },
      h('span', null, h('b', null, 'Editing'), count ? ` · ${count} change${count > 1 ? 's' : ''}` : ' · no changes yet', p.errors ? h('span', { class: 'bad' }, ` · ${p.errors} to fix`) : ''),
      h('span', { class: 'grow' }),
      h('button', { type: 'button', class: 'btn', onclick: () => { if (!count || confirm('Discard your changes?')) { S.edit = null; render(); } } }, 'Cancel'),
      h('button', { type: 'button', class: 'btn primary', disabled: !count || p.errors > 0, onclick: review }, 'Review changes…')),
    h('datalist', { id: 'targets' },
      h('option', { value: hostCidr(myIp) }, 'You (this browser)'),
      h('option', { value: '0.0.0.0/0' }, 'Anyone, IPv4'),
      h('option', { value: '::/0' }, 'Anyone, IPv6'),
      ix.raw.groups.filter((o) => o.vpcId === g.vpcId).map((o) => h('option', { value: o.id }, `Group: ${groupName(o)}`)),
      ix.raw.prefixLists.map((pl) => h('option', { value: pl.id }, `Prefix list: ${pl.name}`)),
      Object.entries(S.me.labels || {}).map(([c, l]) => h('option', { value: c }, l))),
    h('datalist', { id: 'portnames' }, Object.entries(PORT_NAMES).map(([port, n]) => h('option', { value: port }, n))),
    [false, true].map((egress) => h('section', { class: 'rules' },
      h('h2', null, egress ? 'Outbound' : 'Inbound'),
      h('table', { class: 'list edit' },
        h('thead', null, h('tr', null, h('th', null, 'Protocol'), h('th', null, 'Port'), h('th', null, egress ? 'To' : 'From'), h('th', null, 'Description'), h('th', null, 'Expires'), h('th', null, ''))),
        h('tbody', null, e.rows.filter((r) => r.egress === egress).map((row) => editRow(ix, row)))),
      h('div', { class: 'addbar' },
        h('button', { type: 'button', class: 'btn small', onclick: () => { e.rows.push(newRow(egress)); render(); focusLast(egress); } }, '+ Add rule'),
        egress ? null : [
          h('button', {
            type: 'button', class: 'btn small', title: `Allow ${myIp} on SSH for 2 hours`,
            onclick: () => { e.rows.push(newRow(false, { ports: '22', target: hostCidr(myIp), description: `SSH from ${S.me.who.passkey || S.me.who.email || 'admin'}`.replace(/[^a-zA-Z0-9. _\-:/()#,@[\]+=&;{}!$*]/g, ''), expiresHours: 2 })); render(); },
          }, '+ SSH from my IP for 2 h'),
          h('button', {
            type: 'button', class: 'btn small', title: 'Allow HTTPS from Cloudflare\'s IPv4 and IPv6 ranges',
            onclick: () => addCloudflare(ix, g),
          }, '+ HTTPS from Cloudflare'),
        ]))),
  ];
}

function addCloudflare(ix, g) {
  const have = new Set(S.edit.rows.filter((r) => !r.removed && !r.egress && r.proto === 'tcp' && parsePorts('tcp', r.ports).from <= 443 && parsePorts('tcp', r.ports).to >= 443).map((r) => parseCidr(r.target)?.key));
  let added = 0;
  for (const cidr of S.me.cloudflare) {
    if (have.has(parseCidr(cidr).key)) continue;
    S.edit.rows.push(newRow(false, { ports: '443', target: cidr, description: 'Cloudflare' }));
    added++;
  }
  if (!added) alert('Every Cloudflare range already has HTTPS here.');
  render();
}

function focusLast(egress) {
  const rows = document.querySelectorAll(`section.rules:nth-of-type(${egress ? 2 : 1}) tbody tr`);
  rows[rows.length - 1]?.querySelector('input.ports')?.focus();
}

function editRow(ix, row) {
  const { error, rule } = rowRule(row);
  const changed = row.orig && rowChanged(row);
  const cls = row.removed ? 'removed' : !row.orig ? 'added' : changed ? 'changed' : '';
  const set = (k) => (ev) => {
    row[k] = k === 'expiresHours' ? Number(ev.target.value) : ev.target.value;
    // Re-render only this row's hint and the bar, so typing keeps focus.
    refreshEditStatus(ix, row, ev.target.closest('tr'));
  };
  const protoOpts = [['tcp', 'TCP'], ['udp', 'UDP'], ['icmp', 'ICMP'], ['icmpv6', 'ICMPv6'], ['-1', 'All traffic']];
  if (!protoOpts.some(([v]) => v === row.proto)) protoOpts.push([row.proto, `Protocol ${row.proto}`]);
  const portsOn = ['tcp', 'udp', 'icmp', 'icmpv6'].includes(row.proto);
  const label = !error && !row.removed ? describeTarget(ix, { ...rule, groupId: S.edit.groupId }, ctx()) : null;

  return h('tr', { class: cls, dataset: { key: row.key } },
    h('td', null, h('select', { disabled: row.removed, 'aria-label': 'Protocol', onchange: (ev) => { row.proto = ev.target.value; render(); } },
      protoOpts.map(([v, t]) => h('option', { value: v, selected: v === row.proto }, t)))),
    h('td', null, portsOn ? h('input', { class: 'ports', value: row.ports, list: row.proto === 'tcp' || row.proto === 'udp' ? 'portnames' : null, placeholder: row.proto.startsWith('icmp') ? 'all or type/code' : '443 or 8000-8100', disabled: row.removed, 'aria-label': 'Port', oninput: set('ports'), size: 11 }) : h('span', { class: 'muted' }, 'all')),
    h('td', null,
      h('input', { class: 'target', value: row.target, list: 'targets', placeholder: '1.2.3.4/32, sg-…, pl-…', disabled: row.removed, 'aria-label': row.egress ? 'Destination' : 'Source', oninput: set('target'), size: 24 }),
      h('div', { class: 'hint' }, label?.text ? h('span', { class: `tag ${label.kind}` }, label.text) : null)),
    h('td', null, h('input', { class: 'desc', value: row.description, maxlength: 255, disabled: row.removed, 'aria-label': 'Description', oninput: set('description') })),
    h('td', null, row.orig
      ? (row.orig.expires ? expiresChip(row.orig) : h('span', { class: 'muted' }, 'never'))
      : h('select', { 'aria-label': 'Expires', onchange: set('expiresHours') },
        h('option', { value: 0, selected: !row.expiresHours }, 'never'),
        S.me.expiryHours.map((n) => h('option', { value: n, selected: row.expiresHours === n }, n < 24 ? `in ${n} h` : `in ${n / 24} day${n > 24 ? 's' : ''}`)))),
    h('td', { class: 'nowrap right' },
      h('span', { class: 'row-error bad' }, !row.removed && (changed || !row.orig) ? error || '' : ''),
      row.removed
        ? h('button', { type: 'button', class: 'btn small', onclick: () => { row.removed = false; render(); } }, 'Undo')
        : h('button', { type: 'button', class: 'btn small danger', title: 'Delete rule', onclick: () => { if (row.orig) row.removed = true; else S.edit.rows = S.edit.rows.filter((r) => r !== row); render(); } }, 'Delete')),
  );
}

function refreshEditStatus(ix, row, tr) {
  const fresh = editRow(ix, row);
  // Copy class, hint and error only; leave the inputs (and focus) alone.
  tr.className = fresh.className;
  tr.querySelector('.hint').replaceWith(fresh.querySelector('.hint'));
  tr.querySelector('.row-error').replaceWith(fresh.querySelector('.row-error'));
  const p = pendingChanges();
  const bar = document.querySelector('.editbar');
  const count = p.add.length + p.modify.length + p.remove.length;
  bar.firstChild.replaceWith(h('span', null, h('b', null, 'Editing'), count ? ` · ${count} change${count > 1 ? 's' : ''}` : ' · no changes yet', p.errors ? h('span', { class: 'bad' }, ` · ${p.errors} to fix`) : ''));
  bar.querySelector('.btn.primary').disabled = !count || p.errors > 0;
}

function changeLine(ix, rule, sign) {
  const d = describeTarget(ix, rule, ctx());
  return h('div', { class: `diff ${sign === '+' ? 'add' : sign === '−' ? 'del' : 'mod'}` },
    h('span', { class: 'sign' }, sign), ' ',
    h('b', null, rule.egress ? 'Outbound ' : 'Inbound '), formatPorts(rule), rule.egress ? ' to ' : ' from ',
    h('code', null, ruleTarget(rule)), d.text ? h('span', { class: `tag ${d.kind}` }, d.text) : null,
    rule.description ? h('span', { class: 'muted' }, ` “${rule.description}”`) : null,
    rule.expiresHours ? h('span', { class: 'tag expires' }, `⏱ removed in ${rule.expiresHours} h`) : null);
}

function reviewWarnings(ix, g, p) {
  const out = [];
  const sens = S.me.sensitivePorts;
  for (const row of [...p.add, ...p.modify]) {
    const { rule } = rowRule(row);
    if (rule.egress || !isEveryone(parseCidr(rule.cidr4 || rule.cidr6))) continue;
    if (rule.proto === '-1') out.push('Opens ALL traffic to the whole internet.');
    for (const [port, name] of Object.entries(sens)) {
      if ((rule.proto === 'tcp' || rule.proto === 'udp') && rule.from <= +port && rule.to >= +port) out.push(`Opens ${name} (${port}) to the whole internet.`);
    }
  }
  const self = (ix.usedBy.get(g.id) || []).find((u) => u.thisServer);
  if (self) {
    const lost = [...p.remove, ...p.modify].filter((row) => !row.orig.egress && row.orig.proto !== 'udp' && (row.orig.proto === '-1' || (row.orig.from <= 443 && row.orig.to >= 443)));
    if (lost.length) out.push('This group is on the server that runs this tool. Removing or changing its HTTPS (443) access could lock you out of this page; you would then need the AWS console.');
  }
  const outbound = S.edit.rows.filter((r) => r.egress && !r.removed);
  if (!outbound.length && S.edit.rows.some((r) => r.egress)) out.push('After this, the group has no outbound rules: its servers cannot start connections (updates, database, APIs).');
  return out;
}

function review() {
  const ix = S.ix[S.edit.region];
  const g = ix.groups.get(S.edit.groupId);
  const p = pendingChanges();
  const warns = reviewWarnings(ix, g, p);
  const dlg = $('#dialog');
  const applyBtn = h('button', { type: 'button', class: 'btn primary', onclick: () => apply(dlg, applyBtn) }, `Apply ${p.add.length + p.modify.length + p.remove.length} change${p.add.length + p.modify.length + p.remove.length > 1 ? 's' : ''}`);
  dlg.replaceChildren(
    h('h2', null, `Review changes to ${groupName(g)}`),
    h('p', { class: 'muted' }, `${g.id} · ${regionName(S.edit.region)}. New rules are added before old ones are removed.`),
    h('div', { class: 'difflist' },
      p.add.map((row) => changeLine(ix, rowRule(row).rule, '+')),
      p.modify.map((row) => h('div', { class: 'modpair' }, changeLine(ix, row.orig, '−'), changeLine(ix, rowRule(row).rule, '+'))),
      p.remove.map((row) => changeLine(ix, row.orig, '−'))),
    warns.length ? h('div', { class: 'alert' }, h('b', null, 'Check this first:'), h('ul', null, warns.map((w) => h('li', null, w)))) : null,
    h('div', { class: 'result' }),
    h('div', { class: 'actions' }, h('button', { type: 'button', class: 'btn', onclick: () => dlg.close() }, 'Back to editing'), applyBtn),
  );
  dlg.showModal();
}

async function apply(dlg, btn) {
  const e = S.edit;
  const p = pendingChanges();
  const strip = (row) => { const { rule } = rowRule(row); return { ...rule, target: ruleTarget(rule) }; };
  btn.disabled = true;
  btn.textContent = 'Applying…';
  const result = $('.result', dlg);
  try {
    const res = await api('apply', {
      body: {
        region: e.region, groupId: e.groupId, base: e.base,
        add: p.add.map(strip), modify: p.modify.map(strip), remove: p.remove.map((r) => r.id),
      },
    });
    S.edit = null;
    dlg.close();
    toast(`Applied ${res.steps.length} change${res.steps.length > 1 ? 's' : ''}.`);
    await loadRegion(e.region);
  } catch (err) {
    const steps = err.data?.steps || [];
    const partial = steps.some((s) => s.ok);
    result.replaceChildren(h('div', { class: 'alert' },
      h('b', null, err.status === 409 ? 'Not applied. ' : partial ? 'Partly applied. ' : 'Not applied. '), err.message,
      steps.length ? h('ul', null, steps.map((s) => h('li', { class: s.ok ? '' : 'bad' }, s.ok ? `✓ ${s.op} ${s.rule || ''}` : `✗ ${s.error}`))) : null));
    btn.textContent = 'Close';
    btn.disabled = false;
    btn.onclick = async () => {
      dlg.close();
      if (partial || err.status === 409) {
        S.edit = null;
        await loadRegion(e.region);
      }
    };
    if (partial) {
      S.edit = null;
      loadRegion(e.region);
    }
  }
}

function toast(text) {
  const t = h('div', { class: 'toast', role: 'status' }, text);
  document.body.append(t);
  setTimeout(() => t.remove(), 4000);
}

// ---------------------------------------------------------------- servers

function viewServers() {
  const q = S.q.trim().toLowerCase();
  const out = [regionErrors()];
  for (const region of shownRegions()) {
    const ix = S.ix[region];
    if (!ix) continue;
    const list = ix.resources.filter((r) => !q || [r.name, r.id, r.sub, r.item.privateIp, r.item.publicIp, r.item.host, ...r.groups.map((gid) => groupName(ix.groups.get(gid)))].filter(Boolean).join(' ').toLowerCase().includes(q));
    out.push(h('section', null,
      h('h2', null, regionName(region), h('span', { class: 'muted' }, ` ${region} · ${list.length}`)),
      list.length ? h('table', { class: 'list' },
        h('thead', null, h('tr', null, h('th', null, 'Name'), h('th', null, 'Address'), h('th', null, 'Groups'), h('th', null, 'Open to the internet'))),
        h('tbody', null, list.map((res) => {
          const link = itemLink(region, res.kind, res.id);
          const world = effectiveInbound(ix, res).filter(({ rule }) => isEveryone(parseCidr(rule.cidr4 || rule.cidr6)));
          return h('tr', { class: 'row', onclick: (e) => { if (!e.target.closest('a')) location.hash = link; } },
            h('td', null, h('a', { href: link, class: 'name' }, { instance: '🖥 ', db: '🛢 ', eni: '🔌 ' }[res.kind], res.name, res.thisServer ? ' (this server)' : ''), h('div', { class: 'id' }, res.id, res.sub ? ` · ${res.sub}` : '')),
            h('td', { class: 'mono small' }, [res.item.publicIp, res.item.privateIp, res.item.host].filter(Boolean).join(' · ')),
            h('td', null, h('div', { class: 'chips' }, res.groups.map((gid) => h('a', { class: 'tag group', href: `#/g/${region}/${gid}` }, groupName(ix.groups.get(gid)) || gid)))),
            h('td', null, world.length ? [...new Set(world.map(({ rule }) => formatPorts(rule)))].map((t) => h('span', { class: 'port world' }, t)) : h('span', { class: 'muted' }, 'nothing')));
        }))) : h('p', { class: 'muted pad' }, 'Nothing here.'),
    ));
  }
  return out;
}

function viewResource(region, kind, id) {
  if (kind === 'db') return viewDb(region, id);
  return viewItem(kind, region, id);
}

/** "Who can connect": inbound rules from all of a resource's groups. */
function inboundSection(region, ix, res) {
  const rows = effectiveInbound(ix, res);
  return h('section', { class: 'rules' },
    h('h2', null, 'Who can connect', h('span', { class: 'muted' }, ' · inbound rules from all its groups combined')),
    rows.length ? h('table', { class: 'list' },
      h('thead', null, h('tr', null, h('th', null, 'Port'), h('th', null, 'From'), h('th', null, 'Description'), h('th', null, 'Via group'))),
      h('tbody', null, rows.map(({ rule, group }) => h('tr', { class: isEveryone(parseCidr(rule.cidr4 || rule.cidr6)) ? 'world' : '' },
        h('td', { class: 'nowrap' }, formatPorts(rule)),
        h('td', null, targetCell(ix, rule), expiresChip(rule)),
        h('td', null, rule.description || h('span', { class: 'muted' }, '—')),
        h('td', null, h('a', { href: `#/g/${region}/${group.id}#rule-${rule.id}`, class: 'tag group' }, groupName(group))))))) :
      h('p', { class: 'muted pad' }, 'Nothing can connect to it.'));
}

/** Ports of an instance open to the whole internet, as short labels. */
function worldPorts(ix, instanceId) {
  const res = ix.resources.find((r) => r.kind === 'instance' && r.id === instanceId);
  if (!res) return [];
  const world = effectiveInbound(ix, res).filter(({ rule }) => isEveryone(parseCidr(rule.cidr4 || rule.cidr6)));
  return [...new Set(world.map(({ rule }) => formatPorts(rule)))];
}

// ---------------------------------------------------------------- warnings & log

function viewWarnings() {
  const out = [regionErrors()];
  let any = false;
  for (const region of shownRegions()) {
    const ix = S.ix[region];
    if (!ix || !(ix.warnings.length + ix.ec2Warnings.length + ix.rdsWarnings.length)) continue;
    const dbRows = rdsWarningRows(region, ['db', 'dbpg', 'dbog', 'dbri']);
    const riRows = rdsWarningRows(region, ['ri']);
    any = true;
    out.push(h('section', null, h('h2', null, regionName(region)),
      ix.warnings.length ? h('h3', null, 'Security groups') : null,
      ix.warnings.length ? h('table', { class: 'list' }, h('tbody', null, ix.warnings.map((w) => {
        const g = ix.groups.get(w.groupId);
        const r = w.ruleId && (ix.rulesByGroup.get(w.groupId) || []).find((x) => x.id === w.ruleId);
        return h('tr', null,
          h('td', null, h('span', { class: `badge ${w.level}` }, w.level === 'info' ? 'tidy-up' : w.level)),
          h('td', null, h('a', { href: `#/g/${region}/${w.groupId}`, class: 'name' }, groupName(g))),
          h('td', null, w.text, r ? h('div', { class: 'muted small' }, `${formatPorts(r)} ${r.egress ? 'to' : 'from'} ${ruleTarget(r)}`) : null));
      }))) : null,
      ix.ec2Warnings.length ? [h('h3', { class: 'gap' }, 'Instances, storage and addresses'), h('table', { class: 'list' }, h('tbody', null, warningRows(region)))] : null,
      riRows.length ? [h('h3', { class: 'gap' }, 'EC2 reservations'), h('table', { class: 'list' }, h('tbody', null, riRows))] : null,
      dbRows.length ? [h('h3', { class: 'gap' }, 'Databases'), h('table', { class: 'list' }, h('tbody', null, dbRows))] : null));
  }
  if (!any && !S.loading.size) out.push(h('p', { class: 'pad' }, 'No warnings. 🎉'));
  return out;
}

let logCache = null;

function viewLog() {
  if (!logCache) {
    api('log').then((d) => { logCache = d.entries; render(); }, (e) => { logCache = { error: e.message }; render(); });
    return h('p', { class: 'muted pad' }, 'Loading…');
  }
  if (logCache.error) return h('div', { class: 'alert' }, logCache.error);
  if (!logCache.length) return h('p', { class: 'pad' }, 'No changes made through this site yet.');
  return h('section', null, h('h2', null, 'Changes made through this site', h('span', { class: 'muted' }, ' · newest first · changes made in the AWS console are in CloudTrail')),
    h('table', { class: 'list' },
      h('thead', null, h('tr', null, h('th', null, 'When'), h('th', null, 'Who'), h('th', null, 'Changed'), h('th', null, 'What'))),
      h('tbody', null, logCache.map((e) => {
        if (e.kind === 'ec2') {
          return h('tr', { class: e.ok ? '' : 'failed' },
            h('td', { class: 'nowrap' }, new Date(e.time).toLocaleString()),
            h('td', null, e.who?.passkey || e.who?.email || '—', h('div', { class: 'id' }, e.who?.ip || '')),
            h('td', null, logTarget(e)),
            h('td', null, logWhat(e)));
        }
        const g = S.ix[e.region]?.groups.get(e.groupId);
        return h('tr', { class: e.ok ? '' : 'failed' },
          h('td', { class: 'nowrap' }, new Date(e.time).toLocaleString()),
          h('td', null, e.who?.passkey || e.who?.email || '—', h('div', { class: 'id' }, e.who?.ip || '')),
          h('td', null, h('a', { href: `#/g/${e.region}/${e.groupId}` }, g ? groupName(g) : e.groupId), h('div', { class: 'id' }, regionName(e.region))),
          h('td', null, e.steps.map((s) => h('div', { class: `diff ${s.op === 'add' ? 'add' : s.op === 'remove' ? 'del' : s.op === 'error' ? 'del' : 'mod'}` },
            s.op === 'add' ? '+ ' : s.op === 'remove' ? '− ' : s.op === 'modify' ? '~ ' : '✗ ',
            s.op === 'modify' ? `${s.from} → ${s.rule}` : s.rule || s.error))));
      }))));
}

// ---------------------------------------------------------------- router

let lastHash = location.hash;

function route() {
  const parts = location.hash.replace(/^#\/?/, '').split('#')[0].split('/').map(decodeURIComponent);
  return parts;
}

function render() {
  if (!S.me) return;
  const [view, a, b, c] = route();
  const main = $('#main');
  const scroll = window.scrollY;
  let tab = 'instances'; // also the landing page (#/)
  let content;
  const routeOf = Object.fromEntries(Object.entries(LIST_ROUTES).map(([r, k]) => [k, r]));
  if (view === 'databases') { tab = view; content = viewDbList(); }
  else if (view === 'db-reserved') { tab = view; content = viewReserved('dbri'); }
  else if (view === 'reserved') { tab = view; content = viewReserved('ri'); }
  else if (view === 'param-groups') { tab = view; content = viewParamGroups(); }
  else if (view === 'option-groups') { tab = view; content = viewOptionGroups(); }
  else if (view === 'pg') { tab = 'param-groups'; content = viewParamGroup(a, b); }
  else if (view === 'og') { tab = 'option-groups'; content = viewOptionGroup(a, b); }
  else if (view === 'r' && b === 'db') { tab = 'databases'; content = viewDb(a, c); }
  else if (view === 'g') { tab = 'groups'; content = viewGroup(a, b); }
  else if (view === 'groups') { tab = 'groups'; content = viewGroups(); }
  else if (view === 'x') { tab = routeOf[a]; content = viewItem(a, b, c); }
  else if (view === 'r') { tab = routeOf[b] || 'instances'; content = viewResource(a, b, c); }
  else if (view === 'servers') { tab = 'instances'; content = viewServers(); }
  else if (LIST_ROUTES[view]) { tab = view; content = viewList(LIST_ROUTES[view]); }
  else if (view === 'warnings') { tab = 'warnings'; content = viewWarnings(); }
  else if (view === 'log') { tab = 'log'; content = viewLog(); }
  else content = viewList(LIST_ROUTES.instances);
  if (RDS_ROUTES[tab] && tab !== 'reserved') S.svc = 'rds';
  else if (!['groups', 'warnings', 'log'].includes(tab)) S.svc = 'ec2';
  renderChrome(tab);
  main.replaceChildren(...[content].flat(Infinity).filter(Boolean));
  sizeMeters(main);
  window.scrollTo(0, scroll);
}

window.addEventListener('hashchange', () => {
  const [view, a, b] = route();
  if (S.edit && !(view === 'g' && a === S.edit.region && b === S.edit.groupId)) {
    if (hasPendingChanges() && !confirm('You have unsaved rule changes. Leave and discard them?')) {
      history.replaceState(null, '', lastHash);
      return;
    }
    S.edit = null;
  }
  if (view === 'log') logCache = null;
  lastHash = location.hash;
  window.scrollTo(0, 0);
  render();
  const anchor = location.hash.split('#')[2];
  if (anchor) document.getElementById(anchor)?.scrollIntoView({ block: 'center' });
});

window.addEventListener('beforeunload', (e) => {
  if (S.edit && hasPendingChanges()) e.preventDefault();
});

$('#search').addEventListener('input', (e) => { S.q = e.target.value; render(); });
$('#refresh').addEventListener('click', () => {
  if (S.edit && hasPendingChanges() && !confirm('Reloading discards your unsaved changes. Continue?')) return;
  S.edit = null;
  logCache = null;
  loadAll();
});

// ---------------------------------------------------------------- sign-in

function timeText(epoch) {
  const d = new Date(epoch * 1000);
  const sameDay = d.toDateString() === new Date().toDateString();
  return d.toLocaleString([], sameDay ? { hour: '2-digit', minute: '2-digit' } : { weekday: 'short', hour: '2-digit', minute: '2-digit' });
}

/** Full-page panel used before the app starts (sign-in, passkey set-up). */
function gate(title, ...body) {
  document.body.classList.add('locked');
  $('#main').replaceChildren(h('section', { class: 'gate' }, h('h1', null, title), ...body));
}

function gateButton(label, run) {
  const msg = h('div', { class: 'gate-msg', role: 'status' });
  const btn = h('button', {
    type: 'button', class: 'btn primary', autofocus: true,
    onclick: async () => {
      btn.disabled = true;
      msg.replaceChildren('Waiting for your password manager…');
      try {
        await run();
      } catch (e) {
        msg.replaceChildren(h('div', { class: 'alert' }, passkeyError(e)));
        btn.disabled = false;
      }
    },
  }, label);
  return [btn, msg];
}

function noPasskeySupport() {
  return passkeysSupported() ? null : h('div', { class: 'alert' }, 'This browser does not support passkeys.');
}

function signInScreen(st) {
  if (!st.hasPasskeys) {
    gate('No passkey set up yet',
      h('p', null, 'This page opens only with a passkey. Add the first one from the server:'),
      h('pre', { class: 'mono' }, 'sudo -u sgadmin php /home/aws/sg-admin/bin/passkey.php add "1Password"'),
      h('p', { class: 'muted' }, 'It prints a one-time link. Open it in this browser and your password manager saves the passkey.'));
    return;
  }
  gate('Sign in',
    h('p', null, 'Use the passkey saved in your password manager. A sign-in lasts a day.'),
    noPasskeySupport(),
    ...gateButton('Sign in with passkey', async () => { await signIn(api); start(); }));
  $('.gate .btn')?.focus();
}

function enrollScreen(token) {
  // Take the one-time token out of the address bar and history.
  history.replaceState(null, '', `${location.pathname}#/`);
  gate('Add a passkey',
    h('p', null, 'Your password manager will offer to save a new passkey for this site. After that, the passkey is how you sign in here.'),
    h('p', { class: 'muted' }, 'This link works once and only for a few minutes.'),
    noPasskeySupport(),
    ...gateButton('Create passkey', async () => {
      const res = await enroll(api, token);
      toast(`Passkey “${res.name}” saved. You are signed in.`);
      start();
    }));
  $('.gate .btn')?.focus();
}

let signingIn = null;
/** Asks for the passkey in a dialog over the page; resolves once signed in. */
function askSignIn() {
  return (signingIn ??= new Promise((resolve) => {
    const dlg = $('#auth-dialog');
    const [btn, msg] = gateButton('Sign in with passkey', async () => {
      const res = await signIn(api);
      if (S.me) S.me.expires = res.expires;
      dlg.close();
      resolve();
    });
    dlg.replaceChildren(
      h('h2', null, 'Sign in again'),
      h('p', null, 'Your sign-in has ended (it lasts a day). Use your passkey to carry on; nothing you were doing is lost.'),
      h('div', { class: 'actions' }, btn), msg);
    dlg.oncancel = (e) => e.preventDefault(); // Esc would leave requests waiting
    dlg.showModal();
    btn.focus();
  }).finally(() => { signingIn = null; }));
}

async function signOut() {
  if (S.edit && hasPendingChanges() && !confirm('Signing out discards your unsaved changes. Continue?')) return;
  S.edit = null;
  try { await api('logout', { body: {} }); } catch { /* the cookie is cleared either way */ }
  location.hash = '#/';
  location.reload();
}

function demoBanner() {
  document.body.prepend(h('div', { class: 'demo-banner', role: 'note' },
    h('b', null, 'Demo'), ' · made-up data, nothing here touches AWS. Your changes stay in this browser. ',
    h('button', {
      type: 'button', class: 'btn small',
      onclick: () => { if (confirm('Put the demo back to its starting data?')) { DEMO.reset(); location.reload(); } },
    }, 'Reset demo'), ' ',
    h('a', { href: 'https://github.com/HankLloydRight/Better-AWS-Admin' }, 'Source on GitHub')));
}

// Demo only: links to the AWS console are switched off. Their address is
// removed (so no click, middle-click or "open in new tab" can reach AWS) and
// hover, focus or click shows a small "Currently in Demo Mode" note instead.
function demoConsoleLinks() {
  const AWS = 'a[href*=".console.aws.amazon.com"]', SEL = 'a.demo-off';
  const disable = (root) => {
    const found = root.matches?.(AWS) ? [root] : [...(root.querySelectorAll?.(AWS) || [])];
    for (const a of found) {
      a.removeAttribute('href'); a.removeAttribute('target');
      a.classList.add('demo-off');
      a.setAttribute('aria-disabled', 'true'); a.setAttribute('tabindex', '0'); a.setAttribute('role', 'link');
      a.removeAttribute('title');
    }
  };
  disable(document.body);
  new MutationObserver((list) => { for (const m of list) for (const n of m.addedNodes) if (n.nodeType === 1) disable(n); })
    .observe(document.body, { childList: true, subtree: true });

  const pop = h('div', { class: 'demo-pop', role: 'tooltip' }, 'Currently in Demo Mode');
  pop.hidden = true;
  document.body.append(pop);
  let timer = 0;
  const show = (a) => {
    clearTimeout(timer);
    pop.hidden = false;
    const r = a.getBoundingClientRect(), w = pop.offsetWidth, ht = pop.offsetHeight;
    const above = r.top - ht - 8 >= 0;
    pop.classList.toggle('below', !above);
    pop.style.top = `${Math.round(above ? r.top - ht - 8 : r.bottom + 8)}px`;
    pop.style.left = `${Math.round(Math.min(Math.max(8, r.left + r.width / 2 - w / 2), innerWidth - w - 8))}px`;
  };
  const hide = () => { pop.hidden = true; };
  const flash = (a) => { show(a); timer = setTimeout(hide, 1800); };
  document.addEventListener('click', (e) => {
    const a = e.target.closest?.(SEL);
    if (a) { e.preventDefault(); e.stopPropagation(); flash(a); }
  }, true);
  document.addEventListener('keydown', (e) => {
    const a = e.target.closest?.(SEL);
    if (a && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); flash(a); }
  });
  for (const [on, off] of [['mouseover', 'mouseout'], ['focusin', 'focusout']]) {
    document.addEventListener(on, (e) => { const a = e.target.closest?.(SEL); if (a) show(a); });
    document.addEventListener(off, (e) => { if (e.target.closest?.(SEL)) { clearTimeout(timer); hide(); } });
  }
  addEventListener('scroll', hide, true);
}

async function boot() {
  if (DEMO) { demoBanner(); demoConsoleLinks(); }
  const m = location.hash.match(/^#\/enroll\/([A-Za-z0-9_-]{20,})$/);
  if (m) return enrollScreen(m[1]);
  let st;
  try {
    st = await api('auth-status');
  } catch (e) {
    $('#main').replaceChildren(h('div', { class: 'alert' }, `Could not start: ${e.message}`));
    return;
  }
  if (!st.signedIn) return signInScreen(st);
  return start();
}

async function start() {
  document.body.classList.remove('locked');
  $('#main').replaceChildren(h('p', { class: 'muted pad' }, 'Loading…'));
  try {
    S.me = await api('whoami');
  } catch (e) {
    $('#main').replaceChildren(h('div', { class: 'alert' }, `Could not start: ${e.message}`));
    return;
  }
  if (S.region !== 'all' && !S.me.regions[S.region]) S.region = 'all';
  render();
  api('identity').then((d) => { S.identity = d; render(); }, () => {});
  loadAll();
}

initEc2({ h, api, S, render, regionName, shownRegions, regionErrors, toast, loadRegion, $, groupName, inboundSection, worldPorts });
initRds({ h, api, S, render, regionName, shownRegions, regionErrors, groupName, inboundSection });
initCharts({ h, api });
initCost({ h, api, S, render });
boot();
