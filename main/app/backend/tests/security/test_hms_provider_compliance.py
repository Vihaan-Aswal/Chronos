"""
Unit & Integration Tests for Meeting Provider Compliance (W6.8)
Verifies:
- 100ms room & template configuration disablement of recording, transcription, and AI summary
- /admin/provider-compliance endpoint
- Detection of non-compliant configurations
"""
import pytest
from fastapi.testclient import TestClient
from main import app
from auth.hms_verification import HMSComplianceVerifier
from tests.conftest import generate_test_jwt


def test_provider_compliance_endpoint(test_client):
    """Verify provider compliance endpoint returns COMPLIANT in clean configuration."""
    admin_token = generate_test_jwt(user_id="usr-admin", tenant_id="ten-001", role="admin")
    res = test_client.get("/admin/provider-compliance", headers={"Authorization": f"Bearer {admin_token}"})
    assert res.status_code == 200
    data = res.json()
    assert data["status"] == "COMPLIANT"
    assert data["compliant"] is True
    assert len(data["violations"]) == 0


def test_provider_compliance_verifier_catches_violations():
    """Verify HMSComplianceVerifier flags recording or transcription if enabled."""
    verifier = HMSComplianceVerifier()

    violating_config = {
        "recording": {
            "browser": {"enabled": True},
            "sfu": {"enabled": False},
        },
        "destinations": {
            "storage": {"s3_bucket": "chronos-video-storage-violation"},
        },
        "transcription": {"enabled": True},
        "ai": {
            "summary": {"enabled": True},
        },
    }

    is_compliant, violations, metadata = verifier.verify_room_and_template_compliance(custom_config=violating_config)
    assert is_compliant is False
    assert len(violations) >= 3
    v_str = " ".join(violations)
    assert "Browser/Composite recording is ENABLED" in v_str
    assert "Cloud storage destination is configured" in v_str
    assert "Live transcription is ENABLED" in v_str
    assert "AI summary is ENABLED" in v_str


def test_start_session_fails_closed_on_provider_violation(test_client, monkeypatch):
    """Verify session start fails closed with HTTP 412 if provider template check fails."""
    import main
    teacher_token = generate_test_jwt(user_id="usr-teacher-hms", tenant_id="ten-001", role="teacher")
    
    # Create a draft session
    create_res = test_client.post(
        "/session/create",
        headers={"Authorization": f"Bearer {teacher_token}"},
        json={
            "title": "Provider Privacy Test Session",
            "policy_id": "CLASSROOM",
            "is_demo": False,
        },
    )
    assert create_res.status_code == 200
    session_id = create_res.json()["session"]["session_id"]

    # Mock hms_verifier to report non-compliant
    def mock_verify(*args, **kwargs):
        return False, ["Violation: Cloud storage destination is configured"], {"compliant": False}

    monkeypatch.setattr(main.hms_verifier, "verify_room_and_template_compliance", mock_verify)

    # Attempt start
    start_res = test_client.post(
        f"/session/{session_id}/start",
        headers={"Authorization": f"Bearer {teacher_token}"},
    )
    assert start_res.status_code == 412
    assert "Meeting provider privacy check failed" in start_res.json()["detail"]


def test_live_100ms_template_shape_flags_recording_destinations():
    """The real 100ms v2 template payload must be parsed, not silently passed."""
    verifier = HMSComplianceVerifier()
    template = {
        "destinations": {
            "browserRecordings": {"bucket": "chronos-violation"},
            "rtmpDestinations": {"streamKey": "x"},
            "hlsDestinations": {"path": "/hls"},
            "transcriptions": {"language": "en"},
        },
        "plugins": {},
        "roles": {
            "host": {"permissions": {"browserRecording": False}},
            "guest": {"permissions": {"browserRecording": False}},
        },
    }

    is_compliant, violations, metadata = verifier.verify_room_and_template_compliance(
        custom_config=template
    )

    assert is_compliant is False
    joined = " ".join(violations)
    assert "Browser/Composite recording is ENABLED" in joined
    assert "RTMP streaming destination is configured" in joined
    assert "HLS recording is ENABLED" in joined
    assert "Live transcription is ENABLED" in joined
    assert metadata["checks"]["rtmp_streaming"] == "CONFIGURED"


def test_live_100ms_template_flags_role_recording_permission():
    """A role allowed to record is a privacy violation even with no destinations."""
    verifier = HMSComplianceVerifier()
    template = {
        "destinations": {
            "browserRecordings": {},
            "rtmpDestinations": {},
            "hlsDestinations": {},
            "transcriptions": {},
        },
        "plugins": {},
        "roles": {
            "host": {
                "permissions": {
                    "browserRecording": True,
                    "hlsStreaming": False,
                    "rtmpStreaming": False,
                }
            }
        },
    }

    is_compliant, violations, metadata = verifier.verify_room_and_template_compliance(
        custom_config=template
    )

    assert is_compliant is False
    assert any("host" in v and "browser recording" in v for v in violations)
    assert metadata["checks"]["role_permissions"] == "ENABLED"


def test_live_100ms_template_compliant_shape_passes():
    verifier = HMSComplianceVerifier()
    template = {
        "destinations": {
            "browserRecordings": {"enabled": False},
            "rtmpDestinations": {},
            "hlsDestinations": {},
            "transcriptions": {},
        },
        "plugins": {},
        "roles": {"host": {"permissions": {"browserRecording": False}}},
    }

    is_compliant, violations, metadata = verifier.verify_room_and_template_compliance(
        custom_config=template
    )

    assert is_compliant is True
    assert violations == []
    assert metadata["checks"]["role_permissions"] == "LOCKED"


def test_production_rejects_mock_provider_credentials(monkeypatch):
    """Production must never return COMPLIANT from the mock credential path."""
    monkeypatch.setenv("ENV", "production")
    monkeypatch.setenv("RUN_LIVE_HMS_TESTS", "1")

    verifier = HMSComplianceVerifier(
        access_key="mock_hms_access",
        secret="mock_test_hms_secret_32_characters_long",
    )
    is_compliant, violations, metadata = verifier.verify_room_and_template_compliance(
        room_id="room-123"
    )

    assert is_compliant is False
    assert any("mock" in v.lower() for v in violations)
    assert metadata["provider_mode"] == "MOCK_REJECTED"


def test_production_live_check_does_not_silently_pass(monkeypatch):
    """A live production check that cannot reach 100ms must fail closed."""
    monkeypatch.setenv("ENV", "production")
    monkeypatch.delenv("RUN_LIVE_HMS_TESTS", raising=False)

    verifier = HMSComplianceVerifier(
        access_key="real_access_key",
        secret="real_secret_key_for_hms_verification",
    )

    def boom(*args, **kwargs):
        raise RuntimeError("network unavailable")

    monkeypatch.setattr(verifier, "_fetch_json", boom)

    is_compliant, violations, metadata = verifier.verify_room_and_template_compliance(
        room_id="room-real"
    )

    assert is_compliant is False
    assert metadata["provider_mode"] == "LIVE"
    assert any("network unavailable" in v for v in violations)

