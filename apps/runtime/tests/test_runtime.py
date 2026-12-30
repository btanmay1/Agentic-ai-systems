import asyncio
import base64
import json

import httpx
import pytest
from fastapi.testclient import TestClient

from agent_runtime import tools
from agent_runtime.app import create_app

EXEC = "00000000-0000-0000-0000-000000000001"


class FakeGateway:
    """Answers like the gateway and records what the runtime sends."""

    def __init__(self, turns, calls=None, files=()):
        self.turns, self.calls, self.files = list(turns), calls or {}, list(files)
        self.results, self.saved = {}, {}

    def __call__(self, request: httpx.Request) -> httpx.Response:
        assert request.headers["authorization"] == "Bearer exec-token"
        path = request.url.path.removeprefix("/internal/v1")
        if path == "/state":
            return httpx.Response(200, json={"files": self.files})
        if path == "/model":
            status, body = self.turns.pop(0)
            return httpx.Response(status, json=body)
        if path == "/files":
            for f in json.loads(request.content)["files"]:
                self.saved[f["path"]] = base64.b64decode(f["content"])
            return httpx.Response(200, json={"ok": True})
        _, _, call_id, action = path.split("/")
        if action == "start":
            return httpx.Response(200, json=self.calls[call_id])
        self.results[call_id] = json.loads(request.content)
        return httpx.Response(200, json={"ok": True})


def run_call(name, args, timeout=5, environment=None):
    return {"state": "run", "name": name, "input": args, "timeoutSeconds": timeout, "environment": environment or {}}


@pytest.fixture
def execute(monkeypatch, tmp_path):
    monkeypatch.setenv("RUNTIME_TOKEN", "secret")
    monkeypatch.setenv("GATEWAY_URL", "http://gateway")
    monkeypatch.setenv("WORKSPACE", str(tmp_path))

    def go(gateway, auth="Bearer secret"):
        with TestClient(create_app(httpx.MockTransport(gateway))) as client:
            return client.post(f"/v1/executions/{EXEC}/run", json={"token": "exec-token"}, headers={"Authorization": auth})
    return go


TOOLS = (200, {"next": "tools", "calls": ["a"]})
END = (200, {"next": "end", "calls": []})


def test_needs_the_runtime_token(execute):
    assert execute(FakeGateway([END]), auth="Bearer wrong").status_code == 401


def test_model_only(execute):
    assert execute(FakeGateway([END])).json() == {"status": "completed"}


def test_runs_tools_until_the_model_is_done(execute):
    g = FakeGateway([(200, {"next": "tools", "calls": ["a", "b"]}), (200, {"next": "tools", "calls": ["c"]}), END], {
        "a": run_call("file_write", {"path": "notes/x.txt", "content": "hello"}),
        "b": run_call("python", {"code": "print(open('notes/x.txt').read().upper())"}),
        "c": {"state": "done"},
    })
    assert execute(g).json() == {"status": "completed"}
    assert g.results["b"] == {"output": "HELLO\n", "isError": False}
    assert g.saved == {"notes/x.txt": b"hello"}


def test_waits_for_approval(execute):
    assert execute(FakeGateway([TOOLS], {"a": {"state": "waiting"}})).json() == {"status": "waiting"}


@pytest.mark.parametrize("stop", ["paused", "lost", "failed"])
def test_stops_when_the_gateway_says_so(execute, stop):
    r = execute(FakeGateway([(409, {"stop": stop, "code": "x", "error": "why", "retryable": True})])).json()
    assert r == {"status": stop, "code": "x", "error": "why", "retryable": True}


def test_restores_files_from_an_earlier_container(execute):
    g = FakeGateway([TOOLS, END], {"a": run_call("file_read", {"path": "x.txt"})}, [{"path": "x.txt", "content": base64.b64encode(b"kept").decode()}])
    execute(g)
    assert g.results["a"]["output"] == "kept" and g.saved == {}


def run(name, args, tmp_path, timeout=5.0, env=None):
    return asyncio.run(tools.execute(tools.Workspace(tmp_path / "ws"), name, args, timeout, env or {}))


@pytest.mark.parametrize("path", ["../out.txt", "/etc/passwd", "a/../../b", "."])
def test_files_stay_in_the_workspace(tmp_path, path):
    out, failed = run("file_write", {"path": path, "content": "x"}, tmp_path)
    assert failed and "outside" in out


def test_symlinks_do_not_lead_out(tmp_path):
    ws = tools.Workspace(tmp_path / "ws")
    (ws.root / "link").symlink_to("/etc/hostname")
    out, failed = asyncio.run(tools.execute(ws, "file_read", {"path": "link"}, 5, {}))
    assert failed and ws.changed() == []


def test_python_limits(tmp_path):
    out, failed = run("python", {"code": "import time; time.sleep(30)"}, tmp_path, timeout=0.5)
    assert failed and "stopped after" in out
    out, failed = run("python", {"code": "x = bytearray(10**10)"}, tmp_path)
    assert failed and "MemoryError" in out
    out, failed = run("python", {"code": "raise SystemExit(3)"}, tmp_path)
    assert failed and "code 3" in out


def test_python_sees_only_its_own_environment(tmp_path, monkeypatch):
    monkeypatch.setenv("RUNTIME_TOKEN", "secret")
    out, _ = run("python", {"code": "import os; print(sorted(os.environ))"}, tmp_path, env={"REGION": "eu"})
    assert "REGION" in out and "RUNTIME_TOKEN" not in out


def test_json_query(tmp_path):
    doc = json.dumps({"items": [{"name": "a", "price": 1}, {"name": "b", "price": 2}]})
    assert run("json_query", {"json": doc, "path": "items[1].name"}, tmp_path) == ('"b"', False)
    assert json.loads(run("json_query", {"json": doc, "path": "items[*].price"}, tmp_path)[0]) == [1, 2]
    assert run("json_query", {"json": doc, "path": "nope"}, tmp_path)[1]
    assert run("json_query", {"json": "{", "path": ""}, tmp_path)[1]
