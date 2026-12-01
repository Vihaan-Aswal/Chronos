"""
Schema alignment contract (audit finding 2).

The migrations are the single source of truth. These tests parse the SQL and
assert that every table/column the repository writes exists, and that identifiers
stay TEXT instead of being coerced to UUID.
"""
import re
from pathlib import Path

import pytest

MIGRATIONS_DIR = Path(__file__).resolve().parents[2] / "migrations"
MIGRATION_FILES = [
    MIGRATIONS_DIR / "001_secure_platform_foundation.sql",
    MIGRATIONS_DIR / "002_durable_events_and_projections.sql",
    MIGRATIONS_DIR / "003_retention_holds_and_privacy.sql",
]

COLUMN_TYPE_RE = re.compile(
    r"^\s{4}([a-z_][a-z0-9_]*)\s+"
    r"(TEXT|UUID|BIGSERIAL|BIGINT|INT|INTEGER|JSONB|BOOLEAN|TIMESTAMPTZ|NUMERIC|DOUBLE PRECISION|"
    r"tenant_role_enum|session_status_enum|policy_id_enum|participant_role_enum|"
    r"participant_status_enum|actor_role_enum|event_source_enum|event_type_enum)\b"
)
CREATE_TABLE_RE = re.compile(
    r"CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+([a-z_][a-z0-9_]*)\s*\(",
    re.IGNORECASE,
)


def _read_sql() -> str:
    return "\n".join(path.read_text(encoding="utf-8") for path in MIGRATION_FILES)


def _split_table_blocks(sql: str):
    blocks = {}
    for match in CREATE_TABLE_RE.finditer(sql):
        name = match.group(1)
        depth = 1
        i = match.end()
        start = i
        while i < len(sql) and depth:
            if sql[i] == "(":
                depth += 1
            elif sql[i] == ")":
                depth -= 1
            i += 1
        blocks[name] = sql[start:i - 1]
    return blocks


def _columns(blocks):
    return {
        table: {
            match.group(1): match.group(2)
            for line in body.splitlines()
            if (match := COLUMN_TYPE_RE.match(line))
        }
        for table, body in blocks.items()
    }


@pytest.mark.contract
def test_migrations_define_every_table_the_repository_uses():
    sql = _read_sql()
    tables = set(_split_table_blocks(sql))

    repository_source = (MIGRATIONS_DIR.parent / "repository.py").read_text(encoding="utf-8")
    repository_tables = set(
        re.findall(r'self\.db\.table\(\s*"([a-z_]+)"', repository_source)
    )

    missing = repository_tables - tables
    assert missing == set(), f"repository writes to tables missing from migrations: {sorted(missing)}"


@pytest.mark.contract
def test_identifier_columns_are_text_not_uuid():
    sql = _read_sql()
    blocks = _split_table_blocks(sql)
    columns = _columns(blocks)

    expected_text = {
        ("tenants", "id"),
        ("tenant_members", "tenant_id"),
        ("tenant_members", "user_id"),
        ("sessions", "session_id"),
        ("sessions", "tenant_id"),
        ("sessions", "teacher_id"),
        ("session_participants", "session_id"),
        ("session_participants", "user_id"),
        ("session_participants", "tenant_id"),
        ("session_events", "event_id"),
        ("session_events", "tenant_id"),
        ("session_events", "session_id"),
        ("session_events", "participant_id"),
        ("session_events", "correlation_id"),
        ("session_events", "causation_id"),
        ("participant_projections", "session_id"),
        ("participant_projections", "participant_id"),
        ("finalized_windows", "window_id"),
        ("finalized_windows", "session_id"),
        ("finalized_windows", "participant_id"),
        ("session_summaries", "session_id"),
        ("session_summaries", "tenant_id"),
        ("resource_projections", "resource_id"),
        ("resource_projections", "session_id"),
        ("answer_projections", "answer_id"),
        ("answer_projections", "session_id"),
        ("answer_projections", "participant_id"),
        ("report_read_models", "session_id"),
        ("report_read_models", "tenant_id"),
        ("consent_records", "consent_id"),
        ("consent_records", "tenant_id"),
        ("consent_records", "session_id"),
        ("legal_holds", "hold_id"),
        ("legal_holds", "tenant_id"),
        ("legal_holds", "session_id"),
        ("deletion_requests", "request_id"),
        ("deletion_requests", "tenant_id"),
        ("deletion_requests", "session_id"),
        ("deletion_audit_tombstones", "tombstone_id"),
        ("deletion_audit_tombstones", "tenant_id"),
        ("deletion_audit_tombstones", "session_id"),
        ("deletion_audit_tombstones", "request_id"),
        ("audit_logs", "audit_id"),
        ("audit_logs", "tenant_id"),
        ("audit_logs", "session_id"),
        ("identity_embeddings", "user_id"),
        ("identity_embeddings", "tenant_id"),
        ("session_analytics", "id"),
        ("session_analytics", "session_id"),
        ("session_analytics", "tenant_id"),
        ("session_analytics", "teacher_id"),
    }

    for table, column in expected_text:
        assert table in columns, f"missing table {table}"
        assert column in columns[table], f"missing column {table}.{column}"
        assert columns[table][column] == "TEXT", (
            f"{table}.{column} must be TEXT, found {columns[table][column]}"
        )


@pytest.mark.contract
def test_repository_columns_and_report_shape_exist():
    sql = _read_sql()
    columns = _columns(_split_table_blocks(sql))

    required = {
        "session_events": {"server_sequence", "event_type", "payload", "is_demo"},
        "sessions": {"session_id", "tenant_id", "teacher_id", "room_id", "hms_room_id"},
        "session_summaries": {
            "session_id",
            "tenant_id",
            "total_participants",
            "avg_attention_score",
            "windows_evaluated",
            "warning_windows",
            "clean_windows",
            "no_data_windows",
            "final_status",
        },
        "resource_projections": {"is_primary", "size_bytes", "allowed_domain"},
        "answer_projections": {"artifact_type", "typed_content", "client_submission_id"},
        "report_read_models": {"session_id", "tenant_id", "report", "generated_at"},
        "identity_embeddings": {"user_id", "tenant_id", "embedding"},
        "session_analytics": {"session_id", "tenant_id", "teacher_id", "avg_engagement_score"},
    }
    for table, expected in required.items():
        assert table in columns, f"missing table {table}"
        missing = expected - set(columns[table])
        assert missing == set(), f"{table} is missing columns {sorted(missing)}"

    assert columns["session_events"]["server_sequence"] == "BIGSERIAL"
    assert columns["report_read_models"]["report"] == "JSONB"
    # Drafts are version 0 and may repeat; only final versions are unique.
    assert "uq_answer_submitted_version" in sql
    assert "version >= 0" in sql
    # Session analytics is one row per session so repeated saves update it.
    assert "uq_session_analytics_session" in sql


@pytest.mark.contract
def test_dead_tables_and_blocking_trigger_are_gone():
    sql = _read_sql()
    tables = set(_split_table_blocks(sql))

    assert "session_cases" not in tables
    assert "events" not in tables
    assert "users" not in tables
    # The blocking trigger is explicitly dropped for existing deployments.
    assert "CREATE TRIGGER trg_session_events_append_only" not in sql
    assert "DROP TRIGGER IF EXISTS trg_session_events_append_only" in sql
    assert "CREATE OR REPLACE FUNCTION prevent_session_event_modification" not in sql


@pytest.mark.contract
def test_session_event_participant_is_a_user_id_not_a_participant_row_fk():
    sql = _read_sql()
    events_block = _split_table_blocks(sql)["session_events"]
    participant_line = next(
        line for line in events_block.splitlines() if line.strip().startswith("participant_id")
    )
    assert "TEXT" in participant_line
    assert "REFERENCES" not in participant_line
