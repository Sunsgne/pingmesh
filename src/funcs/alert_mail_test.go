package funcs

import "testing"

func TestMailLoginAndFrom(t *testing.T) {
	login, from := mailLoginAndFrom("relay@example.com", "alert@example.com")
	if login != "relay@example.com" || from != "alert@example.com" {
		t.Fatalf("distinct login/from = %q %q", login, from)
	}
	login, from = mailLoginAndFrom("", "alert@example.com")
	if login != "alert@example.com" || from != "alert@example.com" {
		t.Fatalf("empty login should fall back to from, got %q %q", login, from)
	}
	login, from = mailLoginAndFrom("  relay@example.com  ", "  alert@example.com ")
	if login != "relay@example.com" || from != "alert@example.com" {
		t.Fatalf("trim = %q %q", login, from)
	}
	login, from = mailLoginAndFrom("relay@example.com", "")
	if login != "relay@example.com" || from != "relay@example.com" {
		t.Fatalf("empty from should fall back to login, got %q %q", login, from)
	}
}
