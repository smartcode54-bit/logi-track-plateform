package main

import (
	"os"
	"regexp"
	"strconv"
	"testing"
)

func TestMobileBuildNumberDoesNotRegress(t *testing.T) {
	pubspec, err := os.ReadFile("../../../logitrack-mobile/pubspec.yaml")
	if err != nil {
		t.Fatal(err)
	}
	version := regexp.MustCompile(`(?m)^version:\s*\d+\.\d+\.\d+\+(\d+)\s*$`).FindSubmatch(pubspec)
	if version == nil {
		t.Fatal("pubspec.yaml must declare a release version and Android build number")
	}
	build, err := strconv.Atoi(string(version[1]))
	if err != nil {
		t.Fatal(err)
	}
	// Fleet 3.6.7+12 is the base for this branch; gotest supplies its own build flags.
	if build < 12 {
		t.Fatalf("Android versionCode = %d, below the fleet's existing versionCode 12", build)
	}
}
