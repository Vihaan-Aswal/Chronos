"""Unit coverage for the retention/deletion pipeline."""
import pytest

import main
from tests.conftest import MockSupabaseClient


@pytest.fixture
def seeded(mock_supabase: MockSupabaseClient):
    mock_supabase.reset()
    mock_supabase.table("sessions").insert(
        [
            {
                "session_id": "ses-old",
                "tenant_id": "t1",
                "teacher_id": "tech",
                "status": "ENDED",
                "ended_at": "2000-01-01T00:00:00Z",
            },
            {
                "session_id": "ses-held",
                "tenant_id": "t1",
                "teacher_id": "tech",
                "status": "ENDED",
                "ended_at": "2000-01-01T00:00:00Z",
            },
        ]
    ).execute()
    mock_supabase.table("resource_projections").insert(
        {"resource_id": "r1", "session_id": "ses-old", "storage_path": "files/r1.pdf", "size_bytes": 10}
    ).execute()
    mock_supabase.table("answer_projections").insert(
        {"answer_id": "a1", "session_id": "ses-old", "participant_id": "u1", "storage_path": "files/a1.pdf", "byte_size": 20}
    ).execute()
    main.storage_service.upload_file("files/r1.pdf", b"x" * 10, "application/pdf", validate=False)
    main.storage_service.upload_file("files/a1.pdf", b"y" * 20, "application/pdf", validate=False)
    return mock_supabase


@pytest.mark.unit
def test_session_deletion_dry_run_reports_without_mutating(seeded):
    res = main.retention_service.execute_session_deletion("t1", "ses-old", dry_run=True)
    assert res["dry_run"] is True
    assert res["files_deleted"] == 2
    assert res["bytes_deleted"] == 30
    assert res["records_deleted"] == 2
    assert seeded.table("resource_projections").select("*").execute().data


@pytest.mark.unit
def test_session_deletion_executes_and_writes_tombstone(seeded):
    res = main.retention_service.execute_session_deletion("t1", "ses-old", actor_id="admin")
    assert res["status"] == "COMPLETED"
    assert res["files_deleted"] == 2
    assert seeded.table("resource_projections").select("*").execute().data == []
    assert seeded.table("answer_projections").select("*").execute().data == []
    tombstones = seeded.table("deletion_audit_tombstones").select("*").execute().data
    assert len(tombstones) == 1
    assert tombstones[0]["data_classes_deleted"]

    # Idempotent second run
    assert main.retention_service.execute_session_deletion("t1", "ses-old")["status"] == "COMPLETED"


@pytest.mark.unit
def test_session_deletion_blocked_by_hold(seeded):
    main.legal_hold_service.create_hold(
        tenant_id="t1",
        session_id="ses-old",
        reason="litigation",
        approver_id="admin",
        approver_email="a@b.c",
        expiry_or_review_date="2027-01-01",
    )
    res = main.retention_service.execute_session_deletion("t1", "ses-old")
    assert res["status"] == "BLOCKED_BY_HOLD"
    assert res["held_items"]
    assert seeded.table("resource_projections").select("*").execute().data  # untouched


@pytest.mark.unit
def test_participant_deletion_paths(seeded):
    blocked = main.retention_service.execute_participant_deletion(
        "t1", "u1", session_id="ses-old", dry_run=True
    )
    assert blocked["dry_run"] is True

    seeded.table("identity_embeddings").insert(
        {"user_id": "u1", "tenant_id": "t1", "created_at": "2026-08-20T10:00:00Z"}
    ).execute()
    dry = main.retention_service.execute_participant_deletion("t1", "u1", dry_run=True)
    assert dry["records_deleted"] >= 1
    assert seeded.table("identity_embeddings").select("*").execute().data

    full = main.retention_service.execute_participant_deletion("t1", "u1", session_id="ses-old")
    assert full["status"] == "COMPLETED"
    assert full["files_deleted"] == 1
    assert seeded.table("identity_embeddings").select("*").execute().data == []


@pytest.mark.unit
def test_participant_deletion_without_session_discovers_enrolments(seeded):
    seeded.table("session_participants").insert(
        {"session_id": "ses-old", "user_id": "u9", "tenant_id": "t1", "status": "ADMITTED"}
    ).execute()
    res = main.retention_service.execute_participant_deletion("t1", "u9", dry_run=True)
    assert res["dry_run"] is True


@pytest.mark.unit
def test_participant_deletion_blocked_by_hold(seeded):
    main.legal_hold_service.create_hold(
        tenant_id="t1",
        subject_id="u1",
        reason="case",
        approver_id="admin",
        approver_email="a@b.c",
        expiry_or_review_date="2027-01-01",
    )
    res = main.retention_service.execute_participant_deletion("t1", "u1", session_id="ses-old")
    assert res["status"] == "BLOCKED_BY_HOLD"


@pytest.mark.unit
def test_participant_deletion_skips_held_session_but_continues(seeded):
    seeded.table("session_participants").insert(
        [
            {"session_id": "ses-old", "user_id": "u5", "tenant_id": "t1", "status": "ADMITTED"},
            {"session_id": "ses-held", "user_id": "u5", "tenant_id": "t1", "status": "ADMITTED"},
        ]
    ).execute()
    main.legal_hold_service.create_hold(
        tenant_id="t1",
        session_id="ses-held",
        reason="case",
        approver_id="admin",
        approver_email="a@b.c",
        expiry_or_review_date="2027-01-01",
    )
    res = main.retention_service.execute_participant_deletion("t1", "u5")
    assert res["status"] == "COMPLETED"
    assert len(res["held_items"]) == 1


@pytest.mark.unit
def test_scheduled_cleanup_dry_run_and_execute(seeded):
    seeded.table("identity_embeddings").insert(
        {"user_id": "u-old", "tenant_id": "t1", "created_at": "2000-01-01T00:00:00Z"}
    ).execute()
    dry = main.retention_service.run_scheduled_cleanup(tenant_id="t1", dry_run=True)
    assert dry["dry_run"] is True
    assert dry["identity_artifacts_purged"] == 1
    assert dry["expired_sessions_processed"] == 2
    assert seeded.table("resource_projections").select("*").execute().data

    executed = main.retention_service.run_scheduled_cleanup(tenant_id="t1")
    assert executed["dry_run"] is False
    assert executed["identity_artifacts_purged"] == 1
    assert executed["expired_sessions_processed"] == 2
    assert executed["total_records_deleted"] >= 1
    assert seeded.table("resource_projections").select("*").execute().data == []


@pytest.mark.unit
def test_scheduled_cleanup_continues_when_session_scan_fails(seeded, monkeypatch):
    real_table = seeded.table

    def table(name):
        if name == "sessions":
            raise RuntimeError("scan failed")
        return real_table(name)

    monkeypatch.setattr(seeded, "table", table)
    res = main.retention_service.run_scheduled_cleanup(dry_run=True)
    assert res["expired_sessions_processed"] == 0


@pytest.mark.unit
def test_tombstone_hash_is_tenant_bound(monkeypatch):
    from privacy.retention_service import compute_tombstone_hash

    monkeypatch.setenv("TOMBSTONE_PEPPER_SECRET", "pepper")
    h1 = compute_tombstone_hash("t1", "session", "s1")
    h2 = compute_tombstone_hash("t2", "session", "s1")
    assert h1 != h2
    assert len(h1) == 64
