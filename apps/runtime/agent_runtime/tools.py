"""The tools that run inside the container: files, JSON and Python."""
import asyncio
import base64
import json
import os
import re
import resource
import shutil
import signal
import sys
from pathlib import Path

MAX_OUTPUT = 100_000
MAX_FILE = 2_000_000
MAX_FILES = 100


class ToolFailure(Exception):
    pass


class Workspace:
    """The files of one execution. They are saved as artifacts, so they survive this container."""

    def __init__(self, root: Path):
        self.root = root.resolve()
        self.root.mkdir(parents=True, exist_ok=True)
        self._saved: dict[str, tuple[int, int]] = {}

    def restore(self, files: list[dict]) -> None:
        for f in files:
            path = self.path(f["path"])
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(base64.b64decode(f["content"]))
        self._saved = self._scan()

    def path(self, name: str) -> Path:
        path = (self.root / name).resolve()
        if path == self.root or self.root not in path.parents:
            raise ToolFailure("The path is outside the workspace")
        return path

    def _scan(self) -> dict[str, tuple[int, int]]:
        out = {}
        for folder, dirs, names in os.walk(self.root, followlinks=False):
            dirs[:] = [d for d in dirs if not d.startswith(".")]
            for name in names:
                p = Path(folder) / name
                if p.is_symlink() or not p.is_file() or name.startswith("."):
                    continue
                s = p.stat()
                out[str(p.relative_to(self.root))] = (s.st_mtime_ns, s.st_size)
        return out

    def changed(self) -> list[dict]:
        """Files that were written since the last call."""
        now = self._scan()
        if len(now) > MAX_FILES:
            raise ToolFailure(f"The workspace can hold {MAX_FILES} files")
        names = [n for n, stamp in now.items() if self._saved.get(n) != stamp]
        for n in names:
            if now[n][1] > MAX_FILE:
                raise ToolFailure(f"{n} is larger than 2 MB, so it cannot be kept")
        self._saved = now
        return [{"path": n, "content": base64.b64encode((self.root / n).read_bytes()).decode()} for n in names]

    def remove(self) -> None:
        shutil.rmtree(self.root, ignore_errors=True)


def file_read(ws: Workspace, args: dict) -> str:
    if not args.get("path"):
        return "\n".join(sorted(ws._scan())) or "The workspace is empty"
    path = ws.path(args["path"])
    if not path.is_file():
        raise ToolFailure(f"There is no file named {args['path']}")
    return path.read_bytes()[:MAX_OUTPUT].decode("utf-8", "replace")


def file_write(ws: Workspace, args: dict) -> str:
    data = args["content"].encode()
    if len(data) > MAX_FILE:
        raise ToolFailure("A file can have 2 MB")
    path = ws.path(args["path"])
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(data)
    except OSError as e:
        raise ToolFailure(f"Could not write the file: {e.strerror}")
    return f"Wrote {len(data)} bytes to {args['path']}"


_STEP = re.compile(r"\.?([^.\[\]]+)|\[(\d+|\*)\]")


def json_query(ws: Workspace, args: dict) -> str:
    try:
        value = json.loads(args["json"])
    except ValueError as e:
        raise ToolFailure(f"That is not valid JSON: {e}")
    path, pos, current, many = args.get("path", ""), 0, [value], False
    while pos < len(path):
        m = _STEP.match(path, pos)
        if not m:
            raise ToolFailure(f"Could not read the path at {path[pos:]!r}")
        pos = m.end()
        key, index = m.groups()
        try:
            if index == "*":
                many = True
                current = [x for v in current for x in (v.values() if isinstance(v, dict) else v)]
            else:
                current = [v[key] if key is not None else v[int(index)] for v in current]
        except (KeyError, IndexError, TypeError):
            raise ToolFailure(f"Nothing found at {path[:pos]!r}")
    return json.dumps(current if many else current[0], indent=2, ensure_ascii=False)


async def python(ws: Workspace, args: dict, timeout: float, environment: dict) -> str:
    """Runs a program in its own process group with limits on CPU, memory, processes and files.

    The container is the real boundary: no network, no capabilities, a read-only root.
    """
    memory = int(os.environ.get("MEMORY_LIMIT_MB", "512")) * 1024 * 1024

    def limits() -> None:
        resource.setrlimit(resource.RLIMIT_CPU, (int(timeout) + 1, int(timeout) + 1))
        resource.setrlimit(resource.RLIMIT_AS, (memory, memory))
        resource.setrlimit(resource.RLIMIT_FSIZE, (MAX_FILE * 5, MAX_FILE * 5))
        resource.setrlimit(resource.RLIMIT_CORE, (0, 0))

    proc = await asyncio.create_subprocess_exec(
        sys.executable, "-I", "-c", args["code"], cwd=ws.root, preexec_fn=limits, start_new_session=True,
        stdin=asyncio.subprocess.DEVNULL, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.STDOUT,
        env={"PATH": "/usr/local/bin:/usr/bin:/bin", "HOME": str(ws.root), "LANG": "C.UTF-8", **environment},
    )

    async def read() -> bytes:
        data = b""
        while chunk := await proc.stdout.read(65536):
            if len(data) < MAX_OUTPUT:
                data += chunk
        return data[:MAX_OUTPUT]

    try:
        out = await asyncio.wait_for(read(), timeout)
        code = await asyncio.wait_for(proc.wait(), 5)
    except asyncio.TimeoutError:
        raise ToolFailure(f"The program was stopped after {timeout:g} seconds")
    finally:
        try:
            os.killpg(proc.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
    text = out.decode("utf-8", "replace")
    if code != 0:
        raise ToolFailure(f"The program ended with code {code}\n{text}")
    return text or "(no output)"


async def execute(ws: Workspace, name: str, args: dict, timeout: float, environment: dict) -> tuple[str, bool]:
    """Returns the output, and whether the tool failed."""
    try:
        if name == "python":
            return await python(ws, args, timeout, environment), False
        fn = {"file_read": file_read, "file_write": file_write, "json_query": json_query}.get(name)
        if fn is None:
            return f"The runtime has no tool named {name}", True
        return fn(ws, args), False
    except ToolFailure as e:
        return str(e), True
