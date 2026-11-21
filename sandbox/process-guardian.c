#define _GNU_SOURCE
#include <dirent.h>
#include <errno.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/prctl.h>
#include <sys/types.h>
#include <sys/wait.h>
#include <unistd.h>

static volatile sig_atomic_t stopping = 0;
static void stop(int signal) { (void)signal; stopping = 1; }

static void kill_children(pid_t parent) {
    DIR *proc = opendir("/proc");
    if (!proc) return;
    struct dirent *entry;
    while ((entry = readdir(proc))) {
        char *end;
        long pid = strtol(entry->d_name, &end, 10);
        if (*end || pid <= 1 || pid == getpid()) continue;
        char path[64], line[512];
        snprintf(path, sizeof(path), "/proc/%ld/status", pid);
        FILE *file = fopen(path, "r");
        if (!file) continue;
        long ppid = -1;
        while (fgets(line, sizeof(line), file)) {
            if (sscanf(line, "PPid: %ld", &ppid) == 1) break;
        }
        fclose(file);
        if (ppid == parent) {
            kill((pid_t)pid, SIGSTOP);
            kill_children((pid_t)pid);
            kill((pid_t)pid, SIGKILL);
        }
    }
    closedir(proc);
}

/* The children of this process: what the command left running, which the subreaper adopted. */
static int list_children(pid_t parent, long *pids, int max) {
    DIR *proc = opendir("/proc");
    if (!proc) return 0;
    int count = 0;
    struct dirent *entry;
    while ((entry = readdir(proc))) {
        char *end;
        long pid = strtol(entry->d_name, &end, 10);
        if (*end || pid <= 1) continue;
        char path[64], line[512];
        snprintf(path, sizeof(path), "/proc/%ld/status", pid);
        FILE *file = fopen(path, "r");
        if (!file) continue;
        long ppid = -1;
        while (fgets(line, sizeof(line), file)) {
            if (sscanf(line, "PPid: %ld", &ppid) == 1) break;
        }
        fclose(file);
        if (ppid == parent && count < max) pids[count++] = pid;
    }
    closedir(proc);
    return count;
}

/* The command's own process has ended. Whatever it left running (started with & or nohup, or detached) stays: say so on stdout, one line, then wait until it is gone or the guardian is told to stop. */
static void keep_survivors(int result) {
    while (waitpid(-1, NULL, WNOHANG) > 0) {}
    long pids[32];
    int count = list_children(getpid(), pids, 32);
    if (count == 0) return;
    char line[512];
    int length = snprintf(line, sizeof(line), "lamo-guardian-left %d", result);
    for (int i = 0; i < count && length < (int)sizeof(line) - 24; i++) length += snprintf(line + length, sizeof(line) - length, " %ld", pids[i]);
    line[length++] = '\n';
    if (write(STDOUT_FILENO, line, length) < 0) {}
    while (!stopping) {
        pid_t ended = waitpid(-1, NULL, WNOHANG);
        if (ended > 0) continue;
        if (ended < 0 && errno != EINTR) break;
        usleep(10000);
    }
}

int main(int argc, char **argv) {
    if (argc < 2) return 127;
    if (strcmp(argv[1], "--init") == 0) {
        if (argc < 3) return 127;
        pid_t server = fork();
        if (server < 0) return 127;
        if (server == 0) { execvp(argv[2], argv + 2); _exit(127); }
        int status;
        for (;;) {
            pid_t ended = waitpid(-1, &status, 0);
            if (ended == server) return WIFEXITED(status) ? WEXITSTATUS(status) : 128 + WTERMSIG(status);
            if (ended < 0 && errno != EINTR) return 127;
        }
    }
    /* Upstream kills the wrapper's process group. The session-separated subreaper
       survives that kill, receives PDEATHSIG, then kills and reaps its descendants. */
    pid_t wrapper = getpid();
    pid_t guardian = fork();
    if (guardian < 0) return 127;
    if (guardian > 0) {
        int status;
        while (waitpid(guardian, &status, 0) < 0) if (errno != EINTR) return 127;
        return WIFEXITED(status) ? WEXITSTATUS(status) : 128 + WTERMSIG(status);
    }
    if (setsid() < 0 || prctl(PR_SET_CHILD_SUBREAPER, 1) < 0) return 127;
    struct sigaction action = { .sa_handler = stop };
    sigemptyset(&action.sa_mask);
    sigaction(SIGTERM, &action, NULL);
    if (prctl(PR_SET_PDEATHSIG, SIGTERM) < 0) return 127;
    if (getppid() != wrapper) stopping = 1;
    if (stopping) return 128 + SIGTERM;
    pid_t child = fork();
    if (child < 0) return 127;
    if (child == 0) {
        signal(SIGTERM, SIG_DFL);
        execvp(argv[1], argv + 1);
        _exit(127);
    }
    int status = 0, result = 0;
    while (!stopping) {
        pid_t ended = waitpid(child, &status, WNOHANG);
        if (ended == child) {
            result = WIFEXITED(status) ? WEXITSTATUS(status) : 128 + WTERMSIG(status);
            break;
        }
        if (ended < 0 && errno != EINTR) break;
        usleep(10000);
    }
    if (stopping) result = 128 + SIGTERM;
    else keep_survivors(result);
    do {
        kill_children(getpid());
        while (waitpid(-1, NULL, WNOHANG) > 0) {}
        if (waitpid(-1, NULL, WNOHANG) < 0 && errno == ECHILD) break;
        usleep(10000);
    } while (1);
    return result;
}
