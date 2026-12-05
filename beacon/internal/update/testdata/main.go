package main

import (
	"flag"
	"fmt"
	"os"
	"time"

	"github.com/transilvlad/robin-admin/beacon/internal/update"
)

var fixtureVersion = "new"

func main() {
	apply := flag.Bool("beacon-apply", false, "")
	target := flag.String("beacon-target", "", "")
	marker := flag.String("beacon-marker", "", "")
	confirm := flag.String("beacon-confirm", "", "")
	nonce := flag.String("beacon-nonce", "", "")
	flag.Parse()
	if *apply {
		if err := update.Apply(*target, *marker, *nonce, os.Getenv("BEACON_TEST_LOCK")); err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
		return
	}
	if *confirm != "" {
		if os.Getenv("BEACON_TEST_FAIL") == "1" {
			os.Exit(23)
		}
		if err := update.ConfirmReady(*confirm, *nonce); err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
		for i := 0; i < 100; i++ {
			if _, err := os.Stat(os.Getenv("BEACON_TEST_STOP")); err == nil {
				_ = os.WriteFile(os.Getenv("BEACON_TEST_DONE"), []byte("done"), 0600)
				return
			}
			time.Sleep(100 * time.Millisecond)
		}
		os.Exit(2)
	}
	_ = os.WriteFile(os.Getenv("BEACON_TEST_RESTARTED"), []byte(fixtureVersion), 0600)
}
