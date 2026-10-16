#!/bin/sh
# Runs kotlinc: the one on PATH, else the nixpkgs one (fetched into the Nix store on first use,
# nothing installed globally). nixpkgs is not pinned, so its Kotlin version can differ from the mod's.
if command -v kotlinc >/dev/null 2>&1; then exec kotlinc "$@"; fi
exec nix shell nixpkgs#kotlin --command kotlinc "$@"
