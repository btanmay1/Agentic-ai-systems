"""The gateway's HTTP interface, which is all that this container can reach."""
from typing import Any

import httpx


class Stopped(Exception):
    """The gateway ended this run: paused, lost to another worker, or failed."""

    def __init__(self, status: str, code: str = "", error: str = "", retryable: bool = False):
        super().__init__(error or status)
        self.outcome = {"status": status, "code": code or status, "error": error, "retryable": retryable}


class Gateway:
    def __init__(self, client: httpx.AsyncClient, token: str):
        self._client = client
        self._headers = {"Authorization": f"Bearer {token}"}

    async def _call(self, method: str, path: str, body: Any = None) -> dict:
        try:
            r = await self._client.request(method, f"/internal/v1{path}", json=body, headers=self._headers)
        except httpx.HTTPError as e:
            raise Stopped("failed", "gateway_unavailable", f"The gateway could not be reached: {type(e).__name__}", True)
        try:
            data = r.json()
        except ValueError:
            data = {}
        if r.status_code >= 400 or "stop" in data:
            raise Stopped(data.get("stop", "failed"), data.get("code", "gateway_error"), data.get("error", f"HTTP {r.status_code}"),
                          data.get("retryable", r.status_code >= 500))
        return data

    async def state(self) -> dict:
        return await self._call("GET", "/state")

    async def model(self) -> dict:
        return await self._call("POST", "/model", {})

    async def start_tool(self, call_id: str) -> dict:
        return await self._call("POST", f"/tools/{call_id}/start", {})

    async def finish_tool(self, call_id: str, output: str, is_error: bool) -> None:
        await self._call("POST", f"/tools/{call_id}/result", {"output": output, "isError": is_error})

    async def save_files(self, files: list[dict]) -> None:
        await self._call("PUT", "/files", {"files": files})
