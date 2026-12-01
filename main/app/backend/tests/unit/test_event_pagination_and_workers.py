"""
Event sequencing and long-session contracts (audit findings 13, 17).
"""
import pytest

import main
from repository import ChronosDomainRepository
from tests.conftest import MockSupabaseClient, generate_test_jwt


@pytest.mark.unit
def test_insert_does_not_send_server_sequence(mock_supabase: MockSupabaseClient, monkeypatch):
    repo = ChronosDomainRepository(mock_supabase)
    inserted = []
    real_table = mock_supabase.table

    class InsertSpy:
        def __init__(self, builder):
            self._builder = builder

        def __getattr__(self, name):
            return getattr(self._builder, name)

        def insert(self, data):
            inserted.append(dict(data))
            return self._builder.insert(data)

    def table(name):
        builder = real_table(name)
        return InsertSpy(builder) if name == "session_events" else builder

    monkeypatch.setattr(mock_supabase, "table", table)

    repo.append_event(
        {"event_id": "evt-no-seq", "session_id": "ses-seq", "event_type": "OBSERVATION_SAMPLE"}
    )

    assert inserted
    assert "server_sequence" not in inserted[0]


@pytest.mark.unit
def test_fifty_thousand_and_one_events_are_all_replayed(mock_supabase: MockSupabaseClient):
    mock_supabase.reset()
    session_id = "ses-long"
    mock_supabase.table("sessions").insert(
        {
            "session_id": session_id,
            "tenant_id": "ten-long",
            "teacher_id": "usr-teacher",
            "status": "ENDED",
            "started_at": "2026-08-20T10:00:00Z",
            "ended_at": "2026-08-20T11:00:00Z",
        }
    ).execute()
    mock_supabase.table("session_events").insert(
        [
            {
                "event_id": f"evt-{i}",
                "server_sequence": i,
                "tenant_id": "ten-long",
                "session_id": session_id,
                "participant_id": "usr-long",
                "event_type": "OBSERVATION_SAMPLE",
                "occurred_at": "2026-08-20T10:00:00Z",
                "payload": {"usable": True},
            }
            for i in range(1, 50002)
        ]
    ).execute()

    repo = main.repository
    assert len(repo.get_session_events(session_id)) == 50001

    result = repo.rebuild_projections_for_session(session_id)
    assert result["replayed_events_count"] == 50001


@pytest.mark.unit
def test_events_endpoint_returns_next_sequence_when_truncated(
    test_client, mock_supabase: MockSupabaseClient
):
    mock_supabase.reset()
    session_id = "ses-endpoint-page"
    tenant_id = "ten-page"
    teacher_id = "usr-teacher-page"
    mock_supabase.table("sessions").insert(
        {
            "session_id": session_id,
            "tenant_id": tenant_id,
            "teacher_id": teacher_id,
            "status": "ACTIVE",
        }
    ).execute()
    mock_supabase.table("session_events").insert(
        [
            {
                "event_id": f"evt-page-{i}",
                "server_sequence": i,
                "tenant_id": tenant_id,
                "session_id": session_id,
                "event_type": "OBSERVATION_SAMPLE",
                "occurred_at": "2026-08-20T10:00:00Z",
                "payload": {},
            }
            for i in range(1, 4)
        ]
    ).execute()

    token = generate_test_jwt(user_id=teacher_id, tenant_id=tenant_id, role="teacher")
    res = test_client.get(
        f"/api/v1/sessions/{session_id}/events?limit=2",
        headers={"Authorization": f"Bearer {token}"},
    )

    assert res.status_code == 200
    body = res.json()
    assert body["count"] == 2
    assert body["next_sequence"] == 3

    rest = test_client.get(
        f"/api/v1/sessions/{session_id}/events?limit=2&since_sequence={body['next_sequence']}",
        headers={"Authorization": f"Bearer {token}"},
    )
    assert rest.status_code == 200
    assert [e["server_sequence"] for e in rest.json()["events"]] == [3]
    assert rest.json()["next_sequence"] is None


@pytest.mark.unit
def test_multi_worker_guard_fails_fast(monkeypatch):
    monkeypatch.delenv("WEB_CONCURRENCY", raising=False)
    monkeypatch.delenv("UVICORN_WORKERS", raising=False)
    monkeypatch.setenv("WEB_CONCURRENCY", "2")

    with pytest.raises(RuntimeError, match="one worker"):
        main._enforce_single_worker()


@pytest.mark.unit
def test_multi_worker_guard_allows_one_worker(monkeypatch):
    monkeypatch.setenv("WEB_CONCURRENCY", "1")
    monkeypatch.delenv("UVICORN_WORKERS", raising=False)
    main._enforce_single_worker()
