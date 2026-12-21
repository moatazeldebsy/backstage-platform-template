package main

// Drift guard between `idp doctor` and scripts/prereqs.conf, the tool list that
// scripts/prereqs.sh and setup.sh check against. A minimum version bumped in one
// place and not the other fails here.

import (
	"bufio"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestDoctorFloorsMatchPrereqsManifest(t *testing.T) {
	f, err := os.Open(filepath.Join(repoRoot, "scripts", "prereqs.conf"))
	if err != nil {
		t.Fatalf("open prereqs.conf: %v", err)
	}
	defer f.Close()

	manifest := map[string]string{} // name -> min ("" for any)
	sc := bufio.NewScanner(f)
	for sc.Scan() {
		line := strings.TrimSpace(sc.Text())
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		cols := strings.Split(line, "|")
		if len(cols) < 2 {
			t.Fatalf("malformed prereqs.conf row: %q", line)
		}
		min := strings.TrimSpace(cols[1])
		if min == "-" {
			min = ""
		}
		manifest[strings.TrimSpace(cols[0])] = min
	}
	if err := sc.Err(); err != nil {
		t.Fatal(err)
	}

	for _, tc := range toolChecks {
		min, ok := manifest[tc.name]
		if !ok {
			t.Errorf("idp doctor checks %q, but scripts/prereqs.conf has no row for it", tc.name)
			continue
		}
		if min != tc.required {
			t.Errorf("%s: idp doctor requires %q, scripts/prereqs.conf requires %q — keep them equal", tc.name, tc.required, min)
		}
	}
}
