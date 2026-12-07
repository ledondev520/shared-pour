#!/bin/sh
set -eu
if [ "${RENEWED_LINEAGE:-}" = /etc/letsencrypt/live/bookoo-collector ]; then
    /usr/sbin/nginx -t
    /usr/bin/systemctl reload nginx
fi
