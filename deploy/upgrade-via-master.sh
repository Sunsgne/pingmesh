#!/usr/bin/env bash
# 本地编译后, 上传至主节点并从内网批量升级 Agent
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck disable=SC1091
source "${SCRIPT_DIR}/lib.sh"
deploy_require_ssh

PRIMARY="${PINGMESH_MASTER_PUBLIC:-43.229.152.50}"
REMOTE_DIR=/tmp/pm-upgrade
BUILD=/tmp/pingmesh-upgrade

info()  { echo -e "\033[32m[upgrade-via-master]\033[0m $*"; }

info "编译二进制..."
cd /workspace && CGO_ENABLED=0 go build -ldflags="-s -w" -o "$BUILD" ./src
gzip -c "$BUILD" > "${BUILD}.gz"

# 探测引擎 pmprobe(静态 musl, 同时适配 glibc/musl 节点); 随二进制一起下发
PMPROBE_SRC=""
if [ -d /workspace/probe ]; then
  info "编译 pmprobe 探测引擎(musl 静态)..."
  ( cd /workspace/probe && cargo build --release --target x86_64-unknown-linux-musl >/dev/null 2>&1 ) \
    && PMPROBE_SRC=/workspace/probe/target/x86_64-unknown-linux-musl/release/pmprobe \
    && cp "$PMPROBE_SRC" /tmp/pmprobe-upgrade \
    && PMPROBE_SRC=/tmp/pmprobe-upgrade
fi

info "上传至主节点 ${PRIMARY}..."
export SSHPASS="$PASSWORD"
sshpass -e ssh -o StrictHostKeyChecking=accept-new "root@${PRIMARY}" "mkdir -p ${REMOTE_DIR}"
sshpass -e scp -o StrictHostKeyChecking=accept-new \
  "${BUILD}.gz" \
  "${SCRIPT_DIR}/upgrade-agents-from-master.sh" \
  "${SCRIPT_DIR}/agents.list" \
  "${SCRIPT_DIR}/node-harden.sh" \
  "root@${PRIMARY}:${REMOTE_DIR}/"
if [ -n "$PMPROBE_SRC" ] && [ -f "$PMPROBE_SRC" ]; then
  sshpass -e scp -o StrictHostKeyChecking=accept-new "$PMPROBE_SRC" "root@${PRIMARY}:${REMOTE_DIR}/pmprobe"
fi

info "主节点经内网升级 Agent..."
# 密码经标准输入传给主节点, 不出现在远端进程命令行
sshpass -e ssh -o StrictHostKeyChecking=accept-new "root@${PRIMARY}" \
  "apt-get install -y -qq sshpass curl >/dev/null 2>&1 || true
   chmod +x ${REMOTE_DIR}/upgrade-agents-from-master.sh
   IFS= read -r PINGMESH_SSH_PASSWORD; export PINGMESH_SSH_PASSWORD
   BINARY=${REMOTE_DIR}/pingmesh-upgrade.gz AGENTS_LIST=${REMOTE_DIR}/agents.list HARDEN_SCRIPT=${REMOTE_DIR}/node-harden.sh PMPROBE=${REMOTE_DIR}/pmprobe \
     bash ${REMOTE_DIR}/upgrade-agents-from-master.sh" <<<"$PASSWORD"
