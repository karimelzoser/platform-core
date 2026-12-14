import asyncio
import json
from decimal import Decimal

import pytest
from app.config import load_gateway_config
from app.gateway import CompletionRequest, GatewayError, GatewayService
from app.providers import ChatMessage, ProviderError, ProviderResponse
from app.telemetry import InMemoryTelemetrySink
from helpers import OTHER_TENANT, TENANT, TICKET_ID, fake_model, make_env


def run(coro):  # noqa: ANN001, ANN202
    return asyncio.run(coro)


def make_service(sink: InMemoryTelemetrySink | None = None, **env_overrides: str):  # noqa: ANN202
    return GatewayService(
        load_gateway_config(make_env(**env_overrides)),
        telemetry=sink or InMemoryTelemetrySink(),
    )


def request(**overrides: object) -> CompletionRequest:
    base: dict = {
        "tenant_id": TENANT,
        "actor_id": "ai:tenant",
        "actor_type": "AI",
        "messages": (ChatMessage("user", "hello world"),),
        "max_tokens": 128,
    }
    base.update(overrides)
    return CompletionRequest(**base)


def test_completion_returns_usage_cost_and_metering_records() -> None:
    sink = InMemoryTelemetrySink()
    service = make_service(sink)
    result = run(service.complete(request(idempotency_key="call-1")))
    assert result["content"].startswith("[fake-provider]")
    assert Decimal(result["usage"]["estimated_cost"]) > 0
    assert [record["meter_key"] for record in result["usage_records"]] == [
        "ai.model.request",
        "ai.model.input_tokens",
        "ai.model.output_tokens",
    ]
    assert result["usage_records"][0]["idempotency_key"] == "call-1:request"
    assert result["usage_records"][0]["tenant_id"] == str(TENANT)
    record = sink.records[-1].to_dict()
    assert record["outcome"] == "success"
    assert record["tenant_id"] == str(TENANT)
    assert "hello" not in json.dumps(record)  # no prompt content in telemetry


def test_tool_proposal_flow_is_proposal_only() -> None:
    service = make_service()
    result = run(
        service.complete(
            request(
                capability="tool_proposals",
                allowed_tools=(("ticket.sla_policy.archive", 1),),
                messages=(
                    ChatMessage(
                        "user",
                        f'tool: {{"tool": "ticket.sla_policy.archive", '
                        f'"input": {{"slaPolicyId": "{TICKET_ID}"}}}}',
                    ),
                ),
            )
        )
    )
    proposal = result["tool_proposals"][0]
    assert proposal["execution"] == "proposal_only"
    assert proposal["requires_approval"] is True
    assert proposal["command_action"] == "tickets.sla_policy.archive"


def test_unallowed_proposal_rejected_and_telemetry_emitted_once() -> None:
    sink = InMemoryTelemetrySink()
    service = make_service(sink)
    with pytest.raises(GatewayError) as caught:
        run(
            service.complete(
                request(
                    capability="tool_proposals",
                    allowed_tools=(("customer.lookup", 1),),
                    messages=(
                        ChatMessage(
                            "user",
                            f'tool: {{"tool": "ticket.resolve", '
                            f'"input": {{"ticketId": "{TICKET_ID}"}}}}',
                        ),
                    ),
                )
            )
        )
    assert caught.value.code == "tool_proposal_not_allowed"
    assert len(sink.records) == 1
    assert sink.records[0].outcome == "error"


@pytest.mark.parametrize(
    ("overrides", "code"),
    [
        ({"tenant_id": OTHER_TENANT}, "tenant_not_allowlisted"),
        ({"risk": "HIGH"}, "high_risk_requires_approval"),
        ({"mode": "OFF"}, "operator_is_off"),
        ({"model_id": "not-configured"}, "model_not_allowlisted"),
        ({"temperature": 1.5}, "temperature_out_of_bounds"),
        ({"max_tokens": 8192}, "max_tokens_out_of_bounds"),
        ({"model_id": "fake-1", "max_tokens": 4096}, "max_tokens_exceeds_model_cap"),
        ({"model_id": "fake-1", "temperature": 0.95}, "temperature_exceeds_model_cap"),
        ({"capability": "tool_proposals"}, "no_tools_allowed"),
        (
            {"capability": "tool_proposals", "allowed_tools": (("shell.exec", 1),)},
            "unknown_tool",
        ),
        ({"actor_type": "ROBOT"}, "invalid_actor_context"),
    ],
)
def test_policy_denials(overrides: dict, code: str) -> None:
    service = make_service()
    with pytest.raises(GatewayError) as caught:
        run(service.complete(request(**overrides)))
    assert caught.value.code == code


def test_capability_allowlist_denies_tool_proposals_when_disabled() -> None:
    service = make_service(AI_GATEWAY_ALLOWED_CAPABILITIES="chat")
    with pytest.raises(GatewayError) as caught:
        run(
            service.complete(
                request(
                    capability="tool_proposals",
                    allowed_tools=(("ticket.resolve", 1),),
                )
            )
        )
    assert caught.value.code == "capability_not_allowed"


def test_budget_not_configured_blocks_paid_model_before_provider_call() -> None:
    service = make_service(AI_GATEWAY_TENANT_BUDGETS_JSON="")
    with pytest.raises(GatewayError) as caught:
        run(service.complete(request()))
    assert caught.value.code == "budget_not_configured"


def test_budget_exceeded_blocks_before_provider_call() -> None:
    budgets = json.dumps({str(TENANT): {"daily_cap": "0.000001", "monthly_cap": "50"}})
    service = make_service(AI_GATEWAY_TENANT_BUDGETS_JSON=budgets)
    with pytest.raises(GatewayError) as caught:
        run(service.complete(request()))
    assert caught.value.code == "budget_exceeded"


class ScriptedProvider:
    def __init__(self, fail_times: int) -> None:
        self.fail_times = fail_times
        self.calls = 0

    async def complete(self, provider_request):  # noqa: ANN001, ANN202
        self.calls += 1
        if self.calls <= self.fail_times:
            raise ProviderError("provider_unavailable", retryable=True, status_code=503)
        return ProviderResponse(
            content="ok", input_tokens=10, output_tokens=5, finish_reason="stop"
        )


def two_model_service(providers: dict, **env_overrides: str) -> GatewayService:
    models = [
        fake_model("m1", capabilities=["chat"], max_retries=1,
                   input_price_per_1k_tokens="0", output_price_per_1k_tokens="0"),
        fake_model("m2", capabilities=["chat"], max_retries=0,
                   input_price_per_1k_tokens="0", output_price_per_1k_tokens="0"),
    ]
    return GatewayService(
        load_gateway_config(
            make_env(AI_GATEWAY_MODELS_JSON=json.dumps(models), **env_overrides)
        ),
        providers=providers,
        telemetry=InMemoryTelemetrySink(),
        sleep=lambda seconds: asyncio.sleep(0),
    )


def test_retry_then_success_on_same_model() -> None:
    service = two_model_service({"m1": ScriptedProvider(1), "m2": ScriptedProvider(0)})
    result = run(service.complete(request()))
    assert result["model_id"] == "m1"
    assert [attempt["outcome"] for attempt in result["attempts"]] == ["error", "success"]


def test_fallback_after_retries_exhausted() -> None:
    service = two_model_service({"m1": ScriptedProvider(99), "m2": ScriptedProvider(0)})
    result = run(service.complete(request()))
    assert result["model_id"] == "m2"
    assert len(result["attempts"]) == 3


def test_circuit_breaker_skips_failing_model() -> None:
    service = two_model_service(
        {"m1": ScriptedProvider(99), "m2": ScriptedProvider(0)},
        AI_GATEWAY_CIRCUIT_BREAKER_THRESHOLD="1",
    )
    run(service.complete(request()))
    result = run(service.complete(request()))
    assert result["attempts"][0] == {
        "model_id": "m1",
        "outcome": "circuit_open",
        "error_code": "circuit_open",
    }
    assert result["model_id"] == "m2"


def test_non_retryable_error_does_not_fall_back() -> None:
    class AuthFailing:
        async def complete(self, provider_request):  # noqa: ANN001, ANN202
            raise ProviderError("provider_auth_failed", retryable=False, status_code=503)

    service = two_model_service({"m1": AuthFailing(), "m2": ScriptedProvider(0)})
    with pytest.raises(GatewayError) as caught:
        run(service.complete(request()))
    assert caught.value.code == "provider_auth_failed"


def test_route_decision_includes_model_candidates_and_tenant_gate() -> None:
    service = make_service()
    decision = service.route(
        tenant_id=TENANT, operator="returns", mode="AUTONOMOUS", risk="HIGH", language="ar"
    )
    assert decision["requires_human"] is True
    assert decision["model_candidates"] == ["fake-1"]
    with pytest.raises(GatewayError) as caught:
        service.route(
            tenant_id=OTHER_TENANT, operator="returns", mode="COPILOT", risk="LOW",
            language="en",
        )
    assert caught.value.code == "tenant_not_allowlisted"
