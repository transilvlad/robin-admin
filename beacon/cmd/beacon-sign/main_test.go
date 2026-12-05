package main

import (
	"crypto/ed25519"
	"crypto/rand"
	"encoding/base64"
	"strings"
	"testing"
)

func TestSignManifestRejectsMismatchedAndCorruptKeys(t *testing.T) {
	public, private, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	manifest := []byte("# robin-beacon-version: v1.2.3\n")
	encoded := base64.StdEncoding.EncodeToString(private)
	signature, err := signManifest(encoded, public, manifest)
	if err != nil {
		t.Fatal(err)
	}
	decoded, err := base64.StdEncoding.DecodeString(strings.TrimSpace(string(signature)))
	if err != nil || !ed25519.Verify(public, manifest, decoded) {
		t.Fatal("signed manifest could not be verified")
	}
	other, _, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := signManifest(encoded, other, manifest); err == nil {
		t.Fatal("accepted a different public key")
	}
	private[0] ^= 0xff
	if _, err := signManifest(base64.StdEncoding.EncodeToString(private), public, manifest); err == nil {
		t.Fatal("accepted a corrupt private seed with the same public key")
	}
}
