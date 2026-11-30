"""#137 unified cooperative cancellation token.

One cancellation state machine per process; two ingress paths into the same
flag:

- Controller-owned process: stdin ``PAPERFORGE_STOP\\n``
- Terminal user: SIGINT / SIGTERM

Retired with #137: the cross-process ``paperforge embed stop`` control
sidecar contract — stdin cannot reach another process's child.  Orphaned
processes are hard-terminated only.

Safe points are the caller's responsibility (between items, between phases,
before expensive remote calls, before the publication commit — never inside
an atomic publish/transaction).
"""

from __future__ import annotations

import os
import signal
import sys
import threading
import time
from collections.abc import Callable

STOP_TOKEN = "PAPERFORGE_STOP\n"


def _win_pipe_stdin_reader(flag: list[bool], active: list[bool]) -> bool:
    """Non-blocking Windows pipe stdin watcher preventing synchronous ReadFile vs C-ext init deadlocks.

    Returns True when stdin was handled as a Windows pipe (including clean EOF/stop),
    or False to fall back to the standard ``for line in sys.stdin`` reader.
    """
    if os.name != "nt" or sys.stdin is None:
        return False
    try:
        fd = sys.stdin.fileno()
    except Exception:  # noqa: BLE001 — pytest capture / StringIO streams have no fd
        return False

    try:
        import ctypes
        from ctypes import wintypes
        import msvcrt

        handle = msvcrt.get_osfhandle(fd)
        kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
        get_file_type = kernel32.GetFileType
        get_file_type.argtypes = [wintypes.HANDLE]
        get_file_type.restype = wintypes.DWORD
        if int(get_file_type(wintypes.HANDLE(handle))) != 3:  # FILE_TYPE_PIPE
            return False

        peek_named_pipe = kernel32.PeekNamedPipe
        peek_named_pipe.argtypes = [
            wintypes.HANDLE,
            wintypes.LPVOID,
            wintypes.DWORD,
            ctypes.POINTER(wintypes.DWORD),
            ctypes.POINTER(wintypes.DWORD),
            ctypes.POINTER(wintypes.DWORD),
        ]
        peek_named_pipe.restype = wintypes.BOOL
    except Exception:  # noqa: BLE001
        return False

    buf = b""
    avail = wintypes.DWORD(0)
    win_handle = wintypes.HANDLE(handle)
    while active[0]:
        avail.value = 0
        if not peek_named_pipe(win_handle, None, 0, None, ctypes.byref(avail), None):
            return True
        if avail.value > 0:
            try:
                chunk = os.read(fd, min(int(avail.value), 4096))
            except OSError:
                return True
            if not chunk:
                return True
            buf += chunk
            while b"\n" in buf:
                raw_line, buf = buf.split(b"\n", 1)
                text_line = (raw_line + b"\n").decode("utf-8", errors="replace").replace("\r\n", "\n")
                if text_line == STOP_TOKEN:
                    flag[0] = True
                    return True
        else:
            time.sleep(0.05)
    return True


def make_cancellation_token() -> tuple[Callable[[], bool], Callable[[], None]]:
    """Install one cooperative stop flag fed by stdin + SIGINT + SIGTERM.

    Returns ``(is_stopped, restore)``.  ``is_stopped`` polls the flag;
    ``restore`` uninstalls handlers and stops the stdin reader thread.
    """
    flag: list[bool] = [False]
    active: list[bool] = [True]

    def _set_stopped(*_args) -> None:
        flag[0] = True

    def _stdin_reader() -> None:
        try:
            if _win_pipe_stdin_reader(flag, active):
                return
            # Blocking read; the daemon thread ends when the stream closes.
            for line in sys.stdin:
                if line == STOP_TOKEN:
                    flag[0] = True
        except Exception:  # noqa: BLE001 — stdin unavailable in testing/headless
            pass
        finally:
            active[0] = False

    old_int = signal.getsignal(signal.SIGINT)
    old_term = signal.getsignal(signal.SIGTERM)
    signal.signal(signal.SIGINT, _set_stopped)
    signal.signal(signal.SIGTERM, _set_stopped)

    reader = threading.Thread(target=_stdin_reader, daemon=True)
    reader.start()

    def restore() -> None:
        if not active[0]:
            return
        active[0] = False
        signal.signal(signal.SIGINT, old_int)
        signal.signal(signal.SIGTERM, old_term)

    return (lambda: flag[0], restore)
