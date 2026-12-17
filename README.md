# Better AWS SG Admin

Disclaimer: 100% Claude

A clearer front end for AWS security groups, EC2 and RDS in Virginia (us-east-1),
Ohio (us-east-2), California (us-west-1) and Oregon (us-west-2). The EC2 / RDS switch next to the title
changes which tabs show; Security groups, Warnings and Change log are shared.

## EC2 pages
Instances, AMIs, Volumes, Snapshots, Security groups, Elastic IPs, Key pairs and
Network interfaces each have a list and a page per item. Everything is shown by
name, and every detail page has a "How it connects" tree: an instance with its
AMI, key pair, disks (and their latest snapshots), interfaces, Elastic IPs and
groups; an AMI with its snapshots and the instances running it; a snapshot with
its volume, instance, AMI and the volumes made from it; and so on.
- **Suggested names** (italic, marked "suggested"): when AWS has no Name tag, a
  name is worked out from the links, such as `web-1 root disk`, `web-1 uploads
  2026-12-05` for a snapshot of that volume, the AMI name for the snapshots made
  by CreateImage, or `Load balancer prod-alb` for an ELB interface. Save one with
  Rename, or save a whole region's at once with "Name N unnamed … from suggestions".
- **Changes this site makes**: the Name tag on anything, the Description tag
  (shown where AWS has no editable description), a blank AMI or network
  interface description, and Start / Stop / Reboot of an instance (typed
  confirmation; never Stop or Reboot on the server running this site). Every
  change is in the change log.
- **Everything else** (terminate, delete, detach, deregister, release, resize) is
  an "Open in AWS" link to the item's console page. The IAM policy does not
  allow any of it either.
- **Warnings** adds money and tidy-up items: unattached volumes and Elastic IPs
  (with rough monthly cost), snapshots whose volume is gone and that no AMI uses,
  unused AMIs and key pairs, unencrypted volumes, instances without a Name.

## Reserved instances (EC2 and RDS)
Each service has a Reserved tab: every reservation with its term (and days
left), payment, upfront and effective monthly cost, and what it **covers right
now**. Reservations are matched with what is running using AWS's size
flexibility (regional Linux EC2 reservations and MySQL / MariaDB / PostgreSQL
RDS ones cover any size in their family; Multi-AZ counts double), so the page
shows idle reserved capacity and the instances and databases still billed on
demand. AWS applies the discount hour by hour across the account, so it is an
estimate of the current hour. Warnings adds reservations ending within 30 days
(90 as tidy-up), idle ones and failed payments.

## Cost (instance and database pages)
A box under the header buttons shows what the instance or database costs by
the month and year: **now** (on demand, at the covering reservation's effective
rate, or a mix of both; nothing for compute while stopped), on demand, and 1- and
3-year standard reserved (No Upfront where offered, else Partial; upfront spread
over the term). Below it, **Cost by size** charts every size of the same family
(on demand and 1-year reserved, by the month; a Table view adds the year and
3-year figures), with this size marked. Prices are AWS list prices from the
Price List API for the platform (EC2) or engine, licence and Multi-AZ (RDS),
compute only, cached for a week in `sg-admin/data/prices/`.

## RDS pages
- **Databases**: engine and version, class (and a class change waiting for the
  maintenance window), storage, Multi-AZ, security groups, and whether a
  reservation covers it. Each database page has the settings, a "How it
  connects" tree (groups, parameter and option groups with their apply status,
  subnet group, replicas, the reservation), who can connect, and:
- **Monitoring**: CloudWatch graphs drawn in the page. Ranges 1 h to 90 days or
  a custom from / to; drag across any graph to zoom in (double-click or "zoom
  out" to go back); period (auto keeps a line under ~360 points and within what
  CloudWatch keeps: 1-minute data for 15 days, 5-minute for 63, hourly after),
  statistic (average, maximum, minimum, sum), the previous period overlaid as a
  dashed line with the change in average, local time or UTC, grid or wide
  layout, auto-refresh every minute, and a crosshair that follows the pointer
  across every graph at once. Pick graphs from CPU, connections, memory,
  storage (against the allocated size), IOPS (against provisioned), latency,
  throughput, network, queue depth, swap, and when they apply CPU credits,
  burst balance and replica lag. Every graph has a Table view and a CSV download.
- **Parameter groups**: which databases use each one; per group, the values
  changed from the engine defaults next to those defaults, or all parameters,
  with a filter.
- **Option groups**: options with their settings, ports and groups, and which
  databases use them.
- Warnings adds publicly accessible databases (high if their groups let the
  whole internet reach the port), no automatic backups, parameter changes
  waiting for a reboot, server certificates running out, unencrypted storage,
  no deletion protection, and unused parameter / option groups.
- RDS is read-only here: modify, reboot, snapshot and delete are "Open in AWS".

**[Try the demo](https://hanklloydright.github.io/Better-AWS-Admin/)**: the real
page with made-up data. Edits work, but stay in your browser.

## Setup on a new server
- `cp pub/.htaccess.example pub/.htaccess` and put your IP(s) on the `Require ip` line.
- `cp sg-admin/lib/config.example.php sg-admin/lib/config.php` and edit regions and labels.
- `cd sg-admin && composer install`
- Set `passkey_rp_id` in `config.php` to the site's host name, then add your first
  passkey (see Passkeys below).
- Both real files are in `.gitignore` because they hold your addresses.

## Before committing (public repo)
`tools/check-private.sh` stops a commit that would publish something private:
files that `.gitignore` excludes (force-added with `git add -f`), a weakened
`.gitignore`, AWS or private keys, and your own strings listed in
`.private-patterns` (an ignored local file: your IPs, email, hostnames). It also
refuses a commit whose author email is in that list.
- Turn on the pre-commit hook once per clone: `git config core.hooksPath .githooks`
- GitHub Actions runs the same check (without `.private-patterns`) on every push.

## Layout
- `pub/` — web root of https://sg.example.com (vhost `/etc/httpd/conf.d/sg.example.com.conf`).
  `index.html`, `app.js` (views), `ec2.js` (EC2 lists, detail pages, trees,
  dialogs), `auth.js` (passkey prompts), `model.js` (labels, warnings; no DOM),
  `ec2model.js` (EC2 links, suggested names, warnings, console links; no DOM),
  `rds.js` (RDS pages, reservations), `cost.js` (cost box and cost-by-size chart), `rdsmodel.js` (RDS links, reservation coverage and
  cost, warnings, graph catalogue; no DOM), `charts.js` (the monitoring graphs), `cidr.js`,
  `app.css`, `api.php` (routes to the code below). `.htaccess` = client-IP allowlist.
- `sg-admin/lib/` — PHP: `config.php` (regions, address labels, Cloudflare ranges,
  sensitive ports, `self_instance_id`), `Inventory.php` (reads AWS), `RuleChanges.php`
  (validates and applies rule edits), `Ec2Changes.php` (Name/Description tags, blank
  descriptions, start/stop/reboot), `Rds.php` (parameters of a group, CloudWatch
  graph data; read-only), `Pricing.php` (list prices of an instance family), `ChangeLog.php`, `Auth.php` (passkeys and sign-in sessions).
- `sg-admin/bin/passkey.php` — add, list and revoke passkeys; end sessions.
- `sg-admin/bin/expire.php` — removes rules whose `sg-admin:expires` tag has passed.
  Run every 5 min by `sg-admin-expire.timer` (systemd).
- `sg-admin/data/` — `changes.jsonl` (change log), `auth.json` (passkey public keys,
  sessions), `auth.jsonl` (sign-in log), `php-error.log`. Owned by sgadmin.
- `sg-admin/vendor/` — AWS SDK for PHP and lbuchs/webauthn (composer; `composer update`
  as web to upgrade).
- `sg-admin/tests/` — `php backend_test.php /home/aws/sg-admin` (fake AWS),
  `php auth_test.php /home/aws/sg-admin` (software passkey),
  `sgmodeltest.py pub` (model and EC2 model logic) and `demotest.py .` (demo
  backend); the Python ones need the `quickjs` pip package.
- `.aws/` — AWS keys. `bin/aws` — the AWS CLI using those keys.
- `iam-policy.json` — the permissions the tool needs. Tags are limited to the keys
  `Name` and `Description`; instances can be started, stopped and rebooted, never
  terminated; nothing can be deleted. RDS, reservations, CloudWatch and prices are read-only
  (`Describe*`, `cloudwatch:GetMetricData` and `pricing:GetProducts`). Put your server's public IP in
  `OnlyFromTheServer` (or keep a filled-in copy as `iam-policy.local.json`, which is ignored).

## Demo
`tools/build-demo.sh` builds the page as static files with `demo/mock-api.js`
answering in the browser instead of `api.php`: same actions, same checks
(port ranges, addresses, descriptions, "changed since you opened it"), made-up
data from `demo/data.js` (documentation-only IP ranges and invented ids). A page
marked `data-demo` loads the mock; the live page never does. Visitors' changes are
kept in localStorage until "Reset demo". The `Demo site` GitHub Actions workflow
tests it (`sg-admin/tests/demotest.py`) and publishes it to GitHub Pages on every
push that touches `pub/` or `demo/`. Preview locally:
`tools/build-demo.sh && python3 -m http.server -d dist/demo 8000`.

## Passkeys
Every API call except the sign-in steps needs a passkey sign-in, which lasts
`session_hours` (24) from the moment you sign in; then the page asks again and
carries on where you were. Passkeys can only be added from the server:

    sudo -u sgadmin php /home/aws/sg-admin/bin/passkey.php add "1Password"

It prints a one-time link (10 minutes). Open it in the browser whose password
manager should keep the passkey. Add a second one (another device or a hardware
key) as a spare. Other commands: `list`, `revoke <id>`, `signout` (ends every
session), `log`. Deleting `sg-admin/data/auth.json` removes every passkey.
The server keeps only public keys; nothing in it lets anyone sign in.

## Security
- Passkey sign-in (above), required by the app itself, so it still holds if the
  network rules below are ever opened by mistake.
- Cloudflare Access in front, plus `pub/.htaccess` (`Require ip …`). The real client
  IP comes from mod_remoteip (`/etc/httpd/conf.d/00-security.conf`). If your home
  IP changes, edit `pub/.htaccess` (and the label in `config.php`).
- PHP for this site runs in its own php-fpm pool as user `sgadmin`
  (`/etc/php-fpm.d/sgadmin.conf`). Only sgadmin (group) and web can read `.aws`;
  the PHP pool of the other sites on the server (user apache) cannot.
- POSTs need the `X-SG-Admin: 1` header and a JSON body (blocks cross-site forms).
- Every edit checks the group has not changed since the page loaded, adds new
  rules before removing old ones, and is logged in `sg-admin/data/changes.jsonl`.

## AWS credentials
1. IAM user (e.g. `sg-admin`) with the policy in `iam-policy.json`, plus an access key.
   The `OnlyFromTheServer` statement makes the key useless anywhere but your server's
   IP; the server needs a fixed (Elastic) IP for that.
2. `sudo -u web /home/aws/bin/aws configure` (region us-west-2, output json)
3. `sudo chmod 640 /home/aws/.aws/config /home/aws/.aws/credentials && sudo chgrp sgadmin /home/aws/.aws/*`
4. `sudo -u web /home/aws/bin/aws sts get-caller-identity`

## Logs
- Apache logs for this site: `/home/aws/logs/{access,error}.log`. httpd runs with
  ProtectHome=read-only, so `/etc/systemd/system/httpd.service.d/home-logs.conf`
  allows writes to that folder only. Rotation: `/etc/logrotate.d/httpd-home`.

## Checks
- `systemctl list-timers sg-admin-expire.timer`, `journalctl -u sg-admin-expire`
