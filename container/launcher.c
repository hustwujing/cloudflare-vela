// The only executable with capabilities. No arguments select the jail, uid,
// environment, limits, executable or descriptors. Never install on a host.
#define _GNU_SOURCE
#include <errno.h>
#include <grp.h>
#include <limits.h>
#include <fcntl.h>
#include <sys/ioctl.h>
#include <sys/socket.h>
#include <sys/statvfs.h>
#include <linux/capability.h>
#include <sys/syscall.h>
#include <poll.h>
#include <sched.h>
#include <seccomp.h>
#include <signal.h>
#include <sys/prctl.h>
#include <sys/resource.h>
#include <sys/stat.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

#define REQUIRE(ok) do { if (!(ok)) _exit(125); } while (0)
static void limit(int key, rlim_t n) {
    const struct rlimit r = {n, n};
    REQUIRE(setrlimit(key, &r) == 0);
}

// Default deny includes sockets, signalling other processes, setpgid/setsid,
// namespace creation, ptrace, keyrings, BPF, io_uring and privileged operations.
static void filter(void) {
    scmp_filter_ctx ctx = seccomp_init(SCMP_ACT_ERRNO(EPERM));
    REQUIRE(ctx);
    const int syscalls[] = {
        SCMP_SYS(getsockname), SCMP_SYS(getpeername), SCMP_SYS(getsockopt),
        SCMP_SYS(read), SCMP_SYS(write), SCMP_SYS(close), SCMP_SYS(close_range),
        SCMP_SYS(readv), SCMP_SYS(writev), SCMP_SYS(pread64), SCMP_SYS(pwrite64),
        SCMP_SYS(preadv), SCMP_SYS(pwritev), SCMP_SYS(lseek), SCMP_SYS(sendfile),
        SCMP_SYS(copy_file_range), SCMP_SYS(fsync), SCMP_SYS(fdatasync), SCMP_SYS(flock),
        SCMP_SYS(dup), SCMP_SYS(dup2), SCMP_SYS(dup3),
        SCMP_SYS(open), SCMP_SYS(openat), SCMP_SYS(creat), SCMP_SYS(access),
        SCMP_SYS(faccessat), SCMP_SYS(faccessat2), SCMP_SYS(readlink), SCMP_SYS(readlinkat),
        SCMP_SYS(getdents), SCMP_SYS(getdents64), SCMP_SYS(stat), SCMP_SYS(lstat),
        SCMP_SYS(fstat), SCMP_SYS(newfstatat), SCMP_SYS(statx), SCMP_SYS(statfs), SCMP_SYS(fstatfs),
        SCMP_SYS(mkdir), SCMP_SYS(mkdirat), SCMP_SYS(rmdir), SCMP_SYS(rename), SCMP_SYS(renameat),
        SCMP_SYS(renameat2), SCMP_SYS(link), SCMP_SYS(linkat), SCMP_SYS(unlink), SCMP_SYS(unlinkat),
        SCMP_SYS(symlink), SCMP_SYS(symlinkat), SCMP_SYS(chmod), SCMP_SYS(fchmod), SCMP_SYS(fchmodat),
        SCMP_SYS(umask), SCMP_SYS(utime), SCMP_SYS(utimes), SCMP_SYS(utimensat),
        SCMP_SYS(truncate), SCMP_SYS(ftruncate), SCMP_SYS(chdir), SCMP_SYS(fchdir), SCMP_SYS(getcwd),
        SCMP_SYS(execve), SCMP_SYS(fork), SCMP_SYS(vfork), SCMP_SYS(exit), SCMP_SYS(exit_group),
        SCMP_SYS(wait4), SCMP_SYS(waitid), SCMP_SYS(rt_sigaction), SCMP_SYS(rt_sigprocmask),
        SCMP_SYS(rt_sigreturn), SCMP_SYS(rt_sigsuspend), SCMP_SYS(sigaltstack),
        SCMP_SYS(rt_sigpending), SCMP_SYS(rt_sigtimedwait),
        SCMP_SYS(time), SCMP_SYS(times), SCMP_SYS(gettimeofday), SCMP_SYS(clock_gettime),
        SCMP_SYS(clock_getres), SCMP_SYS(clock_nanosleep), SCMP_SYS(nanosleep),
        SCMP_SYS(alarm), SCMP_SYS(setitimer), SCMP_SYS(getitimer), SCMP_SYS(uname),
        SCMP_SYS(getuid), SCMP_SYS(getgid), SCMP_SYS(geteuid), SCMP_SYS(getegid),
        SCMP_SYS(getgroups), SCMP_SYS(getresuid), SCMP_SYS(getresgid),
        SCMP_SYS(getpid), SCMP_SYS(getppid), SCMP_SYS(gettid), SCMP_SYS(getpgrp), SCMP_SYS(getpgid),
        SCMP_SYS(getrandom), SCMP_SYS(getcpu), SCMP_SYS(getrusage), SCMP_SYS(getrlimit),
        SCMP_SYS(brk), SCMP_SYS(mmap), SCMP_SYS(munmap), SCMP_SYS(mremap),
        SCMP_SYS(mprotect), SCMP_SYS(msync), SCMP_SYS(madvise), SCMP_SYS(mincore),
        SCMP_SYS(arch_prctl), SCMP_SYS(set_tid_address), SCMP_SYS(set_robust_list),
        SCMP_SYS(futex), SCMP_SYS(rseq), SCMP_SYS(membarrier), SCMP_SYS(sched_yield),
        SCMP_SYS(sched_getaffinity), SCMP_SYS(sched_getparam), SCMP_SYS(sched_getscheduler),
        SCMP_SYS(pipe), SCMP_SYS(pipe2), SCMP_SYS(select), SCMP_SYS(pselect6), SCMP_SYS(ppoll),
        SCMP_SYS(poll), SCMP_SYS(epoll_create), SCMP_SYS(epoll_create1), SCMP_SYS(epoll_ctl),
        SCMP_SYS(epoll_wait), SCMP_SYS(epoll_pwait), SCMP_SYS(eventfd), SCMP_SYS(eventfd2),
        SCMP_SYS(inotify_init1), SCMP_SYS(inotify_add_watch), SCMP_SYS(inotify_rm_watch),
    };
    for (size_t i=0; i<sizeof syscalls / sizeof *syscalls; ++i)
        REQUIRE(seccomp_rule_add(ctx, SCMP_ACT_ALLOW, syscalls[i], 0) == 0);
    // Do not permit async signal ownership or file leases.
    const int fcntls[] = {F_DUPFD, F_DUPFD_CLOEXEC, F_GETFD, F_SETFD, F_GETFL, F_SETFL,
                          F_GETLK, F_SETLK, F_SETLKW};
    for (size_t i=0; i<sizeof fcntls / sizeof *fcntls; ++i)
        REQUIRE(seccomp_rule_add(ctx, SCMP_ACT_ALLOW, SCMP_SYS(fcntl), 1,
                                  SCMP_A1(SCMP_CMP_EQ, fcntls[i])) == 0);
    // Only ordinary processes and POSIX threads can be created in this group.
    unsigned long allowed = CLONE_VM | CLONE_FS | CLONE_FILES | CLONE_SIGHAND |
        CLONE_THREAD | CLONE_SYSVSEM | CLONE_SETTLS | CLONE_PARENT_SETTID |
        CLONE_CHILD_CLEARTID | CLONE_CHILD_SETTID | CLONE_VFORK | CSIGNAL;
    REQUIRE(seccomp_rule_add(ctx, SCMP_ACT_ALLOW, SCMP_SYS(clone), 1,
        SCMP_A0(SCMP_CMP_MASKED_EQ, ~allowed, 0)) == 0);
    REQUIRE(seccomp_rule_add(ctx, SCMP_ACT_ERRNO(ENOSYS), SCMP_SYS(clone3), 0) == 0);
    REQUIRE(seccomp_rule_add(ctx, SCMP_ACT_ALLOW, SCMP_SYS(prlimit64), 1, SCMP_A0(SCMP_CMP_EQ, 0)) == 0);
    REQUIRE(seccomp_rule_add(ctx, SCMP_ACT_ALLOW, SCMP_SYS(prctl), 1, SCMP_A0(SCMP_CMP_EQ, PR_SET_NAME)) == 0);
    REQUIRE(seccomp_rule_add(ctx, SCMP_ACT_ALLOW, SCMP_SYS(ioctl), 1, SCMP_A1(SCMP_CMP_EQ, FIONBIO)) == 0);
    // libuv implements child stdio pipes with anonymous pairs. No socket,
    // bind, connect, ancillary messages or other network operations.
    REQUIRE(seccomp_rule_add(ctx, SCMP_ACT_ALLOW, SCMP_SYS(socketpair), 1, SCMP_A0(SCMP_CMP_EQ, AF_UNIX)) == 0);
    REQUIRE(seccomp_load(ctx) == 0);
    seccomp_release(ctx);
}

int main(int argc, char **argv) {
    REQUIRE(argc == 2 && getuid() == 1000 && geteuid() == 1000);
    REQUIRE(close_range(4, UINT_MAX, 0) == 0);
    struct stat descriptor;
    for (int fd=0; fd<=3; fd++)
        REQUIRE(fstat(fd,&descriptor) == 0 && S_ISSOCK(descriptor.st_mode));
    REQUIRE(chroot("/opt/workbench") == 0 && chdir("/workspace") == 0);
    REQUIRE(setgroups(0, NULL) == 0 && setresgid(1000,1000,1000) == 0);
    REQUIRE(setresuid(1001,1001,1001) == 0 && geteuid() == 1001);
    struct __user_cap_header_struct header = { _LINUX_CAPABILITY_VERSION_3, 0 };
    struct __user_cap_data_struct empty[2] = {{0}};
    REQUIRE(syscall(SYS_capset,&header,empty) == 0);
    REQUIRE(prctl(PR_SET_NO_NEW_PRIVS,1,0,0,0) == 0);
    REQUIRE(prctl(PR_SET_CHILD_SUBREAPER,1,0,0,0) == 0);
    limit(RLIMIT_CORE,0);
    limit(RLIMIT_NPROC,40);
    limit(RLIMIT_FSIZE,64UL << 20);
    limit(RLIMIT_NOFILE,256);
    limit(RLIMIT_CPU,12);
    limit(RLIMIT_AS, 2048UL << 20);
    umask(0002);
    struct statvfs initial, current;
    REQUIRE(statvfs(".", &initial) == 0);
    pid_t child = fork();
    REQUIRE(child >= 0);
    if (!child) {
        REQUIRE(close(3) == 0 && setpgid(0,0) == 0);
        filter();
        char *env[] = {"PATH=/usr/bin:/bin","HOME=/tmp","TMPDIR=/tmp","LANG=C.UTF-8",
                       "NODE_OPTIONS=--max-old-space-size=128","npm_config_offline=true",NULL};
        execle("/bin/sh", "sh", "-c", argv[1], (char *)NULL, env);
        _exit(125);
    }
    // The supervisor owns the other end of fd 3. A crash, explicit cancellation,
    // timeout or return of the initial shell ends the entire process group.
    close(0); close(1); close(2);
    int result = 124, status;
    struct pollfd control = {.fd=3,.events=POLLIN};
    for (int i=0; i<800; i++) {
        pid_t done = waitpid(child, &status, WNOHANG);
        if (done == child) {
            result = WIFEXITED(status) ? WEXITSTATUS(status) : 128+WTERMSIG(status);
            break;
        }
        if (poll(&control,1,25) != 0 || statvfs(".", &current) != 0 ||
            (current.f_bavail < initial.f_bavail &&
             (initial.f_bavail-current.f_bavail)*initial.f_frsize > (256UL << 20)) ||
            current.f_bavail*current.f_frsize < (64UL << 20) ||
            initial.f_favail > current.f_favail+32768) break;
    }
    kill(child,SIGKILL);
    kill(-child,SIGKILL);
    while (waitpid(-1,NULL,0) != -1 || errno == EINTR) {}
    return result;
}
