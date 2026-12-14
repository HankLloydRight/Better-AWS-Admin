<?php
// Settings. Copy to config.php and edit; no restart needed.
return [
    // Regions the tool shows, in display order => short label.
    'regions' => [
        'us-east-1' => 'Virginia',
        'us-east-2' => 'Ohio',
        'us-west-1' => 'California',
        'us-west-2' => 'Oregon',
    ],

    // Tag put on rules added with an expiry. bin/expire.php removes a rule once
    // the time in this tag (ISO 8601, UTC) has passed.
    'expiry_tag' => 'sg-admin:expires',

    // Names shown next to addresses in rules. Keys are CIDRs; a rule whose
    // address falls inside one gets its label. Instance and VPC addresses are
    // labelled automatically, and so is the address you are browsing from.
    'labels' => [
        '203.0.113.10/32' => 'Home',
    ],

    // Cloudflare's published ranges (https://www.cloudflare.com/ips/), kept in
    // step with RemoteIPTrustedProxy in /etc/httpd/conf.d/00-security.conf.
    'cloudflare' => [
        '173.245.48.0/20', '103.21.244.0/22', '103.22.200.0/22', '103.31.4.0/22',
        '141.101.64.0/18', '108.162.192.0/18', '190.93.240.0/20', '188.114.96.0/20',
        '197.234.240.0/22', '198.41.128.0/17', '162.158.0.0/15', '104.16.0.0/13',
        '104.24.0.0/14', '172.64.0.0/13', '131.0.72.0/22',
        '2400:cb00::/32', '2606:4700::/32', '2803:f800::/32', '2405:b500::/32',
        '2405:8100::/32', '2a06:98c0::/29', '2c0f:f248::/32',
    ],

    // Inbound ports that are a real problem when open to the whole internet.
    'sensitive_ports' => [
        22 => 'SSH', 3389 => 'RDP', 3306 => 'MySQL', 5432 => 'PostgreSQL',
        1433 => 'SQL Server', 6379 => 'Redis', 11211 => 'Memcached',
        27017 => 'MongoDB', 9200 => 'Elasticsearch', 2375 => 'Docker', 5900 => 'VNC',
    ],

    // The instance this site runs on, so the page never offers to stop or
    // reboot it. Found by its private address too; set these to be sure.
    'self_instance_id' => null,     // e.g. 'i-0123456789abcdef0'
    'server_public_ip' => null,     // e.g. '203.0.113.5'

    // Passkey sign-in (see bin/passkey.php). The RP ID is this site's host name;
    // passkeys are tied to it, so changing it means adding passkeys again.
    'passkey_rp_id' => 'sg.example.com',
    // Hours a sign-in lasts, counted from sign-in.
    'session_hours' => 24,
    // Require the password manager / authenticator to verify you (unlock, PIN,
    // biometrics) on every use, not just that someone clicked.
    'passkey_require_uv' => true,

    'data_dir' => getenv('SG_ADMIN_DATA') ?: '/home/aws/sg-admin/data',
];
