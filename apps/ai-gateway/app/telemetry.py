"""Structured per-call telemetry and metering-compatible usage records.

Records carry tenant/model/capability/tokens/latency/outcome/estimated cost
only. Prompt and response content are never recorded, and provider keys are
never part of a record by construction.
"""

import json
import logging
from dataclasses import dataclass
from decimal import Decimal
from typing import Protocol
from uuid import UUID

from .config import ModelConfig

logger = logging.getLogger("ai_gateway.calls")

# Meter keys are proposed here and must be registered in the usage-meter
# registry (migration) before the API persists these records; see
# docs/AI_GATEWAY.md. ai.tool.call already exists (migration 0054) and is
# recorded by the API at execution time, not by the gateway.
METER_MODEL_REQUEST = "ai.model.request"
METER_INPUT_TOKENS = "ai.model.input_tokens"
METER_OUTPUT_TOKENS = "ai.model.output_tokens"


def estimate_cost(model: ModelConfig, input_tokens: int, output_tokens: int) -> Decimal:
    cost = (
        Decimal(input_tokens) * model.input_price_per_1k_tokens
        + Decimal(output_tokens) * model.output_price_per_1k_tokens
    ) / Decimal(1000)
    return cost.quantize(Decimal("0.000001"))


@dataclass(frozen=True)
class CallRecord:
    request_id: str
    tenant_id: UUID
    actor_type: str
    operator: str | None
    capability: str
    model_id: str | None
    provider: str | None
    outcome: str  # success | error | denied
    error_code: str | None
    input_tokens: int
    output_tokens: int
    usage_source: str | None  # reported | estimated | None
    estimated_cost: Decimal | None
    currency: str | None
    latency_ms: int
    attempts: int
    tool_proposal_count: int
    correlation_id: str | None = None

    def to_dict(self) -> dict:
        return {
            "event": "ai_gateway.call",
            "request_id": self.request_id,
            "tenant_id": str(self.tenant_id),
            "actor_type": self.actor_type,
            "operator": self.operator,
            "capability": self.capability,
            "model_id": self.model_id,
            "provider": self.provider,
            "outcome": self.outcome,
            "error_code": self.error_code,
            "input_tokens": self.input_tokens,
            "output_tokens": self.output_tokens,
            "usage_source": self.usage_source,
            "estimated_cost": (
                str(self.estimated_cost) if self.estimated_cost is not None else None
            ),
            "currency": self.currency,
            "latency_ms": self.latency_ms,
            "attempts": self.attempts,
            "tool_proposal_count": self.tool_proposal_count,
            "correlation_id": self.correlation_id,
        }


class TelemetrySink(Protocol):
    def emit(self, record: CallRecord) -> None: ...


class LoggingTelemetrySink:
    """JSON structured log line per call; content-free by construction."""

    def emit(self, record: CallRecord) -> None:
        logger.info(json.dumps(record.to_dict(), sort_keys=True))


class InMemoryTelemetrySink:
    """Test sink; also useful for embedding the gateway in-process."""

    def __init__(self) -> None:
        self.records: list[CallRecord] = []

    def emit(self, record: CallRecord) -> None:
        self.records.append(record)


def usage_records(
    *,
    tenant_id: UUID,
    request_id: str,
    idempotency_key: str,
    correlation_id: str | None,
    model: ModelConfig,
    capability: str,
    input_tokens: int,
    output_tokens: int,
    estimated_cost: Decimal,
    occurred_at: str,
) -> list[dict]:
    """Metering-ledger-shaped records for the API to persist idempotently.

    Shape mirrors docs/USAGE_METERING_ANALYTICS.md: meter key/version,
    quantity/unit, tenant, source, provider, estimated cost, correlation and
    a deterministic idempotency key per consumed unit, so a replayed response
    never double-counts.
    """
    base = {
        "tenant_id": str(tenant_id),
        "meter_version": 1,
        "source_type": "ai_gateway",
        "source_id": request_id,
        "resource_type": "ai_model",
        "resource_id": model.id,
        "provider_key": model.provider,
        "correlation_id": correlation_id or request_id,
        "occurred_at": occurred_at,
        "bounded_metadata": {"model_id": model.id, "capability": capability},
    }
    return [
        {
            **base,
            "meter_key": METER_MODEL_REQUEST,
            "quantity": 1,
            "unit": "request",
            "estimated_cost": str(estimated_cost),
            "cost_currency": model.currency,
            "idempotency_key": f"{idempotency_key}:request",
        },
        {
            **base,
            "meter_key": METER_INPUT_TOKENS,
            "quantity": input_tokens,
            "unit": "token",
            "estimated_cost": None,
            "cost_currency": None,
            "idempotency_key": f"{idempotency_key}:input_tokens",
        },
        {
            **base,
            "meter_key": METER_OUTPUT_TOKENS,
            "quantity": output_tokens,
            "unit": "token",
            "estimated_cost": None,
            "cost_currency": None,
            "idempotency_key": f"{idempotency_key}:output_tokens",
        },
    ]
