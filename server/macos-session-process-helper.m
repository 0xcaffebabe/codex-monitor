#import <Foundation/Foundation.h>
#include <bsm/libbsm.h>
#include <dlfcn.h>
#include <errno.h>
#include <libproc.h>
#include <mach/mach.h>
#include <signal.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>
#include <sys/event.h>
#include <sys/sysctl.h>
#include <unistd.h>

typedef int (*AuditSignal)(audit_token_t *, int);

static bool auditToken(pid_t pid, audit_token_t *token) {
    mach_port_name_t port = MACH_PORT_NULL;
    if (task_name_for_pid(mach_task_self(), pid, &port) != KERN_SUCCESS) return false;
    mach_msg_type_number_t count = TASK_AUDIT_TOKEN_COUNT;
    kern_return_t status = task_info(port, TASK_AUDIT_TOKEN, (task_info_t)token, &count);
    mach_port_deallocate(mach_task_self(), port);
    return status == KERN_SUCCESS && audit_token_to_pid(*token) == pid &&
        audit_token_to_euid(*token) == geteuid() && audit_token_to_ruid(*token) == getuid();
}

static NSSet<NSNumber *> *protectedPids(void) {
    NSMutableSet<NSNumber *> *pids = [NSMutableSet set];
    for (pid_t pid = getpid(); pid > 1 && ![pids containsObject:@(pid)];) {
        [pids addObject:@(pid)];
        struct proc_bsdinfo info;
        if (proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, &info, sizeof(info)) != sizeof(info)) break;
        pid = (pid_t)info.pbi_ppid;
    }
    // The direct parent invokes the helper and must stay protected even if its info is unavailable.
    [pids addObject:@(getppid())];
    return pids;
}

static bool protectedImage(NSString *executable, NSArray<NSString *> *paths) {
    NSString *name = executable.lastPathComponent.lowercaseString;
    if ([@[@"codex", @"chatgpt", @"codex-cli", @"codex-exec-server"] containsObject:name])
        return true;
    for (NSString *component in executable.pathComponents) {
        if ([@[@"codex.app", @"chatgpt.app", @"codexcli.app"] containsObject:component.lowercaseString])
            return true;
    }
    for (NSString *path in paths) {
        if ([executable isEqualToString:path] ||
            [executable hasPrefix:[path stringByAppendingString:@"/"]]) return true;
    }
    return false;
}

static NSString *readThread(pid_t pid, NSMutableData *buffer) {
    int mib[] = { CTL_KERN, KERN_PROCARGS2, pid };
    size_t length = buffer.length;
    char *bytes = buffer.mutableBytes;
    if (sysctl(mib, 3, bytes, &length, NULL, 0) != 0 || length <= sizeof(int))
        return nil;
    int argc;
    memcpy(&argc, bytes, sizeof(argc));
    if (argc < 0) return nil;
    const char *end = bytes + length;
    const char *cursor = bytes + sizeof(argc);
    const char *terminator = memchr(cursor, 0, (size_t)(end - cursor));
    if (!terminator) return nil;
    cursor = terminator + 1;
    while (cursor < end && *cursor == 0) cursor++;

    // The launch image path and exactly argc arguments precede the environment.
    for (int index = 0; index < argc; index++) {
        terminator = memchr(cursor, 0, (size_t)(end - cursor));
        if (!terminator) return nil;
        cursor = terminator + 1;
    }
    static const char marker[] = "CODEX_THREAD_ID=";
    const size_t prefix = sizeof(marker) - 1;
    while (cursor < end && *cursor) {
        terminator = memchr(cursor, 0, (size_t)(end - cursor));
        if (!terminator) break;
        if ((size_t)(terminator - cursor) >= prefix && memcmp(cursor, marker, prefix) == 0) {
            if ((size_t)(terminator - cursor) != prefix + 36) return nil;
            NSString *thread = [[NSString alloc] initWithBytes:cursor + prefix
                length:36 encoding:NSASCIIStringEncoding];
            return thread && [[NSUUID alloc] initWithUUIDString:thread] ? thread : nil;
        }
        cursor = terminator + 1;
    }
    return nil;
}

static NSDictionary *inspect(
    pid_t pid, NSString *session, NSSet<NSNumber *> *pids, NSArray<NSString *> *paths,
    NSMutableData *buffer, audit_token_t *token
) {
    if (pid <= 1 || [pids containsObject:@(pid)] || !auditToken(pid, token)) return nil;
    char image[PROC_PIDPATHINFO_MAXSIZE];
    if (proc_pidpath_audittoken(token, image, sizeof(image)) <= 0) return nil;
    NSString *executable = [NSString stringWithUTF8String:image];
    if (!executable || protectedImage(executable, paths)) return nil;
    struct proc_bsdinfo info;
    if (proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, &info, sizeof(info)) != sizeof(info) ||
        info.pbi_uid != geteuid() || info.pbi_ruid != getuid() || !info.pbi_start_tvsec ||
        (info.pbi_flags & (PROC_FLAG_SYSTEM | PROC_FLAG_INEXIT))) return nil;

    NSString *thread = readThread(pid, buffer);
    if (!thread || (session && ![thread isEqualToString:session])) return nil;
    // Verify that the PID still names the image whose metadata and environment we just read.
    if (proc_pidpath_audittoken(token, image, sizeof(image)) <= 0) return nil;
    uint64_t started = info.pbi_start_tvsec * 1000000 + info.pbi_start_tvusec;
    NSString *identity = [NSString stringWithFormat:@"m%016llx%08x",
        (unsigned long long)started, (uint32_t)audit_token_to_pidversion(*token)];
    return @{ @"pid": @(pid), @"identity": identity, @"sessionId": thread,
        @"name": executable.lastPathComponent };
}

static NSArray *scan(
    NSString *session, NSUInteger limit, NSSet<NSNumber *> *pids, NSArray<NSString *> *paths,
    NSMutableData *buffer
) {
    int needed = proc_listpids(PROC_UID_ONLY, geteuid(), NULL, 0);
    if (needed <= 0 || needed > 1024 * 1024) return nil;
    int capacity = needed + 128 * (int)sizeof(pid_t);
    NSMutableData *list = [NSMutableData dataWithLength:(NSUInteger)capacity];
    int bytes = proc_listpids(PROC_UID_ONLY, geteuid(), list.mutableBytes, capacity);
    if (bytes <= 0 || bytes >= capacity) return nil;
    const pid_t *entries = list.bytes;
    NSMutableArray *candidates = [NSMutableArray array];
    for (size_t index = 0; index < (size_t)bytes / sizeof(pid_t); index++) {
        @autoreleasepool {
            audit_token_t token;
            NSDictionary *candidate = inspect(entries[index], session, pids, paths, buffer, &token);
            if (candidate) [candidates addObject:candidate];
        }
        if (session && candidates.count >= limit) break;
    }
    return candidates;
}

static NSString *stop(pid_t pid, audit_token_t *token, AuditSignal signalProcess) {
    int queue = kqueue();
    if (queue < 0) return @"failed";
    struct kevent event;
    EV_SET(&event, (uintptr_t)pid, EVFILT_PROC, EV_ADD | EV_ONESHOT, NOTE_EXIT, 0, NULL);
    NSString *result;
    if (kevent(queue, &event, 1, NULL, 0, NULL) < 0) {
        result = errno == ESRCH ? @"skipped" : @"failed";
    } else {
        // The kernel checks the audit token's PID version before delivering the signal.
        int error = signalProcess(token, SIGKILL);
        if (error) {
            result = error == ESRCH ? @"skipped" : @"failed";
        } else {
            const struct timespec timeout = { .tv_nsec = 200 * 1000 * 1000 };
            result = kevent(queue, NULL, 0, &event, 1, &timeout) == 1 &&
                (event.fflags & NOTE_EXIT) ? @"stopped" : @"failed";
        }
    }
    close(queue);
    return result;
}

static NSArray *stopTargets(
    NSArray *targets, NSUInteger limit, pid_t monitor, NSSet<NSNumber *> *pids,
    NSArray<NSString *> *paths, NSMutableData *buffer, AuditSignal signalProcess
) {
    if (targets.count == 0 || targets.count > limit) return nil;
    for (id target in targets) {
        if (![target isKindOfClass:NSDictionary.class] ||
            ![target[@"pid"] isKindOfClass:NSNumber.class] ||
            ![target[@"sessionId"] isKindOfClass:NSString.class] ||
            ![target[@"identity"] isKindOfClass:NSString.class]) return nil;
    }
    NSMutableArray *results = [NSMutableArray array];
    for (NSDictionary *target in targets) {
        if (getppid() != monitor) return nil;
        pid_t pid = [target[@"pid"] intValue];
        audit_token_t token;
        NSDictionary *candidate = inspect(pid, target[@"sessionId"], pids, paths, buffer, &token);
        NSString *status = [target[@"identity"] isEqual:candidate[@"identity"]]
            ? stop(pid, &token, signalProcess)
            : @"skipped";
        [results addObject:@{ @"pid": @(pid), @"status": status }];
    }
    return results;
}

int main(int argc, char *argv[]) {
    @autoreleasepool {
        if (argc != 2) return 2;
        // This libproc entry point is private. Probe the running kernel before advertising cleanup.
        AuditSignal signalProcess = (AuditSignal)dlsym(RTLD_DEFAULT, "proc_signal_with_audittoken");
        if (!signalProcess) return 1;
        if (strcmp(argv[1], "probe") == 0) {
            audit_token_t token;
            char image[PROC_PIDPATHINFO_MAXSIZE];
            return auditToken(getpid(), &token) &&
                proc_pidpath_audittoken(&token, image, sizeof(image)) > 0 &&
                signalProcess(&token, SIGURG) == 0 ? 0 : 1;
        }

        unsigned char input[64 * 1024];
        size_t length = fread(input, 1, sizeof(input), stdin);
        if (!length || length == sizeof(input) || ferror(stdin)) return 2;
        NSData *data = [NSData dataWithBytes:input length:length];
        NSDictionary *request = [NSJSONSerialization JSONObjectWithData:data options:0 error:NULL];
        if (![request isKindOfClass:NSDictionary.class] ||
            ![request[@"monitorPid"] isKindOfClass:NSNumber.class] ||
            ![request[@"limit"] isKindOfClass:NSNumber.class] ||
            ![request[@"protectedPaths"] isKindOfClass:NSArray.class]) return 2;
        pid_t monitor = [request[@"monitorPid"] intValue];
        NSUInteger limit = [request[@"limit"] unsignedIntegerValue];
        if (monitor <= 1 || monitor != getppid() || !limit || limit > 64) return 2;
        NSArray<NSString *> *paths = request[@"protectedPaths"];
        for (id path in paths) {
            if (![path isKindOfClass:NSString.class]) return 2;
        }

        int argmax = 0;
        size_t size = sizeof(argmax);
        if (sysctlbyname("kern.argmax", &argmax, &size, NULL, 0) != 0 ||
            argmax <= 0 || argmax > 4 * 1024 * 1024) return 1;
        NSMutableData *buffer = [NSMutableData dataWithLength:(size_t)argmax + sizeof(int)];
        NSSet<NSNumber *> *pids = protectedPids();
        NSArray *result;
        if (strcmp(argv[1], "scan") == 0) {
            NSString *session = request[@"id"];
            if (session && ![session isKindOfClass:NSString.class]) return 2;
            result = scan(session, limit, pids, paths, buffer);
        } else if (strcmp(argv[1], "stop") == 0) {
            NSArray *targets = request[@"targets"];
            if (![targets isKindOfClass:NSArray.class]) return 2;
            result = stopTargets(targets, limit, monitor, pids, paths, buffer, signalProcess);
        } else {
            return 2;
        }
        if (!result) return 1;
        NSData *output = [NSJSONSerialization dataWithJSONObject:result options:0 error:NULL];
        return output && fwrite(output.bytes, 1, output.length, stdout) == output.length ? 0 : 1;
    }
}
