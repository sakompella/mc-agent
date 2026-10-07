#!/usr/bin/env python3
"""List missing dependencies, version mismatches, breaks and duplicate ids per client instance.

Reads fabric.mod.json from every jar in client/<instance>/mods, including nested
META-INF/jars (Jar-in-Jar), like Fabric Loader does. Exit code 1 if any problem is found.
"""
import io, json, re, sys, zipfile
from pathlib import Path

CLIENT = Path(__file__).resolve().parent
BUILTIN = {"minecraft": "1.21.11", "fabricloader": "0.19.5", "java": "21"}
Version = tuple[tuple[int, ...], bool]  # (numeric parts, is_prerelease)


def parse_version(text: str) -> Version:
    core = text.split("+")[0]
    release, _, pre = core.partition("-")
    nums = tuple(int(p) if p.isdigit() else 0 for p in release.split(".") if p not in ("x", "X", "*"))
    return nums, bool(pre.strip("-"))


def cmp(a: Version, b: Version) -> int:
    (an, ap), (bn, bp) = a, b
    width = max(len(an), len(bn))
    an, bn = an + (0,) * (width - len(an)), bn + (0,) * (width - len(bn))
    if an != bn:
        return -1 if an < bn else 1
    return (ap and not bp) * -1 + (bp and not ap) * 1


def match_term(have: str, term: str) -> bool:
    m = re.match(r"(>=|<=|>|<|=|~|\^)?(.*)", term)
    op, want = m.group(1) or "=", m.group(2)
    if want in ("*", ""):
        return True
    h, w = parse_version(have), parse_version(want)
    wild = re.search(r"(^|\.)[xX*]($|\.)", want)
    if wild:  # 1.21.x
        return h[0][: len(w[0])] == w[0]
    c = cmp(h, w)
    if op == ">=":
        return c >= 0
    if op == "<=":
        return c <= 0
    if op == ">":
        return c > 0
    if op == "<":
        return c < 0
    if op == "~":
        return c >= 0 and h[0][: max(len(w[0]) - 1, 1)] == w[0][: max(len(w[0]) - 1, 1)]
    if op == "^":
        return c >= 0 and h[0][:1] == w[0][:1]
    return c == 0


def satisfies(have: str, req: str | list[str]) -> bool:
    options = [req] if isinstance(req, str) else req
    return any(all(match_term(have, t) for t in opt.split()) for opt in options)


def read_mods(jar_bytes: bytes, origin: str, out: list[dict]) -> None:
    with zipfile.ZipFile(io.BytesIO(jar_bytes)) as z:
        if "fabric.mod.json" not in z.namelist():
            return
        meta = json.loads(z.read("fabric.mod.json"), strict=False)
        meta["_origin"] = origin
        out.append(meta)
        for nested in meta.get("jars", []):
            read_mods(z.read(nested["file"]), f"{origin} > {nested['file'].split('/')[-1]}", out)


def check(instance: Path) -> list[str]:
    mods: list[dict] = []
    for jar in sorted((instance / "mods").glob("*.jar")):
        read_mods(jar.read_bytes(), jar.name, mods)
    present = dict(BUILTIN)
    problems = []
    for m in mods:
        if m["id"] in present and m["id"] not in BUILTIN and " > " not in m["_origin"]:
            problems.append(f"duplicate id {m['id']} ({m['_origin']})")
        present.setdefault(m["id"], m["version"])
        for alias in m.get("provides", []):
            present.setdefault(alias, m["version"])
    for m in mods:
        # Loader drops nested mods whose deps fail unless something requires them, so only note those
        tag = "note (nested, Loader skips it)" if " > " in m["_origin"] else ""
        for dep, req in m.get("depends", {}).items():
            if dep not in present:
                problems.append(f"{tag or 'MISSING'} {dep} {req}  needed by {m['id']} ({m['_origin']})")
            elif not satisfies(present[dep], req):
                problems.append(f"{tag or 'VERSION'} {dep} {present[dep]} !~ {req}  needed by {m['id']}")
        for kind in ("breaks", "conflicts"):
            for dep, req in m.get(kind, {}).items():
                if dep in present and satisfies(present[dep], req):
                    problems.append(f"{kind.upper()} {m['id']} {kind} {dep} {present[dep]} (rule {req})")
    top = [m for m in mods if " > " not in m["_origin"]]
    print(f"{instance.name}: {len(top)} top-level mods, {len(mods)} incl. nested")
    return problems


if __name__ == "__main__":
    names = sys.argv[1:] or ["sodium-min", "vulkan-min", "sodium-full"]
    failed = False
    for name in names:
        problems = check(CLIENT / name)
        failed |= any(not p.startswith("note") for p in problems)
        print("  OK: no missing deps or mismatches" if not problems else "\n".join("  " + p for p in problems))
    sys.exit(failed)
