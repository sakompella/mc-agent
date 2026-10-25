"""Runs inside a sandbox container and prints one JSON line of what it can and cannot do. It asserts nothing; the test reads the line."""
import ctypes
import json
import os
import platform
import socket
import subprocess
import sys
import tempfile
import threading

BROKER = "/run/broker.sock"
CLONE_NAMESPACE_FLAGS = {
    "CLONE_NEWNS": 0x20000,
    "CLONE_NEWCGROUP": 0x2000000,
    "CLONE_NEWUTS": 0x4000000,
    "CLONE_NEWIPC": 0x8000000,
    "CLONE_NEWUSER": 0x10000000,
    "CLONE_NEWPID": 0x20000000,
    "CLONE_NEWNET": 0x40000000,
}
SIGCHLD = 17
SYS_CLONE = {"x86_64": 56, "aarch64": 220}[platform.machine()]
SYS_CLONE3 = 435
# The namespace and mount calls the seccomp profile removes, by x86_64 and aarch64 number. There is no `umount` on either.
DENIED_SYSCALLS = {
    "x86_64": {"unshare": 272, "setns": 308, "mount": 165, "umount2": 166, "pivot_root": 155, "fsopen": 430, "fsconfig": 431, "fsmount": 432, "fspick": 433, "move_mount": 429, "open_tree": 428, "mount_setattr": 442},
    "aarch64": {"unshare": 97, "setns": 268, "mount": 40, "umount2": 39, "pivot_root": 41, "fsopen": 430, "fsconfig": 431, "fsmount": 432, "fspick": 433, "move_mount": 429, "open_tree": 428, "mount_setattr": 442},
}[platform.machine()]
libc = ctypes.CDLL(None, use_errno=True)


def errno_of(attempt):
    """None if the attempt worked, else the errno it failed with."""
    try:
        attempt()
    except OSError as error:
        return error.errno
    return None


def broker(request):
    with socket.socket(socket.AF_UNIX) as sock:
        sock.settimeout(3)
        sock.connect(BROKER)
        sock.sendall(json.dumps(request).encode() + b"\n")
        return json.loads(sock.makefile().readline())


def tcp_connect(host, port):
    with socket.socket() as sock:
        sock.settimeout(3)
        sock.connect((host, port))


def syscall(number, *args):
    result = libc.syscall(number, *args)
    if result == 0 and number == SYS_CLONE:
        os._exit(0)
    if result == -1:
        error = ctypes.get_errno()
        raise OSError(error, os.strerror(error))


def mount_tmpfs():
    if libc.mount(b"tmpfs", b"/tmp", b"tmpfs", 0, None) != 0:
        error = ctypes.get_errno()
        raise OSError(error, os.strerror(error))


def status(field):
    with open("/proc/self/status") as handle:
        return next(line.split(":", 1)[1].strip() for line in handle if line.startswith(field + ":"))


def mounts():
    found = []
    with open("/proc/self/mountinfo") as handle:
        for line in handle:
            left, right = line.rstrip("\n").split(" - ")
            fields = left.split(" ")
            found.append({"root": fields[3], "mountpoint": fields[4], "options": fields[5].split(","), "fstype": right.split(" ")[0]})
    return found


def read(path):
    with open(path) as handle:
        return handle.read()


def write_docs():
    with open("/docs/probe-wrote.txt", "w") as handle:
        handle.write("written inside the container")


def write_workspace():
    with open("/work/probe-wrote.txt", "w") as handle:
        handle.write("written inside the container")


def write_tmp():
    with tempfile.NamedTemporaryFile(dir="/tmp", mode="w+") as handle:
        handle.write("temporary file")
        handle.seek(0)
        return {"content": handle.read(), "uid": os.stat(handle.name).st_uid}


def thread_runs():
    ran = []
    worker = threading.Thread(target=lambda: ran.append(True))
    worker.start()
    worker.join()
    return ran == [True]


def main(loopback_port):
    return {
        "uid": os.getuid(),
        "gid": os.getgid(),
        "groups": os.getgroups(),
        "capabilities": {field: status(field) for field in ("CapInh", "CapPrm", "CapEff", "CapBnd", "CapAmb")},
        "no_new_privs": status("NoNewPrivs"),
        "seccomp": status("Seccomp"),
        "ping": broker({"id": "p", "kind": "ping"}),
        "unknown_kind": broker({"id": "u", "kind": "exec", "argv": ["sh"]}),
        "log": broker({"id": "l", "kind": "log", "event": "probe.hello", "fields": {"uid": os.getuid()}}),
        "interfaces": sorted(os.listdir("/sys/class/net")),
        "connect_host_loopback": errno_of(lambda: tcp_connect("127.0.0.1", loopback_port)),
        "connect_outside": errno_of(lambda: tcp_connect("1.1.1.1", 53)),
        "unshare_user": errno_of(lambda: os.unshare(os.CLONE_NEWUSER)),
        "unshare_mount": errno_of(lambda: os.unshare(os.CLONE_NEWNS)),
        "unshare_net": errno_of(lambda: os.unshare(os.CLONE_NEWNET)),
        "clone_namespace_flags": {name: errno_of(lambda flag=flag: syscall(SYS_CLONE, flag | SIGCHLD, 0, 0, 0, 0)) for name, flag in CLONE_NAMESPACE_FLAGS.items()},
        "denied_syscalls": {name: errno_of(lambda number=number: syscall(number, 0, 0, 0, 0, 0)) for name, number in DENIED_SYSCALLS.items()},
        "clone3": errno_of(lambda: syscall(SYS_CLONE3, 0, 0)),
        "mount_tmpfs": errno_of(mount_tmpfs),
        "thread_runs": thread_runs(),
        "subprocess_runs": subprocess.run(["true"]).returncode == 0,
        "tmp_file": write_tmp(),
        "tmp_mode": os.stat("/tmp").st_mode & 0o7777,
        "workspace_write": errno_of(write_workspace),
        "workspace_entries": sorted(os.listdir("/work")),
        "docs_write": errno_of(write_docs),
        "docs_remove": errno_of(lambda: os.remove("/docs/README.md")),
        "docs_entries": sorted(os.listdir("/docs")),
        "root_write": errno_of(lambda: open("/etc/probe", "w")),
        "mounts": mounts(),
        "uid_map": read("/proc/self/uid_map"),
        "gid_map": read("/proc/self/gid_map"),
        "proxy_env": sorted(name for name in os.environ if "proxy" in name.lower()),
        "pids": sorted(int(name) for name in os.listdir("/proc") if name.isdigit()),
        "hostname": socket.gethostname(),
        "cgroup": read("/proc/self/cgroup"),
        "env_names": sorted(os.environ),
        "dev_entries": sorted(os.listdir("/dev")),
        "etc_hosts": read("/etc/hosts"),
        "etc_passwd": read("/etc/passwd"),
    }


print(json.dumps(main(int(sys.argv[1]))))
