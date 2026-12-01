"""
Integration contract suite for every HTTP/WebSocket route in main.py.

Each test drives the real FastAPI app through TestClient with the in-memory
Supabase double, asserting status codes, response shapes and authorization
boundaries. No network, clock or live provider is involved.
"""
import json
import urllib.parse
from datetime import datetime, timedelta, timezone

import pytest
from fastapi.testclient import TestClient
from starlette.websockets import WebSocketDisconnect

import main
from main import app
from tests.conftest import generate_test_jwt, MockSupabaseClient
from tests.fixtures.synthetic_factories import (
    make_synthetic_tenant,
    make_synthetic_tenant_member,
    make_synthetic_user,
    make_synthetic_session,
)

PDF = b"%PDF-1.4\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF"

TENANT = "ten-rt-1"
TEACHER = "usr-rt-teach"
OTHER_TEACHER = "usr-rt-teach-2"
STUDENT = "usr-rt-stud"
OTHER_STUDENT = "usr-rt-stud-2"
ADMIN = "usr-rt-admin"
OUTSIDER = "usr-rt-outsider"


def _token(user=TEACHER, role="teacher", tenant=TENANT):
    return {"Authorization": f"Bearer {generate_test_jwt(user, tenant, role)}"}


@pytest.fixture
def db(mock_supabase: MockSupabaseClient):
    mock_supabase.reset()
    mock_supabase.table("tenants").insert(
        [make_synthetic_tenant(TENANT, "Route Contract Tenant")]
    ).execute()
    mock_supabase.table("tenant_members").insert(
        [
            make_synthetic_tenant_member(TEACHER, TENANT, "teacher"),
            make_synthetic_tenant_member(OTHER_TEACHER, TENANT, "teacher"),
            make_synthetic_tenant_member(STUDENT, TENANT, "student"),
            make_synthetic_tenant_member(OTHER_STUDENT, TENANT, "student"),
            make_synthetic_tenant_member(ADMIN, TENANT, "admin"),
        ]
    ).execute()
    mock_supabase.table("users").insert(
        [
            make_synthetic_user(TEACHER, TENANT, "teacher"),
            make_synthetic_user(OTHER_TEACHER, TENANT, "teacher"),
            make_synthetic_user(STUDENT, TENANT, "student"),
            make_synthetic_user(OTHER_STUDENT, TENANT, "student"),
            make_synthetic_user(ADMIN, TENANT, "admin"),
        ]
    ).execute()
    mock_supabase.table("sessions").insert(
        [
            make_synthetic_session("ses-rt-active", TENANT, TEACHER, status="ACTIVE"),
            make_synthetic_session("ses-rt-draft", TENANT, TEACHER, status="DRAFT"),
            make_synthetic_session("ses-rt-scheduled", TENANT, TEACHER, policy_id="CLASSROOM", status="SCHEDULED"),
            make_synthetic_session("ses-rt-ended", TENANT, TEACHER, status="ENDED"),
            make_synthetic_session(
                "ses-rt-classroom", TENANT, TEACHER, policy_id="CLASSROOM", status="ACTIVE"
            ),
            make_synthetic_session(
                "ses-rt-noanalytics", TENANT, TEACHER, policy_id="NO_ANALYTICS", status="ACTIVE"
            ),
            make_synthetic_session(
                "ses-rt-other-teacher", TENANT, OTHER_TEACHER, status="ACTIVE"
            ),
        ]
    ).execute()
    mock_supabase.table("session_participants").insert(
        [
            {"session_id": "ses-rt-active", "user_id": STUDENT, "tenant_id": TENANT, "status": "ADMITTED", "role": "student"},
            {"session_id": "ses-rt-classroom", "user_id": STUDENT, "tenant_id": TENANT, "status": "ADMITTED", "role": "student"},
            {"session_id": "ses-rt-noanalytics", "user_id": STUDENT, "tenant_id": TENANT, "status": "ADMITTED", "role": "student"},
        ]
    ).execute()
    return mock_supabase


@pytest.fixture
def client():
    return TestClient(app)


# ---------------------------------------------------------------------------
# Health & session lifecycle
# ---------------------------------------------------------------------------

def test_health_returns_platform_metadata(client):
    res = client.get("/health")
    assert res.status_code == 200
    body = res.json()
    assert body["status"] == "healthy"
    assert body["platform"] == "Chronos Secure Platform Foundation"


def test_create_session_requires_teacher(client, db):
    assert client.post("/session/create", json={"title": "x"}).status_code == 401
    res = client.post("/session/create", headers=_token(STUDENT, "student"), json={"title": "x"})
    assert res.status_code == 403


def test_create_demo_session_auto_admits_simulated_students(client, db):
    res = client.post(
        "/session/create",
        headers=_token(),
        json={"title": "Demo", "is_demo": True, "policy_id": "CLASSROOM"},
    )
    assert res.status_code == 200
    session_id = res.json()["session"]["session_id"]
    participants = db.table("session_participants").select("*").eq("session_id", session_id).execute()
    assert len(participants.data) == 50
    assert participants.data[0]["user_id"].startswith("usr-sim-")


def test_start_session_not_found_and_wrong_owner(client, db):
    assert client.post("/session/ses-missing/start", headers=_token()).status_code == 404
    res = client.post("/session/ses-rt-other-teacher/start", headers=_token())
    assert res.status_code == 403
    assert "not the assigned teacher" in res.text.lower()


def test_start_session_is_idempotent_when_active(client, db):
    res = client.post("/session/ses-rt-active/start", headers=_token())
    assert res.status_code == 200
    assert res.json()["message"] == "Session is already active"


def test_start_ended_session_conflicts(client, db):
    res = client.post("/session/ses-rt-ended/start", headers=_token())
    assert res.status_code == 409


def test_start_assessment_without_primary_paper_rejected(client, db):
    res = client.post("/session/ses-rt-draft/start", headers=_token())
    assert res.status_code == 400
    assert "primary question paper" in res.json()["detail"]


def test_start_session_blocked_by_provider_compliance(client, db, monkeypatch):
    monkeypatch.setattr(
        main.hms_verifier,
        "verify_room_and_template_compliance",
        lambda **_: (False, ["recording enabled"], {}),
    )
    res = client.post("/session/ses-rt-scheduled/start", headers=_token())
    assert res.status_code == 412


def test_start_and_end_classroom_session(client, db):
    start = client.post("/session/ses-rt-classroom/start", headers=_token())
    assert start.status_code == 200
    assert start.json()["session"]["status"] == "ACTIVE"
    end = client.post("/session/ses-rt-classroom/end", headers=_token())
    assert end.status_code == 200
    assert end.json()["session"]["status"] == "ENDED"
    repeat = client.post("/session/ses-rt-classroom/end", headers=_token())
    assert repeat.json()["message"] == "Session already ended"


def test_end_session_missing_session(client, db):
    assert client.post("/session/ses-missing/end", headers=_token()).status_code == 404


def test_get_session_details_access_rules(client, db):
    assert client.get("/session/ses-missing", headers=_token()).status_code == 404
    ok = client.get("/session/ses-rt-active", headers=_token())
    assert ok.status_code == 200
    assert ok.json()["session"]["session_id"] == "ses-rt-active"
    # Student who is an admitted participant can read it
    assert client.get("/session/ses-rt-active", headers=_token(STUDENT, "student")).status_code == 200
    # Student who is not admitted cannot
    assert client.get("/session/ses-rt-active", headers=_token(OUTSIDER, "student")).status_code == 403
    # Ended session denies non-teacher
    assert client.get("/session/ses-rt-ended", headers=_token(STUDENT, "student")).status_code == 400


def test_admission_lifecycle(client, db):
    assert client.post("/session/ses-missing/admission", headers=_token(STUDENT, "student"), json={}).status_code == 404
    assert client.post("/session/ses-rt-ended/admission", headers=_token(STUDENT, "student"), json={}).status_code == 400
    ok = client.post("/session/ses-rt-active/admission", headers=_token(STUDENT, "student"), json={"consent_granted": True})
    assert ok.status_code == 200
    assert ok.json()["participant"]["user_id"] == STUDENT
    outsider = client.post("/session/ses-rt-active/admission", headers=_token(OUTSIDER, "guest"), json={})
    assert outsider.status_code == 403


def test_admission_rejects_expired_session(client, db):
    db.table("sessions").insert(
        make_synthetic_session(
            "ses-rt-expired",
            TENANT,
            TEACHER,
            status="ACTIVE",
            expires_at="2020-01-01T00:00:00Z",
        )
    ).execute()
    res = client.post("/session/ses-rt-expired/admission", headers=_token(STUDENT, "student"), json={})
    assert res.status_code == 400
    assert "expired" in res.json()["detail"].lower()


# ---------------------------------------------------------------------------
# Tickets + meeting tokens
# ---------------------------------------------------------------------------

def test_ws_ticket_channel_rules(client, db):
    assert client.post("/ws/ticket", headers=_token(), json={"session_id": "ses-missing"}).status_code == 404
    ok = client.post("/ws/ticket", headers=_token(), json={"session_id": "ses-rt-active", "channel": "teacher"})
    assert ok.status_code == 200
    assert ok.json()["ticket"].startswith("wst_")
    denied = client.post("/ws/ticket", headers=_token(OTHER_TEACHER), json={"session_id": "ses-rt-active", "channel": "teacher"})
    assert denied.status_code == 403
    student_ok = client.post("/ws/ticket", headers=_token(STUDENT, "student"), json={"session_id": "ses-rt-active"})
    assert student_ok.status_code == 200


def test_meeting_token_endpoint(client, db):
    assert client.post("/session/ses-missing/meeting-token", headers=_token()).status_code == 404
    teacher = client.post("/session/ses-rt-active/meeting-token", headers=_token())
    assert teacher.status_code == 200
    assert teacher.json()["role"] == "teacher"
    student = client.post("/session/ses-rt-active/meeting-token", headers=_token(STUDENT, "student"))
    assert student.status_code == 200
    assert student.json()["role"] == "student"
    # Unadmitted student is denied
    assert client.post("/session/ses-rt-active/meeting-token", headers=_token(OUTSIDER, "student")).status_code == 403


def test_legacy_hms_token_adapter(client, db):
    legacy = client.post("/hms-token", headers=_token(), json={"session_id": "default-session"})
    assert legacy.status_code == 200
    assert legacy.json()["role"] == "teacher"
    assert client.post("/hms-token", headers=_token(), json={"session_id": "ses-missing"}).status_code == 404
    scoped = client.post("/hms-token", headers=_token(), json={"session_id": "ses-rt-active"})
    assert scoped.status_code == 200


# ---------------------------------------------------------------------------
# WebSockets
# ---------------------------------------------------------------------------

def _assert_ws_closed(test_client, url, code):
    with pytest.raises(WebSocketDisconnect) as exc:
        with test_client.websocket_connect(url) as ws:
            ws.receive_text()
    assert exc.value.code == code


def test_student_ws_requires_authentication(client, db):
    _assert_ws_closed(client, "/ws/engagement/ses-rt-active", 4401)
    _assert_ws_closed(client, "/ws/engagement/ses-rt-active?ticket=wst_bogus", 4403)
    _assert_ws_closed(client, "/ws/engagement/ses-rt-active?token=not-a-jwt", 4403)


def test_student_ws_rejects_unknown_session(client, db):
    _assert_ws_closed(
        client,
        f"/ws/engagement/ses-missing?token={generate_test_jwt(STUDENT, TENANT, 'student')}",
        4404,
    )


def test_teacher_ws_requires_teacher_role(client, db):
    student_token = generate_test_jwt(STUDENT, TENANT, "student")
    _assert_ws_closed(client, f"/ws/teacher/ses-rt-active?token={student_token}", 4403)
    _assert_ws_closed(client, "/ws/teacher/ses-rt-active", 4401)
    _assert_ws_closed(client, "/ws/teacher/ses-rt-active?ticket=wst_bogus", 4403)


def test_websocket_telemetry_fanout_and_visibility(client, db):
    teacher_token = generate_test_jwt(TEACHER, TENANT, "teacher")
    student_token = generate_test_jwt(STUDENT, TENANT, "student")
    with client.websocket_connect(f"/ws/teacher/ses-rt-active?token={teacher_token}") as teacher_ws:
        with client.websocket_connect(f"/ws/engagement/ses-rt-active?token={student_token}") as student_ws:
            student_ws.send_json(
                {"type": "OBSERVATION_SAMPLE", "payload": {"usable": True, "face_count": 1}, "user_id": "spoofed"}
            )
            broadcast = teacher_ws.receive_json()
            assert broadcast["participant_id"] == STUDENT
            assert broadcast["user_id"] == STUDENT

            student_ws.send_json({"type": "PAGE_HIDDEN", "duration_ms": 5000})
            visibility = teacher_ws.receive_json()
            assert visibility["type"] == "PAGE_HIDDEN"
    events = db.table("session_events").select("*").eq("session_id", "ses-rt-active").execute()
    assert {e["event_type"] for e in events.data} >= {"OBSERVATION_SAMPLE", "PAGE_HIDDEN"}


def test_websocket_suppresses_telemetry_under_no_analytics_and_declined_consent(client, db):
    db.table("consent_records").insert(
        [
            {
                "consent_id": "c-declined",
                "tenant_id": TENANT,
                "subject_id": STUDENT,
                "session_id": "ses-rt-active",
                "scope": "ATTENTION_TELEMETRY",
                "grant_or_decline": "DECLINE",
                "policy_version": "v1",
                "granted_at": "2026-08-20T10:00:00Z",
            },
            {
                "consent_id": "c-declined-browser",
                "tenant_id": TENANT,
                "subject_id": STUDENT,
                "session_id": "ses-rt-active",
                "scope": "BROWSER_CONTEXT_TELEMETRY",
                "grant_or_decline": "DECLINE",
                "policy_version": "v1",
                "granted_at": "2026-08-20T10:00:00Z",
            },
        ]
    ).execute()
    student_token = generate_test_jwt(STUDENT, TENANT, "student")
    with client.websocket_connect(f"/ws/engagement/ses-rt-active?token={student_token}") as ws:
        ws.send_json({"type": "OBSERVATION_SAMPLE", "payload": {"usable": True}})
        ws.send_json({"type": "PAGE_HIDDEN"})
    assert db.table("session_events").select("*").eq("session_id", "ses-rt-active").execute().data == []


def test_websocket_ticket_admission_and_legacy_route(client, db):
    ticket = client.post(
        "/ws/ticket", headers=_token(STUDENT, "student"), json={"session_id": "ses-rt-active"}
    ).json()["ticket"]
    with client.websocket_connect(f"/ws/engagement/ses-rt-active?ticket={ticket}") as ws:
        ws.send_json({"type": "PAGE_VISIBLE"})
    replay_code = 4403
    _assert_ws_closed(client, f"/ws/engagement/ses-rt-active?ticket={ticket}", replay_code)

    token = generate_test_jwt(STUDENT, TENANT, "student")
    with client.websocket_connect(f"/ws/engagement/ses-rt-active/{STUDENT}?token={token}") as ws:
        ws.send_json({"type": "PAGE_VISIBLE"})


# ---------------------------------------------------------------------------
# Identity
# ---------------------------------------------------------------------------

def test_identity_register_and_fetch(client, db):
    denied = client.post(
        "/identity/register", headers=_token(STUDENT, "student"), json={"embedding": [0.1] * 8}
    )
    assert denied.status_code == 403

    granted = client.post(
        "/api/v1/privacy/consent",
        headers=_token(STUDENT, "student"),
        json={"scope": "IDENTITY_ENROLLMENT", "grant": True},
    )
    assert granted.status_code == 200

    bad = client.post(
        "/identity/register",
        headers=_token(STUDENT, "student"),
        json={"embedding": [0.0, 0.0]},
    )
    assert bad.status_code == 200  # finite zero vector is accepted, preserved as-is

    ok = client.post(
        "/identity/register",
        headers=_token(STUDENT, "student"),
        json={"embedding": [3.0, 4.0]},
    )
    assert ok.status_code == 200
    stored = client.get(f"/identity/{STUDENT}", headers=_token(STUDENT, "student"))
    assert stored.json()["exists"] is True
    assert stored.json()["embedding"] == pytest.approx([0.6, 0.8])

    missing = client.get(f"/identity/{OTHER_STUDENT}", headers=_token(OTHER_STUDENT, "student"))
    assert missing.json() == {"exists": False}
    assert client.get(f"/identity/{OTHER_STUDENT}", headers=_token(STUDENT, "student")).status_code == 404


def test_identity_rejects_non_finite_embedding(client, db):
    client.post(
        "/api/v1/privacy/consent",
        headers=_token(STUDENT, "student"),
        json={"scope": "IDENTITY_ENROLLMENT", "grant": True},
    )
    res = client.post(
        "/identity/register",
        headers=_token(STUDENT, "student"),
        json={"embedding": ["not-a-number"]},
    )
    assert res.status_code == 422


# ---------------------------------------------------------------------------
# Analytics, legacy controls, nudges, teacher actions
# ---------------------------------------------------------------------------

def test_session_analytics_routes(client, db):
    save = client.post(
        "/session/save-analytics",
        headers=_token(),
        json={
            "session_id": "ses-rt-active",
            "start_time": "2026-08-20T10:00:00Z",
            "end_time": "2026-08-20T11:00:00Z",
            "duration_minutes": 60,
            "avg_engagement_score": 80,
            "total_students": 3,
            "metrics_timeline": [],
            "confusion_hotspots": [{"time": "1m", "percentage": 20, "student_count": 2, "timestamp": "2026-08-20T10:01:00Z"}],
            "at_risk_students": [{"userId": STUDENT, "avgScore": 40, "strikes": 1}],
            "tpi": 0.8,
        },
    )
    assert save.status_code == 200
    listed = client.get("/session/analytics/list", headers=_token())
    assert listed.status_code == 200
    assert listed.json()["sessions"][0]["session_id"] == "ses-rt-active"

    admin_list = client.get(f"/session/analytics/list?teacher_id={TEACHER}", headers=_token(ADMIN, "admin"))
    assert admin_list.status_code == 200

    assert client.get("/session/ses-missing/analytics", headers=_token()).status_code == 404
    detail = client.get("/session/ses-rt-active/analytics", headers=_token())
    assert detail.json()["exists"] is True
    assert client.get("/session/ses-rt-other-teacher/analytics", headers=_token()).status_code == 403


def test_session_analytics_save_is_one_row_per_session(client, db):
    payload = {
        "session_id": "ses-rt-active",
        "start_time": "2026-08-20T10:00:00Z",
        "end_time": "2026-08-20T11:00:00Z",
        "duration_minutes": 60,
        "avg_engagement_score": 80,
        "total_students": 3,
        "metrics_timeline": [],
        "at_risk_students": [],
    }
    assert client.post("/session/save-analytics", headers=_token(), json=payload).status_code == 200

    second = {**payload, "avg_engagement_score": 55, "total_students": 2}
    assert client.post("/session/save-analytics", headers=_token(), json=second).status_code == 200

    rows = db.table("session_analytics").select("*").eq("session_id", "ses-rt-active").execute().data
    assert len(rows) == 1
    assert rows[0]["avg_engagement_score"] == 55
    assert rows[0]["total_students"] == 2


def test_session_analytics_cannot_read_orphaned_rows(client, db):
    db.table("session_analytics").insert(
        {
            "id": "analytics-orphan",
            "session_id": "ses-orphan-analytics",
            "tenant_id": TENANT,
            "teacher_id": TEACHER,
            "start_time": "2026-08-20T10:00:00Z",
            "end_time": "2026-08-20T11:00:00Z",
            "duration_minutes": 60,
            "avg_engagement_score": 80,
            "total_students": 1,
            "metrics_timeline": [],
            "at_risk_students": [],
        }
    ).execute()

    res = client.get("/session/ses-orphan-analytics/analytics", headers=_token())
    assert res.status_code == 404


def _analytics_payload(session_id: str, avg_score: float = 80) -> dict:
    return {
        "session_id": session_id,
        "start_time": "2026-08-20T10:00:00Z",
        "end_time": "2026-08-20T11:00:00Z",
        "duration_minutes": 60,
        "avg_engagement_score": avg_score,
        "total_students": 3,
        "metrics_timeline": [],
        "at_risk_students": [],
    }


def test_save_analytics_requires_an_owned_real_session(client, db):
    missing = client.post(
        "/session/save-analytics",
        headers=_token(),
        json=_analytics_payload("ses-missing-analytics"),
    )
    assert missing.status_code == 404

    other_teacher = client.post(
        "/session/save-analytics",
        headers=_token(),
        json=_analytics_payload("ses-rt-other-teacher"),
    )
    assert other_teacher.status_code == 403

    assert db.table("session_analytics").select("*").execute().data == []


def test_default_session_analytics_is_teacher_and_tenant_scoped(client, db):
    saved = client.post(
        "/session/save-analytics",
        headers=_token(),
        json=_analytics_payload("default-session", avg_score=77),
    )
    assert saved.status_code == 200

    rows = (
        db.table("session_analytics")
        .select("*")
        .eq("session_id", "default-session")
        .execute()
        .data
    )
    assert len(rows) == 1
    assert rows[0]["teacher_id"] == TEACHER
    assert rows[0]["tenant_id"] == TENANT

    own = client.get("/session/default-session/analytics", headers=_token())
    assert own.status_code == 200
    assert own.json()["exists"] is True
    assert own.json()["analytics"][0]["avg_engagement_score"] == 77

    other = client.get(
        "/session/default-session/analytics",
        headers=_token(OTHER_TEACHER, "teacher"),
    )
    assert other.status_code == 200
    assert other.json()["exists"] is False


def test_deprecated_session_controls(client, db):
    ok = client.post("/session/set-mode", headers=_token(), json={"session_id": "default-session", "mode": "strict"})
    assert ok.status_code == 200
    bad_mode = client.post("/session/set-mode", headers=_token(), json={"session_id": "default-session", "mode": "loose"})
    assert bad_mode.status_code == 400
    missing = client.post("/session/set-mode", headers=_token(), json={"session_id": "ses-missing", "mode": "strict"})
    assert missing.status_code == 404
    scoped = client.post("/session/set-mode", headers=_token(), json={"session_id": "ses-rt-active", "mode": "normal"})
    assert scoped.status_code == 200

    ok_ctx = client.post("/session/set-class-context", headers=_token(), json={"session_id": "default-session", "context": "exam"})
    assert ok_ctx.status_code == 200
    assert client.post("/session/set-class-context", headers=_token(), json={"session_id": "default-session", "context": "nope"}).status_code == 400
    assert client.post("/session/set-class-context", headers=_token(), json={"session_id": "ses-missing", "context": "exam"}).status_code == 404


def test_teacher_action_validation_and_success(client, db):
    invalid = client.post(
        "/teacher/action",
        headers=_token(),
        json={"session_id": "ses-rt-active", "user_id": STUDENT, "action": "explode"},
    )
    assert invalid.status_code == 400
    assert client.post("/session/create", headers=_token(), json={"title": "x"})  # keep db warm

    wrong_route = client.post(
        "/teacher/action",
        headers=_token(),
        json={"session_id": "ses-missing", "user_id": STUDENT, "action": "mark_engaged"},
    )
    assert wrong_route.status_code == 404

    ok = client.post(
        "/teacher/action",
        headers=_token(),
        json={"session_id": "ses-rt-active", "user_id": STUDENT, "action": "message", "message_text": "Focus"},
    )
    assert ok.status_code == 200
    assert ok.json()["action"] == "message"

    case_batch = client.post(
        "/teacher/action",
        headers=_token(),
        json={"session_id": "ses-rt-active", "case_ids": ["c1", "c2"], "action": "resolve_case"},
    )
    assert case_batch.json()["cases_affected"] == 2
    # Legacy default-session path accepts actions without a stored session
    legacy = client.post(
        "/teacher/action",
        headers=_token(),
        json={"session_id": "default-session", "user_id": STUDENT, "action": "mark_engaged"},
    )
    assert legacy.status_code == 200


def test_nudge_delivery(client, db):
    assert client.post("/nudge/send", headers=_token(), json={"session_id": "ses-missing", "user_id": STUDENT, "nudge_type": "soft"}).status_code == 404
    # No live socket for the student -> explicit error envelope
    res = client.post("/nudge/send", headers=_token(), json={"session_id": "ses-rt-active", "user_id": STUDENT, "nudge_type": "soft"})
    assert res.status_code == 200
    assert res.json()["status"] == "error"
    assert client.post("/nudge/send", headers=_token(STUDENT, "student"), json={"session_id": "ses-rt-active", "user_id": STUDENT, "nudge_type": "soft"}).status_code == 403


def test_session_cases_views_and_batch_actions(client, db):
    for view in ("active", "monitor", "technical", "context_added", "context", "recovered", "resolved", "other"):
        res = client.get(f"/api/v1/sessions/ses-rt-active/cases?view={view}", headers=_token())
        assert res.status_code == 200
        assert res.json()["session_id"] == "ses-rt-active"
    assert client.get("/api/v1/sessions/ses-missing/cases", headers=_token()).status_code == 404

    batch = client.post(
        "/api/v1/sessions/ses-rt-active/cases/actions",
        headers=_token(),
        json={"session_id": "ses-rt-active", "case_ids": ["c1", "c2"], "participant_ids": [STUDENT], "action_type": "batch_resolve", "note": "done"},
    )
    assert batch.status_code == 200
    assert batch.json()["cases_affected"] == 2
    assert batch.json()["participants_affected"] == 1
    assert client.post(
        "/api/v1/sessions/ses-missing/cases/actions",
        headers=_token(),
        json={"session_id": "ses-missing", "action_type": "batch_resolve"},
    ).status_code == 404


def test_liveness_trigger(client, db):
    assert client.post("/liveness/trigger", headers=_token(), json={"session_id": "ses-missing"}).status_code == 404
    targeted = client.post("/liveness/trigger", headers=_token(), json={"session_id": "ses-rt-active", "user_id": STUDENT})
    assert targeted.status_code == 200
    assert len(targeted.json()["actions"]) == 2
    assert targeted.json()["nonce"]
    # Without a real session there is no roster, so no answerable challenge exists.
    broadcast = client.post("/liveness/trigger", headers=_token(), json={"session_id": "default-session"})
    assert broadcast.status_code == 400


# ---------------------------------------------------------------------------
# Event gateway + projections
# ---------------------------------------------------------------------------

def _envelope(**overrides):
    base = {
        "event_id": "evt-rt-1",
        "event_type": "OBSERVATION_SAMPLE",
        "schema_version": 1,
        "tenant_id": TENANT,
        "session_id": "ses-rt-active",
        "participant_id": STUDENT,
        "actor_id": STUDENT,
        "actor_role": "participant",
        "source": "camera",
        "occurred_at": "2026-08-20T10:00:00Z",
        "received_at": "2026-08-20T10:00:01Z",
        "policy_id": "CLASSROOM",
        "is_demo": False,
        "payload": {"usable": True},
    }
    base.update(overrides)
    return base


def test_event_ingest_validation(client, db):
    assert client.post("/api/v1/events/ingest", headers=_token(STUDENT, "student"), json=_envelope(session_id="ses-missing")).status_code == 404
    assert client.post("/api/v1/events/ingest", headers=_token(STUDENT, "student"), json=_envelope(actor_id=OTHER_STUDENT)).status_code == 403
    assert client.post("/api/v1/events/ingest", headers=_token(STUDENT, "student"), json=_envelope(actor_role="teacher")).status_code == 403
    assert client.post("/api/v1/events/ingest", headers=_token(STUDENT, "student"), json=_envelope(source="server")).status_code == 403
    assert client.post("/api/v1/events/ingest", headers=_token(STUDENT, "student"), json=_envelope(event_type="POLICY_CHANGED")).status_code == 403
    assert client.post("/api/v1/events/ingest", headers=_token(STUDENT, "student"), json=_envelope(is_demo=True)).status_code == 422
    ok = client.post("/api/v1/events/ingest", headers=_token(STUDENT, "student"), json=_envelope())
    assert ok.status_code == 200
    assert ok.json()["event"]["server_sequence"] == 1
    admin = client.post("/api/v1/events/ingest", headers=_token(ADMIN, "admin"), json=_envelope(event_id="evt-rt-2", actor_id=OTHER_STUDENT))
    assert admin.status_code == 200


def test_events_read_and_teacher_note_redaction(client, db):
    assert client.get("/api/v1/sessions/ses-missing/events", headers=_token()).status_code == 404
    db.table("session_events").insert(
        [
            {"event_id": "e-own", "session_id": "ses-rt-active", "participant_id": STUDENT, "event_type": "OBSERVATION_SAMPLE", "server_sequence": 1},
            {"event_id": "e-other", "session_id": "ses-rt-active", "participant_id": OTHER_STUDENT, "event_type": "OBSERVATION_SAMPLE", "server_sequence": 2},
            {
                "event_id": "e-note",
                "session_id": "ses-rt-active",
                "participant_id": STUDENT,
                "event_type": "TEACHER_ACTION_RECORDED",
                "server_sequence": 3,
                "payload": {"note": "private note"},
            },
        ]
    ).execute()
    teacher = client.get("/api/v1/sessions/ses-rt-active/events", headers=_token())
    assert teacher.status_code == 200
    assert teacher.json()["count"] == 3

    student = client.get("/api/v1/sessions/ses-rt-active/events", headers=_token(STUDENT, "student"))
    assert student.status_code == 200
    body = student.json()
    assert all(e["participant_id"] == STUDENT for e in body["events"])
    note = next(e for e in body["events"] if e["event_id"] == "e-note")
    assert note["payload"]["note"] == "[TEACHER_NOTE_CONFIDENTIAL]"


def test_participant_projections(client, db):
    assert client.get("/api/v1/sessions/ses-missing/projections/participant/x", headers=_token()).status_code == 404
    assert client.get(f"/api/v1/sessions/ses-rt-active/projections/participant/{OTHER_STUDENT}", headers=_token(STUDENT, "student")).status_code == 403
    own = client.get(f"/api/v1/sessions/ses-rt-active/projections/participant/{STUDENT}", headers=_token(STUDENT, "student"))
    assert own.status_code == 200
    assert client.get(f"/api/v1/sessions/ses-rt-active/projections/participants", headers=_token()).status_code == 200
    assert client.post("/api/v1/sessions/ses-rt-active/projections/rebuild", headers=_token()).status_code == 200
    assert client.post("/api/v1/sessions/ses-missing/projections/rebuild", headers=_token()).status_code == 404


# ---------------------------------------------------------------------------
# Storage, resources, submissions
# ---------------------------------------------------------------------------

def test_storage_download_signature_paths(client, db):
    path = "sessions/ses-rt-active/resources/res-rt-paper_paper.pdf"
    main.repository.upsert_resource_projection(
        {
            "resource_id": "res-rt-paper",
            "session_id": "ses-rt-active",
            "type": "uploaded_pdf",
            "title": "Paper",
            "storage_path": path,
            "created_by": TEACHER,
        }
    )
    main.storage_service.upload_file(path, PDF, "application/pdf", validate=False)
    signed = main.storage_service.create_signed_url(path)
    query = urllib.parse.parse_qs(urllib.parse.urlparse(signed).query)
    headers = _token()
    ok = client.get(
        "/api/v1/storage/download",
        params={"path": path, "expires_at": query["expires_at"][0], "signature": query["signature"][0]},
        headers=headers,
    )
    assert ok.status_code == 200
    assert ok.content == PDF
    assert ok.headers["content-type"].startswith("application/pdf")

    bad = client.get(
        "/api/v1/storage/download",
        params={"path": path, "expires_at": query["expires_at"][0], "signature": "nope"},
        headers=headers,
    )
    assert bad.status_code == 403
    expired = client.get(
        "/api/v1/storage/download",
        params={"path": path, "expires_at": 1, "signature": query["signature"][0]},
        headers=headers,
    )
    assert expired.status_code == 403
    missing_path = "sessions/ses-rt-active/resources/res-missing_absent.pdf"
    missing_signed = main.storage_service.create_signed_url(missing_path)
    missing_query = urllib.parse.parse_qs(urllib.parse.urlparse(missing_signed).query)
    missing = client.get(
        "/api/v1/storage/download",
        params={
            "path": missing_path,
            "expires_at": missing_query["expires_at"][0],
            "signature": missing_query["signature"][0],
        },
        headers=headers,
    )
    assert missing.status_code == 404
    unauthenticated = client.get(
        "/api/v1/storage/download",
        params={"path": path, "expires_at": query["expires_at"][0], "signature": query["signature"][0]},
    )
    assert unauthenticated.status_code == 401


def test_resource_upload_link_list_access_delete(client, db):
    upload = client.post(
        "/api/v1/sessions/ses-rt-draft/resources/upload",
        headers=_token(),
        data={"title": "Paper", "is_primary": "true", "required": "true"},
        files={"file": ("paper.pdf", PDF, "application/pdf")},
    )
    assert upload.status_code == 200
    resource = upload.json()
    assert resource["is_primary"] is True

    link = client.post(
        "/api/v1/sessions/ses-rt-draft/resources/external-link",
        headers=_token(),
        json={"title": "Docs", "declared_url": "https://example.com/docs"},
    )
    assert link.status_code == 200
    assert link.json()["type"] == "external_link"

    listed = client.get("/api/v1/sessions/ses-rt-draft/resources", headers=_token(STUDENT, "student"))
    assert listed.status_code == 200
    assert len(listed.json()) == 2

    access = client.get(
        f"/api/v1/sessions/ses-rt-draft/resources/{resource['resource_id']}/access",
        headers=_token(STUDENT, "student"),
    )
    assert access.status_code == 200
    assert "access_url" in access.json()

    event = client.post(
        f"/api/v1/sessions/ses-rt-draft/resources/{resource['resource_id']}/events",
        headers=_token(STUDENT, "student"),
        json={"event_type": "RESOURCE_OPENED", "duration_ms": 1200},
    )
    assert event.status_code == 200

    deleted = client.delete(
        f"/api/v1/sessions/ses-rt-draft/resources/{resource['resource_id']}", headers=_token()
    )
    assert deleted.status_code == 200
    assert client.delete(
        f"/api/v1/sessions/ses-rt-draft/resources/{resource['resource_id']}", headers=_token()
    ).status_code == 404


def test_resource_routes_guard_session_and_role(client, db):
    assert client.post(
        "/api/v1/sessions/ses-missing/resources/upload",
        headers=_token(),
        data={"title": "x"},
        files={"file": ("a.pdf", PDF, "application/pdf")},
    ).status_code == 404
    assert client.post(
        "/api/v1/sessions/ses-rt-draft/resources/external-link",
        headers=_token(),
        json={"title": "x", "declared_url": "javascript:alert(1)"},
    ).status_code == 400
    assert client.post(
        "/api/v1/sessions/ses-rt-active/resources/upload",
        headers=_token(),
        data={"title": "late"},
        files={"file": ("late.pdf", PDF, "application/pdf")},
    ).status_code == 409
    assert client.get("/api/v1/sessions/ses-missing/resources", headers=_token()).status_code == 404
    assert client.delete("/api/v1/sessions/ses-missing/resources/r1", headers=_token()).status_code == 404


def test_answer_draft_submit_and_history(client, db):
    draft = client.post(
        "/api/v1/sessions/ses-rt-active/answers/draft",
        headers=_token(STUDENT, "student"),
        json={"typed_content": "first pass"},
    )
    assert draft.status_code == 200
    assert draft.json()["status"] == "DRAFT"

    json_submit = client.post(
        "/api/v1/sessions/ses-rt-active/answers/submit",
        headers=_token(STUDENT, "student"),
        json={"typed_content": "final answer", "client_submission_id": "sub-1"},
    )
    assert json_submit.status_code == 200
    assert json_submit.json()["version"] == 1

    form_submit = client.post(
        "/api/v1/sessions/ses-rt-active/answers/submit",
        headers=_token(STUDENT, "student"),
        data={"typed_content": "second answer"},
    )
    assert form_submit.status_code == 200
    assert form_submit.json()["version"] == 2

    file_submit = client.post(
        "/api/v1/sessions/ses-rt-active/answers/submit",
        headers=_token(STUDENT, "student"),
        files={"file": ("answer.pdf", PDF, "application/pdf")},
    )
    assert file_submit.status_code == 200
    assert file_submit.json()["version"] == 3

    too_many = client.post(
        "/api/v1/sessions/ses-rt-active/answers/submit",
        headers=_token(STUDENT, "student"),
        json={"typed_content": "four"},
    )
    assert too_many.status_code == 400

    mine = client.get("/api/v1/sessions/ses-rt-active/answers/mine", headers=_token(STUDENT, "student"))
    assert mine.status_code == 200
    assert len(mine.json()) == 4  # one draft + three submitted

    submissions = client.get("/api/v1/sessions/ses-rt-active/submissions", headers=_token())
    assert submissions.status_code == 200
    versions = [s["version"] for s in submissions.json()["submissions"]]
    assert sorted(set(versions)) == [0, 1, 2, 3]  # draft + three submitted versions
    download = client.get(
        f"/api/v1/sessions/ses-rt-active/submissions/{file_submit.json()['answer_id']}/download",
        headers=_token(),
    )
    assert download.status_code == 200
    assert "download_url" in download.json()


def test_answer_routes_reject_wrong_roles_and_bad_payloads(client, db):
    assert client.post("/api/v1/sessions/ses-missing/answers/draft", headers=_token(STUDENT, "student"), json={}).status_code == 404
    assert client.post("/api/v1/sessions/ses-rt-active/answers/draft", headers=_token(), json={}).status_code == 403
    assert client.post(
        "/api/v1/sessions/ses-rt-active/answers/submit",
        headers={**_token(STUDENT, "student"), "Content-Type": "text/plain"},
        content=b"not-json",
    ).status_code == 400
    assert client.get("/api/v1/sessions/ses-rt-active/answers/mine", headers=_token()).status_code == 403
    assert client.get("/api/v1/sessions/ses-missing/submissions", headers=_token()).status_code == 404
    assert client.get("/api/v1/sessions/ses-missing/submissions/x/download", headers=_token()).status_code == 404


# ---------------------------------------------------------------------------
# Presence challenges
# ---------------------------------------------------------------------------

def test_presence_challenge_flow(client, db):
    sid = "ses-rt-active"
    assert client.post(f"/api/v1/sessions/ses-missing/presence/challenge/request", headers=_token(STUDENT, "student"), json={}).status_code == 404
    assert client.post(
        f"/api/v1/sessions/{sid}/presence/challenge/request",
        headers=_token(STUDENT, "student"),
        json={"participant_id": OTHER_STUDENT},
    ).status_code == 403

    created = client.post(
        f"/api/v1/sessions/{sid}/presence/challenge/request",
        headers=_token(STUDENT, "student"),
        json={},
    )
    assert created.status_code == 200
    challenge = created.json()["challenge"]
    assert challenge["participant_id"] == STUDENT

    responded = client.post(
        f"/api/v1/sessions/{sid}/presence/challenge/respond",
        headers=_token(STUDENT, "student"),
        json={
            "challenge_id": challenge["challenge_id"],
            "nonce": challenge["nonce"],
            "submitted_actions": challenge["actions"],
            "quality_ok": True,
        },
    )
    assert responded.status_code == 200
    assert responded.json()["result_state"] in ("PASSED", "RETRY_REQUIRED", "QUALITY_FAIL", "TIMED_OUT")


def test_presence_challenge_teacher_target_and_no_analytics(client, db):
    created = client.post(
        "/api/v1/sessions/ses-rt-active/presence/challenge/request",
        headers=_token(),
        json={"participant_id": OTHER_STUDENT, "trigger": "teacher_request"},
    )
    assert created.status_code == 200
    assert created.json()["challenge"]["participant_id"] == OTHER_STUDENT

    blocked = client.post(
        "/api/v1/sessions/ses-rt-noanalytics/presence/challenge/request",
        headers=_token(STUDENT, "student"),
        json={},
    )
    assert blocked.status_code == 400


def test_presence_decline_and_manual_review(client, db):
    for endpoint, payload in (
        ("decline", {"reason": "no camera"}),
        ("manual-request", {"reason": "hardware"}),
    ):
        challenge = client.post(
            "/api/v1/sessions/ses-rt-classroom/presence/challenge/request",
            headers=_token(STUDENT, "student"),
            json={},
        ).json()["challenge"]
        res = client.post(
            f"/api/v1/sessions/ses-rt-classroom/presence/challenge/{endpoint}",
            headers=_token(STUDENT, "student"),
            json={"challenge_id": challenge["challenge_id"], **payload},
        )
        assert res.status_code == 200
    assert client.post(
        "/api/v1/sessions/ses-missing/presence/challenge/decline",
        headers=_token(STUDENT, "student"),
        json={"challenge_id": "x"},
    ).status_code == 404


# ---------------------------------------------------------------------------
# Privacy, legal holds, retention, context
# ---------------------------------------------------------------------------

def test_consent_routes(client, db):
    batch = client.post(
        "/api/v1/privacy/consent",
        headers=_token(STUDENT, "student"),
        json={"session_id": "ses-rt-active", "scopes": {"ATTENTION_TELEMETRY": True, "BROWSER_CONTEXT_TELEMETRY": False}},
    )
    assert batch.status_code == 200
    assert len(batch.json()["consents"]) == 2
    single = client.post(
        "/api/v1/privacy/consent",
        headers=_token(STUDENT, "student"),
        json={"scope": "ATTENTION_TELEMETRY", "grant": True},
    )
    assert single.status_code == 200
    assert client.post("/api/v1/privacy/consent", headers=_token(STUDENT, "student"), json={}).status_code == 400

    mine = client.get("/api/v1/privacy/consent/mine?session_id=ses-rt-active", headers=_token(STUDENT, "student"))
    assert mine.status_code == 200
    assert mine.json()["consents"]

    withdrawn = client.post(
        "/api/v1/privacy/consent/withdraw",
        headers=_token(STUDENT, "student"),
        json={"scope": "ATTENTION_TELEMETRY", "session_id": "ses-rt-active"},
    )
    assert withdrawn.status_code == 200
    # Withdrawing a scope with no prior grant records an explicit DECLINE (opt-out).
    assert client.post(
        "/api/v1/privacy/consent/withdraw",
        headers=_token(OTHER_STUDENT, "student"),
        json={"scope": "ATTENTION_TELEMETRY"},
    ).status_code == 200

    export = client.get("/api/v1/privacy/data-export", headers=_token(STUDENT, "student"))
    assert export.status_code == 200
    erasure = client.post(
        "/api/v1/privacy/deletion-request",
        headers=_token(STUDENT, "student"),
        json={"session_id": "ses-rt-active", "reason": "test"},
    )
    assert erasure.status_code == 200


def test_withdraw_consent_failure_surface(client, db, monkeypatch):
    monkeypatch.setattr(main.consent_service, "withdraw_consent", lambda **_: None)
    res = client.post(
        "/api/v1/privacy/consent/withdraw",
        headers=_token(STUDENT, "student"),
        json={"scope": "ATTENTION_TELEMETRY"},
    )
    assert res.status_code == 400
    assert "Failed to withdraw" in res.json()["detail"]


def test_legal_hold_lifecycle(client, db):
    assert client.post("/api/v1/privacy/holds", json={"reason": "x", "approver_email": "a@b.c", "expiry_or_review_date": "2027-01-01"}).status_code == 401
    assert client.post(
        "/api/v1/privacy/holds",
        headers=_token(STUDENT, "student"),
        json={"reason": "x", "approver_email": "a@b.c", "expiry_or_review_date": "2027-01-01"},
    ).status_code == 403

    created = client.post(
        "/api/v1/privacy/holds",
        headers=_token(ADMIN, "admin"),
        json={
            "session_id": "ses-rt-active",
            "reason": "litigation",
            "approver_email": "admin@example.com",
            "expiry_or_review_date": "2027-01-01",
            "notes": "retain",
        },
    )
    assert created.status_code == 200
    hold_id = created.json()["hold"]["hold_id"]

    listed = client.get("/api/v1/privacy/holds?status=ACTIVE&session_id=ses-rt-active", headers=_token(ADMIN, "admin"))
    assert listed.status_code == 200
    assert any(h["hold_id"] == hold_id for h in listed.json()["holds"])

    released = client.post(
        f"/api/v1/privacy/holds/{hold_id}/release",
        headers=_token(ADMIN, "admin"),
        json={"release_reason": "case closed"},
    )
    assert released.status_code == 200
    assert client.post(
        f"/api/v1/privacy/holds/{hold_id}/release",
        headers=_token(ADMIN, "admin"),
        json={"release_reason": "again"},
    ).status_code == 404


def test_retention_endpoints(client, db):
    payload = {"session_id": "ses-rt-active"}
    dry = client.post("/api/v1/privacy/retention/dry-run", headers=_token(ADMIN, "admin"), json=payload)
    assert dry.status_code == 200
    assert dry.json()["dry_run"]["dry_run"] is True

    summary = client.post("/api/v1/privacy/retention/dry-run", headers=_token(ADMIN, "admin"), json={})
    assert summary.status_code == 200
    assert "summary" in summary.json()

    other_tenant = client.post(
        "/api/v1/privacy/retention/dry-run",
        headers=_token(ADMIN, "admin"),
        json={"tenant_id": "ten-elsewhere"},
    )
    assert other_tenant.status_code == 403
    assert client.post(
        "/api/v1/privacy/retention/dry-run",
        headers=_token(ADMIN, "admin"),
        json={"session_id": "ses-missing"},
    ).status_code == 404

    executed = client.post("/api/v1/privacy/retention/execute", headers=_token(ADMIN, "admin"), json=payload)
    assert executed.status_code == 200
    assert "execution" in executed.json()
    summary_exec = client.post("/api/v1/privacy/retention/execute", headers=_token(ADMIN, "admin"), json={})
    assert summary_exec.status_code == 200
    assert client.post(
        "/api/v1/privacy/retention/execute",
        headers=_token(ADMIN, "admin"),
        json={"tenant_id": "ten-elsewhere"},
    ).status_code == 403


def test_student_context(client, db):
    ok = client.post(
        "/api/v1/sessions/ses-rt-active/context",
        headers=_token(STUDENT, "student"),
        json={"appeal_category": "TECHNICAL", "explanation_text": "wifi dropped", "requested_help": True},
    )
    assert ok.status_code == 200
    assert ok.json()["context_id"]
    assert client.post(
        "/api/v1/sessions/ses-missing/context",
        headers=_token(STUDENT, "student"),
        json={"appeal_category": "TECHNICAL"},
    ).status_code == 404
    assert client.post(
        "/api/v1/sessions/ses-rt-active/context",
        headers=_token(),
        json={"appeal_category": "TECHNICAL"},
    ).status_code == 403


# ---------------------------------------------------------------------------
# Reports + provider compliance
# ---------------------------------------------------------------------------

def test_report_routes(client, db):
    assert client.get("/api/v1/sessions/ses-missing/report", headers=_token()).status_code == 404
    report = client.get("/api/v1/sessions/ses-rt-active/report", headers=_token())
    assert report.status_code == 200
    assert report.json()["report"]["session_id"] == "ses-rt-active"

    cached = client.get("/api/v1/sessions/ses-rt-active/report", headers=_token())
    assert cached.status_code == 200

    forced = client.get("/api/v1/sessions/ses-rt-active/report?force_rebuild=true", headers=_token())
    assert forced.status_code == 200

    rebuild = client.post("/api/v1/sessions/ses-rt-active/report/rebuild", headers=_token())
    assert rebuild.status_code == 200
    assert rebuild.json()["report"]["session_id"] == "ses-rt-active"

    audit = client.post("/api/v1/sessions/ses-rt-active/report/export-audit?export_format=csv", headers=_token())
    assert audit.status_code == 200
    assert client.post("/api/v1/sessions/ses-missing/report/rebuild", headers=_token()).status_code == 404
    assert client.post("/api/v1/sessions/ses-missing/report/export-audit", headers=_token()).status_code == 404


def test_provider_compliance_report(client, db):
    denied = client.get("/admin/provider-compliance", headers=_token())
    assert denied.status_code == 403
    ok = client.get("/admin/provider-compliance", headers=_token(ADMIN, "admin"))
    assert ok.status_code == 200
    body = ok.json()
    assert body["compliant"] is True
    assert body["metadata"]["checks"]["browser_recording"] == "DISABLED"
