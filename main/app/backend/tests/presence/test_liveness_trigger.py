"""
Liveness trigger must create a real Active Presence challenge (audit finding 7).
"""
import pytest

import main
from presence import challenge_manager
from tests.conftest import MockSupabaseClient, generate_test_jwt


@pytest.fixture(autouse=True)
def reset_presence_state():
    challenge_manager.reset_state_for_tests()
    yield
    challenge_manager.reset_state_for_tests()


@pytest.mark.contract
def test_liveness_trigger_nonce_can_be_answered(
    test_client, mock_supabase: MockSupabaseClient
):
    mock_supabase.reset()
    session_id = "ses-liveness"
    tenant_id = "ten-liveness"
    teacher_id = "usr-teacher-live"
    student_id = "usr-student-live"

    mock_supabase.table("sessions").insert(
        {
            "session_id": session_id,
            "tenant_id": tenant_id,
            "teacher_id": teacher_id,
            "status": "ACTIVE",
            "policy_id": "SUPERVISED_ASSESSMENT",
            "started_at": "2026-08-20T10:00:00Z",
        }
    ).execute()
    mock_supabase.table("session_participants").insert(
        {
            "session_id": session_id,
            "user_id": student_id,
            "tenant_id": tenant_id,
            "role": "student",
            "status": "ADMITTED",
        }
    ).execute()

    teacher_token = generate_test_jwt(user_id=teacher_id, tenant_id=tenant_id, role="teacher")
    student_token = generate_test_jwt(user_id=student_id, tenant_id=tenant_id, role="student")

    trigger = test_client.post(
        "/liveness/trigger",
        headers={"Authorization": f"Bearer {teacher_token}"},
        json={"session_id": session_id, "user_id": student_id},
    )
    assert trigger.status_code == 200
    challenge = trigger.json()
    assert challenge["challenge_id"]
    assert challenge["nonce"]
    assert len(challenge["actions"]) == 2

    response = test_client.post(
        f"/api/v1/sessions/{session_id}/presence/challenge/respond",
        headers={"Authorization": f"Bearer {student_token}"},
        json={
            "challenge_id": challenge["challenge_id"],
            "nonce": challenge["nonce"],
            "submitted_actions": challenge["actions"],
            "quality_ok": True,
            "is_neutral_baseline_held": True,
            "is_return_to_neutral_held": True,
        },
    )

    assert response.status_code == 200
    assert response.json()["result_state"] == "PASSED"

    events = (
        mock_supabase.table("session_events")
        .select("*")
        .eq("session_id", session_id)
        .execute()
        .data
    )
    assert any(e["event_type"] == "ACTIVE_PRESENCE_REQUESTED" for e in events)
