#!/bin/sh
# 入口脚本：修正 /app/data 权限后降权运行
#
# 为什么需要：
#   docker compose 的 ./data:/app/data 是「绑定挂载」，会完整覆盖镜像内
#   该路径的属主。宿主机上 ./data 通常属 root，而容器内以 node(1000) 运行，
#   写入时报：EACCES: permission denied, open '/app/data/credentials.json'
#
# 做法：
#   以 root 启动本脚本 → chown 挂载目录给 1000 → su-exec 降权 → node app.js

set -e

DATA_DIR="${DATA_DIR:-/app/data}"

mkdir -p "$DATA_DIR"

if [ "$(id -u)" = "0" ]; then
  chown -R 1000:1000 "$DATA_DIR" 2>/dev/null || true

  # 自检：确认降权后能写
  if ! su-exec 1000:1000 sh -c "touch '$DATA_DIR/.write-test' 2>/dev/null"; then
    echo "[entrypoint] WARN: $DATA_DIR 不可写（可能挂载了只读卷或 NFS），将以 root 运行" >&2
    exec node app.js
  fi
  su-exec 1000:1000 sh -c "rm -f '$DATA_DIR/.write-test'" 2>/dev/null || true

  echo "[entrypoint] data dir ok: $DATA_DIR (uid=$(stat -c '%u' "$DATA_DIR"))"
  exec su-exec 1000:1000 node app.js
fi

exec node app.js
