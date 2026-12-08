# Phase 3 Zero-Downtime Deploy & Rollback Runbook

## 0. Parameters (export before running; never commit real IPs/domains)

```bash
export REPO_DIR="/Users/helena/Documents/ChatGPT/上悦/work/bookoo-coffee"
export EDGE_HOST="<edge-ssh-target>"
export EDGE_DOMAIN="withkeya.com"
export ORIGIN_HOST="<origin-ssh-target>"
export ORIGIN_IP="<origin-ipv4>"
export ORIGIN_DOMAIN="<origin-sslip-domain>"
export TS="$(date -u +%Y%m%d-%H%M%S)"
```

## 1. Local Pre-Flight Gates

```bash
cd "$REPO_DIR"
python3.13 -m pytest -v
repo-gate
```

## 2. Remote Pre-Flight & Online Backups (Zero Downtime)

```bash
# Origin: verify Pillow, SQLite hot backup, and backup live code + nginx + systemd
ssh "$ORIGIN_HOST" "
set -euo pipefail
python3 -c 'import PIL, sqlite3; print(\"Pillow:\", PIL.__version__)'
nginx -v
sqlite3 /var/lib/bookoo-collector/readings.sqlite3 \".backup '/var/lib/bookoo-collector/readings.sqlite3.bak-${TS}'\"
cp -a /opt/bookoo-collector/server /opt/bookoo-collector/server.bak-${TS}
cp -a /etc/nginx/sites-available/bookoo-collector /etc/nginx/sites-available/bookoo-collector.bak-${TS}
cp -a /etc/systemd/system/bookoo-collector.service /etc/systemd/system/bookoo-collector.service.bak-${TS}
"

# Edge: verify brotli/nginx/cache dir and backup nginx configs
ssh "$EDGE_HOST" "
set -euo pipefail
nginx -v
brotli --version
ls -ld /var/cache/nginx/coffee_edge
cp -a /etc/nginx/conf.d/bookoo-upstream.conf /etc/nginx/conf.d/bookoo-upstream.conf.bak-${TS}
cp -a /etc/nginx/snippets/withkeya-coffee.conf /etc/nginx/snippets/withkeya-coffee.conf.bak-${TS}
cp -a /etc/nginx/sites-available/withkeya /etc/nginx/sites-available/withkeya.bak-${TS}
"
```

## 3. Deploy Origin Collector (`server/` + `systemd`)

```bash
rsync -av --delete --exclude '__pycache__' --exclude '*.pyc' --exclude '*.bak*' \
  "$REPO_DIR/server/" "${ORIGIN_HOST}:/opt/bookoo-collector/server/"

scp "$REPO_DIR/deploy/bookoo-collector.service" "${ORIGIN_HOST}:/etc/systemd/system/bookoo-collector.service"

ssh "$ORIGIN_HOST" "
set -euo pipefail
chown -R bookoo-collector:bookoo-collector /opt/bookoo-collector/server
systemctl daemon-reload
systemctl restart bookoo-collector
sleep 1
systemctl is-active --quiet bookoo-collector
curl -sf http://127.0.0.1:8920/healthz
curl -sfI http://127.0.0.1:8920/sw.js | grep -iE 'HTTP/|cache-control|etag|content-type'
curl -sfI 'http://127.0.0.1:8920/?shell=1' | grep -iE 'HTTP/|cache-control|etag'
curl -sf http://127.0.0.1:8920/api/sync >/dev/null
# Verify 40ms loopback Nagle stall is eliminated (<10ms warm median)
python3 -c '
import http.client, time
c = http.client.HTTPConnection(\"127.0.0.1\", 8920, timeout=5)
for p in [\"/api/brews\", \"/api/status\", \"/api/beans\", \"/\"]:
    ts = []
    for _ in range(5):
        t0 = time.perf_counter(); c.request(\"GET\", p); r = c.getresponse(); r.read()
        ts.append((time.perf_counter() - t0) * 1000)
    print(f\"{p:16s} med={sorted(ts)[2]:.2f}ms max={max(ts):.2f}ms\")
c.close()
'
"
```

## 4. Deploy Origin Nginx (`nginx -t` + Graceful Reload)

```bash
sed "s|coffee\.example\.com|${ORIGIN_DOMAIN}|g" "$REPO_DIR/deploy/bookoo-collector.nginx" \
  | ssh "$ORIGIN_HOST" "cat > /etc/nginx/sites-available/bookoo-collector && nginx -t && systemctl reload nginx"
```

## 5. Deploy Edge Nginx (`nginx -t` + Graceful Reload)

```bash
sed "s|YOUR_COLLECTOR_IP|${ORIGIN_IP}|g" "$REPO_DIR/deploy/bookoo-upstream.conf" \
  | ssh "$EDGE_HOST" "cat > /etc/nginx/conf.d/bookoo-upstream.conf"

sed "s|coffee\.example\.com|${ORIGIN_DOMAIN}|g" "$REPO_DIR/deploy/subpath-proxy.conf" \
  | ssh "$EDGE_HOST" "cat > /etc/nginx/snippets/withkeya-coffee.conf"

# Optional one-time polish on Edge parent vhost (/etc/nginx/sites-available/withkeya):
# Ensure explicit `listen 443 ssl http2;` and `listen [::]:443 ssl http2;` (nginx 1.24.0).
# Do NOT add `ssl_stapling on;` for Let's Encrypt 2025+ certs without an OCSP URI.

ssh "$EDGE_HOST" "nginx -t && systemctl reload nginx"
```

## 6. Post-Deploy Verification & Edge Cache Pre-Warm

```bash
# Pre-warm static assets and all live media (thumbs + full, WebP + fallback) into coffee_edge
python3 - <<'PY'
import json, os, re, urllib.request

base = f"https://{os.environ['EDGE_DOMAIN']}/coffee"
html = urllib.request.urlopen(urllib.request.Request(base + "/", headers={"Accept-Encoding": "identity"})).read().decode()
assets = set(re.findall(r'(?:href|src|data-poster-src)="([^"]+\?v=[^"]+)"', html))
for rel in sorted(assets):
    if rel.startswith(("http://", "https://", "data:")):
        continue
    url = base + "/" + rel.lstrip("./")
    for _ in range(2):
        with urllib.request.urlopen(urllib.request.Request(url, headers={"Accept-Encoding": "br"})) as r:
            r.read()
            xec = r.headers.get("X-Edge-Cache")
    print(f"static {rel:32s} X-Edge-Cache={xec}")

boot_m = re.search(r'<script id="boot-data" type="application/json">(.*?)</script>', html, re.S)
boot = json.loads(boot_m.group(1)) if boot_m else {}
media = set()
for b in boot.get("beans") or []:
    for k in ("image_url", "art_url", "image_thumb_url", "art_thumb_url"):
        if b.get(k):
            media.add(b[k])
for br in boot.get("brews") or []:
    d = json.loads(urllib.request.urlopen(f"{base}/api/brews/{br['id']}?compact=1").read())
    for c in d.get("comments") or []:
        for k in ("image_url", "guide_url", "image_thumb_url", "guide_thumb_url"):
            if c.get(k):
                media.add(c[k])
for rel in sorted(media):
    url = base + "/" + rel.lstrip("./")
    for acc in ("image/webp,*/*", "image/jpeg,*/*"):
        for _ in range(2):
            with urllib.request.urlopen(urllib.request.Request(url, headers={"Accept": acc})) as r:
                data = r.read()
                xec, ct = r.headers.get("X-Edge-Cache"), r.headers.get("Content-Type")
        print(f"media  {rel:44s} accept={acc[:10]:10s} {len(data):7d}B ct={ct} X-Edge-Cache={xec}")
PY

# Header & protocol checks
curl -sSI -H "Accept-Encoding: br" "https://${EDGE_DOMAIN}/coffee/" | grep -iE 'HTTP/|vary|content-encoding|etag|cache-control'
curl -sSI -H "Accept-Encoding: br" "https://${EDGE_DOMAIN}/coffee/sw.js" | grep -iE 'HTTP/|vary|cache-control|etag|x-edge-cache'
ETAG=$(curl -sSI "https://${EDGE_DOMAIN}/coffee/style.css" | awk -F': ' 'tolower($1)=="etag"{gsub(/\r/,"",$2);print $2}')
curl -sSI -H "If-None-Match: ${ETAG}" "https://${EDGE_DOMAIN}/coffee/style.css" | grep -iE 'HTTP/|x-edge-cache'
```

## 7. 1-Minute Rollback Procedure

```bash
# Roll back Edge Nginx
ssh "$EDGE_HOST" "
set -euo pipefail
cp -a /etc/nginx/conf.d/bookoo-upstream.conf.bak-${TS} /etc/nginx/conf.d/bookoo-upstream.conf
cp -a /etc/nginx/snippets/withkeya-coffee.conf.bak-${TS} /etc/nginx/snippets/withkeya-coffee.conf
cp -a /etc/nginx/sites-available/withkeya.bak-${TS} /etc/nginx/sites-available/withkeya
nginx -t && systemctl reload nginx
"

# Roll back Origin Nginx + Collector + Systemd
ssh "$ORIGIN_HOST" "
set -euo pipefail
cp -a /etc/nginx/sites-available/bookoo-collector.bak-${TS} /etc/nginx/sites-available/bookoo-collector
nginx -t && systemctl reload nginx
rm -rf /opt/bookoo-collector/server
cp -a /opt/bookoo-collector/server.bak-${TS} /opt/bookoo-collector/server
chown -R bookoo-collector:bookoo-collector /opt/bookoo-collector/server
cp -a /etc/systemd/system/bookoo-collector.service.bak-${TS} /etc/systemd/system/bookoo-collector.service
systemctl daemon-reload
systemctl restart bookoo-collector
curl -sf http://127.0.0.1:8920/healthz
"
```
