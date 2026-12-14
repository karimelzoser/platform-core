"""Provider adapters: OpenAI-compatible HTTP and a labelled fake for tests.

Adapters translate one bounded chat request; they never execute tools or
provider actions beyond the model call itself. Provider keys are read from
the environment at call time, sent only to the configured base URL, and never
logged or embedded in errors. Provider response bodies are never echoed into
errors (they can contain prompt content).
"""

import asyncio
import json
import math
import os
import socket
import urllib.error
import urllib.request
from dataclasses import dataclass
from typing import Callable, Protocol

from .config import ModelConfig

MAX_PROVIDER_RESPONSE_BYTES = 2_000_000


class ProviderError(Exception):
    def __init__(self, code: str, *, retryable: bool, status_code: int = 502) -> None:
        super().__init__(code)
        self.code = code
        self.retryable = retryable
        self.status_code = status_code


@dataclass(frozen=True)
class ChatMessage:
    role: str  # system | user | assistant | tool
    content: str


@dataclass(frozen=True)
class ProviderRequest:
    model: ModelConfig
    messages: tuple
    max_tokens: int
    temperature: float
    tools: tuple = ()  # OpenAI-compatible tool definitions, may be empty


@dataclass(frozen=True)
class ProviderToolCall:
    name: str
    arguments: object  # parsed JSON object when possible, else raw value


@dataclass(frozen=True)
class ProviderResponse:
    content: str | None
    tool_calls: tuple = ()
    input_tokens: int | None = None
    output_tokens: int | None = None
    finish_reason: str | None = None
    provider_request_id: str | None = None
    # Provider-reported confidence 0..1; None when the provider gives none.
    # Callers must treat None as below threshold, never as confident.
    confidence: float | None = None


class ProviderAdapter(Protocol):
    async def complete(self, request: ProviderRequest) -> ProviderResponse: ...


def estimate_tokens(text: str) -> int:
    return max(1, math.ceil(len(text) / 4))


class FakeProvider:
    """Deterministic, labelled fake for development/tests. Never production.

    Behaviour: echoes the last user message prefixed ``[fake-provider]``. If
    the last user message starts with ``tool:`` followed by JSON
    ``{"tool": "<tool id>", "input": {...}}`` it emits that tool call, so the
    proposal protocol is testable end to end without a real provider. The
    proposal still passes gateway validation and remains proposal-only.
    """

    async def complete(self, request: ProviderRequest) -> ProviderResponse:
        last_user = ""
        for message in reversed(request.messages):
            if message.role == "user":
                last_user = message.content
                break
        input_tokens = sum(estimate_tokens(message.content) for message in request.messages)
        if last_user.startswith("tool:"):
            try:
                directive = json.loads(last_user[len("tool:") :].strip())
                name = str(directive["tool"]).replace(".", "__")
                arguments = directive.get("input", {})
            except (ValueError, KeyError, TypeError, AttributeError):
                raise ProviderError("fake_directive_invalid", retryable=False) from None
            return ProviderResponse(
                content=None,
                tool_calls=(ProviderToolCall(name=name, arguments=arguments),),
                input_tokens=input_tokens,
                output_tokens=1,
                finish_reason="tool_calls",
                provider_request_id="fake-request",
                confidence=0.9,
            )
        content = f"[fake-provider] {last_user[:500]}"
        return ProviderResponse(
            content=content,
            input_tokens=input_tokens,
            output_tokens=estimate_tokens(content),
            finish_reason="stop",
            provider_request_id="fake-request",
            confidence=0.9,
        )


# Sync opener seam for tests: (url, headers, body, timeout) -> (status, body).
Opener = Callable[[str, dict, bytes, float], "tuple[int, bytes]"]


class _NoRedirectHandler(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):  # noqa: ANN001
        # Never follow a redirect with the Authorization header attached.
        return None


def _urllib_opener(url: str, headers: dict, body: bytes, timeout: float) -> tuple[int, bytes]:
    request = urllib.request.Request(url, data=body, headers=headers, method="POST")
    opener = urllib.request.build_opener(_NoRedirectHandler)
    try:
        with opener.open(request, timeout=timeout) as response:
            return response.status, response.read(MAX_PROVIDER_RESPONSE_BYTES + 1)
    except urllib.error.HTTPError as error:
        return error.code, error.read(MAX_PROVIDER_RESPONSE_BYTES + 1)


class OpenAICompatibleProvider:
    """Chat-completions adapter for any OpenAI-compatible endpoint."""

    def __init__(self, model: ModelConfig, opener: Opener | None = None) -> None:
        self._model = model
        self._opener = opener or _urllib_opener

    async def complete(self, request: ProviderRequest) -> ProviderResponse:
        model = self._model
        api_key = os.environ.get(model.api_key_env or "", "").strip()
        if not api_key:
            raise ProviderError(
                "provider_not_configured", retryable=False, status_code=503
            )
        payload: dict = {
            "model": model.provider_model,
            "messages": [
                {"role": message.role, "content": message.content}
                for message in request.messages
            ],
            "max_tokens": request.max_tokens,
            "temperature": request.temperature,
        }
        if request.tools:
            payload["tools"] = list(request.tools)
            payload["tool_choice"] = "auto"
        body = json.dumps(payload).encode("utf-8")
        headers = {
            "Authorization": f"Bearer {api_key}",
            "Content-Type": "application/json",
        }
        url = f"{model.base_url}/chat/completions"
        try:
            status, raw = await asyncio.to_thread(
                self._opener, url, headers, body, model.timeout_seconds
            )
        except (TimeoutError, socket.timeout):
            raise ProviderError(
                "provider_timeout", retryable=True, status_code=504
            ) from None
        except (urllib.error.URLError, OSError):
            raise ProviderError(
                "provider_unavailable", retryable=True, status_code=503
            ) from None
        if len(raw) > MAX_PROVIDER_RESPONSE_BYTES:
            raise ProviderError("provider_response_too_large", retryable=False)
        if status != 200:
            raise _error_for_status(status)
        return _parse_completion(raw)


def _error_for_status(status: int) -> ProviderError:
    if status == 429:
        return ProviderError("provider_rate_limited", retryable=True, status_code=503)
    if status >= 500:
        return ProviderError("provider_unavailable", retryable=True, status_code=503)
    if status in {401, 403}:
        return ProviderError("provider_auth_failed", retryable=False, status_code=503)
    return ProviderError("provider_rejected_request", retryable=False, status_code=502)


def _parse_completion(raw: bytes) -> ProviderResponse:
    try:
        data = json.loads(raw.decode("utf-8"))
        choice = data["choices"][0]
        message = choice["message"]
    except (ValueError, KeyError, IndexError, TypeError, UnicodeDecodeError):
        raise ProviderError("provider_response_invalid", retryable=False) from None
    content = message.get("content")
    if content is not None and not isinstance(content, str):
        raise ProviderError("provider_response_invalid", retryable=False)
    tool_calls = []
    for call in message.get("tool_calls") or []:
        try:
            function = call["function"]
            name = function["name"]
            arguments = function.get("arguments", "{}")
        except (KeyError, TypeError):
            raise ProviderError("provider_response_invalid", retryable=False) from None
        if not isinstance(name, str):
            raise ProviderError("provider_response_invalid", retryable=False)
        if isinstance(arguments, str):
            try:
                arguments = json.loads(arguments) if arguments.strip() else {}
            except ValueError:
                # Keep the raw value; proposal validation rejects non-objects.
                pass
        tool_calls.append(ProviderToolCall(name=name, arguments=arguments))
    usage = data.get("usage") or {}
    input_tokens = usage.get("prompt_tokens")
    output_tokens = usage.get("completion_tokens")
    for value in (input_tokens, output_tokens):
        if value is not None and (isinstance(value, bool) or not isinstance(value, int) or value < 0):
            raise ProviderError("provider_response_invalid", retryable=False)
    return ProviderResponse(
        content=content,
        tool_calls=tuple(tool_calls),
        input_tokens=input_tokens,
        output_tokens=output_tokens,
        finish_reason=choice.get("finish_reason"),
        provider_request_id=data.get("id") if isinstance(data.get("id"), str) else None,
    )


def build_provider(model: ModelConfig) -> ProviderAdapter:
    if model.is_fake:
        return FakeProvider()
    return OpenAICompatibleProvider(model)
