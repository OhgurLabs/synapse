#!/usr/bin/env python3
"""Zero-compile Linux PR_SET_CHILD_SUBREAPER shim (Python 3 stdlib only).

Prevents setsid()/reparented grandchild processes from escaping to PID 1.
Supports:
  - PR_SET_CHILD_SUBREAPER via libc prctl()
  - Optional pre-exec write of b"0\\n" to $SYNAPSE_ATTEMPT_CGROUP/cgroup.procs
  - Optional control-pipe EOF trigger (--ctl-fd) + SIGTERM/SIGINT/SIGHUP handler
  - SIGTERM -> grace -> SIGKILL termination of all descendants
  - Bounded waitpid(-1) drain to ECHILD
No C compilation, no unshare, no external dependencies.
"""
import ctypes
import errno
import os
import select
import signal
import subprocess
import sys
import time

PR_SET_CHILD_SUBREAPER = 36
_stop_requested = False


def _on_signal(_signum, _frame):
    global _stop_requested
    _stop_requested = True


def _set_subreaper():
    try:
        libc = ctypes.CDLL("libc.so.6", use_errno=True)
        return libc.prctl(PR_SET_CHILD_SUBREAPER, 1, 0, 0, 0) == 0
    except OSError:
        return False


def _join_cgroup_preexec(cgroup_dir):
    if not cgroup_dir:
        return
    procs_path = os.path.join(cgroup_dir, "cgroup.procs")
    try:
        fd = os.open(procs_path, os.O_WRONLY)
        try:
            os.write(fd, b"0\n")
        finally:
            os.close(fd)
    except OSError:
        pass


def _child_pids():
    my_pid = os.getpid()
    pids = set()
    try:
        with open(f"/proc/{my_pid}/task/{my_pid}/children", "r", encoding="utf-8") as fh:
            for tok in fh.read().split():
                if tok.isdigit():
                    pids.add(int(tok))
    except OSError:
        pass
    return pids


def _signal_pid(pid, sig):
    if pid <= 1 or pid == os.getpid():
        return
    try:
        os.kill(pid, sig)
    except OSError:
        pass


def _signal_pgid(pgid, sig):
    if pgid <= 1 or pgid == os.getpgrp():
        return
    try:
        os.killpg(pgid, sig)
    except OSError:
        pass


def _reap_nonblocking():
    reaped_status = {}
    while True:
        try:
            pid, status = os.waitpid(-1, os.WNOHANG)
        except ChildProcessError:
            return reaped_status, True
        except OSError as exc:
            if exc.errno == errno.EINTR:
                continue
            return reaped_status, True
        if pid == 0:
            return reaped_status, False
        reaped_status[pid] = status


def _terminate_all(root_pid, grace_ms):
    root_status = None
    reaped, empty = _reap_nonblocking()
    if root_pid in reaped:
        root_status = reaped[root_pid]
    if empty and not _child_pids():
        return root_status

    signaled_term = set()
    deadline = time.monotonic() + max(0, grace_ms) / 1000.0
    _signal_pgid(root_pid, signal.SIGTERM)
    while True:
        reaped, empty = _reap_nonblocking()
        if root_status is None and root_pid in reaped:
            root_status = reaped[root_pid]
        kids = _child_pids()
        if empty and not kids:
            return root_status
        for pid in kids:
            if pid not in signaled_term:
                signaled_term.add(pid)
                _signal_pid(pid, signal.SIGTERM)
        if time.monotonic() >= deadline:
            break
        time.sleep(0.02)

    # Escalate survivors to SIGKILL and drain to ECHILD (bounded).
    kill_deadline = time.monotonic() + 2.0
    _signal_pgid(root_pid, signal.SIGKILL)
    while True:
        for pid in _child_pids():
            _signal_pid(pid, signal.SIGKILL)
        reaped, empty = _reap_nonblocking()
        if root_status is None and root_pid in reaped:
            root_status = reaped[root_pid]
        if empty or time.monotonic() >= kill_deadline:
            return root_status
        time.sleep(0.02)


def _exit_code_from_status(status):
    if os.WIFEXITED(status):
        return os.WEXITSTATUS(status)
    if os.WIFSIGNALED(status):
        return 128 + os.WTERMSIG(status)
    return 1


def _parse_args(argv):
    grace_ms = int(os.environ.get("SYNAPSE_SUBREAPER_GRACE_MS", "2000") or "2000")
    ctl_raw = os.environ.get("SYNAPSE_SUBREAPER_CTL_FD", "")
    ctl_fd = int(ctl_raw) if ctl_raw.isdigit() else None
    i = 0
    while i < len(argv):
        arg = argv[i]
        if arg == "--":
            i += 1
            break
        if arg == "--grace-ms" and i + 1 < len(argv):
            grace_ms = int(argv[i + 1])
            i += 2
        elif arg == "--ctl-fd" and i + 1 < len(argv):
            ctl_fd = int(argv[i + 1])
            i += 2
        else:
            break
    return grace_ms, ctl_fd, argv[i:]


def main():
    global _stop_requested
    grace_ms, ctl_fd, cmd = _parse_args(sys.argv[1:])
    if not cmd:
        sys.stderr.write("subreaper-shim: missing command after --\n")
        return 2

    _set_subreaper()
    for sig in (signal.SIGTERM, signal.SIGINT, signal.SIGHUP):
        signal.signal(sig, _on_signal)

    cgroup_dir = os.environ.get("SYNAPSE_ATTEMPT_CGROUP", "")
    proc = subprocess.Popen(
        cmd,
        start_new_session=True,
        close_fds=True,
        preexec_fn=(lambda: _join_cgroup_preexec(cgroup_dir)) if cgroup_dir else None,
    )
    root_pid = proc.pid
    root_status = None
    ctl_open = ctl_fd is not None

    while True:
        if _stop_requested:
            reaped, _ = _reap_nonblocking()
            if root_status is None and root_pid in reaped:
                root_status = reaped[root_pid]
            term_status = _terminate_all(root_pid, grace_ms)
            if root_status is None:
                root_status = term_status
            break
        if ctl_open:
            try:
                ready, _, _ = select.select([ctl_fd], [], [], 0.05)
                if ready:
                    data = os.read(ctl_fd, 64)
                    if not data:
                        reaped, _ = _reap_nonblocking()
                        if root_status is None and root_pid in reaped:
                            root_status = reaped[root_pid]
                        ctl_open = False
                        _stop_requested = True
                        term_status = _terminate_all(root_pid, grace_ms)
                        if root_status is None:
                            root_status = term_status
                        break
            except OSError:
                reaped, _ = _reap_nonblocking()
                if root_status is None and root_pid in reaped:
                    root_status = reaped[root_pid]
                ctl_open = False
                _stop_requested = True
                term_status = _terminate_all(root_pid, grace_ms)
                if root_status is None:
                    root_status = term_status
                break
        else:
            time.sleep(0.05)

        reaped, empty = _reap_nonblocking()
        if root_pid in reaped:
            root_status = reaped[root_pid]
            _terminate_all(root_pid, grace_ms)
            break
        if empty:
            break

    if root_status is not None:
        return _exit_code_from_status(root_status)
    return 143 if _stop_requested else 0


if __name__ == "__main__":
    sys.exit(main())
