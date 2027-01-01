#!/usr/bin/env python3
"""生成测试床主节点的 config.json(明文, 节点本地加载路径直接 Unmarshal)。

全互联 N 节点网格: 节点 i 的地址为 127.0.0.<i>, 统一端口 PORT。
主候选 = node1(显式 Master) + node2..(Standbys), 并开启 MasterAuto,
以便演练"主挂 → 次低地址接管"的优先级故障切换。
"""
import json
import os
import sys

BASE = os.path.join(os.path.dirname(__file__), "..", "..", "conf", "config-base.json")


def node_ip(i: int) -> str:
    return f"127.0.0.{i}"


def build(n: int, port: int, token: str) -> dict:
    with open(BASE, "r", encoding="utf-8") as f:
        cfg = json.load(f)

    ips = [node_ip(i) for i in range(1, n + 1)]

    network = {}
    for i in range(1, n + 1):
        ip = node_ip(i)
        others = [o for o in ips if o != ip]
        topo = []
        for o in others:
            topo.append({
                "Addr": o,
                "Name": f"N{ips.index(o)+1}",
                "Thdavgdelay": "200",
                "Thdchecksec": "60",
                "Thdloss": "30",
                "Thdoccnum": "3",
            })
        network[ip] = {
            "Name": f"N{i}",
            "Addr": ip,
            "Pingmesh": True,
            "Ping": others,
            "Topology": topo,
        }

    cfg["Name"] = "N1"
    cfg["Addr"] = node_ip(1)
    cfg["Port"] = port
    cfg["Password"] = token
    cfg["Network"] = network
    standbys = ",".join(f"{node_ip(i)}:{port}" for i in range(2, n + 1))
    cfg["Mode"] = {
        "Endpoint": "",
        "LastSuccTime": "",
        "Status": "true",
        "Type": "local",
        "Master": f"{node_ip(1)}:{port}",
        "Standbys": standbys,
        "MasterAuto": "true",
    }
    return cfg


def main() -> int:
    n = int(sys.argv[1]) if len(sys.argv) > 1 else 4
    port = int(sys.argv[2]) if len(sys.argv) > 2 else 18899
    token = sys.argv[3] if len(sys.argv) > 3 else "testbed-token"
    out = sys.argv[4] if len(sys.argv) > 4 else "-"
    cfg = build(n, port, token)
    data = json.dumps(cfg, ensure_ascii=False, indent=2)
    if out == "-":
        print(data)
    else:
        with open(out, "w", encoding="utf-8") as f:
            f.write(data)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
