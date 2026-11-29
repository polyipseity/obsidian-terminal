"""Regression tests for the Unix PTY proxy lifecycle.

These tests validate host-disconnect behavior, input buffering, resize frames
and the exit status in ``src/terminal/unix_pseudoterminal.py`` with
deterministic doubles and real proxies.
"""

from __future__ import annotations

import errno
import hashlib
import itertools
import json
import os
import select
import shutil
import signal
import socket
import struct
import subprocess
import sys
import time
from collections.abc import Callable, Iterator, Sequence
from contextlib import contextmanager, suppress
from importlib.util import module_from_spec, spec_from_file_location
from pathlib import Path
from selectors import EVENT_READ, EVENT_WRITE, BaseSelector, DefaultSelector
from types import ModuleType, SimpleNamespace

import pytest
from typing_extensions import Self, override

if sys.platform != "win32":
    import fcntl

"""Public API of this test module (empty)."""
__all__ = ()

"""Bytes of input sent in one burst: more than a PTY takes while its child
does not read. That was 1022 bytes on macOS, and about 20 KiB in the one Linux
run measured (kernel 7.0, aarch64)."""
_BURST_BYTES = 256 * 1024

"""Bytes the burst child writes before it reads the rest of its input: more
than the PTY's output queue holds, so the child blocks unless the proxy keeps
reading."""
_FLOOD_BYTES = 1024 * 1024

"""Bytes offered to a child that never reads: more than twice what the PTY,
the proxy's input buffer and the pipe to the proxy hold together (a pipe holds
up to 1 MiB on Linux with 64 KiB pages)."""
_PENDING_BYTES = 4 * 1024 * 1024

"""Bytes of input the proxy holds for a PTY that takes no more, before it
stops reading its stdin: the proxy's `_INPUT_BUFFER_LIMIT`. Stated here, so
that the real-proxy tests describe the proxy from outside."""
_HELD_BYTES = 64 * 1024

"""Bytes the proxy reads from ``/proc/<pid>/cmdline`` at most: the proxy's
`_LINUX_CMDLINE_BYTES`. Stated here, so that the rows say how long they are."""
_CMDLINE_BYTES = 4096

"""Counts the markers this process has handed out."""
_MARKER_COUNT = itertools.count()

"""Child that takes the first byte of a burst, writes `_FLOOD_BYTES` without
reading, then reads the rest and reports the size and SHA-256 of its input.

Raw mode matters: a terminal in canonical mode discards input past its line
limit instead of making the writer wait."""
_BURST_CHILD = """
import hashlib, os, sys, termios, tty
total, flood = int(sys.argv[2]), int(sys.argv[3])
tty.setraw(0)
os.write(1, b"READY\\n")
digest = hashlib.sha256()
data = os.read(0, 1)
digest.update(data)
count = len(data)
block = b"o" * 4096
while flood:
    flood -= os.write(1, block[:flood])
while count < total:
    data = os.read(0, 65536)
    if not data:
        break
    digest.update(data)
    count += len(data)
os.write(1, b"\\nGOT %d %s\\n" % (count, digest.hexdigest().encode()))
termios.tcdrain(1)
"""

"""Child that never reads its input. Its sleep duration is the test's marker."""
_DEAF_CHILD = """
import os, sys, time, tty
tty.setraw(0)
os.write(1, b"READY\\n")
time.sleep(float(sys.argv[1]))
"""

"""Child that never reads its input and reports the terminal's size whenever
it changes. Its sleep duration is the test's marker."""
_RESIZED_CHILD = """
import os, signal, sys, time, tty
def report(_signal_number, _frame):
    size = os.get_terminal_size(0)
    os.write(1, b"SIZE %d %d\\n" % (size.columns, size.lines))
tty.setraw(0)
signal.signal(signal.SIGWINCH, report)
os.write(1, b"READY\\n")
time.sleep(float(sys.argv[1]))
"""

"""Child that never reads its input. Once the file named by its second
argument exists, it writes a last line and exits with status 7."""
_EXITING_CHILD = """
import os, sys, termios, time, tty
tty.setraw(0)
os.write(1, b"READY\\n")
while not os.path.exists(sys.argv[2]):
    time.sleep(0.01)
os.write(1, b"BYE\\n")
termios.tcdrain(1)
sys.exit(7)
"""

"""Child that reads nothing until the file named by its second argument
exists, then discards the terminal's input queue and reads until it has as
many bytes as its fourth argument says, or until no input comes for 3 seconds.
It reports the bytes it read.

Its third argument says how it discards the queue: `tcflush`, or `tcsaflush`
for setting the terminal's attributes with TCSAFLUSH, as `getpass` and
`tty.setraw` do.

The terminal stays in canonical mode, without echo: complete lines make the
writer wait once the queue is full, and nothing is written back."""
_DISCARDING_CHILD = """
import os, select, sys, termios, time
attributes = termios.tcgetattr(0)
attributes[3] &= ~termios.ECHO
termios.tcsetattr(0, termios.TCSANOW, attributes)
os.write(1, b"READY\\n")
while not os.path.exists(sys.argv[2]):
    time.sleep(0.01)
if sys.argv[3] == "tcflush":
    termios.tcflush(0, termios.TCIFLUSH)
else:
    termios.tcsetattr(0, termios.TCSAFLUSH, attributes)
count, enough = 0, int(sys.argv[4])
while count < enough and select.select([0], [], [], 3.0)[0]:
    data = os.read(0, 65536)
    if not data:
        break
    count += len(data)
os.write(1, b"GOT %d\\n" % count)
termios.tcdrain(1)
"""

"""Stand-in for a proxy that has closed its stdin and keeps its stdout open."""
_CLOSED_STDIN_STAND_IN = """
import os, time
os.close(0)
os.write(1, b"READY\\n")
time.sleep(60)
"""

"""Stand-in for a proxy that reads nothing and never stops writing."""
_ENDLESS_OUTPUT_STAND_IN = """
import os, time
os.write(1, b"READY\\n")
while True:
    os.write(1, b".")
    time.sleep(0.01)
"""

"""Shell with job control, small enough to time: it says whether it got the
proxy's report descriptor or variable, prints READY, then runs each input line
as a job. A line is a program and its arguments, separated by tabs.

A job gets its own process group and the terminal, as an interactive shell
gives them. START is printed once the job has the terminal, DONE once the
shell has it back: the output a real shell's echo and prompt would give. The
line ``flood <bytes>`` prints that many bytes and then FLOODED, and ``exit``
ends the shell."""
_JOB_SHELL = """
import os, signal, sys, termios
signal.signal(signal.SIGTTOU, signal.SIG_IGN)
attributes = termios.tcgetattr(0)
attributes[3] &= ~termios.ECHO
termios.tcsetattr(0, termios.TCSANOW, attributes)
try:
    os.fstat(4)
    descriptor = b"open"
except OSError:
    descriptor = b"closed"
variable = b"set" if "OBSIDIAN_TERMINAL_FOREGROUND_FD" in os.environ else b"unset"
os.write(1, b"FD4 " + descriptor + b" VARIABLE " + variable + b"\\n")
os.write(1, b"READY\\n")
pending = b""
while True:
    data = os.read(0, 4096)
    if not data:
        break
    pending += data
    while b"\\n" in pending:
        line, pending = pending.split(b"\\n", 1)
        argv = line.decode().split("\\t")
        if argv == ["exit"]:
            sys.exit(0)
        if argv[0] == "flood":
            left = int(argv[1])
            while left:
                left -= os.write(1, b"o" * min(left, 4096))
            os.write(1, b"FLOODED\\n")
            continue
        pid = os.fork()
        # Both sides set the group, as shells do, and whichever comes second
        # may fail: on macOS the job's own call can then raise EPERM.
        if pid == 0:
            try:
                os.setpgid(0, 0)
            except OSError:
                pass
            os.execvp(argv[0], argv)
        try:
            os.setpgid(pid, pid)
        except OSError:
            pass
        os.tcsetpgrp(0, pid)
        os.write(1, b"START\\n")
        os.waitpid(pid, 0)
        os.tcsetpgrp(0, os.getpgrp())
        os.write(1, b"DONE\\n")
"""

"""The same shell, run as a job of `_JOB_SHELL`, as ``bash`` in zsh, and
silent: it writes nothing, so that no output of its own tells the proxy of
the job it starts."""
_QUIET_JOB_SHELL = """
import os, signal, sys
signal.signal(signal.SIGTTOU, signal.SIG_IGN)
pending = b""
while True:
    data = os.read(0, 4096)
    if not data:
        break
    pending += data
    while b"\\n" in pending:
        line, pending = pending.split(b"\\n", 1)
        argv = line.decode().split("\\t")
        if argv == ["exit"]:
            sys.exit(0)
        pid = os.fork()
        if pid == 0:
            try:
                os.setpgid(0, 0)
            except OSError:
                pass
            os.execvp(argv[0], argv)
        try:
            os.setpgid(pid, pid)
        except OSError:
            pass
        os.tcsetpgrp(0, pid)
        os.waitpid(pid, 0)
        os.tcsetpgrp(0, os.getpgrp())
"""


def _module_path() -> Path:
    """Return the filesystem path to the Unix PTY proxy module."""
    return Path(__file__).parents[3] / "src/terminal/unix_pseudoterminal.py"


def _load_unix_pseudoterminal_module() -> ModuleType:
    """Load the Unix PTY proxy module from source for monkeypatching tests."""
    path = _module_path()
    spec = spec_from_file_location("tests_unix_pseudoterminal_module", path)
    if spec is None or spec.loader is None:
        raise AssertionError(path)
    module = module_from_spec(spec)
    with open(os.devnull, "rb") as stdin_file, open(os.devnull, "wb") as stdout_file:
        old_stdin = sys.stdin
        old_stdout = sys.stdout
        try:
            sys.stdin = stdin_file
            sys.stdout = stdout_file
            spec.loader.exec_module(module)
        finally:
            sys.stdin = old_stdin
            sys.stdout = old_stdout
    return module


class _FakeSelector:
    """A deterministic selector test double.

    The selector emits all configured events in one batch and then returns
    empty selections. If `select()` is called too many times, it raises an
    error to catch loops that should have stopped.
    """

    def __init__(
        self, event_fd: int | Sequence[int], max_select_calls: int = 3
    ) -> None:
        """Initialize with one or more file descriptors to emit."""
        self._callbacks: dict[int, Callable[[int], None]] = {}
        self._event_fds = (event_fd,) if isinstance(event_fd, int) else tuple(event_fd)
        self._emitted = False
        self._select_calls = 0
        self._max_select_calls = max_select_calls

    def __enter__(self) -> Self:
        """Return the context-managed selector instance."""
        return self

    def __exit__(self, _exc_type: object, _exc: object, _tb: object) -> None:
        """Clear callbacks on context exit."""
        self._callbacks.clear()

    def register(self, fd: int, _event: int, callback: Callable[[int], None]) -> None:
        """Register a callback for the given file descriptor."""
        self._callbacks[fd] = callback

    def modify(self, fd: int, _event: int, callback: Callable[[int], None]) -> None:
        """Replace the callback for the given file descriptor."""
        self._callbacks[fd] = callback

    def unregister(self, fd: int) -> None:
        """Unregister the callback for the given file descriptor."""
        self._callbacks.pop(fd, None)

    def select(self, _timeout: float | None = None) -> list[tuple[object, int]]:
        """Return one synthetic batch and then idle forever.

        A guard raises when too many `select()` calls occur, which catches
        loops that fail to stop after host disconnect.
        """
        self._select_calls += 1
        if self._select_calls > self._max_select_calls:
            raise RuntimeError("select loop did not terminate")

        if not self._emitted:
            events: list[tuple[object, int]] = [
                (SimpleNamespace(data=self._callbacks[fd]), 1)
                for fd in self._event_fds
                if fd in self._callbacks
            ]
            if events:
                self._emitted = True
                return events
        return []


def _patch_proxy(
    monkeypatch: pytest.MonkeyPatch,
    module: ModuleType,
    *,
    fork_result: tuple[int, int],
    event_fd: int | Sequence[int],
    killpg: Callable[[int, int], None],
    waitpid: Callable[[int, int], tuple[int, int]],
    close: Callable[[int], None] | None = None,
    sleep: Callable[[float], None] | None = None,
    group_alive: Callable[[int], bool] | None = None,
) -> None:
    """Apply common deterministic patches for proxy shutdown unit tests."""
    monkeypatch.setattr(module, "fork", lambda: fork_result)
    monkeypatch.setattr(
        module, "set_blocking", lambda _fd, _blocking: None, raising=False
    )
    monkeypatch.setattr(module, "DefaultSelector", lambda: _FakeSelector(event_fd))
    monkeypatch.setattr(module, "getppid", lambda: 4242, raising=False)
    monkeypatch.setattr(module, "read", lambda *_: b"")
    monkeypatch.setattr(module, "killpg", killpg, raising=False)
    monkeypatch.setattr(module, "waitpid", waitpid)
    monkeypatch.setattr(module, "close", close or (lambda _fd: None))
    monkeypatch.setattr(module, "sleep", sleep or (lambda _s: None), raising=False)
    monkeypatch.setattr(
        module,
        "_group_alive",
        group_alive or (lambda _pgid: False),
        raising=False,
    )
    monkeypatch.setattr(module, "waitstatus_to_exitcode", lambda status: status)


def test_main_stops_on_stdin_eof_and_terminates_child_group(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """When host stdin closes, main should stop promptly and signal child group."""
    module = _load_unix_pseudoterminal_module()
    signal_calls: list[int] = []

    def fake_exit(code: int) -> None:
        """Raise `SystemExit` to let tests assert the exit code."""
        raise SystemExit(code)

    def fake_read(fd: int, _chunk_size: int) -> bytes:
        """Return EOF for stdin and no PTY data for all other descriptors."""
        if fd == module._STDIN:
            return b""
        return b""

    def fake_killpg(_pgid: int, signal: int) -> None:
        """Record each signal used to terminate the child process group."""
        signal_calls.append(signal)

    def fake_close(_fd: int) -> None:
        """Ignore PTY closure after the host disconnects."""

    monkeypatch.setattr(module, "fork", lambda: (1234, 99))
    monkeypatch.setattr(
        module, "set_blocking", lambda _fd, _blocking: None, raising=False
    )
    monkeypatch.setattr(module, "DefaultSelector", lambda: _FakeSelector(module._STDIN))
    monkeypatch.setattr(module, "exit", fake_exit)
    monkeypatch.setattr(module, "getppid", lambda: 4242, raising=False)
    monkeypatch.setattr(module, "killpg", fake_killpg, raising=False)
    monkeypatch.setattr(module, "_group_alive", lambda _pgid: False, raising=False)
    monkeypatch.setattr(module, "read", fake_read)
    monkeypatch.setattr(module, "close", fake_close)
    monkeypatch.setattr(module, "sleep", lambda _seconds: None, raising=False)
    monkeypatch.setattr(module, "waitpid", lambda pid, _flags: (pid, 0))
    monkeypatch.setattr(module, "waitstatus_to_exitcode", lambda status: status)

    with pytest.raises(SystemExit) as raised:
        module.main()

    assert raised.value.code == 0
    assert signal_calls
    assert signal_calls[0] == module._TERMINATION_SEQUENCE[0][0]


def test_main_does_not_terminate_group_when_pty_exits_first(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """When the PTY side closes first, main should not signal the child group."""
    module = _load_unix_pseudoterminal_module()
    signal_calls: list[int] = []

    def fake_exit(code: int) -> None:
        """Raise `SystemExit` to let tests assert the exit code."""
        raise SystemExit(code)

    def fake_read(fd: int, _chunk_size: int) -> bytes:
        """Return PTY EOF and no stdin payload."""
        if fd == 77:
            return b""
        return b""

    def fake_killpg(_pgid: int, signal: int) -> None:
        """Record each signal if the proxy attempts group termination."""
        signal_calls.append(signal)

    def fake_close(_fd: int) -> None:
        """Ignore PTY closure if the PTY side closes first."""

    monkeypatch.setattr(module, "fork", lambda: (55, 77))
    monkeypatch.setattr(
        module, "set_blocking", lambda _fd, _blocking: None, raising=False
    )
    monkeypatch.setattr(module, "DefaultSelector", lambda: _FakeSelector(77))
    monkeypatch.setattr(module, "exit", fake_exit)
    monkeypatch.setattr(module, "getppid", lambda: 4242, raising=False)
    monkeypatch.setattr(module, "killpg", fake_killpg, raising=False)
    monkeypatch.setattr(module, "_group_alive", lambda _pgid: False, raising=False)
    monkeypatch.setattr(module, "read", fake_read)
    monkeypatch.setattr(module, "close", fake_close)
    monkeypatch.setattr(module, "sleep", lambda _seconds: None, raising=False)
    monkeypatch.setattr(module, "waitpid", lambda pid, _flags: (pid, 0))
    monkeypatch.setattr(module, "waitstatus_to_exitcode", lambda status: status)

    with pytest.raises(SystemExit) as raised:
        module.main()

    assert raised.value.code == 0
    assert signal_calls == []


def test_teardown_stops_after_child_exits(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Stop signaling when the process group is quiet after the first signal."""
    module = _load_unix_pseudoterminal_module()
    signal_calls: list[int] = []
    events: list[str] = []

    def fake_killpg(_pgid: int, signal: int) -> None:
        """Record each signal used to terminate the child process group."""
        signal_calls.append(signal)
        events.append(f"killpg:{signal}")

    def fake_close(fd: int) -> None:
        """Record PTY closure before the first termination signal."""
        assert fd == 99
        events.append("close")

    def fake_waitpid(pid: int, flags: int) -> tuple[int, int]:
        """Report immediate signal-encoded exit and reject blocking waits."""
        if flags == 0:
            raise AssertionError(
                "blocking waitpid must not run after the shell was collected"
            )
        events.append("waitpid")
        return pid, 1

    _patch_proxy(
        monkeypatch,
        module,
        fork_result=(1234, 99),
        event_fd=module._STDIN,
        killpg=fake_killpg,
        waitpid=fake_waitpid,
        close=fake_close,
        group_alive=lambda _pgid: False,
    )
    monkeypatch.setattr(
        module, "waitstatus_to_exitcode", lambda status: -1 if status == 1 else status
    )

    with pytest.raises(SystemExit) as raised:
        module.main()

    assert raised.value.code == 0
    assert signal_calls == [module.SIGHUP]
    assert events == ["close", f"killpg:{module.SIGHUP}", "waitpid"]
    assert events.index("close") < events.index(f"killpg:{module.SIGHUP}")


@pytest.mark.parametrize(("collectable_after", "exit_code"), [(1, 0), (None, 1)])
def test_teardown_waits_for_a_shell_that_cannot_be_collected_yet(
    monkeypatch: pytest.MonkeyPatch,
    collectable_after: int | None,
    exit_code: int,
) -> None:
    """Poll for the shell's status when its group is quiet before it is a zombie."""
    module = _load_unix_pseudoterminal_module()
    signal_calls: list[int] = []
    slept: list[float] = []
    polls = 0

    def fake_killpg(_pgid: int, signal_number: int) -> None:
        """Record each signal used to terminate the child process group."""
        signal_calls.append(signal_number)

    def fake_sleep(seconds: float) -> None:
        """Record polling intervals without delaying the test."""
        slept.append(seconds)

    def fake_waitpid(pid: int, flags: int) -> tuple[int, int]:
        """Report nothing to collect for the first polls; reject blocking waits."""
        nonlocal polls
        if flags == 0:
            raise AssertionError("blocking waitpid should not run during teardown")
        polls += 1
        if collectable_after is None or polls <= collectable_after:
            return 0, 0
        return pid, 1

    _patch_proxy(
        monkeypatch,
        module,
        fork_result=(1234, 99),
        event_fd=module._STDIN,
        killpg=fake_killpg,
        waitpid=fake_waitpid,
        sleep=fake_sleep,
        group_alive=lambda _pgid: False,
    )

    with pytest.raises(SystemExit) as raised:
        module.main()

    assert raised.value.code == exit_code
    assert signal_calls == [module.SIGHUP]
    # The polling ends with the grace period of the signal that was sent.
    assert sum(slept) <= module._TERMINATION_SEQUENCE[0][1] + 0.01


def test_shutdown_request_with_pty_eof_exits_zero(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Report success when host shutdown and PTY EOF arrive in one batch."""
    module = _load_unix_pseudoterminal_module()
    signal_calls: list[int] = []

    def fake_killpg(_pgid: int, signal_number: int) -> None:
        """Record any unexpected process-group termination attempt."""
        signal_calls.append(signal_number)

    def fake_waitpid(pid: int, _flags: int) -> tuple[int, int]:
        """Return a signal-encoded status for polling and blocking waits."""
        return pid, 1

    _patch_proxy(
        monkeypatch,
        module,
        fork_result=(1234, 99),
        event_fd=(module._STDIN, 99),
        killpg=fake_killpg,
        waitpid=fake_waitpid,
    )
    monkeypatch.setattr(
        module, "waitstatus_to_exitcode", lambda status: -1 if status == 1 else status
    )

    with pytest.raises(SystemExit) as raised:
        module.main()

    assert raised.value.code == 0
    assert signal_calls == []


def test_teardown_survives_killpg_permission_error(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Continue polling when a process-group signal raises PermissionError."""
    module = _load_unix_pseudoterminal_module()
    signal_calls: list[int] = []
    term_attempted = False

    def fake_killpg(_pgid: int, _signal: int) -> None:
        """Allow SIGHUP, then deny SIGTERM after recording the attempt."""
        nonlocal term_attempted
        signal_calls.append(_signal)
        if _signal == module.SIGTERM:
            term_attempted = True
            raise PermissionError

    def fake_waitpid(pid: int, flags: int) -> tuple[int, int]:
        """Report the collected shell status after the group becomes quiet."""
        if flags == 0:
            raise AssertionError(
                "blocking waitpid must not run after the shell was collected"
            )
        return pid, 0

    def fake_group_alive(_pgid: int) -> bool:
        """Keep the group alive through SIGHUP, then report it as quiet."""
        return not term_attempted

    _patch_proxy(
        monkeypatch,
        module,
        fork_result=(1234, 99),
        event_fd=module._STDIN,
        killpg=fake_killpg,
        waitpid=fake_waitpid,
        group_alive=fake_group_alive,
    )

    with pytest.raises(SystemExit) as raised:
        module.main()

    assert raised.value.code == 0
    assert signal_calls == [module.SIGHUP, module.SIGTERM]


def test_teardown_bounded_when_child_unsignalable(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Exit with failure after the bounded wait when no signal can be delivered."""
    module = _load_unix_pseudoterminal_module()
    slept: list[float] = []
    close_calls: list[int] = []

    def fake_killpg(_pgid: int, _signal: int) -> None:
        """Reject every group signal to exercise the unsignalable path."""
        raise PermissionError

    def fake_sleep(seconds: float) -> None:
        """Record bounded polling intervals without delaying the test."""
        slept.append(seconds)

    def fake_waitpid(_pid: int, flags: int) -> tuple[int, int]:
        """Report that the child remains running and reject blocking waits."""
        if flags == 0:
            raise AssertionError(
                "blocking waitpid should not run after failed teardown"
            )
        return 0, 0

    def fake_close(fd: int) -> None:
        """Record closure of the PTY descriptor before failure exit."""
        close_calls.append(fd)

    _patch_proxy(
        monkeypatch,
        module,
        fork_result=(1234, 99),
        event_fd=module._STDIN,
        killpg=fake_killpg,
        waitpid=fake_waitpid,
        close=fake_close,
        sleep=fake_sleep,
        group_alive=lambda _pgid: True,
    )

    with pytest.raises(SystemExit) as raised:
        module.main()

    assert raised.value.code == 1
    assert 3.9 <= sum(slept) <= 4.0 + 0.01
    assert close_calls == [99]


def test_teardown_ends_group_members_after_shell_exits(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Continue signaling after the shell exits while a group member remains."""
    module = _load_unix_pseudoterminal_module()
    signal_calls: list[int] = []
    slept: list[float] = []
    term_signal_elapsed: list[float] = []
    term_sent = False

    def fake_killpg(_pgid: int, signal_number: int) -> None:
        """Record group signals and the elapsed SIGHUP grace period."""
        nonlocal term_sent
        signal_calls.append(signal_number)
        if signal_number == module.SIGTERM:
            term_signal_elapsed.append(sum(slept))
            term_sent = True

    def fake_sleep(seconds: float) -> None:
        """Record polling intervals without delaying the test."""
        slept.append(seconds)

    def fake_group_alive(_pgid: int) -> bool:
        """Keep a remaining group member alive until SIGTERM is sent."""
        return not term_sent

    def fake_waitpid(pid: int, flags: int) -> tuple[int, int]:
        """Return the collected shell status without allowing a blocking wait."""
        if flags == 0:
            raise AssertionError("blocking waitpid should not run after teardown")
        return pid, 0

    _patch_proxy(
        monkeypatch,
        module,
        fork_result=(1234, 99),
        event_fd=module._STDIN,
        killpg=fake_killpg,
        waitpid=fake_waitpid,
        sleep=fake_sleep,
        group_alive=fake_group_alive,
    )

    with pytest.raises(SystemExit) as raised:
        module.main()

    assert raised.value.code == 0
    assert signal_calls == [module.SIGHUP, module.SIGTERM]
    assert 0.95 <= term_signal_elapsed[0] <= 1.06


@contextmanager
def _socket_pty() -> Iterator[tuple[int, socket.socket]]:
    """Yield a non-blocking descriptor that stands in for the PTY, and its peer.

    A socket pair does what matters here: it takes a bounded amount of input
    and then reports that a write would block, until the peer reads.
    """
    ours, peer = socket.socketpair()
    ours.setsockopt(socket.SOL_SOCKET, socket.SO_SNDBUF, 4096)
    ours.setblocking(False)
    peer.setblocking(False)
    try:
        yield ours.fileno(), peer
    finally:
        ours.close()
        peer.close()


def _drive(
    selector: BaseSelector,
    *,
    until: Callable[[], bool],
    each: Callable[[], None] | None = None,
) -> None:
    """Dispatch selector events as the proxy's loop does until `until` holds."""
    deadline = time.monotonic() + 5.0
    while not until():
        if time.monotonic() > deadline:
            raise TimeoutError("the handlers made no progress")
        for key, mask in selector.select(0.05):
            key.data(mask)
        if each is not None:
            each()


@pytest.fixture
def _deadline() -> Iterator[None]:
    """Fail a handler test that blocks instead of letting it hang the run."""

    def expire(_signal_number: int, _frame: object) -> None:
        """End the test from inside whatever call is blocking it.

        The outcome is not an `Exception`, so the handlers cannot swallow it.
        """
        raise pytest.fail.Exception("a handler blocked for 10 seconds")

    if not hasattr(signal, "SIGALRM"):
        # Windows has no alarm; the tests that can block are POSIX-only.
        yield
        return
    previous = signal.signal(signal.SIGALRM, expire)
    signal.alarm(10)  # ty: ignore[possibly-missing-attribute]
    try:
        yield
    finally:
        signal.alarm(0)  # ty: ignore[possibly-missing-attribute]
        signal.signal(signal.SIGALRM, previous)


@pytest.mark.skipif(sys.platform == "win32", reason="POSIX-only proxy")
@pytest.mark.usefixtures("_deadline")
def test_pty_handler_writes_at_once_what_the_pty_takes() -> None:
    """Write input straight through while the PTY has room for it."""
    module = _load_unix_pseudoterminal_module()
    # Less than the stand-in takes, and more than one small write.
    payload = bytes(range(256)) * 8
    with (
        _socket_pty() as (fd, peer),
        DefaultSelector() as selector,
        module._PipePty(selector, fd) as pipe_pty,
    ):
        pipe_pty.feed(payload)

        # All of it is there before the selector has had a turn.
        assert peer.recv(4096) == payload
        assert pipe_pty.accepting
        # Nothing waits, so the PTY is not watched for room.
        assert selector.get_key(fd).events == EVENT_READ


@pytest.mark.skipif(sys.platform == "win32", reason="POSIX-only proxy")
@pytest.mark.usefixtures("_deadline")
def test_pty_handler_keeps_input_the_pty_cannot_take() -> None:
    """Hold back what the PTY refuses and write it, in order, once it has room."""
    module = _load_unix_pseudoterminal_module()
    payload = bytes(range(256)) * 4096
    received = bytearray()
    with (
        _socket_pty() as (fd, peer),
        DefaultSelector() as selector,
        module._PipePty(selector, fd) as pipe_pty,
    ):
        pipe_pty.feed(payload)

        # Part of the input waits, so the PTY is watched for room.
        assert not pipe_pty.accepting
        assert selector.get_key(fd).events == EVENT_READ | EVENT_WRITE

        def drain() -> None:
            """Read what the stand-in PTY holds, as the child would."""
            with suppress(BlockingIOError):
                received.extend(peer.recv(65536))

        _drive(selector, until=lambda: len(received) >= len(payload), each=drain)

        assert hashlib.sha256(received).digest() == hashlib.sha256(payload).digest()
        assert pipe_pty.accepting
        # Nothing waits any more: a writable PTY must not wake the loop.
        assert selector.get_key(fd).events == EVENT_READ
        assert selector.select(0) == []


@pytest.mark.skipif(sys.platform == "win32", reason="POSIX-only proxy")
@pytest.mark.usefixtures("_deadline")
def test_stdin_waits_while_the_input_buffer_is_full(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Leave input in the host's pipe while the buffer is full, then take it."""
    module = _load_unix_pseudoterminal_module()
    stdin_read, stdin_write = os.pipe()
    monkeypatch.setattr(module, "_STDIN", stdin_read)
    backlog = b"a" * (module._INPUT_BUFFER_LIMIT + 256 * 1024)
    received = bytearray()
    try:
        with (
            _socket_pty() as (fd, peer),
            DefaultSelector() as selector,
            module._PipePty(selector, fd) as pipe_pty,
            module._PipeStdin(selector, pipe_pty) as pipe_stdin,
        ):
            pipe_pty.feed(backlog)
            os.write(stdin_write, b"typed")
            pipe_stdin.throttle()

            # The host is still there; it only has to wait.
            assert pipe_stdin.registered
            with pytest.raises(KeyError):
                selector.get_key(stdin_read)
            # A read event from before the buffer filled reads nothing.
            pipe_stdin._on_event(EVENT_READ)
            assert select.select([stdin_read], [], [], 0)[0] == [stdin_read]

            def step() -> None:
                """Read as the child would, then let the loop throttle."""
                with suppress(BlockingIOError):
                    received.extend(peer.recv(65536))
                pipe_stdin.throttle()

            _drive(
                selector,
                until=lambda: len(received) >= len(backlog) + 5,
                each=step,
            )

            assert received[-5:] == b"typed"
            assert len(received) == len(backlog) + 5
            assert selector.get_key(stdin_read).events == EVENT_READ
    finally:
        os.close(stdin_read)
        os.close(stdin_write)


@pytest.mark.skipif(sys.platform == "win32", reason="POSIX-only proxy")
@pytest.mark.usefixtures("_deadline")
def test_stdin_says_once_that_input_went_to_the_pty(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Tell the loop of input it passed on, once, and not of input it left."""
    module = _load_unix_pseudoterminal_module()
    stdin_read, stdin_write = os.pipe()
    monkeypatch.setattr(module, "_STDIN", stdin_read)
    try:
        with (
            _socket_pty() as (fd, peer),
            DefaultSelector() as selector,
            module._PipePty(selector, fd) as pipe_pty,
            module._PipeStdin(selector, pipe_pty) as pipe_stdin,
        ):
            assert not pipe_stdin.take_input()
            os.write(stdin_write, b"ls\r")
            pipe_stdin._on_event(EVENT_READ)
            assert peer.recv(4096) == b"ls\r"
            assert pipe_stdin.take_input()
            assert not pipe_stdin.take_input()

            # A full buffer: the read event takes nothing, and says nothing.
            pipe_pty.feed(b"a" * (module._INPUT_BUFFER_LIMIT + 256 * 1024))
            os.write(stdin_write, b"x")
            pipe_stdin._on_event(EVENT_READ)
            assert not pipe_stdin.take_input()
    finally:
        os.close(stdin_read)
        os.close(stdin_write)


@pytest.mark.skipif(sys.platform == "win32", reason="POSIX-only proxy")
@pytest.mark.usefixtures("_deadline")
def test_pty_read_that_would_block_is_not_eof(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Keep the PTY registered when a read finds nothing, until its real EOF."""
    module = _load_unix_pseudoterminal_module()
    stdout_read, stdout_write = os.pipe()
    monkeypatch.setattr(module, "_STDOUT", stdout_write)
    try:
        with (
            _socket_pty() as (fd, peer),
            DefaultSelector() as selector,
            module._PipePty(selector, fd) as pipe_pty,
        ):
            selector.get_key(fd).data(EVENT_READ)
            assert pipe_pty.registered

            peer.send(b"output")
            _drive(
                selector,
                until=lambda: bool(select.select([stdout_read], [], [], 0)[0]),
            )
            assert os.read(stdout_read, 64) == b"output"

            peer.close()
            _drive(selector, until=lambda: not pipe_pty.registered)
    finally:
        os.close(stdout_read)
        os.close(stdout_write)


@pytest.mark.skipif(sys.platform == "win32", reason="POSIX-only proxy")
@pytest.mark.usefixtures("_deadline")
def test_pty_write_error_drops_the_queued_input() -> None:
    """Drop input for a PTY whose other side is gone instead of raising."""
    module = _load_unix_pseudoterminal_module()
    with (
        _socket_pty() as (fd, peer),
        DefaultSelector() as selector,
        module._PipePty(selector, fd) as pipe_pty,
    ):
        peer.close()

        pipe_pty.feed(b"late input")

        assert pipe_pty.accepting
        assert selector.get_key(fd).events == EVENT_READ
        # The read side reports the end of the PTY.
        _drive(selector, until=lambda: not pipe_pty.registered)


@pytest.mark.skipif(sys.platform == "win32", reason="POSIX-only proxy")
def test_pty_read_error_is_the_end_of_the_pty(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Take a failed PTY read as its end: Linux reports a closed PTY as EIO."""
    module = _load_unix_pseudoterminal_module()

    def fake_read(_fd: int, _size: int) -> bytes:
        """Fail as a Linux PTY master does once the child side is closed."""
        raise OSError(errno.EIO, os.strerror(errno.EIO))

    with (
        _socket_pty() as (fd, _peer),
        DefaultSelector() as selector,
        module._PipePty(selector, fd) as pipe_pty,
    ):
        monkeypatch.setattr(module, "read", fake_read)
        selector.get_key(fd).data(EVENT_READ)

        assert not pipe_pty.registered


class _ScriptedSelector(_FakeSelector):
    """Selector double that reports one scripted descriptor as readable per turn.

    `script` names the descriptor of each turn, `None` for a turn without
    events. `watched` records what was registered when each turn began. A turn
    past the script raises, which catches a loop that should have ended.
    """

    def __init__(self, script: Sequence[int | None]) -> None:
        """Initialize with the descriptor to report on each turn."""
        super().__init__(())
        self._script = script
        self.watched: list[list[int]] = []

    @override
    def select(self, _timeout: float | None = None) -> list[tuple[object, int]]:
        """Record what is watched, then emit the next scripted event."""
        if len(self.watched) == len(self._script):
            raise RuntimeError("select loop did not terminate")
        fd = self._script[len(self.watched)]
        self.watched.append(sorted(self._callbacks))
        if fd is None:
            return []
        return [(SimpleNamespace(data=self._callbacks[fd]), EVENT_READ)]


def _load_module_for_scripted_main(monkeypatch: pytest.MonkeyPatch) -> ModuleType:
    """Load the proxy module with `main()` patched to run without a child.

    The module is loaded with a stand-in stdin, whose descriptor can be the
    command pipe's number; a scripted loop needs the two to differ.
    """
    module = _load_unix_pseudoterminal_module()
    _patch_proxy(
        monkeypatch,
        module,
        fork_result=(1234, 99),
        event_fd=(),
        killpg=lambda _pgid, _signal: None,
        waitpid=lambda pid, _flags: (pid, 0),
    )
    monkeypatch.setattr(module, "_STDIN", 0)
    return module


def test_main_stops_watching_stdin_while_the_input_buffer_is_full(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Stop selecting on stdin once the buffer is full, so the loop can sleep."""
    module = _load_module_for_scripted_main(monkeypatch)
    # Stdin is readable once, then the command pipe ends the loop.
    selector = _ScriptedSelector((module._STDIN, module._CMDIO))

    def fake_read(fd: int, _size: int) -> bytes:
        """Fill the buffer from stdin in one read; report EOF elsewhere."""
        return b"x" * module._INPUT_BUFFER_LIMIT if fd == module._STDIN else b""

    def fake_write(_fd: int, _data: bytes) -> int:
        """Refuse every write, as a PTY with a full input queue does."""
        raise BlockingIOError

    monkeypatch.setattr(module, "DefaultSelector", lambda: selector)
    monkeypatch.setattr(module, "read", fake_read)
    monkeypatch.setattr(module, "write", fake_write)

    with pytest.raises(SystemExit) as raised:
        module.main()

    assert raised.value.code == 0
    assert len(selector.watched) == 2
    assert module._STDIN in selector.watched[0]
    assert module._STDIN not in selector.watched[1]


def test_main_offers_held_input_again_without_a_writable_event(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Write held input on a turn with no events, then watch stdin again."""
    module = _load_module_for_scripted_main(monkeypatch)
    # On the second turn the PTY has room, and no event says so.
    selector = _ScriptedSelector((module._STDIN, None, module._CMDIO))
    written = bytearray()

    def fake_read(fd: int, _size: int) -> bytes:
        """Fill the buffer from stdin in one read; report EOF elsewhere."""
        return b"x" * module._INPUT_BUFFER_LIMIT if fd == module._STDIN else b""

    def fake_write(_fd: int, data: bytes) -> int:
        """Refuse input until the second turn, then take all of it."""
        if len(selector.watched) < 2:
            raise BlockingIOError
        written.extend(data)
        return len(data)

    monkeypatch.setattr(module, "DefaultSelector", lambda: selector)
    monkeypatch.setattr(module, "read", fake_read)
    monkeypatch.setattr(module, "write", fake_write)

    with pytest.raises(SystemExit) as raised:
        module.main()

    assert raised.value.code == 0
    assert bytes(written) == b"x" * module._INPUT_BUFFER_LIMIT
    assert module._STDIN not in selector.watched[1]
    # The buffer emptied before the loop throttled stdin on the same turn.
    assert module._STDIN in selector.watched[2]


def test_main_applies_a_resize_frame_while_the_input_buffer_is_full(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Set the window size from a frame although the PTY takes no input."""
    module = _load_module_for_scripted_main(monkeypatch)
    selector = _ScriptedSelector((module._STDIN, module._CMDIO, module._CMDIO))
    resizes: list[tuple[int, int, bytes]] = []

    def fake_read(fd: int, _size: int) -> bytes:
        """Fill the buffer from stdin; send one frame, then EOF, as commands."""
        if fd == module._STDIN:
            return b"x" * module._INPUT_BUFFER_LIMIT
        return b"80x24\n" if len(selector.watched) == 2 else b""

    def fake_write(_fd: int, _data: bytes) -> int:
        """Refuse every write, as a PTY with a full input queue does."""
        raise BlockingIOError

    def fake_ioctl(fd: int, request: int, argument: bytes) -> None:
        """Record the window size set on the PTY."""
        resizes.append((fd, request, argument))

    monkeypatch.setattr(module, "DefaultSelector", lambda: selector)
    monkeypatch.setattr(module, "read", fake_read)
    monkeypatch.setattr(module, "write", fake_write)
    monkeypatch.setattr(module, "ioctl", fake_ioctl, raising=False)

    with pytest.raises(SystemExit) as raised:
        module.main()

    assert raised.value.code == 0
    # The frame came while the buffer was full: stdin was not watched.
    assert module._STDIN not in selector.watched[1]
    # 80 columns by 24 rows; the kernel's structure has the rows first.
    assert resizes == [(99, module.TIOCSWINSZ, struct.pack("HHHH", 24, 80, 0, 0))]


"""Process group of the shell in the foreground unit tests."""
_SHELL_PID = 1234

"""Descriptor of the stand-in PTY in the foreground unit tests."""
_PTY_FD = 99

"""Descriptor of the stand-in report channel in the foreground unit tests."""
_CHANNEL_FD = 77

"""Variable that asks the proxy for foreground reports, as the plugin sets it."""
_FOREGROUND_VARIABLE = "OBSIDIAN_TERMINAL_FOREGROUND_FD"


class _Clock:
    """A clock that a test moves by hand."""

    def __init__(self) -> None:
        """Start at an arbitrary time, as `monotonic` does."""
        self.now = 1000.0

    def __call__(self) -> float:
        """Return the current time."""
        return self.now


class _Terminal:
    """Stands in for the PTY's foreground group, the argv reader and the wire.

    `group` is what `tcgetpgrp` returns, or an exception it raises. `argv`
    maps a group to what reading it gives. Every byte the channel writes is
    kept in `wire`. A group in `gone` has no process left; every other one
    has.
    """

    def __init__(
        self,
        module: ModuleType,
        monkeypatch: pytest.MonkeyPatch,
        clock: _Clock,
    ) -> None:
        """Build a real channel and reporter on the stand-ins."""
        self.clock = clock
        self.group: int | BaseException = _SHELL_PID
        self.argv: dict[int, list[bytes] | None] = {}
        self.reads: list[tuple[float, int]] = []
        self.wire = bytearray()
        self.gone: set[int] = set()
        self.signalled: list[int] = []
        monkeypatch.setattr(module, "tcgetpgrp", self._tcgetpgrp, raising=False)
        monkeypatch.setattr(module, "write", self._write)
        monkeypatch.setattr(module, "killpg", self._killpg, raising=False)
        self.channel = module._ForegroundChannel(_CHANNEL_FD)
        self.reporter = module._ForegroundReporter(
            self.channel, _PTY_FD, _SHELL_PID, self._read_argv, clock
        )

    def _tcgetpgrp(self, fd: int) -> int:
        """Return or raise what `group` says."""
        assert fd == _PTY_FD
        if isinstance(self.group, BaseException):
            raise self.group
        return self.group

    def _write(self, fd: int, data: bytes) -> int:
        """Take every byte offered to the channel."""
        assert fd == _CHANNEL_FD
        self.wire += data
        return len(data)

    def _killpg(self, pgid: int, sig: int) -> None:
        """Answer whether the group is there; no signal is ever sent."""
        assert sig == 0
        self.signalled.append(pgid)
        if pgid in self.gone:
            raise ProcessLookupError(errno.ESRCH, "no such process")

    def _read_argv(self, pid: int) -> list[bytes] | None:
        """Record the read and return what `argv` says."""
        self.reads.append((self.clock.now, pid))
        return self.argv.get(pid)

    def run(self, seconds: float, *, step: float = 0.01, events: bool = False) -> None:
        """Poll once every `step` for `seconds`, as loop turns would."""
        end = self.clock.now + seconds - 1e-9
        while self.clock.now < end:
            self.clock.now += step
            self.reporter.poll(events)

    def lines(self) -> list[object]:
        """Return the reports written so far, decoded."""
        return [json.loads(line) for line in bytes(self.wire).splitlines()]


@pytest.mark.skipif(sys.platform == "win32", reason="POSIX-only proxy")
def test_foreground_line_cuts_items_and_escapes_them() -> None:
    """Send argv[0] and four more items, each cut to 128 characters."""
    module = _load_unix_pseudoterminal_module()
    argv = [b"node", "é".encode() * 200, b"\xff\xfe", b'a"b\\c', b"\x01", b"six"]

    line = module._foreground_line(argv)

    assert line.endswith(b"\n")
    assert line.count(b"\n") == 1
    line.decode("ascii")
    report = json.loads(line)
    assert report == {
        "v": 1,
        "argv": ["node", "é" * 128, "��", 'a"b\\c', "\x01"],
    }
    assert module._foreground_line([]) == module._FOREGROUND_CLEAR_LINE
    assert module._FOREGROUND_CLEAR_LINE == b'{"v":1,"argv":[]}\n'


@pytest.mark.skipif(sys.platform == "win32", reason="POSIX-only proxy")
def test_foreground_line_carries_the_group_number() -> None:
    """Put the group's number last, also on a line with no argv."""
    module = _load_unix_pseudoterminal_module()

    assert module._foreground_line([b"vim"], 3) == b'{"v":1,"argv":["vim"],"g":3}\n'
    assert module._foreground_line([], 7) == b'{"v":1,"argv":[],"g":7}\n'
    assert module._foreground_line([b"vim"]) == b'{"v":1,"argv":["vim"]}\n'


@pytest.mark.skipif(sys.platform == "win32", reason="POSIX-only proxy")
def test_foreground_line_keeps_both_ends_of_a_long_item() -> None:
    """Keep the basename of a long path, and mask a long option and a long
    assignment whole."""
    module = _load_unix_pseudoterminal_module()
    # Xcode's python3 on macOS: 135 characters, and the name is at the end.
    python = (
        "/Applications/Xcode.app/Contents/Developer/Library/Frameworks/"
        "Python3.framework/Versions/3.9/Resources/Python.app/Contents/MacOS/Python"
    )
    option = "--require=/" + "x" * 200
    # A name longer than the start an item keeps: its "=" would be cut away.
    assignment = "A" * 40 + "=" + "y" * 200
    argv = [item.encode() for item in (python, option, assignment)]

    report = json.loads(module._foreground_line(argv))

    assert len(python) == 135
    assert report["argv"] == [python[:32] + python[-96:], "-=", "_="]
    assert report["argv"][0].endswith("/Contents/MacOS/Python")
    assert module._cut_argv_item("a" * 128) == "a" * 128
    assert module._cut_argv_item("--x" + "y" * 200).startswith("--x")


@pytest.mark.skipif(sys.platform == "win32", reason="POSIX-only proxy")
def test_foreground_line_keeps_the_raw_words() -> None:
    """Leave paths, case and versions as the process gave them."""
    module = _load_unix_pseudoterminal_module()
    argv = [b"/opt/homebrew/bin/Node", b"@scope/Pkg@1.2"]

    assert module._foreground_line(argv) == (
        b'{"v":1,"argv":["/opt/homebrew/bin/Node","@scope/Pkg@1.2"]}\n'
    )


@pytest.mark.skipif(sys.platform == "win32", reason="POSIX-only proxy")
@pytest.mark.parametrize(
    ("argv", "expected"),
    [
        # Perl's rewritten title: padding, then the environment.
        ([b"python3", b" " * 62, b"ANTHROPIC_API_KEY=sk-secret"], [b"python3"]),
        # Perl's empty title: argv[0] is the padding.
        ([b" " * 22, b"SECRET_ONE=s", b"PATH=/bin"], []),
        # Node's long title: no padding, the environment right after it.
        (
            [b"y" * 61, b"SECRET_ONE=s", b"PATH=/usr/bin", b"ODD-NAME.x=odd", b""],
            [b"y" * 61, b"_=", b"_=", b"=", b""],
        ),
        # Node's empty title: argv[0] is an environment string.
        ([b"SECRET_ONE=s", b"PATH=/bin", b"ODD-NAME.x=odd"], []),
        # bash's ``exec -a ''``.
        ([b"3", b"ODD-NAME.x=odd"], [b"3", b"="]),
        # Masked in place: the words after it keep their positions.
        ([b"env", b"API_KEY=secret", b"claude"], [b"env", b"_=", b"claude"]),
        (
            [b"uvx", b"--from", b"openhands==1.2", b"openhands"],
            [b"uvx", b"--from", b"_=", b"openhands"],
        ),
        (
            [b"python3", b"-X", b"frozen_modules=off", b"-m", b"aider"],
            [b"python3", b"-X", b"_=", b"-m", b"aider"],
        ),
        # An option with a "=" keeps only its "-"; nothing after a "=" is sent,
        # whatever comes before it.
        (
            [b"node", b"--max-old-space-size=4096", b"/x/bin/claude"],
            [b"node", b"-=", b"/x/bin/claude"],
        ),
        ([b"node", b"--inspect=0"], [b"node", b"-="]),
        ([b"node", b"-X=SECRET"], [b"node", b"-="]),
        ([b"node", b"a/b=SECRET"], [b"node", b"="]),
        # Old npm exports its config with "/" in the name.
        ([b"npm_config_//registry.npmjs.org/:_authToken=SECRET"], []),
        (
            [b"env", b"npm_config_//registry.npmjs.org/:_authToken=SECRET", b"claude"],
            [b"env", b"=", b"claude"],
        ),
        # A title that fills the argv area runs into the first environment
        # string, as one item.
        ([b"/opt/app: worker API_KEY=sk-SECRET"], []),
        ([b"-worker API_KEY=sk-SECRET"], []),
        # A lowercase name is an identifier; the others are not.
        (
            [b"env", b"a=b", b"1A=x", b"=x", "é=x".encode()],
            [b"env", b"_=", b"=", b"=", b"="],
        ),
        # Empty items stay: node's short title, and npm.
        ([b"renamed-agent", b"", b""], [b"renamed-agent", b"", b""]),
        ([b"npm exec", b"", b"", b"", b""], [b"npm exec", b"", b"", b"", b""]),
        # Deliberate logo costs, none a likely command: an assignment as
        # argv[0] (Neovim before, none now); a non-identifier assignment of a
        # program's path after a wrapper (Neovim before, none now); a blank
        # value of a wrapper's option (psql before, none now); a path with a
        # "=" in a directory, as argv[0] (Claude before, none now) or after a
        # runtime (Claude before, Node.js now); and a module named like an
        # assignment (Neovim before, Python now).
        ([b"FOO=/usr/bin/nvim"], []),
        ([b"env", b"a.b=/usr/bin/nvim", b"vim"], [b"env", b"=", b"vim"]),
        ([b"sudo", b"-u", b"  ", b"psql"], [b"sudo", b"-u"]),
        ([b"/x/a=b/claude", b"x"], []),
        ([b"node", b"/x/a=b/node_modules/.bin/claude"], [b"node", b"="]),
        ([b"python3", b"-m", b"FOO=/usr/bin/nvim"], [b"python3", b"-m", b"_="]),
        # Any ASCII whitespace ends the argv.
        ([b"env", b"\t \n", b"nvim"], [b"env"]),
        ([b"-zsh"], [b"-zsh"]),
        # Only the first five items are looked at.
        ([b"a", b"b", b"c", b"d", b"e", b"F=1"], [b"a", b"b", b"c", b"d", b"e"]),
        ([], []),
    ],
)
def test_report_argv_masks_what_may_be_environment(
    argv: list[bytes], expected: list[bytes]
) -> None:
    """Mask or leave out every item that may be an environment string."""
    module = _load_unix_pseudoterminal_module()

    assert module._report_argv(argv) == expected


@pytest.mark.skipif(sys.platform == "win32", reason="POSIX-only proxy")
def test_foreground_line_sends_no_environment_of_a_rewritten_title() -> None:
    """Send none of the environment that a rewritten title leaves in macOS's argv."""
    module = _load_unix_pseudoterminal_module()
    secret = b"sk-ant-SECRET"
    # Perl's ``$0=q(python3)``: padding, then the environment.
    perl = _procargs2(
        3,
        b"/usr/bin/perl",
        b"python3",
        b" " * 62,
        b"ANTHROPIC_API_KEY=" + secret,
        b"PATH=/bin",
    )
    # Node's long ``process.title``: the environment right after it.
    long_title = _procargs2(
        5,
        b"/x/node",
        b"y" * 61,
        b"ANTHROPIC_API_KEY=" + secret,
        b"PATH=/bin",
        b"ODD-NAME.x=" + secret,
        b"HOME=/h",
    )
    # Node's ``process.title=''``: the parser steps over the empty argv[0].
    empty_title = (
        struct.pack("@i", 3)
        + b"/x/node"
        + bytes(40)
        + b"ANTHROPIC_API_KEY="
        + secret
        + b"\0PATH=/bin\0HOME=/h\0"
    )

    lines = [
        module._foreground_line(module._parse_procargs2(data), 1)
        for data in (perl, long_title, empty_title)
    ]

    assert lines[0] == b'{"v":1,"argv":["python3"],"g":1}\n'
    assert json.loads(lines[1]) == {
        "v": 1,
        "argv": ["y" * 61, "_=", "_=", "=", "_="],
        "g": 1,
    }
    assert lines[2] == b'{"v":1,"argv":[],"g":1}\n'
    for line in lines:
        assert secret not in line
        assert b"ANTHROPIC" not in line
        assert b"PATH" not in line
        assert b"ODD-NAME" not in line
        assigned = [item for item in json.loads(line)["argv"] if "=" in item]
        assert all(item in ("_=", "=") for item in assigned)


@pytest.mark.skipif(sys.platform == "win32", reason="POSIX-only proxy")
@pytest.mark.parametrize(
    ("data", "expected"),
    [
        # Perl's rewritten title: padding, then the environment.
        (
            b"python3\0" + b" " * 20 + b"\0SECRET=s3cr3t\0",
            b'{"v":1,"argv":["python3"],"g":2}\n',
        ),
        (
            b"title\0SECRET=s3cr3t\0ODD-NAME.x=s3cr3t\0",
            b'{"v":1,"argv":["title","_=","="],"g":2}\n',
        ),
        (b"SECRET=s3cr3t\0PATH=/bin\0", b'{"v":1,"argv":[],"g":2}\n'),
        (
            b"env\0API_KEY=s3cr3t\0claude\0",
            b'{"v":1,"argv":["env","_=","claude"],"g":2}\n',
        ),
        (b"npm exec\0", b'{"v":1,"argv":["npm exec"],"g":2}\n'),
        (b"node server", b'{"v":1,"argv":["node server"],"g":2}\n'),
        # A title written over the argv area's last NUL: the kernel gives the
        # title and the first environment string as one item.
        (b"myd: serving requests API_KEY=s3cr3t\0", b'{"v":1,"argv":[],"g":2}\n'),
    ],
)
def test_foreground_line_sends_no_environment_from_proc_cmdline(
    data: bytes, expected: bytes
) -> None:
    """Send none of the environment that a rewritten title leaves in Linux's argv."""
    module = _load_unix_pseudoterminal_module()

    line = module._foreground_line(module._split_cmdline(data), 2)

    assert line == expected
    assert b"s3cr3t" not in line


@pytest.mark.skipif(sys.platform == "win32", reason="POSIX-only proxy")
def test_foreground_line_sends_no_environment_name_cut_by_the_cmdline_read() -> None:
    """Send no part of an environment name that the read of a long title cut."""
    module = _load_unix_pseudoterminal_module()
    # A title over the whole argv area: the kernel goes on into the
    # environment, and the read ends inside the first name.
    data = (b"t" * 4091 + b"API_KEY=sk-SECRET\0")[:_CMDLINE_BYTES]
    assert len(data) == module._LINUX_CMDLINE_BYTES

    argv = module._split_cmdline(data)
    # The reporter sends no argv for a first read that gives None.
    line = module._foreground_line(() if argv is None else argv, 2)

    assert argv is None
    assert line == b'{"v":1,"argv":[],"g":2}\n'
    assert b"API_K" not in line
    assert b"SECRET" not in line


@pytest.mark.skipif(sys.platform == "win32", reason="POSIX-only proxy")
def test_foreground_line_sends_nothing_after_an_equals_sign() -> None:
    """Send no text after any "=" of every argv of up to four items of a vocabulary."""
    module = _load_unix_pseudoterminal_module()
    vocabulary = (
        b"node",
        b"/x/bin/claude",
        b"--inspect",
        b"my title",
        b"FOO=SECRETa",
        b"a.b=SECRETb",
        b"a/b=SECRETc",
        b"-X=SECRETd",
        b"/x/a=SECRETe/claude",
        b"npm_config_//r/:_authToken=SECRETf",
        b"/opt/app: worker API_KEY=SECRETg",
        b"x==SECRETh",
        b"=SECRETi",
        b" ",
        b"",
    )
    # The text after each "=" of each item.
    tails = {
        item: [
            item[at + 1 :].decode()
            for at in range(len(item))
            if item[at : at + 1] == b"=" and item[at + 1 :]
        ]
        for item in vocabulary
    }
    count = 0

    for length in range(5):
        for argv in itertools.product(vocabulary, repeat=length):
            line = module._foreground_line(argv, 1)
            text = line.decode("ascii")
            sent = json.loads(line)["argv"]
            assert all("=" not in item[:-1] for item in sent), argv
            assert not any(tail in text for item in argv for tail in tails[item]), argv
            count += 1

    assert count == sum(len(vocabulary) ** length for length in range(5))


@pytest.mark.skipif(sys.platform == "win32", reason="POSIX-only proxy")
def test_reporter_reports_no_argv_for_a_group_whose_name_is_environment(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Report a group whose argv[0] is an environment string by its number alone."""
    module = _load_unix_pseudoterminal_module()
    terminal = _Terminal(module, monkeypatch, _Clock())
    terminal.argv[555] = [b"SECRET=s", b"PATH=/bin"]

    terminal.group = 555
    terminal.run(3.0)

    assert terminal.lines() == [{"v": 1, "argv": [], "g": 1}]
    assert len(terminal.reads) >= 3
    assert b"SECRET" not in terminal.wire


def _procargs2(argc: int, path: bytes, *strings: bytes, padding: int = 3) -> bytes:
    """Build a ``KERN_PROCARGS2`` buffer as the macOS kernel lays it out."""
    return b"".join(
        (
            struct.pack("@i", argc),
            path,
            b"\0" * (1 + padding),
            *(string + b"\0" for string in strings),
        )
    )


@pytest.mark.skipif(sys.platform == "win32", reason="POSIX-only proxy")
@pytest.mark.parametrize(
    ("data", "expected"),
    [
        (_procargs2(2, b"/bin/sleep", b"sleep", b"3", b"PATH=/bin"), [b"sleep", b"3"]),
        (
            _procargs2(7, b"/x/node", *(b"%d" % n for n in range(7)), b"HOME=/h"),
            [b"0", b"1", b"2", b"3", b"4"],
        ),
        # An empty argument after argv[0] survives.
        (_procargs2(3, b"/bin/echo", b"echo", b"", b"x"), [b"echo", b"", b"x"]),
        (_procargs2(1, b"/bin/zsh", b"-zsh", padding=0), [b"-zsh"]),
        # A buffer too small for the process: argc, then zeros.
        (struct.pack("@i", 2) + bytes(12), None),
        (_procargs2(0, b"/bin/sleep", b"PATH=/bin"), None),
        (_procargs2(1, b"", b"sleep"), None),
        (b"\x01\x00", None),
        (b"", None),
        # A last argument without its NUL ends the argv.
        (struct.pack("@i", 2) + b"/bin/a\0\0a\0trunc", [b"a"]),
    ],
)
def test_parse_procargs2_reads_only_the_argv(
    data: bytes, expected: list[bytes] | None
) -> None:
    """Take up to five argv items and never the environment after them."""
    module = _load_unix_pseudoterminal_module()

    assert module._parse_procargs2(data) == expected


@pytest.mark.skipif(sys.platform == "win32", reason="POSIX-only proxy")
@pytest.mark.parametrize(
    ("data", "expected"),
    [
        (b"sleep\x003\x00", [b"sleep", b"3"]),
        (b"a\0b\0c\0d\0e\0f\0", [b"a", b"b", b"c", b"d", b"e"]),
        # A process that rewrote its title without NULs.
        (b"node server", [b"node server"]),
        (b"", None),
        (b"\0", None),
    ],
)
def test_split_cmdline_reads_the_proc_layout(
    data: bytes, expected: list[bytes] | None
) -> None:
    """Split ``/proc/<pid>/cmdline`` on NUL; a zombie's empty file is unreadable."""
    module = _load_unix_pseudoterminal_module()

    assert module._split_cmdline(data) == expected


@pytest.mark.skipif(sys.platform == "win32", reason="POSIX-only proxy")
@pytest.mark.parametrize(
    ("length", "data", "expected"),
    [
        # A title over the argv area, cut inside an environment name.
        (_CMDLINE_BYTES, b"t" * 4091 + b"API_K", None),
        (
            _CMDLINE_BYTES,
            b"node\0" + b"x" * 4085 + b"\0API_K",
            [b"node", b"x" * 4085],
        ),
        # A full read that ends in NUL keeps every item.
        (
            _CMDLINE_BYTES,
            b"node\0" + b"x" * 4090 + b"\0",
            [b"node", b"x" * 4090],
        ),
        # A shorter read was not cut: its last item stays.
        (_CMDLINE_BYTES - 1, b"node\0" + b"x" * 4090, [b"node", b"x" * 4090]),
    ],
    ids=[
        "title-cut-in-a-name",
        "item-cut-in-a-name",
        "full-read-ending-in-nul",
        "short-read-without-nul",
    ],
)
def test_split_cmdline_drops_an_item_cut_by_the_read(
    length: int, data: bytes, expected: list[bytes] | None
) -> None:
    """Drop the last item of a full read without NUL; keep it in a shorter one."""
    module = _load_unix_pseudoterminal_module()
    assert module._LINUX_CMDLINE_BYTES == _CMDLINE_BYTES
    assert len(data) == length

    assert module._split_cmdline(data) == expected


@pytest.mark.skipif(
    sys.platform not in ("darwin", "linux"), reason="readers exist on macOS and Linux"
)
def test_argv_reader_reads_a_live_process_and_not_a_gone_one() -> None:
    """Read this platform's argv of a child, and nothing once it is collected."""
    module = _load_unix_pseudoterminal_module()
    read_argv = module._argv_reader()
    marker = _marker(30)
    child = subprocess.Popen(["sleep", marker])
    try:
        deadline = time.monotonic() + 5.0
        argv = read_argv(child.pid)
        while argv != [b"sleep", marker.encode()] and time.monotonic() < deadline:
            # Between fork and exec the child still runs Python.
            time.sleep(0.01)
            argv = read_argv(child.pid)
        assert argv == [b"sleep", marker.encode()]
    finally:
        child.kill()
        child.wait()
    assert read_argv(child.pid) is None


@pytest.mark.skipif(sys.platform == "win32", reason="POSIX-only proxy")
@pytest.mark.parametrize("platform", ["darwin", "freebsd14", "sunos5"])
def test_argv_reader_falls_back_to_reading_nothing(
    monkeypatch: pytest.MonkeyPatch, platform: str
) -> None:
    """Report only the shell where no reader exists or it cannot be set up."""
    module = _load_unix_pseudoterminal_module()

    def broken(_name: str) -> ModuleType:
        """Fail as a Python without ``ctypes`` would."""
        raise ImportError("ctypes")

    monkeypatch.setattr(module, "sys", SimpleNamespace(platform=platform))
    monkeypatch.setattr(module, "import_module", broken, raising=False)

    reader = module._argv_reader()

    assert reader is module._read_no_argv
    assert reader(os.getpid()) is None


@pytest.mark.skipif(sys.platform == "win32", reason="POSIX-only proxy")
def test_channel_writes_a_line_once() -> None:
    """Send an offered line, and nothing for the same line offered again."""
    module = _load_unix_pseudoterminal_module()
    ours, peer = socket.socketpair()
    try:
        ours.setblocking(False)
        peer.setblocking(False)
        channel = module._ForegroundChannel(ours.fileno())
        line = b'{"v":1,"argv":["vim"]}\n'

        # The plugin starts out assuming the shell: nothing to say.
        channel.offer(module._FOREGROUND_CLEAR_LINE)
        channel.flush()
        with pytest.raises(BlockingIOError):
            peer.recv(4096)
        channel.offer(line)
        channel.flush()
        channel.offer(line)
        channel.flush()

        assert peer.recv(4096) == line
        with pytest.raises(BlockingIOError):
            peer.recv(4096)
    finally:
        ours.close()
        peer.close()


@pytest.mark.skipif(sys.platform == "win32", reason="POSIX-only proxy")
@pytest.mark.usefixtures("_deadline")
def test_channel_keeps_a_line_the_reader_has_no_room_for() -> None:
    """Return at once from a full channel and send the line on a later flush."""
    module = _load_unix_pseudoterminal_module()
    ours, peer = socket.socketpair()
    try:
        ours.setblocking(False)
        peer.setblocking(False)
        filler = 0
        with suppress(BlockingIOError):
            while True:
                filler += ours.send(b"f" * 4096)
        channel = module._ForegroundChannel(ours.fileno())
        line = b'{"v":1,"argv":["htop"]}\n'

        channel.offer(line)
        channel.flush()

        received = bytearray()
        while len(received) < filler + len(line):
            with suppress(BlockingIOError):
                received += peer.recv(65536)
            channel.flush()
        assert bytes(received[filler:]) == line
        assert not channel.closed
    finally:
        ours.close()
        peer.close()


@pytest.mark.skipif(sys.platform == "win32", reason="POSIX-only proxy")
def test_channel_finishes_a_partial_line_before_the_next(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Write the rest of a line in flight first; a newer offer replaces a queued one."""
    module = _load_unix_pseudoterminal_module()
    wire = bytearray()
    room = [5]

    def fake_write(fd: int, data: bytes) -> int:
        """Take at most `room[0]` bytes, then report that more would block."""
        assert fd == _CHANNEL_FD
        if not room[0]:
            raise BlockingIOError
        taken = data[: room[0]]
        room[0] -= len(taken)
        wire.extend(taken)
        return len(taken)

    monkeypatch.setattr(module, "write", fake_write)
    channel = module._ForegroundChannel(_CHANNEL_FD)
    first, second, third = (
        b'{"v":1,"argv":["%s"]}\n' % name for name in (b"a", b"b", b"c")
    )

    channel.offer(first)
    channel.flush()
    channel.offer(second)
    channel.offer(third)
    assert bytes(wire) == first[:5]
    room[0] = 1 << 20
    channel.flush()

    assert bytes(wire) == first + third


@pytest.mark.skipif(sys.platform == "win32", reason="POSIX-only proxy")
def test_channel_closes_silently_when_the_reader_is_gone(
    capfd: pytest.CaptureFixture[str],
) -> None:
    """Stop writing to a channel whose reader closed, without raising or printing."""
    module = _load_unix_pseudoterminal_module()
    ours, peer = socket.socketpair()
    try:
        ours.setblocking(False)
        peer.close()
        channel = module._ForegroundChannel(ours.fileno())

        channel.offer(b'{"v":1,"argv":["top"]}\n')
        channel.flush()
        assert channel.closed
        channel.offer(b'{"v":1,"argv":["less"]}\n')
        channel.flush()

        assert channel.closed
        assert capfd.readouterr() == ("", "")
    finally:
        ours.close()


@pytest.mark.skipif(sys.platform == "win32", reason="POSIX-only proxy")
def test_reporter_says_nothing_while_the_shell_is_in_front(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Offer nothing at start with the shell's group in front, and read nothing."""
    module = _load_unix_pseudoterminal_module()
    terminal = _Terminal(module, monkeypatch, _Clock())

    terminal.run(3.0, events=True)

    assert terminal.wire == b""
    assert terminal.reads == []


@pytest.mark.skipif(sys.platform == "win32", reason="POSIX-only proxy")
def test_reporter_ignores_a_group_shorter_than_the_settle_time(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Never read or report a job that ends before it settles (``ls``)."""
    module = _load_unix_pseudoterminal_module()
    terminal = _Terminal(module, monkeypatch, _Clock())
    terminal.argv[555] = [b"ls"]

    terminal.group = 555
    terminal.run(0.04)
    terminal.group = _SHELL_PID
    terminal.run(1.0)

    assert terminal.wire == b""
    assert terminal.reads == []


@pytest.mark.skipif(sys.platform == "win32", reason="POSIX-only proxy")
def test_reporter_reports_a_settled_group_once_and_reads_it_again(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Report a group after the settle time; same argv on later reads sends nothing."""
    module = _load_unix_pseudoterminal_module()
    clock = _Clock()
    terminal = _Terminal(module, monkeypatch, clock)
    terminal.argv[555] = [b"claude"]
    start = clock.now

    terminal.group = 555
    terminal.run(0.04)
    assert terminal.wire == b""
    terminal.run(0.02)
    assert terminal.lines() == [{"v": 1, "argv": ["claude"], "g": 1}]
    terminal.run(10.0)

    assert terminal.lines() == [{"v": 1, "argv": ["claude"], "g": 1}]
    first = terminal.reads[0][0]
    assert first - start == pytest.approx(0.05, abs=0.011)
    offsets = [at - first for at, _pid in terminal.reads]
    # Each read lands on the first poll at or after it is due; later reads
    # count from the poll before them, so the steps add up.
    assert offsets[:8] == pytest.approx(
        [0.0, 0.05, 0.1, 0.2, 0.5, 1.0, 3.0, 5.0], abs=0.04
    )
    assert {pid for _at, pid in terminal.reads} == {555}


@pytest.mark.skipif(sys.platform == "win32", reason="POSIX-only proxy")
def test_reporter_corrects_a_read_before_the_exec_within_150_ms(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Report the program within 150 ms of the job's start when the first read
    finds the shell's copy, waking as the loop does. With the view's 250 ms
    dwell and about 90 ms for a shell to start a job, its logo shows within
    500 ms of Enter."""
    module = _load_unix_pseudoterminal_module()
    clock = _Clock()
    terminal = _Terminal(module, monkeypatch, clock)
    reporter = terminal.reporter
    terminal.argv[555] = [b"-zsh"]
    # The line's echo is the last event; the job then takes the terminal.
    reporter.poll(True)
    terminal.group = 555
    start = clock.now

    while len(terminal.wire.splitlines()) < 2 and clock.now - start < 1.0:
        clock.now += reporter.timeout(module._SELECT_TIMEOUT_SECONDS)
        if terminal.reads:
            # The job has exec'd since the first read.
            terminal.argv[555] = [b"claude"]
        reporter.poll(False)

    assert terminal.lines() == [
        {"v": 1, "argv": ["-zsh"], "g": 1},
        {"v": 1, "argv": ["claude"], "g": 1},
    ]
    assert clock.now - start <= 0.15 + 1e-9


@pytest.mark.skipif(sys.platform == "win32", reason="POSIX-only proxy")
def test_reporter_reports_an_argv_that_changes_on_a_later_read(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Send a new line when a launcher has exec'd the program in place."""
    module = _load_unix_pseudoterminal_module()
    terminal = _Terminal(module, monkeypatch, _Clock())
    terminal.argv[555] = [b"env", b"node", b"/x/bin/pi"]

    terminal.group = 555
    terminal.run(0.1)
    terminal.argv[555] = [b"node", b"/x/bin/pi"]
    terminal.run(0.3)

    assert terminal.lines() == [
        {"v": 1, "argv": ["env", "node", "/x/bin/pi"], "g": 1},
        {"v": 1, "argv": ["node", "/x/bin/pi"], "g": 1},
    ]


@pytest.mark.skipif(sys.platform == "win32", reason="POSIX-only proxy")
def test_reporter_reports_the_shell_back_at_once(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Send the clear line on the first poll that sees the shell's group again."""
    module = _load_unix_pseudoterminal_module()
    terminal = _Terminal(module, monkeypatch, _Clock())
    terminal.argv[555] = [b"lazygit"]
    terminal.group = 555
    terminal.run(0.1)

    terminal.group = _SHELL_PID
    terminal.reporter.poll(False)

    assert terminal.lines() == [
        {"v": 1, "argv": ["lazygit"], "g": 1},
        {"v": 1, "argv": []},
    ]


@pytest.mark.skipif(sys.platform == "win32", reason="POSIX-only proxy")
def test_reporter_reports_an_unreadable_group_with_no_argv(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Report a group whose first read fails by its number alone; a failed
    reread keeps what was reported."""
    module = _load_unix_pseudoterminal_module()
    terminal = _Terminal(module, monkeypatch, _Clock())
    terminal.argv[555] = [b"vim"]
    terminal.group = 555
    terminal.run(0.3)

    # Another user's program (sudo) comes to the front without the shell between.
    terminal.group = 666
    terminal.run(2.0)
    assert terminal.lines() == [
        {"v": 1, "argv": ["vim"], "g": 1},
        {"v": 1, "argv": [], "g": 2},
    ]

    # A program read once and unreadable later keeps its line.
    terminal.argv[777] = [b"node"]
    terminal.group = 777
    terminal.run(0.1)
    terminal.argv[777] = None
    terminal.run(3.0)
    assert terminal.lines()[2:] == [{"v": 1, "argv": ["node"], "g": 3}]


@pytest.mark.skipif(sys.platform == "win32", reason="POSIX-only proxy")
def test_reporter_reports_an_unreadable_group_after_the_shell(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Tell an unreadable program from the shell: its line has its number."""
    module = _load_unix_pseudoterminal_module()
    terminal = _Terminal(module, monkeypatch, _Clock())

    terminal.group = 666
    terminal.run(2.0)

    assert terminal.lines() == [{"v": 1, "argv": [], "g": 1}]
    assert len(terminal.reads) >= 3


@pytest.mark.skipif(sys.platform == "win32", reason="POSIX-only proxy")
def test_reporter_numbers_each_new_group_and_never_sends_its_id(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Give 1, 2, 3 to three jobs in turn, whatever their group ids."""
    module = _load_unix_pseudoterminal_module()
    terminal = _Terminal(module, monkeypatch, _Clock())

    for pgid, name in ((4321, b"vim"), (4400, b"htop"), (5000, b"vim")):
        terminal.argv[pgid] = [name]
        terminal.group = pgid
        terminal.run(0.1)
        terminal.gone.add(pgid)
        terminal.group = _SHELL_PID
        terminal.run(0.05)

    assert terminal.lines() == [
        {"v": 1, "argv": ["vim"], "g": 1},
        {"v": 1, "argv": []},
        {"v": 1, "argv": ["htop"], "g": 2},
        {"v": 1, "argv": []},
        {"v": 1, "argv": ["vim"], "g": 3},
        {"v": 1, "argv": []},
    ]
    for pgid in (b"4321", b"4400", b"5000"):
        assert pgid not in terminal.wire


@pytest.mark.skipif(sys.platform == "win32", reason="POSIX-only proxy")
def test_reporter_gives_a_job_brought_back_its_number_again(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Number a suspended job the same when ``fg`` brings it back, even after
    another job, and a new job after it the next number."""
    module = _load_unix_pseudoterminal_module()
    terminal = _Terminal(module, monkeypatch, _Clock())
    terminal.argv[555] = [b"vim"]
    terminal.argv[666] = [b"less"]
    terminal.argv[777] = [b"htop"]

    # vim, Ctrl-Z; less, Ctrl-Z; fg %1; Ctrl-Z; fg %2.
    for pgid in (555, 666, 555, 666):
        terminal.group = pgid
        terminal.run(0.1)
        terminal.group = _SHELL_PID
        terminal.run(0.05)
    terminal.group = 777
    terminal.run(0.1)

    assert terminal.lines() == [
        {"v": 1, "argv": ["vim"], "g": 1},
        {"v": 1, "argv": []},
        {"v": 1, "argv": ["less"], "g": 2},
        {"v": 1, "argv": []},
        {"v": 1, "argv": ["vim"], "g": 1},
        {"v": 1, "argv": []},
        {"v": 1, "argv": ["less"], "g": 2},
        {"v": 1, "argv": []},
        {"v": 1, "argv": ["htop"], "g": 3},
    ]


@pytest.mark.skipif(sys.platform == "win32", reason="POSIX-only proxy")
def test_reporter_gives_a_new_number_to_a_group_id_used_again(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Forget a group once it is gone, so a new job that gets its id is new."""
    module = _load_unix_pseudoterminal_module()
    terminal = _Terminal(module, monkeypatch, _Clock())
    terminal.argv[555] = [b"vim"]
    terminal.group = 555
    terminal.run(0.1)

    # The job ends: the shell takes the terminal back once it has reaped it.
    terminal.gone.add(555)
    terminal.group = _SHELL_PID
    terminal.run(0.05)
    assert 555 in terminal.signalled
    # Much later the system gives the same id to the next job.
    terminal.gone.discard(555)
    terminal.argv[555] = [b"htop"]
    terminal.group = 555
    terminal.run(0.1)

    assert terminal.lines()[-1] == {"v": 1, "argv": ["htop"], "g": 2}


@pytest.mark.skipif(sys.platform == "win32", reason="POSIX-only proxy")
def test_reporter_keeps_the_numbers_of_eight_groups(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Keep the eight newest groups; the oldest gets a new number when it comes back."""
    module = _load_unix_pseudoterminal_module()
    terminal = _Terminal(module, monkeypatch, _Clock())
    groups = [600 + index for index in range(9)]
    for pgid in groups:
        terminal.argv[pgid] = [str(pgid).encode()]
        terminal.group = pgid
        terminal.run(0.1)
        terminal.group = _SHELL_PID
        terminal.run(0.05)

    # The newest is still known, the oldest no longer.
    for pgid in (groups[-1], groups[0]):
        terminal.group = pgid
        terminal.run(0.1)
        terminal.group = _SHELL_PID
        terminal.run(0.05)

    numbers = [json.loads(raw).get("g") for raw in bytes(terminal.wire).splitlines()]
    assert [number for number in numbers if number is not None] == [
        *range(1, 10),
        9,
        10,
    ]
    assert module._FOREGROUND_GROUPS_KEPT == 8


@pytest.mark.skipif(sys.platform == "win32", reason="POSIX-only proxy")
@pytest.mark.parametrize("group", [OSError(errno.ENOTTY, "no tty"), 0, -1])
def test_reporter_ignores_a_foreground_it_cannot_tell(
    monkeypatch: pytest.MonkeyPatch, group: int | BaseException
) -> None:
    """Keep what was reported when ``tcgetpgrp`` fails or names no group.

    No read stays due then: past the fast checks the loop waits its default
    again instead of polling without a pause.
    """
    module = _load_unix_pseudoterminal_module()
    clock = _Clock()
    terminal = _Terminal(module, monkeypatch, clock)
    terminal.argv[555] = [b"less"]
    terminal.group = 555
    terminal.run(0.1)
    reads = len(terminal.reads)

    terminal.group = group
    terminal.run(3.0, events=True)
    clock.now += 0.31

    assert terminal.lines() == [{"v": 1, "argv": ["less"], "g": 1}]
    assert terminal.reporter.timeout(0.5) == 0.5
    terminal.run(60.0, step=0.5)
    assert terminal.reporter.timeout(0.5) == 0.5
    assert len(terminal.reads) == reads

    # The same group told again is read again, and its line is not sent twice.
    terminal.group = 555
    terminal.run(0.1)
    assert len(terminal.reads) > reads
    assert terminal.lines() == [{"v": 1, "argv": ["less"], "g": 1}]


@pytest.mark.skipif(sys.platform == "win32", reason="POSIX-only proxy")
def test_reporter_times_the_loop(monkeypatch: pytest.MonkeyPatch) -> None:
    """Wait the default when idle, 20 ms after events, and up to a due read."""
    module = _load_unix_pseudoterminal_module()
    clock = _Clock()
    terminal = _Terminal(module, monkeypatch, clock)
    reporter = terminal.reporter

    assert reporter.timeout(0.5) == 0.5
    reporter.poll(True)
    assert reporter.timeout(0.5) == pytest.approx(0.02)
    assert reporter.timeout(0.01) == pytest.approx(0.01)
    clock.now += 0.31
    assert reporter.timeout(0.5) == 0.5

    terminal.argv[555] = [b"pi"]
    terminal.group = 555
    reporter.poll(False)
    clock.now += 0.03
    assert reporter.timeout(0.5) == pytest.approx(0.02)
    clock.now += 0.1
    # Past due: never below zero.
    assert reporter.timeout(0.5) == 0.0
    reporter.poll(False)
    assert reporter.timeout(0.5) == pytest.approx(0.05)


@pytest.mark.skipif(sys.platform == "win32", reason="POSIX-only proxy")
def test_reporter_checks_fast_only_while_the_shell_is_in_front(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Keep the 20 ms checks for the shell, where a job can start; a program
    that writes goes by its reads alone, and its end is still told at once."""
    module = _load_unix_pseudoterminal_module()
    clock = _Clock()
    terminal = _Terminal(module, monkeypatch, clock)
    reporter = terminal.reporter
    terminal.argv[555] = [b"node"]
    terminal.group = 555
    terminal.run(2.0)

    # Twenty seconds of a program that writes ten times a second, woken as the
    # loop wakes: by a write, by the fast checks or by a read that is due.
    end = clock.now + 20.0
    next_write = clock.now + 0.1
    turns = 0
    while clock.now < end:
        wait = reporter.timeout(module._SELECT_TIMEOUT_SECONDS)
        events = next_write <= clock.now + wait
        clock.now = next_write if events else clock.now + wait
        if events:
            next_write += 0.1
        reporter.poll(events)
        turns += 1
    # One turn per write and one per read; the fast checks would add four
    # turns to each write.
    assert turns < 20 * 10 + 20
    assert terminal.lines() == [{"v": 1, "argv": ["node"], "g": 1}]

    # It ends: the shell's prompt is the event that tells it, at once.
    terminal.group = _SHELL_PID
    reporter.poll(True)
    assert terminal.lines()[-1] == {"v": 1, "argv": []}
    assert reporter.timeout(0.5) == pytest.approx(0.02)
    clock.now += 0.31
    assert reporter.timeout(0.5) == 0.5


@pytest.mark.skipif(sys.platform == "win32", reason="POSIX-only proxy")
def test_reporter_checks_fast_after_input_whatever_group_is_in_front(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Catch a silent job that a nested shell starts after Enter within 100 ms,
    as from the pty child's own prompt."""
    module = _load_unix_pseudoterminal_module()
    clock = _Clock()
    terminal = _Terminal(module, monkeypatch, clock)
    reporter = terminal.reporter
    # ``bash`` started from zsh: its own group, reported, and past the reads
    # that follow its start.
    terminal.argv[555] = [b"bash", b"--norc"]
    terminal.group = 555
    terminal.run(2.0)
    assert terminal.lines() == [{"v": 1, "argv": ["bash", "--norc"], "g": 1}]

    # Its output alone opens no fast checks.
    reporter.poll(True)
    assert reporter.timeout(0.5) == 0.5
    # Input does, for 300 ms: ``cd``, which starts no job.
    reporter.poll(True, True)
    assert reporter.timeout(0.5) == pytest.approx(0.02)
    clock.now += 0.31
    assert reporter.timeout(0.5) == 0.5

    # Enter, and the nested shell starts a silent job.
    reporter.poll(True, True)
    entered = clock.now
    clock.now += 0.005
    terminal.argv[556] = [b"sleep", b"100"]
    terminal.group = 556
    while len(terminal.lines()) < 2 and clock.now < entered + 1.0:
        clock.now += reporter.timeout(module._SELECT_TIMEOUT_SECONDS)
        reporter.poll(False)
    assert terminal.lines()[-1] == {"v": 1, "argv": ["sleep", "100"], "g": 2}
    # 20 ms to see the group, and its 50 ms to settle.
    assert clock.now - entered < 0.1


@pytest.mark.skipif(sys.platform == "win32", reason="POSIX-only proxy")
def test_reporter_closes_the_channel_on_an_error_it_does_not_expect(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Close the channel, raise nothing, and stop checking: the terminal goes on."""
    module = _load_unix_pseudoterminal_module()
    clock = _Clock()
    terminal = _Terminal(module, monkeypatch, clock)

    def read_argv(_pid: int) -> list[bytes] | None:
        """Fail as nothing in the reader should."""
        raise RuntimeError("unexpected")

    terminal.reporter._read_argv = read_argv
    terminal.argv[555] = [b"vim"]
    terminal.group = 555
    terminal.run(0.2)

    assert terminal.channel.closed
    assert terminal.wire == b""
    assert terminal.reporter.timeout(0.5) == 0.5
    terminal.group = OSError("must not be asked")
    terminal.run(1.0, events=True)


@pytest.mark.skipif(sys.platform == "win32", reason="POSIX-only proxy")
def test_reporter_closes_the_channel_when_its_clock_fails(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Give the loop its default wait and close the channel, raising nothing."""
    module = _load_unix_pseudoterminal_module()
    terminal = _Terminal(module, monkeypatch, _Clock())

    def now() -> float:
        """Fail as `monotonic` never does."""
        raise ValueError("no clock")

    terminal.reporter._now = now

    assert terminal.reporter.timeout(0.5) == 0.5
    assert terminal.channel.closed
    terminal.reporter.poll(True)
    assert terminal.wire == b""


@pytest.mark.skipif(sys.platform == "win32", reason="POSIX-only proxy")
def test_reporter_stops_with_a_closed_channel(monkeypatch: pytest.MonkeyPatch) -> None:
    """Stop checking the foreground once nobody reads the reports."""
    module = _load_unix_pseudoterminal_module()
    terminal = _Terminal(module, monkeypatch, _Clock())
    terminal.argv[555] = [b"pi"]
    terminal.group = 555
    terminal.run(0.1)
    terminal.channel.closed = True

    terminal.group = OSError("must not be asked")
    terminal.run(1.0, events=True)

    assert terminal.reporter.timeout(0.5) == 0.5
    assert len(terminal.reads) == 1


@pytest.mark.skipif(sys.platform == "win32", reason="POSIX-only proxy")
@pytest.mark.parametrize("value", ["", "x", "3", "-1", "2", " "])
def test_foreground_channel_is_not_opened_for_a_bad_value(
    monkeypatch: pytest.MonkeyPatch, value: str
) -> None:
    """Remove the variable and open nothing for a value that names no free fd."""
    module = _load_unix_pseudoterminal_module()
    monkeypatch.setenv(_FOREGROUND_VARIABLE, value)

    assert module._open_foreground_channel() is None
    assert _FOREGROUND_VARIABLE not in os.environ


@pytest.mark.skipif(sys.platform == "win32", reason="POSIX-only proxy")
def test_foreground_channel_is_not_opened_for_a_closed_descriptor(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Open nothing when the named descriptor is not open."""
    module = _load_unix_pseudoterminal_module()
    read_end, write_end = os.pipe()
    os.close(read_end)
    os.close(write_end)
    monkeypatch.setenv(_FOREGROUND_VARIABLE, str(max(read_end, write_end)))

    assert module._open_foreground_channel() is None
    assert _FOREGROUND_VARIABLE not in os.environ


@pytest.mark.skipif(sys.platform == "win32", reason="POSIX-only proxy")
def test_foreground_channel_is_kept_from_the_shell(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Make the descriptor non-inheritable and non-blocking, and drop the variable."""
    module = _load_unix_pseudoterminal_module()
    ours, peer = socket.socketpair()
    try:
        os.set_inheritable(ours.fileno(), True)
        monkeypatch.setenv(_FOREGROUND_VARIABLE, str(ours.fileno()))

        channel = module._open_foreground_channel()

        assert channel is not None
        assert channel.fd == ours.fileno()
        assert not os.get_inheritable(ours.fileno())
        assert not os.get_blocking(  # ty: ignore[possibly-missing-attribute]
            ours.fileno()
        )
        assert _FOREGROUND_VARIABLE not in os.environ
    finally:
        ours.close()
        peer.close()


class _SleepingSelector(_ScriptedSelector):
    """Scripted selector that records each timeout and lets it pass on `clock`.

    A turn without events takes its whole timeout; a turn with one returns at
    once.
    """

    def __init__(self, script: Sequence[int | None], clock: _Clock) -> None:
        """Initialize with the turns to report and the clock to move."""
        super().__init__(script)
        self.clock = clock
        self.timeouts: list[float | None] = []

    @override
    def select(self, _timeout: float | None = None) -> list[tuple[object, int]]:
        """Record the timeout, then report the turn and move the clock."""
        self.timeouts.append(_timeout)
        events = super().select(_timeout)
        if not events and _timeout is not None:
            self.clock.now += _timeout
        return events


def test_main_without_the_variable_never_checks_the_foreground(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Run today's loop when not asked: no group check, no import, fixed waits."""
    module = _load_module_for_scripted_main(monkeypatch)
    monkeypatch.delenv(_FOREGROUND_VARIABLE, raising=False)
    selector = _SleepingSelector((None, None, module._STDIN), _Clock())
    calls: list[str] = []

    def forbidden(name: str) -> Callable[..., object]:
        """Return a stand-in that records a call that must not happen."""

        def call(*_args: object) -> object:
            """Record the call and fail."""
            calls.append(name)
            raise AssertionError(name)

        return call

    monkeypatch.setattr(module, "DefaultSelector", lambda: selector)
    for name in ("tcgetpgrp", "import_module", "fstat", "set_inheritable"):
        monkeypatch.setattr(module, name, forbidden(name), raising=False)

    with pytest.raises(SystemExit) as raised:
        module.main()

    assert raised.value.code == 0
    assert calls == []
    assert selector.timeouts == [module._SELECT_TIMEOUT_SECONDS] * 3


@pytest.mark.skipif(sys.platform == "win32", reason="POSIX-only proxy")
def test_main_reports_the_foreground_and_waits_for_due_reads(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Report a program in front from the start, and wake up when a read is due."""
    module = _load_module_for_scripted_main(monkeypatch)
    clock = _Clock()
    selector = _SleepingSelector((None, None, None, None, module._STDIN), clock)
    reads: list[int] = []
    ours, peer = socket.socketpair()

    def read_argv(pid: int) -> list[bytes] | None:
        """Read the program that the stand-in group runs."""
        reads.append(pid)
        return [b"prog", b"arg"]

    try:
        peer.setblocking(False)
        monkeypatch.setenv(_FOREGROUND_VARIABLE, str(ours.fileno()))
        monkeypatch.setattr(module, "DefaultSelector", lambda: selector)
        monkeypatch.setattr(module, "monotonic", clock)
        monkeypatch.setattr(module, "_argv_reader", lambda: read_argv)
        monkeypatch.setattr(module, "tcgetpgrp", lambda _fd: 4321, raising=False)

        with pytest.raises(SystemExit) as raised:
            module.main()

        assert raised.value.code == 0
        assert _FOREGROUND_VARIABLE not in os.environ
        assert not os.get_inheritable(ours.fileno())
        assert peer.recv(4096) == b'{"v":1,"argv":["prog","arg"],"g":1}\n'
        assert reads == [4321, 4321, 4321]
        assert selector.timeouts == pytest.approx([0.5, 0.05, 0.05, 0.05, 0.1])
    finally:
        ours.close()
        peer.close()


@pytest.mark.skipif(sys.platform == "win32", reason="POSIX-only proxy")
def test_main_checks_fast_after_input_while_another_group_is_in_front(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Give the reporter the turn's input: with a nested shell in front, Enter
    starts the 20 ms checks, and the turns after it bring no input."""
    module = _load_module_for_scripted_main(monkeypatch)
    clock = _Clock()
    selector = _SleepingSelector((module._STDIN, None, None, module._CMDIO), clock)
    ours, peer = socket.socketpair()

    def fake_read(fd: int, _size: int) -> bytes:
        """Type a line on stdin; report EOF elsewhere."""
        return b"sleep 100\r" if fd == module._STDIN else b""

    def fake_write(fd: int, data: bytes) -> int:
        """Let the PTY take all input; write reports for real."""
        return len(data) if fd == 99 else os.write(fd, data)

    try:
        peer.setblocking(False)
        monkeypatch.setenv(_FOREGROUND_VARIABLE, str(ours.fileno()))
        monkeypatch.setattr(module, "DefaultSelector", lambda: selector)
        monkeypatch.setattr(module, "monotonic", clock)
        monkeypatch.setattr(module, "read", fake_read)
        monkeypatch.setattr(module, "write", fake_write)
        monkeypatch.setattr(module, "_argv_reader", lambda: lambda _pid: [b"bash"])
        # The nested shell's group, not the pty child's (1234).
        monkeypatch.setattr(module, "tcgetpgrp", lambda _fd: 4321, raising=False)

        with pytest.raises(SystemExit) as raised:
            module.main()

        assert raised.value.code == 0
        # Without the input, the second turn would wait for the read, 50 ms.
        assert selector.timeouts == pytest.approx([0.5, 0.02, 0.02, 0.01])
    finally:
        ours.close()
        peer.close()


def _marker(seconds: int) -> str:
    """Return a sleep duration that no other live process on this machine uses."""
    return f"{seconds}.{os.getpid():07d}{next(_MARKER_COUNT) % 100:02d}"


@contextmanager
def _spawn_proxy(
    argv: list[str], marker: str
) -> Iterator[tuple[subprocess.Popen[bytes], int]]:
    """Spawn a real proxy and clean up its process and command pipe."""
    cmd_read, cmd_write = os.pipe()
    process: subprocess.Popen[bytes] | None = None

    def preexec() -> None:
        """Duplicate the resize pipe into the proxy's fixed command descriptor."""
        os.dup2(cmd_read, 3)

    try:
        process = subprocess.Popen(
            [sys.executable, str(_module_path()), *argv],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            preexec_fn=preexec,  # noqa: PLW1509
            pass_fds=(cmd_read, 3),
            close_fds=True,
        )
        os.close(cmd_read)
        cmd_read = -1
        process_stdout = process.stdout
        if process_stdout is None:
            raise AssertionError("proxy stdout pipe is unavailable")
        output = b""
        deadline = time.monotonic() + 5.0
        while not any(b"READY" in line for line in output.splitlines()):
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise TimeoutError("proxy did not become ready")
            ready_fds, _, _ = select.select([process_stdout], [], [], remaining)
            if not ready_fds:
                raise TimeoutError("proxy did not become ready")
            data = os.read(process_stdout.fileno(), 1024)
            if not data:
                raise AssertionError("proxy exited before becoming ready")
            output += data
        yield process, cmd_write
    finally:
        if cmd_read >= 0:
            with suppress(OSError):
                os.close(cmd_read)
        with suppress(OSError):
            os.close(cmd_write)
        if process is not None and process.poll() is None:
            process.kill()
            process.wait()
        survivors = subprocess.run(
            ["pgrep", "-f", marker],
            capture_output=True,
            text=True,
            check=False,
        )
        for line in survivors.stdout.splitlines():
            with suppress(ValueError, ProcessLookupError):
                os.kill(int(line), 9)
        assert survivors.returncode != 0 or not survivors.stdout.strip()


def _pump(
    process: subprocess.Popen[bytes],
    payload: bytes,
    *,
    stall: float,
    limit: float = 30.0,
) -> tuple[bytes, int, bool]:
    """Offer `payload` to the proxy's stdin while draining its stdout.

    Return the output read, the number of payload bytes the proxy took, and
    whether the output reached EOF. Give up once no byte moves in either
    direction for `stall` seconds, or after `limit` seconds in all, so a proxy
    that is deadlocked or never stops writing fails the test instead of
    hanging it. The payload is written without blocking: a write that waited
    for the proxy would deadlock the test itself.
    """
    stdin, stdout = process.stdin, process.stdout
    if stdin is None or stdout is None:
        raise AssertionError("proxy pipes are unavailable")
    os.set_blocking(  # ty: ignore[possibly-missing-attribute]
        stdin.fileno(), False
    )
    view = memoryview(payload)
    sent = 0
    output = bytearray()
    offering = True
    moved = time.monotonic()
    deadline = moved + limit
    while True:
        wait = min(moved + stall, deadline) - time.monotonic()
        if wait <= 0:
            return bytes(output), sent, False
        pending = [stdin] if offering and sent < len(view) else []
        readable, writable, _ = select.select([stdout], pending, [], wait)
        if writable:
            try:
                sent += os.write(stdin.fileno(), view[sent : sent + 65536])
            except BlockingIOError:
                pass
            except BrokenPipeError:
                # Nobody reads the pipe any more, and it stays writable: stop
                # offering. A proxy that died shows as the end of its output.
                offering = False
            else:
                moved = time.monotonic()
        if readable:
            data = os.read(stdout.fileno(), 65536)
            if not data:
                return bytes(output), sent, True
            output += data
            moved = time.monotonic()


def _pipe_capacity() -> int:
    """Return how many bytes a pipe takes before a write to it would block."""
    read_end, write_end = os.pipe()
    try:
        os.set_blocking(  # ty: ignore[possibly-missing-attribute]
            write_end, False
        )
        capacity = 0
        with suppress(BlockingIOError):
            while True:
                capacity += os.write(write_end, bytes(65536))
        return capacity
    finally:
        os.close(read_end)
        os.close(write_end)


def _fill_input_buffer(process: subprocess.Popen[bytes], line: bytes = b"x") -> None:
    """Offer a child that never reads more input than the proxy may hold.

    On return the proxy has taken a full input buffer out of its pipe and
    stopped reading. The pipe alone takes the first bytes whatever the proxy
    does, so only what went in beyond the pipe's capacity counts. A proxy that
    is slow to start gets 5 seconds before that count is judged.

    The input is `line` over and over. A terminal in canonical mode needs
    complete lines there: it discards anything else once its queue is full,
    and the proxy would hold nothing.
    """
    capacity = _pipe_capacity()
    payload = line * (_PENDING_BYTES // len(line))
    sent = 0
    deadline = time.monotonic() + 5.0
    while sent - capacity < _HELD_BYTES and time.monotonic() < deadline:
        output, taken, eof = _pump(process, payload[sent:], stall=0.5)
        assert not eof
        assert not output, output[:200]
        sent += taken
    assert sent - capacity >= _HELD_BYTES, (
        f"the proxy took {sent - capacity} bytes out of its pipe, "
        f"less than the {_HELD_BYTES} it holds"
    )
    # The proxy stopped taking input instead of holding all of it.
    assert sent <= len(payload) // 2


def _read_until(process: subprocess.Popen[bytes], token: bytes) -> bytes:
    """Read the proxy's output until it contains `token`, for up to 5 seconds."""
    stdout = process.stdout
    if stdout is None:
        raise AssertionError("proxy stdout pipe is unavailable")
    output = b""
    deadline = time.monotonic() + 5.0
    while token not in output:
        remaining = deadline - time.monotonic()
        if remaining <= 0 or not select.select([stdout], [], [], remaining)[0]:
            break
        data = os.read(stdout.fileno(), 65536)
        if not data:
            break
        output += data
    return output


@contextmanager
def _stand_in(program: str) -> Iterator[subprocess.Popen[bytes]]:
    """Run `program` in place of a proxy once it is ready, and end it afterwards."""
    with subprocess.Popen(
        [sys.executable, "-c", program],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
    ) as process:
        try:
            assert process.stdout is not None
            assert os.read(process.stdout.fileno(), 6) == b"READY\n"
            yield process
        finally:
            process.kill()


@pytest.mark.skipif(sys.platform == "win32", reason="POSIX-only proxy")
@pytest.mark.usefixtures("_deadline")
def test_pump_stops_offering_input_that_nobody_reads() -> None:
    """Give up on a proxy that closed its stdin instead of spinning on the pipe."""
    with _stand_in(_CLOSED_STDIN_STAND_IN) as process:
        assert _pump(process, b"x" * 65536, stall=0.2) == (b"", 0, False)


@pytest.mark.skipif(sys.platform == "win32", reason="POSIX-only proxy")
@pytest.mark.usefixtures("_deadline")
def test_pump_ends_at_its_limit_while_output_keeps_coming() -> None:
    """Give up on a proxy that never stops writing once the time limit passes."""
    with _stand_in(_ENDLESS_OUTPUT_STAND_IN) as process:
        output, _sent, eof = _pump(process, b"", stall=5.0, limit=0.5)

        assert output
        assert not eof


@pytest.mark.skipif(sys.platform == "win32", reason="POSIX-only proxy")
def test_real_proxy_exits_cleanly_on_host_disconnect() -> None:
    """Exit cleanly without a traceback when the host closes both input pipes."""
    marker = _marker(4000)
    with _spawn_proxy(
        ["/bin/sh", "-c", f"echo READY; exec sleep {marker}"], marker
    ) as (
        process,
        cmd_write,
    ):
        start = time.monotonic()
        os.close(cmd_write)
        _, stderr_data = process.communicate(timeout=5)
        elapsed = time.monotonic() - start

        assert process.returncode == 0
        assert stderr_data == b""
        assert elapsed < 3.0


@pytest.mark.skipif(sys.platform == "win32", reason="POSIX-only proxy")
@pytest.mark.skipif(shutil.which("zsh") is None, reason="zsh is unavailable")
def test_real_proxy_exits_promptly() -> None:
    """Exit an interactive shell promptly after both host pipes close."""
    zsh = shutil.which("zsh")
    assert zsh is not None
    marker = _marker(4000)
    with _spawn_proxy(
        [zsh, "-l", "-i", "-c", f"echo READY; sleep {marker}; exec zsh -l"],
        marker,
    ) as (process, cmd_write):
        os.write(cmd_write, b"24x80\n")
        start = time.monotonic()
        if process.stdin is None:
            raise AssertionError("proxy stdin pipe is unavailable")
        process.stdin.close()
        process.stdin = None
        os.close(cmd_write)
        _, stderr_data = process.communicate(timeout=5)
        elapsed = time.monotonic() - start

        assert process.returncode == 0
        assert stderr_data == b""
        assert elapsed < 3.0


@pytest.mark.skipif(sys.platform == "win32", reason="POSIX-only proxy")
def test_real_proxy_exits_zero_on_sigterm_with_stdin_open() -> None:
    """Exit cleanly when SIGTERM arrives while host pipes remain open."""
    marker = _marker(4000)
    with _spawn_proxy(
        ["/bin/sh", "-c", f"echo READY; exec sleep {marker}"], marker
    ) as (process, _cmd_write):
        process.send_signal(signal.SIGTERM)
        _, stderr_data = process.communicate(timeout=5)

        assert process.returncode == 0
        assert stderr_data == b""


@pytest.mark.skipif(sys.platform == "win32", reason="POSIX-only proxy")
def test_real_proxy_ends_nohup_child() -> None:
    """End a nohup child when the host disconnects from the proxy."""
    marker = _marker(9500)
    with _spawn_proxy(
        [
            "/bin/sh",
            "-c",
            f"echo READY; nohup sleep {marker} >/dev/null 2>&1 & wait",
        ],
        marker,
    ) as (process, cmd_write):
        time.sleep(0.1)
        start = time.monotonic()
        os.close(cmd_write)
        _, stderr_data = process.communicate(timeout=5)
        elapsed = time.monotonic() - start

        assert process.returncode == 0
        assert stderr_data == b""
        assert 0.9 <= elapsed <= 3.0


@pytest.mark.skipif(sys.platform == "win32", reason="POSIX-only proxy")
def test_real_proxy_delivers_input_burst_while_child_writes() -> None:
    """Deliver a whole burst of input to a child that writes before it reads."""
    marker = _marker(4000)
    payload = bytes(range(256)) * (_BURST_BYTES // 256)
    tail = f"\nGOT {len(payload)} {hashlib.sha256(payload).hexdigest()}\n".encode()
    child = [sys.executable, "-c", _BURST_CHILD, marker]
    with _spawn_proxy([*child, str(len(payload)), str(_FLOOD_BYTES)], marker) as (
        process,
        _cmd_write,
    ):
        output, sent, eof = _pump(process, payload, stall=5.0)

        assert (sent, eof) == (len(payload), True), (
            f"stalled after {sent} of {len(payload)} input bytes "
            f"and {len(output)} output bytes"
        )
        assert output[-len(tail) :] == tail
        assert len(output) == _FLOOD_BYTES + len(tail)
        assert output.count(b"o", 0, _FLOOD_BYTES) == _FLOOD_BYTES
        assert process.wait(timeout=5) == 0
        assert process.stderr is not None
        assert process.stderr.read() == b""


@pytest.mark.skipif(sys.platform == "win32", reason="POSIX-only proxy")
@pytest.mark.parametrize("how", ["tcflush", "tcsaflush"])
def test_real_proxy_delivers_held_input_after_the_child_discards_its_queue(
    tmp_path: Path, how: str
) -> None:
    """Deliver the input the proxy holds to a child that discarded its queue.

    Discarding the queue gives the PTY room without a read. On macOS the
    selector then never reports the PTY as writable, so a proxy that waits for
    that report holds the input for good.

    The proxy holds a full buffer before the discard, and the host sends
    nothing after it. On every platform the test checks only that the held
    input reaches the child. On macOS, only the proxy's retry, which offers
    that input again by itself, can bring it there.

    On Linux each case passed seven runs (kernel 7.0, aarch64). Whether the
    selector there reports the PTY as writable after the discard was not
    measured, and nobody ran the test there without the retry, so on Linux it
    may pass without the retry. The scripted test
    test_main_offers_held_input_again_without_a_writable_event covers the
    retry on every platform.
    """
    marker = _marker(4000)
    discard = tmp_path / "discard"
    line = b"0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ\n"
    child = [sys.executable, "-c", _DISCARDING_CHILD, marker, str(discard), how]
    with _spawn_proxy([*child, str(_HELD_BYTES)], marker) as (process, _cmd_write):
        _fill_input_buffer(process, line)

        discard.touch()
        output, _sent, eof = _pump(process, b"", stall=5.0)

        assert eof, output[-200:]
        report = output.split()
        assert report[:1] == [b"GOT"], output[-200:]
        # The proxy held this much, and what waited in its pipe makes up for
        # the discarded queue.
        assert int(report[1]) >= _HELD_BYTES, output[-200:]
        assert process.wait(timeout=5) == 0
        assert process.stderr is not None
        assert process.stderr.read() == b""


@pytest.mark.skipif(sys.platform == "win32", reason="POSIX-only proxy")
@pytest.mark.parametrize("ending", ["sigterm", "disconnect"])
def test_real_proxy_ends_while_input_is_pending(ending: str) -> None:
    """End promptly although the child never reads the input sent to it."""
    marker = _marker(4000)
    with _spawn_proxy([sys.executable, "-c", _DEAF_CHILD, marker], marker) as (
        process,
        cmd_write,
    ):
        _fill_input_buffer(process)

        start = time.monotonic()
        if ending == "sigterm":
            process.send_signal(signal.SIGTERM)
        else:
            if process.stdin is None:
                raise AssertionError("proxy stdin pipe is unavailable")
            process.stdin.close()
            process.stdin = None
            os.close(cmd_write)
        returncode = process.wait(timeout=5)
        elapsed = time.monotonic() - start

        assert returncode == 0
        assert process.stderr is not None
        assert process.stderr.read() == b""
        assert elapsed < 3.0


@pytest.mark.skipif(sys.platform == "win32", reason="POSIX-only proxy")
def test_real_proxy_resizes_while_input_is_pending() -> None:
    """Apply a resize frame although the child never reads the input sent to it."""
    marker = _marker(4000)
    with _spawn_proxy([sys.executable, "-c", _RESIZED_CHILD, marker], marker) as (
        process,
        cmd_write,
    ):
        _fill_input_buffer(process)

        os.write(cmd_write, b"132x43\n")

        assert _read_until(process, b"\n") == b"SIZE 132 43\n"
        process.send_signal(signal.SIGTERM)
        assert process.wait(timeout=5) == 0
        assert process.stderr is not None
        assert process.stderr.read() == b""


@pytest.mark.skipif(sys.platform == "win32", reason="POSIX-only proxy")
def test_real_proxy_reports_the_child_exit_status_while_input_is_pending(
    tmp_path: Path,
) -> None:
    """Forward the child's last output and its exit status although input waits."""
    marker = _marker(4000)
    leave = tmp_path / "leave"
    child = [sys.executable, "-c", _EXITING_CHILD, marker, str(leave)]
    with _spawn_proxy(child, marker) as (process, _cmd_write):
        _fill_input_buffer(process)

        leave.touch()
        output, _sent, eof = _pump(process, b"", stall=5.0)

        assert (output, eof) == (b"BYE\n", True)
        assert process.wait(timeout=5) == 7
        assert process.stderr is not None
        assert process.stderr.read() == b""


@contextmanager
def _spawn_reporting_proxy(
    marker: str, reports: int
) -> Iterator[tuple[subprocess.Popen[bytes], int]]:
    """Spawn a real proxy running `_JOB_SHELL`, asked to report on fd 4.

    `reports` becomes the proxy's descriptor 4. The test keeps its own copy;
    the caller closes it. On exit, as `_spawn_proxy`, no process with
    `marker` may survive.
    """
    cmd_read, cmd_write = os.pipe()
    process: subprocess.Popen[bytes] | None = None

    def preexec() -> None:
        """Put the command pipe on descriptor 3 and the reports on 4.

        Both are first copied above 4, so that neither copy can overwrite
        the other's source.
        """
        sources = [
            fcntl.fcntl(fd, fcntl.F_DUPFD_CLOEXEC, 10)  # ty: ignore[possibly-missing-attribute]
            for fd in (cmd_read, reports)
        ]
        os.dup2(sources[0], 3)
        os.dup2(sources[1], 4)

    try:
        process = subprocess.Popen(
            [sys.executable, str(_module_path()), sys.executable, "-c", _JOB_SHELL],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            preexec_fn=preexec,  # noqa: PLW1509
            pass_fds=(3, 4),
            close_fds=True,
            env={**os.environ, _FOREGROUND_VARIABLE: "4"},
        )
        os.close(cmd_read)
        cmd_read = -1
        yield process, cmd_write
    finally:
        if cmd_read >= 0:
            with suppress(OSError):
                os.close(cmd_read)
        with suppress(OSError):
            os.close(cmd_write)
        if process is not None:
            if process.poll() is None:
                process.kill()
                process.wait()
            # Closed here, not when the object is collected: a test counts
            # this process's descriptors.
            for pipe in (process.stdin, process.stdout, process.stderr):
                if pipe is not None:
                    with suppress(OSError):
                        pipe.close()
        survivors = subprocess.run(
            ["pgrep", "-f", marker],
            capture_output=True,
            text=True,
            check=False,
        )
        for line in survivors.stdout.splitlines():
            with suppress(ValueError, ProcessLookupError):
                os.kill(int(line), 9)
        assert survivors.returncode != 0 or not survivors.stdout.strip()


class _ReportWatch:
    """Reads a reporting proxy's output and its reports, with arrival times."""

    def __init__(
        self, process: subprocess.Popen[bytes], reports: socket.socket | None
    ) -> None:
        """Watch `process`'s stdout and, if given, the test's end of fd 4."""
        if process.stdout is None or process.stdin is None:
            raise AssertionError("proxy pipes are unavailable")
        self.process = process
        self.stdout = process.stdout
        self.stdin = process.stdin
        self.reports = reports
        self.output = bytearray()
        self.lines: list[tuple[float, object]] = []
        self._pending = b""
        self._marks: list[tuple[float, int]] = []

    def send(self, *argv: str) -> None:
        """Have the shell run `argv` as a job."""
        self.stdin.write("\t".join(argv).encode() + b"\n")
        self.stdin.flush()

    def _pump(self, timeout: float) -> None:
        """Read whatever arrives within `timeout` seconds."""
        output = self.stdout.fileno()
        reports = -1 if self.reports is None else self.reports.fileno()
        sources = [output] if reports < 0 else [output, reports]
        readable, _, _ = select.select(sources, [], [], max(timeout, 0.0))
        now = time.monotonic()
        if reports in readable and self.reports is not None:
            data = self.reports.recv(65536)
            if data:
                self._pending += data
                *complete, self._pending = self._pending.split(b"\n")
                self.lines.extend((now, json.loads(line)) for line in complete)
            else:
                self.reports = None
        if output in readable:
            data = os.read(output, 65536)
            if not data:
                raise AssertionError(
                    f"proxy output ended: {bytes(self.output)[-200:]!r}"
                )
            self.output += data
            self._marks.append((now, len(self.output)))

    def output_time(self, token: bytes, start: int = 0, limit: float = 5.0) -> float:
        """Return when the output after `start` first held `token`.

        The terminal turns each line feed into CR LF, so tokens leave it out.
        """
        deadline = time.monotonic() + limit
        while (found := self.output.find(token, start)) < 0:
            if time.monotonic() > deadline:
                raise TimeoutError(f"no {token!r} in {bytes(self.output)[-200:]!r}")
            self._pump(deadline - time.monotonic())
        return next(at for at, size in self._marks if size >= found + len(token))

    def report_time(self, count: int, limit: float = 5.0) -> float:
        """Return when the `count`-th report arrived."""
        deadline = time.monotonic() + limit
        while len(self.lines) < count:
            if time.monotonic() > deadline:
                raise TimeoutError(
                    f"{len(self.lines)} reports: {self.lines!r}, "
                    f"output: {bytes(self.output)[-200:]!r}"
                )
            self._pump(deadline - time.monotonic())
        return self.lines[count - 1][0]

    def report_time_of(self, report: object, limit: float = 5.0) -> float:
        """Return when `report` first arrived."""
        deadline = time.monotonic() + limit
        while not any(line == report for _at, line in self.lines):
            if time.monotonic() > deadline:
                raise TimeoutError(
                    f"no {report!r} in {self.lines!r}, "
                    f"output: {bytes(self.output)[-200:]!r}"
                )
            self._pump(deadline - time.monotonic())
        return next(at for at, line in self.lines if line == report)

    def wait(self, seconds: float) -> None:
        """Keep reading for `seconds`."""
        deadline = time.monotonic() + seconds
        while (left := deadline - time.monotonic()) > 0:
            self._pump(left)

    def finish(self) -> tuple[int, bytes]:
        """End the shell and return the proxy's exit status and its stderr."""
        self.send("exit")
        returncode = self.process.wait(timeout=5)
        stderr = self.process.stderr
        assert stderr is not None
        return returncode, stderr.read()


def _job_marker(seconds: str) -> str:
    """Return a sleep duration of about `seconds` that no other process uses."""
    return f"{seconds}{os.getpid():07d}{next(_MARKER_COUNT) % 100:02d}"


@pytest.mark.skipif(sys.platform == "win32", reason="POSIX-only proxy")
def test_real_proxy_reports_a_job_and_the_shell_coming_back() -> None:
    """Report a job within 300 ms of its start, and the shell within 300 ms of its end."""
    marker = _job_marker("0.6")
    ours, theirs = socket.socketpair()
    try:
        with _spawn_reporting_proxy(marker, theirs.fileno()) as (process, _cmd):
            theirs.close()
            watch = _ReportWatch(process, ours)
            watch.output_time(b"READY")
            # The shell got neither the descriptor nor the variable.
            assert b"FD4 closed VARIABLE unset" in watch.output

            mark = len(watch.output)
            watch.send("sleep", marker)
            started = watch.output_time(b"START", mark)
            # The shell's first job: group number 1.
            program = {"v": 1, "argv": ["sleep", marker], "g": 1}
            reported = watch.report_time_of(program)
            ended = watch.output_time(b"DONE", mark)
            cleared = watch.report_time_of({"v": 1, "argv": []})
            returncode, stderr = watch.finish()

            lines = [line for _at, line in watch.lines]
            # On a slow machine the first read can come before the job's
            # exec and report the shell's copy; a later read corrects it.
            assert lines[-2:] == [program, {"v": 1, "argv": []}]
            assert reported - started < 0.3
            assert ended - started >= 0.5
            assert cleared - ended < 0.3
            assert (returncode, stderr) == (0, b"")
    finally:
        ours.close()
        theirs.close()


@pytest.mark.skipif(sys.platform == "win32", reason="POSIX-only proxy")
def test_real_proxy_numbers_two_jobs_in_turn() -> None:
    """Give the second job the next number, and send no group id."""
    marker = _job_marker("0.4")
    ours, theirs = socket.socketpair()
    try:
        with _spawn_reporting_proxy(marker, theirs.fileno()) as (process, _cmd):
            theirs.close()
            watch = _ReportWatch(process, ours)
            watch.output_time(b"READY")

            for number in (1, 2):
                mark = len(watch.output)
                watch.send("sleep", marker)
                watch.report_time_of({"v": 1, "argv": ["sleep", marker], "g": number})
                watch.output_time(b"DONE", mark)
                watch.wait(0.3)
            returncode, stderr = watch.finish()

            lines = [line for _at, line in watch.lines]
            first, second = (
                lines.index({"v": 1, "argv": ["sleep", marker], "g": number})
                for number in (1, 2)
            )
            assert first < second
            assert lines[-1] == {"v": 1, "argv": []}
            assert (returncode, stderr) == (0, b"")
    finally:
        ours.close()
        theirs.close()


@pytest.mark.skipif(sys.platform == "win32", reason="POSIX-only proxy")
def test_real_proxy_reports_a_silent_job_of_a_nested_shell_at_once(
    tmp_path: Path,
) -> None:
    """Report a silent job that a shell started from the shell starts, within
    300 ms of its line, as ``node`` in ``bash`` in zsh."""
    marker = _job_marker("0.6")
    nested = tmp_path / "nested_shell.py"
    nested.write_text(_QUIET_JOB_SHELL, encoding="utf-8")
    ours, theirs = socket.socketpair()
    try:
        with _spawn_reporting_proxy(marker, theirs.fileno()) as (process, _cmd):
            theirs.close()
            watch = _ReportWatch(process, ours)
            watch.output_time(b"READY")

            mark = len(watch.output)
            watch.send(sys.executable, str(nested))
            watch.output_time(b"START", mark)
            # The nested shell's group: its argv is the interpreter's.
            watch.report_time(1)
            # Past the reads that follow its start: nothing else wakes the
            # proxy before the next one, 3 s after the first.
            watch.wait(1.3)

            watch.send("sleep", marker)
            sent = time.monotonic()
            reported = watch.report_time_of({"v": 1, "argv": ["sleep", marker], "g": 2})
            watch.wait(0.6)
            watch.send("exit")
            watch.output_time(b"DONE", mark)
            watch.report_time_of({"v": 1, "argv": []})
            returncode, stderr = watch.finish()

            # The nested shell, its job, and the shell's line at the end.
            groups = {
                line.get("g") for _at, line in watch.lines if isinstance(line, dict)
            }
            assert groups == {1, 2, None}
            assert reported - sent < 0.3
            assert (returncode, stderr) == (0, b"")
    finally:
        ours.close()
        theirs.close()


@pytest.mark.skipif(sys.platform == "win32", reason="POSIX-only proxy")
def test_real_proxy_does_not_report_a_short_job() -> None:
    """Report nothing for a job of 10 ms, as for ``ls``."""
    marker = _job_marker("0.01")
    ours, theirs = socket.socketpair()
    try:
        with _spawn_reporting_proxy(marker, theirs.fileno()) as (process, _cmd):
            theirs.close()
            watch = _ReportWatch(process, ours)
            watch.output_time(b"READY")

            mark = len(watch.output)
            watch.send("sleep", marker)
            watch.output_time(b"DONE", mark)
            watch.wait(0.4)
            returncode, stderr = watch.finish()

            assert watch.lines == []
            assert (returncode, stderr) == (0, b"")
    finally:
        ours.close()
        theirs.close()


@pytest.mark.skipif(sys.platform == "win32", reason="POSIX-only proxy")
@pytest.mark.usefixtures("_deadline")
def test_real_proxy_keeps_proxying_while_nobody_reads_the_reports() -> None:
    """Deliver all output while descriptor 4 is full and never read."""
    marker = _job_marker("0.2")
    read_end, write_end = os.pipe()
    try:
        os.set_blocking(write_end, False)  # ty: ignore[possibly-missing-attribute]
        with suppress(BlockingIOError):
            while True:
                os.write(write_end, bytes(65536))
        with _spawn_reporting_proxy(marker, write_end) as (process, _cmd):
            os.close(write_end)
            write_end = -1
            watch = _ReportWatch(process, None)
            watch.output_time(b"READY")

            for _ in range(3):
                mark = len(watch.output)
                watch.send("sleep", marker)
                watch.output_time(b"DONE", mark)
            mark = len(watch.output)
            watch.send("flood", str(256 * 1024))
            watch.output_time(b"FLOODED", mark)
            returncode, stderr = watch.finish()

            assert bytes(watch.output[mark:]).count(b"o") == 256 * 1024
            assert (returncode, stderr) == (0, b"")
    finally:
        os.close(read_end)
        if write_end >= 0:
            os.close(write_end)


@pytest.mark.skipif(sys.platform == "win32", reason="POSIX-only proxy")
def test_real_proxy_keeps_proxying_after_the_report_reader_closes() -> None:
    """Go on, silently, when the plugin's end of descriptor 4 is gone."""
    marker = _job_marker("0.2")
    ours, theirs = socket.socketpair()
    try:
        with _spawn_reporting_proxy(marker, theirs.fileno()) as (process, _cmd):
            theirs.close()
            ours.close()
            watch = _ReportWatch(process, None)
            watch.output_time(b"READY")

            for _ in range(2):
                mark = len(watch.output)
                watch.send("sleep", marker)
                watch.output_time(b"DONE", mark)
            mark = len(watch.output)
            watch.send("flood", str(64 * 1024))
            watch.output_time(b"FLOODED", mark)
            returncode, stderr = watch.finish()

            assert (returncode, stderr) == (0, b"")
    finally:
        ours.close()
        theirs.close()


def _open_descriptors() -> int:
    """Return how many descriptors this process has open."""
    return len(os.listdir("/dev/fd"))


@pytest.mark.skipif(sys.platform == "win32", reason="POSIX-only proxy")
def test_real_proxy_reporting_leaves_nothing_after_20_terminals() -> None:
    """Open and close 20 reporting terminals with a job in front: nothing leaks."""
    before = _open_descriptors()
    for _ in range(20):
        marker = _job_marker("30.")
        ours, theirs = socket.socketpair()
        try:
            with _spawn_reporting_proxy(marker, theirs.fileno()) as (process, cmd):
                theirs.close()
                watch = _ReportWatch(process, ours)
                watch.output_time(b"READY")
                watch.send("sleep", marker)
                watch.report_time(1)

                # The host disconnects with the job still in front.
                watch.stdin.close()
                process.stdin = None
                os.close(cmd)
                returncode = process.wait(timeout=5)
                stderr = process.stderr
                assert stderr is not None
                assert (returncode, stderr.read()) == (0, b"")
                assert watch.lines[0][1] == {"v": 1, "argv": ["sleep", marker], "g": 1}
        finally:
            ours.close()
            theirs.close()
    assert _open_descriptors() == before
