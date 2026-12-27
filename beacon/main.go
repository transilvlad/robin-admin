package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"log"
	"os"
	"os/signal"
	"time"

	"github.com/transilvlad/robin-admin/beacon/branding"
	"github.com/transilvlad/robin-admin/beacon/internal/app"
	"github.com/transilvlad/robin-admin/beacon/internal/browser"
	"github.com/transilvlad/robin-admin/beacon/internal/instance"
	"github.com/transilvlad/robin-admin/beacon/internal/storage"
	"github.com/transilvlad/robin-admin/beacon/internal/update"
)

var version = "dev"
var updatePublicKey = ""

func main() {
	headless := flag.Bool("headless", false, "run without a tray")
	server := flag.String("server", "", "Robin Admin URL for initial sign-in")
	signOut := flag.Bool("sign-out", false, "revoke this device and remove its credentials")
	showVersion := flag.Bool("version", false, "print the Beacon version")
	applyUpdate := flag.Bool("beacon-apply", false, "apply a staged update")
	updateTarget := flag.String("beacon-target", "", "update target")
	updateMarker := flag.String("beacon-marker", "", "update readiness marker")
	confirmUpdate := flag.String("beacon-confirm", "", "confirm a successful update")
	updateNonce := flag.String("beacon-nonce", "", "update readiness nonce")
	flag.Parse()
	if *showVersion {
		fmt.Println(version)
		return
	}
	store, err := storage.Default()
	if err != nil {
		if !*headless && !*signOut {
			showError(err)
			return
		}
		log.Fatal(err)
	}
	if *applyUpdate {
		if err := update.Apply(*updateTarget, *updateMarker, *updateNonce, store.Directory()); err != nil {
			showError(err)
		}
		return
	}
	if *confirmUpdate != "" && (*headless || *signOut) {
		log.Fatal("a staged update must start the tray")
	}
	release, err := instance.Lock(store.Directory())
	if err != nil {
		if !*headless && !*signOut {
			showError(err)
			return
		}
		log.Fatal(err)
	}
	defer release()
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt)
	defer stop()
	if *headless || *signOut {
		if err := runHeadless(ctx, store, *server, *signOut); err != nil {
			log.Fatal(err)
		}
		return
	}
	var onReady func()
	if *confirmUpdate != "" {
		onReady = func() {
			if err := update.ConfirmReady(*confirmUpdate, *updateNonce); err != nil {
				showError(fmt.Errorf("could not confirm the update: %w", err))
			}
		}
	}
	runTray(ctx, store, onReady)
}

func runHeadless(ctx context.Context, store *storage.Store, server string, signOut bool) error {
	client := app.New(ctx, store, version, []string{}, func(state app.State) {
		if !state.SignedIn || state.Sync.LastAttempt.IsZero() {
			return
		}
		if state.Sync.LastError != "" {
			log.Printf("Beacon update: %s", state.Sync.LastError)
		} else {
			log.Printf("Beacon addresses refreshed; next update %s", state.Sync.NextUpdate.Format(time.RFC3339))
		}
	})
	defer client.Close()
	fallback, err := client.Restore()
	if err != nil {
		return err
	}
	if fallback {
		log.Print("The system keyring is unavailable; " + branding.Name + " uses a private local credential file.")
	}
	if signOut {
		if !client.State().SignedIn {
			return errors.New("no device is signed in")
		}
		return client.SignOut(ctx)
	}
	if client.State().SignedIn && server != "" && client.State().Server != server {
		return errors.New("a device is already signed in; sign out before changing servers")
	}
	if !client.State().SignedIn {
		if server == "" {
			return errors.New("provide --server for the first sign-in")
		}
		fallback, err := client.SignIn(ctx, server, func(target string) error {
			fmt.Printf("Open this URL in a browser on this machine:\n%s\n", target)
			if err := browser.Open(target); err != nil {
				log.Printf("Could not open browser automatically: %v", err)
			}
			return nil
		})
		if err != nil {
			return err
		}
		if fallback {
			log.Print("The system keyring is unavailable; the device credential was saved in a private local file.")
		}
	}
	<-ctx.Done()
	return nil
}
