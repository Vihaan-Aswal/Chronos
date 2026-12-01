"""
Erasure and legal-hold contracts (audit findings 10, 11).

The old purge path counted a synthetic row for every table even when nothing was
deleted, and a hold that named a single data class did not block session removal.
"""
import pytest

import main
from tests.conftest import MockSupabaseClient


@pytest.mark.privacy
def test_hold_on_one_data_class_blocks_all_or_nothing_session_deletion(
    mock_supabase: MockSupabaseClient,
):
    mock_supabase.reset()
    mock_supabase.table("sessions").insert(
        {
            "session_id": "ses-held-class",
            "tenant_id": "ten-erase",
            "teacher_id": "usr-teacher",
            "status": "ENDED",
        }
    ).execute()
    main.legal_hold_service.create_hold(
        tenant_id="ten-erase",
        session_id="ses-held-class",
        reason="Telemetry preservation order",
        approver_id="usr-admin",
        approver_email="legal@example.com",
        expiry_or_review_date="2030-01-01T00:00:00Z",
        data_classes=["TELEMETRY"],
    )

    result = main.retention_service.execute_session_deletion(
        tenant_id="ten-erase",
        session_id="ses-held-class",
        actor_id="usr-admin",
    )

    assert result["status"] == "BLOCKED_BY_HOLD"
    assert result["held_items"]


@pytest.mark.privacy
def test_successful_session_purge_reports_only_rows_actually_deleted(
    mock_supabase: MockSupabaseClient,
):
    mock_supabase.reset()
    mock_supabase.table("sessions").insert(
        {
            "session_id": "ses-purge-count",
            "tenant_id": "ten-erase",
            "teacher_id": "usr-teacher",
            "status": "ENDED",
        }
    ).execute()
    mock_supabase.table("session_events").insert(
        [
            {"event_id": "e1", "session_id": "ses-purge-count", "event_type": "OBSERVATION_SAMPLE"},
            {"event_id": "e2", "session_id": "ses-purge-count", "event_type": "OBSERVATION_SAMPLE"},
        ]
    ).execute()
    mock_supabase.table("finalized_windows").insert(
        {"window_id": "w1", "session_id": "ses-purge-count", "participant_id": "usr-1"}
    ).execute()

    result = main.retention_service.execute_session_deletion(
        tenant_id="ten-erase",
        session_id="ses-purge-count",
        actor_id="usr-admin",
    )

    assert result["status"] == "COMPLETED"
    assert result["records_deleted"] == 3
    assert mock_supabase.table("session_events").select("*").execute().data == []
    assert mock_supabase.table("finalized_windows").select("*").execute().data == []


@pytest.mark.privacy
def test_failed_delete_is_not_reported_as_success(
    mock_supabase: MockSupabaseClient, monkeypatch
):
    mock_supabase.reset()
    mock_supabase.table("sessions").insert(
        {
            "session_id": "ses-purge-fail",
            "tenant_id": "ten-erase",
            "teacher_id": "usr-teacher",
            "status": "ENDED",
        }
    ).execute()
    real_table = mock_supabase.table

    def table(name):
        if name == "session_events":
            raise RuntimeError("event delete denied")
        return real_table(name)

    monkeypatch.setattr(mock_supabase, "table", table)

    result = main.retention_service.execute_session_deletion(
        tenant_id="ten-erase",
        session_id="ses-purge-fail",
        actor_id="usr-admin",
    )

    assert result["status"] == "FAILED"
    assert result["failure_reason"]
    assert mock_supabase.table("deletion_audit_tombstones").select("*").execute().data == []


@pytest.mark.privacy
def test_failed_expire_marks_deletion_failed_and_skips_tombstone(
    mock_supabase: MockSupabaseClient, monkeypatch
):
    mock_supabase.reset()
    mock_supabase.table("sessions").insert(
        {
            "session_id": "ses-expire-fail",
            "tenant_id": "ten-erase",
            "teacher_id": "usr-teacher",
            "status": "ENDED",
        }
    ).execute()
    monkeypatch.setattr(main.repository, "expire_session", lambda *_args: False)

    result = main.retention_service.execute_session_deletion(
        tenant_id="ten-erase",
        session_id="ses-expire-fail",
        actor_id="usr-admin",
    )

    assert result["status"] == "FAILED"
    assert "expired" in result["failure_reason"].lower()
    assert mock_supabase.table("deletion_audit_tombstones").select("*").execute().data == []


@pytest.mark.privacy
def test_scheduled_cleanup_purges_analytics_and_is_idempotent(
    mock_supabase: MockSupabaseClient,
):
    mock_supabase.reset()
    mock_supabase.table("sessions").insert(
        {
            "session_id": "ses-scheduled",
            "tenant_id": "ten-erase",
            "teacher_id": "usr-teacher",
            "status": "ENDED",
            "ended_at": "2000-01-01T00:00:00Z",
        }
    ).execute()
    mock_supabase.table("session_analytics").insert(
        {
            "id": "analytics-scheduled",
            "session_id": "ses-scheduled",
            "tenant_id": "ten-erase",
            "teacher_id": "usr-teacher",
            "start_time": "2000-01-01T00:00:00Z",
            "end_time": "2000-01-01T01:00:00Z",
            "duration_minutes": 60,
            "avg_engagement_score": 80,
            "total_students": 2,
            "metrics_timeline": [],
            "at_risk_students": [],
        }
    ).execute()

    first = main.retention_service.run_scheduled_cleanup(
        tenant_id="ten-erase", dry_run=False
    )
    assert first["expired_sessions_processed"] == 1
    assert first["failed_sessions"] == 0
    assert mock_supabase.table("session_analytics").select("*").execute().data == []
    session = mock_supabase.table("sessions").select("*").eq(
        "session_id", "ses-scheduled"
    ).execute().data[0]
    assert session["status"] == "EXPIRED"
    assert len(mock_supabase.table("deletion_audit_tombstones").select("*").execute().data) == 1

    second = main.retention_service.run_scheduled_cleanup(
        tenant_id="ten-erase", dry_run=False
    )
    assert second["expired_sessions_processed"] == 0
    assert len(mock_supabase.table("deletion_audit_tombstones").select("*").execute().data) == 1


@pytest.mark.privacy
def test_participant_erasure_removes_aggregates_and_scrubs_analytics(
    mock_supabase: MockSupabaseClient,
):
    mock_supabase.reset()
    session_id = "ses-participant-erasure"
    tenant_id = "ten-erase"
    mock_supabase.table("sessions").insert(
        {
            "session_id": session_id,
            "tenant_id": tenant_id,
            "teacher_id": "usr-teacher",
            "status": "ENDED",
        }
    ).execute()
    mock_supabase.table("report_read_models").insert(
        {
            "session_id": session_id,
            "tenant_id": tenant_id,
            "report": {"session_id": session_id},
            "generated_at": "2026-08-20T10:00:00Z",
        }
    ).execute()
    mock_supabase.table("session_summaries").insert(
        {"session_id": session_id, "tenant_id": tenant_id}
    ).execute()
    mock_supabase.table("session_analytics").insert(
        {
            "id": "analytics-erasure",
            "session_id": session_id,
            "tenant_id": tenant_id,
            "teacher_id": "usr-teacher",
            "metrics_timeline": [
                {
                    "studentCount": 2,
                    "students": {
                        "usr-erase-me": {"score": 20},
                        "usr-keep-me": {"score": 90},
                    },
                }
            ],
            "at_risk_students": [
                {"userId": "usr-erase-me", "avgScore": 20},
                {"user_id": "usr-keep-me", "avg_score": 90},
            ],
        }
    ).execute()

    result = main.retention_service.execute_participant_deletion(
        tenant_id=tenant_id,
        subject_id="usr-erase-me",
        session_id=session_id,
        actor_id="usr-admin",
    )

    assert result["status"] == "COMPLETED"
    assert mock_supabase.table("report_read_models").select("*").execute().data == []
    assert mock_supabase.table("session_summaries").select("*").execute().data == []
    analytics = mock_supabase.table("session_analytics").select("*").execute().data
    assert len(analytics) == 1
    assert "usr-erase-me" not in analytics[0]["metrics_timeline"][0]["students"]
    assert analytics[0]["metrics_timeline"][0]["students"]["usr-keep-me"]["score"] == 90
    assert [s.get("userId") or s.get("user_id") for s in analytics[0]["at_risk_students"]] == [
        "usr-keep-me"
    ]
