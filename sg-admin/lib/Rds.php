<?php
declare(strict_types=1);

/**
 * RDS reads that are too big or too slow for the region inventory: the
 * parameters of one parameter group, and CloudWatch graphs of one database.
 * Nothing here changes anything; RDS changes are links to the AWS console.
 */
final class Rds
{
    /** CloudWatch metrics the graphs may ask for (namespace AWS/RDS). */
    public const METRICS = [
        'CPUUtilization', 'DatabaseConnections', 'FreeableMemory', 'FreeStorageSpace', 'SwapUsage',
        'ReadIOPS', 'WriteIOPS', 'ReadLatency', 'WriteLatency', 'ReadThroughput', 'WriteThroughput',
        'NetworkReceiveThroughput', 'NetworkTransmitThroughput', 'DiskQueueDepth', 'BurstBalance',
        'CPUCreditBalance', 'CPUCreditUsage', 'ReplicaLag', 'EBSIOBalance%', 'EBSByteBalance%',
    ];
    public const PERIODS = [60, 300, 900, 3600, 21600, 86400];
    public const STATS = ['Average', 'Maximum', 'Minimum', 'Sum', 'SampleCount'];
    /** Points per line at most; the page picks a period that stays under it. */
    public const MAX_POINTS = 1500;
    /** CloudWatch keeps RDS metrics for 455 days (15 months). */
    public const MAX_AGE = 455 * 86400;

    private static function name(string $v, string $what): string
    {
        // RDS identifiers and group names: letters, digits, hyphens (and dots
        // and underscores in some group names).
        if (!preg_match('/^[A-Za-z][A-Za-z0-9._-]{0,254}$/', $v)) {
            throw new UserError("Bad $what: $v");
        }
        return $v;
    }

    /**
     * Parameters of one DB parameter group. With defaults=1 the engine's
     * defaults for its family come too, so changed values can be compared.
     */
    public static function params(string $region, string $group, bool $withDefaults): array
    {
        $rds = App::rds($region);
        $group = self::name($group, 'parameter group');
        $out = ['group' => $group, 'params' => [], 'defaults' => null];
        foreach ($rds->getPaginator('DescribeDBParameters', ['DBParameterGroupName' => $group]) as $page) {
            foreach ($page['Parameters'] ?? [] as $p) {
                $out['params'][] = self::param($p);
            }
        }
        if ($withDefaults) {
            $fam = $rds->describeDBParameterGroups(['DBParameterGroupName' => $group])['DBParameterGroups'][0]['DBParameterGroupFamily'] ?? null;
            if ($fam) {
                $out['family'] = $fam;
                $out['defaults'] = [];
                try {
                    foreach ($rds->getPaginator('DescribeEngineDefaultParameters', ['DBParameterGroupFamily' => $fam]) as $page) {
                        foreach ($page['EngineDefaults']['Parameters'] ?? [] as $p) {
                            if (array_key_exists('ParameterValue', $p)) {
                                $out['defaults'][$p['ParameterName']] = (string)$p['ParameterValue'];
                            }
                        }
                    }
                } catch (Throwable $e) {
                    $out['defaults'] = null;
                    $out['defaultsError'] = aws_message($e);
                }
            }
        }
        return $out;
    }

    private static function param(array $p): array
    {
        return [
            'name' => $p['ParameterName'] ?? '',
            'value' => array_key_exists('ParameterValue', $p) ? (string)$p['ParameterValue'] : null,
            'source' => $p['Source'] ?? '',
            'applyType' => $p['ApplyType'] ?? '',
            'dataType' => $p['DataType'] ?? '',
            'allowed' => $p['AllowedValues'] ?? '',
            'modifiable' => (bool)($p['IsModifiable'] ?? false),
            'description' => $p['Description'] ?? '',
            'minVersion' => $p['MinimumEngineVersion'] ?? null,
        ];
    }

    /**
     * Graph data for one database.
     * Query: id, metrics (comma list), start, end (unix seconds), period, stat.
     * Returns {period, series: {metric: [[t, v], ...]}} oldest first.
     */
    public static function metrics(string $region, array $q): array
    {
        App::checkRegion($region);
        $id = self::name((string)($q['id'] ?? ''), 'database id');
        $metrics = array_values(array_unique(array_filter(explode(',', (string)($q['metrics'] ?? '')))));
        if (!$metrics || count($metrics) > count(self::METRICS)) {
            throw new UserError('Ask for 1 to ' . count(self::METRICS) . ' metrics.');
        }
        foreach ($metrics as $m) {
            if (!in_array($m, self::METRICS, true)) {
                throw new UserError("Unknown metric: $m");
            }
        }
        $period = (int)($q['period'] ?? 0);
        if (!in_array($period, self::PERIODS, true)) {
            throw new UserError('Period must be one of ' . implode(', ', self::PERIODS) . ' seconds.');
        }
        $stat = (string)($q['stat'] ?? 'Average');
        if (!in_array($stat, self::STATS, true)) {
            throw new UserError("Unknown statistic: $stat");
        }
        $now = time();
        $start = (int)($q['start'] ?? 0);
        $end = (int)($q['end'] ?? 0);
        if ($end <= $start || $end > $now + 3600 || $start < $now - self::MAX_AGE) {
            throw new UserError('Pick a time range within the last 15 months.');
        }
        if (($end - $start) / $period > self::MAX_POINTS) {
            throw new UserError('Too many points for that range: pick a longer period.');
        }

        $queries = [];
        foreach ($metrics as $i => $m) {
            $queries[] = [
                'Id' => "m$i",
                'MetricStat' => [
                    'Metric' => ['Namespace' => 'AWS/RDS', 'MetricName' => $m, 'Dimensions' => [['Name' => 'DBInstanceIdentifier', 'Value' => $id]]],
                    'Period' => $period,
                    'Stat' => $stat,
                ],
                'ReturnData' => true,
            ];
        }
        $series = array_fill_keys($metrics, []);
        $pages = App::cloudwatch($region)->getPaginator('GetMetricData', [
            'MetricDataQueries' => $queries,
            'StartTime' => $start,
            'EndTime' => $end,
            'ScanBy' => 'TimestampAscending',
        ]);
        $messages = [];
        foreach ($pages as $page) {
            foreach ($page['MetricDataResults'] ?? [] as $r) {
                $m = $metrics[(int)substr($r['Id'], 1)] ?? null;
                if ($m === null) {
                    continue;
                }
                foreach ($r['Timestamps'] ?? [] as $k => $t) {
                    $ts = $t instanceof DateTimeInterface ? $t->getTimestamp() : strtotime((string)$t);
                    $series[$m][] = [$ts, (float)($r['Values'][$k] ?? 0)];
                }
            }
            foreach ($page['Messages'] ?? [] as $msg) {
                $messages[] = $msg['Value'] ?? '';
            }
        }
        foreach ($series as &$pts) {
            usort($pts, fn($a, $b) => $a[0] <=> $b[0]);
        }
        return ['id' => $id, 'period' => $period, 'stat' => $stat, 'start' => $start, 'end' => $end, 'series' => $series, 'messages' => array_values(array_filter($messages))];
    }
}
