#!/usr/bin/env bash
# 独立启动 DSH；不调用 Kurumi 整套服务。
# 对应文档：docs/9_QQ融合助手架构与开发计划.md「统一启停（kurumi-stack）」。
set -euo pipefail
if [[ $# -ne 0 ]]; then
  printf '用法：%s（不接受参数）\n' "$0" >&2
  exit 2
fi
exec sudo systemctl start dsh-web.service
