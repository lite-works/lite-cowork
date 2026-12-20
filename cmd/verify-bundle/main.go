package main

import (
	"fmt"
	"lile/internal/miniapp"
	"os"
)

func main() {
	if len(os.Args) != 2 {
		fmt.Fprintln(os.Stderr, "usage: verify-bundle <package directory>")
		os.Exit(2)
	}
	for _, pkg := range miniapp.BundledPackages() {
		if _, err := pkg.Read(os.Args[1]); err != nil {
			fmt.Fprintln(os.Stderr, pkg.ID, err)
			os.Exit(1)
		}
	}
}
