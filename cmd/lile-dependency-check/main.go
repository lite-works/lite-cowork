package main

import (
	"encoding/json"
	"flag"
	"os"
	"strings"

	"lile/internal/dependencyinstaller"
	"lile/internal/liteio"
)

type report struct {
	Components []liteio.Component       `json:"components"`
	Plan       dependencyinstaller.Plan `json:"plan"`
}

func main() {
	out := flag.String("out", "", "write read-only component check JSON to this file")
	selectedArg := flag.String("selected", "", "explicit comma-separated component IDs")
	flag.Parse()
	var selected []string
	flag.Visit(func(f *flag.Flag) {
		if f.Name == "selected" {
			selected = []string{}
			if *selectedArg != "" {
				selected = strings.Split(*selectedArg, ",")
			}
		}
	})
	components := liteio.NewNativeManager("").Components()
	data, err := json.Marshal(report{Components: components, Plan: dependencyinstaller.BuildPlan(components, selected)})
	if err != nil {
		os.Exit(2)
	}
	if *out == "" {
		_, err = os.Stdout.Write(append(data, '\n'))
	} else {
		err = os.WriteFile(*out, append(data, '\n'), 0600)
	}
	if err != nil {
		os.Exit(3)
	}
}
