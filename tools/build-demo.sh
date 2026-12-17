#!/bin/sh
# Builds the public demo: the real page with a fake, in-browser backend
# (demo/mock-api.js) instead of api.php. Output is plain static files.
#   tools/build-demo.sh [out-dir]      (default: dist/demo)
# Preview: python3 -m http.server -d dist/demo 8000, then open localhost:8000
set -eu
cd "$(dirname "$0")/.."
out=${1:-dist/demo}
rm -rf "$out"
mkdir -p "$out/demo"

# Only the front end: never api.php, .htaccess or anything from sg-admin/.
cp pub/app.js pub/auth.js pub/model.js pub/ec2model.js pub/ec2.js pub/rdsmodel.js pub/rds.js pub/charts.js pub/cost.js pub/cidr.js pub/app.css pub/favicon.svg "$out/"
cp demo/data.js demo/mock-api.js "$out/demo/"
touch "$out/.nojekyll"

# Static hosts cannot send security headers, so the policy goes in a <meta>.
csp="default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'self'"
sed -e 's|<html lang="en">|<html lang="en" data-demo>|' \
    -e "s|<meta name=\"robots\" content=\"noindex, nofollow\">|<meta http-equiv=\"Content-Security-Policy\" content=\"$csp\">\\
<meta name=\"description\" content=\"Demo of Better AWS SG Admin, a clearer web UI for AWS EC2, RDS and security groups, with made-up data.\">|" \
    -e 's|<title>AWS Admin</title>|<title>AWS Admin · demo</title>|' \
    pub/index.html > "$out/index.html"

for want in 'data-demo' 'Content-Security-Policy' 'AWS Admin · demo'; do
  grep -q "$want" "$out/index.html" || { echo "build-demo: index.html did not get: $want" >&2; exit 1; }
done
echo "Demo built in $out"
