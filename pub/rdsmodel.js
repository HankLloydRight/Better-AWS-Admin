// RDS side of a region's inventory, and reservations for EC2 and RDS: how
// databases link to parameter groups, option groups and security groups,
// which running instances and databases the reservations cover, what the
// reservations cost, tidy-up warnings, and the catalogue of graphs.
// No DOM here, so it can be tested alone.
import { parseCidr, isEveryone } from './cidr.js';
import { effectiveInbound } from './model.js';

export const day = (iso) => (iso ? String(iso).slice(0, 10) : '');
const HOURS_MONTH = 730;

const by = (list, key) => {
  const m = new Map();
  for (const x of list) {
    for (const k of [key(x)].flat()) {
      if (k === null || k === undefined || k === '') continue;
      if (!m.has(k)) m.set(k, []);
      m.get(k).push(x);
    }
  }
  return m;
};

// ---------------------------------------------------------------- sizes

/**
 * Size-flexibility units ("normalization factors") AWS uses to let one
 * reservation cover other sizes of the same family: small = 1, large = 4,
 * 2xlarge = 16 and so on. null for sizes with no fixed factor (metal).
 */
export function sizeUnits(size) {
  const fixed = { nano: 0.25, micro: 0.5, small: 1, medium: 2, large: 4, xlarge: 8 };
  if (fixed[size] !== undefined) return fixed[size];
  const m = /^(\d+)xlarge$/.exec(size || '');
  return m ? Number(m[1]) * 8 : null;
}

/** 'm6i.large' -> {family: 'm6i', size: 'large'}; 'db.t3.micro' -> {family: 'db.t3', size: 'micro'}. */
export function splitType(type) {
  const t = String(type || '');
  const i = t.lastIndexOf('.');
  return i < 0 ? { family: t, size: '' } : { family: t.slice(0, i), size: t.slice(i + 1) };
}

/** RDS engine as reservations name it. */
export function riEngine(engine) {
  const e = String(engine || '').toLowerCase();
  return e === 'postgres' ? 'postgresql' : e;
}

/** Engines whose reservations are size-flexible within a family. */
function dbFlexible(product) {
  return /^(mysql|mariadb|postgresql|aurora|aurora-mysql|aurora-postgresql)$/.test(product) || /\(byol\)$/.test(product);
}

const ec2Platform = (p) => String(p || '').replace(/ \(Amazon VPC\)$/, '');

// ---------------------------------------------------------------- reservations

/** When a reservation ends (EC2 gives it; RDS is start + duration). */
export function riEnd(ri) {
  if (ri.end) return ri.end;
  if (ri.start && ri.duration) return new Date(Date.parse(ri.start) + ri.duration * 1000).toISOString().replace(/\.\d+Z$/, 'Z');
  return null;
}

export function daysLeft(ri, now = Date.now()) {
  const end = riEnd(ri);
  return end ? Math.ceil((Date.parse(end) - now) / 864e5) : null;
}

/** Money for one reservation: upfront, effective hourly and monthly, per instance and in total. */
export function riCost(ri) {
  const hours = ri.duration ? ri.duration / 3600 : 0;
  const hourlyEach = (hours ? ri.fixedPrice / hours : 0) + (ri.usagePrice || 0) + (ri.recurring || 0);
  const n = ri.count || 1;
  return {
    upfront: ri.fixedPrice * n,
    hourly: (ri.usagePrice || 0) + (ri.recurring || 0),
    effectiveHourly: hourlyEach * n,
    monthly: hourlyEach * HOURS_MONTH * n,
    currency: ri.currency || 'USD',
  };
}

export const termText = (seconds) => {
  const y = seconds / (365 * 86400);
  return Math.abs(y - Math.round(y)) < 0.05 ? `${Math.round(y)} year${Math.round(y) === 1 ? '' : 's'}` : `${Math.round(seconds / 86400)} days`;
};

/**
 * Lines up active reservations with what is running now. Each reservation
 * is a pool of units; each running thing takes units from the pools it fits,
 * most specific first. Returns per reservation {units, used, covers: [{id,
 * share}]} and per running thing its covered share (0..1). AWS applies the
 * discount hour by hour across the account; this is the picture right now.
 */
function cover(pools, things) {
  const byKey = new Map();
  for (const p of pools) {
    if (!byKey.has(p.key)) byKey.set(p.key, []);
    byKey.get(p.key).push(p);
  }
  const share = new Map();
  for (const t of things) {
    let left = 1;
    for (const want of t.wants) {
      for (const p of byKey.get(want.key) || []) {
        if (left <= 1e-9) break;
        const need = left * want.units;
        const take = Math.min(need, p.left);
        if (take <= 0) continue;
        p.left -= take;
        p.covers.push({ id: t.id, share: take / want.units });
        left -= take / want.units;
      }
    }
    share.set(t.id, Math.max(0, Math.min(1, 1 - left)));
  }
  return share;
}

function ec2Coverage(ix) {
  const ris = (ix.raw.reservedInstances || []).filter((r) => r.state === 'active');
  const pools = ris.map((r) => {
    const { family, size } = splitType(r.type);
    const u = sizeUnits(size);
    const plat = ec2Platform(r.product);
    const flex = r.scope !== 'Availability Zone' && plat === 'Linux/UNIX' && r.tenancy === 'default' && u !== null;
    const key = r.scope === 'Availability Zone' ? `az|${r.az}|${r.type}|${plat}` : flex ? `fam|${family}|${plat}` : `type|${r.type}|${plat}`;
    const units = flex ? r.count * u : r.count;
    return { ri: r, key, flex, units, left: units, covers: [] };
  });
  const running = (ix.raw.instances || []).filter((i) => i.state === 'running');
  const things = running.map((i) => {
    const { family, size } = splitType(i.type);
    const plat = ec2Platform(i.platform || 'Linux/UNIX');
    const u = sizeUnits(size);
    return {
      id: i.id,
      wants: [{ key: `az|${i.az}|${i.type}|${plat}`, units: 1 }, { key: `type|${i.type}|${plat}`, units: 1 },
        u !== null ? { key: `fam|${family}|${plat}`, units: u } : null].filter(Boolean),
    };
  });
  const share = cover(pools, things);
  return { pools, share, running };
}

function rdsCoverage(ix) {
  const ris = (ix.raw.dbReserved || []).filter((r) => r.state === 'active');
  const pools = ris.map((r) => {
    const { family, size } = splitType(r.class);
    const u = sizeUnits(size);
    const flex = dbFlexible(r.product) && u !== null;
    const units = flex ? r.count * u * (r.multiAz ? 2 : 1) : r.count;
    const key = flex ? `fam|${family}|${r.product}` : `type|${r.class}|${r.product}|${r.multiAz ? 'maz' : 'saz'}`;
    return { ri: r, key, flex, units, left: units, covers: [] };
  });
  const running = (ix.raw.dbs || []).filter((d) => dbBilled(d));
  const things = running.map((d) => {
    const { family, size } = splitType(d.class);
    const u = sizeUnits(size);
    const eng = riEngine(d.engine);
    return {
      id: d.id,
      wants: [{ key: `type|${d.class}|${eng}|${d.multiAz ? 'maz' : 'saz'}`, units: 1 },
        u !== null ? { key: `fam|${family}|${eng}`, units: u * (d.multiAz ? 2 : 1) } : null].filter(Boolean),
    };
  });
  const share = cover(pools, things);
  return { pools, share, running };
}

/** A database is billed by the hour unless it is stopped. */
export function dbBilled(d) {
  return !['stopped', 'stopping', 'deleting', 'failed', 'inaccessible-encryption-credentials'].includes(d.status);
}

// ---------------------------------------------------------------- index

/** Adds RDS lookups, reservation coverage and warnings to an index. */
export function indexRds(ix, ctx = {}) {
  const inv = ix.raw;
  for (const k of ['reservedInstances', 'dbReserved', 'dbParamGroups', 'dbOptionGroups']) inv[k] ||= [];
  for (const d of inv.dbs) {
    d.tags ||= {};
    d.paramGroups ||= [];
    d.optionGroups ||= [];
    d.replicas ||= [];
  }
  const r = {
    dbs: new Map(inv.dbs.map((d) => [d.id, d])),
    paramGroups: new Map(inv.dbParamGroups.map((p) => [p.id, p])),
    optionGroups: new Map(inv.dbOptionGroups.map((o) => [o.id, o])),
    dbsByParam: by(inv.dbs, (d) => d.paramGroups.map((p) => p.name)),
    dbsByOption: by(inv.dbs, (d) => d.optionGroups.map((o) => o.name)),
  };
  r.ec2Cover = ec2Coverage(ix);
  r.rdsCover = rdsCoverage(ix);
  ix.rds = r;
  ix.rdsWarnings = findRdsWarnings(ix, ctx);
  return ix;
}

/** The reservations that cover a running instance or database now. */
export function coveringReservations(ix, kind, id) {
  const c = kind === 'db' ? ix.rds.rdsCover : ix.rds.ec2Cover;
  return c.pools.filter((p) => p.covers.some((x) => x.id === id)).map((p) => ({ ri: p.ri, share: p.covers.filter((x) => x.id === id).reduce((t, x) => t + x.share, 0) }));
}

/** Covered share (0..1) of a running instance or database; null if not running. */
export function coveredShare(ix, kind, id) {
  const c = kind === 'db' ? ix.rds.rdsCover : ix.rds.ec2Cover;
  return c.share.has(id) ? c.share.get(id) : null;
}

/** {units, used, covers} for one reservation (active ones only). */
export function reservationUse(ix, kind, riId) {
  const c = kind === 'db' ? ix.rds.rdsCover : ix.rds.ec2Cover;
  const p = c.pools.find((x) => x.ri.id === riId);
  if (!p) return null;
  return { units: p.units, used: p.units - p.left, flex: p.flex, covers: p.covers };
}

// ---------------------------------------------------------------- warnings

function findRdsWarnings(ix, ctx) {
  const out = [];
  const w = (level, kind, id, text) => out.push({ level, kind, id, text, region: ix.region });
  const now = ctx.now ?? Date.now();
  for (const d of ix.raw.dbs) {
    const res = ix.resources?.find((x) => x.kind === 'db' && x.id === d.id);
    const world = res && d.port ? effectiveInbound(ix, res).filter(({ rule }) => isEveryone(parseCidr(rule.cidr4 || rule.cidr6))
      && (rule.proto === '-1' || (rule.from <= d.port && rule.to >= d.port))) : [];
    if (d.public && world.length) w('high', 'db', d.id, `Publicly accessible and its security groups let the whole internet reach port ${d.port}`);
    else if (d.public) w('medium', 'db', d.id, 'Publicly accessible (has a public address; its security groups decide who gets in)');
    if (d.backupRetention === 0 && !d.replicaOf && !d.clusterId) w('medium', 'db', d.id, 'No automatic backups (retention is 0 days)');
    if (d.paramGroups.some((p) => p.status === 'pending-reboot')) w('medium', 'db', d.id, 'Parameter group changes are waiting for a reboot');
    if (d.caValidTill) {
      const left = (Date.parse(d.caValidTill) - now) / 864e5;
      if (left < 60) w(left < 14 ? 'high' : 'medium', 'db', d.id, `Its server certificate (${d.caCert}) runs out ${left < 0 ? 'already' : `in ${Math.ceil(left)} days`}`);
    }
    if (d.encrypted === false) w('info', 'db', d.id, 'Storage not encrypted');
    if (d.deletionProtection === false && d.status !== 'stopped') w('info', 'db', d.id, 'No deletion protection');
    if (Object.keys(d.pending || {}).length) w('info', 'db', d.id, `Changes waiting for the maintenance window: ${Object.entries(d.pending).map(([k, v]) => `${k} → ${v}`).join(', ')}`);
  }
  for (const [kind, list] of [['ri', ix.raw.reservedInstances], ['dbri', ix.raw.dbReserved]]) {
    for (const ri of list) {
      const what = kind === 'ri' ? ri.type : ri.class;
      if (ri.state === 'payment-failed') w('high', kind, ri.id, `Payment failed for ${ri.count} × ${what}`);
      if (ri.state !== 'active') continue;
      const left = daysLeft(ri, now);
      if (left !== null && left <= 30) w('medium', kind, ri.id, `Ends in ${left} day${left === 1 ? '' : 's'} (${ri.count} × ${what}); after that, what it covers is billed on demand`);
      else if (left !== null && left <= 90) w('info', kind, ri.id, `Ends in ${left} days (${ri.count} × ${what})`);
      const use = reservationUse(ix, kind === 'ri' ? 'instance' : 'db', ri.id);
      if (use && use.used < use.units - 1e-6) {
        const idle = 1 - use.used / use.units;
        w('medium', kind, ri.id, `${Math.round(idle * 100)}% of it is not used by anything running now (${ri.count} × ${what}, paid for either way)`);
      }
    }
  }
  for (const p of ix.raw.dbParamGroups) {
    if (!p.id.startsWith('default.') && !(ix.rds.dbsByParam.get(p.id) || []).length) w('info', 'dbpg', p.id, 'No database here uses it');
  }
  for (const o of ix.raw.dbOptionGroups) {
    if (!o.id.startsWith('default:') && !(ix.rds.dbsByOption.get(o.id) || []).length) w('info', 'dbog', o.id, 'No database here uses it');
  }
  const rank = { high: 0, medium: 1, info: 2 };
  out.sort((a, b) => rank[a.level] - rank[b.level]);
  return out;
}

// ---------------------------------------------------------------- search

export function rdsSearchText(ix, kind, it) {
  const parts = [it.id, it.description];
  if (kind === 'db') {
    parts.push(it.engine, it.version, it.class, it.status, it.host, it.dbName, it.tags?.Name, ...it.paramGroups.map((p) => p.name), ...it.optionGroups.map((o) => o.name),
      ...it.groups.map((g) => ix.groups.get(g)?.tagName || ix.groups.get(g)?.name));
  }
  if (kind === 'dbpg') parts.push(it.family, ...(ix.rds.dbsByParam.get(it.id) || []).map((d) => d.id));
  if (kind === 'dbog') parts.push(it.engine, it.majorVersion, ...it.options.map((o) => o.name), ...(ix.rds.dbsByOption.get(it.id) || []).map((d) => d.id));
  if (kind === 'ri') parts.push(it.type, it.product, it.offering, it.az, it.state, it.tags?.Name);
  if (kind === 'dbri') parts.push(it.class, it.product, it.offering, it.state, it.leaseId);
  return parts.filter(Boolean).join(' ').toLowerCase();
}

// ---------------------------------------------------------------- console

export function rdsConsoleUrl(region, kind, id) {
  const base = `https://${region}.console.aws.amazon.com`;
  const q = encodeURIComponent(id);
  switch (kind) {
    case 'db': return `${base}/rds/home?region=${region}#database:id=${q};is-cluster=false`;
    case 'dbpg': return `${base}/rds/home?region=${region}#parameter-groups-detail:ids=${q};type=DbParameterGroup;editing=false`;
    case 'dbog': return `${base}/rds/home?region=${region}#option-group-details:option-group-name=${q}`;
    case 'dbri': return `${base}/rds/home?region=${region}#reserved-instances:`;
    case 'ri': return `${base}/ec2/home?region=${region}#ReservedInstances:reservedInstancesId=${q}`;
    case 'metrics': return `${base}/cloudwatch/home?region=${region}#metricsV2?graph=~()&namespace=~'AWS*2fRDS&query=~'*7bAWS*2fRDS*2cDBInstanceIdentifier*7d*20${q}`;
    default: return `${base}/rds/home?region=${region}#`;
  }
}

// ---------------------------------------------------------------- graphs

/**
 * The graphs on a database page. Each graph is one unit, so one y-axis;
 * read / write pairs share a graph. `when` hides a graph that cannot have
 * data for this database.
 */
export const CHARTS = [
  { key: 'cpu', title: 'CPU', unit: 'percent', max: 100, metrics: [['CPUUtilization', 'CPU']] },
  { key: 'conn', title: 'Connections', unit: 'count', metrics: [['DatabaseConnections', 'Connections']] },
  { key: 'mem', title: 'Free memory', unit: 'bytes', metrics: [['FreeableMemory', 'Free memory']] },
  { key: 'storage', title: 'Free storage', unit: 'bytes', metrics: [['FreeStorageSpace', 'Free storage']], ref: (d) => (d.storage ? { value: d.storage * 2 ** 30, label: `${d.storage} GiB allocated` } : null) },
  { key: 'iops', title: 'Disk operations', unit: 'persec', metrics: [['ReadIOPS', 'Read'], ['WriteIOPS', 'Write']], ref: (d) => (d.iops ? { value: d.iops, label: `${d.iops} IOPS provisioned` } : null) },
  { key: 'latency', title: 'Disk latency', unit: 'seconds', metrics: [['ReadLatency', 'Read'], ['WriteLatency', 'Write']] },
  { key: 'throughput', title: 'Disk throughput', unit: 'bps', metrics: [['ReadThroughput', 'Read'], ['WriteThroughput', 'Write']] },
  { key: 'network', title: 'Network', unit: 'bps', metrics: [['NetworkReceiveThroughput', 'In'], ['NetworkTransmitThroughput', 'Out']] },
  { key: 'queue', title: 'Disk queue depth', unit: 'count', metrics: [['DiskQueueDepth', 'Queue depth']] },
  { key: 'swap', title: 'Swap used', unit: 'bytes', metrics: [['SwapUsage', 'Swap']] },
  { key: 'credits', title: 'CPU credits', unit: 'count', metrics: [['CPUCreditBalance', 'Balance'], ['CPUCreditUsage', 'Used']], when: (d) => /^db\.t\d/.test(d.class || '') },
  { key: 'burst', title: 'Disk burst balance', unit: 'percent', max: 100, metrics: [['BurstBalance', 'Burst balance']], when: (d) => d.storageType === 'gp2' },
  { key: 'ebs', title: 'EBS burst balance', unit: 'percent', max: 100, metrics: [['EBSIOBalance%', 'I/O'], ['EBSByteBalance%', 'Bytes']], when: (d) => /^db\.(t\d|m\dg?d?\.(large|xlarge|2xlarge)|r\dg?d?\.(large|xlarge|2xlarge))/.test(d.class || '') },
  { key: 'lag', title: 'Replica lag', unit: 'seconds', metrics: [['ReplicaLag', 'Lag']], when: (d) => !!d.replicaOf },
];

export const DEFAULT_CHARTS = ['cpu', 'conn', 'mem', 'storage', 'iops', 'latency'];

export const RANGES = [
  ['1h', 3600], ['3h', 3 * 3600], ['12h', 12 * 3600], ['1d', 86400], ['3d', 3 * 86400], ['1w', 7 * 86400], ['2w', 14 * 86400], ['30d', 30 * 86400], ['90d', 90 * 86400],
];
export const PERIODS = [60, 300, 900, 3600, 21600, 86400];
export const MAX_POINTS = 1500;

/**
 * The period to ask CloudWatch for: the finest one that keeps a line under
 * about `target` points and that CloudWatch still keeps for data that old
 * (1-minute points for 15 days, 5-minute for 63 days, hourly after that).
 */
export function autoPeriod(start, end, now = Date.now() / 1000, target = 360) {
  const age = now - start;
  const floor = age > 63 * 86400 ? 3600 : age > 15 * 86400 ? 300 : 60;
  for (const p of PERIODS) if (p >= floor && (end - start) / p <= target) return p;
  return PERIODS[PERIODS.length - 1];
}

/** The smallest period allowed for a range (point cap and retention). */
export function minPeriod(start, end, now = Date.now() / 1000) {
  const age = now - start;
  const floor = age > 63 * 86400 ? 3600 : age > 15 * 86400 ? 300 : 60;
  return PERIODS.find((p) => p >= floor && (end - start) / p <= MAX_POINTS) ?? PERIODS[PERIODS.length - 1];
}

export const periodText = (p) => (p < 3600 ? `${p / 60} min` : p < 86400 ? `${p / 3600} h` : `${p / 86400} day`);

/** A value with its unit, short: "42.1%", "1.2 GiB", "3.4 ms", "120 /s". */
export function fmtValue(unit, v, short = false) {
  if (v === null || v === undefined || Number.isNaN(v)) return '—';
  const num = (x, d = 1) => {
    const a = Math.abs(x);
    const digits = a >= 100 || Number.isInteger(x) ? 0 : a >= 10 ? d : d + 1;
    const [int, frac] = x.toFixed(digits).replace(/\.?0+$/, (z) => (z.includes('.') || digits ? '' : z)).split('.');
    return int.replace(/\B(?=(\d{3})+(?!\d))/g, ',') + (frac ? `.${frac}` : '');
  };
  const bytes = (x, suffix = '') => {
    const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB'];
    let i = 0;
    let y = x;
    while (Math.abs(y) >= 1024 && i < units.length - 1) { y /= 1024; i++; }
    return `${num(y)} ${units[i]}${suffix}`;
  };
  switch (unit) {
    case 'percent': return `${num(v)}%`;
    case 'bytes': return bytes(v);
    case 'bps': return bytes(v, '/s');
    case 'seconds': return v < 1 ? `${num(v * 1000)} ms` : `${num(v)} s`;
    case 'persec': return `${num(v)}${short ? '' : '/s'}`;
    default: return num(v);
  }
}

/** Round axis ticks: about `n` of them from 0 (or the minimum) to just over max. */
export function niceTicks(lo, hi, n = 4, unit = '') {
  if (!(hi > lo)) hi = lo + 1;
  const binary = unit === 'bytes' || unit === 'bps';
  const span = hi - lo;
  let step;
  if (binary && span >= 1024) {
    const raw = span / n;
    const p = 2 ** Math.floor(Math.log2(raw));
    step = [1, 2, 4, 8].map((m) => m * p).find((s) => s >= raw) || 8 * p;
  } else {
    const raw = span / n;
    const p = 10 ** Math.floor(Math.log10(raw));
    step = [1, 2, 2.5, 5, 10].map((m) => m * p).find((s) => s >= raw);
  }
  const start = Math.floor(lo / step) * step;
  const ticks = [];
  for (let t = start; t <= hi + step * 0.999 && ticks.length < 12; t += step) ticks.push(+t.toPrecision(12));
  return ticks;
}

/** min / average / max / latest of a series of [t, v]. */
export function summarize(points) {
  if (!points?.length) return null;
  let min = Infinity, max = -Infinity, sum = 0;
  for (const [, v] of points) {
    if (v < min) min = v;
    if (v > max) max = v;
    sum += v;
  }
  return { min, max, avg: sum / points.length, last: points[points.length - 1][1], lastT: points[points.length - 1][0], n: points.length };
}
