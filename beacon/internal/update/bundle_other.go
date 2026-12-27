//go:build !darwin

package update

import "errors"

func extractPackage(string, string) error { return errors.New("app updates need macOS") }
func checkPublisher(string, string) error { return errors.New("app updates need macOS") }
func resignBundle(string) error           { return nil }
