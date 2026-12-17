<?php
declare(strict_types=1);

require __DIR__ . '/../vendor/autoload.php';
require __DIR__ . '/Inventory.php';
require __DIR__ . '/RuleChanges.php';
require __DIR__ . '/Ec2Changes.php';
require __DIR__ . '/Rds.php';
require __DIR__ . '/Pricing.php';
require __DIR__ . '/ChangeLog.php';
require __DIR__ . '/Auth.php';

use Aws\Sdk;

final class App
{
    private static ?array $config = null;
    private static ?Sdk $sdk = null;

    public static function config(): array
    {
        return self::$config ??= require __DIR__ . '/config.php';
    }

    public static function checkRegion(string $region): string
    {
        if (!isset(self::config()['regions'][$region])) {
            throw new UserError("Unknown region: $region");
        }
        return $region;
    }

    /** Lets tests swap in a mocked SDK. */
    public static function setSdk(Sdk $sdk): void
    {
        self::$sdk = $sdk;
    }

    private static function sdk(): Sdk
    {
        // Credentials come from the shared files named by AWS_CONFIG_FILE and
        // AWS_SHARED_CREDENTIALS_FILE (set in the php-fpm pool), or from an
        // EC2 instance role if those are absent.
        return self::$sdk ??= new Sdk([
            'version' => 'latest',
            'http' => ['connect_timeout' => 5, 'timeout' => 30],
            'retries' => 3,
        ]);
    }

    public static function ec2(string $region): Aws\Ec2\Ec2Client
    {
        return self::sdk()->createEc2(['region' => self::checkRegion($region)]);
    }

    public static function rds(string $region): Aws\Rds\RdsClient
    {
        return self::sdk()->createRds(['region' => self::checkRegion($region)]);
    }

    public static function cloudwatch(string $region): Aws\CloudWatch\CloudWatchClient
    {
        return self::sdk()->createCloudWatch(['region' => self::checkRegion($region)]);
    }

    /** The Price List API answers only in a few regions; prices for every region come from us-east-1. */
    public static function pricing(): Aws\Pricing\PricingClient
    {
        return self::sdk()->createPricing(['region' => 'us-east-1']);
    }

    public static function sts(): Aws\Sts\StsClient
    {
        return self::sdk()->createSts(['region' => 'us-east-1']);
    }
}

/** An error whose message is safe and useful to show the user. */
final class UserError extends RuntimeException
{
    public function __construct(string $message, public readonly int $status = 400, public readonly array $extra = [])
    {
        parent::__construct($message);
    }
}

/** Short, readable message from an AWS error. */
function aws_message(Throwable $e): string
{
    if ($e instanceof Aws\Exception\AwsException) {
        $code = $e->getAwsErrorCode() ?: 'Error';
        $msg = $e->getAwsErrorMessage() ?: $e->getMessage();
        return "$code: $msg";
    }
    if ($e instanceof Aws\Exception\CredentialsException) {
        return 'No AWS credentials: run aws configure (see /home/aws/README.md).';
    }
    return $e->getMessage();
}
