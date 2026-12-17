# Tests the demo's fake backend together with the real model code, in QuickJS.
#   python3 demotest.py <repo root>      (needs the quickjs pip package)
import re, sys, json, pathlib, quickjs
root = pathlib.Path(sys.argv[1])

def module(path, name):
    """Wraps an ES module as a function scope; imports become lookups."""
    src = (root / path).read_text()
    out = []
    for m in re.finditer(r"^import\s*\{([^}]*)\}\s*from\s*'([^']+)';\s*$", src, flags=re.M):
        dep = pathlib.Path(m.group(2)).stem.replace('-', '_')
        out.append('const {%s} = M_%s;' % (m.group(1), dep))
    src = re.sub(r"^import\s*\{[^}]*\}\s*from\s*'[^']+';\s*$", '', src, flags=re.M)
    names = re.findall(r'^export\s+(?:async\s+)?(?:function|const|class)\s+(\w+)', src, flags=re.M)
    src = re.sub(r'^export\s+', '', src, flags=re.M)
    return 'const M_%s = (function () {\n%s\n%s\nreturn {%s};\n})();\n' % (name, '\n'.join(out), src, ', '.join(names))

js = 'const store = {}; const localStorage = { getItem: (k) => store[k] ?? null, setItem: (k, v) => { store[k] = String(v); }, removeItem: (k) => { delete store[k]; } };\n'
js += module('pub/cidr.js', 'cidr') + module('pub/model.js', 'model') + module('pub/ec2model.js', 'ec2model') + module('pub/rdsmodel.js', 'rdsmodel') + module('pub/cost.js', 'cost') + module('demo/data.js', 'data') + module('demo/mock-api.js', 'mock_api')
js += r'''
const { handle, parseRule, cidrText, describe, reset } = M_mock_api;
const { indexRegion } = M_model;
const { indexEc2, displayName, getItem } = M_ec2model;
const { parseCidr } = M_cidr;
const fails = [];
const ok = (name, c) => { if (!c) fails.push(name); };
const err = (f) => { try { f(); } catch (e) { return e; } return null; };

const me = handle('GET whoami', {});
const ctx = { myIp: me.who.ip, serverIp: me.serverIp, labels: me.labels, cloudflare: me.cloudflare, sensitivePorts: me.sensitivePorts };
ok('signed in', handle('GET auth-status', {}).signedIn === true);

const ix = {};
const { indexRds, coveredShare, reservationUse, riCost, sizeUnits, autoPeriod, minPeriod, niceTicks, fmtValue, CHARTS } = M_rdsmodel;
for (const r of Object.keys(me.regions)) ix[r] = indexRds(indexEc2(indexRegion(handle('GET inventory', { region: r }), ctx), ctx), ctx);
const allWarn = Object.values(ix).flatMap((x) => x.warnings);
const has = (re) => allWarn.some((w) => re.test(w.text));
ok('groups in every region', Object.values(ix).every((x) => x.raw.groups.length >= 3));
ok('MySQL to world flagged', has(/MySQL \(3306\)/));
ok('RDP to world flagged', has(/RDP/));
ok('unused group flagged', allWarn.some((w) => /legacy-ftp|staging-test/.test(JSON.stringify(ix['us-east-1'].groups.get(w.groupId) || ix['us-east-2'].groups.get(w.groupId) || {}))));
ok('this server found', ix['us-west-2'].resources.some((r) => r.thisServer && r.name === 'sg-admin'));
ok('no unknown references', Object.values(ix).every((x) => x.raw.rules.every((r) => !r.refGroup || x.groups.has(r.refGroup))));
ok('ids look real', Object.values(ix).every((x) => x.raw.rules.every((r) => /^sgr-[0-9a-f]{17}$/.test(r.id) && /^[0-9a-f]{16}$/.test(r.fp))));
const bastion = ix['us-east-1'].raw.groups.find((g) => g.name === 'bastion');
const bRules = ix['us-east-1'].raw.rules.filter((r) => r.groupId === bastion.id);
ok('expiring rule present', bRules.some((r) => r.expires && Date.parse(r.expires) > Date.now()));

// Only documentation / private / Cloudflare addresses anywhere in the data.
const allowed = ['192.0.2.0/24', '198.51.100.0/24', '203.0.113.0/24', '2001:db8::/32', '10.0.0.0/8', '172.16.0.0/12', '0.0.0.0/0', '::/0', ...me.cloudflare].map(parseCidr);
const { contains } = M_cidr;
const txt = JSON.stringify(Object.values(ix).map((x) => x.raw));
const addrs = [...txt.matchAll(/\b\d{1,3}(?:\.\d{1,3}){3}(?:\/\d+)?/g)].map((m) => m[0]);
const bad = addrs.filter((a) => !allowed.some((n) => contains(n, parseCidr(a.includes('/') ? a : a + '/32'))));
ok('only reserved addresses: ' + bad.join(','), bad.length === 0);

// Apply: add with expiry, modify, remove.
const base = bRules.map((r) => ({ id: r.id, fp: r.fp }));
const office = bRules.find((r) => r.description === 'Office');
const vpn = bRules.find((r) => r.description === 'VPN');
const res = handle('POST apply', {}, { region: 'us-east-1', groupId: bastion.id, base,
  add: [{ egress: false, proto: 'tcp', from: 443, to: 443, target: '203.0.113.99/24', description: 'test', expiresHours: 2 }],
  modify: [{ id: office.id, egress: false, proto: 'tcp', from: 2222, to: 2222, target: '203.0.113.10/32', description: 'Office alt port' }],
  remove: [vpn.id] });
ok('apply ok', res.ok && res.steps.map((s) => s.op).join() === 'add,modify,remove');
ok('cidr canonical in log', res.steps[0].rule === 'in tcp 443 from 203.0.113.0/24 (test) [expires in 2h]');
const after = handle('GET inventory', { region: 'us-east-1' }).rules.filter((r) => r.groupId === bastion.id);
ok('rules updated', after.length === bRules.length && after.some((r) => r.from === 2222) && !after.some((r) => r.id === vpn.id) && after.some((r) => r.cidr4 === '203.0.113.0/24' && r.expires));
ok('stale base -> 409', err(() => handle('POST apply', {}, { region: 'us-east-1', groupId: bastion.id, base, remove: [office.id] }))?.status === 409);
const base2 = after.map((r) => ({ id: r.id, fp: r.fp }));
const dup = err(() => handle('POST apply', {}, { region: 'us-east-1', groupId: bastion.id, base: base2,
  add: [{ egress: false, proto: 'tcp', from: 22, to: 22, target: '198.51.100.23', description: '' }] }));
ok('duplicate -> failed steps', dup?.result?.ok === false && /Duplicate/.test(dup.result.steps.slice(-1)[0].error));
const missing = err(() => handle('POST apply', {}, { region: 'us-east-1', groupId: bastion.id, base: base2,
  add: [{ egress: false, proto: 'tcp', from: 22, to: 22, target: 'sg-0123456789abcdef0', description: '' }] }));
ok('unknown group ref -> AWS error', /InvalidGroup.NotFound/.test(missing?.result?.steps.slice(-1)[0].error));
const log = handle('GET log', {}).entries;
ok('log newest first, includes failures', log[0].ok === false && log.some((e) => e.steps[0]?.op === 'add' && e.who.passkey === 'Demo user'));
ok('direction switch refused', /cannot switch/.test(err(() => handle('POST apply', {}, { region: 'us-east-1', groupId: bastion.id, base: base2, modify: [{ id: after[0].id, egress: true, proto: 'tcp', from: 1, to: 1, target: '1.2.3.4' }] }))?.message));
ok('bad region', err(() => handle('GET inventory', { region: 'eu-west-1' }))?.message === 'Unknown region: eu-west-1');

// RDS: links, reservations, warnings, graphs (before any edits below).
{
  const r1 = ix['us-east-1'];
  const rw = (kind, re) => Object.values(ix).some((x) => x.rdsWarnings.some((w) => w.kind === kind && re.test(w.text)));
  ok('rds dbs indexed', r1.rds.dbs.size === 3 && r1.rds.dbsByParam.get('prod-postgres16').length === 2);
  ok('rds every param/option group known', Object.values(ix).every((x) => x.raw.dbs.every((d) => d.paramGroups.every((p) => x.rds.paramGroups.has(p.name)) && d.optionGroups.every((o) => x.rds.optionGroups.has(o.name)))));
  ok('multi-AZ db covered by multi-AZ reservation', coveredShare(r1, 'db', 'prod-postgres') === 1);
  ok('replica on demand', coveredShare(r1, 'db', 'prod-postgres-replica') === 0);
  ok('size-flexible EC2 reservation covers both web servers', ['web-1', 'web-2'].every((n) => coveredShare(r1, 'instance', r1.raw.instances.find((i) => i.name === n).id) === 1));
  const c6 = r1.raw.reservedInstances.find((r) => r.type === 'c6i.xlarge');
  ok('half-idle reservation', reservationUse(r1, 'instance', c6.id).used === 4 && reservationUse(r1, 'instance', c6.id).units === 8);
  ok('idle reservation warned', rw('ri', /50% of it is not used/));
  ok('ending reservation warned', rw('dbri', /^Ends in 20 days/));
  ok('zonal reservation covers this server', coveredShare(ix['us-west-2'], 'instance', ix['us-west-2'].raw.instances.find((i) => i.name === 'sg-admin').id) === 1);
  ok('retired reservation ignored', reservationUse(r1, 'instance', r1.raw.reservedInstances.find((r) => r.type === 't3.micro').id) === null);
  ok('no backups warned', rw('db', /No automatic backups/) && !ix['us-east-1'].rdsWarnings.some((w) => w.id === 'prod-postgres-replica' && /backups/.test(w.text)));
  ok('public db warned, not as world-open', rw('db', /^Publicly accessible \(/) && !rw('db', /whole internet reach/));
  ok('cert expiry warned', rw('db', /certificate .* runs out in/));
  ok('pending reboot warned', rw('db', /waiting for a reboot/));
  ok('unused param group', rw('dbpg', /No database/) && !Object.values(ix).some((x) => x.rdsWarnings.some((w) => w.id.startsWith('default.'))));
  const cost = riCost({ count: 2, fixedPrice: 840, usagePrice: 0, recurring: 0.048, duration: 365 * 86400 });
  ok('reservation cost', Math.abs(cost.effectiveHourly - 2 * (840 / 8760 + 0.048)) < 1e-9 && cost.upfront === 1680);
  ok('size units', sizeUnits('large') === 4 && sizeUnits('12xlarge') === 96 && sizeUnits('metal') === null);
  const now = 1.8e9;
  ok('auto period', autoPeriod(now - 3600, now, now) === 60 && autoPeriod(now - 7 * 86400, now, now) === 3600 && autoPeriod(now - 30 * 86400, now - 29 * 86400, now) >= 300);
  ok('min period keeps under the point cap', (86400 * 30) / minPeriod(now - 30 * 86400, now, now) <= 1500);
  ok('ticks ' + niceTicks(0, 87, 4).join(), niceTicks(0, 87, 4).join() === '0,25,50,75,100' && niceTicks(0, 3 * 2 ** 30, 4, 'bytes').every((t) => t % 2 ** 28 === 0));
  ok('format', fmtValue('bytes', 1.5 * 2 ** 30) === '1.5 GiB' && fmtValue('seconds', 0.0025) === '2.5 ms' && fmtValue('percent', 42.123) === '42.1%');
  const pg = handle('GET rds-params', { region: 'us-east-1', group: 'prod-postgres16', defaults: '1' });
  ok('demo params', pg.params.filter((p) => p.source === 'user').length === 6 && pg.defaults.max_connections && pg.params.find((p) => p.name === 'max_connections').value === '800');
  ok('demo params unknown', err(() => handle('GET rds-params', { region: 'us-east-1', group: 'nope' }))?.status === 404);
  const t1 = Math.floor(Date.now() / 1000);
  const allMetrics = [...new Set(CHARTS.flatMap((c) => c.metrics.map(([m]) => m)))];
  const m = handle('GET rds-metrics', { region: 'us-east-1', id: 'prod-postgres-replica', metrics: allMetrics.join(','), start: t1 - 86400, end: t1, period: 300, stat: 'Average' });
  ok('demo metrics', m.series.CPUUtilization.length > 250 && m.series.ReplicaLag.length > 250 && m.series.BurstBalance.length === 0 && m.series.CPUUtilization.every(([, v]) => v >= 0 && v <= 100));
  ok('demo metrics ascending', m.series.ReadIOPS.every((p, i, a) => !i || a[i - 1][0] < p[0]));
  const mx = handle('GET rds-metrics', { region: 'us-east-1', id: 'prod-postgres-replica', metrics: 'CPUUtilization', start: t1 - 86400, end: t1, period: 300, stat: 'Maximum' });
  ok('maximum above average', mx.series.CPUUtilization.reduce((t, p) => t + p[1], 0) > m.series.CPUUtilization.reduce((t, p) => t + p[1], 0));
  ok('metric names checked', /Unknown metric/.test(err(() => handle('GET rds-metrics', { region: 'us-east-1', id: 'x', metrics: 'Evil', start: t1 - 60, end: t1, period: 60 }))?.message));
  ok('point cap checked', /Too many points/.test(err(() => handle('GET rds-metrics', { region: 'us-east-1', id: 'x', metrics: 'CPUUtilization', start: t1 - 30 * 86400, end: t1, period: 60 }))?.message));
  ok('old 1-minute data gone', handle('GET rds-metrics', { region: 'us-east-1', id: 'prod-postgres', metrics: 'CPUUtilization', start: t1 - 20 * 86400, end: t1 - 19 * 86400, period: 60 }).series.CPUUtilization.length === 0);
}

// Validation matches the PHP backend.
const msg = (r) => err(() => parseRule(r))?.message || '';
ok('bad port', msg({ proto: 'tcp', from: 10, to: 5, target: '1.2.3.4' }).startsWith('Bad port'));
ok('bad target', msg({ proto: 'tcp', from: 1, to: 1, target: 'evil; rm' }).startsWith('Not an address'));
ok('bad desc', msg({ proto: 'tcp', from: 1, to: 1, target: '1.2.3.4', description: '<script>' }).startsWith('Descriptions'));
ok('bad expiry', msg({ proto: 'tcp', from: 1, to: 1, target: '1.2.3.4', expiresHours: 5 }) === 'Bad expiry.');
ok('v6 canonical', parseRule({ proto: 'all', target: '2001:db8:0:0:1::5/64' }).cidr6 === '2001:db8::/64' && cidrText(parseCidr('2001:db8:0:1:0:0:0:1/128')) === '2001:db8:0:1::1/128');
ok('v4 host', parseRule({ proto: 'tcp', from: 22, to: 22, target: '10.1.2.3' }).cidr4 === '10.1.2.3/32');

// EC2: every link points at something that exists (except the deliberate gaps).
const e1 = ix['us-east-1'];
const web1 = e1.raw.instances.find((i) => i.name === 'web-1');
ok('demo instance disks', e1.ec2.disksByInstance.get(web1.id).length === 2 && e1.ec2.disksByInstance.get(web1.id).every((d) => e1.ec2.volumes.has(d.volumeId)));
ok('demo every instance AMI known', Object.values(ix).every((x) => x.raw.instances.every((i) => x.ec2.images.has(i.imageId))));
ok('demo every key known', Object.values(ix).every((x) => x.raw.instances.every((i) => !i.keyName || x.ec2.keyByName.has(i.keyName))));
ok('demo root volume suggestion', displayName(e1, 'volume', e1.ec2.volumes.get(web1.blockDevices[0].volumeId)).text === 'web-1 root disk');
const goldSnap = e1.raw.snapshots.find((sn) => /CreateImage/.test(sn.description) && e1.ec2.imageDisks.get(sn.id)?.[0]?.image.amiName === 'web-golden-2024-11' && e1.ec2.imageDisks.get(sn.id)[0].device === '/dev/sdf');
ok('demo AMI snapshot named after AMI', goldSnap && displayName(e1, 'snapshot', goldSnap).text === 'Web golden image Nov sdf');
ok('demo has every kind of tidy-up', ['volume', 'address', 'snapshot', 'image', 'keypair', 'instance'].every((k) => Object.values(ix).some((x) => x.ec2Warnings.some((w) => w.kind === k))));
const unnamedVol = e1.raw.volumes.find((v) => !v.tags.Name && v.attachments.length);

// EC2 tag edits
const tag = (items) => handle('POST ec2-tag', {}, { region: 'us-east-1', items });
ok('tag other key refused', /Only the Name/.test(err(() => tag([{ id: unnamedVol.id, key: 'Owner', value: 'x' }]))?.message));
ok('tag stale -> 409', err(() => tag([{ id: unnamedVol.id, key: 'Name', value: 'x', expect: 'something' }]))?.status === 409);
ok('tag newline refused', /one line/.test(err(() => tag([{ id: unnamedVol.id, key: 'Name', value: 'a\nb' }]))?.message));
const tr = tag([{ id: unnamedVol.id, key: 'Name', value: 'web-1 root', expect: '', label: 'x' }, { id: e1.raw.snapshots[0].id, key: 'Description', value: 'nightly', expect: '' }]);
ok('tag ok', tr.ok && tr.steps.length === 2);
const after1 = handle('GET inventory', { region: 'us-east-1' });
ok('tag saved', after1.volumes.find((v) => v.id === unnamedVol.id).tags.Name === 'web-1 root' && after1.snapshots[0].tags.Description === 'nightly');
ok('group Name tag updates tagName', tag([{ id: e1.raw.groups[0].id, key: 'Name', value: 'Renamed', expect: e1.raw.groups[0].tags.Name || '' }]).ok
  && handle('GET inventory', { region: 'us-east-1' }).groups.find((g) => g.id === e1.raw.groups[0].id).tagName === 'Renamed');
ok('tag log entry', handle('GET log', {}).entries[0].kind === 'ec2');

// EC2 descriptions
const ownAmi = e1.raw.images.find((a) => a.mine && !a.description);
ok('describe snapshot refused', /Description tag/.test(err(() => handle('POST ec2-describe', {}, { region: 'us-east-1', id: e1.raw.snapshots[0].id, value: 'x' }))?.message));
ok('describe blank AMI', handle('POST ec2-describe', {}, { region: 'us-east-1', id: ownAmi.id, value: 'old golden' }).ok);
ok('describe again -> 409', err(() => handle('POST ec2-describe', {}, { region: 'us-east-1', id: ownAmi.id, value: 'again' }))?.status === 409);

// EC2 power
const pw = (inst, action, expectState, region = 'us-east-1') => handle('POST ec2-power', {}, { region, id: inst.id, action, expectState });
const w2 = e1.raw.instances.find((i) => i.name === 'worker-2');
ok('power stale -> 409', err(() => pw(w2, 'start', 'running'))?.status === 409);
ok('power start', pw(w2, 'start', 'stopped').state === 'pending' && handle('GET inventory', { region: 'us-east-1' }).instances.find((i) => i.id === w2.id).state === 'running');
ok('power terminate refused', /Unknown action/.test(err(() => pw(w2, 'terminate', 'running'))?.message));
const selfInst = ix['us-west-2'].raw.instances.find((i) => i.name === 'sg-admin');
ok('power stop own server refused', /runs this site/.test(err(() => pw(selfInst, 'stop', 'running', 'us-west-2'))?.message));

// Expiry job and reset.
const st = JSON.parse(localStorage.getItem('sg-demo-v3'));
st.regions['us-east-1'].rules.find((r) => r.expires).expires = '2000-01-01T00:00:00Z';
localStorage.setItem('sg-demo-v3', JSON.stringify(st));
reset();
ok('reset forgets changes', !handle('GET inventory', { region: 'us-east-1' }).rules.some((r) => r.from === 2222));

// Cost box and chart: prices from the demo, what things cost now
{
  const { priceQuery, pickReserved, effHourly, nowHourly, familyRows } = M_cost;
  const r = 'us-east-1';
  const x = indexRds(indexEc2(indexRegion(handle('GET inventory', { region: r }), ctx), ctx), ctx);
  const web = x.raw.instances.find((i) => i.name === 'web-1');
  const q = priceQuery(r, 'instance', web);
  ok('cost: ec2 query', q.service === 'ec2' && q.family === 'm6i' && q.os === 'Linux/UNIX');
  ok('cost: unknown platform priced as Linux', priceQuery(r, 'instance', { ...web, platform: 'Mystery OS' }).os === 'Linux/UNIX');
  const p = handle('GET prices', q);
  const large = p.sizes.find((s) => s.type === 'm6i.large');
  ok('cost: demo prices have the size', large && large.onDemand > 0);
  ok('cost: 1-yr pick prefers No Upfront', pickReserved(large, 1).payment === 'No Upfront');
  ok('cost: 3-yr pick for RDS falls back to Partial', pickReserved({ reserved: [{ years: 3, payment: 'All Upfront', upfront: 1, hourly: 0 }, { years: 3, payment: 'Partial Upfront', upfront: 1, hourly: 0 }] }, 3).payment === 'Partial Upfront');
  ok('cost: effective hourly spreads upfront', Math.abs(effHourly({ years: 1, upfront: 876, hourly: 0.1 }) - 0.2) < 1e-9);
  const rows = familyRows(p);
  ok('cost: rows cheapest first', rows.every((row, i) => !i || rows[i - 1].onDemand <= row.onDemand) && rows.length > 3);
  ok('cost: rows are hourly', rows.find((row) => row.type === 'm6i.large').onDemand === large.onDemand);
  const { tickMoney, PER } = M_cost;
  ok('cost: tick labels', tickMoney(0) === '$0' && tickMoney(0.05) === '$0.05' && tickMoney(0.125) === '$0.125' && tickMoney(2) === '$2' && tickMoney(2.5) === '$2.5' && tickMoney(2500) === '$2,500');
  const { specText } = M_cost;
  ok('cost: view cycle', M_cost.VIEW_NEXT.hidden === 'table' && M_cost.VIEW_NEXT.table === 'chart' && M_cost.VIEW_NEXT.chart === 'hidden');
  ok('cost: hourly money', M_cost.hourMoney(0.096) === '$0.0960' && M_cost.hourMoney(1.8016) === '$1.8016' && M_cost.hourMoney(1234.5) === '$1,234.5000' && M_cost.hourMoney(0) === '$0');
  const lg = rows.find((row) => row.type === 'm6i.large');
  ok('cost: vcpu and memory', lg.vcpu === 2 && lg.memory === 8 && specText(lg) === '2 vCPU · 8 GiB · 4 units' && lg.units === 4 && specText({ vcpu: null, memory: 0.5 }) === '0.5 GiB');
  ok('cost: units', PER.hour.hours === 1 && PER.month.hours === 730 && PER.year.hours === 8760);
  // web-1 and web-2 are covered by the 2 x m6i.large reservation: billed at its rate.
  const n = nowHourly(x, 'instance', web, large.onDemand);
  const ri = x.raw.reservedInstances.find((i) => i.type === 'm6i.large');
  ok('cost: covered instance at the reservation rate', n.billed && n.share > 0.999 && Math.abs(n.hourly - riCost(ri).effectiveHourly / ri.count) < 1e-9);
  const stopped = x.raw.instances.find((i) => i.state === 'stopped');
  ok('cost: stopped instance costs nothing now', nowHourly(x, 'instance', stopped, 1).hourly === 0 && !nowHourly(x, 'instance', stopped, 1).billed);
  const bare = x.raw.instances.find((i) => i.state === 'running' && !coveredShare(x, 'instance', i.id));
  if (bare) {
    ok('cost: uncovered instance on demand', nowHourly(x, 'instance', bare, 0.5).hourly === 0.5);
    ok('cost: unknown on-demand price gives null', nowHourly(x, 'instance', bare, undefined).hourly === null);
  }
  const db = x.raw.dbs.find((d) => d.id === 'prod-postgres') || x.raw.dbs[0];
  const dq = priceQuery(r, 'db', db);
  ok('cost: rds query', dq.service === 'rds' && dq.family.startsWith('db.') && dq.multiAz === (db.multiAz ? '1' : '0'));
  const dp = handle('GET prices', dq);
  ok('cost: rds prices', dp.sizes.some((s) => s.type === db.class));
}

JSON.stringify(fails);
'''
fails = json.loads(quickjs.Context().eval(js))
for f in fails: print('FAIL', f)
print('all passed' if not fails else f'{len(fails)} failed')
sys.exit(1 if fails else 0)
