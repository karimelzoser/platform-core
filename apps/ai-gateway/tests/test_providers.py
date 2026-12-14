import asyncio
import json

import pytest
from app.config import load_gateway_config
from app.providers import (
    ChatMessage,
    FakeProvider,
    OpenAICompatibleProvider,
    ProviderError,
    ProviderRequest,
)
from helpers import TICKET_ID, make_env


def run(coro):  # noqa: ANN001, ANN202
    return asyncio.run(coro)


def real_model_config():  # noqa: ANN202
    model = {
        "id": "real-1",
        "provider": "openai_compatible",
        "provider_model": "gpt-x",
        "capabilities": ["chat", "tool_proposals"],
        "base_url": "https://api.example.com/v1",
        "api_key_secret_ref": "env:TEST_PROVIDER_KEY",
        "input_price_per_1k_tokens": "1",
        "output_price_per_1k_tokens": "2",
    }
    return load_gateway_config(make_env(AI_GATEWAY_MODELS_JSON=json.dumps([model]))).models[0]


def request_for(model) -> ProviderRequest:  # noqa: ANN001
    return ProviderRequest(
        model=model,
        messages=(ChatMessage("user", "hello"),),
        max_tokens=64,
        temperature=0.2,
    )


def test_fake_provider_is_deterministic_and_labelled() -> None:
    config = load_gateway_config(make_env())
    provider = FakeProvider()
    first = run(provider.complete(request_for(config.models[0])))
    second = run(provider.complete(request_for(config.models[0])))
    assert first == second
    assert first.content is not None and first.content.startswith("[fake-provider]")


def test_fake_provider_tool_directive() -> None:
    config = load_gateway_config(make_env())
    request = ProviderRequest(
        model=config.models[0],
        messages=(
            ChatMessage(
                "user",
                f'tool: {{"tool": "ticket.resolve", "input": {{"ticketId": "{TICKET_ID}"}}}}',
            ),
        ),
        max_tokens=64,
        temperature=0.2,
    )
    response = run(FakeProvider().complete(request))
    assert response.tool_calls[0].name == "ticket__resolve"
    assert response.tool_calls[0].arguments == {"ticketId": TICKET_ID}


def test_openai_compatible_adapter_parses_tool_calls_and_usage(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("TEST_PROVIDER_KEY", "sk-test-not-real")
    model = real_model_config()
    seen: dict = {}

    def opener(url: str, headers: dict, body: bytes, timeout: float) -> tuple[int, bytes]:
        seen.update(url=url, headers=headers, body=json.loads(body))
        payload = {
            "id": "chatcmpl-1",
            "choices": [
                {
                    "message": {
                        "content": None,
                        "tool_calls": [
                            {
                                "function": {
                                    "name": "ticket__resolve",
                                    "arguments": json.dumps({"ticketId": TICKET_ID}),
                                }
                            }
                        ],
                    },
                    "finish_reason": "tool_calls",
                }
            ],
            "usage": {"prompt_tokens": 11, "completion_tokens": 7},
        }
        return 200, json.dumps(payload).encode()

    response = run(OpenAICompatibleProvider(model, opener=opener).complete(request_for(model)))
    assert seen["url"] == "https://api.example.com/v1/chat/completions"
    assert seen["headers"]["Authorization"] == "Bearer sk-test-not-real"
    assert seen["body"]["model"] == "gpt-x"
    assert response.tool_calls[0].arguments == {"ticketId": TICKET_ID}
    assert (response.input_tokens, response.output_tokens) == (11, 7)


def test_openai_compatible_adapter_missing_key_fails_closed(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.delenv("TEST_PROVIDER_KEY", raising=False)
    model = real_model_config()
    with pytest.raises(ProviderError) as caught:
        run(OpenAICompatibleProvider(model, opener=lambda *args: (200, b"{}")).complete(request_for(model)))
    assert caught.value.code == "provider_not_configured"
    assert not caught.value.retryable


@pytest.mark.parametrize(
    ("status", "code", "retryable"),
    [
        (429, "provider_rate_limited", True),
        (500, "provider_unavailable", True),
        (401, "provider_auth_failed", False),
        (400, "provider_rejected_request", False),
    ],
)
def test_openai_compatible_adapter_status_mapping_never_echoes_body(
    monkeypatch: pytest.MonkeyPatch, status: int, code: str, retryable: bool
) -> None:
    monkeypatch.setenv("TEST_PROVIDER_KEY", "sk-test-not-real")
    model = real_model_config()

    def opener(url: str, headers: dict, body: bytes, timeout: float) -> tuple[int, bytes]:
        return status, b'{"error": "prompt echo and secret"}'

    with pytest.raises(ProviderError) as caught:
        run(OpenAICompatibleProvider(model, opener=opener).complete(request_for(model)))
    assert caught.value.code == code
    assert caught.value.retryable is retryable
    assert "secret" not in str(caught.value)


def test_openai_compatible_adapter_timeout_is_retryable(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("TEST_PROVIDER_KEY", "sk-test-not-real")
    model = real_model_config()

    def opener(url: str, headers: dict, body: bytes, timeout: float) -> tuple[int, bytes]:
        raise TimeoutError

    with pytest.raises(ProviderError) as caught:
        run(OpenAICompatibleProvider(model, opener=opener).complete(request_for(model)))
    assert caught.value.code == "provider_timeout"
    assert caught.value.retryable
