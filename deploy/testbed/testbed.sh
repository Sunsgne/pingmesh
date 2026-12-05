#!/usr/bin/env bash
# PingMesh 本地多节点测试床(无需 Docker)
#
# 利用 Linux 回环别名 127.0.0.1 / 127.0.0.2 / ... 在单台主机上拉起一个真实的
# 多节点 ICMP 全互联集群, 用于在改动触达 18 台生产节点之前, 先在本地验证:
#   - 控制面: 组网 join、成员在线、配置同步
#   - 探测面: 全互联 ICMP、矩阵/拓扑落库
#   - 容灾:   主节点故障切换(优先级选举), 脑裂观测
#
# ICMP 原始套接字需要 root, 节点进程以 sudo 启动。
#
# 用法:
#   ./testbed.sh up [N]      # 构建并拉起 N 节点集群(默认 4)
#   ./testbed.sh status      # 打印各节点 /healthz 与在线数
#   ./testbed.sh matrix      # 打印主节点视角的全互联时延矩阵诊断
#   ./testbed.sh failover    # 杀掉当前主节点, 观测次低地址接管
#   ./testbed.sh logs <i>    # 跟踪第 i 个节点日志
#   ./testbed.sh down        # 停掉全部节点并清理运行目录
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/../.." && pwd)"
RUN_DIR="${SCRIPT_DIR}/.run"
BIN="${RUN_DIR}/pingmesh"
PORT="${TESTBED_PORT:-18899}"
TOKEN="${TESTBED_TOKEN:-testbed-token}"
NODES_FILE="${RUN_DIR}/nodes"

c_grn() { printf "\033[32m%s\033[0m\n" "$*"; }
c_red() { printf "\033[31m%s\033[0m\n" "$*"; }
c_ylw() { printf "\033[33m%s\033[0m\n" "$*"; }

node_ip() { echo "127.0.0.$1"; }

build_bin() {
  mkdir -p "${RUN_DIR}"
  c_grn "[build] 编译 pingmesh 二进制(内嵌当前前端资源)..."
  ( cd "${REPO_ROOT}" && CGO_ENABLED=0 go build -o "${BIN}" ./src )
  c_grn "[build] -> ${BIN}"
  if [ -d "${REPO_ROOT}/probe" ]; then
    c_grn "[build] 编译 pmprobe 探测引擎(release)..."
    ( cd "${REPO_ROOT}/probe" && cargo build --release >/dev/null 2>&1 )
    # 先写临时文件再原子改名: 避免覆盖正在运行的 pmprobe 时报 ETXTBSY(Text file busy)
    cp "${REPO_ROOT}/probe/target/release/pmprobe" "${RUN_DIR}/pmprobe.new"
    mv -f "${RUN_DIR}/pmprobe.new" "${RUN_DIR}/pmprobe"
    c_grn "[build] -> ${RUN_DIR}/pmprobe (引擎模式: ${TESTBED_ENGINE:-auto})"
  fi
}

start_node() {
  local i="$1" n="$2"
  local ip dir
  ip="$(node_ip "$i")"
  dir="${RUN_DIR}/n${i}"
  mkdir -p "${dir}/conf"
  if [ "$i" -eq 1 ]; then
    python3 "${SCRIPT_DIR}/mkmaster.py" "$n" "$PORT" "$TOKEN" "${dir}/conf/config.json"
  fi
  local args=(-w "${dir}" -p "${PORT}" -l "${ip}:${PORT}" -addr "${ip}" -name "N${i}" -webui)
  if [ "$i" -ne 1 ]; then
    local standbys="127.0.0.1:${PORT},127.0.0.2:${PORT}"
    args+=(-join "http://127.0.0.1:${PORT}" -token "${TOKEN}" -masters "${standbys}")
  fi
  local envs=()
  [ -n "${TESTBED_ENGINE:-}" ] && envs+=("PINGMESH_PROBE_ENGINE=${TESTBED_ENGINE}")
  [ -n "${TESTBED_ELECTION_MODE:-}" ] && envs+=("PINGMESH_ELECTION_MODE=${TESTBED_ELECTION_MODE}")
  if [ "${#envs[@]}" -gt 0 ]; then
    sudo nohup env "${envs[@]}" "${BIN}" "${args[@]}" >"${dir}/node.out" 2>&1 &
  else
    sudo nohup "${BIN}" "${args[@]}" >"${dir}/node.out" 2>&1 &
  fi
  echo "$!" >"${dir}/pid"
}

wait_health() {
  local ip="$1" tries="${2:-30}"
  for _ in $(seq 1 "$tries"); do
    if curl -fs --max-time 2 "http://${ip}:${PORT}/healthz" >/dev/null 2>&1; then
      return 0
    fi
    sleep 1
  done
  return 1
}

cmd_up() {
  local n="${1:-4}"
  [ "$n" -ge 2 ] || { c_red "N 至少为 2"; exit 1; }
  cmd_down_quiet
  build_bin
  echo "$n" >"${NODES_FILE}"
  c_grn "[up] 启动主节点 N1 ($(node_ip 1):${PORT})..."
  start_node 1 "$n"
  if ! wait_health "$(node_ip 1)" 40; then
    c_red "[up] 主节点未就绪, 日志:"; tail -n 40 "${RUN_DIR}/n1/node.out" || true; exit 1
  fi
  c_grn "[up] 主节点就绪, 依次加入 Agent..."
  for i in $(seq 2 "$n"); do
    start_node "$i" "$n"
    if wait_health "$(node_ip "$i")" 40; then
      c_grn "  N${i} ($(node_ip "$i")) 已加入"
    else
      c_red "  N${i} 启动失败, 日志:"; tail -n 30 "${RUN_DIR}/n${i}/node.out" || true
    fi
  done
  echo; cmd_status
}

healthz() { curl -fs --max-time 2 "http://$1:${PORT}/healthz" 2>/dev/null; }

cmd_status() {
  local n; n="$(cat "${NODES_FILE}" 2>/dev/null || echo 0)"
  [ "$n" -gt 0 ] || { c_red "测试床未运行"; return 1; }
  local ok=0
  printf "%-14s %-8s %-7s %-7s %s\n" NODE STATUS EPOCH MASTER TIME
  for i in $(seq 1 "$n"); do
    local ip j; ip="$(node_ip "$i")"; j="$(healthz "$ip" || true)"
    if [ -n "$j" ]; then
      ok=$((ok+1))
      local ep ma st tm
      ep=$(echo "$j" | grep -oE '"epoch":[0-9]*' | cut -d: -f2)
      ma=$(echo "$j" | grep -oE '"master":"[^"]*"' | cut -d: -f2 | tr -d '"')
      st=$(echo "$j" | grep -oE '"status":"[^"]*"' | cut -d: -f2 | tr -d '"')
      tm=$(echo "$j" | grep -oE '"time":"[^"]*"' | sed 's/"time"://; s/"//g')
      printf "%-14s %-8s %-7s %-7s %s\n" "$ip" "${st:-?}" "${ep:-?}" "${ma:-?}" "$tm"
    else
      printf "%-14s %-8s\n" "$ip" "DOWN"
    fi
  done
  c_grn "===== ONLINE ${ok} / ${n} ====="
}

cmd_matrix() {
  local n; n="$(cat "${NODES_FILE}" 2>/dev/null || echo 0)"
  [ "$n" -gt 0 ] || { c_red "测试床未运行"; return 1; }
  echo "全互联时延矩阵 (行=源, 列=目标, 单位 ms; x=丢包/无数据)"
  TB_PORT="$PORT" TB_N="$n" python3 - <<'PY'
import json, os, urllib.request, urllib.parse, http.cookiejar
port = os.environ["TB_PORT"]; n = int(os.environ["TB_N"])
ips = [f"127.0.0.{i}" for i in range(1, n + 1)]

def fetch(ip):
    try:
        cj = http.cookiejar.CookieJar()
        opener = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(cj))
        creds = urllib.parse.urlencode({"username": "admin", "password": "admin123"}).encode()
        opener.open(f"http://{ip}:{port}/api/login.json", creds, timeout=3).read()
        with opener.open(f"http://{ip}:{port}/api/pingmesh.json", timeout=3) as r:
            return json.load(r)
    except Exception:
        return None

rows = {ip: fetch(ip) for ip in ips}
hdr = "        " + "".join(f"{('N'+str(j+1)):>9}" for j in range(n))
print(hdr)
for i, ip in enumerate(ips):
    data = rows.get(ip) or {}
    cells = data.get("cells", {}) if isinstance(data, dict) else {}
    line = f"{('N'+str(i+1)):>6}  "
    for j, tip in enumerate(ips):
        if tip == ip:
            line += f"{'--':>9}"; continue
        c = cells.get(tip)
        if not c or c.get("loss", 100) >= 100:
            line += f"{'x':>9}"
        else:
            line += f"{c.get('avgdelay', 0):>9.3f}"
    print(line)
ok = sum(1 for d in rows.values() if d and d.get("cells"))
print(f"\n有探测数据的源节点: {ok} / {n}")
PY
}

current_master() {
  local n; n="$(cat "${NODES_FILE}" 2>/dev/null || echo 0)"
  for i in $(seq 1 "$n"); do
    local ip j; ip="$(node_ip "$i")"; j="$(healthz "$ip" || true)"
    if echo "$j" | grep -q '"master":"true"'; then echo "$i"; return 0; fi
  done
  return 1
}

cmd_failover() {
  local m; m="$(current_master || true)"
  [ -n "$m" ] || { c_red "找不到当前主节点"; exit 1; }
  c_ylw "[failover] 当前主节点 = N${m} ($(node_ip "$m"))，模拟宕机..."
  sudo pkill -9 -f "${RUN_DIR}/n${m} -p" 2>/dev/null || true
  c_ylw "[failover] 等待集群重新选主(主判定每 60s 一轮, 最多 90s)..."
  for _ in $(seq 1 90); do
    local nm; nm="$(current_master || true)"
    if [ -n "$nm" ] && [ "$nm" != "$m" ]; then
      c_grn "[failover] 新主节点 = N${nm} ($(node_ip "$nm")) 已接管"
      cmd_status; return 0
    fi
    sleep 1
  done
  c_red "[failover] 超时未产生新主节点"; cmd_status; return 1
}

cmd_logs() {
  local i="${1:?用法: logs <节点序号>}"
  tail -n 60 -f "${RUN_DIR}/n${i}/node.out"
}

cmd_down_quiet() {
  if [ -f "${NODES_FILE}" ]; then
    local n; n="$(cat "${NODES_FILE}")"
    for i in $(seq 1 "$n"); do
      sudo pkill -9 -f "${RUN_DIR}/n${i} -p" 2>/dev/null || true
    done
  fi
  sudo pkill -9 -f "${RUN_DIR}/pingmesh" 2>/dev/null || true
  sudo pkill -9 -f "${RUN_DIR}/pmprobe" 2>/dev/null || true
  sleep 1
  sudo rm -rf "${RUN_DIR}"/n* "${NODES_FILE}" 2>/dev/null || true
}

cmd_down() { cmd_down_quiet; c_grn "[down] 已停止并清理"; }

# 5 节点实进程去脑裂演练:
#   1) 全联通 5 节点(quorum=3) → 唯一主节点 N1(term=1, acks=5)
#   2) 杀 N1 → 多数派 {N2..N5}(4/5 ≥ 3) 在 ~20s 内选出唯一新主 N2(term≥2)
#   3) 再杀 N3, N4 → 仅剩少数派 {N2, N5}(2/5 < 3) → N2 必须自动退位(0 个主, 杜绝脑裂)
#   4) 恢复 N3 → 回到多数派 {N2, N3, N5}(3/5 ≥ 3) → 自动恢复唯一主节点
cmd_quorum_test() {
  cmd_up 5
  c_ylw "[quorum-test] 1) 等待 5 节点首次 Quorum 选主..."
  sleep 10
  cmd_status
  local masters=0
  for i in 1 2 3 4 5; do
    m=$(curl -s "http://$(node_ip "$i"):${PORT}/metrics")
    am=$(echo "$m" | awk '/^pingmesh_acting_master /{print $2}')
    tm=$(echo "$m" | awk '/^pingmesh_election_term /{print $2}')
    qs=$(echo "$m" | awk '/^pingmesh_election_quorum_size /{print $2}')
    ak=$(echo "$m" | awk '/^pingmesh_election_quorum_acks /{print $2}')
    echo "  N${i}: acting=${am} term=${tm} quorum=${qs} acks=${ak}"
    [ "$am" = "1" ] && masters=$((masters+1))
  done
  [ "$masters" -eq 1 ] || { c_red "[FAIL] 全联通应有且仅有 1 个主, 实际=${masters}"; return 1; }
  c_grn "[PASS] 1) 全联通 5 节点唯一主节点(quorum=3)"

  c_ylw "[quorum-test] 2) 杀掉 N1, 验证多数派(4/5 ≥ 3)接管..."
  sudo pkill -9 -f "${RUN_DIR}/n1 -p" 2>/dev/null || true
  local newm=""
  for _ in $(seq 1 40); do
    newm="$(current_master || true)"
    [ -n "$newm" ] && [ "$newm" != "1" ] && break
    sleep 1
  done
  [ -n "$newm" ] && [ "$newm" != "1" ] || { c_red "[FAIL] 多数派未在 40s 内接管"; cmd_status; return 1; }
  c_grn "[PASS] 2) 多数派(4/5)选出唯一新主 N${newm}"

  c_ylw "[quorum-test] 3) 再杀 N3、N4, 制造少数派存活(2/5 < quorum=3), 验证主节点主动退位..."
  sudo pkill -9 -f "${RUN_DIR}/n3 -p" 2>/dev/null || true
  sudo pkill -9 -f "${RUN_DIR}/n4 -p" 2>/dev/null || true
  local stepped=0
  for _ in $(seq 1 30); do
    local cm; cm="$(current_master || true)"
    if [ -z "$cm" ]; then stepped=1; break; fi
    sleep 1
  done
  [ "$stepped" -eq 1 ] || { c_red "[FAIL] 少数派(2/5)主节点未退位(存在脑裂风险)!"; cmd_status; return 1; }
  c_grn "[PASS] 3) 少数派(2/5 < 3)主节点已自动退位, 全集群 0 主(严格防脑裂)"

  c_ylw "[quorum-test] 4) 重启 N3 恢复多数派(3/5 ≥ 3), 验证自动恢复唯一主节点..."
  local ip3 dir3
  ip3="$(node_ip 3)"; dir3="${RUN_DIR}/n3"
  sudo nohup "${BIN}" -w "${dir3}" -p "${PORT}" -l "${ip3}:${PORT}" -addr "${ip3}" -name "N3" -webui >"${dir3}/node.out" 2>&1 &
  wait_health "$ip3" 20
  local rec=""
  for _ in $(seq 1 40); do
    rec="$(current_master || true)"
    [ -n "$rec" ] && break
    sleep 1
  done
  [ -n "$rec" ] || { c_red "[FAIL] 多数派恢复后未重新选主"; cmd_status; return 1; }
  local cnt=0
  for i in 2 3 5; do
    [ "$(curl -s "http://$(node_ip "$i"):${PORT}/metrics" | awk '/^pingmesh_acting_master /{print $2}')" = "1" ] && cnt=$((cnt+1))
  done
  [ "$cnt" -eq 1 ] || { c_red "[FAIL] 恢复后主节点数=${cnt} != 1"; return 1; }
  c_grn "[PASS] 4) 多数派恢复(3/5 ≥ 3), 选出唯一主节点 N${rec}"
  cmd_status
}

case "${1:-}" in
  up)          shift; cmd_up "${1:-4}" ;;
  status)      cmd_status ;;
  matrix)      cmd_matrix ;;
  failover)    cmd_failover ;;
  quorum-test) cmd_quorum_test ;;
  logs)        shift; cmd_logs "${1:-}" ;;
  down)        cmd_down ;;
  *) echo "用法: $0 {up [N]|status|matrix|failover|quorum-test|logs <i>|down}"; exit 1 ;;
esac
