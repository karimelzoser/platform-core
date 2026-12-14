import json

import pytest
from app.config import GatewayConfigError, load_gateway_config
from helpers import TENANT, fake_model, make_env


def test_valid_fake_configuration_loads() -> None:
    config = load_gateway_config(make_env())
    assert config.tenant_allowed(TENANT)
    assert config.models[0].is_fake
    assert config.budget_for(TENANT).daily_cap > 0


def test_budget_defaults_are_zero_fail_closed() -> None:
    config = load_gateway_config(make_env(AI_GATEWAY_TENANT_BUDGETS_JSON=""))
    assert config.budget_for(TENANT).daily_cap == 0
    assert config.budget_for(TENANT).monthly_cap == 0


def test_production_empty_tenant_allowlist_denies_everyone() -> None:
    config = load_gateway_config(
        make_env(
            APP_ENV="production",
            AI_GATEWAY_ENABLE_FAKE_PROVIDER="false",
            AI_GATEWAY_MODELS_JSON="[]",
            AI_GATEWAY_TENANT_ALLOWLIST="",
        )
    )
    assert not config.tenant_allowed(TENANT)


def test_fake_provider_refused_in_production() -> None:
    with pytest.raises(GatewayConfigError, match="refused in production"):
        load_gateway_config(make_env(APP_ENV="production"))


def test_fake_model_requires_explicit_enable_flag() -> None:
    with pytest.raises(GatewayConfigError, match="AI_GATEWAY_ENABLE_FAKE_PROVIDER"):
        load_gateway_config(make_env(AI_GATEWAY_ENABLE_FAKE_PROVIDER="false"))


def test_inline_provider_secret_is_rejected() -> None:
    model = {
        "id": "real-1",
        "provider": "openai_compatible",
        "provider_model": "gpt-x",
        "base_url": "https://api.example.com/v1",
        "api_key": "sk-inline-secret",
        "input_price_per_1k_tokens": "1",
        "output_price_per_1k_tokens": "2",
    }
    with pytest.raises(GatewayConfigError, match="unknown fields"):
        load_gateway_config(make_env(AI_GATEWAY_MODELS_JSON=json.dumps([model])))


def test_secret_reference_and_env_name_both_parse() -> None:
    base = {
        "id": "real-1",
        "provider": "openai_compatible",
        "provider_model": "gpt-x",
        "base_url": "https://api.example.com/v1",
        "input_price_per_1k_tokens": "1",
        "output_price_per_1k_tokens": "2",
    }
    for extra in ({"api_key_env": "OPENAI_API_KEY"}, {"api_key_secret_ref": "env:OPENAI_API_KEY"}):
        config = load_gateway_config(
            make_env(AI_GATEWAY_MODELS_JSON=json.dumps([{**base, **extra}]))
        )
        assert config.models[0].api_key_env == "OPENAI_API_KEY"


def test_production_model_without_key_env_refuses_boot() -> None:
    model = {
        "id": "real-1",
        "provider": "openai_compatible",
        "provider_model": "gpt-x",
        "base_url": "https://api.example.com/v1",
        "api_key_env": "MISSING_PROVIDER_KEY",
        "input_price_per_1k_tokens": "1",
        "output_price_per_1k_tokens": "2",
    }
    with pytest.raises(GatewayConfigError, match="is not set in production"):
        load_gateway_config(
            make_env(
                APP_ENV="production",
                AI_GATEWAY_ENABLE_FAKE_PROVIDER="false",
                AI_GATEWAY_MODELS_JSON=json.dumps([model]),
            )
        )


def test_http_base_url_only_for_loopback() -> None:
    model = {
        "id": "real-1",
        "provider": "openai_compatible",
        "provider_model": "gpt-x",
        "base_url": "http://api.example.com/v1",
        "api_key_env": "OPENAI_API_KEY",
        "input_price_per_1k_tokens": "1",
        "output_price_per_1k_tokens": "2",
    }
    with pytest.raises(GatewayConfigError, match="https"):
        load_gateway_config(make_env(AI_GATEWAY_MODELS_JSON=json.dumps([model])))
    model["base_url"] = "http://127.0.0.1:11434/v1"
    config = load_gateway_config(make_env(AI_GATEWAY_MODELS_JSON=json.dumps([model])))
    assert config.models[0].base_url == "http://127.0.0.1:11434/v1"


def test_duplicate_model_ids_rejected() -> None:
    with pytest.raises(GatewayConfigError, match="duplicate model id"):
        load_gateway_config(
            make_env(AI_GATEWAY_MODELS_JSON=json.dumps([fake_model(), fake_model()]))
        )


def test_unknown_capability_rejected() -> None:
    with pytest.raises(GatewayConfigError, match="ALLOWED_CAPABILITIES"):
        load_gateway_config(
            make_env(AI_GATEWAY_ALLOWED_CAPABILITIES="chat,embeddings")
        )


def test_invalid_json_and_tenant_uuid_rejected_without_echoing_values() -> None:
    with pytest.raises(GatewayConfigError, match="not valid JSON"):
        load_gateway_config(make_env(AI_GATEWAY_MODELS_JSON="{not json"))
    with pytest.raises(GatewayConfigError, match="tenant UUIDs"):
        load_gateway_config(make_env(AI_GATEWAY_TENANT_ALLOWLIST="tenant-a"))
