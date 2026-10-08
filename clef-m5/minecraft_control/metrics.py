"""Environment, memory and latency measurements for the benchmark scripts (macOS only)."""

from __future__ import annotations

import importlib.metadata
import json
import os
import platform
import re
import subprocess
from pathlib import Path

import numpy as np
import psutil

PACKAGES = ("mlx", "mlx-metal", "mlx-vlm", "mlx-lm", "transformers", "huggingface_hub", "pillow", "numpy")


def _run(*cmd: str) -> str:
    try:
        return subprocess.run(cmd, capture_output=True, text=True, timeout=60).stdout.strip()
    except (OSError, subprocess.TimeoutExpired) as error:
        return f"unavailable: {error}"


def _sysctl(name: str) -> str:
    return _run("sysctl", "-n", name)


def _version(package: str) -> str | None:
    try:
        return importlib.metadata.version(package)
    except importlib.metadata.PackageNotFoundError:
        return None


def _git_commit(repo: Path) -> dict:
    commit = _run("git", "-C", str(repo), "rev-parse", "HEAD")
    dirty = bool(_run("git", "-C", str(repo), "status", "--porcelain", "--untracked-files=no"))
    return {"commit": commit or None, "dirty": dirty}


def system_info(model_path: Path, repo_root: Path) -> dict:
    import mlx.core as mx

    from minecraft_control.clef_runtime import MODEL_REPO, MODEL_REVISION

    chip = _sysctl("machdep.cpu.brand_string")
    gpu = _run("system_profiler", "SPDisplaysDataType")
    gpu_cores = re.search(r"Total Number of Cores:\s*(\d+)", gpu)
    config = json.loads((model_path / "config.json").read_text())
    return {
        "macos": _run("sw_vers", "-productVersion"),
        "macos_build": _run("sw_vers", "-buildVersion"),
        "hardware_model": _sysctl("hw.model"),
        "chip": chip,
        "chip_is_base_m5": chip == "Apple M5",
        "cpu_cores": {"performance": _sysctl("hw.perflevel0.physicalcpu"), "efficiency": _sysctl("hw.perflevel1.physicalcpu")},
        "gpu_cores": int(gpu_cores.group(1)) if gpu_cores else None,
        "physical_memory_bytes": int(_sysctl("hw.memsize")),
        "python": platform.python_version(),
        "packages": {p: _version(p) for p in PACKAGES},
        "mlx_default_device": str(mx.default_device()),
        "mlx_device_info": {k: v for k, v in mx.device_info().items()},
        "model_repo": MODEL_REPO,
        "model_revision": MODEL_REVISION,
        "model_quantization": config.get("quantization"),
        "model_download_bytes": sum(f.stat().st_size for f in model_path.iterdir() if f.is_file()),
        "benchmark_git": _git_commit(repo_root),
    }


def _vm_stat() -> dict[str, int]:
    text = _run("vm_stat")
    page = int(re.search(r"page size of (\d+) bytes", text).group(1))
    pages = {k.strip(): int(v.strip().rstrip(".")) for k, v in re.findall(r"^([^:]+):\s+(\d+)\.?$", text, re.M)}
    wanted = {
        "free": "Pages free",
        "active": "Pages active",
        "inactive": "Pages inactive",
        "wired": "Pages wired down",
        "compressed": "Pages occupied by compressor",
        "file_backed": "File-backed pages",
    }
    out = {f"{name}_bytes": pages[key] * page for name, key in wanted.items() if key in pages}
    out["swapins"] = pages.get("Swapins", 0)
    out["swapouts"] = pages.get("Swapouts", 0)
    return out


def _swap_used_bytes() -> int:
    used = re.search(r"used = ([\d.]+)M", _sysctl("vm.swapusage"))
    return int(float(used.group(1)) * 2**20) if used else 0


def _memory_free_percent() -> int | None:
    found = re.search(r"free percentage: (\d+)%", _run("memory_pressure", "-Q"))
    return int(found.group(1)) if found else None


def _footprint_bytes(pid: int) -> int | None:
    """Physical footprint (what Activity Monitor calls Memory), includes Metal buffers."""
    found = re.search(r"Footprint:\s*([\d.]+)\s*([KMG])B", _run("footprint", "-p", str(pid)))
    if not found:
        return None
    return int(float(found.group(1)) * {"K": 2**10, "M": 2**20, "G": 2**30}[found.group(2)])


def largest_processes(count: int = 6) -> list[dict]:
    """Biggest resident processes on the machine, to show what else competes for the 16 GB."""
    procs = []
    for p in psutil.process_iter(["name", "memory_info"]):
        info = p.info.get("memory_info")
        if info is not None:
            procs.append({"pid": p.pid, "name": p.info["name"], "rss_bytes": info.rss})
    return sorted(procs, key=lambda p: -p["rss_bytes"])[:count]


def memory_snapshot(label: str) -> dict:
    """Process and system memory right now. MLX counters are included once mlx is imported."""
    pid = os.getpid()
    snap = {
        "label": label,
        "process_rss_bytes": psutil.Process(pid).memory_info().rss,
        "process_footprint_bytes": _footprint_bytes(pid),
        "swap_used_bytes": _swap_used_bytes(),
        "memory_free_percent": _memory_free_percent(),
        "pressure_level": int(_sysctl("kern.memorystatus_vm_pressure_level") or 0),  # 1 normal, 2 warn, 4 critical
        "thermal": _run("pmset", "-g", "therm"),
        "vm_stat": _vm_stat(),
        "largest_processes": largest_processes(),
    }
    import sys

    if "mlx.core" in sys.modules:
        import mlx.core as mx

        snap["mlx_active_bytes"] = mx.get_active_memory()
        snap["mlx_peak_bytes"] = mx.get_peak_memory()
        snap["mlx_cache_bytes"] = mx.get_cache_memory()
    return snap


def latency_stats(seconds: list[float]) -> dict:
    ms = np.asarray(seconds) * 1000.0
    p50 = float(np.percentile(ms, 50))
    return {
        "n": int(ms.size),
        "mean_ms": float(ms.mean()),
        "min_ms": float(ms.min()),
        "max_ms": float(ms.max()),
        "p50_ms": p50,
        "p90_ms": float(np.percentile(ms, 90)),
        "p95_ms": float(np.percentile(ms, 95)),
        # With fewer than 100 samples p99 is just an interpolation of the top two samples.
        "p99_ms": float(np.percentile(ms, 99)),
        "p99_reliable": bool(ms.size >= 100),
        "updates_per_s_at_p50": 1000.0 / p50,
    }


def gib(n: int | None) -> float | None:
    return None if n is None else round(n / 2**30, 3)
