"""AI gateway: model routing never executes arbitrary SQL, HTTP, or shell.

Service-to-service authentication is fail-closed:
- ``AI_GATEWAY_SERVICE_TOKEN`` set: every non-health request must present it
  as ``Authorization: Bearer <token>`` (constant-time comparison).
- ``APP_ENV=production`` without a token: the process refuses to start.
- No token outside production: requests are rejected unless the explicit
  development opt-out ``AI_GATEWAY_ALLOW_UNAUTHENTICATED_DEV=true`` is set.
  The opt-out is ignored in production.

Tenant/actor context in request bodies is only meaningful from that
authenticated internal caller (the API); the gateway additionally enforces
server-side tenant/model/capability allowlists and per-tenant budget caps
(see app/config.py, app/gateway.py, docs/AI_GATEWAY.md). Tool proposals are
returned for the API to execute through AiToolsService/CommandExecutor; the
gateway never executes tools or provider actions.
"""

import hmac
import os
from enum import Enum
from uuid import UUID

from fastapi import Depends, FastAPI, Header, HTTPException
from pydantic import BaseModel, ConfigDict, Field

from .config import GatewayConfig, load_gateway_config
from .gateway import CompletionRequest, GatewayError, GatewayService
from .providers import ChatMessage

MINIMUM_TOKEN_LENGTH = 16


def validate_gateway_configuration() -> None:
    """Refuse to boot in an unauthenticated or ambiguous configuration."""
    load_gateway_config()


class Risk(str, Enum):
    LOW = "LOW"
    MEDIUM = "MEDIUM"
    HIGH = "HIGH"
    CRITICAL = "CRITICAL"


class OperatorMode(str, Enum):
    OFF = "OFF"
    COPILOT = "COPILOT"
    APPROVAL = "APPROVAL"
    AUTONOMOUS = "AUTONOMOUS"


class ActorType(str, Enum):
    USER = "USER"
    AI = "AI"
    AUTOMATION = "AUTOMATION"
    SYSTEM = "SYSTEM"


class Capability(str, Enum):
    CHAT = "chat"
    TOOL_PROPOSALS = "tool_proposals"


class StrictModel(BaseModel):
    model_config = ConfigDict(extra="forbid")


class RouteRequest(StrictModel):
    tenant_id: UUID
    operator: str = Field(pattern=r"^[a-z][a-z0-9_-]{0,63}$")
    mode: OperatorMode
    risk: Risk
    language: str = Field(pattern="^(en|ar)$")
    actor_id: str | None = Field(default=None, max_length=128)
    actor_type: ActorType | None = None


class RouteDecision(StrictModel):
    tier: int
    requires_human: bool
    reason: str
    model_candidates: list[str] = []


class MessageIn(StrictModel):
    role: str = Field(pattern="^(system|user|assistant|tool)$")
    content: str = Field(min_length=1, max_length=100000)


class AllowedToolIn(StrictModel):
    tool_id: str = Field(pattern=r"^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$")
    version: int | None = Field(default=None, ge=1, le=1000)


class CompletionRequestIn(StrictModel):
    tenant_id: UUID
    actor_id: str = Field(min_length=1, max_length=128)
    actor_type: ActorType
    messages: list[MessageIn] = Field(min_length=1, max_length=64)
    capability: Capability = Capability.CHAT
    model_id: str | None = Field(default=None, max_length=128)
    fallback_model_ids: list[str] = Field(default_factory=list, max_length=8)
    operator: str | None = Field(default=None, pattern=r"^[a-z][a-z0-9_-]{0,63}$")
    mode: OperatorMode = OperatorMode.COPILOT
    risk: Risk = Risk.LOW
    language: str = Field(default="en", pattern="^(en|ar)$")
    max_tokens: int = Field(default=1024, ge=1, le=32768)
    temperature: float = Field(default=0.2, ge=0.0, le=2.0)
    allowed_tools: list[AllowedToolIn] = Field(default_factory=list, max_length=32)
    idempotency_key: str | None = Field(default=None, max_length=128)
    correlation_id: str | None = Field(default=None, max_length=128)


def create_app(
    config: GatewayConfig | None = None,
    service: GatewayService | None = None,
) -> FastAPI:
    resolved_config = config or (service.config if service else load_gateway_config())
    resolved_service = service or GatewayService(resolved_config)
    is_production = resolved_config.is_production
    application = FastAPI(
        title="Platform AI Gateway",
        version="0.2.0",
        docs_url=None if is_production else "/docs",
        redoc_url=None if is_production else "/redoc",
        openapi_url=None if is_production else "/openapi.json",
    )
    application.state.config = resolved_config
    application.state.service = resolved_service

    async def require_service_token(
        authorization: str | None = Header(default=None),
    ) -> None:
        # The module app re-reads auth env per request so a token removed
        # after boot fails closed; injected configs use their own values.
        if config is None and service is None:
            token = os.environ.get("AI_GATEWAY_SERVICE_TOKEN", "").strip()
            opt_out = (
                os.environ.get("APP_ENV", "").strip().lower()
                in {"development", "test"}
                and os.environ.get("AI_GATEWAY_ALLOW_UNAUTHENTICATED_DEV", "")
                .strip()
                .lower()
                == "true"
            )
        else:
            token = resolved_config.service_token
            opt_out = resolved_config.unauthenticated_dev_opt_out
        if token:
            scheme, _, presented = (authorization or "").partition(" ")
            if scheme.lower() != "bearer" or not hmac.compare_digest(presented, token):
                raise HTTPException(status_code=401, detail="invalid_service_token")
            return
        if opt_out:
            return
        raise HTTPException(status_code=503, detail="gateway_auth_not_configured")

    @application.get("/health")
    async def health() -> dict[str, str]:
        return {"status": "ok", "service": "ai-gateway"}

    @application.post(
        "/v1/routes",
        response_model=RouteDecision,
        dependencies=[Depends(require_service_token)],
    )
    async def route(request: RouteRequest) -> RouteDecision:
        try:
            decision = resolved_service.route(
                tenant_id=request.tenant_id,
                operator=request.operator,
                mode=request.mode.value,
                risk=request.risk.value,
                language=request.language,
            )
        except GatewayError as error:
            raise HTTPException(
                status_code=error.status_code, detail=error.code
            ) from None
        return RouteDecision(**decision)

    @application.get(
        "/v1/models",
        dependencies=[Depends(require_service_token)],
    )
    async def models() -> dict:
        return {"models": resolved_service.list_models()}

    @application.post(
        "/v1/completions",
        dependencies=[Depends(require_service_token)],
    )
    async def completions(request: CompletionRequestIn) -> dict:
        try:
            return await resolved_service.complete(
                CompletionRequest(
                    tenant_id=request.tenant_id,
                    actor_id=request.actor_id,
                    actor_type=request.actor_type.value,
                    messages=tuple(
                        ChatMessage(role=message.role, content=message.content)
                        for message in request.messages
                    ),
                    capability=request.capability.value,
                    model_id=request.model_id,
                    fallback_model_ids=tuple(request.fallback_model_ids),
                    operator=request.operator,
                    mode=request.mode.value,
                    risk=request.risk.value,
                    language=request.language,
                    max_tokens=request.max_tokens,
                    temperature=request.temperature,
                    allowed_tools=tuple(
                        (tool.tool_id, tool.version) for tool in request.allowed_tools
                    ),
                    idempotency_key=request.idempotency_key,
                    correlation_id=request.correlation_id,
                )
            )
        except GatewayError as error:
            raise HTTPException(
                status_code=error.status_code, detail=error.code
            ) from None

    return application


app = create_app()
