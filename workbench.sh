#!/usr/bin/env bash
# Workbench — 从 GitHub Releases 一键安装与更新脚本（面向 linux/amd64）
#
# 用法（兼容 curl 管道直跑与本地文件执行）：
#   workbench.sh install [选项] [版本号]   从 GitHub 下载最新（或指定）版本并一键安装
#   workbench.sh update  [选项] [版本号]   从 GitHub 拉取并平滑更新（自动保留配置与单槽位备份）
#   workbench.sh update --rollback         回滚到上一版二进制（无需联网）
#
# 示例：
#   curl -fsSL https://raw.githubusercontent.com/ignvex/workbench/main/workbench.sh | sudo bash -s -- install
#   curl -fsSL https://raw.githubusercontent.com/ignvex/workbench/main/workbench.sh | sudo bash -s -- update
#   ./workbench.sh install --port 9000
#   ./workbench.sh update v0.1.1
#   GH_PROXY=https://ghfast.top ./workbench.sh update
#
# 选项：
#   -v, --version VER     指定版本（如 v0.1.1 或 0.1.1）
#   -f, --force           强制下载并覆盖安装（跳过 SHA-256 已是最新版检测）
#   --rollback            回滚到上一版二进制（仅限 update）
#   --proxy URL           GitHub 下载加速前缀（等价于环境变量 GH_PROXY）
#   --port PORT           设置监听为 127.0.0.1:PORT（仅限 install）
#   --addr HOST:PORT      设置监听地址，非回环会自动开启远程监听（仅限 install）
#   --mem-limit MIB       设置 Go 软内存上限 MiB（默认 64）
#   --no-start            安装后暂不启动服务（仅限 install）
#   --no-journal-cap      不写入 journald 100M 日志磁盘上限配置
#   -y, --yes             无交互执行（本脚本默认非交互，此项为兼容保留）
#   --dry-run             预演：完整执行版本解析、下载、SHA-256 校验与自检，不改动系统
#   -h, --help            显示帮助信息

set -euo pipefail

REPO="${WB_REPO:-ignvex/workbench}"
INSTALL_DIR="/root/workbench"
INSTALL_BIN="$INSTALL_DIR/workbench"
INSTALL_WB="$INSTALL_DIR/wb.sh"
INSTALL_SELF="$INSTALL_DIR/workbench.sh"
UNIT_FILE="/etc/systemd/system/workbench.service"
GH_PROXY="${GH_PROXY:-}"

CMD=""
TARGET_VER=""
OPT_FORCE=0
OPT_ROLLBACK=0
OPT_DRY=0
OPT_PORT=""
OPT_ADDR=""
OPT_MEM_LIMIT=""
OPT_NO_START=0
OPT_NO_JOURNAL_CAP=0
PASS_ARGS=()
TMP_DIR=""

if [ -t 1 ]; then
  C_OK=$'\033[32m' C_WARN=$'\033[33m' C_ERR=$'\033[31m' C_DIM=$'\033[2m' C_END=$'\033[0m'
else
  C_OK='' C_WARN='' C_ERR='' C_DIM='' C_END=''
fi

cleanup() {
  if [ -n "$TMP_DIR" ] && [ -d "$TMP_DIR" ]; then
    rm -rf -- "$TMP_DIR"
  fi
}
trap cleanup EXIT

step() { printf '\n%s==>%s %s\n' "$C_DIM" "$C_END" "$*"; }
ok()   { printf '    %s✓%s %s\n' "$C_OK" "$C_END" "$*"; }
warn() { printf '    %s!%s %s\n' "$C_WARN" "$C_END" "$*"; }
note() { printf '    %s%s%s\n' "$C_DIM" "$*" "$C_END"; }
die()  { printf '\n%serror:%s %s\n' "$C_ERR" "$C_END" "$*" >&2; exit 1; }

have() { command -v "$1" >/dev/null 2>&1; }

usage() {
  cat <<'EOF'
Workbench — 从 GitHub Releases 一键安装与更新脚本（面向 linux/amd64）

用法（兼容 curl 管道直跑与本地文件执行）：
  workbench.sh install [选项] [版本号]   从 GitHub 下载最新（或指定）版本并一键安装
  workbench.sh update  [选项] [版本号]   从 GitHub 拉取并平滑更新（自动保留配置与单槽位备份）
  workbench.sh update --rollback         回滚到上一版二进制（无需联网）

示例：
  curl -fsSL https://raw.githubusercontent.com/ignvex/workbench/main/workbench.sh | sudo bash -s -- install
  curl -fsSL https://raw.githubusercontent.com/ignvex/workbench/main/workbench.sh | sudo bash -s -- update
  ./workbench.sh install --port 9000
  ./workbench.sh update v0.1.1
  GH_PROXY=https://ghfast.top ./workbench.sh update

选项：
  -v, --version VER     指定版本（如 v0.1.1 或 0.1.1）
  -f, --force           强制下载并覆盖安装（跳过 SHA-256 已是最新版检测）
  --rollback            回滚到上一版二进制（仅限 update）
  --proxy URL           GitHub 下载加速前缀（等价于环境变量 GH_PROXY）
  --port PORT           设置监听为 127.0.0.1:PORT（仅限 install）
  --addr HOST:PORT      设置监听地址，非回环会自动开启远程监听（仅限 install）
  --mem-limit MIB       设置 Go 软内存上限 MiB（默认 64）
  --no-start            安装后暂不启动服务（仅限 install）
  --no-journal-cap      不写入 journald 100M 日志磁盘上限配置
  -y, --yes             无交互执行（本脚本默认非交互，此项为兼容保留）
  --dry-run             预演：完整执行版本解析、下载、SHA-256 校验与自检，不改动系统
  -h, --help            显示帮助信息
EOF
}

validate_version() {
  local v="v${1#v}"
  [[ "$v" =~ ^v[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$ ]] \
    || die "版本号格式无效：$1（示例：v0.1.1 或 0.1.1）"
  printf '%s' "$v"
}

validate_proxy() {
  local p="${1%/}"
  [ -z "$p" ] && { printf '%s' ""; return 0; }
  [[ "$p" =~ ^https?:// ]] || die "--proxy / GH_PROXY 必须以 http:// 或 https:// 开头：$1"
  printf '%s' "$p"
}

wrap_url() {
  if [ -n "$GH_PROXY" ]; then
    printf '%s/%s' "$GH_PROXY" "$1"
  else
    printf '%s' "$1"
  fi
}

parse_args() {
  if [ $# -eq 0 ]; then
    printf 'error: 请指定子命令 install 或 update（运行 --help 查看帮助）\n' >&2
    printf '用法：\n' >&2
    printf '  workbench.sh install [选项] [版本号]\n' >&2
    printf '  workbench.sh update  [选项] [版本号]\n' >&2
    exit 1
  fi

  case "$1" in
    -h|--help|help)
      usage
      exit 0
      ;;
    install)
      CMD="install"
      shift
      ;;
    update|upgrade)
      CMD="update"
      shift
      ;;
    *)
      die "未知子命令：$1（支持 install 或 update，运行 --help 查看帮助）"
      ;;
  esac

  while [ $# -gt 0 ]; do
    case "$1" in
      -h|--help)
        usage
        exit 0
        ;;
      -y|--yes)
        ;;
      -f|--force)
        OPT_FORCE=1
        ;;
      --rollback)
        OPT_ROLLBACK=1
        ;;
      --dry-run)
        OPT_DRY=1
        PASS_ARGS+=("--dry-run")
        ;;
      --no-start)
        OPT_NO_START=1
        PASS_ARGS+=("--no-start")
        ;;
      --no-journal-cap)
        OPT_NO_JOURNAL_CAP=1
        PASS_ARGS+=("--no-journal-cap")
        ;;
      -v|--version)
        [ $# -ge 2 ] || die "$1 需要版本号参数"
        TARGET_VER=$(validate_version "$2")
        shift
        ;;
      --proxy)
        [ $# -ge 2 ] || die "--proxy 需要加速前缀 URL 参数"
        GH_PROXY=$(validate_proxy "$2")
        shift
        ;;
      --port)
        [ $# -ge 2 ] || die "--port 需要端口号"
        [[ "$2" =~ ^[0-9]+$ ]] && [ "$2" -ge 1 ] && [ "$2" -le 65535 ] \
          || die "--port 必须是 1..65535 的整数：$2"
        OPT_PORT="$2"
        PASS_ARGS+=("--port" "$2")
        shift
        ;;
      --addr)
        [ $# -ge 2 ] || die "--addr 需要 HOST:PORT"
        OPT_ADDR="$2"
        PASS_ARGS+=("--addr" "$2")
        shift
        ;;
      --mem-limit)
        [ $# -ge 2 ] || die "--mem-limit 需要正整数 MiB"
        [[ "$2" =~ ^[0-9]+$ ]] && [ "$2" -ge 1 ] \
          || die "--mem-limit 必须是正整数 MiB：$2"
        OPT_MEM_LIMIT="$2"
        PASS_ARGS+=("--mem-limit" "$2")
        shift
        ;;
      v[0-9]*|[0-9]*)
        [ -z "$TARGET_VER" ] || die "重复指定了版本号：$TARGET_VER 与 $1"
        TARGET_VER=$(validate_version "$1")
        ;;
      *)
        die "未知选项：$1（运行 --help 查看帮助）"
        ;;
    esac
    shift
  done

  if [ -n "$GH_PROXY" ]; then
    GH_PROXY=$(validate_proxy "$GH_PROXY")
  fi

  if [ "$CMD" = "install" ] && [ "$OPT_ROLLBACK" -eq 1 ]; then
    die "--rollback 仅支持在 update 子命令下使用：workbench.sh update --rollback"
  fi

  if [ "$CMD" = "update" ]; then
    if [ -n "$OPT_PORT" ] || [ -n "$OPT_ADDR" ]; then
      die "update 不会覆盖已有配置，不能使用 --port / --addr；请直接编辑 $INSTALL_DIR/config.json 后执行 wb restart"
    fi
    if [ "$OPT_NO_START" -eq 1 ]; then
      die "--no-start 仅支持在 install 子命令下使用"
    fi
  fi
}

check_platform_and_deps() {
  local os arch
  os=$(uname -s)
  arch=$(uname -m)
  [ "$os" = "Linux" ] && [ "$arch" = "x86_64" ] \
    || die "当前 Release 仅提供 linux/amd64 产物（检测到 ${os}/${arch}）"

  local dep
  for dep in curl tar sha256sum mktemp awk; do
    have "$dep" || die "缺少依赖命令：${dep}"
  done
}

resolve_tag() {
  if [ -n "$TARGET_VER" ]; then
    TAG="$TARGET_VER"
    VER="${TAG#v}"
    return 0
  fi

  step "查询 GitHub 最新 Release（${REPO}）"
  local latest_url eff tag=""
  latest_url=$(wrap_url "https://github.com/${REPO}/releases/latest")

  eff=$(curl -fsSLI -o /dev/null --connect-timeout 10 --max-time 30 -w '%{url_effective}' "$latest_url" 2>/dev/null || true)
  tag="${eff##*/}"
  if [[ ! "$tag" =~ ^v[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$ ]]; then
    # 部分代理不支持 HEAD 请求，回退 GET。
    eff=$(curl -fsSL -o /dev/null --connect-timeout 10 --max-time 30 -w '%{url_effective}' "$latest_url" 2>/dev/null || true)
    tag="${eff##*/}"
  fi
  if [[ ! "$tag" =~ ^v[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$ ]]; then
    tag=$(curl -fsSL --connect-timeout 10 --max-time 30 "https://api.github.com/repos/${REPO}/releases/latest" \
      | sed -nE 's/.*"tag_name"[[:space:]]*:[[:space:]]*"([^"]+)".*/\1/p' | head -n1 || true)
  fi

  [[ "$tag" =~ ^v[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$ ]] \
    || die "无法解析最新版本号，请检查网络或手动指定版本（如：$CMD v0.1.1）"

  TAG="$tag"
  VER="${TAG#v}"
}

extract_sha() {
  local sums_file="$1" target="$2" digest
  digest=$(awk -v name="$target" '
    $2 == name || $2 == "*" name { print $1; exit }
  ' "$sums_file")
  [[ "$digest" =~ ^[0-9a-fA-F]{64}$ ]] \
    || die "SHA256SUMS 中未找到有效的校验值：${target}"
  printf '%s' "${digest,,}"
}

file_sha() {
  sha256sum "$1" | awk '{print tolower($1)}'
}

verify_sha() {
  local file="$1" expected="$2" actual
  actual=$(file_sha "$file")
  [ "$actual" = "$expected" ] \
    || die "SHA-256 校验失败：$(basename -- "$file")（期望 ${expected}，实际 ${actual}）"
}

sync_self_script() {
  local self_src=""
  if [ -n "${BASH_SOURCE[0]:-}" ] && [ -f "${BASH_SOURCE[0]}" ]; then
    self_src=$(readlink -f -- "${BASH_SOURCE[0]}" 2>/dev/null || printf '%s' "${BASH_SOURCE[0]}")
  fi

  if [ -f "$TMP_DIR/workbench.sh" ]; then
    install -m 0755 "$TMP_DIR/workbench.sh" "$INSTALL_SELF"
  elif [ -n "$self_src" ] && [ -f "$self_src" ] && [ "$self_src" != "$INSTALL_SELF" ]; then
    install -m 0755 "$self_src" "$INSTALL_SELF"
  fi
}

main() {
  parse_args "$@"

  if [ "$CMD" = "update" ] && [ "$OPT_ROLLBACK" -eq 1 ]; then
    [ "$(id -u)" -eq 0 ] || [ "$OPT_DRY" -eq 1 ] || die "需要 root 权限：请使用 root 或 sudo 执行"
    [ -x "$INSTALL_WB" ] || die "未找到已安装的运维脚本 $INSTALL_WB，无法回滚"
    exec bash "$INSTALL_WB" update --rollback ${PASS_ARGS[@]+"${PASS_ARGS[@]}"}
  fi

  if [ "$OPT_DRY" -eq 0 ]; then
    [ "$(id -u)" -eq 0 ] || die "需要 root 权限：请使用 root 或 sudo 执行（预演可加 --dry-run）"
    if [ "$CMD" = "update" ] && [ ! -f "$UNIT_FILE" ]; then
      die "检测到尚未安装 Workbench（缺少 $UNIT_FILE），请先运行 install"
    fi
  fi

  check_platform_and_deps
  resolve_tag
  ok "目标版本：${TAG}"

  TMP_DIR=$(mktemp -d /tmp/workbench-dl.XXXXXX)
  local tarball="workbench_${VER}_linux_amd64.tar.gz"
  local bin_entry="workbench_${VER}_linux_amd64"
  local wb_entry="wb_${VER}.sh"
  local base_url="https://github.com/${REPO}/releases/download/${TAG}"
  local sums_file="$TMP_DIR/SHA256SUMS"

  step "下载校验清单 SHA256SUMS"
  curl -fsSL --retry 3 --connect-timeout 10 --max-time 30 \
    -o "$sums_file" "$(wrap_url "${base_url}/SHA256SUMS")" \
    || die "下载 SHA256SUMS 失败：${base_url}/SHA256SUMS"

  local exp_tar exp_bin exp_wb
  exp_tar=$(extract_sha "$sums_file" "$tarball")
  exp_bin=$(extract_sha "$sums_file" "$bin_entry")
  exp_wb=$(extract_sha "$sums_file" "$wb_entry")

  if [ "$CMD" = "update" ] && [ "$OPT_FORCE" -eq 0 ] && [ "$OPT_DRY" -eq 0 ]; then
    if [ -x "$INSTALL_BIN" ] && [ -f "$INSTALL_WB" ]; then
      if [ "$(file_sha "$INSTALL_BIN")" = "$exp_bin" ] && [ "$(file_sha "$INSTALL_WB")" = "$exp_wb" ]; then
        ok "当前已是最新版本 ${TAG}（SHA-256 完全一致，无需更新；强制重装请加 --force）"
        exit 0
      fi
    fi
  fi

  step "下载 ${tarball}"
  curl -fL --retry 3 --connect-timeout 10 --max-time 180 \
    -o "$TMP_DIR/$tarball" "$(wrap_url "${base_url}/${tarball}")" \
    || die "下载失败：${base_url}/${tarball}"

  step "校验 SHA-256 并解压"
  verify_sha "$TMP_DIR/$tarball" "$exp_tar"
  tar -xzf "$TMP_DIR/$tarball" -C "$TMP_DIR"
  [ -f "$TMP_DIR/$bin_entry" ] || die "归档缺少文件：${bin_entry}"
  [ -f "$TMP_DIR/$wb_entry" ] || die "归档缺少文件：${wb_entry}"
  verify_sha "$TMP_DIR/$bin_entry" "$exp_bin"
  verify_sha "$TMP_DIR/$wb_entry" "$exp_wb"
  ok "归档与解压产物 SHA-256 校验全部通过"

  mv "$TMP_DIR/$bin_entry" "$TMP_DIR/workbench"
  mv "$TMP_DIR/$wb_entry" "$TMP_DIR/wb.sh"
  chmod 0755 "$TMP_DIR/workbench" "$TMP_DIR/wb.sh"

  if [ "$OPT_DRY" -eq 1 ] && { [ "$(id -u)" -ne 0 ] || [ ! -d /run/systemd/system ]; }; then
    step "预演自检（当前为非 root 或无 systemd 环境，跳过调用 wb.sh）"
    ok "二进制可执行：$("$TMP_DIR/workbench" version 2>&1)"
    ok "[dry-run] 模拟命令：bash wb.sh $CMD -y --from <tmp> ${PASS_ARGS[*]+"${PASS_ARGS[*]}"}"
    exit 0
  fi

  step "调用 wb.sh 执行 ${CMD}"
  bash "$TMP_DIR/wb.sh" "$CMD" -y --from "$TMP_DIR" ${PASS_ARGS[@]+"${PASS_ARGS[@]}"}

  if [ "$OPT_DRY" -eq 0 ] && [ -d "$INSTALL_DIR" ]; then
    sync_self_script
    if [ -x "$INSTALL_SELF" ]; then
      ok "已同步升级脚本：${INSTALL_SELF}"
    fi
  fi
}

main "$@"
