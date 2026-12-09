package main

import (
	"testing"
	"time"
)

func TestSecurityTimeoutScaleBounds(t *testing.T) {
	for _, test := range []struct {
		value string
		want  time.Duration
	}{{"", 1}, {"5", 5}, {"0", 1}, {"11", 1}, {"bad", 1}} {
		t.Run(test.value, func(t *testing.T) {
			t.Setenv("ROBIN_AGENT_HOST_SECURITY_TIMEOUT_SCALE", test.value)
			if got := securityTimeoutScale(); got != test.want {
				t.Fatalf("got %v want %v", got, test.want)
			}
		})
	}
}

func TestSecurityNFTInputBaseChains(t *testing.T) {
	for _, test := range []struct{ name, raw, want string }{
		{"inet", `{"nftables":[{"chain":{"family":"inet","hook":"input","policy":"drop"}}]}`, "drop"},
		{"mixed base chains", `{"nftables":[{"chain":{"family":"ip","hook":"input","policy":"drop"}},{"chain":{"family":"ip","hook":"input","policy":"accept"}},{"chain":{"family":"ip6","hook":"input","policy":"drop"}},{"chain":{"family":"inet","hook":"input","policy":"accept"}}]}`, "drop"},
		{"reverse order", `{"nftables":[{"chain":{"family":"inet","hook":"input","policy":"accept"}},{"chain":{"family":"inet","hook":"input","policy":"drop"}}]}`, "drop"},
		{"missing ipv6", `{"nftables":[{"chain":{"family":"ip","hook":"input","policy":"drop"}}]}`, "unknown"},
		{"different families", `{"nftables":[{"chain":{"family":"ip","hook":"input","policy":"drop"}},{"chain":{"family":"ip6","hook":"input","policy":"accept"}}]}`, "unknown"},
		{"ssh gate only", `{"nftables":[{"chain":{"family":"inet","table":"robin_agent_ssh_gate","hook":"input","policy":"accept"}}]}`, ""},
		{"ssh gate beside a drop policy", `{"nftables":[{"chain":{"family":"inet","table":"robin_agent_ssh_gate","hook":"input","policy":"accept"}},{"chain":{"family":"inet","table":"filter","hook":"input","policy":"drop"}}]}`, "drop"},
		{"forward only", `{"nftables":[{"chain":{"family":"inet","hook":"forward","policy":"drop"}}]}`, ""},
	} {
		t.Run(test.name, func(t *testing.T) {
			got, err := securityNFTInboundPolicy(test.raw)
			if err != nil || got != test.want {
				t.Fatalf("got %q %v want %q", got, err, test.want)
			}
		})
	}
	if _, err := securityNFTInboundPolicy("not json"); err == nil {
		t.Fatal("malformed JSON accepted")
	}
}
