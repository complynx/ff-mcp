"""Tests for the public ff-mcp tool surface."""

from contextlib import asynccontextmanager
from typing import TYPE_CHECKING, Any

import httpx
import pytest

from ff_mcp.app import LocalOriginMiddleware, create_mcp
from ff_mcp.bridge import BridgeError, NativeBridge

if TYPE_CHECKING:
    from collections.abc import AsyncIterator, Awaitable, Callable

    type ToolCall = Callable[[str, dict[str, Any]], Awaitable[dict[str, Any]]]
    type BridgeRequest = Callable[[str, dict[str, Any], str], Awaitable[Any]]

EXPECTED_TOOL_COUNT = 17
EXPECTED_ANNOTATIONS = {
    "browser_wait": (True, False, True, True),
    "browser_access_status": (True, False, True, False),
    "browser_actions": (False, True, False, True),
    "browser_audit": (True, False, True, False),
    "browser_click": (False, True, False, True),
    "browser_evaluate": (False, True, False, True),
    "browser_grants": (True, False, True, False),
    "browser_navigate": (False, False, False, True),
    "browser_query": (True, False, True, True),
    "browser_replace_text": (False, True, False, True),
    "browser_request_access": (False, False, False, True),
    "browser_revoke": (False, True, True, False),
    "browser_screenshot": (True, False, True, True),
    "browser_scroll": (False, False, False, True),
    "browser_snapshot": (True, False, True, True),
    "browser_tabs": (True, False, True, True),
    "browser_type": (False, False, False, True),
}


@pytest.mark.asyncio
async def test_expected_tools_are_registered() -> None:
    """Register the complete supported browser tool surface."""
    mcp = create_mcp(NativeBridge(lambda _: None))
    tools = {tool.name for tool in await mcp.list_tools()}
    assert len(tools) == EXPECTED_TOOL_COUNT
    assert "browser_evaluate" in tools
    assert "browser_request_access" in tools


@pytest.mark.asyncio
async def test_all_tools_declare_complete_behavior_annotations() -> None:
    """Declare every OpenAI directory behavior hint as an explicit boolean."""
    mcp = create_mcp(NativeBridge(lambda _: None))

    for tool in await mcp.list_tools():
        annotations = tool.annotations
        assert annotations is not None
        actual = (
            annotations.readOnlyHint,
            annotations.destructiveHint,
            annotations.idempotentHint,
            annotations.openWorldHint,
        )
        assert all(isinstance(value, bool) for value in actual)
        assert actual == EXPECTED_ANNOTATIONS[tool.name]


@pytest.mark.asyncio
async def test_http_sessions_have_distinct_grant_owners() -> None:
    """Use transport sessions, ignoring client-supplied IDs when selecting grant owners."""
    owners = []
    bridge = NativeBridge(lambda _: None)

    async def request(  # ruff: ignore[unused-async] - bridge test double
        method: str, params: dict, client_id: str
    ) -> dict:
        owners.append(client_id)
        return {"method": method, "params": params}

    bridge.request = request
    mcp = create_mcp(bridge)
    transport = httpx.ASGITransport(app=LocalOriginMiddleware(mcp.streamable_http_app()))
    async with (
        mcp.session_manager.run(),
        httpx.AsyncClient(transport=transport, base_url="http://127.0.0.1:8765") as client,
    ):
        headers = {"accept": "application/json, text/event-stream"}
        sessions = []
        for _ in range(2):
            response = await client.post(
                "/mcp",
                headers=headers,
                json={
                    "jsonrpc": "2.0",
                    "id": 1,
                    "method": "initialize",
                    "params": {
                        "protocolVersion": "2025-11-25",
                        "capabilities": {},
                        "clientInfo": {"name": "same-client", "version": "1"},
                    },
                },
            )
            response.raise_for_status()
            sessions.append(response.headers["mcp-session-id"])
        for session in [sessions[0], sessions[1], sessions[0]]:
            response = await client.post(
                "/mcp",
                headers={**headers, "mcp-session-id": session},
                json={
                    "jsonrpc": "2.0",
                    "id": 2,
                    "method": "tools/call",
                    "params": {
                        "name": "browser_tabs",
                        "arguments": {},
                        "_meta": {"client_id": "spoofed-shared-id"},
                    },
                },
            )
            response.raise_for_status()
            assert not response.json()["result"].get("isError")
        assert owners[0] != owners[1]
        assert owners[0] == owners[2]


@asynccontextmanager
async def _tool_session(request: BridgeRequest) -> AsyncIterator[ToolCall]:
    """Open one MCP session whose bridge requests go to `request`.

    Yields:
        A function that calls one tool and returns its MCP result.

    """
    bridge = NativeBridge(lambda _: None)
    bridge.request = request
    mcp = create_mcp(bridge)
    transport = httpx.ASGITransport(app=LocalOriginMiddleware(mcp.streamable_http_app()))
    headers = {"accept": "application/json, text/event-stream"}
    async with (
        mcp.session_manager.run(),
        httpx.AsyncClient(transport=transport, base_url="http://127.0.0.1:8765") as client,
    ):
        response = await client.post(
            "/mcp",
            headers=headers,
            json={
                "jsonrpc": "2.0",
                "id": 1,
                "method": "initialize",
                "params": {
                    "protocolVersion": "2025-11-25",
                    "capabilities": {},
                    "clientInfo": {"name": "test-client", "version": "1"},
                },
            },
        )
        response.raise_for_status()
        headers["mcp-session-id"] = response.headers["mcp-session-id"]

        async def call_tool(name: str, arguments: dict[str, Any]) -> dict[str, Any]:
            response = await client.post(
                "/mcp",
                headers=headers,
                json={
                    "jsonrpc": "2.0",
                    "id": 2,
                    "method": "tools/call",
                    "params": {"name": name, "arguments": arguments},
                },
            )
            response.raise_for_status()
            return response.json()["result"]

        yield call_tool


@pytest.mark.asyncio
async def test_newer_options_use_bridge_methods_unknown_to_an_older_addon() -> None:
    """Keep plain calls on the old bridge protocol; route each newer option to a new method."""
    requests: list[tuple[str, dict[str, Any]]] = []

    async def request(  # ruff: ignore[unused-async] - bridge test double
        method: str, params: dict[str, Any], _client_id: str
    ) -> dict[str, Any]:
        requests.append((method, params))
        return {}

    wait_for = {"selector": "[role=dialog]"}
    actions = [{"kind": "click", "selector": "button"}]
    async with _tool_session(request) as call_tool:
        for name, arguments in [
            ("browser_snapshot", {}),
            ("browser_wait", {}),
            ("browser_actions", {"actions": actions}),
            ("browser_navigate", {"url": "https://example.test/"}),
            ("browser_snapshot", {"scope": "main"}),
            ("browser_wait", {"scope": "main"}),
            ("browser_actions", {"actions": actions, "wait_for": wait_for, "timeout_ms": 500}),
            ("browser_actions", {"actions": actions, "scope": "main"}),
            ("browser_navigate", {"url": "https://example.test/", "wait_for": wait_for}),
            ("browser_replace_text", {"selector": ".cm-content", "text": "up"}),
            ("browser_access_status", {"request_id": "request"}),
        ]:
            result = await call_tool(name, {"tab_id": 1, **arguments})
            assert not result.get("isError"), result
        rejected = await call_tool(
            "browser_navigate",
            {"tab_id": 1, "url": "https://example.test/", "wait_until": "none", "scope": "main"},
        )
        assert rejected["isError"]

    plain_navigate = {
        "tabId": 1,
        "url": "https://example.test/",
        "waitUntil": "ready",
        "timeoutMs": 10_000,
    }
    assert requests == [
        ("page.snapshot", {"tabId": 1, "includeLinks": True, "maxChars": 12_000, "compact": True}),
        ("page.wait", {"tabId": 1, "waitFor": {}, "timeoutMs": 10_000}),
        ("page.actions", {"tabId": 1, "actions": actions}),
        ("page.navigate", plain_navigate),
        (
            "page.scopedSnapshot",
            {
                "tabId": 1,
                "includeLinks": True,
                "maxChars": 12_000,
                "compact": True,
                "scope": "main",
            },
        ),
        ("page.scopedWait", {"tabId": 1, "waitFor": {}, "timeoutMs": 10_000, "scope": "main"}),
        (
            "page.actionsThenWait",
            {"tabId": 1, "actions": actions, "waitFor": wait_for, "timeoutMs": 500},
        ),
        (
            "page.actionsThenWait",
            {"tabId": 1, "actions": actions, "waitFor": {}, "timeoutMs": 10_000, "scope": "main"},
        ),
        ("page.navigateThenWait", {**plain_navigate, "waitFor": wait_for}),
        ("page.replaceText", {"tabId": 1, "selector": ".cm-content", "text": "up"}),
        ("grants.status", {"requestId": "request"}),
    ]


@pytest.mark.asyncio
async def test_older_addon_rejection_is_explained() -> None:
    """Tell the caller to update the add-on when it rejects a newer bridge method."""

    async def request(  # ruff: ignore[unused-async] - bridge test double
        method: str, _params: dict[str, Any], _client_id: str
    ) -> dict[str, Any]:
        if method == "page.snapshot":
            message = "READ access is required for tab 1"
        else:
            message = f"Unknown bridge method: {method}"
        raise BridgeError(message)

    async with _tool_session(request) as call_tool:
        newer = await call_tool("browser_snapshot", {"tab_id": 1, "scope": "main"})
        waited_batch = await call_tool(
            "browser_actions",
            {
                "tab_id": 1,
                "actions": [{"kind": "click", "selector": "button"}],
                "wait_for": {},
            },
        )
        plain = await call_tool("browser_snapshot", {"tab_id": 1})
        script = await call_tool("browser_evaluate", {"tab_id": 1, "code": "void 0"})

    for rejected in (newer, waited_batch):
        assert rejected["isError"]
        assert "add-on is older than this host" in rejected["content"][0]["text"]
        assert "No page operation was done" in rejected["content"][0]["text"]
    assert plain["isError"]
    assert "READ access is required for tab 1" in plain["content"][0]["text"]
    assert script["isError"]
    assert "Unknown bridge method: page.script" in script["content"][0]["text"]
    assert "No page operation was done" not in script["content"][0]["text"]
