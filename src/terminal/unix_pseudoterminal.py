"""Unix PTY proxy used by the terminal plugin.

This module implements a simple pseudoterminal bridge that spawns a child
process on a pty, proxies stdin/stdout, and accepts control frames on a
separate FD to update terminal window size.

The proxy never waits on a write to the pty: the child may itself be waiting
to write its output, and then neither side would move again. Input the pty
cannot take yet is kept in a bounded buffer while its output keeps flowing.

When the plugin asks for it with ``OBSIDIAN_TERMINAL_FOREGROUND_FD``, the
proxy also reports the argv of the terminal's foreground process group, one
JSON line per change, on the descriptor that variable names. No byte after a
``=`` in an argv item is sent, and an argv[0] with a ``=`` gives no argv, so no
environment string that still has its ``=`` is part of a report. A program
that writes its title past its argv area, over its environment, can still
leave the end of a value that has no ``=`` in one: seen on macOS with a
synthetic writer, not with perl, node or ``exec -a`` titles. Those writes
never wait either, and the argv is never printed or kept beyond the last line.
"""

from __future__ import annotations

import json
import os
import sys
from contextlib import suppress
from os import (
    close,
    execvp,
    read,
    waitpid,
    waitstatus_to_exitcode,
    write,
)
from selectors import EVENT_READ, EVENT_WRITE, BaseSelector, DefaultSelector
from signal import SIGINT, SIGTERM, signal
from struct import calcsize, pack, unpack_from
from sys import exit, stdin, stdout
from time import monotonic, sleep
from types import FrameType, ModuleType, TracebackType
from typing import TYPE_CHECKING, TypeVar

if TYPE_CHECKING:
    from collections.abc import Callable, Sequence

    from typing_extensions import Self, override
else:
    """Runtime stand-in for ``typing_extensions.Self`` on Python 3.9."""
    Self = TypeVar("Self", bound="_SelectorHandler")

    def override(func):
        """No-op fallback for the ``@override`` decorator at runtime.

        The real ``typing_extensions.override`` is a static-only marker; this
        pass-through is functionally identical when type checkers are not
        running.
        """
        return func


"""Public API of this module."""
__all__ = ("main",)

"""Chunk size in bytes used when reading from the PTY."""
_CHUNK_SIZE = 1024

"""Bytes of input held for the PTY before the proxy stops reading stdin.

Past this the host waits on its pipe instead, so memory stays bounded however
much is sent."""
_INPUT_BUFFER_LIMIT = 65536

"""File descriptor for stdin used by the PTY proxy."""
_STDIN = stdin.fileno()

"""File descriptor for stdout used by the PTY proxy."""
_STDOUT = stdout.fileno()

"""File descriptor that carries resize/control frames from the host."""
_CMDIO = 3


def write_all(fd: int, data: bytes) -> None:
    """Write all bytes to `fd`, handling partial writes.

    Repeatedly call `write` until all data is written.
    """
    while data:
        data = data[write(fd, data) :]


def _read_or_eof(fd: int) -> bytes:
    """Read a chunk from `fd` and normalize read errors to EOF bytes.

    The PTY proxy treats transient read failures the same as stream closure to
    simplify shutdown behavior across all pipes.
    """
    with suppress(OSError):
        return read(fd, _CHUNK_SIZE)
    return b""


def main() -> None:
    """Not available on Windows — resize proxy is POSIX-only here."""
    raise NotImplementedError(sys.platform)


if sys.platform != "win32":
    from fcntl import ioctl  # ty: ignore[possibly-missing-import]
    from importlib import import_module
    from os import (
        WNOHANG,  # ty: ignore[possibly-missing-import]
        environ,
        fstat,
        getppid,
        killpg,  # ty: ignore[possibly-missing-import]
        set_blocking,  # ty: ignore[possibly-missing-import]
        set_inheritable,
        tcgetpgrp,  # ty: ignore[possibly-missing-import]
    )
    from pty import fork  # ty: ignore[possibly-missing-import]
    from signal import SIGHUP, SIGKILL  # ty: ignore[possibly-missing-import]
    from termios import TIOCSWINSZ  # ty: ignore[possibly-missing-import]

    """Selector timeout used to periodically check parent process liveness."""
    _SELECT_TIMEOUT_SECONDS = 0.5

    """Seconds to wait for the shell to exit after each signal."""
    _TERMINATION_SEQUENCE = (
        (SIGHUP, 1.0),
        (SIGTERM, 1.0),
        (SIGKILL, 2.0),
    )

    """Polling interval while waiting for the child to exit."""
    _TERMINATION_POLL_SECONDS = 0.05

    """Environment variable that asks for foreground reports. Its value is the
    descriptor to write them to. The proxy removes it before the shell starts."""
    _FOREGROUND_FD_VARIABLE = "OBSIDIAN_TERMINAL_FOREGROUND_FD"

    """Argv items in a report: argv[0] and the four after it."""
    _FOREGROUND_ARGV_ITEMS = 5

    """Characters (code points) each argv item of a report is cut to."""
    _FOREGROUND_ARGV_ITEM_LENGTH = 128

    """Characters of its start that a longer item keeps; the rest of the
    length is its end. The start tells an option, and the end holds the
    basename that names the program."""
    _FOREGROUND_ARGV_ITEM_HEAD = 32

    """Sent in place of an argv item ``NAME=value`` whose name is an identifier,
    as an environment variable's is. The plugin skips it as it skips the item."""
    _FOREGROUND_ASSIGNMENT_ITEM = b"_="

    """Sent in place of any other argv item with a ``=`` that does not start
    with ``-``. The plugin stops at it as it stops at the item."""
    _FOREGROUND_OTHER_ASSIGNMENT_ITEM = b"="

    """Sent in place of an argv item that starts with ``-`` and has a ``=``: an
    option whose value may hold a secret. The plugin reads it as an option, as
    it read the item."""
    _FOREGROUND_OPTION_ASSIGNMENT_ITEM = b"-="

    """Seconds between foreground checks while input or output moves."""
    _FOREGROUND_FAST_POLL_SECONDS = 0.02

    """Seconds the fast checks go on after a loop turn with events while the
    shell's group is in front, or with input from the plugin whatever group
    is in front: a job starts about 90 ms after the line that names it, and a
    silent job gives no event after that. Input covers a shell that is not
    the pty child (``bash`` in zsh, ``nix-shell``, ``sudo -i``). Output of
    another group does not open the checks: its reads and the check on every
    loop turn are enough. A job that a program in front starts with no input
    (``a; b`` after ``a``) is noticed on the next loop turn, at most the
    select timeout later."""
    _FOREGROUND_FAST_WINDOW_SECONDS = 0.3

    """Process groups whose number the reports keep, newest last, so that a job
    brought back with ``fg`` is told as the same one."""
    _FOREGROUND_GROUPS_KEPT = 8

    """Seconds a new process group stays in front before its argv is read.
    Between fork and exec its leader still runs the shell."""
    _FOREGROUND_SETTLE_SECONDS = 0.05

    """Seconds after the first read at which argv is read again. The first
    read can still find the shell's copy, before the job's exec, so the next
    two follow soon after it; a launcher such as ``env node`` execs the
    program in place, and a program may set its process title."""
    _FOREGROUND_REREAD_SECONDS = (0.05, 0.1, 0.2, 0.5, 1.0)

    """Seconds between later reads while the same group stays in front."""
    _FOREGROUND_REREAD_INTERVAL_SECONDS = 2.0

    """Report that the shell is in front."""
    _FOREGROUND_CLEAR_LINE = b'{"v":1,"argv":[]}\n'

    """``CTL_KERN``: the kernel's ``sysctl`` names on macOS."""
    _CTL_KERN = 1

    """``KERN_ARGMAX``: the most bytes of arguments and environment."""
    _KERN_ARGMAX = 8

    """``KERN_PROCARGS2``: argc, exec path, argv and environment of a process."""
    _KERN_PROCARGS2 = 49

    """Bytes for ``KERN_PROCARGS2`` when ``kern.argmax`` cannot be read: its
    value on macOS 10.15 to 27."""
    _DARWIN_ARGMAX_FALLBACK = 1048576

    """Bytes of the native ``int`` that starts a ``KERN_PROCARGS2`` buffer."""
    _DARWIN_ARGC_BYTES = calcsize("@i")

    """Bytes read from ``/proc/<pid>/cmdline`` on Linux, in one read. Keep it at
    most the smallest page size: a rewritten title comes back as at most one
    page, and `_split_cmdline` treats only a read this long as cut."""
    _LINUX_CMDLINE_BYTES = 4096

    def _group_alive(pgid: int) -> bool:
        """Return True while at least one live process remains in process group.

        The process group is identified by `pgid`.
        """
        if os.path.isdir("/proc"):
            for entry in os.listdir("/proc"):
                if not entry.isdigit():
                    continue
                try:
                    with open(f"/proc/{entry}/stat", encoding="utf-8") as stat_file:
                        fields = stat_file.read().rsplit(")", 1)[1].split()
                    if int(fields[2]) == pgid and fields[0] not in "ZX":
                        return True
                except (OSError, ValueError):
                    continue
            return False

        try:
            killpg(pgid, 0)
            return True
        except PermissionError:
            # On macOS, a group whose remaining members have all exited but
            # are not yet collected answers EPERM, so this means "no live
            # member".
            return False
        except ProcessLookupError:
            return False
        except OSError:
            return False

    def terminate_shell(pid: int, pty_fd: int) -> int | None:
        """Close the pseudo-terminal and stop the shell's process group.

        Close the pseudo-terminal, send SIGHUP, SIGTERM, and SIGKILL to the
        shell's process group, waiting after each until no live process remains
        in the group. Then collect the shell and return its wait status, or
        ``None`` if it remains running.
        """
        # Close the master first: the kernel hangs up the session and drops
        # pending output, so an exiting shell cannot block on its final terminal
        # write.
        with suppress(OSError):
            close(pty_fd)

        group_quiet = False
        remaining = 0.0
        for sig, grace in _TERMINATION_SEQUENCE:
            # On macOS, killpg can raise PermissionError when the group's only
            # member has exited; the next poll collects the child harmlessly.
            with suppress(OSError):
                killpg(pid, sig)
            elapsed = 0.0
            while elapsed < grace:
                interval = min(_TERMINATION_POLL_SECONDS, grace - elapsed)
                sleep(interval)
                elapsed += interval
                if not _group_alive(pid):
                    group_quiet = True
                    remaining = grace - elapsed
                    break
            if group_quiet:
                break

        while True:
            try:
                waited, status = waitpid(pid, WNOHANG)
            except ChildProcessError:
                return 0
            if waited == pid:
                return status
            if remaining <= 0:
                return None
            # A shell that has just died can be gone from its group before it
            # can be collected; it gets the rest of this grace period.
            interval = min(_TERMINATION_POLL_SECONDS, remaining)
            sleep(interval)
            remaining -= interval

    def _cut_argv_item(text: str) -> str:
        """Cut `text` to its length, keeping both its start and its end.

        A path longer than the length keeps its basename, and an option keeps
        what marks it as one.
        """
        if len(text) <= _FOREGROUND_ARGV_ITEM_LENGTH:
            return text
        tail = _FOREGROUND_ARGV_ITEM_LENGTH - _FOREGROUND_ARGV_ITEM_HEAD
        return text[:_FOREGROUND_ARGV_ITEM_HEAD] + text[-tail:]

    def _mask_argv_item(item: bytes) -> bytes:
        """Return `item`, or what is sent in its place if it has a ``=``.

        Only the kind of such an item is sent, as its value may be a secret:
        an option (``--token=x``) becomes ``-=``, ``NAME=value`` with an
        identifier name, as an environment variable's is, becomes ``_=``, and
        anything else, a path with a ``=`` in a directory too, becomes ``=``.
        """
        name, equals, _value = item.partition(b"=")
        if not equals:
            return item
        if item.startswith(b"-"):
            return _FOREGROUND_OPTION_ASSIGNMENT_ITEM
        if name.replace(b"_", b"a").isalnum() and not name[:1].isdigit():
            return _FOREGROUND_ASSIGNMENT_ITEM
        return _FOREGROUND_OTHER_ASSIGNMENT_ITEM

    def _report_argv(argv: Sequence[bytes]) -> list[bytes]:
        """Return the items of `argv` that a report may hold.

        A process that rewrites its title can leave fewer strings in its argv
        area than its argc says, and the readers then run into the environment.
        So only the first items are looked at; a first item that is blank or
        has a ``=`` gives no items; a later item of only whitespace, as the
        padding after a rewritten title, ends the argv; and every other item
        with a ``=`` is masked in place (`_mask_argv_item`), which keeps the
        position of the words after it. No byte after a ``=`` is returned.
        """
        items = list(argv[:_FOREGROUND_ARGV_ITEMS])
        if not items or not items[0].strip() or b"=" in items[0]:
            return []
        report = [items[0]]
        for item in items[1:]:
            if item and not item.strip():
                break
            report.append(_mask_argv_item(item))
        return report

    def _foreground_line(argv: Sequence[bytes], group: int | None = None) -> bytes:
        """Encode a report of the first argv items, each cut to its length.

        No basename, no case change; items with a ``=`` are masked or left out
        (`_report_argv`). `group` is the number the reporter gave the
        foreground process group, never its id. An argv with no item to send
        and no group gives the clear line.
        """
        items = [
            _cut_argv_item(item.decode("utf-8", "replace"))
            for item in _report_argv(argv)
        ]
        report: dict[str, object] = {"v": 1, "argv": items}
        if group is not None:
            report["g"] = group
        line = json.dumps(report, ensure_ascii=True, separators=(",", ":"))
        return f"{line}\n".encode("ascii")

    def _group_exists(pgid: int) -> bool:
        """Return False only when no process has the process group id `pgid`.

        Another user's group, which cannot be signalled, is there; so is one of
        zombies alone on macOS, which answers the same.
        """
        try:
            killpg(pgid, 0)
        except ProcessLookupError:
            return False
        except OSError:
            return True
        return True

    def _parse_procargs2(data: bytes) -> list[bytes] | None:
        """Return the first argv items of a ``KERN_PROCARGS2`` buffer, or None.

        The buffer holds a native ``int`` argc, the exec path ending in NUL,
        NUL padding, then argc strings ending in NUL, then the environment. A
        process that rewrote its title can hold fewer strings than argc, so the
        items returned can run into the environment; `_report_argv` sends
        nothing after a ``=`` of them, and no argv when argv[0] has one. A
        title written past the argv area can still leave the end of a value,
        which has no ``=``, as an item. A buffer too small for the process
        comes back with argc and zeros after it; the empty exec path rejects
        it.
        """
        if len(data) < _DARWIN_ARGC_BYTES:
            return None
        (argc,) = unpack_from("@i", data)
        path_end = data.find(b"\0", _DARWIN_ARGC_BYTES)
        if argc < 1 or path_end <= _DARWIN_ARGC_BYTES:
            return None
        position = path_end
        while position < len(data) and data[position] == 0:
            position += 1
        items: list[bytes] = []
        for _ in range(min(argc, _FOREGROUND_ARGV_ITEMS)):
            end = data.find(b"\0", position)
            if end < 0:
                break
            items.append(data[position:end])
            position = end + 1
        if not items or not items[0]:
            return None
        return items

    def _darwin_argv_reader(ctypes: ModuleType) -> Callable[[int], list[bytes] | None]:
        """Return a reader of a process's argv through ``KERN_PROCARGS2``.

        The buffer is sized once from ``kern.argmax``: the kernel fills a
        smaller one with zeros instead of failing.
        """
        c_int, c_size_t = ctypes.c_int, ctypes.c_size_t
        sysctl = ctypes.CDLL(None, use_errno=True).sysctl
        sysctl.argtypes = (
            ctypes.POINTER(c_int),
            ctypes.c_uint,
            ctypes.c_void_p,
            ctypes.POINTER(c_size_t),
            ctypes.c_void_p,
            c_size_t,
        )
        sysctl.restype = c_int
        argmax = c_int(0)
        argmax_size = c_size_t(ctypes.sizeof(argmax))
        found = sysctl(
            (c_int * 2)(_CTL_KERN, _KERN_ARGMAX),
            2,
            ctypes.byref(argmax),
            ctypes.byref(argmax_size),
            None,
            0,
        )
        capacity = (
            argmax.value if found == 0 and argmax.value > 0 else _DARWIN_ARGMAX_FALLBACK
        )
        buffer = ctypes.create_string_buffer(capacity)

        def read_argv(pid: int) -> list[bytes] | None:
            """Return the first argv items of `pid`, or None if unreadable.

            Another user's process, a dead one and one in the middle of exec
            fail with an error.
            """
            size = c_size_t(capacity)
            if sysctl(
                (c_int * 3)(_CTL_KERN, _KERN_PROCARGS2, pid),
                3,
                buffer,
                ctypes.byref(size),
                None,
                0,
            ):
                return None
            return _parse_procargs2(ctypes.string_at(buffer, min(size.value, capacity)))

        return read_argv

    def _split_cmdline(data: bytes) -> list[bytes] | None:
        """Return the first argv items of ``/proc/<pid>/cmdline``, or None.

        Empty content, as a zombie has, gives None. Data of exactly
        `_LINUX_CMDLINE_BYTES` that does not end in NUL was cut by the read,
        maybe inside the name of an environment string, so its last item is
        dropped, as `_parse_procargs2` drops an item without its NUL. Shorter
        data keeps a last item without NUL: a process can rewrite its title
        without one. The items are raw; `_report_argv` decides what a report
        may hold.
        """
        items = data.split(b"\0")
        if not items[-1] or len(data) == _LINUX_CMDLINE_BYTES:
            items.pop()
        if not items or not items[0]:
            return None
        return items[:_FOREGROUND_ARGV_ITEMS]

    def _read_linux_argv(pid: int) -> list[bytes] | None:
        """Return the first argv items of `pid` from ``/proc``, or None.

        One read takes at most `_LINUX_CMDLINE_BYTES`; `_split_cmdline` drops
        a last item that the read cut.
        """
        try:
            with open(f"/proc/{pid}/cmdline", "rb", buffering=0) as cmdline:
                data = cmdline.read(_LINUX_CMDLINE_BYTES)
        except OSError:
            return None
        return _split_cmdline(data or b"")

    def _read_no_argv(_pid: int) -> list[bytes] | None:
        """Read nothing: the platform has no reader, or it could not be set up."""
        return None

    def _argv_reader() -> Callable[[int], list[bytes] | None]:
        """Return this platform's reader of a process's argv. Never raises.

        Without one the reports only ever say that the shell is in front.
        """
        # The terminal works the same without reports.
        with suppress(Exception):
            if sys.platform == "darwin":
                # Imported only by a proxy that reports: it takes a few ms.
                return _darwin_argv_reader(import_module("ctypes"))
            if sys.platform == "linux":
                return _read_linux_argv
        return _read_no_argv

    class _ForegroundChannel:
        """Writes report lines to a non-blocking descriptor, never waiting.

        At most one line is in flight, partly written, and one waits behind
        it; a newer line replaces the waiting one. The plugin assumes the shell
        is in front at start, so a clear line is not sent first. A write that
        would block is tried again on a later turn; any other error, such as a
        reader that is gone, closes the channel silently, and the terminal goes
        on as if no reports were asked for. Nothing is registered with the
        selector, and the loop never waits for the channel.
        """

        def __init__(self, fd: int) -> None:
            """Initialize the channel on a non-blocking `fd` with nothing queued."""
            self.fd = fd
            self.closed = False
            self._inflight = b""
            self._next: bytes | None = None
            self._last = _FOREGROUND_CLEAR_LINE

        def offer(self, line: bytes) -> None:
            """Queue `line` unless it is the last line offered."""
            if self.closed or line == self._last:
                return
            self._last = line
            self._next = line

        def flush(self) -> None:
            """Write what the descriptor takes now, then return."""
            while not self.closed:
                if not self._inflight:
                    if self._next is None:
                        return
                    self._inflight, self._next = self._next, None
                try:
                    written = write(self.fd, self._inflight)
                except BlockingIOError:
                    return
                except OSError:
                    self.close()
                    return
                if not written:
                    return
                self._inflight = self._inflight[written:]

        def close(self) -> None:
            """Write nothing more, and drop what waits. The descriptor stays."""
            self.closed = True
            self._inflight, self._next = b"", None

    class _ForegroundReporter:
        """Reports the argv of the terminal's foreground process group.

        `poll` runs once per loop turn. A group other than the shell's is read
        once it has stayed in front for `_FOREGROUND_SETTLE_SECONDS`, then
        again `_FOREGROUND_REREAD_SECONDS` after that and every
        `_FOREGROUND_REREAD_INTERVAL_SECONDS` while it stays; the channel
        drops a line that did not change. The shell's group back in front is
        reported at once, with the clear line. Every other group's line has
        the group's number, ``g``: 1 for the first group seen, one more for
        each new one, and the same again for a group that comes back to the
        front, so the plugin can tell a program that changes its argv from a
        new program. The group id itself is never sent. A group whose first
        read fails is reported with no argv; a later failed read keeps what
        was reported.

        An error that `poll` or `timeout` does not expect closes the channel:
        the terminal goes on without reports and never ends because of them.
        """

        def __init__(
            self,
            channel: _ForegroundChannel,
            pty_fd: int,
            shell_pid: int,
            read_argv: Callable[[int], list[bytes] | None],
            now: Callable[[], float],
        ) -> None:
            """Initialize the reporter with nothing seen yet."""
            self.channel = channel
            self.pty_fd = pty_fd
            self.shell_pid = shell_pid
            self._read_argv = read_argv
            self._now = now
            self._fast_until = float("-inf")
            # 0: no group other than the shell's is in front.
            self._candidate = 0
            # When the candidate is read next; None: no read is due.
            self._deadline: float | None = None
            self._reads = 0
            self._first_read_at = 0.0
            self._read_well = False
            # The number the candidate's lines carry.
            self._number = 0
            # Numbers given so far, and the groups that keep theirs, oldest
            # first.
            self._counted = 0
            self._numbers: dict[int, int] = {}

        def timeout(self, default: float) -> float:
            """Return how long the loop may wait before the next poll is due."""
            if self.channel.closed:
                return default
            timeout = None
            with suppress(Exception):
                timeout = self._timeout(default)
            if timeout is None:
                self.channel.close()
                return default
            return timeout

        def poll(self, had_events: bool, had_input: bool = False) -> None:
            """Check the foreground group, read argv when due, and write.

            `had_events`: the loop turn had events. `had_input`: input from
            the plugin went to the pty on it.
            """
            if self.channel.closed:
                return
            polled = False
            with suppress(Exception):
                self._poll(had_events, had_input)
                polled = True
            if not polled:
                self.channel.close()

        def _timeout(self, default: float) -> float:
            """Return how long the loop may wait, before the guard."""
            now = self._now()
            timeout = default
            if now < self._fast_until:
                timeout = min(timeout, _FOREGROUND_FAST_POLL_SECONDS)
            if self._deadline is not None:
                timeout = min(timeout, max(0.0, self._deadline - now))
            return timeout

        def _poll(self, had_events: bool, had_input: bool) -> None:
            """Check the foreground group, read argv when due, and write."""
            now = self._now()
            try:
                pgid = tcgetpgrp(self.pty_fd)
            except OSError:
                pgid = 0
            if had_input or (had_events and pgid == self.shell_pid):
                self._fast_until = now + _FOREGROUND_FAST_WINDOW_SECONDS
            if pgid > 0:
                self._observe(pgid, now)
            else:
                # No group can be told, as on Linux after the shell died while
                # a job holds the terminal: what was reported stays, and no
                # read stays due, or the loop would never wait again.
                self._candidate = 0
                self._deadline = None
            self.channel.flush()

        def _observe(self, pgid: int, now: float) -> None:
            """Act on the group `pgid` being in front at `now`."""
            if pgid == self.shell_pid:
                if self._candidate:
                    self._forget_gone_groups()
                self._candidate = 0
                self._deadline = None
                self.channel.offer(_FOREGROUND_CLEAR_LINE)
                return
            if pgid != self._candidate:
                self._candidate = pgid
                self._number = self._number_of(pgid)
                self._deadline = now + _FOREGROUND_SETTLE_SECONDS
                self._reads = 0
                self._read_well = False
                return
            if self._deadline is None or now < self._deadline:
                return
            argv = self._read_argv(pgid)
            if argv is not None:
                self._read_well = True
                self.channel.offer(_foreground_line(argv, self._number))
            elif not self._read_well:
                self.channel.offer(_foreground_line((), self._number))
            if not self._reads:
                self._first_read_at = now
            if self._reads < len(_FOREGROUND_REREAD_SECONDS):
                self._deadline = (
                    self._first_read_at + _FOREGROUND_REREAD_SECONDS[self._reads]
                )
            else:
                self._deadline = now + _FOREGROUND_REREAD_INTERVAL_SECONDS
            self._reads += 1

        def _number_of(self, pgid: int) -> int:
            """Return the number of the group `pgid`, giving a new group one."""
            number = self._numbers.pop(pgid, None)
            if number is None:
                self._counted += 1
                number = self._counted
                if len(self._numbers) >= _FOREGROUND_GROUPS_KEPT:
                    del self._numbers[next(iter(self._numbers))]
            self._numbers[pgid] = number
            return number

        def _forget_gone_groups(self) -> None:
            """Forget the groups that are gone: a new group may get their ids."""
            for pgid in [pgid for pgid in self._numbers if not _group_exists(pgid)]:
                del self._numbers[pgid]

    def _open_foreground_channel() -> _ForegroundChannel | None:
        """Open the channel the plugin asked for, or return None.

        The variable is removed in any case, so the shell never inherits it.
        The descriptor is made non-inheritable, so the shell never gets it
        either, and non-blocking, so a reader that stops reading cannot stop
        the proxy. Anything wrong with it leaves the proxy as without it.
        """
        value = environ.pop(_FOREGROUND_FD_VARIABLE, None)
        if value is None:
            return None
        try:
            fd = int(value)
            if fd <= _CMDIO:
                return None
            fstat(fd)
            set_inheritable(fd, False)
            set_blocking(fd, False)
        except (OSError, ValueError):
            return None
        return _ForegroundChannel(fd)

    class _SelectorHandler:
        """Base context-manager that registers a read-callback for an FD.

        Subclasses should implement `_on_read()`; this base class provides the
        common registration/unregistration logic and exposes `registered`,
        which stays true until the FD reports EOF or the manager exits.
        """

        def __init__(self, selector: BaseSelector, fd: int) -> None:
            """Initialize the selector handler for `fd`."""
            self.selector = selector
            self.fd = fd
            self.registered = False
            self._events = 0

        def __enter__(self) -> Self:
            """Register the FD callback and return this manager."""
            self._watch(EVENT_READ)
            self.registered = True
            return self

        def __exit__(
            self,
            exc_type: type[BaseException] | None,
            exc: BaseException | None,
            tb: TracebackType | None,
        ) -> None:
            """Unregister the FD if still registered."""
            self._unregister()

        def _watch(self, events: int) -> None:
            """Select the events the selector reports for the FD; 0 for none."""
            if events == self._events:
                return
            if not self._events:
                self.selector.register(self.fd, events, self._on_event)
            elif not events:
                self.selector.unregister(self.fd)
            else:
                self.selector.modify(self.fd, events, self._on_event)
            self._events = events

        def _on_event(self, mask: int) -> None:
            """Dispatch the events the selector reported for the FD."""
            if mask & EVENT_READ:
                self._on_read()

        def _on_read(self) -> None:
            """Read callback — must be implemented by subclasses."""
            raise NotImplementedError

        def _unregister(self) -> None:
            """Safely unregister and mark as not registered."""
            if self.registered:
                with suppress(Exception):
                    self._watch(0)
                self._events = 0
                self.registered = False

    class _PipePty(_SelectorHandler):
        """Context manager that owns the PTY: forwards its output to stdout
        and writes the input queued for it.

        The PTY must be non-blocking. Input it cannot take yet waits in
        `_pending`, and the selector reports the PTY as writable only while
        something waits there. That report does not come every time the PTY
        gets room, so the loop also calls `retry` on every turn.
        """

        def __init__(self, selector: BaseSelector, pty_fd: int) -> None:
            """Initialize the PTY handler with nothing queued."""
            super().__init__(selector, pty_fd)
            self._pending = bytearray()

        @property
        def accepting(self) -> bool:
            """Whether the input buffer has room for another chunk."""
            return len(self._pending) < _INPUT_BUFFER_LIMIT

        def feed(self, data: bytes) -> None:
            """Queue input for the PTY and write what it takes right away."""
            self._pending += data
            self._flush()

        def retry(self) -> None:
            """Offer queued input to the PTY again.

            A PTY can get room without the selector reporting it as writable:
            on macOS, when the child discards its input queue or changes the
            terminal mode.
            """
            if self._pending and self.registered:
                self._flush()

        def _flush(self) -> None:
            """Write queued input until the PTY would block or none is left."""
            while self._pending:
                try:
                    written = write(self.fd, self._pending)
                except BlockingIOError:
                    break
                except OSError:
                    # The child side is gone; reading the PTY reports the EOF.
                    self._pending.clear()
                    break
                if not written:
                    break
                del self._pending[:written]
            if self.registered:
                self._watch(EVENT_READ | EVENT_WRITE if self._pending else EVENT_READ)

        @override
        def _on_event(self, mask: int) -> None:
            """Write queued input when the PTY takes it, then read its output."""
            if mask & EVENT_WRITE:
                self._flush()
            if mask & EVENT_READ and self.registered:
                self._on_read()

        @override
        def _on_read(self) -> None:
            """Read from the PTY and forward bytes to stdout; stop on EOF."""
            try:
                data = read(self.fd, _CHUNK_SIZE)
            except BlockingIOError:
                # Nothing to read after all; this is not the end of the PTY.
                return
            except OSError:
                data = b""
            if not data:
                self._unregister()
                return
            write_all(_STDOUT, data)

    class _PipeStdin(_SelectorHandler):
        """Context manager that forwards stdin -> PTY."""

        def __init__(self, selector: BaseSelector, pipe_pty: _PipePty) -> None:
            """Initialize the stdin->PTY handler."""
            super().__init__(selector, _STDIN)
            self.pipe_pty = pipe_pty
            self._fed = False

        @override
        def _on_read(self) -> None:
            """Read from stdin and queue bytes for the PTY; unregister on EOF."""
            if not self.pipe_pty.accepting:
                return
            data = _read_or_eof(self.fd)
            if not data:
                self._unregister()
                return
            self.pipe_pty.feed(data)
            self._fed = True

        def take_input(self) -> bool:
            """Return whether input went to the PTY since the last call."""
            fed, self._fed = self._fed, False
            return fed

        def throttle(self) -> None:
            """Watch stdin only while the PTY's input buffer has room.

            An unwatched stdin stays `registered`: the host is still there,
            it only has to wait.
            """
            if self.registered:
                self._watch(EVENT_READ if self.pipe_pty.accepting else 0)

    class _ProcessCmdIO(_SelectorHandler):
        """Context manager that applies window-size control frames to the PTY."""

        def __init__(self, selector: BaseSelector, pty_fd: int) -> None:
            """Initialize the command-FD -> pty resizer handler."""
            super().__init__(selector, _CMDIO)
            self.pty_fd = pty_fd

        @override
        def _on_read(self) -> None:
            """Read control frames from the command FD and apply window size.

            Expected input: lines like "<columns>x<rows>"; each line triggers
            an ioctl(TIOCSWINSZ) on the PTY.
            """
            data = _read_or_eof(self.fd)
            if not data:
                self._unregister()
                return
            for line in data.decode("UTF-8", "strict").splitlines():
                columns, rows = (int(ss.strip()) for ss in line.split("x", 2))
                ioctl(
                    self.pty_fd,
                    TIOCSWINSZ,
                    pack("HHHH", rows, columns, 0, 0),
                )

    def main() -> None:
        """Fork and proxy a child process on a pseudoterminal.

        The function forks; the child execs the requested program while the
        parent proxies IO between the controlling terminal and the pty.
        """
        # Before the fork, so the shell inherits neither the variable nor the
        # descriptor.
        channel = _open_foreground_channel()
        pid, pty_fd = fork()
        if pid == 0:
            execvp(sys.argv[1], sys.argv[1:])
        # Only this end stops blocking; the child has its own descriptors.
        set_blocking(pty_fd, False)
        # After the fork: the shell starts while the reader is set up.
        reporter = (
            None
            if channel is None
            else _ForegroundReporter(channel, pty_fd, pid, _argv_reader(), monotonic)
        )

        shutdown_requested = False

        def request_shutdown(_signal_number: int, _frame: FrameType | None) -> None:
            """Mark the proxy for graceful shutdown on external signals."""
            nonlocal shutdown_requested
            shutdown_requested = True

        old_sigint = signal(SIGINT, request_shutdown)
        old_sigterm = signal(SIGTERM, request_shutdown)
        exit_code: int | None = None
        try:
            with (
                DefaultSelector() as selector,
                _PipePty(selector, pty_fd) as pipe_pty,
                _PipeStdin(selector, pipe_pty) as pipe_stdin,
                _ProcessCmdIO(selector, pty_fd) as process_cmdio,
            ):
                # Keep proxying while all host-facing pipes are alive and
                # no explicit shutdown signal has been requested.
                while (
                    pipe_pty.registered
                    and pipe_stdin.registered
                    and process_cmdio.registered
                    and not shutdown_requested
                ):
                    events = selector.select(
                        _SELECT_TIMEOUT_SECONDS
                        if reporter is None
                        else reporter.timeout(_SELECT_TIMEOUT_SECONDS)
                    )
                    for key, mask in events:
                        key.data(mask)
                    # Before the throttle, so that a buffer this empties has
                    # stdin watched again on the same turn.
                    pipe_pty.retry()
                    pipe_stdin.throttle()
                    if reporter is not None:
                        reporter.poll(bool(events), pipe_stdin.take_input())
                    if getppid() == 1:
                        shutdown_requested = True

                host_disconnected = (
                    not pipe_stdin.registered or not process_cmdio.registered
                )
                # If host side is gone (or we got SIGINT/SIGTERM), tear
                # down the child session proactively to avoid orphans.
                # Exit 0 when the host asked for the shutdown and the shell has
                # exited: the shell's signal status carries no information for
                # the user, and "0" is in the plugin's default success exit
                # codes (src/magic.ts), so no error notice.
                # Exit 1 only when the shell is still running after the last wait.
                if host_disconnected or shutdown_requested:
                    if pipe_pty.registered:
                        exit_code = 0 if terminate_shell(pid, pty_fd) is not None else 1
                    else:
                        # The shell already exited on its own; collect it and
                        # report success because the host asked for shutdown.
                        with suppress(ChildProcessError):
                            waitpid(pid, 0)
                        exit_code = 0
        finally:
            signal(SIGINT, old_sigint)
            signal(SIGTERM, old_sigterm)

        if exit_code is not None:
            exit(exit_code)
        exit(waitstatus_to_exitcode(waitpid(pid, 0)[1]))


if __name__ == "__main__":
    main()
