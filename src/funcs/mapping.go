package funcs

import (
	"encoding/json"
	"fmt"
	"github.com/cihub/seelog"
	"github.com/zenlenet/pingmesh/src/g"
	"github.com/zenlenet/pingmesh/src/nettools"
	"math"
	_ "modernc.org/sqlite"
	"net"
	"strconv"
	"sync"
	"time"
)

var (
	MapLock   = new(sync.Mutex)
	MapStatus map[string][]g.MapVal
)

func Mapping() {
	// 全国延迟功能可在配置中关闭
	if g.GetBaseInt("Chinamap") == 0 {
		return
	}
	g.CfgLock.RLock()
	cm := make(map[string]map[string][]string, len(g.Cfg.Chinamap))
	for tel, provs := range g.Cfg.Chinamap {
		pm := make(map[string][]string, len(provs))
		for prov, ips := range provs {
			cp := make([]string, len(ips))
			copy(cp, ips)
			pm[prov] = cp
		}
		cm[tel] = pm
	}
	g.CfgLock.RUnlock()

	var wg sync.WaitGroup
	MapLock.Lock()
	MapStatus = map[string][]g.MapVal{}
	MapLock.Unlock()
	sem := make(chan struct{}, 24)
	for tel, provDetail := range cm {
		for prov, ips := range provDetail {
			if len(ips) > 0 {
				wg.Add(1)
				sem <- struct{}{}
				go func(t, p string, list []string) {
					defer func() { <-sem }()
					MappingTask(t, p, list, &wg)
				}(tel, prov, ips)
			}
		}
	}
	wg.Wait()
	MapPingStorage()
}

// ping main function
func MappingTask(tel string, prov string, ips []string, wg *sync.WaitGroup) {
	seelog.Debug("Start MappingTask " + tel + " " + prov + "..")
	statMap := []g.PingSt{}
	for _, ip := range ips {
		seelog.Debug("[func:StartChinaMapPing]", ip)
		ipaddr, err := net.ResolveIPAddr("ip", ip)
		if err == nil {
			for i := 0; i < 3; i++ {
				stat := g.PingSt{}
				stat.MinDelay = -1
				lost := 0
				delay, err := nettools.RunPing(ipaddr, 3*time.Second, 64, i)
				if err == nil {
					stat.AvgDelay = stat.AvgDelay + delay
					if stat.MaxDelay < delay {
						stat.MaxDelay = delay
					}
					if stat.MinDelay == -1 || stat.MinDelay > delay {
						stat.MinDelay = delay
					}
					stat.RevcPk = stat.RevcPk + 1
					seelog.Debug("[func:StartChinaMapPing IcmpPing] ID:", i, " IP:", ip)
				} else {
					seelog.Debug("[func:StartChinaMapPing IcmpPing] ID:", i, " IP:", ip, " | ", err)
					lost++
				}
				stat.SendPk = stat.SendPk + 1
				stat.LossPk = lossPercent(lost, stat.SendPk)
				if stat.RevcPk > 0 {
					stat.AvgDelay = stat.AvgDelay / float64(stat.RevcPk)
				} else {
					stat.AvgDelay = 2000
				}
				statMap = append(statMap, stat)
			}
		} else {
			stat := g.PingSt{}
			stat.AvgDelay = 2000.00
			stat.MinDelay = 2000.00
			stat.MaxDelay = 2000.00
			stat.SendPk = 0
			stat.RevcPk = 0
			stat.LossPk = 100
			statMap = append(statMap, stat)
		}
	}
	fStatDetail := g.PingSt{}
	fT := 0
	effCnt := 0
	for _, stat := range statMap {
		// 跳过全丢样本(单包探测失败时 LossPk=100), 最多跳过约 1/4
		if len(statMap) > 1 && fT < int(math.Ceil(float64(len(statMap)))/4) {
			if stat.LossPk >= 100 {
				fT = fT + 1
				continue
			}
		}
		fStatDetail.MaxDelay = fStatDetail.MaxDelay + stat.MaxDelay
		fStatDetail.MinDelay = fStatDetail.MinDelay + stat.MinDelay
		fStatDetail.AvgDelay = fStatDetail.AvgDelay + stat.AvgDelay
		fStatDetail.SendPk = fStatDetail.SendPk + stat.SendPk
		fStatDetail.RevcPk = fStatDetail.RevcPk + stat.RevcPk
		fStatDetail.LossPk = float64(fStatDetail.SendPk - fStatDetail.RevcPk)
		effCnt = effCnt + 1
	}
	gMapVal := g.MapVal{}
	gMapVal.Name = tel
	value := 0.0
	if effCnt > 0 { // 防止 0 样本时出现 0/0 = NaN 写进 JSON
		value, _ = strconv.ParseFloat(fmt.Sprintf("%.2f", fStatDetail.AvgDelay/float64(effCnt)), 64)
	}
	gMapVal.Value = value
	MapLock.Lock()
	MapStatus[prov] = append(MapStatus[prov], gMapVal)
	MapLock.Unlock()
	wg.Done()
	seelog.Debug("Finish MappingTask " + tel + " " + prov + "..")
}

func MapPingStorage() {
	seelog.Debug("Start MapPingStorage...")
	MapLock.Lock()
	jdata, err := json.Marshal(MapStatus)
	MapLock.Unlock()
	if err != nil {
		seelog.Error("[func:StartPing] Json Error ", err)
		return
	}
	g.DLock.Lock()
	_, err = g.Db.Exec("REPLACE INTO mappinglog (logtime, mapjson) values(?,?)", time.Now().Format("2006-01-02 15:04"), string(jdata))
	if err != nil {
		seelog.Error("[func:MapPingStorage] Sql Error ", err)
	}
	g.DLock.Unlock()
	seelog.Debug("Finish MapPingStorage...")
}
