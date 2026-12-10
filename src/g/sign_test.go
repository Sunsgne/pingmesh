package g

import (
	"strconv"
	"testing"
	"time"
)

func TestVerifySignDetailClockSkewAndSecurity(t *testing.T) {
	CfgLock.Lock()
	oldPwd := Cfg.Password
	Cfg.Password = "cluster-test-secret"
	CfgLock.Unlock()
	t.Cleanup(func() {
		CfgLock.Lock()
		Cfg.Password = oldPwd
		CfgLock.Unlock()
	})

	path := "/api/alerthealth.json"
	now := time.Now().Unix()

	// 1. Valid request succeeds once, then replay rejected
	tsValid := strconv.FormatInt(now, 10)
	nonceValid := "nonce-valid-1"
	sigValid := signOf("cluster-test-secret", path, tsValid, nonceValid)
	if st, diff := VerifySignDetail(path, tsValid, nonceValid, sigValid); st != SignOK || diff != 0 {
		t.Fatalf("expected SignOK, got st=%v diff=%d", st, diff)
	}
	if st, _ := VerifySignDetail(path, tsValid, nonceValid, sigValid); st != SignReplay {
		t.Fatalf("expected SignReplay on reuse, got %v", st)
	}

	// 2. Valid HMAC with >300s clock skew returns SignClockSkew and approximate diff
	tsSkew := strconv.FormatInt(now-3600, 10)
	nonceSkew := "nonce-skew-1"
	sigSkew := signOf("cluster-test-secret", path, tsSkew, nonceSkew)
	st, diff := VerifySignDetailNoConsume(path, tsSkew, nonceSkew, sigSkew)
	if st != SignClockSkew || diff > -3595 || diff < -3605 {
		t.Fatalf("expected SignClockSkew around -3600s, got st=%v diff=%d", st, diff)
	}

	// 3. Invalid HMAC with >300s clock skew MUST return SignBadHMAC (never leak clock skew)
	stBad, diffBad := VerifySignDetailNoConsume(path, tsSkew, nonceSkew, "deadbeef")
	if stBad != SignBadHMAC || diffBad != 0 {
		t.Fatalf("unauthenticated caller must get SignBadHMAC with diff=0, got st=%v diff=%d", stBad, diffBad)
	}

	// 4. Missing fields
	if stMiss, _ := VerifySignDetailNoConsume(path, "", "", ""); stMiss != SignMissing {
		t.Fatalf("expected SignMissing, got %v", stMiss)
	}
}
