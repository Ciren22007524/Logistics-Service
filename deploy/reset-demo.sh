#!/usr/bin/env bash
# 公開展示用：清空託運單、標籤與佇列，回到初始展示資料。可放進 crontab 每天跑一次：
#   0 4 * * * /path/to/Logistics-Service/deploy/reset-demo.sh >> /var/log/logistics-demo-reset.log 2>&1
set -euo pipefail
cd "$(dirname "$0")/.."
files=(-f docker-compose.yml)
docker compose ps --services | grep -qx tunnel && files+=(-f deploy/compose.tunnel.yaml)
docker compose ps --services | grep -qx caddy && files+=(-f deploy/compose.caddy.yaml)
docker compose "${files[@]}" down -v
docker compose "${files[@]}" up -d
echo "$(date -Is) demo reset"
