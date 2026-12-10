package main

import (
	"flag"
	"fmt"
	"log"
	"os"
	"path/filepath"
	"sync"
	"time"

	"github.com/jakecoffman/cron"
	"github.com/zenlenet/pingmesh/src/funcs"
	"github.com/zenlenet/pingmesh/src/g"
	"github.com/zenlenet/pingmesh/src/http"
	"github.com/zenlenet/pingmesh/src/tsdb"
)

// 版本信息(BuildTime / GitCommit 由 -ldflags 注入, 见 deploy/install.sh 与 Dockerfile)
var (
	Version   = "2.0.0"
	BuildTime = "unknown"
	GitCommit = "dev"
)

func main() {
	version := flag.Bool("v", false, "show version")
	port := flag.Int("p", 0, "http port (override config)")
	listen := flag.String("l", "", "listen address, e.g. 127.0.0.1:8899 (override config)")
	workdir := flag.String("w", "", "work directory (default: binary directory)")
	join := flag.String("join", "", "join a master node, e.g. http://10.0.0.1:8899")
	// 令牌优先从环境变量读(systemd EnvironmentFile, 0600), 避免出现在进程命令行和全员可读的 unit 文件里
	token := flag.String("token", os.Getenv("PINGMESH_JOIN_TOKEN"), "join token (master's config password); defaults to $PINGMESH_JOIN_TOKEN")
	name := flag.String("name", "", "node name used when joining")
	addr := flag.String("addr", "", "node ip used when joining (auto-detect if empty)")
	group := flag.String("group", "", "node group used when joining (optional)")
	masters := flag.String("masters", "", "comma-separated standby master endpoints for failover, e.g. 10.0.0.2:8899")
	webui := flag.Bool("webui", false, "force-enable web UI on agent nodes (agents disable it by default; master always on)")
	flag.Parse()
	if *version {
		fmt.Printf("ZENLENET PingMesh %s (commit %s, built %s)\n", Version, GitCommit, BuildTime)
		os.Exit(0)
	}
	g.FlagWorkDir = *workdir
	g.FlagPort = *port
	g.FlagListen = *listen
	g.FlagWebUI = *webui
	g.BuildCommit = GitCommit
	g.BuildTime = BuildTime
	g.ParseConfig(Version)
	g.InitTimezone()
	if _, err := tsdb.InitDefault(filepath.Join(g.Root, "db", "tsdb")); err != nil {
		log.Println("[warn] init tsdb failed, continuing with sqlite only:", err)
	}
	// 首次安装的主节点: 用 -name/-addr 初始化节点身份(仅首次, 不覆盖后续在页面改名)
	if g.FreshInstall && *join == "" {
		if *name != "" {
			g.Cfg.Name = *name
		}
		if *addr != "" {
			g.Cfg.Addr = *addr
			g.SelfCfg = g.Cfg.Network[g.Cfg.Addr]
		}
		if *name != "" || *addr != "" {
			g.SaveConfig()
		}
	}
	// 已有备选列表(来自主节点同步或上次保存)时不再用 -masters 覆盖
	g.ApplyStandbyMasters(*masters)
	if *join != "" {
		if err := funcs.JoinMaster(*join, *token, *name, *addr, *group); err != nil {
			log.Fatalln("[Fault]join master fail:", err)
		}
	}
	safeGo("clearArchive", funcs.ClearArchive)
	funcs.StartDbMaintenance()
	sched := &scheduler{}
	sched.start()
	go sched.watchClock()
	funcs.StartQuorumElection()
	http.StartHttp()
}

// scheduler 跑周期任务。jakecoffman/cron 用墙上时间算出下一次触发点再 time.After 等待。
// NTP 把时钟往回拨几个小时后，下一次触发点仍停在拨钟前的时刻，探测、告警和配置同步会一直停到时钟追上。
type scheduler struct {
	mu sync.Mutex
	c  *cron.Cron
}

// safeGo 在独立协程里执行后台任务并捕获 panic, 避免单次任务 panic 使整个探测/告警进程退出。
func safeGo(name string, f func()) {
	go func() {
		defer func() {
			if r := recover(); r != nil {
				log.Printf("[panic] background task %s recovered: %v", name, r)
			}
		}()
		f()
	}()
}

func (s *scheduler) start() {
	c := cron.New()
	c.AddFunc("*/10 * * * * *", func() {
		safeGo("ping", funcs.Ping)
		safeGo("masterAlertSweep", func() {
			time.Sleep(3 * time.Second)
			funcs.MasterAlertSweep()
		})
	}, "ping")
	c.AddFunc("*/60 * * * * *", func() {
		safeGo("mapping", funcs.Mapping)
		// ClusterActive() 已含 cloud 判定且在 CfgLock 下读取, 替代原先无锁直接读 Cfg.Mode 的竞争
		if g.ClusterActive() {
			safeGo("clusterSync", funcs.ClusterSync)
		}
	}, "mapping")
	c.AddFunc("0 */5 * * * *", func() {
		if st := tsdb.Default(); st != nil {
			safeGo("tsdbFlush", func() { _ = st.Flush() })
		}
	}, "tsdbFlush")
	c.AddFunc("0 0 * * * *", func() {
		safeGo("clearArchive", funcs.ClearArchive)
	}, "mtc")
	c.Start()
	s.mu.Lock()
	s.c = c
	s.mu.Unlock()
}

func (s *scheduler) restart() {
	s.mu.Lock()
	old := s.c
	s.mu.Unlock()
	if old != nil {
		old.Stop()
	}
	s.start()
}

func (s *scheduler) watchClock() {
	prevWall := time.Now().Round(0)
	prevMono := time.Now()
	ticker := time.NewTicker(2 * time.Second)
	defer ticker.Stop()
	for now := range ticker.C {
		nowWall := now.Round(0)
		if stepped, delta := clockStepped(prevWall, nowWall, now.Sub(prevMono)); stepped {
			dir := "backward"
			abs := -delta
			if delta > 0 {
				dir = "forward"
				abs = delta
			}
			log.Printf("[clock] wall clock stepped %s by %s, restarting scheduler", dir, abs.Round(time.Second))
			s.restart()
		}
		prevWall = time.Now().Round(0)
		prevMono = time.Now()
	}
}

// clockStepped 报告墙上时间相对单调时钟是否发生大幅跳变：
// 回拨超过 2 秒（防止 cron 卡死不触发）或前跳超过 30 秒（防止 VM 校时异常触发数小时积压任务风暴）。
func clockStepped(prevWall, nowWall time.Time, monoElapsed time.Duration) (bool, time.Duration) {
	if monoElapsed <= 0 {
		return false, 0
	}
	delta := nowWall.Sub(prevWall) - monoElapsed
	if delta < -2*time.Second || delta > 30*time.Second {
		return true, delta
	}
	return false, delta
}

// clockSteppedBack 报告墙上时间相对单调时钟是否往回跳了超过 2 秒。
func clockSteppedBack(prevWall, nowWall time.Time, monoElapsed time.Duration) bool {
	if monoElapsed <= 0 {
		return false
	}
	return monoElapsed-nowWall.Sub(prevWall) > 2*time.Second
}
