"""Private newline-delimited JSON transport for repeatable local launch reads."""
import json
import os
import queue
import subprocess
import threading
import time
from concurrent.futures import Future, TimeoutError


def reusable_read(command, payload):
    # Never replay a write, including a settings POST or software refresh.
    if command in ("settings", "storage"):
        return payload is None or (command == "storage" and payload == {})
    if not isinstance(payload, dict):
        return False
    if command in ("workflows", "room-daemons"):
        return payload.get("action") == "list"
    return command == "agent-software" and payload in ({}, {"action": "list"})


class LocalQueries:
    """One child per server, with a fresh pair of pipe threads per generation."""

    def __init__(self, script):
        self.script = script
        self.lock = threading.Lock()
        self.process = None
        self.pending = {}
        self.sequence = 0
        self.closed = False

    def _start(self):
        self.environment = (dict(os.environ), os.getcwd())
        child = self.process = subprocess.Popen(
            ["node", str(self.script)], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL, creationflags=subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0)
        self.outbox = queue.Queue()
        for target in (self._send, self._receive):
            threading.Thread(target=target, args=(child, self.outbox), daemon=True).start()

    def _send(self, child, outbox):
        try:
            with child.stdin:
                while (line := outbox.get()) is not None:
                    child.stdin.write(line)
                    child.stdin.flush()
        except OSError:
            self._discard(child)

    def _receive(self, child, _outbox):
        try:
            with child.stdout:
                for line in child.stdout:
                    reply = json.loads(line)
                    with self.lock:
                        if child is not self.process:
                            return
                        future = self.pending[reply["id"]]
                        output = reply["stderr"] if "stderr" in reply else reply["stdout"]
                        if not isinstance(output, str):
                            break
                        del self.pending[reply["id"]]
                        future.set_result(subprocess.CompletedProcess(
                            child.args, int("stderr" in reply), reply.get("stdout", ""), reply.get("stderr", "")))
        except (OSError, ValueError, KeyError, TypeError):
            pass
        finally:
            self._discard(child)

    def _stop(self):
        child = self.process
        if child is None:
            return
        self.process = None
        self.outbox.put(None)
        if child.poll() is None:
            child.kill()
        child.wait()
        for future in self.pending.values():
            future.set_exception(BrokenPipeError())
        self.pending.clear()

    def _discard(self, child):
        with self.lock:
            if child is self.process:
                self._stop()

    def close(self):
        with self.lock:
            self.closed = True
            self._stop()

    def run(self, args, data, timeout):
        deadline = time.monotonic() + timeout
        for attempt in range(2):
            with self.lock:
                if self.closed:
                    raise subprocess.TimeoutExpired(args, timeout)
                if self.process and (self.process.poll() is not None or self.environment != (os.environ, os.getcwd())):
                    self._stop()
                if self.process is None:
                    self._start()
                child = self.process
                self.sequence += 1
                future = self.pending[self.sequence] = Future()
                request = {"id": self.sequence, "args": args}
                if data is not None:
                    request["input"] = data
                self.outbox.put((json.dumps(request) + "\n").encode())
            try:
                return future.result(timeout=max(0, deadline - time.monotonic()))
            except TimeoutError:
                self._discard(child)
                raise subprocess.TimeoutExpired(args, timeout) from None
            except BrokenPipeError:
                if attempt or time.monotonic() >= deadline:
                    raise
