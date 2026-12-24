#!/usr/bin/env bash
# Workbench — /root 目录一键安装与一体化运维脚本（面向 1C2G / 20G 服务器）
#
# 默认将二进制、配置、脚本与单槽位回滚备份全部收拢在 /root/workbench/ 下，
# 并注册 systemd 服务（DynamicUser + ProtectHome=tmpfs + BindReadOnlyPaths）与 /usr/local/bin/wb 软链。
#
# 用法（把 workbench 与 wb.sh 传到 /root 后直接执行）：
#   bash /root/wb.sh                         一键安装并启动（等价于 install）
#   bash /root/wb.sh install -y              无交互一键安装
#   bash /root/wb.sh install --port 8080     指定本地监听端口（127.0.0.1:PORT）
#   bash /root/wb.sh install --addr 0.0.0.0:8080  允许公网/内网直连监听
#   wb update [--from DIR | --url URL]       平滑更新二进制（自动备份上一版）
#   wb update --rollback                     秒级回滚到上一版二进制
#   wb status | start | stop | restart       管理 systemd 服务状态
#   wb logs [-f] [-n 100]                    查看运行日志
#   wb doctor                                自检：配置、健康探针、实时 RSS 内存与磁盘占用
#   wb uninstall [--purge]                   卸载服务（--purge 连同 /root/workbench 一并删除）
#   wb version                               查看已安装版本
#
# 选项：
#   -y, --yes             全程使用默认值，不询问
#   --dry-run             仅打印将执行的动作，不改动系统
#   --from DIR            指定存放新 workbench 二进制的目录
#   --url URL             直接从指定 URL 下载 workbench 二进制安装/更新
#   --port PORT           设置监听为 127.0.0.1:PORT
#   --addr HOST:PORT      设置监听地址（非回环地址会自动开启 allow_remote_listen）
#   --mem-limit MIB       设置 Go 软内存上限 MiB（默认 64）
#   --no-journal-cap      不写入 journald 100M 日志磁盘上限配置
#   --no-start            安装后暂不启动服务

set -euo pipefail

BIN_NAME=workbench
SVC_NAME=workbench
INSTALL_DIR=/root/workbench
BIN_DEST=$INSTALL_DIR/$BIN_NAME
CONF_FILE=$INSTALL_DIR/config.json
CADDY_EXAMPLE=$INSTALL_DIR/Caddyfile.example
BACKUP_DIR=$INSTALL_DIR/backup
PREV_BIN=$BACKUP_DIR/${BIN_NAME}.prev
SELF_DEST=$INSTALL_DIR/wb.sh
CLI_LINK=/usr/local/bin/wb
UNIT_FILE=/etc/systemd/system/${SVC_NAME}.service
JOURNAL_DROPIN=/etc/systemd/journald.conf.d/90-workbench-quota.conf

CMD=install
OPT_YES=0
OPT_DRY=0
OPT_PURGE=0
OPT_ROLLBACK=0
OPT_NO_START=0
OPT_NO_JOURNAL_CAP=0
OPT_FROM=""
OPT_URL=""
OPT_ADDR=""
OPT_MEM_LIMIT=""
OPT_FOLLOW=0
OPT_LINES=100
BIN_SRC=""
TMP_DL=""

SELF_SCRIPT=$(readlink -f -- "${BASH_SOURCE[0]}" 2>/dev/null || printf '%s' "${BASH_SOURCE[0]}")
SCRIPT_DIR=$(dirname -- "$SELF_SCRIPT")

if [ -t 1 ]; then
  C_OK=$'\033[32m' C_WARN=$'\033[33m' C_ERR=$'\033[31m' C_DIM=$'\033[2m' C_END=$'\033[0m'
else
  C_OK='' C_WARN='' C_ERR='' C_DIM='' C_END=''
fi

cleanup() {
  if [ -n "$TMP_DL" ] && [ -f "$TMP_DL" ]; then
    rm -f -- "$TMP_DL"
  fi
}
trap cleanup EXIT

step() { printf '\n%s==>%s %s\n' "$C_DIM" "$C_END" "$*"; }
ok()   { printf '    %s✓%s %s\n' "$C_OK" "$C_END" "$*"; }
warn() { printf '    %s!%s %s\n' "$C_WARN" "$C_END" "$*"; }
note() { printf '    %s%s%s\n' "$C_DIM" "$*" "$C_END"; }
die()  { printf '\n%serror:%s %s\n' "$C_ERR" "$C_END" "$*" >&2; exit 1; }

run() {
  if [ "$OPT_DRY" -eq 1 ]; then
    printf '    %s[dry-run]%s %s\n' "$C_DIM" "$C_END" "$*"
  else
    "$@"
  fi
}

have() { command -v "$1" >/dev/null 2>&1; }

usage() {
  sed -n '2,/^[^#]/p' "$SELF_SCRIPT" | sed '$d' | sed 's/^# \{0,1\}//'
  exit 0
}

need_root() {
  [ "$(id -u)" -eq 0 ] || die "需要 root 权限：请在 root 下或使用 sudo 执行"
}

need_systemd() {
  have systemctl || die "未检测到 systemctl：本脚本面向 systemd Linux 服务器"
  [ -d /run/systemd/system ] || die "systemd 未作为 PID 1 运行"
}

ask() {
  local q="$1" def="$2" hint answer
  if [ "$OPT_YES" -eq 1 ] || [ ! -t 0 ]; then
    [ "$def" = y ] && return 0 || return 1
  fi
  case "$def" in
    y) hint='[Y/n]' ;;
    n) hint='[y/N]' ;;
  esac
  while :; do
    printf '    %s %s ' "$q" "$hint"
    read -r answer || answer=''
    answer=${answer:-$def}
    case "$answer" in
      y|Y|yes|YES) return 0 ;;
      n|N|no|NO)   return 1 ;;
      *) printf '      请输入 y 或 n\n' ;;
    esac
  done
}

EMBED_BEGIN='#@@ file '
EMBED_END='#@@ end'

extract_embedded() {
  awk -v b="$EMBED_BEGIN$1" -v e="$EMBED_END" '
    $0 == b { on = 1; found = 1; next }
    on && $0 == e { exit }
    on { print }
    END { exit !found }' "$SELF_SCRIPT" > "$2"
}

parse_args() {
  if [ $# -gt 0 ]; then
    case "$1" in
      -h|--help|help) usage ;;
      install|update|uninstall|start|stop|restart|status|logs|doctor|version)
        CMD="$1"
        shift
        ;;
      -*)
        CMD=install
        ;;
      *)
        die "未知子命令：$1（运行 $0 --help 查看帮助）"
        ;;
    esac
  fi

  while [ $# -gt 0 ]; do
    case "$1" in
      -h|--help) usage ;;
      -y|--yes) OPT_YES=1 ;;
      --dry-run) OPT_DRY=1 ;;
      --purge) OPT_PURGE=1 ;;
      --rollback) OPT_ROLLBACK=1 ;;
      --no-start) OPT_NO_START=1 ;;
      --no-journal-cap) OPT_NO_JOURNAL_CAP=1 ;;
      --from)
        [ $# -ge 2 ] || die "--from 需要目录参数"
        OPT_FROM="$2"; shift
        ;;
      --url)
        [ $# -ge 2 ] || die "--url 需要下载链接参数"
        OPT_URL="$2"; shift
        ;;
      --port)
        [ $# -ge 2 ] || die "--port 需要端口号"
        OPT_ADDR="127.0.0.1:$2"; shift
        ;;
      --addr)
        [ $# -ge 2 ] || die "--addr 需要 HOST:PORT"
        OPT_ADDR="$2"; shift
        ;;
      --mem-limit)
        [ $# -ge 2 ] || die "--mem-limit 需要 MiB 整数（如 64）"
        OPT_MEM_LIMIT="$2"; shift
        ;;
      -f|--follow) OPT_FOLLOW=1 ;;
      -n|--lines)
        [ $# -ge 2 ] || die "-n 需要行数"
        OPT_LINES="$2"; shift
        ;;
      *)
        die "未知选项：$1"
        ;;
    esac
    shift
  done
}

locate_binary() {
  if [ -n "$OPT_URL" ]; then
    have curl || die "使用 --url 需要系统已安装 curl"
    step "从远端下载 $BIN_NAME"
    TMP_DL=$(mktemp "/tmp/${BIN_NAME}.XXXXXX")
    if [ "$OPT_DRY" -eq 1 ]; then
      note "[dry-run] curl -fsSL '$OPT_URL' -o '$TMP_DL'"
      BIN_SRC="$TMP_DL"
      return 0
    fi
    curl -fsSL "$OPT_URL" -o "$TMP_DL" || die "下载失败：$OPT_URL"
    chmod 0755 "$TMP_DL"
    BIN_SRC="$TMP_DL"
    return 0
  fi

  local d dirs=()
  if [ -n "$OPT_FROM" ]; then
    [ -d "$OPT_FROM" ] || die "--from 目录不存在：$OPT_FROM"
    dirs=("$OPT_FROM")
  elif [ "$SELF_SCRIPT" = "$SELF_DEST" ]; then
    dirs=("$PWD" "/root")
  else
    dirs=("$SCRIPT_DIR" "$PWD" "/root" "$SCRIPT_DIR/dist" "$PWD/dist")
  fi

  for d in "${dirs[@]}"; do
    if [ -f "$d/$BIN_NAME" ]; then
      local cand
      cand=$(cd -- "$d" && pwd)/$BIN_NAME
      # update 模式下跳过已安装位置自身，避免拿旧文件覆盖自己。
      if [ "$CMD" = "update" ] && [ "$cand" = "$BIN_DEST" ]; then
        continue
      fi
      BIN_SRC="$cand"
      return 0
    fi
  done

  die "未找到 $BIN_NAME 二进制：请把编译好的 $BIN_NAME 与 wb.sh 一起放在 /root（或用 --from DIR / --url URL 指定）"
}

verify_binary() {
  local bin="$1"
  if [ "$OPT_DRY" -eq 1 ] && [ ! -s "$bin" ]; then
    note "[dry-run] 跳过二进制校验：$bin"
    return 0
  fi
  [ -f "$bin" ] || die "二进制不存在：$bin"
  local magic
  magic=$(head -c 4 "$bin" | od -An -tx1 | tr -d ' \n')
  [ "$magic" = "7f454c46" ] || die "$bin 不是合法的 Linux ELF 可执行文件"

  chmod 0755 "$bin" 2>/dev/null || true
  local ver
  if ! ver=$("$bin" version 2>&1); then
    die "$bin 无法在本机运行（可能 CPU 架构不匹配）：$ver"
  fi
  ok "二进制校验通过：$ver"

  if ! grep -qa "_app/" "$bin"; then
    warn "检测到二进制内未包含前端构建产物 (_app/)，页面将显示未构建提示"
  fi
}

patch_config_json() {
  local file="$1" addr="$2" mem="$3"
  [ -z "$addr" ] && [ -z "$mem" ] && return 0

  if have python3; then
    python3 - "$file" "$addr" "$mem" <<'PY'
import json, ipaddress, sys
path, addr, mem = sys.argv[1], sys.argv[2], sys.argv[3]
with open(path, "r", encoding="utf-8") as f:
    cfg = json.load(f)
if addr:
    cfg["addr"] = addr
    host = addr.rsplit(":", 1)[0].strip("[]")
    is_loop = (host == "localhost")
    if not is_loop:
        try:
            is_loop = ipaddress.ip_address(host).is_loopback
        except ValueError:
            is_loop = False
    if not is_loop:
        cfg["allow_remote_listen"] = True
if mem:
    cfg["mem_limit_mib"] = int(mem)
with open(path, "w", encoding="utf-8") as f:
    json.dump(cfg, f, indent=2, ensure_ascii=False)
    f.write("\n")
PY
    return 0
  fi

  if [ -n "$addr" ]; then
    sed -i -E "s|\"addr\"[[:space:]]*:[[:space:]]*\"[^\"]*\"|\"addr\": \"${addr}\"|" "$file"
    case "$addr" in
      127.*|localhost:*|\[::1\]:*) ;;
      *) sed -i -E 's|"allow_remote_listen"[[:space:]]*:[[:space:]]*false|"allow_remote_listen": true|' "$file" ;;
    esac
  fi
  if [ -n "$mem" ]; then
    sed -i -E "s|\"mem_limit_mib\"[[:space:]]*:[[:space:]]*[0-9]+|\"mem_limit_mib\": ${mem}|" "$file"
  fi
}

read_config_addr() {
  if [ ! -f "$CONF_FILE" ]; then
    printf '127.0.0.1:8080\n'
    return 0
  fi
  local raw
  raw=$(sed -nE 's/.*"addr"[[:space:]]*:[[:space:]]*"([^"]+)".*/\1/p' "$CONF_FILE" | head -n1)
  printf '%s\n' "${raw:-127.0.0.1:8080}"
}

probe_health() {
  local addr host port probe_url
  addr=$(read_config_addr)
  host=${addr%:*}
  port=${addr##*:}
  case "$host" in
    ""|"0.0.0.0") host="127.0.0.1" ;;
    "[::]"|"::")  host="[::1]" ;;
  esac
  probe_url="http://${host}:${port}/healthz"

  local i
  for i in 1 2 3 4 5 6 7 8 9 10; do
    if have curl; then
      if curl -fsS --max-time 2 "$probe_url" >/dev/null 2>&1; then
        ok "健康探针就绪：$probe_url -> 200 OK"
        return 0
      fi
    elif have wget; then
      if wget -q -T 2 -O - "$probe_url" >/dev/null 2>&1; then
        ok "健康探针就绪：$probe_url -> 200 OK"
        return 0
      fi
    else
      if (exec 3<>"/dev/tcp/${host}/${port}") 2>/dev/null; then
        ok "监听端口已就绪：${host}:${port}"
        return 0
      fi
    fi
    sleep 0.3
  done
  warn "健康探针未在 3 秒内响应：$probe_url（请运行 wb logs 排查）"
  return 1
}

print_resource_footprint() {
  local pid rss_kb mem_cur disk_usage
  pid=$(systemctl show -p MainPID --value "$SVC_NAME" 2>/dev/null || echo 0)
  mem_cur=$(systemctl show -p MemoryCurrent --value "$SVC_NAME" 2>/dev/null || echo "")
  disk_usage=$(du -sh "$INSTALL_DIR" 2>/dev/null | awk '{print $1}')

  if [ -n "$pid" ] && [ "$pid" != "0" ] && [ -r "/proc/$pid/status" ]; then
    rss_kb=$(awk '/^VmRSS:/ {print $2}' "/proc/$pid/status" 2>/dev/null || echo "")
    if [ -n "$rss_kb" ]; then
      ok "实时进程内存 (VmRSS)：$(awk -v k="$rss_kb" 'BEGIN{printf "%.2f MiB", k/1024}')（PID $pid）"
    fi
  elif [ -n "$mem_cur" ] && [ "$mem_cur" != "[not set]" ] && [ "$mem_cur" != "18446744073709551615" ]; then
    ok "cgroup 当前内存：$(awk -v b="$mem_cur" 'BEGIN{printf "%.2f MiB", b/1048576}')"
  fi

  if [ -n "$disk_usage" ]; then
    ok "安装目录总磁盘占用：$disk_usage（$INSTALL_DIR）"
  fi
}

install_unit_and_journal_cap() {
  local tmp_unit
  tmp_unit=$(mktemp)
  extract_embedded "workbench.service" "$tmp_unit" || { rm -f "$tmp_unit"; die "脚本内嵌的 workbench.service 缺失"; }

  if [ -n "$OPT_MEM_LIMIT" ]; then
    sed -i -E "s|^Environment=GOMEMLIMIT=.*|Environment=GOMEMLIMIT=${OPT_MEM_LIMIT}MiB|" "$tmp_unit"
  fi

  if [ "$OPT_DRY" -eq 1 ]; then
    note "[dry-run] install -m 0644 workbench.service -> $UNIT_FILE"
  else
    install -m 0644 "$tmp_unit" "$UNIT_FILE"
  fi
  rm -f "$tmp_unit"
  ok "已写入 systemd 单元：$UNIT_FILE"

  if [ "$OPT_NO_JOURNAL_CAP" -eq 0 ] && [ ! -f "$JOURNAL_DROPIN" ]; then
    if [ "$OPT_DRY" -eq 1 ]; then
      note "[dry-run] 写入 journald 100M 配额：$JOURNAL_DROPIN"
    else
      install -d -m 0755 "$(dirname -- "$JOURNAL_DROPIN")"
      cat > "$JOURNAL_DROPIN" <<'EOF'
# 由 Workbench 安装脚本生成：保护 20 GB 小磁盘不被历史系统日志撑满。
[Journal]
SystemMaxUse=100M
MaxRetentionSec=14day
EOF
      systemctl try-reload-or-restart systemd-journald >/dev/null 2>&1 || true
    fi
    ok "已配置 journald 日志上限（100M / 14天）：$JOURNAL_DROPIN"
  fi
}

cmd_install() {
  need_root
  need_systemd
  locate_binary
  verify_binary "$BIN_SRC"

  step "创建 /root 单目录安装结构：$INSTALL_DIR"
  run install -d -m 0750 "$INSTALL_DIR"
  run install -d -m 0750 "$BACKUP_DIR"

  if [ -f "$BIN_DEST" ] && [ "$BIN_SRC" != "$BIN_DEST" ]; then
    run install -m 0755 "$BIN_DEST" "$PREV_BIN"
    note "已备份旧版二进制 -> $PREV_BIN"
  fi
  if [ "$BIN_SRC" != "$BIN_DEST" ]; then
    run install -m 0755 "$BIN_SRC" "$BIN_DEST"
  else
    run chmod 0755 "$BIN_DEST"
  fi
  ok "已安装主程序：$BIN_DEST"

  if [ "$SELF_SCRIPT" != "$SELF_DEST" ]; then
    run install -m 0755 "$SELF_SCRIPT" "$SELF_DEST"
  fi
  run ln -sfn "$SELF_DEST" "$CLI_LINK"
  ok "已安装运维入口：$SELF_DEST（全局快捷命令：wb）"

  local tmp_caddy
  tmp_caddy=$(mktemp)
  if extract_embedded "Caddyfile.example" "$tmp_caddy"; then
    if [ "$OPT_DRY" -eq 0 ]; then
      install -m 0644 "$tmp_caddy" "$CADDY_EXAMPLE"
    fi
  fi
  rm -f "$tmp_caddy"

  if [ ! -f "$CONF_FILE" ]; then
    local tmp_cfg
    tmp_cfg=$(mktemp)
    extract_embedded "config.example.json" "$tmp_cfg" || { rm -f "$tmp_cfg"; die "内嵌 config.example.json 缺失"; }
    patch_config_json "$tmp_cfg" "$OPT_ADDR" "$OPT_MEM_LIMIT"
    if [ "$OPT_DRY" -eq 1 ]; then
      note "[dry-run] 生成默认配置 -> $CONF_FILE"
    else
      install -m 0644 "$tmp_cfg" "$CONF_FILE"
    fi
    rm -f "$tmp_cfg"
    ok "已生成配置文件：$CONF_FILE"
  else
    if [ -n "$OPT_ADDR" ] || [ -n "$OPT_MEM_LIMIT" ]; then
      [ "$OPT_DRY" -eq 0 ] && patch_config_json "$CONF_FILE" "$OPT_ADDR" "$OPT_MEM_LIMIT"
      ok "已按命令行参数更新现有配置：$CONF_FILE"
    else
      ok "保留已有配置文件：$CONF_FILE"
    fi
    [ "$OPT_DRY" -eq 0 ] && chmod 0644 "$CONF_FILE"
  fi

  if [ "$OPT_DRY" -eq 0 ]; then
    "$BIN_DEST" check-config -config "$CONF_FILE" >/dev/null
    ok "配置文件语法与边界校验通过"
  fi

  step "注册并加固 systemd 服务"
  install_unit_and_journal_cap
  run systemctl daemon-reload
  run systemctl enable "$SVC_NAME" >/dev/null

  if [ "$OPT_NO_START" -eq 1 ]; then
    note "已按 --no-start 跳过启动；稍后可执行 wb start"
    return 0
  fi

  step "启动服务并执行自检"
  run systemctl restart "$SVC_NAME"
  if [ "$OPT_DRY" -eq 0 ]; then
    probe_health || true
    print_resource_footprint
  fi

  local listen_addr
  listen_addr=$(read_config_addr)
  printf '\n%s安装完成！%s\n' "$C_OK" "$C_END"
  printf '  - 安装目录：%s\n' "$INSTALL_DIR"
  printf '  - 监听地址：http://%s\n' "$listen_addr"
  printf '  - 反代示例：%s\n' "$CADDY_EXAMPLE"
  printf '  - 常用命令：wb status | wb doctor | wb logs -f | wb update\n'
}

cmd_update() {
  need_root
  need_systemd
  [ -f "$UNIT_FILE" ] || die "尚未安装 $SVC_NAME，请先执行 install"

  if [ "$OPT_ROLLBACK" -eq 1 ]; then
    [ -f "$PREV_BIN" ] || die "没有可回滚的备份二进制：$PREV_BIN"
    verify_binary "$PREV_BIN"
    step "回滚到上一版二进制"
    local cur_tmp
    cur_tmp=$(mktemp "$BACKUP_DIR/swap.XXXXXX")
    if [ "$OPT_DRY" -eq 0 ]; then
      cp -f "$BIN_DEST" "$cur_tmp"
      install -m 0755 "$PREV_BIN" "$BIN_DEST"
      mv -f "$cur_tmp" "$PREV_BIN"
    else
      rm -f "$cur_tmp"
      note "[dry-run] swap $PREV_BIN <-> $BIN_DEST"
    fi
    run systemctl restart "$SVC_NAME"
    [ "$OPT_DRY" -eq 0 ] && { probe_health || true; print_resource_footprint; }
    ok "已回滚完成"
    return 0
  fi

  locate_binary
  verify_binary "$BIN_SRC"

  step "更新 $BIN_NAME（仅保留单份回滚备份以节约 20G 磁盘）"
  run install -d -m 0750 "$BACKUP_DIR"
  if [ -f "$BIN_DEST" ]; then
    run install -m 0755 "$BIN_DEST" "$PREV_BIN"
    ok "旧版已备份至：$PREV_BIN"
  fi
  run install -m 0755 "$BIN_SRC" "$BIN_DEST"
  if [ "$SELF_SCRIPT" != "$SELF_DEST" ]; then
    run install -m 0755 "$SELF_SCRIPT" "$SELF_DEST"
  fi

  install_unit_and_journal_cap
  run systemctl daemon-reload
  run systemctl restart "$SVC_NAME"
  if [ "$OPT_DRY" -eq 0 ]; then
    probe_health || true
    print_resource_footprint
  fi
  ok "更新完成（如需回退可执行：wb update --rollback）"
}

cmd_uninstall() {
  need_root
  step "停止并移除 systemd 服务"
  if have systemctl && [ -f "$UNIT_FILE" ]; then
    run systemctl disable --now "$SVC_NAME" >/dev/null 2>&1 || true
    run rm -f "$UNIT_FILE"
    run systemctl daemon-reload
    ok "已移除 $UNIT_FILE"
  fi

  if [ -L "$CLI_LINK" ] || [ -f "$CLI_LINK" ]; then
    run rm -f "$CLI_LINK"
    ok "已移除命令软链 $CLI_LINK"
  fi

  if [ "$OPT_PURGE" -eq 1 ]; then
    if ask "确认彻底删除 $INSTALL_DIR 及其配置与备份？" y; then
      run rm -rf "$INSTALL_DIR" "$JOURNAL_DROPIN"
      ok "已彻底清理 $INSTALL_DIR"
    fi
  else
    note "保留了 $INSTALL_DIR（如需连配置与目录一并删除，请加 --purge）"
  fi
}

cmd_doctor() {
  step "Workbench 运行自检"
  if [ -x "$BIN_DEST" ]; then
    ok "二进制：$("$BIN_DEST" version 2>&1)"
  else
    warn "二进制未安装：$BIN_DEST"
  fi

  if [ -f "$CONF_FILE" ] && [ -x "$BIN_DEST" ]; then
    if out=$("$BIN_DEST" check-config -config "$CONF_FILE" 2>&1); then
      ok "$out"
    else
      warn "配置校验失败：$out"
    fi
  else
    warn "配置文件不存在：$CONF_FILE"
  fi

  if have systemctl && systemctl is-active --quiet "$SVC_NAME"; then
    ok "systemd 服务状态：active (running)"
    probe_health || true
    print_resource_footprint
  else
    warn "systemd 服务未在运行（可执行 wb status 查看详情）"
  fi
}

parse_args "$@"

case "$CMD" in
  install)   cmd_install ;;
  update)    cmd_update ;;
  uninstall) cmd_uninstall ;;
  doctor)    cmd_doctor ;;
  version)
    if [ -x "$BIN_DEST" ]; then
      exec "$BIN_DEST" version
    else
      die "尚未安装到 $BIN_DEST"
    fi
    ;;
  start|stop|restart)
    need_root
    need_systemd
    run systemctl "$CMD" "$SVC_NAME"
    [ "$CMD" != "stop" ] && [ "$OPT_DRY" -eq 0 ] && { probe_health || true; print_resource_footprint; }
    ;;
  status)
    need_systemd
    exec systemctl status "$SVC_NAME" --no-pager
    ;;
  logs)
    if [ "$OPT_FOLLOW" -eq 1 ]; then
      exec journalctl -u "$SVC_NAME" -n "$OPT_LINES" -f
    else
      exec journalctl -u "$SVC_NAME" -n "$OPT_LINES" --no-pager
    fi
    ;;
esac

exit 0
: <<'WB_EMBEDDED'
#@@ file workbench.service
[Unit]
Description=Workbench Developer Tools (wb)
Documentation=https://github.com/ignvex/workbench
After=network-online.target
Wants=network-online.target

StartLimitIntervalSec=60
StartLimitBurst=5

[Service]
Type=notify
NotifyAccess=main
WatchdogSec=60s

# 动态分配无特权 UID，无需在系统永久创建用户，服务停止即释放。
DynamicUser=yes
RuntimeDirectory=workbench
RuntimeDirectoryMode=0755

# 先将 /root 遮蔽为空的只读 tmpfs（隔离 /root/.ssh 等私密文件），
# 再由 systemd 将 /root/workbench 下的二进制与配置只读绑定挂载进 /run/workbench。
ProtectSystem=strict
ProtectHome=tmpfs
BindReadOnlyPaths=/root/workbench/workbench:/run/workbench/workbench
BindReadOnlyPaths=/root/workbench/config.json:/run/workbench/config.json

# Go 软内存墙（64 MiB）+ systemd cgroup 硬内存墙（128 MiB），适配 1C2G 机器。
Environment=GOMEMLIMIT=64MiB

ExecStartPre=/run/workbench/workbench check-config -config /run/workbench/config.json
ExecStart=/run/workbench/workbench serve -config /run/workbench/config.json

Restart=on-failure
RestartSec=5s
TimeoutStopSec=25s
TimeoutStartSec=30s
KillSignal=SIGTERM

# ---- 安全沙箱加固 ----
NoNewPrivileges=true
PrivateTmp=true
PrivateDevices=true
ProtectKernelTunables=true
ProtectKernelModules=true
ProtectKernelLogs=true
ProtectControlGroups=true
ProtectClock=true
ProtectHostname=true
ProtectProc=invisible
ProcSubset=pid
RestrictSUIDSGID=true
RestrictNamespaces=true
RestrictRealtime=true
LockPersonality=true
MemoryDenyWriteExecute=true
UMask=0077

CapabilityBoundingSet=
AmbientCapabilities=
SystemCallArchitectures=native
SystemCallFilter=@system-service
SystemCallErrorNumber=EPERM
RestrictAddressFamilies=AF_INET AF_INET6 AF_UNIX

# ---- 1C2G 资源限额 ----
MemoryHigh=96M
MemoryMax=128M
TasksMax=64
LimitNOFILE=2048
OOMPolicy=stop

[Install]
WantedBy=multi-user.target
#@@ end
#@@ file config.example.json
{
  "addr": "127.0.0.1:8080",
  "allow_remote_listen": false,
  "mem_limit_mib": 64,
  "idle_scavenge_mib": 8,
  "idle_scavenge_interval": "2m",
  "max_concurrent": 128,
  "read_header_timeout": "5s",
  "read_timeout": "10s",
  "write_timeout": "15s",
  "idle_timeout": "60s",
  "log_level": "info",
  "log_format": "json",
  "access_log": true
}
#@@ end
#@@ file Caddyfile.example
# Workbench — Caddy 反向代理配置示例
#
# 将 tools.example.com 替换为你的实际域名。
# Go 后端默认仅监听 127.0.0.1:8080，由 Caddy 负责自动 HTTPS 与 HTTP/2/3。

tools.example.com {
	encode zstd gzip

	reverse_proxy 127.0.0.1:8080

	request_body {
		max_size 64KB
	}

	# CSP 已由 Go 后端中间件统一下发，此处补充 HSTS 与同源摄像头权限（二维码扫码）。
	header {
		Strict-Transport-Security "max-age=31536000; includeSubDomains"
		X-Content-Type-Options "nosniff"
		X-Frame-Options "DENY"
		Referrer-Policy "strict-origin-when-cross-origin"
		Permissions-Policy "geolocation=(), microphone=(), camera=(self)"
		-Server
	}

	# 针对 20 GB 磁盘限制日志滚动体积上限（最多保留 3 x 10MB = 30MB）。
	log {
		output file /var/log/caddy/workbench.log {
			roll_size 10MB
			roll_keep 3
		}
		format json
	}
}
#@@ end
WB_EMBEDDED
