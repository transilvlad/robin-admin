package main

import (
	"context"
	"os"
	"path/filepath"
	"reflect"
	"runtime"
	"strings"
	"testing"
	"time"
)

func TestJournalGrepNoMatchesKeepsCursorAndRejectsRealFailures(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("Linux journal command fixture")
	}
	for _, test := range []struct {
		name, script, filter string
		success              bool
	}{
		{"no matches", "exit 1\n", "Accepted", true},
		{"diagnostic", "printf private-diagnostic >&2\nexit 1\n", "Accepted", false},
		{"unexpected output", "printf invalid-json\nexit 1\n", "Accepted", false},
		{"other exit", "exit 2\n", "Accepted", false},
		{"unfiltered failure", "exit 1\n", "", false},
	} {
		t.Run(test.name, func(t *testing.T) {
			dir := t.TempDir()
			if err := os.WriteFile(filepath.Join(dir, "journalctl"), []byte("#!/bin/sh\n"+test.script), 0o755); err != nil {
				t.Fatal(err)
			}
			t.Setenv("PATH", dir+string(os.PathListSeparator)+os.Getenv("PATH"))
			cursor := logCursor{Key: "host-journal", Source: "journalctl -u ", Journal: "existing-cursor", Since: time.Now().UTC()}
			batch, _, err := followJournalWithLimits(context.Background(), cursor.Key, "", test.filter, &cursor, 100, 32<<10, 500, 256<<10)
			if !test.success {
				if err == nil {
					t.Fatal("real journal failure was ignored")
				}
				if strings.Contains(err.Error(), "private-diagnostic") {
					t.Fatal("journal diagnostics leaked")
				}
				return
			}
			if err != nil || batch == nil || len(batch.Lines) != 0 || batch.Reset || !reflect.DeepEqual(batch.Next, cursor) {
				t.Fatalf("empty journal moved cursor: %+v, %v", batch, err)
			}
		})
	}
}
