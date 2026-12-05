package funcs

import (
	"sort"
	"strconv"
	"strings"

	"github.com/zenlenet/pingmesh/src/g"
)

// pendingNotify 一轮巡检里待发出的单条通知。凑够一批再决定是逐条发还是合成一条。
type pendingNotify struct {
	log    g.AlertLog
	rule   map[string]string
	kind   string
	extras [][2]string
}

// digestLink 参与归并判断的一条有向链路。
type digestLink struct {
	FromIP   string
	FromName string
	ToIP     string
	ToName   string
	Detail   string
}

// meshCell 矩阵里的一条有向探测。OK 为 false 表示这条当前超阈值。
type meshCell struct {
	FromIP, FromName, ToIP, ToName string
	OK                             bool
	Delay, Loss                    float64
	Detail                         string
}

// digestView 用整张矩阵对照后得到的故障点。
type digestView struct {
	Headline  string
	Judgment  string
	Lines     []string
	Suspects  []MatrixSuspect
	RootNodes []string
}

func endKey(ip, name string) string {
	if ip != "" {
		return "ip:" + ip
	}
	return "name:" + name
}

func endLabel(ip, name string) string {
	if name != "" {
		return name
	}
	return ip
}

// localizeMatrix 用全矩阵把故障收到两个点，或收到一个节点。
// 某个点到其余方向都正常、只有和对端异常，故障就在这两个点之间。
// 某个点到多数对端都异常，故障就在这个点，而不是随便划两侧。
func localizeMatrix(cells []meshCell) digestView {
	return localizeFocus(cells, nil)
}

// localizeFocus 只对 focus 里的异常格定位（同一事件的链路），对照时仍按整张矩阵的真实状态计数。
// 内部委托给 DiagnoseMatrix（全矩阵交叉反证 + 迭代集合覆盖），精准定位单点双向/出向/入向、多点并发或孤立链路。
func localizeFocus(cells []meshCell, focus map[string]bool) digestView {
	inFocus := func(c meshCell) bool {
		return !c.OK && (focus == nil || focus[c.FromIP+"|"+c.ToIP])
	}
	diag := DiagnoseMatrix(cells, focus)
	if diag.BadCells == 0 {
		return digestView{Headline: "无异常点对", Judgment: "矩阵内没有超阈值的方向。"}
	}
	return digestView{
		Headline:  diag.Headline,
		Judgment:  diag.Summary,
		Lines:     badLinesForDiagnosis(cells, diag, inFocus),
		Suspects:  diag.Suspects,
		RootNodes: diag.RootNodes,
	}
}

func rowColText(cells []meshCell, self, except, label string) string {
	rowOK, rowBad, colOK, colBad := 0, 0, 0, 0
	for _, c := range cells {
		a, b := endKey(c.FromIP, c.FromName), endKey(c.ToIP, c.ToName)
		if a == self && b != except {
			if c.OK {
				rowOK++
			} else {
				rowBad++
			}
		}
		if b == self && a != except {
			if c.OK {
				colOK++
			} else {
				colBad++
			}
		}
	}
	return "行 " + label + " " + countText(rowOK, rowBad) + "；列 " + label + " " + countText(colOK, colBad)
}

func countText(ok, bad int) string {
	return strconv.Itoa(ok) + " 正常 / " + strconv.Itoa(bad) + " 异常"
}

func restBad(cells []meshCell, self, other string) int {
	bad, _ := restCount(cells, self, other)
	return bad
}

func restCount(cells []meshCell, self, other string) (bad, ok int) {
	for _, c := range cells {
		a, b := endKey(c.FromIP, c.FromName), endKey(c.ToIP, c.ToName)
		if a != self && b != self {
			continue
		}
		otherEnd := b
		if b == self {
			otherEnd = a
		}
		if otherEnd == other {
			continue
		}
		if c.OK {
			ok++
		} else {
			bad++
		}
	}
	return bad, ok
}

func pairDirectionLines(cells []meshCell, a, b string) []string {
	var lines []string
	for _, c := range cells {
		ak, bk := endKey(c.FromIP, c.FromName), endKey(c.ToIP, c.ToName)
		if !((ak == a && bk == b) || (ak == b && bk == a)) {
			continue
		}
		lines = append(lines, cellLine(c))
	}
	sort.Strings(lines)
	return lines
}

func badLinesTouching(cells []meshCell, key string, inFocus func(meshCell) bool) []string {
	var lines []string
	for _, c := range cells {
		if !inFocus(c) {
			continue
		}
		if endKey(c.FromIP, c.FromName) != key && endKey(c.ToIP, c.ToName) != key {
			continue
		}
		lines = append(lines, cellLine(c))
	}
	sort.Strings(lines)
	const maxLines = 8
	if len(lines) > maxLines {
		extra := len(lines) - maxLines
		lines = append(lines[:maxLines], "其余 "+strconv.Itoa(extra)+" 条见告警记录")
	}
	return lines
}

func cellLine(c meshCell) string {
	line := endLabel(c.FromIP, c.FromName) + " → " + endLabel(c.ToIP, c.ToName)
	if c.OK {
		return line + "  正常  延迟 " + formatMetric(c.Delay) + "ms  丢包 " + formatMetric(c.Loss) + "%"
	}
	if strings.TrimSpace(c.Detail) != "" {
		return line + "  " + c.Detail
	}
	return line + "  异常  延迟 " + formatMetric(c.Delay) + "ms  丢包 " + formatMetric(c.Loss) + "%"
}

// localizeLinks 没有全矩阵时，只根据这批异常链路本身找点对，供测试和兜底。
func localizeLinks(links []digestLink) digestView {
	cells := make([]meshCell, 0, len(links))
	for _, l := range links {
		cells = append(cells, meshCell{
			FromIP: l.FromIP, FromName: l.FromName, ToIP: l.ToIP, ToName: l.ToName,
			Detail: l.Detail,
		})
	}
	return localizeMatrix(cells)
}
