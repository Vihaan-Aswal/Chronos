"""Unit coverage for meeting-token issuance, HMS verification and auth guards."""
import time

import jwt
import pytest
from fastapi import HTTPException
from fastapi.security import HTTPAuthorizationCredentials

from auth.context import AuthContext
from auth.dependencies import (
    get_auth_context,
    get_jwt_validator,
    get_optional_auth_context,
    require_role,
    set_jwt_validator,
)
from auth.hms_verification import HMSComplianceVerifier
from auth.jwt_validator import JWTValidator
from auth.meeting_token import MeetingTokenService
from tests.conftest import JWT_TEST_SECRET, generate_test_jwt, MockSupabaseClient


def ctx(user="u1", role="teacher", tenant="t1", service=False):
    return AuthContext(user_id=user, tenant_id=tenant, role=role, is_service_role=service)


@pytest.fixture
def db(mock_supabase: MockSupabaseClient):
    mock_supabase.reset()
    mock_supabase.table("sessions").insert(
        [
            {"session_id": "s1", "tenant_id": "t1", "teacher_id": "tech", "status": "ACTIVE", "room_id": "room-1"},
            {"session_id": "s-ended", "tenant_id": "t1", "teacher_id": "tech", "status": "ENDED"},
            {"session_id": "s-expired", "tenant_id": "t1", "teacher_id": "tech", "status": "ACTIVE", "expires_at": "2020-01-01T00:00:00Z"},
            {"id": "s-id-only", "tenant_id": "t1", "teacher_id": "tech", "status": "ACTIVE"},
            {"session_id": "s-other", "tenant_id": "t2", "teacher_id": "other", "status": "ACTIVE"},
        ]
    ).execute()
    mock_supabase.table("session_participants").insert(
        [
            {"session_id": "s1", "user_id": "stud", "status": "ADMITTED", "role": "student"},
            {"session_id": "s1", "user_id": "blocked", "status": "REMOVED", "role": "student"},
            {"session_id": "s1", "user_id": "co-teach", "status": "ADMITTED", "role": "teacher"},
        ]
    ).execute()
    mock_supabase.table("tenant_members").insert(
        [
            {"session_id": None, "user_id": "member", "tenant_id": "t1", "role": "student"},
        ]
    ).execute()
    mock_supabase.table("users").insert(
        [{"user_id": "legacy", "tenant_id": "t1", "role": "student"}]
    ).execute()
    return mock_supabase


@pytest.mark.unit
class TestMeetingTokenService:
    def test_ttl_parsing_falls_back_on_bad_value(self, db, monkeypatch):
        monkeypatch.setenv("HMS_TOKEN_TTL_MINUTES", "not-a-number")
        assert MeetingTokenService(db).ttl_minutes == 120

    def test_production_requires_secure_credentials(self, db, monkeypatch):
        monkeypatch.setenv("ENV", "production")
        monkeypatch.setenv("HMS_SECRET", "mock_test_hms_secret_32_characters_long")
        with pytest.raises(ValueError):
            MeetingTokenService(db)

    def test_teacher_and_lookup_by_id_column(self, db):
        service = MeetingTokenService(db)
        token = service.generate_session_meeting_token("s1", ctx("tech"))
        assert token["role"] == "teacher"
        assert token["room_id"] == "room-1"
        payload = jwt.decode(token["token"], service.secret, algorithms=["HS256"])
        assert payload["user_id"] == "tech"

        by_id = service.generate_session_meeting_token("s-id-only", ctx("tech"))
        assert by_id["role"] == "teacher"

    def test_unknown_session_and_cross_tenant_are_concealed(self, db):
        service = MeetingTokenService(db)
        with pytest.raises(HTTPException) as missing:
            service.generate_session_meeting_token("ghost", ctx())
        assert missing.value.status_code == 404
        with pytest.raises(HTTPException) as cross:
            service.generate_session_meeting_token("s-other", ctx())
        assert cross.value.status_code == 404

    def test_unassigned_teacher_is_forbidden(self, db):
        service = MeetingTokenService(db)
        with pytest.raises(HTTPException) as exc:
            service.generate_session_meeting_token("s1", ctx("tech-2"))
        assert exc.value.status_code == 403

    def test_session_status_and_expiry(self, db):
        service = MeetingTokenService(db)
        for sid in ("s-ended", "s-expired"):
            with pytest.raises(HTTPException) as exc:
                service.generate_session_meeting_token(sid, ctx("tech"))
            assert exc.value.status_code == 400

    def test_participant_role_resolution_paths(self, db):
        service = MeetingTokenService(db)
        assert service.generate_session_meeting_token("s1", ctx("stud", "student"))["role"] == "student"
        assert service.generate_session_meeting_token("s1", ctx("co-teach", "student"))["role"] == "teacher"
        assert service.generate_session_meeting_token("s1", ctx("member", "student"))["role"] == "student"
        assert service.generate_session_meeting_token("s1", ctx("legacy", "student"))["role"] == "student"

        with pytest.raises(HTTPException) as blocked:
            service.generate_session_meeting_token("s1", ctx("blocked", "student"))
        assert blocked.value.status_code == 403

        with pytest.raises(HTTPException) as stranger:
            service.generate_session_meeting_token("s1", ctx("stranger", "student"))
        assert stranger.value.status_code == 403

    def test_service_role_bypasses_tenant(self, db):
        service = MeetingTokenService(db)
        assert service.generate_session_meeting_token("s-other", ctx("svc", "service_role", "other", service=True))


@pytest.mark.unit
class TestHMSVerification:
    def test_custom_config_flags_every_violation(self):
        verifier = HMSComplianceVerifier()
        compliant, violations, meta = verifier.verify_room_and_template_compliance(
            custom_config={
                "recording": {"browser": {"enabled": True}, "sfu": {"enabled": True}, "hls": {"enabled": True}},
                "destinations": {"storage": "s3://bucket"},
                "transcription": {"enabled": True},
                "ai": {"summary": {"enabled": True}},
            }
        )
        assert compliant is False
        assert len(violations) == 6
        assert meta["checks"]["browser_recording"] == "ENABLED"
        assert meta["checks"]["storage_destination"] == "CONFIGURED"

    def test_custom_config_compliant(self):
        verifier = HMSComplianceVerifier()
        compliant, violations, meta = verifier.verify_room_and_template_compliance(
            room_id="r", custom_config={"recording": {}, "destinations": {}, "transcription": {}, "ai": {}}
        )
        assert compliant is True
        assert violations == []
        assert meta["room_id"] == "r"

    def test_mock_environment_is_compliant_without_network(self):
        verifier = HMSComplianceVerifier(access_key="mock_key", secret="secret")
        compliant, violations, meta = verifier.verify_room_and_template_compliance(room_id="r")
        assert compliant is True
        assert meta["provider_mode"] == "MOCK"
        assert meta["checks"]["role_permissions"] == "LOCKED"

    def test_management_token_shape(self):
        verifier = HMSComplianceVerifier(access_key="key", secret="secret")
        token = verifier.generate_management_token(ttl_seconds=60)
        payload = jwt.decode(token, "secret", algorithms=["HS256"])
        assert payload["type"] == "management"
        assert payload["access_key"] == "key"
        assert payload["exp"] - payload["iat"] == 60

    def test_live_mode_uses_http_and_reports_failures(self, monkeypatch):
        import sys
        import types

        class FakeResponse:
            def __init__(self, status_code, payload=None):
                self.status_code = status_code
                self._payload = payload or {}

            def json(self):
                return self._payload

        calls = []

        def fake_get(url, headers=None, timeout=None):
            calls.append(url)
            if url.endswith("/rooms/live-room"):
                return FakeResponse(200, {"template_id": "tmpl-1"})
            if url.endswith("/templates/tmpl-1"):
                return FakeResponse(200, {"recording": {}, "destinations": {}, "transcription": {}, "ai": {}})
            return FakeResponse(500)

        monkeypatch.setitem(sys.modules, "requests", types.SimpleNamespace(get=fake_get))
        monkeypatch.delenv("ENV", raising=False)
        monkeypatch.setenv("RUN_LIVE_HMS_TESTS", "1")
        verifier = HMSComplianceVerifier(access_key="live_key", secret="secret")
        compliant, violations, meta = verifier.verify_room_and_template_compliance(room_id="live-room")
        assert compliant is True
        assert meta["checks"]["browser_recording"] == "DISABLED"
        assert len(calls) == 2

    def test_live_mode_handles_provider_errors(self, monkeypatch):
        import sys
        import types

        class FakeResponse:
            status_code = 500

            def json(self):
                return {}

        monkeypatch.setitem(sys.modules, "requests", types.SimpleNamespace(get=lambda *a, **k: FakeResponse()))
        monkeypatch.delenv("ENV", raising=False)
        monkeypatch.setenv("RUN_LIVE_HMS_TESTS", "1")
        verifier = HMSComplianceVerifier(access_key="live_key", secret="secret")
        compliant, violations, meta = verifier.verify_room_and_template_compliance(room_id="room")
        assert compliant is False
        assert violations

    def test_live_mode_template_error_and_missing_template(self, monkeypatch):
        import sys
        import types

        class FakeResponse:
            def __init__(self, code, payload=None):
                self.status_code = code
                self._payload = payload or {}

            def json(self):
                return self._payload

        monkeypatch.setitem(
            sys.modules,
            "requests",
            types.SimpleNamespace(
                get=lambda url, **k: FakeResponse(200, {}) if "/rooms/" in url else FakeResponse(500)
            ),
        )
        monkeypatch.delenv("ENV", raising=False)
        monkeypatch.setenv("RUN_LIVE_HMS_TESTS", "1")
        verifier = HMSComplianceVerifier(access_key="live_key", secret="secret")
        compliant, violations, _ = verifier.verify_room_and_template_compliance(room_id="room")
        assert compliant is False
        assert any("template" in v.lower() for v in violations)

    def test_live_mode_exception_is_captured(self, monkeypatch):
        import sys
        import types

        def boom(*_a, **_k):
            raise RuntimeError("offline")

        monkeypatch.setitem(sys.modules, "requests", types.SimpleNamespace(get=boom))
        monkeypatch.delenv("ENV", raising=False)
        monkeypatch.setenv("RUN_LIVE_HMS_TESTS", "1")
        verifier = HMSComplianceVerifier(access_key="live_key", secret="secret")
        compliant, violations, _ = verifier.verify_room_and_template_compliance(room_id="room")
        assert compliant is False
        assert "offline" in violations[0]


@pytest.mark.unit
class TestAuthDependencies:
    def test_validator_singleton_and_override(self):
        set_jwt_validator(JWTValidator(jwt_secret=JWT_TEST_SECRET))
        assert isinstance(get_jwt_validator(), JWTValidator)

    def test_get_auth_context_header_paths(self):
        import asyncio

        class Request:
            def __init__(self, headers):
                self.headers = headers

        async def call(headers):
            return await get_auth_context(Request(headers), None)

        with pytest.raises(HTTPException) as missing:
            asyncio.run(call({}))
        assert missing.value.status_code == 401
        with pytest.raises(HTTPException) as malformed:
            asyncio.run(call({"Authorization": "Basic abc"}))
        assert malformed.value.status_code == 401

        token = generate_test_jwt("u1", "t1", "teacher")
        auth = asyncio.run(call({"Authorization": f"Bearer {token}"}))
        assert auth.user_id == "u1"

    def test_optional_auth_context_paths(self):
        import asyncio

        class Request:
            def __init__(self, headers):
                self.headers = headers

        async def call(headers):
            return await get_optional_auth_context(Request(headers))

        assert asyncio.run(call({})) is None
        assert asyncio.run(call({"Authorization": "Basic abc"})) is None
        assert asyncio.run(call({"Authorization": "Bearer invalid"})) is None
        token = generate_test_jwt("u1", "t1", "student")
        assert asyncio.run(call({"Authorization": f"Bearer {token}"})).user_id == "u1"

    def test_require_role_enforcement_and_service_bypass(self):
        import asyncio

        guard = require_role(["teacher"])

        async def check(auth):
            return await guard(auth)

        teacher = ctx(role="teacher")
        assert asyncio.run(check(teacher)) is teacher
        service = ctx(role="service_role", service=True)
        assert asyncio.run(check(service)) is service
        with pytest.raises(HTTPException) as exc:
            asyncio.run(check(ctx(role="student")))
        assert exc.value.status_code == 403
