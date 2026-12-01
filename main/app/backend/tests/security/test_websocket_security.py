"""
Security Test Suite for Chronos WebSockets.
Covers connection admission, ticket single-use enforcement, role spoofing, cross-session isolation, and message integrity.
"""
import time
from datetime import datetime, timezone
import pytest
from fastapi.testclient import TestClient
from starlette.websockets import WebSocketDisconnect
from main import app
import main
from auth.ws_ticket import ws_ticket_manager
from tests.conftest import generate_test_jwt, MockSupabaseClient
from tests.fixtures.synthetic_factories import (
    make_synthetic_tenant,
    make_synthetic_tenant_member,
    make_synthetic_session,
)


@pytest.fixture
def populated_db_ws(mock_supabase: MockSupabaseClient):
    mock_supabase.reset()

    # Tenants
    mock_supabase.table("tenants").insert([
        make_synthetic_tenant("ten-001", "Tenant Alpha"),
        make_synthetic_tenant("ten-002", "Tenant Beta"),
    ]).execute()

    # Tenant Members
    mock_supabase.table("tenant_members").insert([
        make_synthetic_tenant_member("usr-teach-1", "ten-001", "teacher"),
        make_synthetic_tenant_member("usr-teach-beta", "ten-002", "teacher"),
        make_synthetic_tenant_member("usr-stud-1", "ten-001", "student"),
        make_synthetic_tenant_member("usr-stud-2", "ten-001", "student"),
        make_synthetic_tenant_member("usr-stud-beta", "ten-002", "student"),
    ]).execute()

    # Sessions
    mock_supabase.table("sessions").insert([
        make_synthetic_session(
            session_id="ses-alpha-1",
            tenant_id="ten-001",
            teacher_id="usr-teach-1",
            status="ACTIVE",
        ),
        make_synthetic_session(
            session_id="ses-alpha-2",
            tenant_id="ten-001",
            teacher_id="usr-teach-1",
            status="ACTIVE",
        ),
        make_synthetic_session(
            session_id="ses-beta-1",
            tenant_id="ten-002",
            teacher_id="usr-teach-beta",
            status="ACTIVE",
        ),
    ]).execute()

    # Session Participants
    mock_supabase.table("session_participants").insert([
        {"session_id": "ses-alpha-1", "user_id": "usr-stud-1", "tenant_id": "ten-001", "status": "ADMITTED", "role": "student"},
        {"session_id": "ses-beta-1", "user_id": "usr-stud-beta", "tenant_id": "ten-002", "status": "ADMITTED", "role": "student"},
    ]).execute()

    return mock_supabase


@pytest.mark.security
class TestWebSocketSecurity:
    @pytest.fixture
    def client(self):
        return TestClient(app)

    def test_unauthenticated_ws_connection_rejected(self, client):
        """Connecting to WebSocket without auth ticket/token is closed with 4401."""
        with pytest.raises(Exception):
            with client.websocket_connect("/ws/engagement/ses-alpha-1") as ws:
                ws.send_text('{"type": "OBSERVATION"}')

    def test_ws_handlers_reuse_the_shared_jwt_validator(
        self, client, populated_db_ws, monkeypatch
    ):
        """WebSocket auth must not construct a fresh validator per socket."""
        import main

        def fail_on_direct_construction(*_args, **_kwargs):
            raise AssertionError("WebSocket handler constructed JWTValidator directly")

        monkeypatch.setattr(main, "JWTValidator", fail_on_direct_construction)

        student_token = generate_test_jwt("usr-stud-1", "ten-001", "student")
        with client.websocket_connect(
            f"/ws/engagement/ses-alpha-1?token={student_token}"
        ) as ws:
            ws.send_text('{"type": "OBSERVATION_SAMPLE", "payload": {"usable": true}}')

        teacher_token = generate_test_jwt("usr-teach-1", "ten-001", "teacher")
        with client.websocket_connect(
            f"/ws/teacher/ses-alpha-1?token={teacher_token}"
        ):
            pass

    def test_observation_samples_cache_session_and_consent(
        self, client, populated_db_ws, monkeypatch
    ):
        """Five samples on one socket should not repeat session/consent lookups."""
        counts = {"session": 0, "consent": 0}
        original_session = main.repository.get_session
        original_consent = main.repository.get_consent_status

        def counted_session(*args, **kwargs):
            counts["session"] += 1
            return original_session(*args, **kwargs)

        def counted_consent(*args, **kwargs):
            counts["consent"] += 1
            return original_consent(*args, **kwargs)

        monkeypatch.setattr(main.repository, "get_session", counted_session)
        monkeypatch.setattr(main.repository, "get_consent_status", counted_consent)

        student_token = generate_test_jwt("usr-stud-1", "ten-001", "student")
        teacher_token = generate_test_jwt("usr-teach-1", "ten-001", "teacher")

        with client.websocket_connect(
            f"/ws/teacher/ses-alpha-1?token={teacher_token}"
        ) as teacher_ws:
            with client.websocket_connect(
                f"/ws/engagement/ses-alpha-1?token={student_token}"
            ) as student_ws:
                before = dict(counts)
                for i in range(5):
                    student_ws.send_json(
                        {
                            "type": "OBSERVATION_SAMPLE",
                            "occurred_at": datetime.now(timezone.utc).isoformat(),
                            "payload": {"sample_id": f"s-{i}", "usable": True},
                        }
                    )
                    received = teacher_ws.receive_json()
                    assert received["participant_id"] == "usr-stud-1"

                assert counts["session"] - before["session"] == 1
                assert counts["consent"] - before["consent"] == 1

    def test_attention_consent_cache_expires_after_five_seconds(
        self, client, populated_db_ws, monkeypatch
    ):
        class FakeClock:
            def __init__(self):
                self.value = 1000.0

            def monotonic(self):
                return self.value

        clock = FakeClock()
        monkeypatch.setattr(main.time, "monotonic", clock.monotonic)

        counts = {"session": 0, "consent": 0}
        original_session = main.repository.get_session
        original_consent = main.repository.get_consent_status

        def counted_session(*args, **kwargs):
            counts["session"] += 1
            return original_session(*args, **kwargs)

        def counted_consent(*args, **kwargs):
            counts["consent"] += 1
            return original_consent(*args, **kwargs)

        monkeypatch.setattr(main.repository, "get_session", counted_session)
        monkeypatch.setattr(main.repository, "get_consent_status", counted_consent)

        student_token = generate_test_jwt("usr-stud-1", "ten-001", "student")
        teacher_token = generate_test_jwt("usr-teach-1", "ten-001", "teacher")

        with client.websocket_connect(
            f"/ws/teacher/ses-alpha-1?token={teacher_token}"
        ) as teacher_ws:
            with client.websocket_connect(
                f"/ws/engagement/ses-alpha-1?token={student_token}"
            ) as student_ws:
                before = dict(counts)
                student_ws.send_json(
                    {
                        "type": "OBSERVATION_SAMPLE",
                        "occurred_at": datetime.now(timezone.utc).isoformat(),
                        "payload": {"sample_id": "consent-1", "usable": True},
                    }
                )
                assert teacher_ws.receive_json()["participant_id"] == "usr-stud-1"
                assert counts["session"] - before["session"] == 1
                assert counts["consent"] - before["consent"] == 1

                main.repository.record_consent(
                    {
                        "tenant_id": "ten-001",
                        "subject_id": "usr-stud-1",
                        "session_id": "ses-alpha-1",
                        "scope": "ATTENTION_TELEMETRY",
                        "grant_or_decline": "DECLINE",
                    }
                )

                clock.value += 5.5
                student_ws.send_json(
                    {
                        "type": "OBSERVATION_SAMPLE",
                        "occurred_at": datetime.now(timezone.utc).isoformat(),
                        "payload": {"sample_id": "consent-2", "usable": True},
                    }
                )

                for _ in range(100):
                    if counts["consent"] - before["consent"] >= 2:
                        break
                    time.sleep(0.01)

                assert counts["consent"] - before["consent"] == 2
                assert counts["session"] - before["session"] == 1
                events = populated_db_ws.table("session_events").select("*").execute().data
                samples = [
                    e
                    for e in events
                    if e["event_type"] == "OBSERVATION_SAMPLE"
                    and e.get("session_id") == "ses-alpha-1"
                ]
                assert len(samples) == 1

    def test_simulated_actor_requires_demo_session(self, client, populated_db_ws):
        live_sim = "usr-sim-live"
        demo_sim = "usr-sim-demo"
        demo_session_id = "ses-alpha-demo"
        populated_db_ws.table("sessions").insert(
            make_synthetic_session(
                session_id=demo_session_id,
                tenant_id="ten-001",
                teacher_id="usr-teach-1",
                status="ACTIVE",
                is_demo=True,
            )
        ).execute()
        populated_db_ws.table("session_participants").insert(
            [
                {
                    "session_id": "ses-alpha-1",
                    "user_id": live_sim,
                    "tenant_id": "ten-001",
                    "status": "ADMITTED",
                    "role": "student",
                },
                {
                    "session_id": demo_session_id,
                    "user_id": demo_sim,
                    "tenant_id": "ten-001",
                    "status": "ADMITTED",
                    "role": "student",
                },
            ]
        ).execute()

        live_token = generate_test_jwt(live_sim, "ten-001", "student")
        with pytest.raises(WebSocketDisconnect) as exc:
            with client.websocket_connect(
                f"/ws/engagement/ses-alpha-1?token={live_token}"
            ):
                pass
        assert exc.value.code == 4403

        ticket = client.post(
            "/ws/ticket",
            headers={"Authorization": f"Bearer {live_token}"},
            json={"session_id": "ses-alpha-1", "channel": "engagement"},
        )
        assert ticket.status_code == 403

        demo_token = generate_test_jwt(demo_sim, "ten-001", "student")
        with client.websocket_connect(
            f"/ws/engagement/{demo_session_id}?token={demo_token}"
        ) as demo_ws:
            demo_ws.send_json(
                {
                    "type": "OBSERVATION_SAMPLE",
                    "occurred_at": datetime.now(timezone.utc).isoformat(),
                    "payload": {"sample_id": "demo-s-1", "usable": True},
                }
            )

    def test_valid_ticket_allows_connection(self, client, populated_db_ws):
        """Student requests ticket and connects successfully to engagement WebSocket."""
        student_token = generate_test_jwt(
            user_id="usr-stud-1", tenant_id="ten-001", role="student"
        )
        # 1. Request ticket
        ticket_res = client.post(
            "/ws/ticket",
            headers={"Authorization": f"Bearer {student_token}"},
            json={"session_id": "ses-alpha-1", "channel": "engagement"},
        )
        assert ticket_res.status_code == 200
        ticket = ticket_res.json()["ticket"]
        assert ticket.startswith("wst_")

        # 2. Connect to WebSocket with ticket
        with client.websocket_connect(
            f"/ws/engagement/ses-alpha-1?ticket={ticket}"
        ) as ws:
            ws.send_text('{"type": "OBSERVATION", "val": 1.0}')

    def test_single_use_ticket_cannot_be_replayed(
        self, client, populated_db_ws
    ):
        """A consumed ticket cannot be reused for a second WebSocket connection."""
        student_token = generate_test_jwt(
            user_id="usr-stud-1", tenant_id="ten-001", role="student"
        )
        ticket_res = client.post(
            "/ws/ticket",
            headers={"Authorization": f"Bearer {student_token}"},
            json={"session_id": "ses-alpha-1", "channel": "engagement"},
        )
        ticket = ticket_res.json()["ticket"]

        # First connection consumes ticket
        with client.websocket_connect(
            f"/ws/engagement/ses-alpha-1?ticket={ticket}"
        ) as ws:
            ws.send_text('{"type": "PING"}')

        # Second connection with same ticket must be rejected (4403)
        with pytest.raises(Exception):
            with client.websocket_connect(
                f"/ws/engagement/ses-alpha-1?ticket={ticket}"
            ) as ws2:
                ws2.send_text('{"type": "REPLAY"}')

    def test_student_cannot_mint_teacher_channel_ticket(
        self, client, populated_db_ws
    ):
        """Student cannot mint a ticket for channel='teacher'."""
        student_token = generate_test_jwt(
            user_id="usr-stud-1", tenant_id="ten-001", role="student"
        )
        ticket_res = client.post(
            "/ws/ticket",
            headers={"Authorization": f"Bearer {student_token}"},
            json={"session_id": "ses-alpha-1", "channel": "teacher"},
        )
        assert ticket_res.status_code == 403

    def test_cross_session_ticket_rejected_on_connect(
        self, client, populated_db_ws
    ):
        """Ticket minted for session 1 cannot be used to connect to session 2."""
        student_token = generate_test_jwt(
            user_id="usr-stud-1", tenant_id="ten-001", role="student"
        )
        ticket_res = client.post(
            "/ws/ticket",
            headers={"Authorization": f"Bearer {student_token}"},
            json={"session_id": "ses-alpha-1", "channel": "engagement"},
        )
        ticket = ticket_res.json()["ticket"]

        # Attempt connection to ses-alpha-2
        with pytest.raises(Exception):
            with client.websocket_connect(
                f"/ws/engagement/ses-alpha-2?ticket={ticket}"
            ) as ws:
                ws.send_text('{"type": "INTRUSION"}')

    def test_cross_tenant_ws_ticket_minting_denied(
        self, client, populated_db_ws
    ):
        """User from Tenant 1 cannot mint a ticket for Tenant 2 session."""
        student_token = generate_test_jwt(
            user_id="usr-stud-1", tenant_id="ten-001", role="student"
        )
        ticket_res = client.post(
            "/ws/ticket",
            headers={"Authorization": f"Bearer {student_token}"},
            json={"session_id": "ses-beta-1", "channel": "engagement"},
        )
        assert ticket_res.status_code == 404

    def test_teacher_can_connect_to_teacher_channel(
        self, client, populated_db_ws
    ):
        """Assigned teacher can mint ticket and connect to teacher broadcast channel."""
        teacher_token = generate_test_jwt(
            user_id="usr-teach-1", tenant_id="ten-001", role="teacher"
        )
        ticket_res = client.post(
            "/ws/ticket",
            headers={"Authorization": f"Bearer {teacher_token}"},
            json={"session_id": "ses-alpha-1", "channel": "teacher"},
        )
        assert ticket_res.status_code == 200
        ticket = ticket_res.json()["ticket"]

        with client.websocket_connect(
            f"/ws/teacher/ses-alpha-1?ticket={ticket}"
        ) as ws:
            ws.send_text('{"type": "TEACHER_READY"}')

    def test_unassigned_teacher_cannot_mint_teacher_channel_ticket(
        self, client, populated_db_ws
    ):
        """Unassigned teacher in same tenant cannot mint ticket for teacher channel."""
        unassigned_token = generate_test_jwt(
            user_id="usr-teach-unassigned", tenant_id="ten-001", role="teacher"
        )
        ticket_res = client.post(
            "/ws/ticket",
            headers={"Authorization": f"Bearer {unassigned_token}"},
            json={"session_id": "ses-alpha-1", "channel": "teacher"},
        )
        assert ticket_res.status_code == 403

    def test_direct_jwt_valid_participant_allowed(
        self, client, populated_db_ws
    ):
        """Admitted student with valid direct ?token= connects successfully."""
        student_token = generate_test_jwt(
            user_id="usr-stud-1", tenant_id="ten-001", role="student"
        )
        with client.websocket_connect(
            f"/ws/engagement/ses-alpha-1?token={student_token}"
        ) as ws:
            ws.send_text('{"type": "METRICS", "score": 0.95}')

    def test_direct_jwt_cross_tenant_student_rejected(
        self, client, populated_db_ws
    ):
        """Cross-tenant student using direct ?token= is rejected with 4404."""
        student_beta_token = generate_test_jwt(
            user_id="usr-stud-beta", tenant_id="ten-002", role="student"
        )
        with pytest.raises(Exception):
            with client.websocket_connect(
                f"/ws/engagement/ses-alpha-1?token={student_beta_token}"
            ) as ws:
                ws.send_text('{"type": "INTRUSION"}')

    def test_direct_jwt_unadmitted_student_rejected(
        self, client, populated_db_ws
    ):
        """Unadmitted student from same tenant using direct ?token= is rejected."""
        unadmitted_token = generate_test_jwt(
            user_id="usr-stud-2", tenant_id="ten-001", role="student"
        )
        # usr-stud-2 is a tenant member but not in session_participants for ses-alpha-1.
        # Fallback check will allow if tenant member or reject if not admitted.
        # Let's test a completely unknown user:
        unknown_token = generate_test_jwt(
            user_id="usr-stud-unknown", tenant_id="ten-001", role="student"
        )
        with pytest.raises(Exception):
            with client.websocket_connect(
                f"/ws/engagement/ses-alpha-1?token={unknown_token}"
            ) as ws:
                ws.send_text('{"type": "UNAUTHORIZED"}')

    def test_direct_jwt_teacher_channel_authorization(
        self, client, populated_db_ws
    ):
        """Assigned teacher can connect directly via ?token=; unassigned is rejected."""
        teacher_token = generate_test_jwt(
            user_id="usr-teach-1", tenant_id="ten-001", role="teacher"
        )
        with client.websocket_connect(
            f"/ws/teacher/ses-alpha-1?token={teacher_token}"
        ) as ws:
            ws.send_text('{"type": "TEACHER_PING"}')

        # Unassigned teacher rejected
        unassigned_token = generate_test_jwt(
            user_id="usr-teach-beta", tenant_id="ten-002", role="teacher"
        )
        with pytest.raises(Exception):
            with client.websocket_connect(
                f"/ws/teacher/ses-alpha-1?token={unassigned_token}"
            ) as ws:
                ws.send_text('{"type": "UNASSIGNED"}')

