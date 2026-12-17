// A stand-in for api.php that runs in the browser, for the public demo.
// It answers the same actions with the same shapes, checks edits the same way
// (sg-admin/lib/RuleChanges.php) and keeps the visitor's changes in
// localStorage, so they survive a reload until "Reset demo".
import { parseCidr } from '../cidr.js';
import {
  seed, hexId, REGIONS, LABELS, CLOUDFLARE, SENSITIVE_PORTS, YOU, SERVER_PRIVATE_IP, ACCOUNT, demoParams, demoDefaults,
} from './data.js';

const KEY = 'sg-demo-v3';
const EXPIRY_HOURS = [1, 2, 4, 8, 24, 72, 168];
const DESC_RE = /^[a-zA-Z0-9. _\-:/()#,@[\]+=&;{}!$*]*$/;
const WHO = { ip: YOU, email: null, passkey: 'Demo user' };

let state = null;

function load() {
  if (state) return state;
  try { state = JSON.parse(localStorage.getItem(KEY)); } catch { state = null; }
  if (!state?.regions) state = seed();
  return state;
}

function save() {
  try { localStorage.setItem(KEY, JSON.stringify(state)); } catch { /* private mode: keep in memory */ }
}

/** Forget the visitor's changes. */
export function reset() {
  try { localStorage.removeItem(KEY); } catch { /* ignore */ }
  state = null;
}

class UserError extends Error {
  constructor(message, status = 400, extra = {}) { super(message); this.status = status; this.extra = extra; }
}

const now = () => new Date().toISOString().replace(/\.\d+Z$/, 'Z');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function fingerprint(r) {
  return hexId(JSON.stringify([r.egress, r.proto, r.from, r.to, r.cidr4, r.cidr6, r.prefixList, r.refGroup, r.description]), 16);
}

// ---------------------------------------------------------------- the actions

/** Same contract as fetch + api.php: resolves to { status, data }. */
export async function request(action, query = {}, body) {
  await sleep(action === 'inventory' || action === 'rds-metrics' ? 250 + Math.random() * 400 : 80 + Math.random() * 150);
  const route = `${body ? 'POST' : 'GET'} ${action}`;
  try {
    return { status: 200, data: structuredClone(handle(route, query, body)) };
  } catch (e) {
    if (e instanceof UserError) return { status: e.status, data: { error: e.message, ...e.extra } };
    if (e.result) return { status: 500, data: e.result };
    console.error(e);
    return { status: 500, data: { error: `Demo error: ${e.message}` } };
  }
}

export function handle(route, query, body) {
  const s = load();
  switch (route) {
    case 'GET auth-status':
      return { signedIn: true, name: WHO.passkey, expires: null, hasPasskeys: true };
    case 'GET whoami':
      return {
        who: WHO, expires: null, serverIp: SERVER_PRIVATE_IP, regions: REGIONS, labels: LABELS,
        cloudflare: CLOUDFLARE, sensitivePorts: SENSITIVE_PORTS, expiryHours: EXPIRY_HOURS, expiryTag: 'sg-admin:expires',
        selfInstanceId: null,
      };
    case 'GET identity':
      return { account: ACCOUNT, arn: `arn:aws:iam::${ACCOUNT}:user/sg-admin-demo` };
    case 'GET inventory': {
      const inv = s.regions[checkRegion(query.region)];
      expireRules(inv);
      return { ...inv, rules: inv.rules.map((r) => ({ ...r, fp: fingerprint(r) })) };
    }
    case 'GET rds-params':
      return rdsParams(query);
    case 'GET rds-metrics':
      return rdsMetrics(query);
    case 'GET prices':
      return demoPrices(query);
    case 'GET log':
      return { entries: [...s.log].reverse().sort((a, b) => b.time.localeCompare(a.time)) }; // ties: newest first
    case 'POST apply': {
      const res = apply(body);
      if (!res.ok) throw Object.assign(new Error('apply failed'), { result: res });
      return res;
    }
    case 'POST ec2-tag':
      return ec2Tag(body);
    case 'POST ec2-describe':
      return ec2Describe(body);
    case 'POST ec2-power':
      return ec2Power(body);
    case 'POST logout':
      return { ok: true };
    default:
      throw new UserError('Unknown action.', 404);
  }
}

function checkRegion(r) {
  if (!Object.prototype.hasOwnProperty.call(REGIONS, r)) throw new UserError(`Unknown region: ${r}`);
  return r;
}

/** What the 5-minute expiry job does on the real server. */
function expireRules(inv) {
  const t = Date.now();
  const gone = inv.rules.filter((r) => r.expires && Date.parse(r.expires) <= t);
  if (!gone.length) return;
  inv.rules = inv.rules.filter((r) => !gone.includes(r));
  for (const gid of new Set(gone.map((r) => r.groupId))) {
    state.log.push({
      time: now(), who: { ip: null, email: 'expiry job' }, region: inv.region, groupId: gid, ok: true,
      steps: gone.filter((r) => r.groupId === gid).map((r) => ({ op: 'remove', ruleId: r.id, rule: describe(r), ok: true })),
    });
  }
  save();
}

// ---------------------------------------------------------------- apply

function apply(req) {
  const region = checkRegion(String(req.region ?? ''));
  const groupId = String(req.groupId ?? '');
  if (!/^sg-[0-9a-f]{8,17}$/.test(groupId)) throw new UserError('Bad group id.');
  const add = list(req, 'add').map(parseRule);
  const modify = list(req, 'modify');
  const remove = [...new Set(list(req, 'remove').map(String))];
  if (!add.length && !modify.length && !remove.length) throw new UserError('Nothing to change.');

  const inv = state.regions[region];
  expireRules(inv);
  const current = new Map(inv.rules.filter((r) => r.groupId === groupId).map((r) => [r.id, r]));

  // 1. Has the group changed since the page loaded it?
  const base = new Map(list(req, 'base').map((b) => [String(b?.id ?? ''), String(b?.fp ?? '')]));
  const same = base.size === current.size && [...current].every(([id, r]) => base.get(id) === fingerprint(r));
  if (!same) {
    throw new UserError('This group was changed somewhere else since you opened it. Nothing was applied: reload and make your edits again.', 409);
  }

  // 2. Edits of existing rules.
  const mods = new Map();
  for (const m of modify) {
    const id = String(m?.id ?? '');
    if (!current.has(id)) throw new UserError(`Rule ${id} is not in this group.`);
    const rule = parseRule(m);
    if (rule.egress !== current.get(id).egress) throw new UserError('A rule cannot switch between inbound and outbound; delete it and add a new one.');
    mods.set(id, rule);
  }
  for (const id of remove) {
    if (!current.has(id)) throw new UserError(`Rule ${id} is not in this group.`);
    if (mods.has(id)) throw new UserError(`Rule ${id} is both edited and deleted.`);
  }

  // 3. Add, then modify, then remove; stop at the first failure, like AWS would.
  const steps = [];
  let ok = true;
  try {
    for (const r of add) {
      awsCheck(inv, groupId, r, null);
      const rule = {
        id: `sgr-${hexId(`${Date.now()}:${Math.random()}`)}`, groupId, egress: r.egress, proto: r.proto, from: r.from, to: r.to,
        cidr4: r.cidr4, cidr6: r.cidr6, prefixList: r.prefixList, refGroup: r.refGroup,
        refOwner: r.refGroup ? ACCOUNT : null, refPeering: null, description: r.description,
        expires: r.expiresHours ? new Date(Date.now() + r.expiresHours * 3600e3).toISOString().replace(/\.\d+Z$/, 'Z') : null,
      };
      inv.rules.push(rule);
      steps.push({ op: 'add', rule: describe(r), ruleId: rule.id, ok: true });
    }
    for (const [id, r] of mods) awsCheck(inv, groupId, r, id);
    for (const [id, r] of mods) {
      const cur = current.get(id);
      const before = describe(cur);
      Object.assign(cur, { proto: r.proto, from: r.from, to: r.to, cidr4: r.cidr4, cidr6: r.cidr6, prefixList: r.prefixList, refGroup: r.refGroup, refOwner: r.refGroup ? ACCOUNT : null, description: r.description });
      steps.push({ op: 'modify', ruleId: id, from: before, rule: describe(cur), ok: true });
    }
    for (const egress of [false, true]) {
      for (const id of remove.filter((x) => current.get(x).egress === egress)) {
        steps.push({ op: 'remove', ruleId: id, rule: describe(current.get(id)), ok: true });
      }
    }
    const gone = new Set(remove);
    inv.rules = inv.rules.filter((r) => !gone.has(r.id));
  } catch (e) {
    if (!e.aws) throw e;
    ok = false;
    steps.push({ op: 'error', ok: false, error: e.message });
  }
  state.log.push({ time: now(), who: WHO, region, groupId, ok, steps });
  save();
  return { ok, steps };
}

// ---------------------------------------------------------------- EC2 (same checks as Ec2Changes.php)

const ID_KINDS = { i: ['instance', 'instances'], vol: ['volume', 'volumes'], snap: ['snapshot', 'snapshots'], ami: ['image', 'images'],
  eipalloc: ['address', 'addresses'], key: ['keypair', 'keyPairs'], eni: ['eni', 'enis'], sg: ['group', 'groups'] };

function ec2Find(inv, id) {
  const m = /^([a-z]+)-[0-9a-f]{8,17}$/.exec(id);
  if (!m || !ID_KINDS[m[1]]) throw new UserError(`Not an id this site can change: ${id}`);
  const [kind, list] = ID_KINDS[m[1]];
  return { kind, item: inv[list].find((x) => x.id === id) };
}

function cleanValue(v, max = 255) {
  const s = String(v ?? '').trim();
  if ([...s].length > max) throw new UserError(`At most ${max} characters.`);
  if (/[\x00-\x1f\x7f]/.test(s)) throw new UserError('Use one line of plain text.');
  return s;
}

function ec2Log(region, action, ok, steps) {
  state.log.push({ time: now(), who: WHO, region, kind: 'ec2', action, ok, steps });
  save();
}

function setTag(kind, item, key, value) {
  item.tags ||= {};
  if (value === '') delete item.tags[key]; else item.tags[key] = value;
  if (key === 'Name') {
    if (kind === 'group') item.tagName = value;
    else if (kind !== 'keypair') item.name = value;
  }
}

function ec2Tag(req) {
  const region = checkRegion(String(req?.region ?? ''));
  const inv = state.regions[region];
  const items = req?.items;
  if (!Array.isArray(items) || !items.length || items.length > 100) throw new UserError('Send 1 to 100 items.');
  const todo = new Map();
  for (const it of items) {
    const id = String(it?.id ?? '');
    const key = String(it?.key ?? '');
    if (key !== 'Name' && key !== 'Description') throw new UserError('Only the Name and Description tags can be changed here.');
    if (todo.has(`${id} ${key}`)) throw new UserError(`${id} ${key} is in the list twice.`);
    const found = ec2Find(inv, id);
    todo.set(`${id} ${key}`, { id, key, ...found, value: cleanValue(it.value), expect: String(it.expect ?? ''), label: cleanValue(it.label, 300) });
  }
  for (const t of todo.values()) {
    if ((t.item?.tags?.[t.key] ?? '') !== t.expect) {
      throw new UserError(`The ${t.key} of ${t.id} was changed somewhere else since this page loaded it. Nothing was applied: reload and try again.`, 409);
    }
  }
  const steps = [];
  let ok = true;
  for (const t of todo.values()) {
    if (t.value === t.expect) continue;
    const text = t.value === '' ? `removed ${t.key} "${t.expect}"` : t.expect === '' ? `${t.key} = "${t.value}"` : `${t.key} "${t.expect}" → "${t.value}"`;
    const step = { op: t.value === '' ? 'untag' : 'tag', kind: t.kind, id: t.id, name: t.label, text };
    if (!t.item) {
      ok = false;
      steps.push({ ...step, ok: false, error: `InvalidID: The ID '${t.id}' does not exist` });
      continue;
    }
    setTag(t.kind, t.item, t.key, t.value);
    steps.push({ ...step, ok: true });
  }
  if (!steps.length) throw new UserError('Nothing to change.');
  ec2Log(region, 'tag', ok, steps);
  if (!ok) throw Object.assign(new Error('tag failed'), { result: { ok, steps } });
  return { ok, steps };
}

function ec2Describe(req) {
  const region = checkRegion(String(req?.region ?? ''));
  const inv = state.regions[region];
  const id = String(req?.id ?? '');
  const { kind, item } = ec2Find(inv, id);
  if (kind !== 'image' && kind !== 'eni') throw new UserError('AWS lets you change the description of AMIs and network interfaces only; use the Description tag.');
  const value = cleanValue(req.value);
  if (!value) throw new UserError('Type a description.');
  if (!item) throw new UserError(`${id} not found.`, 404);
  if (String(item.description || '').trim()) throw new UserError('It has a description now (set somewhere else since this page loaded). Nothing was changed: reload to see it.', 409);
  item.description = value;
  const steps = [{ op: 'describe', kind, id, name: cleanValue(req.label, 300), text: `description = "${value}"`, ok: true }];
  ec2Log(region, 'describe', true, steps);
  return { ok: true, steps };
}

function ec2Power(req) {
  const region = checkRegion(String(req?.region ?? ''));
  const inv = state.regions[region];
  const id = String(req?.id ?? '');
  const { kind, item } = ec2Find(inv, id);
  if (kind !== 'instance') throw new UserError('Only instances can be started or stopped.');
  const action = String(req.action ?? '');
  const needs = { start: 'stopped', stop: 'running', reboot: 'running' }[action];
  if (!needs) throw new UserError('Unknown action: use start, stop or reboot.');
  if (!item) throw new UserError(`Instance ${id} not found.`, 404);
  if (item.state !== String(req.expectState ?? '')) throw new UserError(`It is ${item.state} now, not ${req.expectState} as the page showed. Nothing was done: reload and look again.`, 409);
  if (item.state !== needs) throw new UserError(`Cannot ${action} an instance that is ${item.state}.`);
  if (action !== 'start' && item.privateIp === SERVER_PRIVATE_IP) {
    throw new UserError('This instance runs this site. Stopping or rebooting it would take the page down; use the AWS console if you really mean to.');
  }
  const was = item.state;
  // The demo has no "pending" phase: the next load shows the end state.
  if (action === 'start') item.state = 'running';
  if (action === 'stop') item.state = 'stopped';
  const steps = [{ op: action, kind, id, name: cleanValue(req.label, 300), text: `${action} (was ${was})`, ok: true }];
  ec2Log(region, 'power', true, steps);
  return { ok: true, steps, state: action === 'start' ? 'pending' : action === 'stop' ? 'stopping' : was };
}

/** The errors AWS itself would give. */
function awsCheck(inv, groupId, r, selfId) {
  const fail = (code, msg) => { throw Object.assign(new Error(`${code}: ${msg}`), { aws: true }); };
  if (r.refGroup && !inv.groups.some((g) => g.id === r.refGroup)) fail('InvalidGroup.NotFound', `The security group '${r.refGroup}' does not exist`);
  if (r.prefixList && !inv.prefixLists.some((p) => p.id === r.prefixList)) fail('InvalidPrefixListID.NotFound', `The prefix list '${r.prefixList}' does not exist`);
  const dup = inv.rules.some((x) => x.groupId === groupId && x.id !== selfId && x.egress === r.egress && x.proto === r.proto
    && x.from === r.from && x.to === r.to && x.cidr4 === r.cidr4 && x.cidr6 === r.cidr6 && x.prefixList === r.prefixList && x.refGroup === r.refGroup);
  if (dup) fail('InvalidPermission.Duplicate', 'the specified rule already exists');
}

function list(req, key) {
  const v = req?.[key] ?? [];
  if (!Array.isArray(v) || v.length > 200) throw new UserError(`Bad '${key}' list.`);
  return v;
}

function int(v) {
  if (Number.isInteger(v)) return v;
  if (typeof v === 'string' && /^-?\d{1,6}$/.test(v)) return Number(v);
  throw new UserError('Expected a number.');
}

/** Checks one rule from the page; same rules as RuleChanges::parseRule. */
export function parseRule(input) {
  if (!input || typeof input !== 'object') throw new UserError('Bad rule.');
  let proto = String(input.proto ?? '').trim().toLowerCase();
  proto = { all: '-1', '-1': '-1', tcp: 'tcp', 6: 'tcp', udp: 'udp', 17: 'udp', icmp: 'icmp', 1: 'icmp', icmpv6: 'icmpv6', 58: 'icmpv6' }[proto]
    ?? (/^\d+$/.test(proto) && Number(proto) <= 255 ? proto : null);
  if (proto === null) throw new UserError(`Unknown protocol: ${input.proto}`);
  let from = int(input.from ?? -1);
  let to = int(input.to ?? -1);
  if (proto === 'tcp' || proto === 'udp') {
    if (from < 0 || to > 65535 || from > to) throw new UserError(`Bad port range: ${from}-${to}`);
  } else if (proto === 'icmp' || proto === 'icmpv6') {
    if (from < -1 || from > 255 || to < -1 || to > 255) throw new UserError('Bad ICMP type or code.');
  } else {
    from = to = -1;
  }
  const rule = {
    egress: !!input.egress, proto, from, to, cidr4: null, cidr6: null, prefixList: null, refGroup: null,
    description: String(input.description ?? '').trim(), expiresHours: int(input.expiresHours ?? 0),
  };
  if (rule.expiresHours && !EXPIRY_HOURS.includes(rule.expiresHours)) throw new UserError('Bad expiry.');
  if (rule.description.length > 255 || !DESC_RE.test(rule.description)) {
    throw new UserError('Descriptions may use letters, digits, spaces and . _ - : / ( ) # , @ [ ] + = & ; { } ! $ * only (max 255).');
  }
  const target = String(input.target ?? '').trim();
  if (/^sg-[0-9a-f]{8,17}$/.test(target)) rule.refGroup = target;
  else if (/^pl-[0-9a-f]{8,17}$/.test(target)) rule.prefixList = target;
  else {
    if (!target) throw new UserError('Every rule needs a source or destination.');
    const c = parseCidr(target);
    if (!c) throw new UserError(`Not an address, group (sg-…) or prefix list (pl-…): ${target}`);
    rule[c.v6 ? 'cidr6' : 'cidr4'] = cidrText(c);
  }
  return rule;
}

/** Canonical text of a parsed network: "10.1.0.0/16", "2001:db8::/32". */
export function cidrText(c) {
  if (!c.v6) return `${[24n, 16n, 8n, 0n].map((s) => (c.net >> s) & 255n).join('.')}/${c.len}`;
  const g = [];
  for (let i = 7; i >= 0; i--) g.push(Number((c.net >> BigInt(16 * i)) & 0xffffn));
  let best = [-1, 0];
  for (let i = 0; i < 8;) {
    if (g[i] !== 0) { i++; continue; }
    let j = i;
    while (j < 8 && g[j] === 0) j++;
    if (j - i > best[1] && j - i > 1) best = [i, j - i];
    i = j;
  }
  const hex = g.map((x) => x.toString(16));
  const text = best[0] < 0 ? hex.join(':')
    : `${hex.slice(0, best[0]).join(':')}::${hex.slice(best[0] + best[1]).join(':')}`;
  return `${text}/${c.len}`;
}

/** One-line text for the change log; same as RuleChanges::describe. */
export function describe(r) {
  const ports = r.proto === '-1' ? 'all traffic' : r.from === -1 ? r.proto : r.from === r.to ? `${r.proto} ${r.from}` : `${r.proto} ${r.from}-${r.to}`;
  const target = r.cidr4 ?? r.cidr6 ?? r.prefixList ?? r.refGroup ?? '?';
  let s = `${r.egress ? 'out' : 'in'} ${ports} ${r.egress ? 'to' : 'from'} ${target}`;
  if (r.description) s += ` (${r.description})`;
  if (r.expiresHours) s += ` [expires in ${r.expiresHours}h]`;
  return s;
}

// ---------------------------------------------------------------- RDS (same checks as Rds.php)

const METRICS = [
  'CPUUtilization', 'DatabaseConnections', 'FreeableMemory', 'FreeStorageSpace', 'SwapUsage',
  'ReadIOPS', 'WriteIOPS', 'ReadLatency', 'WriteLatency', 'ReadThroughput', 'WriteThroughput',
  'NetworkReceiveThroughput', 'NetworkTransmitThroughput', 'DiskQueueDepth', 'BurstBalance',
  'CPUCreditBalance', 'CPUCreditUsage', 'ReplicaLag', 'EBSIOBalance%', 'EBSByteBalance%',
];
const PERIODS = [60, 300, 900, 3600, 21600, 86400];
const STATS = ['Average', 'Maximum', 'Minimum', 'Sum', 'SampleCount'];

function rdsName(v, what) {
  if (!/^[A-Za-z][A-Za-z0-9._-]{0,254}$/.test(v)) throw new UserError(`Bad ${what}: ${v}`);
  return v;
}

function rdsParams(q) {
  const inv = state.regions[checkRegion(String(q.region ?? ''))];
  const group = rdsName(String(q.group ?? ''), 'parameter group');
  const pg = inv.dbParamGroups.find((p) => p.id === group);
  if (!pg) throw new UserError(`DBParameterGroupNotFound: DBParameterGroup not found: ${group}`, 404);
  const out = { group, params: demoParams(group, pg.family), defaults: null };
  if (q.defaults === '1') {
    out.family = pg.family;
    out.defaults = demoDefaults(pg.family);
  }
  return out;
}

/** Stable noise in [-1, 1] for a key. */
function noise(key) {
  return parseInt(hexId(key, 8), 16) / 0x7fffffff - 1;
}

/** Made-up but plausible CloudWatch numbers: a daily rhythm, a weekly dip, noise. */
function synth(db, metric, t, period, stat) {
  const hourLocal = ((t / 3600) % 24 + 24 - 5) % 24; // busiest mid-afternoon US Eastern
  const daily = Math.max(0, Math.sin(((hourLocal - 8) / 24) * 2 * Math.PI)); // 0 at night, 1 mid-afternoon
  const weekend = [0, 6].includes(new Date(t * 1000).getUTCDay()) ? 0.45 : 1;
  const load = (0.15 + 0.85 * daily) * weekend;
  // Noise that drifts smoothly (between hourly anchors) plus a little jitter.
  const n = (k = '') => {
    const hr = t / 3600;
    const i = Math.floor(hr);
    const f = hr - i;
    const ease = f * f * (3 - 2 * f);
    const slow = noise(`${db.id}:${metric}:${k}:h${i}`) * (1 - ease) + noise(`${db.id}:${metric}:${k}:h${i + 1}`) * ease;
    return 0.75 * slow + 0.25 * noise(`${db.id}:${metric}:${k}:${Math.floor(t / Math.max(period, 60))}`);
  };
  const big = { 'db.t3.medium': 1, 'db.t4g.micro': 0.3, 'db.r6g.large': 2.5 }[db.class] || 1;
  const replica = db.replicaOf ? 0.4 : 1;
  const memTotal = { 'db.t3.medium': 4, 'db.t4g.micro': 1, 'db.r6g.large': 16 }[db.class] || 4;
  let v;
  switch (metric) {
    case 'CPUUtilization': v = Math.min(99, 4 + 38 * load * replica / big * 2 + 3 * n()); break;
    case 'DatabaseConnections': v = Math.round(Math.max(1, (db.replicaOf ? 6 : 40 * big) * load + 4 + 3 * n())); break;
    case 'FreeableMemory': v = memTotal * 2 ** 30 * (0.32 - 0.06 * load + 0.015 * n()); break;
    case 'FreeStorageSpace': {
      const used = 0.42 + ((t - 1.7e9) / (400 * 86400)) * 0.08 + 0.002 * n();
      v = db.storage * 2 ** 30 * Math.max(0.05, 1 - used);
      break;
    }
    case 'SwapUsage': v = db.class === 'db.t4g.micro' ? 2 ** 20 * (60 + 25 * load + 5 * n()) : 2 ** 20 * (0.5 + 0.3 * Math.abs(n())); break;
    case 'ReadIOPS': v = Math.max(0, 180 * big * load * (db.replicaOf ? 2.2 : 1) + 20 * n()); break;
    case 'WriteIOPS': v = Math.max(0, db.replicaOf ? 40 * load + 5 * n() : 120 * big * load + 15 * n()); break;
    case 'ReadLatency': v = 0.0009 + 0.0011 * load + 0.0002 * n(); break;
    case 'WriteLatency': v = 0.0016 + 0.0018 * load + 0.0003 * n(); break;
    case 'ReadThroughput': v = Math.max(0, 2 ** 20 * (6 * big * load + 0.8 * n())); break;
    case 'WriteThroughput': v = Math.max(0, 2 ** 20 * (3 * big * load * replica + 0.5 * n())); break;
    case 'NetworkReceiveThroughput': v = Math.max(0, 2 ** 10 * (420 * big * load + 40 * n())); break;
    case 'NetworkTransmitThroughput': v = Math.max(0, 2 ** 10 * (1100 * big * load * replica + 90 * n())); break;
    case 'DiskQueueDepth': v = Math.max(0, 0.4 + 1.6 * load + 0.3 * n()); break;
    case 'BurstBalance': v = Math.max(0, Math.min(100, 92 - 35 * load + 4 * n())); break;
    case 'CPUCreditBalance': v = Math.max(0, 140 - 70 * load + 6 * n()); break;
    case 'CPUCreditUsage': v = Math.max(0, 1.2 + 4.5 * load + 0.5 * n()); break;
    case 'ReplicaLag': v = db.replicaOf ? Math.max(0, 0.3 + 2.5 * load * load + 1.2 * Math.max(0, n('spike')) ** 6 * 40) : 0; break;
    case 'EBSIOBalance%': case 'EBSByteBalance%': v = Math.max(0, Math.min(100, 97 - 20 * load + 2 * n())); break;
    default: v = 0;
  }
  const wiggle = Math.abs(n('stat'));
  if (stat === 'Maximum') v *= 1.15 + 0.35 * wiggle * (period / 3600 > 1 ? 1.6 : 1);
  if (stat === 'Minimum') v *= 0.85 - 0.3 * wiggle;
  if (stat === 'Sum') v *= period / 60;
  if (stat === 'SampleCount') v = period / 60;
  if (metric === 'CPUUtilization' || metric.endsWith('%') || metric === 'BurstBalance') v = Math.min(100, v);
  return Math.max(0, v);
}

function rdsMetrics(q) {
  const region = checkRegion(String(q.region ?? ''));
  const inv = state.regions[region];
  const id = rdsName(String(q.id ?? ''), 'database id');
  const metrics = [...new Set(String(q.metrics ?? '').split(',').filter(Boolean))];
  if (!metrics.length || metrics.length > METRICS.length) throw new UserError(`Ask for 1 to ${METRICS.length} metrics.`);
  for (const m of metrics) if (!METRICS.includes(m)) throw new UserError(`Unknown metric: ${m}`);
  const period = Number(q.period);
  if (!PERIODS.includes(period)) throw new UserError(`Period must be one of ${PERIODS.join(', ')} seconds.`);
  const stat = String(q.stat ?? 'Average');
  if (!STATS.includes(stat)) throw new UserError(`Unknown statistic: ${stat}`);
  const now = Math.floor(Date.now() / 1000);
  const start = Number(q.start);
  const end = Number(q.end);
  if (!(end > start) || end > now + 3600 || start < now - 455 * 86400) throw new UserError('Pick a time range within the last 15 months.');
  if ((end - start) / period > 1500) throw new UserError('Too many points for that range: pick a longer period.');
  const db = inv.dbs.find((d) => d.id === id);
  const series = Object.fromEntries(metrics.map((m) => [m, []]));
  if (db) {
    // CloudWatch keeps 1-minute points for 15 days, 5-minute for 63 days, hourly after.
    const created = Date.parse(db.created) / 1000;
    // A short gap, as after a reboot or failover two days ago.
    const gapAt = Math.floor((now - 2 * 86400) / 3600) * 3600 + 1800;
    for (let t = Math.ceil(start / period) * period; t < Math.min(end, now - 60); t += period) {
      const age = now - t;
      if (t < created || (age > 15 * 86400 && period < 300) || (age > 63 * 86400 && period < 3600)) continue;
      if (period <= 300 && t >= gapAt && t < gapAt + 900) continue;
      if (db.status === 'stopped') continue;
      for (const m of metrics) {
        if (m === 'ReplicaLag' && !db.replicaOf) continue;
        if (m === 'BurstBalance' && db.storageType !== 'gp2') continue;
        if ((m === 'CPUCreditBalance' || m === 'CPUCreditUsage') && !/^db\.t\d/.test(db.class)) continue;
        series[m].push([t, +synth(db, m, t, period, stat).toPrecision(6)]);
      }
    }
  }
  return { id, period, stat, start, end, series, messages: [] };
}

// ---------------------------------------------------------------- prices

// Made-up list prices in the shape of api.php?a=prices: a price per size unit
// (small = 1, large = 4, ...) by family, with the usual reserved discounts.
const UNIT_PRICE = { t3: 0.0208, t4g: 0.0168, m6i: 0.024, m7i: 0.0252, c6i: 0.0213, r6i: 0.0315, 'db.t3': 0.034, 'db.t4g': 0.032, 'db.r6g': 0.0563, 'db.m6g': 0.038 };
const FAMILY_SIZES = {
  t3: ['nano', 'micro', 'small', 'medium', 'large', 'xlarge', '2xlarge'],
  t4g: ['nano', 'micro', 'small', 'medium', 'large', 'xlarge', '2xlarge'],
  'db.t3': ['micro', 'small', 'medium', 'large', 'xlarge', '2xlarge'],
  'db.t4g': ['micro', 'small', 'medium', 'large', 'xlarge', '2xlarge'],
};
const BIG_SIZES = ['large', 'xlarge', '2xlarge', '4xlarge', '8xlarge', '12xlarge', '16xlarge', '24xlarge', '32xlarge'];
const UNITS = { nano: 0.25, micro: 0.5, small: 1, medium: 2, large: 4, xlarge: 8 };

function demoPrices(q) {
  checkRegion(q.region);
  const family = String(q.family || '');
  const service = q.service === 'rds' ? 'rds' : 'ec2';
  const base = UNIT_PRICE[family] ?? (service === 'rds' ? 0.045 : 0.025);
  const regionFactor = q.region === 'us-west-1' ? 1.17 : 1;
  const multi = service === 'rds' && q.multiAz === '1' ? 2 : 1;
  const round = (v) => Math.round(v * 10000) / 10000;
  const sizes = (FAMILY_SIZES[family] || BIG_SIZES).map((size) => {
    const units = UNITS[size] ?? Number(size.replace('xlarge', '')) * 8;
    const od = round(base * units * regionFactor * multi);
    const yr = (years, payment, share) => {
      const total = od * 8760 * years * share;
      const upfront = payment === 'All Upfront' ? total : payment === 'Partial Upfront' ? total / 2 : 0;
      return { years, payment, upfront: Math.round(upfront), hourly: round((total - upfront) / (8760 * years)) };
    };
    // vCPUs and memory in the usual shape: 2 vCPUs per large, memory per vCPU by family letter.
    const burst = /^(db\.)?t\d/.test(family);
    const vcpu = burst ? Math.max(2, units / 2) : Math.max(1, units / 2);
    const perCpu = { c: 2, m: 4, r: 8, x: 16 }[family.replace(/^db\./, '')[0]] ?? 4;
    const memory = burst ? units * 2 : vcpu * perCpu;
    return {
      type: `${family}.${size}`, onDemand: od, vcpu, memory, units, ecu: null,
      reserved: [yr(1, 'All Upfront', 0.6), yr(1, 'No Upfront', 0.64), yr(1, 'Partial Upfront', 0.61),
        yr(3, 'All Upfront', 0.4), ...(service === 'ec2' ? [yr(3, 'No Upfront', 0.45)] : []), yr(3, 'Partial Upfront', 0.42)],
    };
  });
  const what = service === 'rds'
    ? `${{ postgres: 'PostgreSQL', mysql: 'MySQL', mariadb: 'MariaDB' }[q.engine] || q.engine}${multi === 2 ? ' Multi-AZ' : ' Single-AZ'}`
    : q.os || 'Linux/UNIX';
  return { service, region: q.region, family, what, currency: 'USD', fetched: now(), sizes };
}
