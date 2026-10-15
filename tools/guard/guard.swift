// guard: run one command in its own process group and SIGKILL it the moment it shows itself on screen.
//
// Usage: guard --deadline-ms N [--sample-ms P] [--handshake-file PATH --handshake-ms M] [--log PATH] -- <cmd...>
//
// --deadline-ms 0 means no deadline; every breach check stays on. --sample-ms sets the tick (default 10).
//
// Plain CLI: it never creates an NSApplication, never runs NSApp, never activates anything.
// It only reads NSWorkspace (frontmost app) and CGWindowList (window metadata).
// A failed window list is logged and counted, not a breach; a failed process list still is.

import AppKit
import CoreGraphics
import Darwin
import Foundation

enum Exit: Int32 {
    case childExitedZero = 0
    case childExitedNonZero = 10
    case deadline = 20
    case frontmost = 30
    case visibleWindow = 31
    case samplingError = 32
    case handshakeTimeout = 33
    case interrupted = 34
    case usage = 2
    case spawnFailed = 3
}

struct Options {
    var deadlineMs: Int?  // nil: run until the child exits or a breach
    var sampleMs: Int
    var handshakeFile: String?
    var handshakeMs: Int?
    var logPath: String?
    var command: [String]
}

func parseOptions(_ args: [String]) -> Options? {
    guard let sep = args.firstIndex(of: "--"), sep + 1 < args.count else { return nil }
    var deadline: Int?, sample = 10, hsFile: String?, hsMs: Int?, log: String?
    var i = 0
    let flags = Array(args[..<sep])
    while i < flags.count {
        guard i + 1 < flags.count else { return nil }
        let value = flags[i + 1]
        switch flags[i] {
        case "--deadline-ms": deadline = Int(value)
        case "--sample-ms": sample = Int(value) ?? 0
        case "--handshake-file": hsFile = value
        case "--handshake-ms": hsMs = Int(value)
        case "--log": log = value
        default: return nil
        }
        i += 2
    }
    guard let d = deadline, d >= 0, sample >= 1 else { return nil }
    if (hsFile == nil) != (hsMs == nil) { return nil }
    if let m = hsMs, m <= 0 { return nil }
    return Options(deadlineMs: d == 0 ? nil : d, sampleMs: sample, handshakeFile: hsFile, handshakeMs: hsMs, logPath: log,
                   command: Array(args[(sep + 1)...]))
}

// MARK: process tree

struct ProcEntry { let pid: pid_t; let ppid: pid_t; let pgid: pid_t }

func allProcesses() -> [ProcEntry]? {
    var mib: [Int32] = [CTL_KERN, KERN_PROC, KERN_PROC_ALL, 0]
    var size = 0
    guard sysctl(&mib, 4, nil, &size, nil, 0) == 0 else { return nil }
    size += size / 4
    let count = size / MemoryLayout<kinfo_proc>.stride
    var buf = [kinfo_proc](repeating: kinfo_proc(), count: count)
    guard sysctl(&mib, 4, &buf, &size, nil, 0) == 0 else { return nil }
    return buf.prefix(size / MemoryLayout<kinfo_proc>.stride).map {
        ProcEntry(pid: $0.kp_proc.p_pid, ppid: $0.kp_eproc.e_ppid, pgid: $0.kp_eproc.e_pgid)
    }
}

/// The target's tree: everything in its process group, plus descendants of the root that left the group.
func processTree(root: pid_t, pgid: pid_t) -> Set<pid_t>? {
    guard let procs = allProcesses() else { return nil }
    var tree: Set<pid_t> = [root]
    for p in procs where p.pgid == pgid { tree.insert(p.pid) }
    var grew = true
    while grew {
        grew = false
        for p in procs where !tree.contains(p.pid) && tree.contains(p.ppid) && p.ppid > 1 {
            tree.insert(p.pid); grew = true
        }
    }
    return tree
}

// MARK: windows

struct WindowInfo: Equatable {
    let id: Int, pid: Int, layer: Int, alpha: Double, onscreen: Bool
    let x: Double, y: Double, w: Double, h: Double
    var json: [String: Any] {
        ["id": id, "pid": pid, "layer": layer, "alpha": alpha, "onscreen": onscreen,
         "x": x, "y": y, "w": w, "h": h]
    }
}

func windows(_ option: CGWindowListOption, owners: Set<pid_t>) -> [WindowInfo]? {
    guard let raw = CGWindowListCopyWindowInfo(option, kCGNullWindowID) as? [[String: Any]] else { return nil }
    return raw.compactMap { w in
        guard let pid = (w[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value, owners.contains(pid) else { return nil }
        let b = w[kCGWindowBounds as String] as? [String: Any] ?? [:]
        func num(_ d: [String: Any], _ k: String) -> Double { (d[k] as? NSNumber)?.doubleValue ?? 0 }
        return WindowInfo(
            id: (w[kCGWindowNumber as String] as? NSNumber)?.intValue ?? -1,
            pid: Int(pid),
            layer: (w[kCGWindowLayer as String] as? NSNumber)?.intValue ?? 0,
            alpha: num(w, kCGWindowAlpha as String),
            onscreen: (w[kCGWindowIsOnscreen as String] as? NSNumber)?.boolValue ?? false,
            x: num(b, "X"), y: num(b, "Y"), w: num(b, "Width"), h: num(b, "Height"))
    }
}

// MARK: output

final class Log {
    private let handle: FileHandle?
    private let start: Date
    private let capBytes = 20_000_000  // long runs: past this, only breaches and the summary are logged
    private var written = 0
    init(path: String?, start: Date) {
        self.start = start
        if let path {
            FileManager.default.createFile(atPath: path, contents: nil)
            handle = FileHandle(forWritingAtPath: path)
        } else { handle = nil }
    }
    func write(_ event: String, _ fields: [String: Any] = [:]) {
        var line = fields
        line["event"] = event
        line["t_ms"] = Int(Date().timeIntervalSince(start) * 1000)
        guard let data = try? JSONSerialization.data(withJSONObject: line, options: [.sortedKeys]) else { return }
        let critical = ["breach", "summary", "child_exited", "window_list_failed", "power_off", "session_resigned", "session_active"]
            .contains(event)
        if written > capBytes && !critical { return }
        handle?.write(data + Data("\n".utf8))
        written += data.count + 1
        if written > capBytes && !critical { handle?.write(Data("{\"event\":\"log_capped\"}\n".utf8)) }
    }
}

func printJSON(_ obj: [String: Any]) {
    let data = (try? JSONSerialization.data(withJSONObject: obj, options: [.sortedKeys, .prettyPrinted])) ?? Data()
    FileHandle.standardOutput.write(data + Data("\n".utf8))
}

// MARK: signals (so Ctrl-C on the guard never orphans the target)

var targetPgid: pid_t = 0
var interrupted: sig_atomic_t = 0
func onSignal(_: Int32) {
    if targetPgid > 0 { kill(-targetPgid, SIGKILL) }
    interrupted = 1
}

// MARK: main

guard let opts = parseOptions(Array(CommandLine.arguments.dropFirst())) else {
    FileHandle.standardError.write(Data("usage: guard --deadline-ms N [--sample-ms P] [--handshake-file PATH --handshake-ms M] [--log PATH] -- <cmd...>\n".utf8))
    exit(Exit.usage.rawValue)
}

let start = Date()
let log = Log(path: opts.logPath, start: start)
if let hs = opts.handshakeFile { unlink(hs) }  // a stale handshake must never count

signal(SIGINT, onSignal)
signal(SIGTERM, onSignal)
signal(SIGHUP, onSignal)

var attr: posix_spawnattr_t? = nil
posix_spawnattr_init(&attr)
posix_spawnattr_setflags(&attr, Int16(POSIX_SPAWN_SETPGROUP))
posix_spawnattr_setpgroup(&attr, 0)
var childPid: pid_t = 0
let cArgs: [UnsafeMutablePointer<CChar>?] = opts.command.map { strdup($0) } + [nil]
let spawnErr = posix_spawnp(&childPid, opts.command[0], nil, &attr, cArgs, environ)
posix_spawnattr_destroy(&attr)
guard spawnErr == 0 else {
    printJSON(["result": "spawn_failed", "errno": Int(spawnErr), "command": opts.command])
    exit(Exit.spawnFailed.rawValue)
}
targetPgid = childPid
log.write("spawned", ["pid": Int(childPid), "pgid": Int(childPid), "command": opts.command])

var everSeen: Set<pid_t> = [childPid]
func killEverything() {
    kill(-targetPgid, SIGKILL)
    if let tree = processTree(root: childPid, pgid: targetPgid) {
        for p in tree { kill(p, SIGKILL) }
    }
}

var knownWindows: [Int: WindowInfo] = [:]
var firstSeen: [[String: Any]] = []
var maxWindows = 0
var maxTree = 1
var handshakeAtMs: Int?
var lastFrontmost: pid_t = -1
var samples = 0
var outcome: Exit?
var reason = ""
var detail: [String: Any] = [:]
var childStatus: Int32?
var powerOffSeen = false
var windowListFailures = 0  // ticks whose window list failed
var windowListFailureStreaks = 0  // runs of consecutive failed ticks
var windowListFailing = false

func elapsedMs() -> Int { Int(Date().timeIntervalSince(start) * 1000) }

func breach(_ code: Exit, _ why: String, _ info: [String: Any] = [:]) {
    killEverything()
    outcome = code; reason = why; detail = info
    log.write("breach", ["reason": why, "detail": info])
}

// Session and power notices explain a window list that fails because the Mac is logging out or restarting.
let workspaceNotices: [(Notification.Name, String)] = [
    (NSWorkspace.willPowerOffNotification, "power_off"),
    (NSWorkspace.sessionDidResignActiveNotification, "session_resigned"),
    (NSWorkspace.sessionDidBecomeActiveNotification, "session_active"),
]
for (name, event) in workspaceNotices {
    NSWorkspace.shared.notificationCenter.addObserver(forName: name, object: nil, queue: .main) { _ in
        if event == "power_off" { powerOffSeen = true }
        log.write(event)
    }
}

/// The login session's on-console flag, or NSNull when there is no session dictionary.
func sessionOnConsole() -> Any {
    let session = CGSessionCopyCurrentDictionary() as? [String: Any]
    return session?[kCGSessionOnConsoleKey as String] ?? NSNull()
}

let samplePeriod = Double(opts.sampleMs) / 1000
let fullWindowScanEvery = 10  // the all-windows scan is slow; on-screen windows are checked every tick
var nextTick = Date()
var sampleNanosTotal: UInt64 = 0
var sampleNanosMax: UInt64 = 0
// Test builds only (swiftc -D GUARD_TEST_HOOKS): GUARD_FAIL_WINDOW_LIST_SAMPLES="A-B" fails the on-screen window
// list on samples A through B. The macOS call almost never fails on demand, so this is the only way to run
// the real loop through a failure. A production build has no hook.
#if GUARD_TEST_HOOKS
let injectedWindowListFailures: ClosedRange<Int>? = {
    let bounds = (ProcessInfo.processInfo.environment["GUARD_FAIL_WINDOW_LIST_SAMPLES"] ?? "").split(separator: "-").compactMap { Int($0) }
    return bounds.count == 2 && bounds[0] <= bounds[1] ? bounds[0]...bounds[1] : nil
}()
#else
let injectedWindowListFailures: ClosedRange<Int>? = nil
#endif
let heartbeatEveryMs = 300_000
var lastHeartbeatMs = 0
while outcome == nil {
    nextTick = max(nextTick.addingTimeInterval(samplePeriod), Date())
    // Spinning the run loop lets NSWorkspace refresh frontmostApplication; it may return early.
    RunLoop.current.run(mode: .default, before: nextTick)
    let wait = nextTick.timeIntervalSinceNow
    if wait > 0 { usleep(useconds_t(wait * 1_000_000)) }
    let sampleStart = DispatchTime.now().uptimeNanoseconds
    defer {
        let took = DispatchTime.now().uptimeNanoseconds - sampleStart
        sampleNanosTotal += took; sampleNanosMax = max(sampleNanosMax, took)
    }
    samples += 1

    if interrupted != 0 { breach(.interrupted, "guard_interrupted"); break }

    var status: Int32 = 0
    if waitpid(childPid, &status, WNOHANG) == childPid {
        childStatus = status
        killEverything()  // reap stragglers left in the group
        let exitedZero = (status & 0x7f) == 0 && ((status >> 8) & 0xff) == 0
        outcome = exitedZero ? .childExitedZero : .childExitedNonZero
        reason = "child_exited"
        log.write("child_exited", ["status": Int(status)])
        break
    }

    guard let tree = processTree(root: childPid, pgid: targetPgid) else {
        breach(.samplingError, "process_list_failed"); break
    }
    let newPids = tree.subtracting(everSeen)
    if !newPids.isEmpty { log.write("processes", ["new": newPids.map(Int.init).sorted()]) }
    everSeen.formUnion(tree)
    maxTree = max(maxTree, tree.count)

    let front = NSWorkspace.shared.frontmostApplication?.processIdentifier ?? -1
    if front != lastFrontmost { log.write("frontmost", ["pid": Int(front)]); lastFrontmost = front }
    if tree.contains(front) { breach(.frontmost, "target_frontmost", ["pid": Int(front)]); break }

    let fullScan = samples % fullWindowScanEvery == 1
    let onscreen = injectedWindowListFailures?.contains(samples) == true
        ? nil : windows([.optionOnScreenOnly, .excludeDesktopElements], owners: tree)
    let all = fullScan ? windows(.optionAll, owners: tree) : []
    if let all {
        maxWindows = max(maxWindows, all.count)
        for w in all where knownWindows[w.id] != w {
            let isNew = knownWindows[w.id] == nil
            knownWindows[w.id] = w
            log.write(isNew ? "window_new" : "window_changed", w.json)
            if isNew { firstSeen.append(w.json.merging(["t_ms": elapsedMs()]) { a, _ in a }) }
        }
    }
    // Whatever list succeeded is still checked for a visible window.
    if let shown = ((onscreen ?? []) + (all ?? []).filter(\.onscreen)).first(where: { $0.w > 0 && $0.h > 0 }) {
        breach(.visibleWindow, "onscreen_window", shown.json); break
    }
    if onscreen != nil && all != nil {
        windowListFailing = false
    } else {
        // Not a breach: nothing was seen on screen. Log the first failure of a run; the summary counts the rest.
        windowListFailures += 1
        if !windowListFailing {
            windowListFailing = true
            windowListFailureStreaks += 1
            log.write("window_list_failed", ["session_on_console": sessionOnConsole(), "power_off_seen": powerOffSeen])
        }
    }

    let now = elapsedMs()
    if let hs = opts.handshakeFile, handshakeAtMs == nil {
        if access(hs, F_OK) == 0 {
            handshakeAtMs = now; log.write("handshake", ["path": hs])
        } else if let limit = opts.handshakeMs, now >= limit {
            breach(.handshakeTimeout, "handshake_missing", ["path": hs]); break
        }
    }
    if now - lastHeartbeatMs >= heartbeatEveryMs {
        lastHeartbeatMs = now
        log.write("heartbeat", ["samples": samples, "tree": tree.count, "windows": maxWindows,
                                "sample_ms_mean": Double(sampleNanosTotal) / Double(samples) / 1e6])
    }
    if let deadline = opts.deadlineMs, now >= deadline {
        log.write("deadline", [:])
        kill(-targetPgid, SIGTERM)
        let termAt = Date()
        var st: Int32 = 0
        while Date().timeIntervalSince(termAt) < 2.0 && waitpid(childPid, &st, WNOHANG) != childPid {
            usleep(10_000)
        }
        killEverything()
        outcome = .deadline; reason = "deadline"
    }
}

var st: Int32 = 0
_ = waitpid(childPid, &st, 0)
if childStatus == nil { childStatus = st }

let summary: [String: Any] = [
    "result": reason,
    "exit_code": Int(outcome!.rawValue),
    "breach": [Exit.frontmost, .visibleWindow, .samplingError, .handshakeTimeout, .interrupted].contains(outcome!),
    "detail": detail,
    "pid": Int(childPid),
    "pgid": Int(targetPgid),
    "child_wait_status": Int(childStatus ?? -1),
    "duration_ms": elapsedMs(),
    "handshake_ms": handshakeAtMs as Any? ?? NSNull(),
    "samples": samples,
    "sample_ms_mean": samples > 0 ? Double(sampleNanosTotal) / Double(samples) / 1e6 : 0,
    "sample_ms_max": Double(sampleNanosMax) / 1e6,
    "window_list_failures": windowListFailures,
    "window_list_failure_streaks": windowListFailureStreaks,
    "max_windows": maxWindows,
    "max_tree": maxTree,
    "first_seen_windows": firstSeen,
    "pids_seen": everSeen.map(Int.init).sorted(),
]
log.write("summary", summary)
printJSON(summary)
exit(outcome!.rawValue)
