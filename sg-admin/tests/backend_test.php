<?php
// Backend tests with a fake AWS: php backend_test.php <sg-admin dir>
declare(strict_types=1);
putenv('SG_ADMIN_DATA=' . sys_get_temp_dir());
@unlink(sys_get_temp_dir() . '/changes.jsonl');
require $argv[1] . '/lib/bootstrap.php';

use Aws\Result;
use Aws\CommandInterface;
use GuzzleHttp\Promise\Create;

$calls = [];
$rules = [
    ['SecurityGroupRuleId' => 'sgr-aaa', 'GroupId' => 'sg-0123456789', 'IsEgress' => false, 'IpProtocol' => 'tcp', 'FromPort' => 22, 'ToPort' => 22, 'CidrIpv4' => '0.0.0.0/0'],
    ['SecurityGroupRuleId' => 'sgr-bbb', 'GroupId' => 'sg-0123456789', 'IsEgress' => true, 'IpProtocol' => '-1', 'FromPort' => -1, 'ToPort' => -1, 'CidrIpv4' => '0.0.0.0/0'],
    ['SecurityGroupRuleId' => 'sgr-ccc', 'GroupId' => 'sg-0123456789', 'IsEgress' => false, 'IpProtocol' => 'tcp', 'FromPort' => 80, 'ToPort' => 80, 'CidrIpv4' => '0.0.0.0/0', 'Description' => 'web'],
];
$failAuthorize = false;
$liveTags = [['ResourceId' => 'vol-0aaaaaaaaaaaaaaa1', 'Key' => 'Name', 'Value' => 'old name']];
$instState = 'running';
$amiDesc = '';
$handler = function (CommandInterface $cmd) use (&$calls, &$rules, &$failAuthorize, &$liveTags, &$instState, &$amiDesc) {
    $name = $cmd->getName();
    $calls[] = [$name, $cmd->toArray()];
    if ($name === 'AuthorizeSecurityGroupIngress' && $failAuthorize) {
        return Create::rejectionFor(new Aws\Ec2\Exception\Ec2Exception('dup', $cmd, ['code' => 'InvalidPermission.Duplicate', 'message' => 'the specified rule already exists']));
    }
    $r = match ($name) {
        'DescribeSecurityGroupRules' => ['SecurityGroupRules' => $rules],
        'DescribeSecurityGroups' => ['SecurityGroups' => [['GroupId' => 'sg-0123456789', 'GroupName' => 'web', 'VpcId' => 'vpc-1', 'Tags' => [['Key' => 'Name', 'Value' => 'Web']]]]],
        'DescribeNetworkInterfaces' => ['NetworkInterfaces' => [['NetworkInterfaceId' => 'eni-1', 'Groups' => [['GroupId' => 'sg-0123456789']], 'Attachment' => ['InstanceId' => 'i-1']]]],
        'DescribeInstances' => ['Reservations' => [['Instances' => [[
            'InstanceId' => 'i-0123456789abcdef0', 'State' => ['Name' => $instState], 'SecurityGroups' => [['GroupId' => 'sg-0123456789']],
            'Tags' => [['Key' => 'Name', 'Value' => 'box']], 'ImageId' => 'ami-0bbbbbbbbbbbbbbb2', 'KeyName' => 'laptop',
            'PrivateIpAddress' => '10.0.0.5', 'LaunchTime' => new Aws\Api\DateTimeResult('2026-11-01T10:00:00Z'),
            'Placement' => ['AvailabilityZone' => 'us-west-2a'], 'RootDeviceName' => '/dev/xvda',
            'BlockDeviceMappings' => [['DeviceName' => '/dev/xvda', 'Ebs' => ['VolumeId' => 'vol-0aaaaaaaaaaaaaaa1', 'DeleteOnTermination' => true]]],
        ]]]]],
        'DescribeVolumes' => ['Volumes' => [['VolumeId' => 'vol-0aaaaaaaaaaaaaaa1', 'Size' => 30, 'VolumeType' => 'gp3', 'State' => 'in-use', 'SnapshotId' => '',
            'Attachments' => [['InstanceId' => 'i-0123456789abcdef0', 'Device' => '/dev/xvda', 'State' => 'attached']]]]],
        'DescribeSnapshots' => ['Snapshots' => [
            ['SnapshotId' => 'snap-0ccccccccccccccc3', 'VolumeId' => 'vol-0aaaaaaaaaaaaaaa1', 'VolumeSize' => 30, 'Description' => '', 'StartTime' => new Aws\Api\DateTimeResult('2026-12-01T00:00:00Z')],
            ['SnapshotId' => 'snap-0ccccccccccccccc4', 'VolumeId' => 'vol-ffffffff', 'VolumeSize' => 8, 'Description' => 'Copied snap-0123 from us-east-1'],
        ]],
        'DescribeImages' => isset($cmd['Owners'])
            ? ['Images' => [['ImageId' => 'ami-0ddddddddddddddd5', 'Name' => 'box-backup', 'SourceInstanceId' => 'i-0123456789abcdef0',
                'BlockDeviceMappings' => [['DeviceName' => '/dev/xvda', 'Ebs' => ['SnapshotId' => 'snap-0ccccccccccccccc3', 'VolumeSize' => 30]]]]]]
            : ['Images' => [['ImageId' => 'ami-0bbbbbbbbbbbbbbb2', 'Name' => 'al2023-ami-2023', 'ImageOwnerAlias' => 'amazon']]],
        'DescribeAddresses' => ['Addresses' => [['AllocationId' => 'eipalloc-0eeeeeeeeeeeeeee6', 'PublicIp' => '198.51.100.7', 'InstanceId' => 'i-0123456789abcdef0']]],
        'DescribeKeyPairs' => ['KeyPairs' => [['KeyPairId' => 'key-0fffffffffffffff7', 'KeyName' => 'laptop', 'KeyType' => 'ed25519']]],
        'DescribeSubnets' => ['Subnets' => [['SubnetId' => 'subnet-1', 'CidrBlock' => '10.0.0.0/24', 'Tags' => [['Key' => 'Name', 'Value' => 'public-a']]]]],
        'DescribeTags' => ['Tags' => $liveTags],
        'DescribeImageAttribute' => ['Description' => ['Value' => $amiDesc]],
        'DescribeNetworkInterfaceAttribute' => ['Description' => []],
        'StopInstances' => ['StoppingInstances' => [['CurrentState' => ['Name' => 'stopping']]]],
        'StartInstances' => ['StartingInstances' => [['CurrentState' => ['Name' => 'pending']]]],
        'DescribeDBInstances' => null,
        'DescribeVpcs' => ['Vpcs' => [['VpcId' => 'vpc-1', 'CidrBlock' => '10.0.0.0/16']]],
        'DescribeManagedPrefixLists' => ['PrefixLists' => []],
        'AuthorizeSecurityGroupIngress', 'AuthorizeSecurityGroupEgress' => ['SecurityGroupRules' => [['SecurityGroupRuleId' => 'sgr-new']]],
        'DescribeReservedInstances' => ['ReservedInstances' => [['ReservedInstancesId' => 'ri-1', 'InstanceType' => 'm6i.large', 'InstanceCount' => 2, 'State' => 'active',
            'Start' => new Aws\Api\DateTimeResult('2026-01-01T00:00:00Z'), 'End' => new Aws\Api\DateTimeResult('2027-01-01T00:00:00Z'), 'Duration' => 31536000,
            'OfferingType' => 'Partial Upfront', 'ProductDescription' => 'Linux/UNIX', 'Scope' => 'Region', 'FixedPrice' => 840.0,
            'RecurringCharges' => [['RecurringChargeAmount' => 0.048, 'RecurringChargeFrequency' => 'Hourly']]]]],
        'DescribeReservedDBInstances' => ['ReservedDBInstances' => [['ReservedDBInstanceId' => 'db-ri', 'DBInstanceClass' => 'db.t3.medium', 'DBInstanceCount' => 1,
            'StartTime' => new Aws\Api\DateTimeResult('2026-01-01T00:00:00Z'), 'Duration' => 31536000, 'ProductDescription' => 'mysql', 'MultiAZ' => false, 'State' => 'active']]],
        'DescribeDBParameterGroups' => ['DBParameterGroups' => [['DBParameterGroupName' => 'tuned', 'DBParameterGroupFamily' => 'mysql8.0', 'Description' => 'mine']]],
        'DescribeOptionGroups' => ['OptionGroupsList' => [['OptionGroupName' => 'audit', 'EngineName' => 'mysql', 'MajorEngineVersion' => '8.0',
            'Options' => [['OptionName' => 'MARIADB_AUDIT_PLUGIN', 'OptionSettings' => [['Name' => 'SERVER_AUDIT_EVENTS', 'Value' => 'CONNECT']]]]]]],
        'DescribeDBParameters' => ['Parameters' => [
            ['ParameterName' => 'max_connections', 'ParameterValue' => '500', 'Source' => 'user', 'ApplyType' => 'dynamic', 'IsModifiable' => true],
            ['ParameterName' => 'binlog_format', 'Source' => 'engine-default', 'ApplyType' => 'dynamic', 'IsModifiable' => true],
        ]],
        'DescribeEngineDefaultParameters' => ['EngineDefaults' => ['Parameters' => [['ParameterName' => 'max_connections', 'ParameterValue' => '{DBInstanceClassMemory/12582880}']]]],
        'GetMetricData' => ['MetricDataResults' => [
            ['Id' => 'm0', 'Timestamps' => [new Aws\Api\DateTimeResult('@' . (time() - 600)), new Aws\Api\DateTimeResult('@' . (time() - 1200))], 'Values' => [12.5, 10.0]],
            ['Id' => 'm1', 'Timestamps' => [], 'Values' => []],
        ]],
        'GetProducts' => (function () use ($cmd) {
            $f = array_column($cmd['Filters'], 'Value', 'Field');
            $types = ['m6i.large' => 0.096, 'm6i.xlarge' => 0.192, 'xm6i.large' => 0.14];
            $page = isset($cmd['NextToken']) ? 1 : 0;
            $list = [];
            foreach ($types as $type => $od) {
                if (str_contains($type, $f['instanceType']) && ($type === 'm6i.xlarge') === ($page === 1)) {
                    $list[] = json_encode(['product' => ['attributes' => ['instanceType' => $type, 'vcpu' => $type === 'm6i.large' ? '2' : '4', 'memory' => $type === 'm6i.large' ? '8 GiB' : '1,024 GiB', 'normalizationSizeFactor' => $type === 'm6i.large' ? '4' : '8', 'ecu' => $type === 'm6i.large' ? 'NA' : '19']], 'terms' => [
                'OnDemand' => ['A.1' => ['priceDimensions' => ['A.1.2' => ['unit' => 'Hrs', 'pricePerUnit' => ['USD' => (string)$od]]]]],
                'Reserved' => [
                    'B.1' => ['termAttributes' => ['LeaseContractLength' => '1yr', 'PurchaseOption' => 'No Upfront', 'OfferingClass' => 'standard'],
                        'priceDimensions' => ['x' => ['unit' => 'Hrs', 'pricePerUnit' => ['USD' => (string)($od * 0.62)]]]],
                    'B.2' => ['termAttributes' => ['LeaseContractLength' => '3yr', 'PurchaseOption' => 'All Upfront', 'OfferingClass' => 'standard'],
                        'priceDimensions' => ['x' => ['unit' => 'Quantity', 'pricePerUnit' => ['USD' => '1000']], 'y' => ['unit' => 'Hrs', 'pricePerUnit' => ['USD' => '0.0000000000']]]],
                    'B.3' => ['termAttributes' => ['LeaseContractLength' => '1yr', 'PurchaseOption' => 'No Upfront', 'OfferingClass' => 'convertible'],
                        'priceDimensions' => ['x' => ['unit' => 'Hrs', 'pricePerUnit' => ['USD' => '0.08']]]],
                ],
            ]]);
                }
            }
            if ($page === 0 && $list) {
                // RDS-style idle-reservation product: same size and price, no reserved terms.
                array_unshift($list, json_encode(['product' => ['attributes' => ['instanceType' => 'm6i.large', 'usagetype' => 'USW2-UnusedBox:m6i.large']],
                    'terms' => ['OnDemand' => ['A.1' => ['priceDimensions' => ['A.1.2' => ['unit' => 'Hrs', 'pricePerUnit' => ['USD' => '0.096']]]]]]]));
            }
            return ['PriceList' => $list] + ($page === 0 ? ['NextToken' => 'p2'] : []);
        })(),
        default => [],
    };
    if ($r === null) {
        return Create::rejectionFor(new Aws\Rds\Exception\RdsException('denied', $cmd, ['code' => 'AccessDenied', 'message' => 'not allowed']));
    }
    return Create::promiseFor(new Result($r));
};
App::setSdk(new Aws\Sdk(['version' => 'latest', 'region' => 'us-west-2', 'credentials' => ['key' => 'k', 'secret' => 's'], 'handler' => $handler]));

$fails = 0;
function check(string $name, bool $ok): void { global $fails; echo ($ok ? 'PASS ' : 'FAIL ') . "$name\n"; $fails += $ok ? 0 : 1; }
function err(callable $f): ?UserError { try { $f(); } catch (UserError $e) { return $e; } return null; }

// Inventory
$inv = Inventory::load('us-west-2');
check('inventory groups', count($inv['groups']) === 1 && $inv['groups'][0]['tagName'] === 'Web');
check('inventory rules + fp', count($inv['rules']) === 3 && strlen($inv['rules'][0]['fp']) === 16);
check('inventory instance', $inv['instances'][0]['name'] === 'box' && $inv['instances'][0]['groups'] === ['sg-0123456789']);
$i0 = $inv['instances'][0];
check('instance links', $i0['imageId'] === 'ami-0bbbbbbbbbbbbbbb2' && $i0['keyName'] === 'laptop' && $i0['blockDevices'][0]['volumeId'] === 'vol-0aaaaaaaaaaaaaaa1' && $i0['launchTime'] === '2026-11-01T10:00:00Z');
check('volume', $inv['volumes'][0]['attachments'][0]['device'] === '/dev/xvda' && $inv['volumes'][0]['snapshotId'] === null);
check('snapshots, copy has no volume', $inv['snapshots'][0]['volumeId'] === 'vol-0aaaaaaaaaaaaaaa1' && $inv['snapshots'][1]['volumeId'] === null && $inv['snapshots'][0]['startTime'] === '2026-12-01T00:00:00Z');
$amis = array_column($inv['images'], null, 'id');
check('own AMI + public AMI of an instance', count($amis) === 2 && $amis['ami-0ddddddddddddddd5']['mine'] && !$amis['ami-0bbbbbbbbbbbbbbb2']['mine'] && $amis['ami-0ddddddddddddddd5']['sourceInstanceId'] === 'i-0123456789abcdef0');
$byFilter = array_values(array_filter($calls, fn($c) => $c[0] === 'DescribeImages' && isset($c[1]['Filters'])));
check('public AMI fetched by filter', $byFilter && $byFilter[0][1]['Filters'][0]['Values'] === ['ami-0bbbbbbbbbbbbbbb2']);
check('eip, key pair, subnet', $inv['addresses'][0]['id'] === 'eipalloc-0eeeeeeeeeeeeeee6' && $inv['keyPairs'][0]['name'] === 'laptop' && $inv['subnets'][0]['name'] === 'public-a');
check('rds denied becomes warning', count($inv['warnings']) === 1 && str_contains($inv['warnings'][0], 'AccessDenied'));
check('bad region refused', err(fn() => Inventory::load('eu-west-1'))?->getMessage() === 'Unknown region: eu-west-1');

check('reserved EC2 instance', $inv['reservedInstances'][0]['count'] === 2 && $inv['reservedInstances'][0]['end'] === '2027-01-01T00:00:00Z' && abs($inv['reservedInstances'][0]['recurring'] - 0.048) < 1e-9);
check('reserved DB end worked out', $inv['dbReserved'][0]['end'] === '2027-01-01T00:00:00Z' && $inv['dbReserved'][0]['product'] === 'mysql');
check('parameter and option groups', $inv['dbParamGroups'][0]['family'] === 'mysql8.0' && $inv['dbOptionGroups'][0]['options'][0]['settings'][0]['value'] === 'CONNECT');
$db = Inventory::db(['DBInstanceIdentifier' => 'app-db', 'Engine' => 'mysql', 'DBInstanceClass' => 'db.t3.medium', 'AllocatedStorage' => 100, 'MultiAZ' => true,
    'DBParameterGroups' => [['DBParameterGroupName' => 'tuned', 'ParameterApplyStatus' => 'pending-reboot']], 'BackupRetentionPeriod' => 0,
    'PendingModifiedValues' => ['DBInstanceClass' => 'db.t3.large'], 'TagList' => [['Key' => 'Name', 'Value' => 'App']]]);
check('db details', $db['class'] === 'db.t3.medium' && $db['multiAz'] && $db['paramGroups'][0]['status'] === 'pending-reboot' && $db['pending'] === ['class' => 'db.t3.large'] && $db['tags']['Name'] === 'App');

// RDS: parameters and graphs (read-only)
$pp = Rds::params('us-west-2', 'tuned', true);
check('params', count($pp['params']) === 2 && $pp['params'][0]['value'] === '500' && $pp['params'][1]['value'] === null && $pp['family'] === 'mysql8.0' && isset($pp['defaults']['max_connections']));
check('params bad name', str_contains((string)err(fn() => Rds::params('us-west-2', 'x; rm', false))?->getMessage(), 'Bad parameter group'));
$mq = fn($over) => Rds::metrics('us-west-2', $over + ['id' => 'app-db', 'metrics' => 'CPUUtilization,ReadIOPS', 'start' => time() - 3600, 'end' => time(), 'period' => 60, 'stat' => 'Average']);
$calls = [];
$m = $mq([]);
$gm = array_values(array_filter($calls, fn($c) => $c[0] === 'GetMetricData'))[0][1];
check('metrics query', $gm['MetricDataQueries'][0]['MetricStat']['Metric']['Dimensions'][0] === ['Name' => 'DBInstanceIdentifier', 'Value' => 'app-db'] && $gm['MetricDataQueries'][1]['MetricStat']['Metric']['MetricName'] === 'ReadIOPS');
check('metrics sorted oldest first', count($m['series']['CPUUtilization']) === 2 && $m['series']['CPUUtilization'][0][1] === 10.0 && $m['series']['ReadIOPS'] === []);
check('metrics unknown metric', str_contains((string)err(fn() => $mq(['metrics' => 'CPUUtilization,Evil']))?->getMessage(), 'Unknown metric'));
check('metrics bad period', str_contains((string)err(fn() => $mq(['period' => 7]))?->getMessage(), 'Period'));
check('metrics too many points', str_contains((string)err(fn() => $mq(['start' => time() - 30 * 86400]))?->getMessage(), 'Too many points'));
check('metrics too old', str_contains((string)err(fn() => $mq(['start' => time() - 500 * 86400, 'period' => 86400]))?->getMessage(), '15 months'));
check('metrics bad stat', str_contains((string)err(fn() => $mq(['stat' => 'p99; drop']))?->getMessage(), 'Unknown statistic'));

$base = array_map(fn($r) => ['id' => $r['id'], 'fp' => $r['fp']], $inv['rules']);
$who = ['ip' => '1.2.3.4', 'email' => 't@example.com'];

// Conflict
$stale = $base; $stale[0]['fp'] = 'x';
$e = err(fn() => RuleChanges::apply(['region' => 'us-west-2', 'groupId' => 'sg-0123456789', 'base' => $stale, 'remove' => ['sgr-aaa']], $who));
check('stale base -> 409', $e?->status === 409);
$e = err(fn() => RuleChanges::apply(['region' => 'us-west-2', 'groupId' => 'sg-0123456789', 'base' => array_slice($base, 1), 'remove' => ['sgr-bbb']], $who));
check('missing base rule -> 409', $e?->status === 409);

// Validation
$v = fn($rule) => err(fn() => RuleChanges::parseRule($rule))?->getMessage();
check('bad port', str_contains((string)$v(['proto' => 'tcp', 'from' => 10, 'to' => 5, 'target' => '1.2.3.4']), 'Bad port'));
check('bad target', str_contains((string)$v(['proto' => 'tcp', 'from' => 1, 'to' => 1, 'target' => 'evil; rm']), 'Not an address'));
check('bad desc', str_contains((string)$v(['proto' => 'tcp', 'from' => 1, 'to' => 1, 'target' => '1.2.3.4', 'description' => '<script>']), 'Descriptions'));
check('bad expiry', $v(['proto' => 'tcp', 'from' => 1, 'to' => 1, 'target' => '1.2.3.4', 'expiresHours' => 5]) === 'Bad expiry.');
check('bad proto', str_contains((string)$v(['proto' => 'gre', 'target' => '1.2.3.4']), 'Unknown protocol'));
$r = RuleChanges::parseRule(['proto' => 'tcp', 'from' => '443', 'to' => '443', 'target' => '10.1.2.3/16']);
check('cidr canonical', $r['cidr4'] === '10.1.0.0/16');
$r = RuleChanges::parseRule(['proto' => 'all', 'from' => 5, 'to' => 9, 'target' => '2001:db8::1']);
check('v6 host + all traffic', $r['cidr6'] === '2001:db8::1/128' && $r['proto'] === '-1' && $r['from'] === -1);
check('sg target', RuleChanges::parseRule(['proto' => 'tcp', 'from' => 3306, 'to' => 3306, 'target' => 'sg-0abc12345'])['refGroup'] === 'sg-0abc12345');
$e = err(fn() => RuleChanges::apply(['region' => 'us-west-2', 'groupId' => 'sg-0123456789', 'base' => $base, 'modify' => [['id' => 'sgr-bbb', 'egress' => false, 'proto' => 'tcp', 'from' => 1, 'to' => 1, 'target' => '1.2.3.4']]], $who));
check('direction switch refused', str_contains((string)$e?->getMessage(), 'cannot switch'));
$e = err(fn() => RuleChanges::apply(['region' => 'us-west-2', 'groupId' => 'sg-0123456789', 'base' => $base, 'remove' => ['sgr-zzz']], $who));
check('unknown rule refused', str_contains((string)$e?->getMessage(), 'not in this group'));

// Success: add (with expiry), modify, remove in/out
$calls = [];
$res = RuleChanges::apply([
    'region' => 'us-west-2', 'groupId' => 'sg-0123456789', 'base' => $base,
    'add' => [['egress' => false, 'proto' => 'tcp', 'from' => 22, 'to' => 22, 'target' => '203.0.113.80/32', 'description' => 'SSH', 'expiresHours' => 2]],
    'modify' => [['id' => 'sgr-ccc', 'egress' => false, 'proto' => 'tcp', 'from' => 443, 'to' => 443, 'target' => '0.0.0.0/0', 'description' => 'https']],
    'remove' => ['sgr-aaa', 'sgr-bbb'],
], $who);
$names = array_column($calls, 0);
check('apply ok', $res['ok'] && count($res['steps']) === 4);
check('order add, modify, revoke', $names === ['DescribeSecurityGroupRules', 'AuthorizeSecurityGroupIngress', 'ModifySecurityGroupRules', 'RevokeSecurityGroupIngress', 'RevokeSecurityGroupEgress']);
$auth = $calls[1][1];
check('authorize args', $auth['IpPermissions'][0] === ['IpProtocol' => 'tcp', 'FromPort' => 22, 'ToPort' => 22, 'IpRanges' => [['CidrIp' => '203.0.113.80/32', 'Description' => 'SSH']]]);
$exp = strtotime($auth['TagSpecifications'][0]['Tags'][0]['Value']);
check('expiry tag ~2h', $auth['TagSpecifications'][0]['Tags'][0]['Key'] === 'sg-admin:expires' && abs($exp - time() - 7200) < 5);
check('modify args', $calls[2][1]['SecurityGroupRules'][0] === ['SecurityGroupRuleId' => 'sgr-ccc', 'SecurityGroupRule' => ['IpProtocol' => 'tcp', 'Description' => 'https', 'FromPort' => 443, 'ToPort' => 443, 'CidrIpv4' => '0.0.0.0/0']]);
check('revoke ids', $calls[3][1]['SecurityGroupRuleIds'] === ['sgr-aaa'] && $calls[4][1]['SecurityGroupRuleIds'] === ['sgr-bbb']);
$log = ChangeLog::recent();
check('logged', count($log) === 1 && $log[0]['who']['email'] === 't@example.com' && $log[0]['steps'][0]['rule'] === 'in tcp 22 from 203.0.113.80/32 (SSH) [expires in 2h]');

// Failure stops before removing anything
$calls = []; $failAuthorize = true;
$res = RuleChanges::apply(['region' => 'us-west-2', 'groupId' => 'sg-0123456789', 'base' => $base,
    'add' => [['proto' => 'tcp', 'from' => 22, 'to' => 22, 'target' => '1.1.1.1']], 'remove' => ['sgr-aaa']], $who);
check('failure stops, nothing revoked', !$res['ok'] && !in_array('RevokeSecurityGroupIngress', array_column($calls, 0), true) && str_contains(end($res['steps'])['error'], 'InvalidPermission.Duplicate'));
check('failure logged', ChangeLog::recent()[0]['ok'] === false);

// EC2: Name / Description tags
$tag = fn($items) => Ec2Changes::tag(['region' => 'us-west-2', 'items' => $items], $who);
check('tag key limited', str_contains((string)err(fn() => $tag([['id' => 'vol-0aaaaaaaaaaaaaaa1', 'key' => 'Owner', 'value' => 'x']]))?->getMessage(), 'Only the Name'));
check('tag bad id', str_contains((string)err(fn() => $tag([['id' => 'subnet-0aaaaaaaa', 'key' => 'Name', 'value' => 'x']]))?->getMessage(), 'Not an id'));
check('tag newline refused', str_contains((string)err(fn() => $tag([['id' => 'vol-0aaaaaaaaaaaaaaa1', 'key' => 'Name', 'value' => "a\nb", 'expect' => 'old name']]))?->getMessage(), 'one line'));
check('tag stale -> 409', err(fn() => $tag([['id' => 'vol-0aaaaaaaaaaaaaaa1', 'key' => 'Name', 'value' => 'new', 'expect' => '']]))?->status === 409);
$calls = [];
$res = $tag([
    ['id' => 'vol-0aaaaaaaaaaaaaaa1', 'key' => 'Name', 'value' => 'box root ✓', 'expect' => 'old name', 'label' => 'old name'],
    ['id' => 'snap-0ccccccccccccccc3', 'key' => 'Description', 'value' => 'before upgrade', 'expect' => ''],
    ['id' => 'snap-0ccccccccccccccc4', 'key' => 'Name', 'value' => '', 'expect' => ''],
]);
$names = array_column($calls, 0);
check('tag applied, unchanged skipped', $res['ok'] && count($res['steps']) === 2 && $names === ['DescribeTags', 'CreateTags', 'CreateTags']);
check('tag args', $calls[1][1]['Resources'] === ['vol-0aaaaaaaaaaaaaaa1'] && $calls[1][1]['Tags'] === [['Key' => 'Name', 'Value' => 'box root ✓']]);
check('tag log', ChangeLog::recent()[0]['kind'] === 'ec2' && ChangeLog::recent()[0]['steps'][0]['text'] === 'Name "old name" → "box root ✓"');
$calls = [];
$res = $tag([['id' => 'vol-0aaaaaaaaaaaaaaa1', 'key' => 'Name', 'value' => '', 'expect' => 'old name']]);
check('empty value deletes tag', $res['ok'] && $calls[1][0] === 'DeleteTags' && $calls[1][1]['Tags'] === [['Key' => 'Name']]);

// EC2: real descriptions, blank only
$d = fn($id, $v) => Ec2Changes::describe(['region' => 'us-west-2', 'id' => $id, 'value' => $v], $who);
check('describe snapshot refused', str_contains((string)err(fn() => $d('snap-0ccccccccccccccc3', 'x'))?->getMessage(), 'Description tag'));
$amiDesc = 'already set';
check('describe non-blank -> 409', err(fn() => $d('ami-0ddddddddddddddd5', 'x'))?->status === 409);
$amiDesc = ''; $calls = [];
$res = $d('ami-0ddddddddddddddd5', 'nightly box image');
check('describe AMI', $res['ok'] && end($calls)[0] === 'ModifyImageAttribute' && end($calls)[1]['Description'] === ['Value' => 'nightly box image']);
$calls = [];
check('describe ENI', $d('eni-0123456789abcdef0', 'proxy')['ok'] && end($calls)[0] === 'ModifyNetworkInterfaceAttribute');

// EC2: start / stop / reboot
$p = fn($action, $expect, $self = []) => Ec2Changes::power(['region' => 'us-west-2', 'id' => 'i-0123456789abcdef0', 'action' => $action, 'expectState' => $expect], $who, $self);
check('power bad action', str_contains((string)err(fn() => $p('terminate', 'running'))?->getMessage(), 'Unknown action'));
check('power not an instance', str_contains((string)err(fn() => Ec2Changes::power(['region' => 'us-west-2', 'id' => 'vol-0aaaaaaaaaaaaaaa1', 'action' => 'stop'], $who, []))?->getMessage(), 'Only instances'));
check('power stale state -> 409', err(fn() => $p('stop', 'stopped'))?->status === 409);
check('start a running instance refused', str_contains((string)err(fn() => $p('start', 'running'))?->getMessage(), 'Cannot start'));
check('stop own server refused', str_contains((string)err(fn() => $p('stop', 'running', ['10.0.0.5']))?->getMessage(), 'runs this site'));
check('reboot own server refused', str_contains((string)err(fn() => $p('reboot', 'running', ['10.0.0.5']))?->getMessage(), 'runs this site'));
$calls = [];
$res = $p('stop', 'running', ['10.9.9.9']);
check('stop', $res['ok'] && $res['state'] === 'stopping' && end($calls)[0] === 'StopInstances' && end($calls)[1]['InstanceIds'] === ['i-0123456789abcdef0']);
$instState = 'stopped';
check('start own server allowed', $p('start', 'stopped', ['10.0.0.5'])['state'] === 'pending');
check('power logged', ChangeLog::recent()[0]['action'] === 'power' && ChangeLog::recent()[0]['steps'][0]['text'] === 'start (was stopped)');
check('no destructive calls ever made', !array_intersect(array_column($calls, 0), ['TerminateInstances', 'DeleteVolume', 'DeleteSnapshot', 'DeregisterImage', 'ReleaseAddress']));

// Prices (Price List API)
@array_map('unlink', glob(sys_get_temp_dir() . '/prices/*.json') ?: []);
$calls = [];
$pr = Pricing::family('us-west-2', ['service' => 'ec2', 'family' => 'm6i', 'os' => 'Linux/UNIX']);
$gp = array_values(array_filter($calls, fn($c) => $c[0] === 'GetProducts'));
check('prices: one query per family, paged', count($gp) === 2 && $gp[0][1]['Filters'][0] === ['Type' => 'CONTAINS', 'Field' => 'instanceType', 'Value' => 'm6i.']);
$f0 = array_column($gp[0][1]['Filters'], 'Value', 'Field');
check('prices: ec2 filters', $f0['regionCode'] === 'us-west-2' && $f0['operatingSystem'] === 'Linux' && $f0['tenancy'] === 'Shared' && $f0['capacitystatus'] === 'Used' && $f0['preInstalledSw'] === 'NA');
check('prices: this family only, both pages', array_column($pr['sizes'], 'type') === ['m6i.large', 'm6i.xlarge']);
check('prices: on demand', abs($pr['sizes'][0]['onDemand'] - 0.096) < 1e-9);
check('prices: units and ecu', $pr['sizes'][0]['units'] === 4.0 && $pr['sizes'][0]['ecu'] === null && $pr['sizes'][1]['ecu'] === 19.0);
check('prices: vcpu and memory', $pr['sizes'][0]['vcpu'] === 2 && $pr['sizes'][0]['memory'] === 8.0 && $pr['sizes'][1]['memory'] === 1024.0);
check('prices: standard reserved only, with upfront', count($pr['sizes'][0]['reserved']) === 2 && $pr['sizes'][0]['reserved'][1] === ['years' => 3, 'payment' => 'All Upfront', 'upfront' => 1000.0, 'hourly' => 0.0]);
$calls = [];
Pricing::family('us-west-2', ['service' => 'ec2', 'family' => 'm6i', 'os' => 'Linux/UNIX']);
check('prices: cached', !array_filter($calls, fn($c) => $c[0] === 'GetProducts'));
$calls = [];
Pricing::family('us-west-2', ['service' => 'rds', 'family' => 'db.r6g', 'engine' => 'sqlserver-se', 'license' => 'license-included', 'multiAz' => '1']);
$f1 = array_column(array_values(array_filter($calls, fn($c) => $c[0] === 'GetProducts'))[0][1]['Filters'], 'Value', 'Field');
check('prices: rds filters', $f1['databaseEngine'] === 'SQL Server' && $f1['databaseEdition'] === 'Standard' && $f1['licenseModel'] === 'License included' && $f1['deploymentOption'] === 'Multi-AZ' && $f1['instanceType'] === 'db.r6g.');
$calls = [];
Pricing::family('us-west-2', ['service' => 'rds', 'family' => 'db.r6g', 'engine' => 'aurora-postgresql', 'multiAz' => '1']);
$f2 = array_column(array_values(array_filter($calls, fn($c) => $c[0] === 'GetProducts'))[0][1]['Filters'], 'Value', 'Field');
check('prices: aurora has no multi-az price', $f2['deploymentOption'] === 'Single-AZ' && !isset($f2['databaseEdition']));
check('prices: bad family', str_contains((string)err(fn() => Pricing::family('us-west-2', ['service' => 'ec2', 'family' => 'm6i;x']))?->getMessage(), 'Bad instance family'));
check('prices: rds family needs db.', str_contains((string)err(fn() => Pricing::family('us-west-2', ['service' => 'rds', 'family' => 'r6g', 'engine' => 'mysql']))?->getMessage(), 'Bad database'));
check('prices: unknown engine', str_contains((string)err(fn() => Pricing::family('us-west-2', ['service' => 'rds', 'family' => 'db.r6g', 'engine' => 'nope']))?->getMessage(), 'No prices for engine'));
check('prices: unknown region', (bool)err(fn() => Pricing::family('mars-1', ['service' => 'ec2', 'family' => 'm6i'])));
@array_map('unlink', glob(sys_get_temp_dir() . '/prices/*.json') ?: []);

exit($fails ? 1 : 0);
