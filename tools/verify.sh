#!/usr/bin/env bash
# tools/verify.sh [BASE]    merge gate: checks and tests over every file changed since BASE (default origin/main)
# tools/verify.sh --staged  pre-commit: checks over the staged contents, no tests
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"
root=$PWD

if [[ ${1-} == --staged ]]; then
    staged=1
    changed() { git diff --cached --name-only --diff-filter=ACMR -z; }
    whitespace() { git diff --cached --check; }
else
    staged=0
    if [[ -n $(git status --porcelain --untracked-files=no) ]]; then
        printf 'verify: commit or stash the working tree changes first\n' >&2
        exit 1
    fi
    base=$(git merge-base "${1:-origin/main}" HEAD)
    changed() { git diff --name-only --diff-filter=ACMR -z "$base"; }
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

ts=() kotlin=() python=() shell=() packages=() gradle=() all_ts=0
while IFS= read -r -d '' file; do
    case "$file" in
        .oxlintrc.json|.oxfmtrc.json|tools/oxlint/*) all_ts=1 ;;
        package.json|bun.lock) all_ts=1; packages+=(core liveeval run-viewer tools) ;;
        *.ts|*.tsx|*/package.json|*/bun.lock|*/tsconfig*.json)
            case "$file" in
                sandbox/*|mcsdk/*) packages+=(sandbox) ;;
                core/*|liveeval/*|run-viewer/*|testbots/*|tools/*) packages+=("${file%%/*}") ;;
            esac ;;
    esac
    case "$file" in
        *.ts|*.tsx) ts+=("$file") ;;
        *.kt|*.kts) kotlin+=("$file") ;;
        liveeval/*.py|tools/*.py|bench/*.py|client/*.py|server/*.py) python+=("$file") ;;
        *.sh|tools/git-hooks/*) shell+=("$file") ;;
    esac
    case "$file" in
        mod/*|server-plugin/*) gradle+=("${file%%/*}") ;;
    esac
done < <(changed)
if (( all_ts )); then
    mapfile -d '' -t ts < <(git ls-files -z -- '*.ts' '*.tsx')
fi
mapfile -t packages < <(unique "${packages[@]}")
mapfile -t gradle < <(unique "${gradle[@]}")

linted=("${ts[@]}" "${kotlin[@]}" "${python[@]}" "${shell[@]}")
if (( staged && ${#linted[@]} )); then
    mkdir -p .scratch
    contents=$(mktemp -d "$root/.scratch/staged.XXXXXXXX")
    { printf '%s\0' "${linted[@]}"; git ls-files -z -- .oxlintrc.json .oxfmtrc.json .editorconfig ruff.toml tools/oxlint; } |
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
if (( ${#python[@]} )); then
    mapfile -t files < <(in_contents "${python[@]}")
    tool_step ruff ruff check --config "$contents/ruff.toml" "${files[@]}"
fi
if (( ${#shell[@]} )); then
    mapfile -t files < <(in_contents "${shell[@]}")
    tool_step shellcheck shellcheck --severity=error "${files[@]}"
fi
if (( staged )); then
    exit "$failed"
fi

for package in "${packages[@]}"; do
    if [[ $package == sandbox ]]; then
        step "test sandbox" env PATH="/run/wrappers/bin:$PATH" timeout 1800 bun test --cwd sandbox --timeout 60000
    else
        step "test $package" timeout 900 bun run --cwd "$package" test
    fi
done
if (( ${#python[@]} )); then
    step "test liveeval python" timeout 900 python -m unittest discover -s liveeval/tests -t .
    step "test tools python" in_dir tools timeout 900 python -m unittest discover -s . -p "test_*.py"
    step "test run-viewer python" in_dir run-viewer timeout 900 python -m unittest
fi
gradle_build() {
    local jdk25
    jdk25=$(nix build --no-link --print-out-paths nixpkgs#jdk25)
    in_dir "$1" timeout 1800 nix shell nixpkgs#jdk21 --command ./gradlew --project-cache-dir "${XDG_CACHE_HOME:-$HOME/.cache}/$2" \
        -Porg.gradle.java.installations.paths="$jdk25" build
}
for project in "${gradle[@]}"; do
    case "$project" in
        mod) step "build mod" gradle_build mod lamo-gradle ;;
        server-plugin) step "build server-plugin" gradle_build server-plugin/lamo-telemetry lamo-plugin-gradle ;;
    esac
done
exit "$failed"
