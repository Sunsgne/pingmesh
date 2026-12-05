package funcs

import (
	"bytes"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"html"
	"io"
	"net/url"
	"strconv"
	"strings"
	"time"

	"github.com/cihub/seelog"
	"github.com/zenlenet/pingmesh/src/g"
	"github.com/zenlenet/pingmesh/src/nettools"
)

// ChannelTypes 支持的告警通道类型
var ChannelTypes = map[string]bool{
	"webhook":  true,
	"dingtalk": true,
	"wecom":    true,
	"feishu":   true,
	"telegram": true,
	"slack":    true,
	"discord":  true,
}

// alertMsg 结构化告警内容, 各通道按自身格式渲染
type alertMsg struct {
	Kind      string // alert | recovery | reminder | mute_expired | test
	Severity  string // critical | warning (空值向后兼容按 critical 对待)
	Recovered bool
	Title     string
	Link      string      // A → B
	Fields    [][2]string // {标签, 值}
	Plain     string      // 纯文本回退
}

// recentStat 查询目标最近N分钟的实测均值(用于告警附带实际指标)
func recentStat(target string, mins int) (avg float64, loss float64, jitter float64, ok bool) {
	since := time.Unix(time.Now().Unix()-int64(mins)*60, 0).Format("2006-01-02 15:04")
	row := g.Db.QueryRow("select ifnull(avg(case when losspk < 100 then avgdelay end),0), ifnull(avg(losspk),0), ifnull(avg(ifnull(jitter,0)),0), count(1) from pinglog where target = ? and logtime >= ?", target, since)
	var cnt int
	err := row.Scan(&avg, &loss, &jitter, &cnt)
	return avg, loss, jitter, err == nil && cnt > 0
}

func hasExtra(extras [][2]string, label string) bool {
	for _, e := range extras {
		if e[0] == label {
			return true
		}
	}
	return false
}

func buildAlertMsg(l g.AlertLog, rule map[string]string, kind string, extras [][2]string) alertMsg {
	if kind == "" {
		kind = "alert"
	}
	recovered := kind == "recovery"
	m := alertMsg{Kind: kind, Recovered: recovered}
	m.Link = l.Fromname + " → " + l.Targetname
	switch kind {
	case "recovery":
		m.Title = "✅ 网络质量已恢复"
	case "reminder":
		m.Title = "⏰ 故障持续提醒"
	case "mute_expired":
		m.Title = "🔔 屏蔽到期, 目标仍异常"
	default:
		m.Title = "🔴 网络质量告警"
	}
	m.Fields = append(m.Fields, extras...)
	m.Fields = append(m.Fields, [2]string{"链路", m.Link})
	m.Fields = append(m.Fields, [2]string{"源节点", l.Fromname + " (" + l.Fromip + ")"})
	m.Fields = append(m.Fields, [2]string{"目标", l.Targetname + " (" + l.Targetip + ")"})
	if l.AlertType != "" && !hasExtra(extras, "告警类型") {
		m.Fields = append(m.Fields, [2]string{"告警类型", AlertTypeLabel(l.AlertType)})
	}
	if l.Tag != "" && !hasExtra(extras, "故障 Tag") {
		m.Fields = append(m.Fields, [2]string{"故障 Tag", l.Tag})
	}
	if l.Reason != "" && !hasExtra(extras, "触发原因") && !recovered {
		m.Fields = append(m.Fields, [2]string{"触发原因", l.Reason})
	}
	if avg, loss, jitter, ok := recentStat(l.Targetip, 15); ok && (l.Fromip == "" || l.Fromip == g.Cfg.Addr) {
		m.Fields = append(m.Fields, [2]string{"近15分钟实测", fmt.Sprintf("平均延迟 %.1f ms / 丢包 %.0f%% / 抖动 %.1f ms", avg, loss, jitter)})
	}
	if rule != nil && !recovered {
		ruleTxt := "延迟 > " + rule["Thdavgdelay"] + "ms 或 丢包 > " + rule["Thdloss"] + "%"
		if rule["Thdjitter"] != "" {
			ruleTxt += " 或 抖动 > " + rule["Thdjitter"] + "ms"
		}
		m.Fields = append(m.Fields, [2]string{"触发规则", ruleTxt})
	}
	m.Fields = append(m.Fields, [2]string{"时间", l.Logtime})
	m.Fields = append(m.Fields, [2]string{"平台", "ZENLENET PingMesh"})

	var b strings.Builder
	b.WriteString(m.Title + " " + m.Link + "\n")
	for _, f := range m.Fields {
		b.WriteString(f[0] + ": " + f[1] + "\n")
	}
	m.Plain = strings.TrimRight(b.String(), "\n")
	return m
}

// NotifyAll 通过所有已启用通道发送告警/恢复/提醒类通知
// kind: alert | recovery | reminder | mute_expired
func NotifyAll(l g.AlertLog, rule map[string]string, kind string, extras [][2]string) {
	dispatchAlert(buildAlertMsg(l, rule, kind, extras), l, kind)
}

// NotifyBuilt 发送已经排好版的通知。汇总告警走这里，不再拆成单条。
func NotifyBuilt(m alertMsg) {
	dispatchAlert(m, g.AlertLog{}, m.Kind)
}

// recoverNotify 捕获通知发送协程里的 panic, 避免第三方通道/邮件异常使整个进程退出。
func recoverNotify(what string) {
	if r := recover(); r != nil {
		seelog.Error("[func:dispatchAlert] ", what, " panic recovered: ", r)
	}
}

func dispatchAlert(m alertMsg, l g.AlertLog, kind string) {
	// 告警总开关关闭时全局暂停对外通知(事件仍照常检测落库, 单通道配置保持不变)
	if !g.AlertEnabled() {
		seelog.Infof("[func:dispatchAlert] global alert switch is OFF, suppressed %s: %s %s", kind, m.Title, m.Link)
		return
	}
	// 并发派发前先在 CfgLock 下快照所需配置, 避免与配置热加载(替换 Cfg)并发读 map/slice 竞争
	g.CfgLock.RLock()
	alert := make(map[string]string, len(g.Cfg.Alert))
	for k, v := range g.Cfg.Alert {
		alert[k] = v
	}
	channels := make([]g.AlertChannel, len(g.Cfg.Channels))
	copy(channels, g.Cfg.Channels)
	g.CfgLock.RUnlock()

	// 邮件
	if alert["SendEmailAccount"] != "" && alert["SendEmailPassword"] != "" &&
		alert["EmailHost"] != "" && alert["RevcEmailList"] != "" {
		go func() {
			defer recoverNotify("mail")
			title := m.Title + " " + m.Link + " - ZENLENET PingMesh"
			if err := SendMail(alert["SendEmailUser"], alert["SendEmailAccount"], alert["SendEmailPassword"],
				alert["EmailHost"], alert["RevcEmailList"], title, htmlMail(m, l)); err != nil {
				seelog.Error("[func:NotifyAll] send mail error ", err)
			}
		}()
	}
	// 其他通道
	payload := map[string]interface{}{
		"event":      kind,
		"title":      m.Title + " " + m.Link,
		"content":    m.Plain,
		"fromname":   l.Fromname,
		"fromip":     l.Fromip,
		"targetname": l.Targetname,
		"targetip":   l.Targetip,
		"time":       l.Logtime,
	}
	for _, f := range m.Fields {
		if f[0] == "近15分钟实测" {
			payload["metrics"] = f[1]
		}
		if f[0] == "触发规则" {
			payload["rule"] = f[1]
		}
		if f[0] == "判断" {
			payload["where"] = f[1]
		}
	}
	for _, ch := range channels {
		if !ch.Enabled {
			continue
		}
		c := ch
		go func() {
			defer recoverNotify("channel:" + c.Type)
			if body, err := sendRich(c, m, payload); err != nil {
				seelog.Error("[func:NotifyAll] channel ", c.Type, "(", c.Name, ") error: ", err, " resp: ", body)
			} else {
				seelog.Info("[func:NotifyAll] channel ", c.Type, "(", c.Name, ") sent")
			}
		}()
	}
}

/* ---------- 各通道富文本渲染 ---------- */

func mdFields(m alertMsg, bullet string) string {
	var b strings.Builder
	for _, f := range m.Fields {
		b.WriteString(bullet + "**" + f[0] + "**: " + f[1] + "\n")
	}
	return b.String()
}

// sendRich 按通道原生格式发送结构化告警
func sendRich(ch g.AlertChannel, m alertMsg, payload map[string]interface{}) (string, error) {
	p := ch.Params
	if p == nil {
		p = map[string]string{}
	}
	switch ch.Type {
	case "dingtalk":
		if p["Url"] == "" {
			return "", errors.New("钉钉机器人 Url 不能为空")
		}
		u := dingtalkSign(p["Url"], p["Secret"])
		md := "### " + m.Title + "\n\n#### " + m.Link + "\n\n" + mdFields(m, "- ")
		body, err := postJson(u, map[string]interface{}{
			"msgtype":  "markdown",
			"markdown": map[string]string{"title": m.Title + " " + m.Link, "text": md},
		})
		return body, checkErrcode(body, err)
	case "wecom":
		if p["Url"] == "" {
			return "", errors.New("企业微信机器人 Url 不能为空")
		}
		// 纯文本没有颜色。markdown 只给文字上色，不用 > 引用条。
		// 重要告警再发一条 text，用 mentioned_list=@all 真正提醒全群。
		var last string
		for _, msg := range wecomMessages(m) {
			body, err := postJson(p["Url"], msg)
			if err = checkErrcode(body, err); err != nil {
				return body, err
			}
			last = body
		}
		return last, nil
	case "feishu":
		if p["Url"] == "" {
			return "", errors.New("飞书机器人 Url 不能为空")
		}
		// 富文本 post 消息
		lines := [][]map[string]interface{}{}
		for _, f := range m.Fields {
			lines = append(lines, []map[string]interface{}{
				{"tag": "text", "text": f[0] + ": ", "style": []string{"bold"}},
				{"tag": "text", "text": f[1]},
			})
		}
		msg := map[string]interface{}{
			"msg_type": "post",
			"content": map[string]interface{}{
				"post": map[string]interface{}{
					"zh_cn": map[string]interface{}{
						"title":   m.Title + " " + m.Link,
						"content": lines,
					},
				},
			},
		}
		if p["Secret"] != "" {
			ts := strconv.FormatInt(time.Now().Unix(), 10)
			msg["timestamp"] = ts
			msg["sign"] = hmacSha256Base64(ts+"\n"+p["Secret"], "")
		}
		body, err := postJson(p["Url"], msg)
		return body, checkFeishu(body, err)
	case "telegram":
		if p["Token"] == "" || p["ChatId"] == "" {
			return "", errors.New("Telegram Token 与 ChatId 不能为空")
		}
		var b strings.Builder
		b.WriteString("<b>" + m.Title + " " + m.Link + "</b>\n")
		for _, f := range m.Fields {
			b.WriteString("<b>" + f[0] + "</b>: " + f[1] + "\n")
		}
		body, err := postJson("https://api.telegram.org/bot"+p["Token"]+"/sendMessage", map[string]interface{}{
			"chat_id":    p["ChatId"],
			"text":       b.String(),
			"parse_mode": "HTML",
		})
		return body, err
	case "slack":
		if p["Url"] == "" {
			return "", errors.New("Slack Webhook Url 不能为空")
		}
		var b strings.Builder
		b.WriteString("*" + m.Title + " " + m.Link + "*\n")
		for _, f := range m.Fields {
			b.WriteString("• *" + f[0] + "*: " + f[1] + "\n")
		}
		return postJson(p["Url"], map[string]interface{}{"text": b.String()})
	case "discord":
		if p["Url"] == "" {
			return "", errors.New("Discord Webhook Url 不能为空")
		}
		colorInt := 15548245 // 红
		if m.Recovered {
			colorInt = 1096065 // 绿
		}
		fields := []map[string]interface{}{}
		for _, f := range m.Fields {
			fields = append(fields, map[string]interface{}{"name": f[0], "value": f[1], "inline": false})
		}
		return postJson(p["Url"], map[string]interface{}{
			"embeds": []map[string]interface{}{{
				"title":  m.Title + " " + m.Link,
				"color":  colorInt,
				"fields": fields,
			}},
		})
	case "webhook":
		if p["Url"] == "" {
			return "", errors.New("Webhook Url 不能为空")
		}
		return postJson(p["Url"], payload)
	}
	return "", errors.New("未知通道类型: " + ch.Type)
}

// SendChannelMessage 测试消息(配置页"发送测试"使用), 复用富文本渲染
func SendChannelMessage(ch g.AlertChannel, title, text string, payload map[string]interface{}) (string, error) {
	m := alertMsg{
		Kind:      "test",
		Recovered: true,
		Title:     "🔔 测试消息",
		Link:      g.Cfg.Name,
		Fields: [][2]string{
			{"节点", g.Cfg.Name + " (" + g.Cfg.Addr + ")"},
			{"时间", time.Now().Format("2006-01-02 15:04:05")},
			{"说明", "如收到此消息说明通道配置正确"},
			{"平台", "ZENLENET PingMesh"},
		},
		Plain: text,
	}
	return sendRich(ch, m, payload)
}

/* ---------- 邮件 HTML 模板 ---------- */

func htmlMail(m alertMsg, l g.AlertLog) string {
	color, bg := "#dc2626", "#fef2f2"
	if m.Recovered {
		color, bg = "#047857", "#ecfdf5"
	}
	escMultiline := func(s string) string {
		return strings.ReplaceAll(html.EscapeString(s), "\n", "<br/>")
	}
	var rows strings.Builder
	for _, f := range m.Fields {
		rows.WriteString(`<tr><td style="padding:7px 12px;color:#64748b;font-size:13px;white-space:nowrap">` + html.EscapeString(f[0]) +
			`</td><td style="padding:7px 12px;color:#0f172a;font-size:13px;font-weight:600">` + escMultiline(f[1]) + `</td></tr>`)
	}
	mtr := ""
	if !m.Recovered && l.Tracert != "" {
		mtr = mtrHtmlTable(l.Tracert)
	}
	return `<div style="font-family:-apple-system,'PingFang SC','Microsoft YaHei',Arial,sans-serif;max-width:620px;margin:0 auto;padding:16px">
<div style="border:1px solid #e2e8f0;border-radius:14px;overflow:hidden">
  <div style="background:` + bg + `;padding:18px 22px;border-bottom:1px solid #e2e8f0">
    <div style="font-size:17px;font-weight:700;color:` + color + `">` + html.EscapeString(m.Title) + `</div>
    <div style="font-size:14px;color:#334155;margin-top:4px">` + html.EscapeString(m.Link) + `</div>
  </div>
  <table style="width:100%;border-collapse:collapse;background:#ffffff">` + rows.String() + `</table>
  ` + mtr + `
  <div style="padding:12px 22px;background:#f8fafc;color:#94a3b8;font-size:11.5px;border-top:1px solid #e2e8f0">
    本邮件由 ZENLENET PingMesh 自动发送
  </div>
</div></div>`
}

func mtrHtmlTable(tracert string) string {
	hops := []nettools.Mtr{}
	if err := json.Unmarshal([]byte(tracert), &hops); err != nil || len(hops) == 0 {
		return ""
	}
	var b strings.Builder
	b.WriteString(`<div style="padding:14px 22px;border-top:1px solid #e2e8f0"><div style="font-size:13px;font-weight:700;color:#334155;margin-bottom:8px">MTR 路由快照</div>`)
	b.WriteString(`<table style="width:100%;border-collapse:collapse;font-size:12px;color:#334155">`)
	b.WriteString(`<tr style="color:#94a3b8"><td style="padding:4px 6px">#</td><td>Host</td><td>Loss%</td><td>Snt</td><td>Avg(ms)</td><td>Wrst(ms)</td></tr>`)
	for i, hop := range hops {
		loss := 0.0
		if hop.Send > 0 {
			loss = float64(hop.Loss) / float64(hop.Send) * 100
		}
		b.WriteString(fmt.Sprintf(`<tr style="border-top:1px solid #f1f5f9"><td style="padding:4px 6px">%d</td><td>%s</td><td>%.1f</td><td>%d</td><td>%.1f</td><td>%.1f</td></tr>`,
			i+1, html.EscapeString(hop.Host), loss, hop.Send, float64(hop.Avg.Nanoseconds())/1e6, float64(hop.Wrst.Nanoseconds())/1e6))
	}
	b.WriteString(`</table></div>`)
	return b.String()
}

/* ---------- 基础工具 ---------- */

func dingtalkSign(u, secret string) string {
	if secret == "" {
		return u
	}
	ts := strconv.FormatInt(time.Now().UnixNano()/1e6, 10)
	sign := hmacSha256Base64(secret, ts+"\n"+secret)
	sep := "&"
	if !strings.Contains(u, "?") {
		sep = "?"
	}
	return u + sep + "timestamp=" + ts + "&sign=" + url.QueryEscape(sign)
}

func postJson(u string, payload interface{}) (string, error) {
	data, err := json.Marshal(payload)
	if err != nil {
		return "", err
	}
	client := g.NewHTTPClient(10 * time.Second)
	resp, err := client.Post(u, "application/json", bytes.NewReader(data))
	if err != nil {
		// url.Error 会带上完整 URL(含 Telegram bot token / 钉钉 access_token 等), 写日志前去掉
		if ue, ok := err.(*url.Error); ok {
			ue.URL = "[redacted]"
		}
		return "", err
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(resp.Body)
	if resp.StatusCode >= 300 {
		return string(body), fmt.Errorf("HTTP %d", resp.StatusCode)
	}
	return string(body), nil
}

// 钉钉/企业微信返回 {"errcode":0,...} 才算成功
func checkErrcode(body string, err error) error {
	if err != nil {
		return err
	}
	var r struct {
		Errcode int    `json:"errcode"`
		Errmsg  string `json:"errmsg"`
	}
	if json.Unmarshal([]byte(body), &r) == nil && r.Errcode != 0 {
		return fmt.Errorf("errcode %d: %s", r.Errcode, r.Errmsg)
	}
	return nil
}

// 飞书返回 {"code":0} 才算成功
func checkFeishu(body string, err error) error {
	if err != nil {
		return err
	}
	var r struct {
		Code int    `json:"code"`
		Msg  string `json:"msg"`
	}
	if json.Unmarshal([]byte(body), &r) == nil && r.Code != 0 {
		return fmt.Errorf("code %d: %s", r.Code, r.Msg)
	}
	return nil
}

func hmacSha256Base64(key, data string) string {
	h := hmac.New(sha256.New, []byte(key))
	h.Write([]byte(data))
	return base64.StdEncoding.EncodeToString(h.Sum(nil))
}

// ValidateChannels 配置保存时的通道校验
func ValidateChannels(chs []g.AlertChannel) error {
	for _, ch := range chs {
		if !ChannelTypes[ch.Type] {
			return errors.New("未知告警通道类型: " + ch.Type)
		}
		p := ch.Params
		if p == nil {
			p = map[string]string{}
		}
		switch ch.Type {
		case "telegram":
			if p["Token"] == "" || p["ChatId"] == "" {
				return errors.New("Telegram 通道需要 Token 与 ChatId")
			}
		default:
			if p["Url"] == "" {
				return errors.New(ch.Type + " 通道需要 Url")
			}
		}
	}
	return nil
}
