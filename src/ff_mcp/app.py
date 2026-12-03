"""Expose capability-gated Firefox operations through MCP."""

from __future__ import annotations

import base64
import hmac
from collections.abc import Awaitable, Callable
from secrets import token_bytes
from time import monotonic
from typing import TYPE_CHECKING, Annotated, Any, Literal, NotRequired, TypedDict
from uuid import uuid4

from mcp.server.mcpserver import Context, Image, MCPServer
from mcp.server.mcpserver.exceptions import ToolError
from mcp.types import ToolAnnotations
from pydantic import Field

from .bridge import BridgeError

if TYPE_CHECKING:
    from .bridge import NativeBridge


_SESSIONLESS_PROTOCOL = "2026-07-28"
_ACCESS_CONTEXT_SECONDS = 8 * 60 * 60
_ACCESS_CONTEXT_MAX_LENGTH = 128
_PRIVATE_BRIDGE_METHODS = frozenset({"grants.status", "grants.list", "grants.revoke", "audit.list"})
_NEW_ADDON_METHODS = frozenset(
    {
        "grants.status",
        "page.actionsThenWait",
        "page.navigateThenWait",
        "page.replaceText",
        "page.scopedSnapshot",
        "page.scopedWait",
    }
)

type AccessContext = Annotated[
    str | None,
    Field(description="Private access_context from browser_request_access for sessionless MCP."),
]


class _AccessContexts:
    """Issue expiring, host-local ownership credentials for sessionless tool calls."""

    def __init__(self) -> None:
        self._key = token_bytes(32)

    def issue(self) -> str:
        expires = int(monotonic()) + _ACCESS_CONTEXT_SECONDS
        payload = f"{expires}.{uuid4().hex}"
        signature = self._sign(f"context:{payload}").decode("ascii")
        return f"{payload}.{signature}"

    def owner(self, credential: str) -> str:
        payload, _, signature = credential.rpartition(".")
        if (
            len(credential) > _ACCESS_CONTEXT_MAX_LENGTH
            or not credential.isascii()
            or not hmac.compare_digest(self._sign(f"context:{payload}"), signature.encode())
        ):
            message = "Invalid access_context. Call browser_request_access without access_context."
            raise ToolError(message)
        expires, _, owner = payload.partition(".")
        if int(expires) <= int(monotonic()):
            message = "Expired access_context. Call browser_request_access without access_context."
            raise ToolError(message)
        return f"sessionless:{owner}"

    def for_call(self, ctx: Context, method: str, access_context: AccessContext) -> str:
        if _sessionless(ctx):
            if access_context is not None:
                return self.owner(access_context)
            if method in _PRIVATE_BRIDGE_METHODS:
                message = "Pass the private access_context returned by browser_request_access."
                raise ToolError(message)
            # A context-free request can use persistent rules and never inherits a temporary grant.
            return f"request:{uuid4().hex}"
        if access_context is not None:
            message = "Omit access_context when using an MCP transport session."
            raise ToolError(message)
        # The SDK validates this HTTP session ID before calling a legacy tool.
        session_id = (ctx.headers or {}).get("mcp-session-id")
        if session_id is None:
            message = "The MCP client must retain its HTTP session ID."
            raise ToolError(message)
        # The Firefox bridge receives a pseudonym, not the transport credential.
        return f"session:{self._sign(f'session:{session_id}').decode('ascii')}"

    def _sign(self, payload: str) -> bytes:
        return hmac.digest(self._key, payload.encode(), "sha256").hex().encode("ascii")


class ClickAction(TypedDict):
    """Click one CSS selector or snapshot reference."""

    kind: Literal["click"]
    selector: str


class TypeAction(TypedDict):
    """Fill or append text in an editable element."""

    kind: Literal["type"]
    selector: str
    text: str
    clear: NotRequired[bool]


class ScrollAction(TypedDict):
    """Scroll the page or a selected element by pixel offsets."""

    kind: Literal["scroll"]
    selector: NotRequired[str]
    x: NotRequired[int]
    y: NotRequired[int]


type BrowserAction = ClickAction | TypeAction | ScrollAction


class WaitCondition(TypedDict, total=False):
    """Conditions combined with AND; an empty condition waits for the document."""

    selector: str
    state: Literal["attached", "detached", "visible", "hidden", "enabled"]
    text: str
    url: str


def _scope(scope: str | None) -> dict[str, str]:
    # Send the snapshot scope only when the caller sets it.
    return {} if scope is None else {"scope": scope}


def _sessionless(ctx: Context) -> bool:
    return ctx.protocol_version is not None and ctx.protocol_version >= _SESSIONLESS_PROTOCOL


def create_mcp(bridge: NativeBridge) -> MCPServer:  # ruff: ignore[complex-structure]
    """Create the MCP server and register its Firefox tools.

    Returns:
        The configured MCP server.

    """
    contexts = _AccessContexts()
    mcp = MCPServer(
        "ff-mcp",
        instructions=(
            "Controls the user's existing Firefox only after Firefox-side capability checks. "
            "Call browser_request_access with agent, model, harness and task before page access. "
            "Use tab_session lifetime to retain approval through navigation. "
            "Snapshots return @ref selectors; use browser_actions to batch known actions. "
            "Use browser_wait or browser_snapshot(wait_for=...) for asynchronous UI changes. "
            "browser_actions and browser_navigate accept wait_for and scope to act, wait and "
            "snapshot in one call; scope limits a snapshot to one element. "
            "Use browser_access_status to check a pending access request. "
            "If browser_request_access returns access_context, keep it private and pass it to "
            "subsequent ff-mcp tools that use the same Firefox access. "
            "Inspect results before choosing subsequent actions."
        ),
    )

    # MCP tool payloads are intentionally dynamic JSON values at this boundary.
    # The host and the add-on update independently. Newer options use bridge methods that an
    # older add-on does not know, so it rejects them before it reads or changes a page.
    async def call(
        ctx: Context, method: str, params: dict[str, Any], access_context: AccessContext = None
    ) -> Any:  # ruff: ignore[any-type] - native bridge results are dynamic JSON
        owner = contexts.for_call(ctx, method, access_context)
        try:
            return await bridge.request(method, params, owner)
        except BridgeError as error:
            message = str(error)
            if method in _NEW_ADDON_METHODS and message == f"Unknown bridge method: {method}":
                message = (
                    "The installed ff-mcp Firefox add-on is older than this host and cannot "
                    "handle this call. No page operation was done. Update the add-on or use "
                    "the tool without its newer options."
                )
            raise ToolError(message) from error

    @mcp.tool(
        description=(
            "List open Firefox tabs. This reveals metadata, not page content. cookieStoreId "
            "identifies the container or private store of a tab; incognito marks private tabs."
        ),
        annotations=ToolAnnotations(
            readOnlyHint=True,
            destructiveHint=False,
            idempotentHint=True,
            openWorldHint=True,
        ),
    )
    async def browser_tabs(ctx: Context) -> dict[str, Any]:
        return await call(ctx, "tabs.list", {})

    @mcp.tool(
        description=(
            "Ask Firefox for revocable capabilities on one tab. Supply your agent name, model, "
            "harness (1-128 characters each) and task reason (1-500 characters). "
            "Persistent approvals apply to all sessions. Sessionless callers receive a private "
            "access_context on their first request. Reuse it for status checks and page access."
        ),
        annotations=ToolAnnotations(
            readOnlyHint=False,
            destructiveHint=False,
            idempotentHint=False,
            openWorldHint=True,
        ),
    )
    async def browser_request_access(  # ruff: ignore[too-many-arguments] - explicit consent fields
        tab_id: int,
        capabilities: list[str],
        ctx: Context,
        *,
        agent: str,
        model: str,
        harness: str,
        reason: str,
        lifetime: str = "tab_session",
        access_context: AccessContext = None,
    ) -> dict[str, Any]:
        new_context = contexts.issue() if _sessionless(ctx) and access_context is None else None
        result = await call(
            ctx,
            "grants.request",
            {
                "tabId": tab_id,
                "capabilities": capabilities,
                "lifetime": lifetime,
                "reason": reason,
                "agent": agent,
                "model": model,
                "harness": harness,
            },
            new_context if new_context is not None else access_context,
        )
        return {**result, "access_context": new_context} if new_context is not None else result

    @mcp.tool(
        description=(
            "Look up one access request of the current session or access context by the "
            "requestId from browser_request_access. Status: pending, approved (with lifetime "
            "and grantId or ruleId), denied, stale (the tab closed or its document changed "
            "before a decision), or unknown (different owner or no longer recorded). "
            "An approved grant can since be used up or revoked."
        ),
        annotations=ToolAnnotations(
            readOnlyHint=True,
            destructiveHint=False,
            idempotentHint=True,
            openWorldHint=False,
        ),
    )
    async def browser_access_status(
        request_id: str, ctx: Context, *, access_context: AccessContext = None
    ) -> dict[str, Any]:
        return await call(ctx, "grants.status", {"requestId": request_id}, access_context)

    @mcp.tool(
        description="List active and pending Firefox access grants for this client.",
        annotations=ToolAnnotations(
            readOnlyHint=True,
            destructiveHint=False,
            idempotentHint=True,
            openWorldHint=False,
        ),
    )
    async def browser_grants(
        ctx: Context, *, access_context: AccessContext = None
    ) -> dict[str, Any]:
        return await call(ctx, "grants.list", {}, access_context)

    @mcp.tool(
        description="Immediately revoke a Firefox tab grant.",
        annotations=ToolAnnotations(
            readOnlyHint=False,
            destructiveHint=True,
            idempotentHint=True,
            openWorldHint=False,
        ),
    )
    async def browser_revoke(
        grant_id: str, ctx: Context, *, access_context: AccessContext = None
    ) -> dict[str, Any]:
        return await call(ctx, "grants.revoke", {"grantId": grant_id}, access_context)

    @mcp.tool(
        description=(
            "Read a serialized snapshot with READ access. "
            "Compact controls are the default; compact=false includes full attributes, forms "
            "and links. "
            "Optionally wait_for a document, selector state, text substring, or exact URL "
            "before taking it (timeout_ms: 1-20000). "
            "Returns a timeout object if the condition is not met; does not retry actions. "
            "scope (CSS selector or @ref) limits the snapshot to one element, such as a dialog "
            "or menu, and also lists its ARIA widgets such as menu items, options and tabs."
        ),
        annotations=ToolAnnotations(
            readOnlyHint=True,
            destructiveHint=False,
            idempotentHint=True,
            openWorldHint=True,
        ),
    )
    async def browser_snapshot(  # ruff: ignore[too-many-arguments] - snapshot and wait options
        tab_id: int,
        ctx: Context,
        *,
        include_links: bool = True,
        max_chars: int = 12_000,
        compact: bool = True,
        wait_for: WaitCondition | None = None,
        timeout_ms: int = 10_000,
        scope: str | None = None,
        access_context: AccessContext = None,
    ) -> dict[str, Any]:
        return await call(
            ctx,
            "page.snapshot" if scope is None else "page.scopedSnapshot",
            {
                "tabId": tab_id,
                "includeLinks": include_links,
                "maxChars": max_chars,
                "compact": compact,
                **({"waitFor": wait_for, "timeoutMs": timeout_ms} if wait_for is not None else {}),
                **_scope(scope),
            },
            access_context,
        )

    @mcp.tool(
        description=(
            "Wait up to timeout_ms (1-20000) for an authorized document, then return a snapshot. "
            "Conditions are combined with AND: selector (CSS or @ref), element state (default "
            "visible), text substring, and exact absolute URL. Requires READ. Returns ready or "
            "timeout status. No page actions are retried. Use tab_session grants across "
            "navigation. scope (CSS selector or @ref) limits the snapshot to one element; the "
            "wait then also requires that element."
        ),
        annotations=ToolAnnotations(
            readOnlyHint=True, destructiveHint=False, idempotentHint=True, openWorldHint=True
        ),
    )
    async def browser_wait(  # ruff: ignore[too-many-arguments] - wait and scope options
        tab_id: int,
        ctx: Context,
        wait_for: WaitCondition | None = None,
        timeout_ms: int = 10_000,
        scope: str | None = None,
        *,
        access_context: AccessContext = None,
    ) -> dict[str, Any]:
        return await call(
            ctx,
            "page.wait" if scope is None else "page.scopedWait",
            {
                "tabId": tab_id,
                "waitFor": wait_for or {},
                "timeoutMs": timeout_ms,
                **_scope(scope),
            },
            access_context,
        )

    @mcp.tool(
        description="Query authorized page elements and return serialized data.",
        annotations=ToolAnnotations(
            readOnlyHint=True,
            destructiveHint=False,
            idempotentHint=True,
            openWorldHint=True,
        ),
    )
    async def browser_query(
        tab_id: int,
        selector: str,
        ctx: Context,
        limit: int = 50,
        *,
        access_context: AccessContext = None,
    ) -> dict[str, Any]:
        return await call(
            ctx,
            "page.query",
            {"tabId": tab_id, "selector": selector, "limit": limit},
            access_context,
        )

    @mcp.tool(
        description="Click an element in a tab with INTERACT access.",
        annotations=ToolAnnotations(
            readOnlyHint=False,
            destructiveHint=True,
            idempotentHint=False,
            openWorldHint=True,
        ),
    )
    async def browser_click(
        tab_id: int, selector: str, ctx: Context, *, access_context: AccessContext = None
    ) -> dict[str, Any]:
        return await call(
            ctx,
            "page.interact",
            {"tabId": tab_id, "action": {"kind": "click", "selector": selector}},
            access_context,
        )

    @mcp.tool(
        description="Type into a form control in a tab with INTERACT access.",
        annotations=ToolAnnotations(
            readOnlyHint=False,
            destructiveHint=False,
            idempotentHint=False,
            openWorldHint=True,
        ),
    )
    async def browser_type(  # ruff: ignore[too-many-arguments] - form input and access context
        tab_id: int,
        selector: str,
        text: str,
        ctx: Context,
        *,
        clear: bool = True,
        access_context: AccessContext = None,
    ) -> dict[str, Any]:
        return await call(
            ctx,
            "page.interact",
            {
                "tabId": tab_id,
                "action": {"kind": "type", "selector": selector, "text": text, "clear": clear},
            },
            access_context,
        )

    @mcp.tool(
        description="Scroll a tab or an element in a tab with INTERACT access.",
        annotations=ToolAnnotations(
            readOnlyHint=False,
            destructiveHint=False,
            idempotentHint=False,
            openWorldHint=True,
        ),
    )
    async def browser_scroll(  # ruff: ignore[too-many-arguments] - scroll position and access context
        tab_id: int,
        ctx: Context,
        x: int = 0,
        y: int = 0,
        selector: str | None = None,
        *,
        access_context: AccessContext = None,
    ) -> dict[str, Any]:
        return await call(
            ctx,
            "page.interact",
            {
                "tabId": tab_id,
                "action": {"kind": "scroll", "selector": selector, "x": x, "y": y},
            },
            access_context,
        )

    @mcp.tool(
        description=(
            "Run up to 20 known click/type/scroll actions in order on one document, then "
            "return a snapshot. Uses CSS or @ref selectors. Requires READ and INTERACT. "
            "Stops on the first error and reports completed actions; do not blindly retry. "
            "With wait_for and/or scope, the actions run once, then the call waits up to "
            "timeout_ms (1-20000) for the condition and returns one snapshot, limited to scope "
            "(CSS selector or @ref) when given. `wait.status` is ready, timeout, error (for "
            "example READ ended) or skipped (an action failed). Completed actions stay done in "
            "every case and are never repeated; a snapshot is present only when ready."
        ),
        annotations=ToolAnnotations(
            readOnlyHint=False, destructiveHint=True, idempotentHint=False, openWorldHint=True
        ),
    )
    async def browser_actions(  # ruff: ignore[too-many-arguments] - optional wait and scope
        tab_id: int,
        actions: list[BrowserAction],
        ctx: Context,
        *,
        wait_for: WaitCondition | None = None,
        timeout_ms: int = 10_000,
        scope: str | None = None,
        access_context: AccessContext = None,
    ) -> dict[str, Any]:
        if wait_for is None and scope is None:
            return await call(
                ctx, "page.actions", {"tabId": tab_id, "actions": actions}, access_context
            )
        return await call(
            ctx,
            "page.actionsThenWait",
            {
                "tabId": tab_id,
                "actions": actions,
                "waitFor": wait_for or {},
                "timeoutMs": timeout_ms,
                **_scope(scope),
            },
            access_context,
        )

    @mcp.tool(
        description=(
            "Replace all text of one contenteditable editor, such as a CodeMirror query "
            "editor, as one user edit. Requires INTERACT only and returns no page text. "
            "selector (CSS or @ref) is the editable element or a wrapper with exactly one. "
            "Focus stays in the editor. status is verified, unchanged (same DOM text as before) "
            "or inconclusive. An editor can render only visible lines or reformat text. Inspect "
            "an unverified result before saving or retrying. Use browser_type "
            "for input and textarea controls."
        ),
        annotations=ToolAnnotations(
            readOnlyHint=False,
            destructiveHint=True,
            idempotentHint=False,
            openWorldHint=True,
        ),
    )
    async def browser_replace_text(
        tab_id: int,
        selector: str,
        text: str,
        ctx: Context,
        *,
        access_context: AccessContext = None,
    ) -> dict[str, Any]:
        return await call(
            ctx,
            "page.replaceText",
            {"tabId": tab_id, "selector": selector, "text": text},
            access_context,
        )

    @mcp.tool(
        description=(
            "Navigate once with INTERACT access and wait for the destination content script. "
            "wait_until=none skips waiting. A wait timeout/error does not undo navigation: "
            "inspect the tab instead of retrying the action. This does not wait for all async UI. "
            "Use browser_snapshot(wait_for=...) or browser_wait for a specific UI condition, or "
            "pass wait_for and/or scope here: the call then also waits for the condition on the "
            "destination within timeout_ms and returns one snapshot, limited to scope (CSS "
            "selector) when given. That mode needs READ that continues after navigation: a "
            "tab_session grant or a persistent rule."
        ),
        annotations=ToolAnnotations(
            readOnlyHint=False,
            destructiveHint=False,
            idempotentHint=False,
            openWorldHint=True,
        ),
    )
    async def browser_navigate(  # ruff: ignore[too-many-arguments] - optional wait and scope
        tab_id: int,
        url: str,
        ctx: Context,
        *,
        wait_until: Literal["ready", "none"] = "ready",
        timeout_ms: int = 10_000,
        wait_for: WaitCondition | None = None,
        scope: str | None = None,
        access_context: AccessContext = None,
    ) -> dict[str, Any]:
        params = {"tabId": tab_id, "url": url, "waitUntil": wait_until, "timeoutMs": timeout_ms}
        if wait_for is None and scope is None:
            return await call(ctx, "page.navigate", params, access_context)
        if wait_until == "none":
            message = "wait_for and scope require wait_until=ready"
            raise ToolError(message)
        return await call(
            ctx,
            "page.navigateThenWait",
            {**params, "waitFor": wait_for or {}, **_scope(scope)},
            access_context,
        )

    @mcp.tool(
        description="Capture an authorized tab. SCREENSHOT access is separate from READ.",
        annotations=ToolAnnotations(
            readOnlyHint=True,
            destructiveHint=False,
            idempotentHint=True,
            openWorldHint=True,
        ),
    )
    async def browser_screenshot(
        tab_id: int,
        ctx: Context,
        format: str = "png",  # ruff: ignore[builtin-argument-shadowing] - public MCP parameter name
        quality: int = 90,
        *,
        access_context: AccessContext = None,
    ) -> Image:
        result = await call(
            ctx,
            "page.screenshot",
            {"tabId": tab_id, "format": format, "quality": quality},
            access_context,
        )
        data_url = result.get("dataUrl", "")
        if not isinstance(data_url, str) or "," not in data_url:
            message = "Firefox returned an invalid screenshot"
            raise ToolError(message)
        header, encoded = data_url.split(",", 1)
        image_format = "jpeg" if "image/jpeg" in header else "png"
        return Image(data=base64.b64decode(encoded, validate=True), format=image_format)

    @mcp.tool(
        description=(
            "Execute arbitrary JavaScript in an authorized tab. Requires the separate, high-risk "
            "SCRIPT capability and Firefox's optional userScripts permission."
        ),
        annotations=ToolAnnotations(
            readOnlyHint=False,
            destructiveHint=True,
            idempotentHint=False,
            openWorldHint=True,
        ),
    )
    async def browser_evaluate(
        tab_id: int,
        code: str,
        ctx: Context,
        world: str = "MAIN",
        *,
        access_context: AccessContext = None,
    ) -> dict[str, Any]:
        return await call(
            ctx,
            "page.script",
            {"tabId": tab_id, "code": code, "world": world},
            access_context,
        )

    @mcp.tool(
        description="Read recent audit events for the current session or access context.",
        annotations=ToolAnnotations(
            readOnlyHint=True,
            destructiveHint=False,
            idempotentHint=True,
            openWorldHint=False,
        ),
    )
    async def browser_audit(
        ctx: Context, limit: int = 100, *, access_context: AccessContext = None
    ) -> dict[str, Any]:
        return await call(ctx, "audit.list", {"limit": limit}, access_context)

    return mcp


ASGIApp = Callable[
    [
        dict[str, Any],
        Callable[[], Awaitable[dict[str, Any]]],
        Callable[[dict[str, Any]], Awaitable[None]],
    ],
    Awaitable[None],
]


class LocalOriginMiddleware:
    """Reject browser-origin requests to the local MCP endpoint."""

    def __init__(self, app: ASGIApp) -> None:
        """Initialize the middleware with its downstream app and access policy."""
        self.app = app

    async def __call__(self, scope: dict[str, Any], receive: Callable, send: Callable) -> None:
        """Authenticate an ASGI request before forwarding it downstream."""
        if scope.get("type") != "http":
            await self.app(scope, receive, send)
            return
        headers = {key.lower(): value for key, value in scope.get("headers", [])}
        if b"origin" in headers or headers.get(b"sec-fetch-site") not in {None, b"none"}:
            await self._reject(send, 403, b"Browser-origin requests are not allowed")
            return
        await self.app(scope, receive, send)

    @staticmethod
    async def _reject(send: Callable, status: int, body: bytes) -> None:
        await send(
            {
                "type": "http.response.start",
                "status": status,
                "headers": [(b"content-type", b"text/plain; charset=utf-8")],
            }
        )
        await send({"type": "http.response.body", "body": body})
