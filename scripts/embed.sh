#!/usr/bin/env bash
# 将 deploy/workbench.service、config.example.json 与 deploy/Caddyfile.example
# 以纯文本内嵌进 deploy/wb.sh 末尾，确保单脚本 + 单二进制即可在 /root 一键安装。
#
#   scripts/embed.sh           重新生成 deploy/wb.sh 的内嵌段
#   scripts/embed.sh --check   校验内嵌段是否与源文件完全一致（make lint / build 用）

set -euo pipefail

ROOT=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
TARGET=$ROOT/deploy/wb.sh
HEREDOC_OPEN=": <<'WB_EMBEDDED'"
HEREDOC_CLOSE=WB_EMBEDDED

sources=(
  "workbench.service=deploy/workbench.service"
  "config.example.json=config.example.json"
  "Caddyfile.example=deploy/Caddyfile.example"
)

CHECK=0
case "${1:-}" in
  --check) CHECK=1 ;;
  "") ;;
  *) echo "用法：$0 [--check]" >&2; exit 2 ;;
esac

generate() {
  local entry name src
  awk -v open="$HEREDOC_OPEN" '$0 == open { exit } { print }' "$TARGET"
  printf '%s\n' "$HEREDOC_OPEN"
  for entry in "${sources[@]}"; do
    name=${entry%%=*}
    src=$ROOT/${entry#*=}
    [ -f "$src" ] || { echo "error: 缺少 $src" >&2; return 1; }
    [ -z "$(tail -c1 "$src")" ] || { echo "error: $src 末尾缺少换行" >&2; return 1; }
    if grep -qx -e '#@@ end' -e "$HEREDOC_CLOSE" "$src"; then
      echo "error: $src 含有保留标记（#@@ end 或 $HEREDOC_CLOSE）" >&2;
      return 1
    fi
    printf '#@@ file %s\n' "$name"
    cat "$src"
    printf '#@@ end\n'
  done
  printf '%s\n' "$HEREDOC_CLOSE"
}

tmp=$(mktemp)
trap 'rm -f "$tmp"' EXIT
generate > "$tmp"
bash -n "$tmp"

if [ "$CHECK" -eq 1 ]; then
  if ! cmp -s "$tmp" "$TARGET"; then
    echo "deploy/wb.sh 的内嵌资源与源文件不一致，请运行 make embed 更新" >&2
    diff -u "$TARGET" "$tmp" | head -n 40 >&2 || true
    exit 1
  fi
  echo "  OK"
  exit 0
fi

cat "$tmp" > "$TARGET"
chmod 0755 "$TARGET"
echo "==> deploy/wb.sh（$(du -h "$TARGET" | cut -f1)，已内嵌 ${#sources[@]} 个文件）"
