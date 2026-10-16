#!/bin/sh
# Runs kotlinc: the one on PATH, else the nixpkgs one (fetched into the Nix store on first use,
# nothing installed globally). The mod pins Kotlin 2.4.21; nixpkgs ships 2.4.20, same minor version.
if command -v kotlinc >/dev/null 2>&1; then exec kotlinc "$@"; fi
exec nix shell nixpkgs#kotlin --command kotlinc "$@"
