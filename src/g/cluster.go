package g

import (
	"sort"
	"strconv"
	"strings"
	"sync/atomic"
	"time"
)

// 集群容灾(去中心化多主)模型
// ------------------------------------------------------------------
// 设计目标: 主节点宕机后配置不丢、集群可继续读写、并自动收敛。
//
//   - 配置在每个节点本地持久化(原有 cloud 同步即已实现完整副本),
//     因此任意单点(含主节点)宕机都不会丢失配置。
//   - 每条配置带一个单调递增的"纪元"(Epoch)+ 时间戳, 任何权威写入
//     (管理员保存 / 节点加入 / 模式切换)都会自增纪元。
//   - 每个节点周期性探测其余"主候选"节点, 采用 LWW(最后写入胜出):
//     纪元更高者胜出, 纪元相同则时间戳更晚者胜出。节点据此采纳最新配置,
//     无论该改动在哪个节点发起, 都会在全网收敛。
//   - "代理主节点"(Acting Master) = 候选列表中优先级最高且当前可达者,
//     仅用于界面展示与运维指引(提示在哪个节点改配置), 不限制写入,
//     避免主挂时把人锁在门外。
//
// 开启 MasterAuto 后, 所有具备探测能力的 mesh 节点都是主候选, 主挂时
// 下一优先级节点自动成为代理主节点, 真正做到无人值守容灾。

var actingMaster int32 // 1 = 本节点当前为代理主节点(优先级最高且可达)

// SetActingMaster 设置本节点是否为代理主节点(运行期状态, 不持久化)
func SetActingMaster(v bool) {
	if v {
		atomic.StoreInt32(&actingMaster, 1)
	} else {
		atomic.StoreInt32(&actingMaster, 0)
	}
}

// IsActingMaster 本节点当前是否为代理主节点
func IsActingMaster() bool { return atomic.LoadInt32(&actingMaster) == 1 }

// CfgVersion 配置版本(纪元 + 时间戳 + 修改节点), 用于 LWW 比较
type CfgVersion struct {
	Epoch int64
	Time  string
	By    string
}

// Fresher 报告 a 是否严格比 b 更新: 纪元优先, 其次修改时间, 最后修改节点地址。
// 三级比较构成全序, 两个节点同一秒保存同一纪元时也能决出唯一胜者, 集群不会长期分裂。
func Fresher(a, b CfgVersion) bool {
	if a.Epoch != b.Epoch {
		return a.Epoch > b.Epoch
	}
	if a.Time != b.Time {
		return a.Time > b.Time
	}
	return a.By > b.By
}

func localVersionLocked() CfgVersion {
	if Cfg.Mode == nil {
		return CfgVersion{}
	}
	e, _ := strconv.ParseInt(Cfg.Mode["Epoch"], 10, 64)
	return CfgVersion{Epoch: e, Time: Cfg.Mode["EpochTime"], By: Cfg.Mode["EpochBy"]}
}

// LocalVersion 当前本地配置版本
func LocalVersion() CfgVersion {
	CfgLock.RLock()
	v := localVersionLocked()
	CfgLock.RUnlock()
	return v
}

// GetEpoch 读取当前配置纪元(权威配置版本号)
func GetEpoch() int64 {
	return LocalVersion().Epoch
}

// BumpEpochInPlace 在给定配置上自增纪元并记录时间(权威写入时调用, 调用方需已持有 CfgLock.Lock)。
// 取 max(本地纪元, 传入纪元) + 1, 避免并发或回环导致纪元倒退。
func BumpEpochInPlace(c *Config) {
	if c.Mode == nil {
		c.Mode = map[string]string{}
	}
	cur := localVersionLocked().Epoch
	sub, _ := strconv.ParseInt(c.Mode["Epoch"], 10, 64)
	next := cur
	if sub > next {
		next = sub
	}
	next++
	// 祖先记录取本节点当前版本的谱系(而不是提交上来的副本), 并带上当前版本本身
	hist := epochHist(Cfg.Mode)
	if Cfg.Mode != nil && Cfg.Mode["Epoch"] != "" {
		hist = strings.Split(appendHist(hist, VersionID(Cfg.Mode)), ",")
	}
	c.Mode["Epoch"] = strconv.FormatInt(next, 10)
	c.Mode["EpochTime"] = time.Now().Format("2006-01-02 15:04:05")
	c.Mode["EpochBy"] = selfEndpointLocked()
	c.Mode["EpochHist"] = appendHist(hist, VersionID(c.Mode))
}

// BumpEpoch 对全局配置自增纪元(调用方在 SaveConfig 前调用)
func BumpEpoch() {
	CfgLock.Lock()
	BumpEpochInPlace(&Cfg)
	CfgLock.Unlock()
}

func selfEndpointLocked() string {
	return Cfg.Addr + ":" + strconv.Itoa(Cfg.Port)
}

// SelfEndpoint 本节点对外 host:port
func SelfEndpoint() string {
	CfgLock.RLock()
	ep := selfEndpointLocked()
	CfgLock.RUnlock()
	return ep
}

// MasterEndpoint 集群主节点(权威写入节点)的 host:port; 为空表示尚未确立
func MasterEndpoint() string {
	CfgLock.RLock()
	defer CfgLock.RUnlock()
	if Cfg.Mode == nil {
		return ""
	}
	return Cfg.Mode["Master"]
}

// MasterAutoEnabled 是否开启自动容灾(全节点皆为主候选)
func MasterAutoEnabled() bool {
	CfgLock.RLock()
	defer CfgLock.RUnlock()
	return Cfg.Mode != nil && Cfg.Mode["MasterAuto"] == "true"
}

// IsSelfEndpoint 判断 host:port 是否指向本节点(仅比较主机部分)
func IsSelfEndpoint(ep string) bool {
	ep = strings.TrimSpace(ep)
	if ep == "" {
		return false
	}
	host := ep
	if i := strings.LastIndex(ep, ":"); i >= 0 {
		host = ep[:i]
	}
	CfgLock.RLock()
	addr := Cfg.Addr
	CfgLock.RUnlock()
	return host == addr
}

// WebUIEnabled 本节点是否开放 Web 管理页面:
//   - 主节点/独立节点始终开放
//   - Agent(cloud 模式)默认关闭, 启动参数 -webui 可强制开启
//   - 容灾接管期间(本节点成为代理主节点)自动开放, 否则主挂时无处可登录
func WebUIEnabled() bool {
	if FlagWebUI {
		return true
	}
	CfgLock.RLock()
	isCloud := Cfg.Mode != nil && Cfg.Mode["Type"] == "cloud"
	CfgLock.RUnlock()
	if !isCloud {
		return true
	}
	return IsActingMaster()
}

// ClusterActive 是否已组建集群(需要参与容灾同步与选举)
func ClusterActive() bool {
	CfgLock.RLock()
	defer CfgLock.RUnlock()
	if Cfg.Mode == nil {
		return false
	}
	return Cfg.Mode["Type"] == "cloud" ||
		strings.TrimSpace(Cfg.Mode["Master"]) != "" ||
		strings.TrimSpace(Cfg.Mode["Standbys"]) != ""
}

// SetStandbyMasters 由命令行 -masters 设置备选主节点(逗号分隔), 并持久化
func SetStandbyMasters(list string) {
	CfgLock.Lock()
	if Cfg.Mode == nil {
		Cfg.Mode = map[string]string{}
	}
	Cfg.Mode["Standbys"] = strings.TrimSpace(list)
	CfgLock.Unlock()
	SaveConfig()
}

// ApplyStandbyMasters 仅在本机还没有备选列表时采纳 -masters。
// 备选名单以主节点页面保存的配置为准, 经集群同步下发。每次重启都用启动参数覆盖,
// 会把页面上的修改打回去, 主节点和 Agent 的备选列表就会长期不一致。
// 返回 true 表示本次写入了启动参数。
func ApplyStandbyMasters(list string) bool {
	list = strings.TrimSpace(list)
	if list == "" {
		return false
	}
	if Cfg.Mode != nil && strings.TrimSpace(Cfg.Mode["Standbys"]) != "" {
		return false
	}
	SetStandbyMasters(list)
	return true
}

// MasterList 返回有序的主候选列表(host:port), 优先级从高到低:
//  1. 显式主节点 Mode["Master"]
//  2. 手动指定的备选主节点 Mode["Standbys"](逗号分隔)
//  3. 开启 MasterAuto 时, 其余具备探测能力的 mesh 节点按地址排序补入
func MasterList() []string {
	CfgLock.RLock()
	defer CfgLock.RUnlock()
	out := []string{}
	seen := map[string]bool{}
	add := func(ep string) {
		ep = strings.TrimSpace(ep)
		if ep == "" || seen[ep] {
			return
		}
		seen[ep] = true
		out = append(out, ep)
	}
	if Cfg.Mode != nil {
		add(Cfg.Mode["Master"])
		for _, s := range strings.Split(Cfg.Mode["Standbys"], ",") {
			add(s)
		}
	}
	if Cfg.Mode != nil && Cfg.Mode["MasterAuto"] == "true" {
		addrs := []string{}
		for addr, m := range Cfg.Network {
			if m.Pingmesh {
				addrs = append(addrs, addr)
			}
		}
		sort.Strings(addrs)
		portStr := strconv.Itoa(Cfg.Port)
		for _, addr := range addrs {
			add(addr + ":" + portStr)
		}
	}
	return out
}
