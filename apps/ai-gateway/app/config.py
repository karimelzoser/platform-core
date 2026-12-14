"""Fail-closed gateway configuration, parsed from the environment only.

Secrets never live in configuration values: a model names the environment
variable (or ``env:NAME`` secret reference) that holds its provider key, and
the key itself is read at call time and never logged. Inline secret fields in
the model JSON are rejected at boot.

Fail-closed defaults:
- No tenant allowlist in production: every tenant call is denied.
- No models configured: completions answer ``provider_not_configured``.
- Budget caps default to zero: a paid model cannot spend until a per-tenant
  (or default) cap is configured explicitly.
- The deterministic fake provider is refused in production.
"""

import json
import os
import re
from collections.abc import Mapping
from dataclasses import dataclass, field
from decimal import Decimal, InvalidOperation
from urllib.parse import urlparse
from uuid import UUID

MINIMUM_TOKEN_LENGTH = 16
SUPPORTED_CAPABILITIES = frozenset({"chat", "tool_proposals"})
SUPPORTED_PROVIDERS = frozenset({"openai_compatible", "fake"})

_MODEL_ID = re.compile(r"^[a-z0-9][a-z0-9._-]{0,127}$")
_ENV_NAME = re.compile(r"^[A-Z][A-Z0-9_]{2,127}$")
_CURRENCY = re.compile(r"^[A-Z]{3}$")
_LOOPBACK_HOSTS = frozenset({"localhost", "127.0.0.1", "::1"})

_MODEL_KEYS = frozenset(
    {
        "id",
        "provider",
        "provider_model",
        "capabilities",
        "base_url",
        "api_key_env",
        "api_key_secret_ref",
        "input_price_per_1k_tokens",
        "output_price_per_1k_tokens",
        "currency",
        "max_tokens_cap",
        "temperature_cap",
        "timeout_seconds",
        "max_retries",
    }
)
_BUDGET_KEYS = frozenset({"daily_cap", "monthly_cap", "currency"})


class GatewayConfigError(RuntimeError):
    """Boot-time configuration error. Messages name fields, never values."""


@dataclass(frozen=True)
class BudgetCap:
    daily_cap: Decimal = Decimal(0)
    monthly_cap: Decimal = Decimal(0)
    currency: str = "USD"


@dataclass(frozen=True)
class ModelConfig:
    id: str
    provider: str
    provider_model: str
    capabilities: frozenset
    input_price_per_1k_tokens: Decimal
    output_price_per_1k_tokens: Decimal
    currency: str = "USD"
    base_url: str | None = None
    # Name of the env var holding the provider key; never the key itself.
    api_key_env: str | None = None
    max_tokens_cap: int = 4096
    temperature_cap: float = 1.0
    timeout_seconds: float = 30.0
    max_retries: int = 2

    @property
    def is_fake(self) -> bool:
        return self.provider == "fake"


@dataclass(frozen=True)
class GatewayConfig:
    app_env: str
    service_token: str = field(default="", repr=False)
    allow_unauthenticated_dev: bool = False
    tenant_allowlist: frozenset = frozenset()
    allowed_capabilities: frozenset = SUPPORTED_CAPABILITIES
    models: tuple = ()
    default_budget: BudgetCap = BudgetCap()
    tenant_budgets: Mapping = field(default_factory=dict)
    max_tokens_ceiling: int = 4096
    temperature_ceiling: float = 1.0
    max_input_chars: int = 64000
    circuit_breaker_threshold: int = 5
    circuit_breaker_cooldown_seconds: float = 30.0
    enable_fake_provider: bool = False

    @property
    def is_production(self) -> bool:
        return self.app_env == "production"

    @property
    def unauthenticated_dev_opt_out(self) -> bool:
        return self.app_env in {"development", "test"} and self.allow_unauthenticated_dev

    def model_by_id(self, model_id: str) -> ModelConfig | None:
        for model in self.models:
            if model.id == model_id:
                return model
        return None

    def budget_for(self, tenant_id: UUID) -> BudgetCap:
        return self.tenant_budgets.get(tenant_id, self.default_budget)

    def tenant_allowed(self, tenant_id: UUID) -> bool:
        if self.tenant_allowlist:
            return tenant_id in self.tenant_allowlist
        # Empty allowlist: deny in production, allow only in explicit
        # development/test environments (local preview convenience).
        return not self.is_production


def _decimal(value: object, field_name: str) -> Decimal:
    if isinstance(value, bool) or value is None:
        raise GatewayConfigError(f"{field_name} must be a non-negative number")
    try:
        parsed = Decimal(str(value))
    except InvalidOperation:
        raise GatewayConfigError(f"{field_name} must be a non-negative number") from None
    if not parsed.is_finite() or parsed < 0:
        raise GatewayConfigError(f"{field_name} must be a non-negative number")
    return parsed


def _bounded_int(value: object, field_name: str, low: int, high: int) -> int:
    if isinstance(value, bool) or not isinstance(value, int) or not low <= value <= high:
        raise GatewayConfigError(f"{field_name} must be an integer between {low} and {high}")
    return value


def _bounded_float(value: object, field_name: str, low: float, high: float) -> float:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise GatewayConfigError(f"{field_name} must be a number between {low} and {high}")
    parsed = float(value)
    if not low <= parsed <= high:
        raise GatewayConfigError(f"{field_name} must be a number between {low} and {high}")
    return parsed


def _parse_base_url(value: object, model_id: str) -> str:
    if not isinstance(value, str) or not value.strip():
        raise GatewayConfigError(f"model {model_id}: base_url is required for this provider")
    parsed = urlparse(value.strip())
    if parsed.username or parsed.password or parsed.query or parsed.fragment:
        raise GatewayConfigError(
            f"model {model_id}: base_url must not carry credentials, query, or fragment"
        )
    if parsed.scheme == "https" and parsed.hostname:
        return value.strip().rstrip("/")
    if parsed.scheme == "http" and parsed.hostname in _LOOPBACK_HOSTS:
        return value.strip().rstrip("/")
    raise GatewayConfigError(
        f"model {model_id}: base_url must be https (http only for loopback)"
    )


def _parse_api_key_env(entry: Mapping, model_id: str) -> str | None:
    env_name = entry.get("api_key_env")
    secret_ref = entry.get("api_key_secret_ref")
    if env_name is not None and secret_ref is not None:
        raise GatewayConfigError(
            f"model {model_id}: set only one of api_key_env / api_key_secret_ref"
        )
    if secret_ref is not None:
        if not isinstance(secret_ref, str) or not secret_ref.startswith("env:"):
            raise GatewayConfigError(
                f"model {model_id}: api_key_secret_ref must be an env:NAME reference"
            )
        env_name = secret_ref[len("env:") :]
    if env_name is None:
        return None
    if not isinstance(env_name, str) or not _ENV_NAME.match(env_name):
        raise GatewayConfigError(f"model {model_id}: api_key_env is not a valid env var name")
    return env_name


def _parse_model(entry: object, index: int) -> ModelConfig:
    where = f"AI_GATEWAY_MODELS_JSON[{index}]"
    if not isinstance(entry, dict):
        raise GatewayConfigError(f"{where} must be an object")
    unknown = set(entry) - _MODEL_KEYS
    if unknown:
        # Inline api_key/secret/token fields land here: secrets are
        # env/secret-reference only, never inline configuration.
        raise GatewayConfigError(f"{where} has unknown fields: {sorted(unknown)}")
    model_id = entry.get("id")
    if not isinstance(model_id, str) or not _MODEL_ID.match(model_id):
        raise GatewayConfigError(f"{where}.id is not a valid model id")
    provider = entry.get("provider")
    if provider not in SUPPORTED_PROVIDERS:
        raise GatewayConfigError(f"model {model_id}: provider is not supported")
    provider_model = entry.get("provider_model")
    if not isinstance(provider_model, str) or not provider_model.strip():
        raise GatewayConfigError(f"model {model_id}: provider_model is required")
    raw_capabilities = entry.get("capabilities", ["chat"])
    if (
        not isinstance(raw_capabilities, list)
        or not raw_capabilities
        or not all(isinstance(item, str) for item in raw_capabilities)
    ):
        raise GatewayConfigError(f"model {model_id}: capabilities must be a non-empty list")
    capabilities = frozenset(raw_capabilities)
    if not capabilities <= SUPPORTED_CAPABILITIES:
        raise GatewayConfigError(
            f"model {model_id}: capabilities outside {sorted(SUPPORTED_CAPABILITIES)}"
        )
    currency = entry.get("currency", "USD")
    if not isinstance(currency, str) or not _CURRENCY.match(currency):
        raise GatewayConfigError(f"model {model_id}: currency must be a 3-letter code")
    base_url = None
    api_key_env = _parse_api_key_env(entry, model_id)
    if provider == "openai_compatible":
        base_url = _parse_base_url(entry.get("base_url"), model_id)
        if api_key_env is None:
            raise GatewayConfigError(
                f"model {model_id}: api_key_env or api_key_secret_ref is required"
            )
    elif entry.get("base_url") is not None or api_key_env is not None:
        raise GatewayConfigError(f"model {model_id}: fake models take no base_url or key")
    return ModelConfig(
        id=model_id,
        provider=provider,
        provider_model=provider_model.strip(),
        capabilities=capabilities,
        input_price_per_1k_tokens=_decimal(
            entry.get("input_price_per_1k_tokens"), f"model {model_id} input price"
        ),
        output_price_per_1k_tokens=_decimal(
            entry.get("output_price_per_1k_tokens"), f"model {model_id} output price"
        ),
        currency=currency,
        base_url=base_url,
        api_key_env=api_key_env,
        max_tokens_cap=_bounded_int(entry.get("max_tokens_cap", 4096), "max_tokens_cap", 1, 32768),
        temperature_cap=_bounded_float(entry.get("temperature_cap", 1.0), "temperature_cap", 0.0, 2.0),
        timeout_seconds=_bounded_float(entry.get("timeout_seconds", 30.0), "timeout_seconds", 1.0, 120.0),
        max_retries=_bounded_int(entry.get("max_retries", 2), "max_retries", 0, 3),
    )


def _parse_budget(entry: object, where: str) -> BudgetCap:
    if not isinstance(entry, dict):
        raise GatewayConfigError(f"{where} must be an object")
    unknown = set(entry) - _BUDGET_KEYS
    if unknown:
        raise GatewayConfigError(f"{where} has unknown fields: {sorted(unknown)}")
    currency = entry.get("currency", "USD")
    if not isinstance(currency, str) or not _CURRENCY.match(currency):
        raise GatewayConfigError(f"{where}.currency must be a 3-letter code")
    return BudgetCap(
        daily_cap=_decimal(entry.get("daily_cap", "0"), f"{where}.daily_cap"),
        monthly_cap=_decimal(entry.get("monthly_cap", "0"), f"{where}.monthly_cap"),
        currency=currency,
    )


def _parse_json_env(env: Mapping, name: str) -> object:
    raw = env.get(name, "").strip()
    if not raw:
        return None
    try:
        return json.loads(raw)
    except json.JSONDecodeError:
        raise GatewayConfigError(f"{name} is not valid JSON") from None


def _env_int(env: Mapping, name: str, default: int, low: int, high: int) -> int:
    raw = env.get(name, "").strip()
    if not raw:
        return default
    try:
        value = int(raw)
    except ValueError:
        raise GatewayConfigError(f"{name} must be an integer between {low} and {high}") from None
    if not low <= value <= high:
        raise GatewayConfigError(f"{name} must be an integer between {low} and {high}")
    return value


def _env_float(env: Mapping, name: str, default: float, low: float, high: float) -> float:
    raw = env.get(name, "").strip()
    if not raw:
        return default
    try:
        value = float(raw)
    except ValueError:
        raise GatewayConfigError(f"{name} must be a number between {low} and {high}") from None
    if not low <= value <= high:
        raise GatewayConfigError(f"{name} must be a number between {low} and {high}")
    return value


def load_gateway_config(env: Mapping | None = None) -> GatewayConfig:
    """Parse and validate all gateway configuration; refuse ambiguous boots."""
    source = os.environ if env is None else env
    app_env = source.get("APP_ENV", "").strip().lower()
    token = source.get("AI_GATEWAY_SERVICE_TOKEN", "").strip()
    allow_unauthenticated_dev = (
        source.get("AI_GATEWAY_ALLOW_UNAUTHENTICATED_DEV", "").strip().lower() == "true"
    )
    if app_env == "production":
        if not token:
            raise GatewayConfigError(
                "AI_GATEWAY_SERVICE_TOKEN is required when APP_ENV=production"
            )
        if len(token) < MINIMUM_TOKEN_LENGTH:
            raise GatewayConfigError(
                "AI_GATEWAY_SERVICE_TOKEN must be at least "
                f"{MINIMUM_TOKEN_LENGTH} characters in production"
            )
    elif app_env in {"development", "test"}:
        if not token and not allow_unauthenticated_dev:
            raise GatewayConfigError(
                "Set AI_GATEWAY_SERVICE_TOKEN, or explicitly opt out for local "
                "development with AI_GATEWAY_ALLOW_UNAUTHENTICATED_DEV=true"
            )
    else:
        raise GatewayConfigError(
            "APP_ENV must be set explicitly to development, test, or production"
        )

    enable_fake = source.get("AI_GATEWAY_ENABLE_FAKE_PROVIDER", "").strip().lower() == "true"
    if enable_fake and app_env == "production":
        raise GatewayConfigError("AI_GATEWAY_ENABLE_FAKE_PROVIDER is refused in production")

    tenant_allowlist = set()
    for item in source.get("AI_GATEWAY_TENANT_ALLOWLIST", "").split(","):
        item = item.strip()
        if not item:
            continue
        try:
            tenant_allowlist.add(UUID(item))
        except ValueError:
            raise GatewayConfigError(
                "AI_GATEWAY_TENANT_ALLOWLIST must be comma-separated tenant UUIDs"
            ) from None

    raw_capabilities = source.get("AI_GATEWAY_ALLOWED_CAPABILITIES", "").strip()
    if raw_capabilities:
        allowed_capabilities = frozenset(
            item.strip() for item in raw_capabilities.split(",") if item.strip()
        )
        if not allowed_capabilities or not allowed_capabilities <= SUPPORTED_CAPABILITIES:
            raise GatewayConfigError(
                "AI_GATEWAY_ALLOWED_CAPABILITIES must be a subset of "
                f"{sorted(SUPPORTED_CAPABILITIES)}"
            )
    else:
        allowed_capabilities = SUPPORTED_CAPABILITIES

    raw_models = _parse_json_env(source, "AI_GATEWAY_MODELS_JSON")
    models: list[ModelConfig] = []
    if raw_models is not None:
        if not isinstance(raw_models, list):
            raise GatewayConfigError("AI_GATEWAY_MODELS_JSON must be a JSON list")
        models = [_parse_model(entry, index) for index, entry in enumerate(raw_models)]
        seen: set[str] = set()
        for model in models:
            if model.id in seen:
                raise GatewayConfigError(f"duplicate model id in AI_GATEWAY_MODELS_JSON: {model.id}")
            seen.add(model.id)
            if model.is_fake and not enable_fake:
                raise GatewayConfigError(
                    f"model {model.id}: fake provider requires "
                    "AI_GATEWAY_ENABLE_FAKE_PROVIDER=true (development/test only)"
                )
            if (
                app_env == "production"
                and model.api_key_env
                and not source.get(model.api_key_env, "").strip()
            ):
                raise GatewayConfigError(
                    f"model {model.id}: provider key env var {model.api_key_env} "
                    "is not set in production"
                )

    default_budget = BudgetCap(
        daily_cap=_decimal(
            source.get("AI_GATEWAY_DEFAULT_DAILY_BUDGET", "0") or "0",
            "AI_GATEWAY_DEFAULT_DAILY_BUDGET",
        ),
        monthly_cap=_decimal(
            source.get("AI_GATEWAY_DEFAULT_MONTHLY_BUDGET", "0") or "0",
            "AI_GATEWAY_DEFAULT_MONTHLY_BUDGET",
        ),
        currency=source.get("AI_GATEWAY_BUDGET_CURRENCY", "USD").strip() or "USD",
    )
    if not _CURRENCY.match(default_budget.currency):
        raise GatewayConfigError("AI_GATEWAY_BUDGET_CURRENCY must be a 3-letter code")

    tenant_budgets: dict[UUID, BudgetCap] = {}
    raw_budgets = _parse_json_env(source, "AI_GATEWAY_TENANT_BUDGETS_JSON")
    if raw_budgets is not None:
        if not isinstance(raw_budgets, dict):
            raise GatewayConfigError("AI_GATEWAY_TENANT_BUDGETS_JSON must be a JSON object")
        for tenant_key, entry in raw_budgets.items():
            try:
                tenant_id = UUID(tenant_key)
            except ValueError:
                raise GatewayConfigError(
                    "AI_GATEWAY_TENANT_BUDGETS_JSON keys must be tenant UUIDs"
                ) from None
            tenant_budgets[tenant_id] = _parse_budget(
                entry, "AI_GATEWAY_TENANT_BUDGETS_JSON entry"
            )

    return GatewayConfig(
        app_env=app_env,
        service_token=token,
        allow_unauthenticated_dev=allow_unauthenticated_dev,
        tenant_allowlist=frozenset(tenant_allowlist),
        allowed_capabilities=allowed_capabilities,
        models=tuple(models),
        default_budget=default_budget,
        tenant_budgets=tenant_budgets,
        max_tokens_ceiling=_env_int(source, "AI_GATEWAY_MAX_TOKENS_CEILING", 4096, 1, 32768),
        temperature_ceiling=_env_float(source, "AI_GATEWAY_TEMPERATURE_CEILING", 1.0, 0.0, 2.0),
        max_input_chars=_env_int(source, "AI_GATEWAY_MAX_INPUT_CHARS", 64000, 1000, 1000000),
        circuit_breaker_threshold=_env_int(
            source, "AI_GATEWAY_CIRCUIT_BREAKER_THRESHOLD", 5, 1, 100
        ),
        circuit_breaker_cooldown_seconds=_env_float(
            source, "AI_GATEWAY_CIRCUIT_BREAKER_COOLDOWN_SECONDS", 30.0, 1.0, 3600.0
        ),
        enable_fake_provider=enable_fake,
    )
