<?php
declare(strict_types=1);

/**
 * List prices for every size of one EC2 or RDS instance family in a region,
 * from the AWS Price List API (pricing:GetProducts; read-only). On demand and
 * standard reserved (1 and 3 years, each payment option), per instance-hour.
 * Prices change rarely, so answers are cached on disk for a week.
 */
final class Pricing
{
    public const TTL = 7 * 86400;

    /** EC2 PlatformDetails -> [operatingSystem, preInstalledSw] in the price list. */
    public const EC2_OS = [
        'Linux/UNIX' => ['Linux', 'NA'],
        'Red Hat Enterprise Linux' => ['RHEL', 'NA'],
        'Red Hat Enterprise Linux with HA' => ['Red Hat Enterprise Linux with HA', 'NA'],
        'SUSE Linux' => ['SUSE', 'NA'],
        'Ubuntu Pro' => ['Ubuntu Pro', 'NA'],
        'Windows' => ['Windows', 'NA'],
        'Windows with SQL Server Standard' => ['Windows', 'SQL Std'],
        'Windows with SQL Server Enterprise' => ['Windows', 'SQL Ent'],
        'Windows with SQL Server Web' => ['Windows', 'SQL Web'],
        'Linux with SQL Server Standard' => ['Linux', 'SQL Std'],
        'Linux with SQL Server Enterprise' => ['Linux', 'SQL Ent'],
        'Linux with SQL Server Web' => ['Linux', 'SQL Web'],
    ];

    /** RDS engine -> [databaseEngine, databaseEdition or null] in the price list. */
    public const RDS_ENGINE = [
        'mysql' => ['MySQL', null],
        'mariadb' => ['MariaDB', null],
        'postgres' => ['PostgreSQL', null],
        'aurora' => ['Aurora MySQL', null],
        'aurora-mysql' => ['Aurora MySQL', null],
        'aurora-postgresql' => ['Aurora PostgreSQL', null],
        'oracle-ee' => ['Oracle', 'Enterprise'],
        'oracle-ee-cdb' => ['Oracle', 'Enterprise'],
        'oracle-se2' => ['Oracle', 'Standard Two'],
        'oracle-se2-cdb' => ['Oracle', 'Standard Two'],
        'sqlserver-ee' => ['SQL Server', 'Enterprise'],
        'sqlserver-se' => ['SQL Server', 'Standard'],
        'sqlserver-ex' => ['SQL Server', 'Express'],
        'sqlserver-web' => ['SQL Server', 'Web'],
    ];

    public const RDS_LICENSE = [
        'license-included' => 'License included',
        'bring-your-own-license' => 'Bring your own license',
    ];

    /**
     * Query: service (ec2|rds), family (m6i, db.r6g), and for EC2 os
     * (PlatformDetails), for RDS engine, license and multiAz (0|1).
     * Returns {service, region, family, what, currency, fetched, sizes: [{type,
     * onDemand, vcpu, memory (GiB), units, ecu, reserved: [{years, payment, upfront, hourly}]}]}.
     */
    public static function family(string $region, array $q): array
    {
        App::checkRegion($region);
        $service = (string)($q['service'] ?? '');
        $family = (string)($q['family'] ?? '');
        if ($service === 'ec2') {
            if (!preg_match('/^[a-z][a-z0-9-]{0,24}$/', $family)) {
                throw new UserError("Bad instance family: $family");
            }
            $os = (string)($q['os'] ?? 'Linux/UNIX');
            if (!isset(self::EC2_OS[$os])) {
                throw new UserError("No prices for platform: $os");
            }
            [$osName, $sw] = self::EC2_OS[$os];
            $code = 'AmazonEC2';
            $filters = ['regionCode' => $region, 'operatingSystem' => $osName, 'preInstalledSw' => $sw,
                'tenancy' => 'Shared', 'capacitystatus' => 'Used', 'licenseModel' => 'No License required'];
            $what = $os;
        } elseif ($service === 'rds') {
            if (!preg_match('/^db\.[a-z][a-z0-9-]{0,24}$/', $family)) {
                throw new UserError("Bad database class family: $family");
            }
            $engine = (string)($q['engine'] ?? '');
            if (!isset(self::RDS_ENGINE[$engine])) {
                throw new UserError("No prices for engine: $engine");
            }
            [$engName, $edition] = self::RDS_ENGINE[$engine];
            $license = self::RDS_LICENSE[(string)($q['license'] ?? '')] ?? 'No license required';
            $aurora = str_starts_with($engName, 'Aurora');
            // Aurora bills each instance on its own: no Multi-AZ price.
            $multiAz = !$aurora && ($q['multiAz'] ?? '') === '1';
            $code = 'AmazonRDS';
            $filters = ['regionCode' => $region, 'databaseEngine' => $engName, 'licenseModel' => $license,
                'deploymentOption' => $multiAz ? 'Multi-AZ' : 'Single-AZ'];
            if ($edition) {
                $filters['databaseEdition'] = $edition;
            }
            $what = trim("$engName" . ($edition ? " $edition" : '') . ($multiAz ? ' Multi-AZ' : ($aurora ? '' : ' Single-AZ')));
        } else {
            throw new UserError('Service must be ec2 or rds.');
        }

        $cacheKey = sha1(json_encode([3, $code, $family, $filters])); // 3: with vcpu, memory, units and ecu
        $cached = self::cacheGet($cacheKey);
        if ($cached) {
            return $cached;
        }

        // One query for the whole family (instanceType contains "m6i."), in
        // pages: a query per size hits the API's rate limit.
        $f = [['Type' => 'CONTAINS', 'Field' => 'instanceType', 'Value' => "$family."]];
        foreach ($filters as $field => $value) {
            $f[] = ['Type' => 'TERM_MATCH', 'Field' => $field, 'Value' => $value];
        }
        $best = [];
        $pages = App::pricing()->getPaginator('GetProducts', ['ServiceCode' => $code, 'Filters' => $f, 'FormatVersion' => 'aws_v1', 'MaxResults' => 100]);
        foreach ($pages as $page) {
            foreach ($page['PriceList'] ?? [] as $json) {
                $raw = is_string($json) ? json_decode($json, true) : (array)$json;
                $type = (string)($raw['product']['attributes']['instanceType'] ?? '');
                // Only this family ("m6i.", not "m6in." or "xm6i.").
                if (!str_starts_with($type, "$family.")) {
                    continue;
                }
                // RDS also lists the charge for idle reserved capacity
                // (usagetype "...UnusedBox:..."): same price, no reserved terms.
                if (stripos((string)($raw['product']['attributes']['usagetype'] ?? ''), 'Unused') !== false) {
                    continue;
                }
                $p = self::product($raw);
                // Several products can match one size (such as Aurora standard
                // and I/O-Optimized): keep the cheapest on-demand one.
                if ($p && (!isset($best[$type]) || [$p['onDemand'], -count($p['reserved'])] < [$best[$type]['onDemand'], -count($best[$type]['reserved'])])) {
                    $best[$type] = $p;
                }
            }
        }
        $sizes = [];
        foreach ($best as $type => $p) {
            $sizes[] = ['type' => $type] + $p;
        }
        usort($sizes, fn($a, $b) => $a['onDemand'] <=> $b['onDemand']);
        $out = ['service' => $service, 'region' => $region, 'family' => $family, 'what' => $what, 'currency' => 'USD',
            'fetched' => gmdate('Y-m-d\TH:i:s\Z'), 'sizes' => $sizes];
        if ($sizes) {
            self::cachePut($cacheKey, $out);
        }
        return $out;
    }

    /** On-demand and standard reserved prices of one price-list product, in USD. */
    public static function product(?array $p): ?array
    {
        $onDemand = null;
        foreach ($p['terms']['OnDemand'] ?? [] as $term) {
            foreach ($term['priceDimensions'] ?? [] as $dim) {
                if (strcasecmp($dim['unit'] ?? '', 'Hrs') === 0 && isset($dim['pricePerUnit']['USD'])) {
                    $onDemand = (float)$dim['pricePerUnit']['USD'];
                }
            }
        }
        if ($onDemand === null || $onDemand <= 0) {
            return null;
        }
        $reserved = [];
        foreach ($p['terms']['Reserved'] ?? [] as $term) {
            $a = $term['termAttributes'] ?? [];
            if (($a['OfferingClass'] ?? 'standard') !== 'standard') {
                continue;
            }
            $years = (int)($a['LeaseContractLength'] ?? 0);
            if ($years !== 1 && $years !== 3) {
                continue;
            }
            $upfront = 0.0;
            $hourly = 0.0;
            foreach ($term['priceDimensions'] ?? [] as $dim) {
                $usd = (float)($dim['pricePerUnit']['USD'] ?? 0);
                if (strcasecmp($dim['unit'] ?? '', 'Quantity') === 0) {
                    $upfront += $usd;
                } elseif (strcasecmp($dim['unit'] ?? '', 'Hrs') === 0) {
                    $hourly += $usd;
                }
            }
            $reserved[] = ['years' => $years, 'payment' => (string)($a['PurchaseOption'] ?? ''), 'upfront' => $upfront, 'hourly' => $hourly];
        }
        usort($reserved, fn($x, $y) => [$x['years'], $x['payment']] <=> [$y['years'], $y['payment']]);
        $attr = $p['product']['attributes'] ?? [];
        $vcpu = is_numeric($attr['vcpu'] ?? null) ? (int)$attr['vcpu'] : null;
        // "16 GiB", "0.5 GiB", "1,024 GiB"
        $memory = preg_match('/^([\d.,]+)\s*GiB$/i', trim((string)($attr['memory'] ?? '')), $m) ? (float)str_replace(',', '', $m[1]) : null;
        // Normalization factor (size-flexibility units: small = 1, large = 4)
        // and EC2 Compute Units ("NA" on current generations, absent on RDS).
        $num = fn($v) => is_numeric($v) ? (float)$v : null;
        return ['onDemand' => $onDemand, 'reserved' => $reserved, 'vcpu' => $vcpu, 'memory' => $memory,
            'units' => $num($attr['normalizationSizeFactor'] ?? null), 'ecu' => $num($attr['ecu'] ?? null)];
    }

    private static function cacheFile(string $key): string
    {
        return App::config()['data_dir'] . "/prices/$key.json";
    }

    private static function cacheGet(string $key): ?array
    {
        $f = self::cacheFile($key);
        if (!is_file($f) || filemtime($f) < time() - self::TTL) {
            return null;
        }
        $d = json_decode((string)@file_get_contents($f), true);
        return is_array($d) ? $d : null;
    }

    private static function cachePut(string $key, array $data): void
    {
        // A cache that cannot be written only makes the page slower.
        $dir = dirname(self::cacheFile($key));
        if (!is_dir($dir)) {
            @mkdir($dir, 0700, true);
        }
        $tmp = self::cacheFile($key) . '.' . getmypid();
        if (@file_put_contents($tmp, json_encode($data, JSON_UNESCAPED_SLASHES)) !== false) {
            @rename($tmp, self::cacheFile($key));
        }
    }
}
