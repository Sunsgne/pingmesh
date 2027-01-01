package g

import "strings"

// 新节点加入时的默认报警阈值（专线分级动态策略）：
//   Thdavgdelay 绝对延迟上限(ms) —— 长途链路的硬顶，越过即异常
//   Thdriseprct 相对基线涨幅(%)  —— 延迟 ≥ 近24h基线×(1+涨幅/100) 即异常，让本地/低延迟专线按自身常态判定
//   Thdloss     丢包率上限(%)
//   Thdchecksec 回看窗口(秒) / Thdoccnum 窗口内超标采样达到该次数才告警（抗抖动）
var defaultTopoRule = map[string]string{
	"Thdavgdelay": "200",
	"Thdriseprct": "80",
	"Thdchecksec": "900",
	"Thdloss":     "30",
	"Thdoccnum":   "3",
}

func newTopoEntry(addr, name string) map[string]string {
	e := map[string]string{"Addr": addr, "Name": name}
	for k, v := range defaultTopoRule {
		e[k] = v
	}
	return e
}

func hasPing(list []string, addr string) bool {
	for _, a := range list {
		if a == addr {
			return true
		}
	}
	return false
}

func hasTopo(list []map[string]string, addr string) bool {
	for _, t := range list {
		if t["Addr"] == addr {
			return true
		}
	}
	return false
}

// AddMeshNode 将节点加入全互联 Pingmesh:
// 新节点监测所有既有节点, 所有开启探测的既有节点监测新节点。
func AddMeshNode(name, addr string) {
	member, ok := Cfg.Network[addr]
	displayName := strings.TrimSpace(name)
	if !ok {
		member = NetworkMember{Name: displayName, Addr: addr, Pingmesh: true, Ping: []string{}, Topology: []map[string]string{}}
	} else if existing := strings.TrimSpace(member.Name); existing != "" {
		// 已配置过的展示名不因 Agent 重连的 -name 参数被覆盖
		displayName = existing
	} else {
		member.Name = displayName
	}
	member.Addr = addr
	member.Pingmesh = true
	if member.Ping == nil {
		member.Ping = []string{}
	}
	if member.Topology == nil {
		member.Topology = []map[string]string{}
	}
	for a, m := range Cfg.Network {
		if a == addr {
			continue
		}
		if !hasPing(member.Ping, a) {
			member.Ping = append(member.Ping, a)
		}
		if !hasTopo(member.Topology, a) {
			member.Topology = append(member.Topology, newTopoEntry(a, m.Name))
		}
		if m.Pingmesh {
			changed := false
			if !hasPing(m.Ping, addr) {
				m.Ping = append(m.Ping, addr)
				changed = true
			}
			if !hasTopo(m.Topology, addr) {
				m.Topology = append(m.Topology, newTopoEntry(addr, displayName))
				changed = true
			}
			if changed {
				Cfg.Network[a] = m
			}
		}
	}
	Cfg.Network[addr] = member
	SelfCfg = Cfg.Network[Cfg.Addr]
}
