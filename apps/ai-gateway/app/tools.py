"""Tool-proposal catalog: the gateway-side mirror of ``@platform/ai-tools``.

The canonical registry lives in ``packages/ai-tools`` (docs/AI_TOOLS.md); this
module mirrors its v1 shapes so a model proposal can be validated before it
leaves the gateway. A proposal is data only: the gateway never executes a
tool, a provider action, SQL, HTTP, or shell. Execution stays in the API
``AiToolsService`` / CommandExecutor path (grants, RBAC/OPA, approval,
idempotency, audit, outbox), which re-validates everything against the
canonical registry. Keep this catalog in lockstep with ``packages/ai-tools``;
drift fails closed because the API rejects unknown tools/inputs.
"""

import uuid
from collections.abc import Mapping
from dataclasses import dataclass
from uuid import UUID

MAX_PROPOSALS_PER_RESPONSE = 8


class ToolProposalError(Exception):
    def __init__(self, code: str, detail: str) -> None:
        super().__init__(detail)
        self.code = code
        self.detail = detail


@dataclass(frozen=True)
class FieldSpec:
    name: str
    kind: str  # uuid | int | enum | string
    required: bool = True
    nullable: bool = False
    choices: tuple = ()
    minimum: int | None = None
    maximum: int | None = None
    max_length: int | None = None


@dataclass(frozen=True)
class ToolSpec:
    id: str
    version: int
    description: str
    kind: str  # read | command
    command_action: str
    permission: str
    risk: str
    approval: str  # never | policy
    idempotency: str  # required | safe-read
    resource_type: str
    resource_input: str
    fields: tuple

    @property
    def requires_approval(self) -> bool:
        return self.approval == "policy"

    @property
    def provider_function_name(self) -> str:
        # OpenAI-compatible function names allow [a-zA-Z0-9_-]; encode dots.
        return self.id.replace(".", "__")


def _uuid_field(name: str, **kwargs: object) -> FieldSpec:
    return FieldSpec(name=name, kind="uuid", **kwargs)  # type: ignore[arg-type]


TOOL_CATALOG: tuple[ToolSpec, ...] = (
    ToolSpec(
        id="customer.lookup",
        version=1,
        description="Look up one customer in this tenant by id.",
        kind="read",
        command_action="crm.customer.read",
        permission="crm.customers.read",
        risk="LOW",
        approval="never",
        idempotency="safe-read",
        resource_type="customer",
        resource_input="customerId",
        fields=(_uuid_field("customerId"),),
    ),
    ToolSpec(
        id="ticket.assign",
        version=1,
        description="Assign a support ticket to an active tenant member, or unassign it.",
        kind="command",
        command_action="tickets.record.assign",
        permission="tickets.assign",
        risk="LOW",
        approval="never",
        idempotency="required",
        resource_type="ticket",
        resource_input="ticketId",
        fields=(
            _uuid_field("ticketId"),
            _uuid_field("assigneeId", required=False, nullable=True),
        ),
    ),
    ToolSpec(
        id="ticket.resolve",
        version=1,
        description="Mark a support ticket resolved.",
        kind="command",
        command_action="tickets.record.resolve",
        permission="tickets.close",
        risk="MEDIUM",
        approval="never",
        idempotency="required",
        resource_type="ticket",
        resource_input="ticketId",
        fields=(_uuid_field("ticketId"),),
    ),
    ToolSpec(
        id="conversation.assign",
        version=1,
        description="Assign a customer conversation to an active tenant member.",
        kind="command",
        command_action="messaging.conversation.assign",
        permission="messaging.conversations.assign",
        risk="LOW",
        approval="never",
        idempotency="required",
        resource_type="messaging.conversation",
        resource_input="conversationId",
        fields=(_uuid_field("conversationId"), _uuid_field("assigneeId")),
    ),
    ToolSpec(
        id="lead.qualify",
        version=1,
        description="Record a sales lead qualification: score 0-100, grade and status.",
        kind="command",
        command_action="sales.lead.qualify",
        permission="sales.leads.update",
        risk="MEDIUM",
        approval="never",
        idempotency="required",
        resource_type="sales.lead",
        resource_input="leadId",
        fields=(
            _uuid_field("leadId"),
            FieldSpec("score", "int", minimum=0, maximum=100),
            FieldSpec("grade", "enum", choices=("UNKNOWN", "COLD", "WARM", "HOT")),
            FieldSpec(
                "status", "enum", choices=("QUALIFYING", "QUALIFIED", "DISQUALIFIED")
            ),
            FieldSpec(
                "disqualificationReason", "string", required=False, max_length=1000
            ),
        ),
    ),
    ToolSpec(
        id="ticket.sla_policy.archive",
        version=1,
        description="Archive a ticket SLA policy. High risk: requires approval.",
        kind="command",
        command_action="tickets.sla_policy.archive",
        permission="tickets.sla.manage",
        risk="HIGH",
        approval="policy",
        idempotency="required",
        resource_type="ticket_sla_policy",
        resource_input="slaPolicyId",
        fields=(_uuid_field("slaPolicyId"),),
    ),
)


def resolve_tool(tool_id: str, version: int | None = None) -> ToolSpec:
    candidates = [tool for tool in TOOL_CATALOG if tool.id == tool_id]
    if not candidates:
        raise ToolProposalError("unknown_tool", f"tool {tool_id} is not in the catalog")
    if version is None:
        return max(candidates, key=lambda tool: tool.version)
    for tool in candidates:
        if tool.version == version:
            return tool
    raise ToolProposalError(
        "unknown_tool_version", f"tool {tool_id} has no version {version} in the catalog"
    )


def tool_from_provider_name(name: str) -> ToolSpec:
    """Decode a provider function name (``ticket__resolve`` or dotted)."""
    decoded = name.replace("__", ".")
    return resolve_tool(decoded)


def _validate_field(spec: ToolSpec, field: FieldSpec, value: object) -> object:
    where = f"{spec.id}.{field.name}"
    if value is None:
        if field.nullable:
            return None
        raise ToolProposalError("invalid_tool_input", f"{where} must not be null")
    if field.kind == "uuid":
        if not isinstance(value, str):
            raise ToolProposalError("invalid_tool_input", f"{where} must be a UUID")
        try:
            return str(UUID(value))
        except ValueError:
            raise ToolProposalError(
                "invalid_tool_input", f"{where} must be a UUID"
            ) from None
    if field.kind == "int":
        if isinstance(value, bool) or not isinstance(value, int):
            raise ToolProposalError("invalid_tool_input", f"{where} must be an integer")
        if field.minimum is not None and value < field.minimum:
            raise ToolProposalError("invalid_tool_input", f"{where} is below its minimum")
        if field.maximum is not None and value > field.maximum:
            raise ToolProposalError("invalid_tool_input", f"{where} is above its maximum")
        return value
    if field.kind == "enum":
        if value not in field.choices:
            raise ToolProposalError("invalid_tool_input", f"{where} is not an allowed value")
        return value
    if field.kind == "string":
        if not isinstance(value, str):
            raise ToolProposalError("invalid_tool_input", f"{where} must be a string")
        trimmed = value.strip()
        if not trimmed:
            raise ToolProposalError("invalid_tool_input", f"{where} must not be empty")
        if field.max_length is not None and len(trimmed) > field.max_length:
            raise ToolProposalError("invalid_tool_input", f"{where} is too long")
        return trimmed
    raise ToolProposalError("invalid_tool_input", f"{where} has an unsupported shape")


def validate_tool_input(spec: ToolSpec, raw: object) -> dict:
    """Strict validation: unknown fields (tenant/actor/permission/instruction
    smuggling included) are rejected, never interpreted."""
    if not isinstance(raw, Mapping):
        raise ToolProposalError("invalid_tool_input", f"{spec.id} input must be an object")
    known = {field.name for field in spec.fields}
    unknown = set(raw) - known
    if unknown:
        raise ToolProposalError(
            "invalid_tool_input",
            f"{spec.id} input has unknown fields: {sorted(unknown)}",
        )
    validated: dict = {}
    for field in spec.fields:
        if field.name not in raw:
            if field.required:
                raise ToolProposalError(
                    "invalid_tool_input", f"{spec.id}.{field.name} is required"
                )
            continue
        validated[field.name] = _validate_field(spec, field, raw[field.name])
    if (
        spec.id == "lead.qualify"
        and validated.get("status") == "DISQUALIFIED"
        and not validated.get("disqualificationReason")
    ):
        raise ToolProposalError(
            "invalid_tool_input",
            "lead.qualify.disqualificationReason is required when DISQUALIFIED",
        )
    return validated


def provider_tool_definitions(tools: list[ToolSpec]) -> list[dict]:
    """OpenAI-compatible ``tools`` array describing only the allowed subset."""
    definitions = []
    for tool in tools:
        properties: dict = {}
        required: list[str] = []
        for field in tool.fields:
            if field.kind == "uuid":
                schema: dict = {"type": "string", "format": "uuid"}
            elif field.kind == "int":
                schema = {"type": "integer"}
                if field.minimum is not None:
                    schema["minimum"] = field.minimum
                if field.maximum is not None:
                    schema["maximum"] = field.maximum
            elif field.kind == "enum":
                schema = {"type": "string", "enum": list(field.choices)}
            else:
                schema = {"type": "string"}
                if field.max_length is not None:
                    schema["maxLength"] = field.max_length
            if field.nullable:
                schema = {"anyOf": [schema, {"type": "null"}]}
            properties[field.name] = schema
            if field.required:
                required.append(field.name)
        definitions.append(
            {
                "type": "function",
                "function": {
                    "name": tool.provider_function_name,
                    "description": tool.description,
                    "parameters": {
                        "type": "object",
                        "properties": properties,
                        "required": required,
                        "additionalProperties": False,
                    },
                },
            }
        )
    return definitions


@dataclass(frozen=True)
class ToolProposal:
    proposal_id: str
    tool_id: str
    version: int
    input: dict
    kind: str
    command_action: str
    permission: str
    risk: str
    requires_approval: bool
    idempotency: str
    resource_type: str
    resource_id: str

    def to_dict(self) -> dict:
        return {
            "proposal_id": self.proposal_id,
            "tool_id": self.tool_id,
            "version": self.version,
            "input": self.input,
            "kind": self.kind,
            "command_action": self.command_action,
            "permission": self.permission,
            "risk": self.risk,
            "requires_approval": self.requires_approval,
            "idempotency": self.idempotency,
            "resource": {"type": self.resource_type, "id": self.resource_id},
            # The gateway proposes only. The API executes through
            # AiToolsService/CommandExecutor after grant/RBAC/OPA/approval.
            "execution": "proposal_only",
        }


def validate_proposals(
    raw_calls: list[tuple[str, object]],
    allowed: list[ToolSpec],
) -> list[ToolProposal]:
    """Validate model tool calls against the caller-allowed catalog subset.

    Any unknown, unallowed, or malformed proposal rejects the whole response
    (fail closed) rather than silently dropping part of the model's intent.
    """
    if len(raw_calls) > MAX_PROPOSALS_PER_RESPONSE:
        raise ToolProposalError(
            "too_many_tool_proposals",
            f"model proposed more than {MAX_PROPOSALS_PER_RESPONSE} tools",
        )
    allowed_by_name = {tool.provider_function_name: tool for tool in allowed}
    allowed_by_id = {tool.id: tool for tool in allowed}
    proposals: list[ToolProposal] = []
    for name, arguments in raw_calls:
        spec = allowed_by_name.get(name) or allowed_by_id.get(name.replace("__", "."))
        if spec is None:
            raise ToolProposalError(
                "tool_proposal_not_allowed",
                "model proposed a tool outside the allowed set for this call",
            )
        validated = validate_tool_input(spec, arguments)
        proposals.append(
            ToolProposal(
                proposal_id=str(uuid.uuid4()),
                tool_id=spec.id,
                version=spec.version,
                input=validated,
                kind=spec.kind,
                command_action=spec.command_action,
                permission=spec.permission,
                risk=spec.risk,
                requires_approval=spec.requires_approval,
                idempotency=spec.idempotency,
                resource_type=spec.resource_type,
                resource_id=str(validated.get(spec.resource_input, "")),
            )
        )
    return proposals
