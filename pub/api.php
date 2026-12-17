<?php
// JSON API for the security-group admin. The code lives outside the web root
// in /home/aws/sg-admin; this file only routes requests.
declare(strict_types=1);

require '/home/aws/sg-admin/lib/bootstrap.php';

header('Content-Type: application/json; charset=utf-8');
header('Cache-Control: no-store');

function reply(array $data, int $status = 200): never
{
    http_response_code($status);
    echo json_encode($data, JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE | JSON_INVALID_UTF8_SUBSTITUTE);
    exit;
}

function who(?array $session = null): array
{
    return [
        'ip' => $_SERVER['REMOTE_ADDR'] ?? '',
        'email' => $_SERVER['HTTP_CF_ACCESS_AUTHENTICATED_USER_EMAIL'] ?? null,
        'passkey' => $session['name'] ?? null,
    ];
}

// Actions open without a passkey session: the sign-in steps themselves.
const OPEN_ACTIONS = ['GET auth-status', 'POST login-options', 'POST login-finish', 'POST enroll-options', 'POST enroll-finish', 'POST logout'];

try {
    $action = (string)($_GET['a'] ?? '');
    $method = $_SERVER['REQUEST_METHOD'] ?? 'GET';

    if ($method === 'POST') {
        // Cross-site request forgery guard: a page on another site cannot send
        // this header or a JSON body without a CORS preflight, which we never
        // allow. Browsers also say where the request came from.
        $site = $_SERVER['HTTP_SEC_FETCH_SITE'] ?? 'same-origin';
        if (($_SERVER['HTTP_X_SG_ADMIN'] ?? '') !== '1'
            || !str_starts_with($_SERVER['CONTENT_TYPE'] ?? '', 'application/json')
            || !in_array($site, ['same-origin', 'none'], true)) {
            reply(['error' => 'Refused: request did not come from this site.'], 403);
        }
        $body = json_decode(file_get_contents('php://input', length: 1_000_000) ?: '', true);
        if (!is_array($body)) {
            reply(['error' => 'Bad JSON.'], 400);
        }
    } elseif ($method !== 'GET') {
        reply(['error' => 'Method not allowed.'], 405);
    }

    $route = "$method $action";
    // Everything else needs a signed-in session.
    $session = in_array($route, OPEN_ACTIONS, true) ? null : Auth::require();

    $cfg = App::config();
    switch ($route) {
        case 'GET auth-status':
            reply(Auth::status());

        case 'POST login-options':
            reply(Auth::loginOptions());

        case 'POST login-finish':
            reply(Auth::loginFinish($body));

        case 'POST enroll-options':
            reply(Auth::enrollOptions($body));

        case 'POST enroll-finish':
            reply(Auth::enrollFinish($body));

        case 'POST logout':
            Auth::logout();
            reply(['ok' => true]);

        case 'GET whoami':
            reply([
                'who' => who($session),
                'expires' => $session['expires'],
                'serverIp' => $_SERVER['SERVER_ADDR'] ?? null,
                'selfInstanceId' => $cfg['self_instance_id'] ?? null,
                'regions' => $cfg['regions'],
                'labels' => $cfg['labels'],
                'cloudflare' => $cfg['cloudflare'],
                'sensitivePorts' => $cfg['sensitive_ports'],
                'expiryHours' => RuleChanges::EXPIRY_HOURS,
                'expiryTag' => $cfg['expiry_tag'],
            ]);

        case 'GET identity':
            $id = App::sts()->getCallerIdentity();
            reply(['account' => $id['Account'], 'arn' => $id['Arn']]);

        case 'GET inventory':
            reply(Inventory::load((string)($_GET['region'] ?? '')));

        case 'POST apply':
            $res = RuleChanges::apply($body, who($session));
            reply($res, $res['ok'] ? 200 : 500);

        case 'POST ec2-tag':
            $res = Ec2Changes::tag($body, who($session));
            reply($res, $res['ok'] ? 200 : 500);

        case 'POST ec2-describe':
            $res = Ec2Changes::describe($body, who($session));
            reply($res, $res['ok'] ? 200 : 500);

        case 'POST ec2-power':
            $res = Ec2Changes::power($body, who($session), [$_SERVER['SERVER_ADDR'] ?? null, $cfg['server_public_ip'] ?? null]);
            reply($res, $res['ok'] ? 200 : 500);

        case 'GET rds-params':
            reply(Rds::params((string)($_GET['region'] ?? ''), (string)($_GET['group'] ?? ''), ($_GET['defaults'] ?? '') === '1'));

        case 'GET rds-metrics':
            reply(Rds::metrics((string)($_GET['region'] ?? ''), $_GET));

        case 'GET prices':
            reply(Pricing::family((string)($_GET['region'] ?? ''), $_GET));

        case 'GET log':
            reply(['entries' => ChangeLog::recent()]);

        default:
            reply(['error' => 'Unknown action.'], 404);
    }
} catch (UserError $e) {
    reply(['error' => $e->getMessage()] + $e->extra, $e->status);
} catch (Throwable $e) {
    // 500, not 502: Cloudflare replaces a 502 from the origin with its own
    // page, and the page would lose the error message.
    error_log('sg-admin: ' . $e);
    reply(['error' => aws_message($e)], 500);
}
