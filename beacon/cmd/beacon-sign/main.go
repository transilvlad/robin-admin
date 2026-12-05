package main

import (
	"crypto/ed25519"
	"crypto/rand"
	"encoding/base64"
	"errors"
	"flag"
	"fmt"
	"log"
	"os"
	"strings"

	"github.com/transilvlad/robin-admin/beacon/internal/update"
	"golang.org/x/mod/semver"
)

func main() {
	generate := flag.String("generate", "", "create a private key at this new path and print its public key")
	check := flag.Bool("check-public", false, "validate BEACON_UPDATE_PUBLIC_KEY")
	version := flag.String("version", "", "validate the exact release version")
	manifest := flag.String("manifest", "", "checksum manifest to sign")
	output := flag.String("output", "", "signature output file")
	flag.Parse()
	if *generate != "" {
		if err := generateKey(*generate); err != nil {
			log.Fatal(err)
		}
		return
	}
	if *version != "" && (!semver.IsValid(*version) || semver.Canonical(*version) != *version) {
		log.Fatal("release version must be an exact canonical semantic version")
	}
	public, err := update.ParsePublicKey(os.Getenv("BEACON_UPDATE_PUBLIC_KEY"))
	if err != nil {
		log.Fatal(err)
	}
	if *check {
		return
	}
	if *manifest == "" || *output == "" {
		log.Fatal("provide -manifest and -output")
	}
	data, err := os.ReadFile(*manifest)
	if err != nil {
		log.Fatal(err)
	}
	signature, err := signManifest(os.Getenv("BEACON_UPDATE_SIGNING_KEY"), public, data)
	if err != nil {
		log.Fatal(err)
	}
	if err := os.WriteFile(*output, signature, 0644); err != nil {
		log.Fatal(err)
	}
}

func signManifest(privateText string, public ed25519.PublicKey, manifest []byte) ([]byte, error) {
	private, err := base64.StdEncoding.DecodeString(strings.TrimSpace(privateText))
	if err != nil || len(private) != ed25519.PrivateKeySize {
		return nil, errors.New("BEACON_UPDATE_SIGNING_KEY must contain a base64-encoded Ed25519 private key")
	}
	signature := ed25519.Sign(ed25519.PrivateKey(private), manifest)
	if !ed25519.Verify(public, manifest, signature) {
		return nil, errors.New("the signing key does not match BEACON_UPDATE_PUBLIC_KEY")
	}
	return []byte(base64.StdEncoding.EncodeToString(signature) + "\n"), nil
}

func generateKey(path string) error {
	public, private, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		return err
	}
	file, err := os.OpenFile(path, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
	if err != nil {
		return err
	}
	if _, err := file.WriteString(base64.StdEncoding.EncodeToString(private) + "\n"); err != nil {
		file.Close()
		return err
	}
	if err := file.Close(); err != nil {
		return errors.New("could not finish saving the signing key")
	}
	fmt.Println(base64.StdEncoding.EncodeToString(public))
	return nil
}
