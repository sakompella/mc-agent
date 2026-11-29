#!/usr/bin/env bash
# Usage: tools/land.sh [--push] BRANCH [SUMMARY]
# Lands BRANCH, checked out in its own worktree, on main, from the main checkout (the worktree that has main checked out):
# rebases it on main unless main is already in it, runs the merge gate on it under tools/bounded.sh, merges it (fast-forward for one commit,
# otherwise --no-ff with "Merge branch BRANCH: SUMMARY"; ADR-0031), then removes its worktree. The branch itself stays. --push pushes main to origin.
# The gate builds and loads the sandbox images the branch needs (tools/verify.sh).
set -euo pipefail

push=0
if [[ ${1-} == --push ]]; then
    push=1
    shift
fi
if (( $# < 1 || $# > 2 )); then
    printf 'usage: tools/land.sh [--push] BRANCH [SUMMARY]\n' >&2
    exit 2
fi
branch=$1
summary=${2-}
fail() { printf 'land: %s\n' "$1" >&2; exit 1; }

main=$(git rev-parse --show-toplevel)
cd "$main"
[[ $(git symbolic-ref --quiet --short HEAD) == main ]] || fail "run it from the checkout that has main checked out"
[[ -z $(git status --porcelain --untracked-files=no) ]] || fail "the main checkout has uncommitted changes"
worktree=$(git worktree list --porcelain | awk -v ref="branch refs/heads/$branch" '/^worktree /{path=substr($0, 10)} $0 == ref {print path}')
[[ -n $worktree ]] || fail "no worktree has $branch checked out"
[[ $worktree != "$main" ]] || fail "$branch is the main checkout's own branch"
[[ -z $(git -C "$worktree" status --porcelain) ]] || fail "$worktree has uncommitted or untracked files"

if git merge-base --is-ancestor main "$branch"; then
    printf 'land: %s already has main\n' "$branch"
else
    git -C "$worktree" rebase main || { git -C "$worktree" rebase --abort; fail "$branch does not rebase cleanly on main; rebase it by hand"; }
fi
head=$(git rev-parse "$branch")
(( $(git rev-list --count "main..$head") > 0 )) || fail "$branch has no commits that main lacks"

gate=lamo-gate-${branch//[^A-Za-z0-9_.-]/-}
printf 'land: the gate runs as %s.scope\n' "$gate"
(cd "$worktree" && BOUNDED_UNIT=$gate "$main/tools/bounded.sh" nix develop -c tools/verify.sh main) || fail "the gate failed on $branch"

# The gate passed on this main and this head of the branch only.
git merge-base --is-ancestor main "$head" || fail "main moved while the gate ran; land $branch again"
[[ $(git rev-parse "$branch") == "$head" ]] || fail "$branch moved while the gate ran; land it again"
if (( $(git rev-list --count "main..$head") == 1 )); then
    git merge --ff-only "$head"
else
    git merge --no-ff -m "Merge branch $branch${summary:+: $summary}" "$head"
fi

# The worktree's launcher state has its own podman pause process, and files of the container user's subordinate uids, which only podman's user namespace can remove.
# The host's podman will do for that: its user namespace maps the same subordinate ids, and it joins the user's usual pause process rather than the state's.
pause=$worktree/sandbox/.podman/run/libpod/tmp/pause.pid
if [[ -f $pause ]] && [[ $(cat "/proc/$(cat "$pause")/comm" 2>/dev/null) == "podman pause" ]]; then
    kill "$(cat "$pause")"
fi
if [[ -d $worktree/sandbox/.podman ]]; then
    podman unshare rm -rf "$worktree/sandbox/.podman"
fi
git worktree remove "$worktree"
printf 'land: %s is on main at %s; removed %s\n' "$branch" "$(git rev-parse --short HEAD)" "$worktree"

if (( push )); then
    git push origin main
fi
