#!/usr/bin/env bash
# tools/verify.sh [BASE]    merge gate: checks and tests over every file changed since BASE (default origin/main)
# tools/verify.sh --staged  pre-commit: checks over the staged contents, no tests
# A changed path, deleted ones too, selects its package's type check, tests and build, and those of every package whose TypeScript imports it (tools/src/test-packages.ts); only files still there go to the file linters.
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"
root=$PWD

if [[ ${1-} == --staged ]]; then
    staged=1
    changed() { git diff --cached --name-only --no-renames -z "$@"; }
    whitespace() { git diff --cached --check; }
else
    staged=0
    if [[ -n $(git status --porcelain --untracked-files=no) ]]; then
        printf 'verify: commit or stash the working tree changes first\n' >&2
        exit 1
    fi
    base=$(git merge-base "${1:-origin/main}" HEAD)
    changed() { git diff --name-only --no-renames -z "$@" "$base"; }
    whitespace() { git diff --check "$base"; }
fi

failed=0
log=$(mktemp)
contents=$root
trap 'rm -f "$log"; [[ $contents == "$root" ]] || rm -rf "$contents"' EXIT

step() {
    local name=$1 started=${EPOCHREALTIME/./} status tenths
    shift
    if "$@" >"$log" 2>&1; then status=pass; else status=fail; failed=1; fi
    tenths=$(( (${EPOCHREALTIME/./} - started) / 100000 ))
    printf '%s %-26s %d.%ds\n' "$status" "$name" $(( tenths / 10 )) $(( tenths % 10 ))
    if [[ $status == fail ]]; then cat "$log"; fi
}

find_tool() {
    if [[ -x node_modules/.bin/$1 ]]; then
        printf '%s\n' "$root/node_modules/.bin/$1"
    elif command -v "$1" >/dev/null 2>&1; then
        command -v "$1"
    elif command -v nix >/dev/null 2>&1; then
        nix develop "$root" -c bash -c 'command -v "$1"' bash "$1" 2>/dev/null
    else
        return 1
    fi
}

tool_step() {
    local name=$1 tool=$2 path
    shift 2
    if path=$(find_tool "$tool"); then
        step "$name" "$path" "$@"
    elif (( staged )); then
        printf 'skip %-26s %s unavailable\n' "$name" "$tool"
    else
        printf 'fail %-26s %s unavailable\n' "$name" "$tool"
        failed=1
    fi
}

unique() { (( $# )) && printf '%s\n' "$@" | sort -u; }

# This script's scratch space: inside the checkout, so tools that resolve packages from a file's directory upward find the
# checkout's node_modules, and never a symlink to somewhere else.
scratch_dir() {
    if [[ -L .verify ]]; then
        printf 'verify: %s/.verify is a symlink; remove it\n' "$root" >&2
        return 1
    fi
    mkdir -p .verify
}

ts=() kotlin=() shell=() packages=() gradle=() all_ts=0
while IFS= read -r -d '' file; do
    case "$file" in
        .oxlintrc.json|.oxfmtrc.json|tools/oxlint/*) all_ts=1 ;;
        package.json|bun.lock) all_ts=1; packages+=(core liveeval run-viewer tools) ;;
        flake.nix|flake.lock) packages+=(core liveeval run-viewer tools sandbox testbots) ;;
        sandbox/*|mcsdk/*|core/*|liveeval/*|run-viewer/*|testbots/*|tools/*)
            package=${file%%/*}
            [[ $package == mcsdk ]] && package=sandbox
            # Tests may read any file of their package; type checks read only these.
            case "$file" in
                *.ts|*.tsx|*.json|*/bun.lock) packages+=("$package") ;;
                *) (( staged )) || packages+=("$package") ;;
            esac ;;
    esac
    case "$file" in
        mod/*|server-plugin/*) gradle+=("${file%%/*}") ;;
        detekt.yml) gradle+=(mod server-plugin) ;;
    esac
done < <(changed)
# Only a package's own files can be imported, so a change in none of them imports into none.
if (( ${#packages[@]} )); then
    if bun=$(find_tool bun); then
        # Captured first so that set -e sees the scan fail, which a process substitution would hide.
        importers=$("$bun" tools/src/test-packages.ts < <(changed))
        mapfile -t importers < <(printf '%s' "$importers")
        packages+=("${importers[@]}")
    elif (( ! staged )); then
        printf 'verify: bun unavailable\n' >&2
        exit 1
    fi
fi
while IFS= read -r -d '' file; do
    case "$file" in
        *.ts|*.tsx) ts+=("$file") ;;
        *.kt|*.kts) kotlin+=("$file") ;;
        *.sh|tools/git-hooks/*) shell+=("$file") ;;
    esac
done < <(changed --diff-filter=d)
if (( all_ts )); then
    mapfile -d '' -t ts < <(git ls-files -z -- '*.ts' '*.tsx')
fi
mapfile -t packages < <(unique "${packages[@]}")
mapfile -t gradle < <(unique "${gradle[@]}")

linted=("${ts[@]}" "${kotlin[@]}" "${shell[@]}")
if (( staged && ${#linted[@]} )); then
    scratch_dir
    contents=$(mktemp -d "$root/.verify/staged.XXXXXXXX")
    { printf '%s\0' "${linted[@]}"; git ls-files -z -- .oxlintrc.json .oxfmtrc.json .editorconfig tools/oxlint; } |
        git checkout-index -f -z --stdin --prefix="$contents/"
fi
in_contents() { local file; for file in "$@"; do printf '%s\n' "$contents/$file"; done; }
in_dir() { local dir=$1; shift; (cd "$dir" && "$@"); }

step whitespace whitespace
if (( ${#ts[@]} )); then
    mapfile -t files < <(in_contents "${ts[@]}")
    tool_step oxlint oxlint -c "$contents/.oxlintrc.json" "${files[@]}"
    tool_step oxfmt oxfmt --check --no-error-on-unmatched-pattern -c "$contents/.oxfmtrc.json" "${files[@]}"
fi
if (( ${#kotlin[@]} )); then
    mapfile -t files < <(in_contents "${kotlin[@]}")
    tool_step ktfmt ktfmt --kotlinlang-style --enable-editorconfig --dry-run --set-exit-if-changed "${files[@]}"
fi
for package in "${packages[@]}"; do
    tool_step "typecheck $package" bun run --cwd "$package" check
done
if (( ${#shell[@]} )); then
    mapfile -t files < <(in_contents "${shell[@]}")
    tool_step shellcheck shellcheck --severity=warning "${files[@]}"
fi
if (( staged )); then
    exit "$failed"
fi

# The sandbox's container tests need this checkout's images in its launcher store; nix builds them once per input change, and loading them again is quick.
# The images and the container tests are Linux only; on a Mac the sandbox's other tests run and its container tests skip.
images() {
    local image
    scratch_dir || return 1
    for image in sandbox-image sandbox-probe-image; do
        nix build ".#$image" --out-link ".verify/$image" && bun sandbox/src/cli.ts load ".verify/$image" || return 1
    done
}
for package in "${packages[@]}"; do
    if [[ $package != sandbox ]]; then
        step "test $package" timeout 900 bun run --cwd "$package" test
    elif [[ $(uname -s) == Darwin ]]; then
        printf 'skip %-26s %s\n' images "the sandbox images are Linux only"
        step "test sandbox" timeout 1800 bun test --cwd sandbox --timeout 60000
    else
        step "images" images
        step "test sandbox" env PATH="/run/wrappers/bin:$PATH" LAMO_REQUIRE_IMAGES=1 timeout 1800 bun test --cwd sandbox --timeout 60000
    fi
done
# The JDKs are this checkout's flake packages, so they move with its nixpkgs pin.
gradle_run() {
    local dir=$1 cache=$2 jdk25
    shift 2
    jdk25=$(nix build --no-link --print-out-paths "$root#jdk25")
    in_dir "$dir" timeout 1800 nix shell "$root#jdk21" --command ./gradlew --no-daemon --project-cache-dir "${XDG_CACHE_HOME:-$HOME/.cache}/$cache" \
        -Porg.gradle.java.installations.paths="$jdk25" -Pkotlin.compiler.execution.strategy=in-process "$@"
}
for project in "${gradle[@]}"; do
    case "$project" in
        mod) step "detekt mod" gradle_run mod lamo-gradle detektMain detektTest detektProbe ;;
        server-plugin) step "detekt server-plugin" gradle_run server-plugin/lamo-telemetry lamo-plugin-gradle detektMain detektTest ;;
    esac
done
for project in "${gradle[@]}"; do
    case "$project" in
        mod) step "build mod" gradle_run mod lamo-gradle build ;;
        server-plugin) step "build server-plugin" gradle_run server-plugin/lamo-telemetry lamo-plugin-gradle build ;;
    esac
done
exit "$failed"
