//go:build !windows && !darwin

package main

import "strings"

// zenity renders list text as Pango markup here, so text from the server is escaped.
var markupEscaper = strings.NewReplacer("&", "&amp;", "<", "&lt;", ">", "&gt;")

func dialogText(text string) string {
	return markupEscaper.Replace(text)
}
