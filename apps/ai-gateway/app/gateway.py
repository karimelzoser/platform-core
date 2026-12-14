"""Gateway orchestration: policy, budgets, fallback, breaker, proposals.

One authenticated completion call flows:
tenant/actor context -> allowlists + bounds -> budget reservation ->
candidate chain (retry + circuit breaker + fallback) -> tool-proposal
validation -> budget settlement -> telemetry/usage records.

The gateway proposes tools; it never executes them. Budget state is
in-process (single instance): durable cross-instance budgets belong in the
API/DB metering path, which consumes the usage records returned here.
"""

import asyncio
import json
import math
import re
import threading
import time
import uuid
from dataclasses import dataclass, field
from datetime import datetime, timezone
from decimal import Decimal
from typing import Awaitable, Callable
from uuid import UUID

from .config import BudgetCap, GatewayConfig, ModelConfig
from .providers import (
    ChatMessage,
    ProviderAdapter,
    ProviderError,
    ProviderRequest,
    build_provider,
    estimate_tokens,
)
from .telemetry import (
    CallRecord,
    LoggingTelemetrySink,
    TelemetrySink,
    estimate_cost,
    usage_records,
)
from .tools import (
    ToolProposalError,
    ToolSpec,
    provider_tool_definitions,
    resolve_tool,
    validate_proposals,
)

ACTOR_TYPES = frozenset({"USER", "AI", "AUTOMATION", "SYSTEM"})
OPERATOR_MODES = frozenset({"OFF", "COPILOT", "APPROVAL", "AUTONOMOUS"})
RISK_LEVELS = frozenset({"LOW", "MEDIUM", "HIGH", "CRITICAL"})
MESSAGE_ROLES = frozenset({"system", "user", "assistant", "tool"})
_ACTOR_ID = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,127}$")
_OPERATOR = re.compile(r"^[a-z][a-z0-9_-]{0,63}$")
_KEY = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$")


class GatewayError(Exception):
    def __init__(self, code: str, status_code: int = 400) -> None:
        super().__init__(code)
        self.code = code
        self.status_code = status_code
        self.model: ModelConfig | None = None
        self.telemetry_emitted = False


@dataclass(frozen=True)
class CompletionRequest:
    tenant_id: UUID
    actor_id: str
    actor_type: str
    messages: tuple
    capability: str = "chat"
    model_id: str | None = None
    fallback_model_ids: tuple = ()
    operator: str | None = None
    mode: str = "COPILOT"
    risk: str = "LOW"
    language: str = "en"
    max_tokens: int = 1024
    temperature: float = 0.2
    allowed_tools: tuple = ()  # tuple[tuple[tool_id, version | None], ...]
    idempotency_key: str | None = None
    correlation_id: str | None = None


@dataclass
class _Reservation:
    tenant_id: UUID
    day_key: str
    month_key: str
    amount: Decimal
    settled: bool = False


class BudgetLedger:
    """In-process per-tenant daily/monthly spend with reservation semantics.

    A call reserves its worst-case estimate before any provider spend, then
    settles to actual cost (or releases on failure), so concurrent calls
    cannot jointly overshoot a cap within this process.
    """

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._spent: dict[tuple, Decimal] = {}
        self._reserved: dict[tuple, Decimal] = {}

    def reserve(
        self, tenant_id: UUID, cap: BudgetCap, estimate: Decimal, now: datetime
    ) -> _Reservation:
        day_key = now.strftime("%Y-%m-%d")
        month_key = now.strftime("%Y-%m")
        reservation = _Reservation(tenant_id, day_key, month_key, estimate)
        if estimate <= 0:
            return reservation
        with self._lock:
            for period, key, limit in (
                ("day", day_key, cap.daily_cap),
                ("month", month_key, cap.monthly_cap),
            ):
                used = self._spent.get((tenant_id, period, key), Decimal(0)) + (
                    self._reserved.get((tenant_id, period, key), Decimal(0))
                )
                if limit <= 0:
                    raise GatewayError("budget_not_configured", 402)
                if used + estimate > limit:
                    raise GatewayError("budget_exceeded", 402)
            for period, key in (("day", day_key), ("month", month_key)):
                bucket = (tenant_id, period, key)
                self._reserved[bucket] = self._reserved.get(bucket, Decimal(0)) + estimate
        return reservation

    def settle(self, reservation: _Reservation, actual: Decimal) -> None:
        with self._lock:
            if reservation.settled:
                return
            reservation.settled = True
            for period, key in (
                ("day", reservation.day_key),
                ("month", reservation.month_key),
            ):
                bucket = (reservation.tenant_id, period, key)
                self._reserved[bucket] = (
                    self._reserved.get(bucket, Decimal(0)) - reservation.amount
                )
                self._spent[bucket] = self._spent.get(bucket, Decimal(0)) + actual

    def release(self, reservation: _Reservation) -> None:
        self.settle(reservation, Decimal(0))

    def spent(self, tenant_id: UUID, now: datetime) -> dict:
        with self._lock:
            return {
                "daily_spent": str(
                    self._spent.get(
                        (tenant_id, "day", now.strftime("%Y-%m-%d")), Decimal(0)
                    )
                ),
                "monthly_spent": str(
                    self._spent.get(
                        (tenant_id, "month", now.strftime("%Y-%m")), Decimal(0)
                    )
                ),
            }


class _CircuitBreaker:
    """Per-model breaker-lite: open after N consecutive failures, half-open
    trial after the cooldown, close on success."""

    def __init__(self, threshold: int, cooldown_seconds: float) -> None:
        self._threshold = threshold
        self._cooldown = cooldown_seconds
        self._lock = threading.Lock()
        self._failures: dict[str, int] = {}
        self._opened_until: dict[str, float] = {}
        self._trial_in_flight: set[str] = set()

    def allow(self, model_id: str, now: float) -> bool:
        with self._lock:
            opened_until = self._opened_until.get(model_id, 0.0)
            if opened_until <= now:
                if opened_until and model_id in self._trial_in_flight:
                    return False
                if opened_until:
                    self._trial_in_flight.add(model_id)
                return True
            return False

    def release_trial(self, model_id: str) -> None:
        with self._lock:
            self._trial_in_flight.discard(model_id)

    def record_success(self, model_id: str) -> None:
        with self._lock:
            self._failures.pop(model_id, None)
            self._opened_until.pop(model_id, None)
            self._trial_in_flight.discard(model_id)

    def record_failure(self, model_id: str, now: float) -> None:
        with self._lock:
            self._trial_in_flight.discard(model_id)
            failures = self._failures.get(model_id, 0) + 1
            self._failures[model_id] = failures
            if failures >= self._threshold:
                self._opened_until[model_id] = now + self._cooldown


@dataclass
class _Attempt:
    model_id: str
    outcome: str
    error_code: str | None = None

    def to_dict(self) -> dict:
        return {
            "model_id": self.model_id,
            "outcome": self.outcome,
            "error_code": self.error_code,
        }


@dataclass
class GatewayService:
    config: GatewayConfig
    providers: dict = field(default_factory=dict)  # model_id -> ProviderAdapter
    telemetry: TelemetrySink = field(default_factory=LoggingTelemetrySink)
    clock: Callable[[], float] = time.time
    sleep: Callable[[float], Awaitable[None]] = asyncio.sleep
    budget: BudgetLedger = field(default_factory=BudgetLedger)

    def __post_init__(self) -> None:
        for model in self.config.models:
            self.providers.setdefault(model.id, build_provider(model))
        self._breaker = _CircuitBreaker(
            self.config.circuit_breaker_threshold,
            self.config.circuit_breaker_cooldown_seconds,
        )

    # -- routing ---------------------------------------------------------

    def route(
        self,
        *,
        tenant_id: UUID,
        operator: str,
        mode: str,
        risk: str,
        language: str,
    ) -> dict:
        if not self.config.tenant_allowed(tenant_id):
            raise GatewayError("tenant_not_allowlisted", 403)
        if mode == "OFF":
            raise GatewayError("operator_is_off", 409)
        candidates = [
            model.id for model in self.config.models if "chat" in model.capabilities
        ]
        if risk in {"HIGH", "CRITICAL"}:
            return {
                "tier": 4,
                "requires_human": True,
                "reason": "high_risk_requires_approval",
                "model_candidates": candidates,
            }
        return {
            "tier": 2,
            "requires_human": False,
            "reason": "economical_general_model",
            "model_candidates": candidates,
        }

    def list_models(self) -> list[dict]:
        return [
            {
                "id": model.id,
                "provider": model.provider,
                "capabilities": sorted(model.capabilities),
                "max_tokens_cap": model.max_tokens_cap,
                "temperature_cap": model.temperature_cap,
                "currency": model.currency,
            }
            for model in self.config.models
        ]

    # -- completion ------------------------------------------------------

    async def complete(self, request: CompletionRequest) -> dict:
        request_id = str(uuid.uuid4())
        started = self.clock()
        attempts: list[_Attempt] = []
        try:
            return await self._complete(request, request_id, started, attempts)
        except GatewayError as error:
            if error.telemetry_emitted:
                raise
            self._emit(
                request,
                request_id,
                started,
                outcome="denied" if error.status_code < 500 else "error",
                error_code=error.code,
                attempts=attempts,
                model=error.model,
            )
            raise

    async def _complete(
        self,
        request: CompletionRequest,
        request_id: str,
        started: float,
        attempts: list[_Attempt],
    ) -> dict:
        config = self.config
        self._validate_context(request)
        allowed_tools = self._resolve_allowed_tools(request)
        candidates = self._resolve_candidates(request)
        budget_cap = config.budget_for(request.tenant_id)
        for model in candidates:
            if model.currency != budget_cap.currency:
                raise GatewayError("budget_currency_mismatch", 422)

        tool_definitions = provider_tool_definitions(allowed_tools)
        estimated_input = self._estimate_input_tokens(request, tool_definitions)
        worst_case = max(
            estimate_cost(model, estimated_input, request.max_tokens)
            for model in candidates
        )
        now = datetime.fromtimestamp(self.clock(), tz=timezone.utc)
        reservation = self.budget.reserve(
            request.tenant_id, budget_cap, worst_case, now
        )

        last_error: ProviderError | None = None
        try:
            for model in candidates:
                if not self._breaker.allow(model.id, self.clock()):
                    attempts.append(_Attempt(model.id, "circuit_open", "circuit_open"))
                    continue
                response, error = await self._call_with_retries(
                    model, request, tool_definitions, attempts
                )
                if error is not None:
                    last_error = error
                    if not error.retryable:
                        failure = GatewayError(error.code, error.status_code)
                        failure.model = model
                        raise failure
                    continue
                assert response is not None
                return self._success(
                    request,
                    request_id,
                    started,
                    attempts,
                    model,
                    response,
                    allowed_tools,
                    estimated_input,
                    reservation,
                )
        except GatewayError:
            # _success settles before raising proposal errors; releasing an
            # already-settled reservation is a no-op.
            self.budget.release(reservation)
            raise
        self.budget.release(reservation)
        if last_error is not None:
            failure = GatewayError(last_error.code, last_error.status_code)
            failure.model = candidates[-1]
            raise failure
        raise GatewayError("provider_unavailable", 503)

    async def _call_with_retries(
        self,
        model: ModelConfig,
        request: CompletionRequest,
        tool_definitions: list[dict],
        attempts: list[_Attempt],
    ) -> tuple[object | None, ProviderError | None]:
        provider: ProviderAdapter = self.providers[model.id]
        provider_request = ProviderRequest(
            model=model,
            messages=request.messages,
            max_tokens=request.max_tokens,
            temperature=request.temperature,
            tools=tuple(tool_definitions),
        )
        for attempt_index in range(model.max_retries + 1):
            try:
                response = await asyncio.wait_for(
                    provider.complete(provider_request),
                    timeout=model.timeout_seconds + 5,
                )
            except asyncio.TimeoutError:
                error = ProviderError("provider_timeout", retryable=True, status_code=504)
            except ProviderError as caught:
                error = caught
            else:
                attempts.append(_Attempt(model.id, "success"))
                self._breaker.record_success(model.id)
                return response, None
            attempts.append(_Attempt(model.id, "error", error.code))
            if not error.retryable:
                # Config/auth/request errors do not trip the breaker and do
                # not fall back: they would fail identically everywhere and
                # masking them hides misconfiguration.
                self._breaker.release_trial(model.id)
                return None, error
            if attempt_index < model.max_retries:
                await self.sleep(min(0.1 * (2**attempt_index), 2.0))
        self._breaker.record_failure(model.id, self.clock())
        return None, error

    def _success(
        self,
        request: CompletionRequest,
        request_id: str,
        started: float,
        attempts: list[_Attempt],
        model: ModelConfig,
        response: object,
        allowed_tools: list[ToolSpec],
        estimated_input: int,
        reservation: _Reservation,
    ) -> dict:
        input_tokens = response.input_tokens  # type: ignore[attr-defined]
        output_tokens = response.output_tokens  # type: ignore[attr-defined]
        usage_source = "reported"
        if input_tokens is None or output_tokens is None:
            usage_source = "estimated"
            input_tokens = estimated_input if input_tokens is None else input_tokens
            if output_tokens is None:
                output_tokens = estimate_tokens(response.content or "")  # type: ignore[attr-defined]
        cost = estimate_cost(model, input_tokens, output_tokens)
        # Provider spend happened even if the proposal payload is invalid.
        self.budget.settle(reservation, cost)
        try:
            proposals = validate_proposals(
                [(call.name, call.arguments) for call in response.tool_calls],  # type: ignore[attr-defined]
                allowed_tools,
            )
        except ToolProposalError as error:
            self._emit(
                request,
                request_id,
                started,
                outcome="error",
                error_code=error.code,
                attempts=attempts,
                model=model,
                input_tokens=input_tokens,
                output_tokens=output_tokens,
                usage_source=usage_source,
                cost=cost,
            )
            failure = GatewayError(error.code, 502)
            failure.model = model
            failure.telemetry_emitted = True
            raise failure from None
        if response.content is None and not proposals:  # type: ignore[attr-defined]
            self._emit(
                request,
                request_id,
                started,
                outcome="error",
                error_code="provider_response_invalid",
                attempts=attempts,
                model=model,
                input_tokens=input_tokens,
                output_tokens=output_tokens,
                usage_source=usage_source,
                cost=cost,
            )
            failure = GatewayError("provider_response_invalid", 502)
            failure.model = model
            failure.telemetry_emitted = True
            raise failure

        idempotency_key = request.idempotency_key or request_id
        occurred_at = datetime.fromtimestamp(self.clock(), tz=timezone.utc).isoformat()
        self._emit(
            request,
            request_id,
            started,
            outcome="success",
            error_code=None,
            attempts=attempts,
            model=model,
            input_tokens=input_tokens,
            output_tokens=output_tokens,
            usage_source=usage_source,
            cost=cost,
            tool_proposal_count=len(proposals),
        )
        return {
            "id": request_id,
            "tenant_id": str(request.tenant_id),
            "model_id": model.id,
            "provider": model.provider,
            "capability": request.capability,
            "content": response.content,  # type: ignore[attr-defined]
            "tool_proposals": [proposal.to_dict() for proposal in proposals],
            "finish_reason": response.finish_reason,  # type: ignore[attr-defined]
            # Null when the provider reports none; operator runtime treats
            # missing confidence as below its floor (no autonomous action).
            "confidence": getattr(response, "confidence", None),
            "usage": {
                "input_tokens": input_tokens,
                "output_tokens": output_tokens,
                "total_tokens": input_tokens + output_tokens,
                "usage_source": usage_source,
                "estimated_cost": str(cost),
                "currency": model.currency,
            },
            "usage_records": usage_records(
                tenant_id=request.tenant_id,
                request_id=request_id,
                idempotency_key=idempotency_key,
                correlation_id=request.correlation_id,
                model=model,
                capability=request.capability,
                input_tokens=input_tokens,
                output_tokens=output_tokens,
                estimated_cost=cost,
                occurred_at=occurred_at,
            ),
            "attempts": [attempt.to_dict() for attempt in attempts],
            "latency_ms": self._latency_ms(started),
        }

    # -- validation helpers ----------------------------------------------

    def _validate_context(self, request: CompletionRequest) -> None:
        config = self.config
        if not config.tenant_allowed(request.tenant_id):
            raise GatewayError("tenant_not_allowlisted", 403)
        if not _ACTOR_ID.match(request.actor_id or ""):
            raise GatewayError("invalid_actor_context", 422)
        if request.actor_type not in ACTOR_TYPES:
            raise GatewayError("invalid_actor_context", 422)
        if request.operator is not None and not _OPERATOR.match(request.operator):
            raise GatewayError("invalid_operator", 422)
        if request.mode not in OPERATOR_MODES:
            raise GatewayError("invalid_mode", 422)
        if request.mode == "OFF":
            raise GatewayError("operator_is_off", 409)
        if request.risk not in RISK_LEVELS:
            raise GatewayError("invalid_risk", 422)
        if request.risk in {"HIGH", "CRITICAL"}:
            # Tier-4 routing: a human decides; no provider spend.
            raise GatewayError("high_risk_requires_approval", 409)
        if request.language not in {"en", "ar"}:
            raise GatewayError("invalid_language", 422)
        if request.capability not in config.allowed_capabilities:
            raise GatewayError("capability_not_allowed", 403)
        if not request.messages:
            raise GatewayError("messages_required", 422)
        total_chars = 0
        for message in request.messages:
            if not isinstance(message, ChatMessage) or message.role not in MESSAGE_ROLES:
                raise GatewayError("invalid_message_role", 422)
            if not isinstance(message.content, str) or not message.content:
                raise GatewayError("invalid_message_content", 422)
            total_chars += len(message.content)
        if total_chars > config.max_input_chars:
            raise GatewayError("input_too_large", 413)
        if (
            isinstance(request.max_tokens, bool)
            or not isinstance(request.max_tokens, int)
            or not 1 <= request.max_tokens <= config.max_tokens_ceiling
        ):
            raise GatewayError("max_tokens_out_of_bounds", 422)
        if not 0.0 <= request.temperature <= config.temperature_ceiling:
            raise GatewayError("temperature_out_of_bounds", 422)
        for key in (request.idempotency_key, request.correlation_id):
            if key is not None and not _KEY.match(key):
                raise GatewayError("invalid_correlation_key", 422)

    def _resolve_allowed_tools(self, request: CompletionRequest) -> list[ToolSpec]:
        if request.allowed_tools and request.capability != "tool_proposals":
            raise GatewayError("tool_proposals_capability_required", 422)
        if request.capability == "tool_proposals" and not request.allowed_tools:
            raise GatewayError("no_tools_allowed", 422)
        resolved: list[ToolSpec] = []
        seen: set[tuple[str, int]] = set()
        for tool_id, version in request.allowed_tools:
            try:
                spec = resolve_tool(tool_id, version)
            except ToolProposalError as error:
                raise GatewayError(error.code, 422) from None
            if (spec.id, spec.version) not in seen:
                seen.add((spec.id, spec.version))
                resolved.append(spec)
        return resolved

    def _resolve_candidates(self, request: CompletionRequest) -> list[ModelConfig]:
        config = self.config
        ordered_ids: list[str] = []
        if request.model_id:
            ordered_ids.append(request.model_id)
        ordered_ids.extend(request.fallback_model_ids)
        candidates: list[ModelConfig] = []
        if ordered_ids:
            for model_id in ordered_ids:
                model = config.model_by_id(model_id)
                if model is None:
                    raise GatewayError("model_not_allowlisted", 422)
                if request.capability not in model.capabilities:
                    raise GatewayError("model_capability_not_supported", 422)
                if model not in candidates:
                    candidates.append(model)
            primary = candidates[0]
            if request.max_tokens > primary.max_tokens_cap:
                raise GatewayError("max_tokens_exceeds_model_cap", 422)
            if request.temperature > primary.temperature_cap:
                raise GatewayError("temperature_exceeds_model_cap", 422)
            candidates = [
                model
                for model in candidates
                if request.max_tokens <= model.max_tokens_cap
                and request.temperature <= model.temperature_cap
            ]
        else:
            candidates = [
                model
                for model in config.models
                if request.capability in model.capabilities
                and request.max_tokens <= model.max_tokens_cap
                and request.temperature <= model.temperature_cap
            ]
        if not candidates:
            raise GatewayError("provider_not_configured", 503)
        return candidates

    @staticmethod
    def _estimate_input_tokens(
        request: CompletionRequest, tool_definitions: list[dict]
    ) -> int:
        chars = sum(len(message.content) for message in request.messages)
        chars += len(json.dumps(tool_definitions)) if tool_definitions else 0
        return max(1, math.ceil(chars / 4)) + 4 * len(request.messages)

    def _latency_ms(self, started: float) -> int:
        return max(0, int((self.clock() - started) * 1000))

    def _emit(
        self,
        request: CompletionRequest,
        request_id: str,
        started: float,
        *,
        outcome: str,
        error_code: str | None,
        attempts: list[_Attempt],
        model: ModelConfig | None = None,
        input_tokens: int = 0,
        output_tokens: int = 0,
        usage_source: str | None = None,
        cost: Decimal | None = None,
        tool_proposal_count: int = 0,
    ) -> None:
        self.telemetry.emit(
            CallRecord(
                request_id=request_id,
                tenant_id=request.tenant_id,
                actor_type=request.actor_type,
                operator=request.operator,
                capability=request.capability,
                model_id=model.id if model else request.model_id,
                provider=model.provider if model else None,
                outcome=outcome,
                error_code=error_code,
                input_tokens=input_tokens,
                output_tokens=output_tokens,
                usage_source=usage_source,
                estimated_cost=cost,
                currency=model.currency if model else None,
                latency_ms=self._latency_ms(started),
                attempts=len(attempts),
                tool_proposal_count=tool_proposal_count,
                correlation_id=request.correlation_id,
            )
        )
