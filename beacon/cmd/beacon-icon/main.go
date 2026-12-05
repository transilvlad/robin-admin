package main

import (
	"flag"
	"log"
	"os"

	"github.com/transilvlad/robin-admin/beacon/internal/icon"
)

func main() {
	output := flag.String("output", "", "Windows ICO output file")
	flag.Parse()
	if *output == "" {
		log.Fatal("provide -output")
	}
	data, err := icon.WindowsICO()
	if err != nil {
		log.Fatal(err)
	}
	if err := os.WriteFile(*output, data, 0644); err != nil {
		log.Fatal(err)
	}
}
