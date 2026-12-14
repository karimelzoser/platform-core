import os

# The gateway refuses to import without an explicit environment and auth
# configuration (fail closed), so tests provide both before app import.
os.environ.setdefault("APP_ENV", "test")
os.environ.setdefault("AI_GATEWAY_SERVICE_TOKEN", "test-service-token-0123456789")
os.environ.setdefault(
    "AI_GATEWAY_TENANT_ALLOWLIST", "cccccccc-cccc-cccc-cccc-cccccccccccc"
)
