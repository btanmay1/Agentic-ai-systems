import asyncio
import hmac
import json
import logging
import os
import re
import sys
import time
from contextlib import asynccontextmanager
from pathlib import Path

import httpx
from fastapi import Depends, FastAPI, HTTPException, Request
from pydantic import BaseModel

from . import graph, tools
from .gateway import Gateway


class JsonFormatter(logging.Formatter):
    def format(self, record: logging.LogRecord) -> str:
        entry = {"time": int(time.time() * 1000), "level": record.levelname.lower(), "service": "runtime", "msg": record.getMessage()}
        if record.exc_info:
            entry["error"] = self.formatException(record.exc_info)
        return json.dumps(entry)


log = logging.getLogger("runtime")


class RunRequest(BaseModel):
    token: str


def create_app(transport: httpx.AsyncBaseTransport | None = None) -> FastAPI:
    token = os.environ["RUNTIME_TOKEN"]
    root = Path(os.environ.get("WORKSPACE", "/workspace"))
    handler = logging.StreamHandler(sys.stdout)
    handler.setFormatter(JsonFormatter())
    logging.basicConfig(level=logging.INFO, handlers=[handler], force=True)
    logging.getLogger("httpx").setLevel(logging.WARNING)
    running: dict[str, asyncio.Task] = {}

    @asynccontextmanager
    async def lifespan(app: FastAPI):
        # Model calls can take minutes. The worker ends runs that take too long.
        async with httpx.AsyncClient(base_url=os.environ["GATEWAY_URL"], timeout=httpx.Timeout(None, connect=5), transport=transport, trust_env=False) as client:
            app.state.client = client
            yield
            for task in running.values():
                task.cancel()

    def authenticate(request: Request) -> None:
        sent = request.headers.get("authorization", "")
        if not hmac.compare_digest(sent.encode(), f"Bearer {token}".encode()):
            raise HTTPException(401)

    app = FastAPI(title="Agent runtime", lifespan=lifespan, docs_url=None, redoc_url=None, openapi_url=None)

    @app.get("/healthz")
    async def healthz() -> dict:
        return {"status": "ok", "running": len(running)}

    @app.post("/v1/executions/{execution_id}/run", dependencies=[Depends(authenticate)])
    async def run(execution_id: str, body: RunRequest, request: Request) -> dict:
        if not re.fullmatch(r"[0-9a-f-]{36}", execution_id):
            raise HTTPException(400)
        if old := running.get(execution_id):
            # The worker only starts a run again after it gave up on the first one.
            old.cancel()
            await asyncio.wait([old])
        workspace = tools.Workspace(root / execution_id)
        task = asyncio.create_task(graph.run(Gateway(request.app.state.client, body.token), workspace))
        running[execution_id] = task
        try:
            while not task.done():
                await asyncio.wait([task], timeout=0.5)
                if not task.done() and await request.is_disconnected():
                    log.info("execution %s was stopped by the worker", execution_id)
                    return {"status": "lost"}
            return task.result()
        except asyncio.CancelledError:
            return {"status": "lost"}
        except Exception:
            log.exception("execution %s failed", execution_id)
            return {"status": "failed", "code": "runtime_error", "error": "The runtime failed", "retryable": True}
        finally:
            if not task.done():
                task.cancel()
                await asyncio.wait([task])
            if running.get(execution_id) is task:
                del running[execution_id]
                workspace.remove()

    return app
