// EC2 pages: lists and detail pages for instances, AMIs, volumes, snapshots,
// Elastic IPs, key pairs and network interfaces, each showing names instead
// of ids and how everything links together. Changes are limited to the Name
// and Description tags, blank descriptions, and start / stop / reboot.
import {
  KINDS, getItem, itemsOf, displayName, nameTag, ownName, descriptionOf, ec2SearchText,
  consoleUrl, volumeCost, day,
} from './ec2model.js';
import { costBox, costChart } from './cost.js';

let D; // helpers from app.js: h, api, S, render, regionName, shownRegions, regionErrors, toast, loadRegion, $, groupName, inboundSection, worldPorts

export function initEc2(deps) {
  D = deps;
}

/** Route name of each list page, and back. */
export const LIST_ROUTES = { instances: 'instance', amis: 'image', volumes: 'volume', snapshots: 'snapshot', eips: 'address', keys: 'keypair', enis: 'eni' };
const ROUTE_OF = Object.fromEntries(Object.entries(LIST_ROUTES).map(([r, k]) => [k, r]));
ROUTE_OF.group = '';

export function itemLink(region, kind, id) {
  if (kind === 'group') return `#/g/${region}/${id}`;
  if (kind === 'db') return `#/r/${region}/db/${encodeURIComponent(id)}`;
  return `#/x/${kind}/${region}/${encodeURIComponent(id)}`;
}

const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
const gib = (n) => `${n} GiB`;
const when = (iso) => (iso ? new Date(iso).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' }) : '');

// ---------------------------------------------------------------- small parts

/** A link to an item, by name. Missing items show their id and why. */
export function chip(ix, kind, id, missingNote = 'not found') {
  const { h } = D;
  if (!id) return null;
  const it = getItem(ix, kind, id);
  const icon = KINDS[kind]?.icon || '';
  if (!it) return h('span', { class: 'tag unknown', title: missingNote }, `${icon} ${id} (${missingNote})`);
  const n = displayName(ix, kind, it);
  const self = kind === 'instance' && isSelf(ix, it);
  return h('a', { class: `tag ${kind}${n.suggested ? ' suggested' : ''}${self ? ' self' : ''}`, href: itemLink(ix.region, kind, id), title: `${id}${n.suggested ? ` · suggested name (${n.why})` : ''}` },
    `${icon} ${n.text}`, self ? ' (this server)' : '');
}

export function stateBadge(state) {
  const cls = { running: 'good', 'in-use': 'good', available: 'good', completed: 'good', attached: 'good',
    stopped: 'off', stopping: 'busy', pending: 'busy', active: 'good', retired: 'off', 'payment-pending': 'busy', 'payment-failed': 'high', 'backing-up': 'busy', modifying: 'busy', rebooting: 'busy', starting: 'busy', 'storage-optimization': 'busy', upgrading: 'busy', creating: 'busy', deleting: 'busy', 'shutting-down': 'busy', error: 'high', failed: 'high', deregistered: 'off' }[state] || 'info';
  return D.h('span', { class: `badge state ${cls}` }, state || '—');
}

function nameCell(ix, kind, item, sub) {
  const { h } = D;
  const n = displayName(ix, kind, item);
  return [
    h('a', { href: itemLink(ix.region, kind, item.id), class: `name${n.suggested ? ' suggested' : ''}${n.isId ? ' noname' : ''}` }, n.isId ? '(no name)' : n.text),
    n.suggested ? h('span', { class: 'sugg', title: `Suggested from its links: ${n.why}. Not saved in AWS yet.` }, 'suggested') : null,
    isSelf(ix, item) && kind === 'instance' ? h('span', { class: 'tag self' }, 'runs this site') : null,
    h('div', { class: 'id' }, item.id, sub ? ` · ${sub}` : ''),
  ];
}

export function isSelf(ix, inst) {
  if (!inst) return false;
  if (D.S.me?.selfInstanceId && inst.id === D.S.me.selfInstanceId) return true;
  return !!ix.resources.find((r) => r.kind === 'instance' && r.id === inst.id)?.thisServer;
}

function consoleButton(region, kind, item, label = 'Open in AWS ↗') {
  return D.h('a', { class: 'btn', href: consoleUrl(region, kind, item.id, item), target: '_blank', rel: 'noopener noreferrer', title: 'Opens the AWS console in a new tab' }, label);
}

function muted(t) {
  return D.h('span', { class: 'muted' }, t);
}

// ---------------------------------------------------------------- lists

function columns(kind) {
  const { h } = D;
  const ec = (ix) => ix.ec2;
  const C = (label, cell, sort, cls) => ({ label, cell, sort, cls });
  switch (kind) {
    case 'instance': return [
      C('State', (ix, i) => stateBadge(i.state), (ix, i) => i.state),
      C('Type', (ix, i) => h('span', { class: 'mono small' }, i.type), (ix, i) => i.type),
      C('Addresses', (ix, i) => h('div', { class: 'mono small' }, [i.publicIp, i.privateIp].filter(Boolean).join(' · ')), (ix, i) => i.publicIp || i.privateIp || ''),
      C('Disks', (ix, i) => {
        const d = ec(ix).disksByInstance.get(i.id) || [];
        return d.length ? h('div', { class: 'chips' }, d.map((x) => chip(ix, 'volume', x.volumeId))) : muted('none');
      }, (ix, i) => (ec(ix).disksByInstance.get(i.id) || []).length),
      C('Security groups', (ix, i) => h('div', { class: 'chips' }, i.groups.map((g) => chip(ix, 'group', g))), (ix, i) => i.groups.map((g) => D.groupName(ix.groups.get(g))).join()),
      C('Open to the internet', (ix, i) => {
        const p = D.worldPorts(ix, i.id);
        return p.length ? p.map((t) => h('span', { class: 'port world' }, t)) : muted('nothing');
      }, (ix, i) => D.worldPorts(ix, i.id).length),
      C('Launched', (ix, i) => h('span', { class: 'small nowrap' }, day(i.launchTime)), (ix, i) => i.launchTime || ''),
    ];
    case 'image': return [
      C('AMI name', (ix, a) => h('span', { class: 'small' }, a.tags?.Name && a.amiName !== a.tags.Name ? a.amiName : ''), (ix, a) => a.amiName),
      C('Created', (ix, a) => h('span', { class: 'small nowrap' }, day(a.creationDate)), (ix, a) => a.creationDate || ''),
      C('Disks', (ix, a) => h('div', { class: 'chips' }, (a.blockDevices || []).filter((b) => b.snapshotId).map((b) => chip(ix, 'snapshot', b.snapshotId, `${b.size ?? '?'} GiB, not owned or gone`))), (ix, a) => (a.blockDevices || []).length),
      C('Made from', (ix, a) => chip(ix, 'instance', ec(ix).sourceInstance.get(a.id), 'instance gone') || muted('—'), (ix, a) => ec(ix).sourceInstance.get(a.id) || ''),
      C('Instances running it', (ix, a) => {
        const l = ec(ix).instancesByImage.get(a.id) || [];
        return l.length ? h('div', { class: 'chips' }, l.map((i) => chip(ix, 'instance', i.id))) : muted('none');
      }, (ix, a) => (ec(ix).instancesByImage.get(a.id) || []).length),
      C('State', (ix, a) => stateBadge(a.state), (ix, a) => a.state),
    ];
    case 'volume': return [
      C('Size', (ix, v) => h('span', { class: 'nowrap' }, `${gib(v.size)} ${v.type}`), (ix, v) => v.size, 'num'),
      C('Attached to', (ix, v) => {
        const a = ec(ix).attachment.get(v.id);
        return a ? [chip(ix, 'instance', a.instanceId), h('span', { class: 'mono small' }, a.device), a.root ? muted(' root') : null] : stateBadge(v.state);
      }, (ix, v) => ec(ix).attachment.get(v.id)?.instanceId || ''),
      C('Made from', (ix, v) => (v.snapshotId ? chip(ix, 'snapshot', v.snapshotId, 'snapshot gone') : muted('blank')), (ix, v) => v.snapshotId || ''),
      C('Snapshots', (ix, v) => {
        const l = ec(ix).snapsByVolume.get(v.id) || [];
        return l.length ? h('span', { class: 'small' }, `${l.length} · latest ${day(l[0].startTime)}`) : muted('none');
      }, (ix, v) => (ec(ix).snapsByVolume.get(v.id) || []).length),
      C('Encrypted', (ix, v) => (v.encrypted ? 'yes' : h('span', { class: 'warn-text' }, 'no')), (ix, v) => v.encrypted),
      C('Created', (ix, v) => h('span', { class: 'small nowrap' }, day(v.createTime)), (ix, v) => v.createTime || ''),
    ];
    case 'snapshot': return [
      C('Taken', (ix, s) => h('span', { class: 'small nowrap' }, day(s.startTime)), (ix, s) => s.startTime || ''),
      C('Size', (ix, s) => h('span', { class: 'nowrap' }, gib(s.size)), (ix, s) => s.size, 'num'),
      C('Of volume', (ix, s) => (s.volumeId ? chip(ix, 'volume', s.volumeId, 'deleted') : muted('—')), (ix, s) => s.volumeId || ''),
      C('Instance', (ix, s) => {
        const a = s.volumeId && ec(ix).attachment.get(s.volumeId);
        return a ? chip(ix, 'instance', a.instanceId) : null;
      }, (ix, s) => (s.volumeId && ec(ix).attachment.get(s.volumeId)?.instanceId) || ''),
      C('Used by AMI', (ix, s) => h('div', { class: 'chips' }, (ec(ix).imageDisks.get(s.id) || []).map((d) => chip(ix, 'image', d.image.id))), (ix, s) => (ec(ix).imageDisks.get(s.id) || []).length),
      C('Description', (ix, s) => {
        const d = descriptionOf('snapshot', s);
        return d.text ? h('span', { class: 'small' }, d.text, d.tag ? muted(' (tag)') : '') : muted('—');
      }, (ix, s) => descriptionOf('snapshot', s).text),
    ];
    case 'address': return [
      C('Public IP', (ix, a) => h('span', { class: 'mono' }, a.publicIp), (ix, a) => a.publicIp),
      C('Attached to', (ix, a) => (a.instanceId ? chip(ix, 'instance', a.instanceId) : a.eniId ? chip(ix, 'eni', a.eniId) : h('span', { class: 'warn-text' }, 'nothing')), (ix, a) => a.instanceId || a.eniId || ''),
      C('Private IP', (ix, a) => h('span', { class: 'mono small' }, a.privateIp || ''), (ix, a) => a.privateIp || ''),
    ];
    case 'keypair': return [
      C('Type', (ix, k) => k.type, (ix, k) => k.type),
      C('Used by', (ix, k) => {
        const l = ec(ix).instancesByKey.get(k.name) || [];
        return l.length ? h('div', { class: 'chips' }, l.map((i) => chip(ix, 'instance', i.id))) : muted('no instance here');
      }, (ix, k) => (ec(ix).instancesByKey.get(k.name) || []).length),
      C('Created', (ix, k) => h('span', { class: 'small nowrap' }, day(k.createTime)), (ix, k) => k.createTime || ''),
    ];
    case 'eni': return [
      C('Attached to', (ix, n) => (n.instanceId ? [chip(ix, 'instance', n.instanceId), muted(` eth${n.deviceIndex ?? 0}`)] : n.requesterManaged ? muted('AWS service') : n.status === 'available' ? h('span', { class: 'warn-text' }, 'nothing') : muted('—')), (ix, n) => n.instanceId || ''),
      C('Addresses', (ix, n) => {
        const eip = ix.ec2.addrByEni.get(n.id);
        return h('div', { class: 'mono small' }, [n.privateIp, eip ? null : n.publicIp].filter(Boolean).join(' · '), eip ? [' · ', chip(ix, 'address', eip.id)] : null);
      }, (ix, n) => n.privateIp || ''),
      C('Security groups', (ix, n) => h('div', { class: 'chips' }, n.groups.map((g) => chip(ix, 'group', g))), (ix, n) => n.groups.length),
      C('Subnet', (ix, n) => h('span', { class: 'small' }, subnetText(ix, n.subnetId)), (ix, n) => subnetText(ix, n.subnetId)),
      C('Type', (ix, n) => h('span', { class: 'small' }, n.type), (ix, n) => n.type),
    ];
    default: return [];
  }
}

function subnetText(ix, id) {
  const s = id && ix.ec2.subnets.get(id);
  return s ? `${s.name || s.id} ${s.cidr}` : id || '';
}

const DEFAULT_SORT = { snapshot: { i: 1, dir: -1 }, image: { i: 2, dir: -1 } };

export function viewList(kind) {
  const { h, S } = D;
  const q = S.q.trim().toLowerCase();
  const cols = [{ label: 'Name', cell: null, sort: (ix, it) => displayName(ix, kind, it).text.toLowerCase() }, ...columns(kind)];
  const sort = S.sort[kind] || DEFAULT_SORT[kind] || { i: 0, dir: 1 };
  const canSuggest = ['volume', 'snapshot', 'eni', 'address'].includes(kind);
  const out = [D.regionErrors(),
    h('div', { class: 'listbar' },
      h('label', { class: 'check' }, h('input', { type: 'checkbox', checked: S.unnamedOnly, onchange: (e) => { S.unnamedOnly = e.target.checked; D.render(); } }), ' Unnamed only'),
      h('span', { class: 'muted small' }, kind === 'image' ? 'AMIs this account owns. ' : '', canSuggest ? 'Names in italics are suggested from what the item is linked to; they are not saved in AWS until you save them.' : ''))];
  for (const region of D.shownRegions()) {
    const ix = S.ix[region];
    if (!ix) {
      if (S.loading.has(region)) out.push(h('section', null, h('h2', null, D.regionName(region)), muted('Loading…')));
      continue;
    }
    let items = itemsOf(ix, kind).filter((it) => !q || ec2SearchText(ix, kind, it).includes(q));
    if (S.unnamedOnly) items = items.filter((it) => !nameTag(kind, it));
    const key = cols[sort.i]?.sort || cols[0].sort;
    items = items.map((it) => [key(ix, it), it]).sort((a, b) => (a[0] > b[0] ? 1 : a[0] < b[0] ? -1 : 0) * sort.dir).map((x) => x[1]);
    const unnamed = canSuggest ? itemsOf(ix, kind).filter((it) => !nameTag(kind, it) && displayName(ix, kind, it).suggested) : [];
    const failed = ix.raw.warnings.filter((w) => w.includes(opName(kind)));
    out.push(h('section', null,
      h('div', { class: 'sechead' },
        h('h2', null, D.regionName(region), muted(` ${region} · ${items.length}`)),
        unnamed.length ? h('button', { type: 'button', class: 'btn small', onclick: () => bulkNameDialog(region, kind, unnamed) }, `Name ${plural(unnamed.length, 'unnamed ' + KINDS[kind].label.toLowerCase())} from suggestions…`) : null),
      failed.map((w) => h('div', { class: 'alert soft' }, w, h('div', { class: 'small' }, 'The AWS key may need the new permissions in iam-policy.json.'))),
      items.length ? h('table', { class: 'list' },
        h('thead', null, h('tr', null, cols.map((c, i) => h('th', { class: `sortable${c.cls ? ` ${c.cls}` : ''}`, onclick: () => { S.sort[kind] = { i, dir: sort.i === i ? -sort.dir : 1 }; D.render(); } }, c.label, sort.i === i ? (sort.dir > 0 ? ' ▲' : ' ▼') : '')))),
        h('tbody', null, items.map((it) => {
          const link = itemLink(region, kind, it.id);
          const ws = ix.ec2Warnings.filter((w) => w.kind === kind && w.id === it.id && w.level !== 'info');
          return h('tr', { class: 'row', onclick: (e) => { if (!e.target.closest('a, button')) location.hash = link; } },
            h('td', null, nameCell(ix, kind, it), ws.length ? h('div', null, ws.map((w) => h('span', { class: 'badge medium', title: w.text }, w.text.replace(/ \(.*/, '')))) : null),
            cols.slice(1).map((c) => h('td', { class: c.cls || '' }, c.cell(ix, it))));
        }))) : h('p', { class: 'muted pad' }, q || S.unnamedOnly ? 'Nothing matches.' : 'None here.'),
    ));
  }
  return out;
}

function opName(kind) {
  return { instance: 'DescribeInstances', image: 'DescribeImages', volume: 'DescribeVolumes', snapshot: 'DescribeSnapshots', address: 'DescribeAddresses', keypair: 'DescribeKeyPairs', eni: 'DescribeNetworkInterfaces' }[kind];
}

// ---------------------------------------------------------------- trees

export const N = (label, kids = []) => ({ label: [label].flat(), kids: kids.filter(Boolean) });

/** Draws nested nodes as an indented text tree, every item a link. */
export function tree(root) {
  const { h } = D;
  const lines = [];
  const walk = (node, prefix, last, isRoot) => {
    lines.push(h('div', { class: 'tl' }, h('span', { class: 'tp' }, isRoot ? '' : `${prefix}${last ? '└─ ' : '├─ '}`), h('span', { class: 'tn' }, node.label)));
    const next = isRoot ? '' : `${prefix}${last ? '   ' : '│  '}`;
    node.kids.forEach((k, i) => walk(k, next, i === node.kids.length - 1, false));
  };
  walk(root, '', true, true);
  return h('div', { class: 'tree' }, lines);
}

const MAX_KIDS = 25;
function capped(nodes, more) {
  if (nodes.length <= MAX_KIDS) return nodes;
  return [...nodes.slice(0, MAX_KIDS), N(muted(`… ${nodes.length - MAX_KIDS} more${more ? ` (${more})` : ''}`))];
}

function snapLine(ix, s) {
  return [chip(ix, 'snapshot', s.id), muted(` ${day(s.startTime)} · ${gib(s.size)}`)];
}

function volumeNode(ix, d, withSnaps = 3) {
  const v = ix.ec2.volumes.get(d.volumeId);
  const snaps = ix.ec2.snapsByVolume.get(d.volumeId) || [];
  const label = [h0('code', d.device), ' ', chip(ix, 'volume', d.volumeId, 'not visible'), v ? muted(` · ${gib(v.size)} ${v.type}${v.encrypted ? '' : ' · not encrypted'}${d.root ? ' · root' : ''}`) : null,
    muted(snaps.length ? ` · ${plural(snaps.length, 'snapshot')}, latest ${day(snaps[0].startTime)}` : ' · no snapshots')];
  return N(label, snaps.slice(0, withSnaps).map((s) => N(snapLine(ix, s))).concat(snaps.length > withSnaps ? [N(h0('a', { href: itemLink(ix.region, 'volume', d.volumeId) }, `… all ${snaps.length} snapshots`))] : []));
}

function h0(tag, a, ...k) {
  return typeof a === 'string' ? D.h(tag, null, a, ...k) : D.h(tag, a, ...k);
}

function eniNode(ix, n, showInstance) {
  const eip = ix.ec2.addrByEni.get(n.id);
  const vpc = ix.vpcs.get(n.vpcId);
  return N([showInstance ? null : h0('code', `eth${n.deviceIndex ?? 0}`), ' ', chip(ix, 'eni', n.id), muted(` · ${n.privateIp || ''}`),
    eip ? [muted(' · Elastic IP '), chip(ix, 'address', eip.id)] : n.publicIp ? muted(` · public ${n.publicIp}`) : null], [
    showInstance && n.instanceId ? N(['Attached to ', chip(ix, 'instance', n.instanceId), muted(` as eth${n.deviceIndex ?? 0}`)]) : null,
    N(['Security groups ', n.groups.length ? n.groups.map((g) => chip(ix, 'group', g)) : muted('none')]),
    N(['Subnet ', muted(subnetText(ix, n.subnetId) || '—'), ' · VPC ', muted(vpc ? `${vpc.name || vpc.id} ${vpc.cidrs.join(', ')}` : n.vpcId || '—')]),
  ]);
}

function rootLabel(ix, kind, item, extra) {
  const n = displayName(ix, kind, item);
  return [h0('b', `${KINDS[kind].icon} ${n.isId ? '(no name)' : n.text}`), muted(extra ? ` (${extra})` : '')];
}

function treeFor(ix, kind, it) {
  const e = ix.ec2;
  switch (kind) {
    case 'instance': {
      const disks = e.disksByInstance.get(it.id) || [];
      const enis = e.enisByInstance.get(it.id) || [];
      const made = e.imagesFromInstance.get(it.id) || [];
      const key = it.keyName && e.keyByName.get(it.keyName);
      const size = disks.reduce((t, d) => t + (e.volumes.get(d.volumeId)?.size || 0), 0);
      return N(rootLabel(ix, kind, it, [it.state, it.type, it.az].filter(Boolean).join(' · ')), [
        N(['AMI ', chip(ix, 'image', it.imageId, 'deregistered or not shared'), muted(it.launchTime ? ` · launched ${day(it.launchTime)}` : '')]),
        it.keyName ? N(['Key pair ', key ? chip(ix, 'keypair', key.id) : h0('span', { class: 'tag unknown' }, `${it.keyName} (deleted)`)]) : N(muted('No key pair')),
        N(['Disks', muted(` · ${disks.length}, ${gib(size)}`)], disks.map((d) => volumeNode(ix, d))),
        N(['Network'], enis.length ? enis.map((n) => eniNode(ix, n, false)) : [N(['Security groups ', it.groups.map((g) => chip(ix, 'group', g))])]),
        made.length ? N(['AMIs made from it', muted(` · ${made.length}`)], capped(made.map((a) => N([chip(ix, 'image', a.id), muted(` ${day(a.creationDate)}`)])))) : null,
      ]);
    }
    case 'image': {
      const src = e.sourceInstance.get(it.id);
      const users = e.instancesByImage.get(it.id) || [];
      return N(rootLabel(ix, kind, it, [it.state, day(it.creationDate)].filter(Boolean).join(' · ')), [
        src ? N(['Made from instance ', chip(ix, 'instance', src, 'terminated')]) : null,
        N(['Disks'], (it.blockDevices || []).map((b) => {
          const s = b.snapshotId && e.snapshots.get(b.snapshotId);
          return N([h0('code', b.device), ' ', b.snapshotId ? chip(ix, 'snapshot', b.snapshotId, it.mine ? 'gone' : 'owned by someone else') : muted(b.type || 'instance store'), muted(b.size ? ` · ${gib(b.size)}` : '')],
            [s?.volumeId ? N(['taken of volume ', chip(ix, 'volume', s.volumeId, 'deleted')]) : null]);
        })),
        N(['Instances running it', muted(` · ${users.length}`)], capped(users.map((i) => N([chip(ix, 'instance', i.id), ' ', stateBadge(i.state)])))),
      ]);
    }
    case 'volume': {
      const a = e.attachment.get(it.id);
      const snap = it.snapshotId && e.snapshots.get(it.snapshotId);
      const snaps = e.snapsByVolume.get(it.id) || [];
      const madeFromKids = [];
      if (snap) {
        for (const d of e.imageDisks.get(snap.id) || []) madeFromKids.push(N(['disk of AMI ', chip(ix, 'image', d.image.id)]));
        if (snap.volumeId && snap.volumeId !== it.id) madeFromKids.push(N(['taken of volume ', chip(ix, 'volume', snap.volumeId, 'deleted')]));
      }
      return N(rootLabel(ix, kind, it, [`${gib(it.size)} ${it.type}`, it.state, it.az].join(' · ')), [
        a ? N(['Attached to ', chip(ix, 'instance', a.instanceId, 'not visible'), ' as ', h0('code', a.device), muted(`${a.root ? ' · root disk' : ''}${a.deleteOnTermination ? ' · deleted when the instance is terminated' : ''}`)]) : N(h0('span', { class: 'warn-text' }, `Not attached (about $${volumeCost(it).toFixed(2)} a month)`)),
        it.snapshotId ? N(['Made from snapshot ', chip(ix, 'snapshot', it.snapshotId, 'deleted')], madeFromKids) : N(muted('Made blank (not from a snapshot)')),
        N(['Snapshots of it', muted(` · ${snaps.length}`)], capped(snaps.map((s) => N(snapLine(ix, s))), 'see Snapshots, search for the volume id')),
      ]);
    }
    case 'snapshot': {
      const o = e.origin.get(it.id);
      const a = it.volumeId && e.attachment.get(it.volumeId);
      const vols = e.volsBySnapshot.get(it.id) || [];
      const amis = e.imageDisks.get(it.id) || [];
      return N(rootLabel(ix, kind, it, [day(it.startTime), gib(it.size), it.state].join(' · ')), [
        it.volumeId ? N(['Taken of volume ', chip(ix, 'volume', it.volumeId, 'deleted')], [
          a ? N(['which is attached to ', chip(ix, 'instance', a.instanceId), ' as ', h0('code', a.device)]) : null,
        ]) : o?.how === 'copy' ? N(['Copied from ', h0('code', o.sourceSnapshotId), muted(` in ${o.sourceRegion}`)]) : N(muted('Not linked to a volume (a copy, or made by AWS)')),
        amis.length ? N(['Disk of AMI'], amis.map((d) => N([chip(ix, 'image', d.image.id), ' as ', h0('code', d.device)]))) : null,
        !amis.length && o?.how === 'ami' ? N(['Made for AMI ', chip(ix, 'image', o.imageId, 'deregistered'), ' of instance ', chip(ix, 'instance', o.instanceId, 'terminated')]) : null,
        N(['Volumes made from it', muted(` · ${vols.length}`)], vols.map((v) => {
          const va = e.attachment.get(v.id);
          return N([chip(ix, 'volume', v.id), va ? [muted(' · on '), chip(ix, 'instance', va.instanceId)] : muted(' · not attached')]);
        })),
      ]);
    }
    case 'address': {
      const n = it.eniId && e.enis.get(it.eniId);
      return N(rootLabel(ix, kind, it, it.publicIp), [
        it.instanceId ? N(['Attached to instance ', chip(ix, 'instance', it.instanceId)]) : null,
        n ? eniNode(ix, n, true) : it.eniId ? N(['Network interface ', chip(ix, 'eni', it.eniId)]) : null,
        !it.instanceId && !it.eniId ? N(h0('span', { class: 'warn-text' }, 'Not attached to anything')) : null,
      ]);
    }
    case 'keypair': {
      const users = e.instancesByKey.get(it.name) || [];
      return N(rootLabel(ix, kind, it, it.type), [
        N(['Instances launched with it', muted(` · ${users.length}`)], users.map((i) => N([chip(ix, 'instance', i.id), ' ', stateBadge(i.state)]))),
      ]);
    }
    case 'eni': {
      const t = eniNode(ix, it, true);
      return N(rootLabel(ix, kind, it, [it.type, it.status].join(' · ')), [
        !it.instanceId ? N(['Used by ', muted(it.description || (it.requesterManaged ? 'an AWS service' : 'nothing'))]) : null,
        ...t.kids,
      ]);
    }
    default:
      return N(rootLabel(ix, kind, it));
  }
}

// ---------------------------------------------------------------- detail

function facts(ix, kind, it) {
  const vpc = (id) => { const v = ix.vpcs.get(id); return v ? `${v.name || (v.isDefault ? 'default VPC' : v.id)} · ${v.cidrs.join(', ')}` : id; };
  switch (kind) {
    case 'instance': return [['State', it.state], ['Type', it.type], ['Platform', [it.platform, it.arch].filter(Boolean).join(' · ')], ['Zone', it.az],
      ['Launched', when(it.launchTime)], ['Public IP', it.publicIp], ['Private IP', it.privateIp], ['IPv6', (it.ipv6 || []).join(', ')],
      ['IAM role', it.iamProfile], ['Subnet', subnetText(ix, it.subnetId)], ['VPC', vpc(it.vpcId)]];
    case 'image': return [['AMI name', it.amiName], ['State', it.state], ['Created', when(it.creationDate)],
      ['Owner', it.mine ? 'this account' : it.ownerAlias || it.ownerId], ['Platform', [it.platform, it.arch].filter(Boolean).join(' · ')],
      ['Root device', it.rootDevice], ['Public', it.public ? 'yes, anyone can launch it' : ''], ['Deprecated from', when(it.deprecationTime)]];
    case 'volume': return [['Size', gib(it.size)], ['Type', [it.type, it.iops ? `${it.iops} IOPS` : '', it.throughput ? `${it.throughput} MB/s` : ''].filter(Boolean).join(' · ')],
      ['State', it.state], ['Zone', it.az], ['Encrypted', it.encrypted ? 'yes' : 'no'], ['Created', when(it.createTime)], ['Cost', `about $${volumeCost(it).toFixed(2)} a month`]];
    case 'snapshot': return [['Taken', when(it.startTime)], ['Size', gib(it.size)], ['State', `${it.state}${it.progress && it.progress !== '100%' ? ` ${it.progress}` : ''}`],
      ['Encrypted', it.encrypted ? 'yes' : 'no'], ['Storage tier', it.tier]];
    case 'address': return [['Public IP', it.publicIp], ['Private IP', it.privateIp], ['Allocation id', it.id]];
    case 'keypair': return [['Key name', it.name], ['Type', it.type], ['Fingerprint', it.fingerprint], ['Created', when(it.createTime)]];
    case 'eni': return [['Type', it.type], ['Status', it.status], ['Private IP', it.privateIp], ['Public IP', it.publicIp], ['Subnet', subnetText(ix, it.subnetId)], ['Zone', it.az], ['VPC', vpc(it.vpcId)], ['Managed by AWS', it.requesterManaged ? 'yes' : '']];
    default: return [];
  }
}

function factList(ix, kind, it) {
  return D.h('dl', { class: 'kv' }, facts(ix, kind, it).filter(([, v]) => v).map(([k, v]) => [D.h('dt', null, k), D.h('dd', null, v)]));
}

const CONSOLE_ONLY = {
  instance: 'Terminate, resize, change protection, connect',
  image: 'Deregister, copy, share, launch',
  volume: 'Detach, attach, resize, delete, snapshot',
  snapshot: 'Delete, copy, create a volume or AMI',
  address: 'Associate, disassociate, release',
  keypair: 'Delete, import',
  eni: 'Attach, detach, delete, change groups',
  group: 'Delete, copy',
};

/** Header buttons for any item: rename, description, power, console. */
export function actions(region, kind, it) {
  const { h } = D;
  const ix = D.S.ix[region];
  const d = descriptionOf(kind, it);
  const descEditable = !d.text || d.tag;
  const btns = [h('button', { type: 'button', class: 'btn', onclick: () => renameDialog(region, kind, it) }, nameTag(kind, it) ? 'Rename' : 'Name it')];
  if (descEditable) btns.push(h('button', { type: 'button', class: 'btn', onclick: () => describeDialog(region, kind, it) }, d.text ? 'Edit description' : 'Add description'));
  if (kind === 'instance') {
    const self = isSelf(ix, it);
    if (it.state === 'stopped') btns.push(h('button', { type: 'button', class: 'btn', onclick: () => powerDialog(region, it, 'start') }, 'Start'));
    if (it.state === 'running') {
      for (const a of ['stop', 'reboot']) {
        btns.push(h('button', { type: 'button', class: 'btn', disabled: self, title: self ? 'This instance runs this site: use the AWS console' : '', onclick: () => powerDialog(region, it, a) }, a === 'stop' ? 'Stop' : 'Reboot'));
      }
    }
  }
  btns.push(consoleButton(region, kind, it));
  return h('div', { class: 'head-actions' }, btns);
}

export function consoleNote(region, kind, it) {
  if (!CONSOLE_ONLY[kind]) return null;
  return D.h('p', { class: 'muted small console-note' }, `${CONSOLE_ONLY[kind]}: `,
    D.h('a', { href: consoleUrl(region, kind, it.id, it), target: '_blank', rel: 'noopener noreferrer' }, 'in the AWS console ↗'), '. This site does not delete or detach anything.');
}

export function descriptionLine(kind, it) {
  const d = descriptionOf(kind, it);
  if (!d.text) return null;
  return D.h('p', { class: 'desc' }, d.text, d.tag ? D.h('span', { class: 'muted small', title: 'Saved in the Description tag, because AWS does not let you change this description' }, ' (Description tag)') : '');
}

export function viewItem(kind, region, id) {
  const { h, S } = D;
  if (!KINDS[kind] || kind === 'group') return h('p', { class: 'pad' }, 'Unknown page.');
  const ix = S.ix[region];
  if (!ix) return S.loading.has(region) ? muted('Loading…') : [D.regionErrors(), h('p', { class: 'pad' }, 'Region not loaded.')];
  const it = getItem(ix, kind, id);
  const back = h('a', { href: `#/${ROUTE_OF[kind]}` }, KINDS[kind].plural);
  if (!it) return [h('div', { class: 'crumbs' }, back, ' / ', D.regionName(region)), h('p', { class: 'pad' }, `${KINDS[kind].label} ${id} is not in ${D.regionName(region)} any more, or this account cannot see it. `, h('a', { href: consoleUrl(region, kind, id), target: '_blank', rel: 'noopener noreferrer' }, 'Look in the AWS console ↗'))];
  const n = displayName(ix, kind, it);
  const ws = ix.ec2Warnings.filter((w) => w.kind === kind && w.id === id);
  const res = kind === 'instance' ? ix.resources.find((r) => r.kind === 'instance' && r.id === id) : null;
  return [
    h('div', { class: 'crumbs' }, back, ' / ', D.regionName(region)),
    h('div', { class: 'head' },
      h('div', null,
        h('h1', null, `${KINDS[kind].icon} `, h('span', { class: n.suggested ? 'suggested' : '' }, n.isId ? '(no name)' : n.text),
          n.suggested ? h('span', { class: 'sugg', title: n.why }, 'suggested') : null,
          kind === 'instance' && isSelf(ix, it) ? h('span', { class: 'tag self' }, 'runs this site') : null),
        h('div', { class: 'id' }, h('code', null, it.id), n.suggested ? ` · not named in AWS; suggested because it is ${n.why}` : ''),
        descriptionLine(kind, it),
        kind === 'instance' ? factList(ix, kind, it) : null),
      kind === 'instance' ? h('div', { class: 'head-side' }, actions(region, kind, it), costBox(region, kind, it)) : actions(region, kind, it)),
    ws.map((w) => h('div', { class: `alert soft ${w.level}` }, w.text)),
    kind === 'instance' ? costChart(region, kind, it) : factList(ix, kind, it),
    h('section', null, h('h2', null, 'How it connects'), tree(treeFor(ix, kind, it))),
    res ? D.inboundSection(region, ix, res) : null,
    Object.keys(it.tags || {}).filter((k) => k !== 'Name' && k !== 'Description').length ? h('section', null, h('h2', null, 'Other tags'),
      h('dl', { class: 'kv' }, Object.entries(it.tags).filter(([k]) => k !== 'Name' && k !== 'Description').map(([k, v]) => [h('dt', null, k), h('dd', null, v)]))) : null,
    consoleNote(region, kind, it),
  ];
}

// ---------------------------------------------------------------- dialogs

function dialog(title, body, okLabel, run) {
  const { h, $ } = D;
  const dlg = $('#dialog');
  const result = h('div', { class: 'result' });
  const ok = h('button', { type: 'submit', class: 'btn primary' }, okLabel);
  const form = h('form', {
    method: 'dialog',
    onsubmit: async (e) => {
      e.preventDefault();
      ok.disabled = true;
      result.replaceChildren();
      try {
        await run(dlg);
      } catch (err) {
        const steps = err.data?.steps || [];
        result.replaceChildren(h('div', { class: 'alert' }, err.message,
          steps.length ? h('ul', null, steps.map((s) => h('li', { class: s.ok ? '' : 'bad' }, `${s.ok ? '✓' : '✗'} ${s.name || s.id}: ${s.ok ? s.text : s.error}`))) : null));
        ok.disabled = false;
        if (err.status === 409 || steps.some((s) => s.ok)) D.loadRegion(dlg.dataset.region);
      }
    },
  }, h('h2', null, title), body, result,
  h('div', { class: 'actions' }, h('button', { type: 'button', class: 'btn', onclick: () => dlg.close() }, 'Cancel'), ok));
  dlg.replaceChildren(form);
  dlg.showModal();
  form.querySelector('input:not([type=checkbox]), textarea')?.focus();
  return dlg;
}

async function saveTags(region, items) {
  let done = 0;
  for (let i = 0; i < items.length; i += 100) {
    const res = await D.api('ec2-tag', { body: { region, items: items.slice(i, i + 100) } });
    done += res.steps.length;
  }
  return done;
}

function renameDialog(region, kind, it) {
  const { h } = D;
  const ix = D.S.ix[region];
  const cur = nameTag(kind, it);
  const n = displayName(ix, kind, it);
  const input = h('input', { class: 'wide', value: cur || (n.suggested ? n.text : ''), maxlength: 255, placeholder: 'Name', 'aria-label': 'Name' });
  const fixed = { group: `Its group name “${it.name}” cannot be changed in AWS;`, keypair: `Its key name “${it.name}” cannot be changed in AWS;`, image: `Its AMI name “${it.amiName}” cannot be changed in AWS;` }[kind];
  const dlg = dialog(`${cur ? 'Rename' : 'Name'} ${KINDS[kind].label.toLowerCase()}`, [
    h('p', { class: 'muted' }, `${it.id} · ${D.regionName(region)}. `, fixed ? `${fixed} this sets the Name tag, which this site and the console show.` : 'Saved as the Name tag, which the AWS console shows too.'),
    n.suggested && !cur ? h('p', { class: 'small' }, 'Suggested because it is ', n.why, '.') : null,
    input,
    cur ? h('p', { class: 'small muted' }, 'Leave it empty to remove the Name tag.') : null,
  ], 'Save', async () => {
    const value = input.value.trim();
    if (value === cur) { dlg.close(); return; }
    await saveTags(region, [{ id: it.id, key: 'Name', value, expect: cur, label: n.text }]);
    dlg.close();
    D.toast(value ? `Named “${value}”.` : 'Name removed.');
    await D.loadRegion(region);
  });
  dlg.dataset.region = region;
}

function describeDialog(region, kind, it) {
  const { h } = D;
  const ix = D.S.ix[region];
  const d = descriptionOf(kind, it);
  const real = d.realField && !d.tag; // AMI / ENI with a blank description of its own
  const input = h('input', { class: 'wide', value: d.text, maxlength: 255, placeholder: 'What is it for?', 'aria-label': 'Description' });
  const label = displayName(ix, kind, it).text;
  const dlg = dialog(d.text ? 'Edit description' : 'Add description', [
    h('p', { class: 'muted' }, real
      ? 'AWS left this description blank. It is saved in the item\'s own description, and after that AWS does not let this site change it again.'
      : kind === 'snapshot' || kind === 'group'
        ? 'AWS does not let anyone change this description after creation, so it is saved in a Description tag and shown in its place.'
        : 'This kind of item has no description field in AWS, so it is saved in a Description tag.'),
    input,
  ], 'Save', async () => {
    const value = input.value.trim();
    if (value === d.text) { dlg.close(); return; }
    if (real) await D.api('ec2-describe', { body: { region, id: it.id, value, label } });
    else await saveTags(region, [{ id: it.id, key: 'Description', value, expect: it.tags?.Description || '', label }]);
    dlg.close();
    D.toast('Description saved.');
    await D.loadRegion(region);
  });
  dlg.dataset.region = region;
}

function bulkNameDialog(region, kind, items) {
  const { h } = D;
  const ix = D.S.ix[region];
  const rows = items.map((it) => {
    const n = displayName(ix, kind, it);
    return { it, n, check: h('input', { type: 'checkbox', checked: true, 'aria-label': `Name ${it.id}` }), input: h('input', { class: 'wide', value: n.text, maxlength: 255, 'aria-label': `Name for ${it.id}` }) };
  });
  const dlg = dialog(`Name ${plural(items.length, KINDS[kind].label.toLowerCase())} in ${D.regionName(region)}`, [
    h('p', { class: 'muted' }, 'Each gets a Name tag in AWS. Edit any name first, or untick the ones to leave alone.'),
    h('table', { class: 'list bulk' }, h('tbody', null, rows.map((r) => h('tr', null,
      h('td', null, r.check), h('td', null, r.input, h('div', { class: 'id' }, r.it.id, ` · ${r.n.why}`)))))),
  ], 'Save names', async () => {
    const todo = rows.filter((r) => r.check.checked && r.input.value.trim()).map((r) => ({ id: r.it.id, key: 'Name', value: r.input.value.trim(), expect: '', label: r.it.id }));
    if (!todo.length) { dlg.close(); return; }
    const done = await saveTags(region, todo);
    dlg.close();
    D.toast(`Named ${plural(done, 'item')}.`);
    await D.loadRegion(region);
  });
  dlg.dataset.region = region;
}

function powerDialog(region, it, action) {
  const { h } = D;
  const ix = D.S.ix[region];
  const n = displayName(ix, 'instance', it);
  const word = n.isId ? it.id : n.text;
  const input = h('input', { class: 'wide', placeholder: word, autocomplete: 'off', 'aria-label': 'Type the instance name to confirm' });
  const what = { start: 'Start', stop: 'Stop', reboot: 'Reboot' }[action];
  const note = {
    start: 'It starts billing again. Without an Elastic IP its public address will be a new one.',
    stop: 'Anything running on it stops. Its disks stay; without an Elastic IP its public address is given up, and the instance store (if any) is wiped.',
    reboot: 'It restarts now; anything running on it is interrupted for a minute or two.',
  }[action];
  const dlg = dialog(`${what} ${word}?`, [
    h('p', null, note),
    h('p', { class: 'muted small' }, `${it.id} · ${it.type} · ${D.regionName(region)} · now ${it.state}`),
    h('label', null, 'Type ', h('b', null, word), ' to confirm:'), input,
  ], what, async () => {
    if (input.value.trim() !== word) throw new Error(`Type ${word} exactly to confirm.`);
    const res = await D.api('ec2-power', { body: { region, id: it.id, action, expectState: it.state, label: word } });
    dlg.close();
    D.toast(`${word}: ${action === 'reboot' ? 'rebooting' : res.state}.`);
    await D.loadRegion(region);
    // State changes take a little while; look again.
    for (const ms of [8000, 25000]) setTimeout(() => D.loadRegion(region), ms);
  });
  dlg.dataset.region = region;
}

// ---------------------------------------------------------------- warnings & log

export function warningRows(region) {
  const { h } = D;
  const ix = D.S.ix[region];
  if (!ix?.ec2Warnings.length) return [];
  return ix.ec2Warnings.map((w) => h('tr', null,
    h('td', null, h('span', { class: `badge ${w.level}` }, w.level === 'info' ? 'tidy-up' : w.level === 'medium' ? 'costs money' : w.level)),
    h('td', null, chip(ix, w.kind, w.id), h('div', { class: 'muted small' }, KINDS[w.kind].label)),
    h('td', null, w.text)));
}

export function logTarget(e) {
  const { h } = D;
  const ix = D.S.ix[e.region];
  return [e.steps.map((s) => h('div', null, ix && getItem(ix, s.kind, s.id) ? chip(ix, s.kind, s.id) : h('span', null, s.name || s.id, ' ', h('span', { class: 'id' }, s.id)))), h('div', { class: 'id' }, D.regionName(e.region))];
}

export function logWhat(e) {
  const { h } = D;
  return e.steps.map((s) => h('div', { class: `diff ${s.ok ? 'mod' : 'del'}` }, s.ok ? '~ ' : '✗ ', s.text, s.ok ? '' : ` — ${s.error}`));
}

export { ownName };
