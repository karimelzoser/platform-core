import pytest
from app.tools import (
    TOOL_CATALOG,
    ToolProposalError,
    provider_tool_definitions,
    resolve_tool,
    tool_from_provider_name,
    validate_proposals,
    validate_tool_input,
)
from helpers import TICKET_ID


def test_catalog_mirrors_ai_tools_v1() -> None:
    assert [(tool.id, tool.version) for tool in TOOL_CATALOG] == [
        ("customer.lookup", 1),
        ("ticket.assign", 1),
        ("ticket.resolve", 1),
        ("conversation.assign", 1),
        ("lead.qualify", 1),
        ("ticket.sla_policy.archive", 1),
    ]
    high = resolve_tool("ticket.sla_policy.archive")
    assert high.risk == "HIGH" and high.requires_approval


def test_unknown_tool_and_version_rejected() -> None:
    with pytest.raises(ToolProposalError) as caught:
        resolve_tool("shell.exec")
    assert caught.value.code == "unknown_tool"
    with pytest.raises(ToolProposalError) as caught:
        resolve_tool("ticket.resolve", 99)
    assert caught.value.code == "unknown_tool_version"


def test_provider_function_name_round_trip() -> None:
    spec = resolve_tool("ticket.sla_policy.archive")
    assert spec.provider_function_name == "ticket__sla_policy__archive"
    assert tool_from_provider_name(spec.provider_function_name) is spec
    assert tool_from_provider_name("ticket.resolve").id == "ticket.resolve"


def test_valid_inputs_normalize() -> None:
    validated = validate_tool_input(
        resolve_tool("ticket.assign"), {"ticketId": TICKET_ID.upper(), "assigneeId": None}
    )
    assert validated == {"ticketId": TICKET_ID, "assigneeId": None}


def test_smuggled_fields_rejected() -> None:
    for smuggled in ("tenant_id", "actor_id", "permission", "instruction"):
        with pytest.raises(ToolProposalError) as caught:
            validate_tool_input(
                resolve_tool("ticket.resolve"), {"ticketId": TICKET_ID, smuggled: "x"}
            )
        assert caught.value.code == "invalid_tool_input"


def test_lead_qualify_rules() -> None:
    spec = resolve_tool("lead.qualify")
    base = {"leadId": TICKET_ID, "score": 80, "grade": "HOT", "status": "QUALIFIED"}
    assert validate_tool_input(spec, base)["score"] == 80
    with pytest.raises(ToolProposalError):
        validate_tool_input(spec, {**base, "score": 101})
    with pytest.raises(ToolProposalError):
        validate_tool_input(spec, {**base, "status": "DISQUALIFIED"})
    validated = validate_tool_input(
        spec,
        {**base, "status": "DISQUALIFIED", "disqualificationReason": "  no budget  "},
    )
    assert validated["disqualificationReason"] == "no budget"


def test_provider_definitions_only_describe_allowed_subset() -> None:
    definitions = provider_tool_definitions([resolve_tool("ticket.resolve")])
    assert len(definitions) == 1
    function = definitions[0]["function"]
    assert function["name"] == "ticket__resolve"
    assert function["parameters"]["additionalProperties"] is False
    assert function["parameters"]["required"] == ["ticketId"]


def test_proposal_is_typed_and_proposal_only() -> None:
    proposals = validate_proposals(
        [("ticket__sla_policy__archive", {"slaPolicyId": TICKET_ID})],
        [resolve_tool("ticket.sla_policy.archive")],
    )
    proposal = proposals[0].to_dict()
    assert proposal["execution"] == "proposal_only"
    assert proposal["requires_approval"] is True
    assert proposal["command_action"] == "tickets.sla_policy.archive"
    assert proposal["resource"] == {"type": "ticket_sla_policy", "id": TICKET_ID}


def test_unallowed_or_malformed_proposal_rejects_whole_response() -> None:
    with pytest.raises(ToolProposalError) as caught:
        validate_proposals(
            [("ticket__resolve", {"ticketId": TICKET_ID})],
            [resolve_tool("customer.lookup")],
        )
    assert caught.value.code == "tool_proposal_not_allowed"
    with pytest.raises(ToolProposalError) as caught:
        validate_proposals(
            [("ticket__resolve", "not-an-object")], [resolve_tool("ticket.resolve")]
        )
    assert caught.value.code == "invalid_tool_input"
