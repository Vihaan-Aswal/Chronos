"""
Real Supabase auth contract tests (audit finding 1).

These tests deliberately do not use ``mock-jwt:`` tokens for the positive paths.
They prove the validator trusts only Supabase's ``app_metadata`` and can fall back
to the remote Auth API when no HS256 secret is configured.
"""
import pytest
from fastapi import HTTPException

from auth.jwt_validator import JWTValidator
from tests.conftest import JWT_TEST_SECRET, generate_test_jwt


def _claims(**overrides):
    claims = {
        "role": "authenticated",
        "app_metadata": {"role": "teacher", "tenant_id": "ten-real-1"},
        "user_metadata": {"role": "admin", "tenant_id": "ten-attacker"},
    }
    claims.update(overrides)
    return claims


@pytest.mark.security
def test_app_metadata_role_wins_and_user_metadata_is_ignored():
    token = generate_test_jwt(custom_claims=_claims())
    ctx = JWTValidator(jwt_secret=JWT_TEST_SECRET).decode_and_validate(token)

    assert ctx.role == "teacher"
    assert ctx.tenant_id == "ten-real-1"
    assert ctx.is_teacher is True
    assert ctx.is_admin is False


@pytest.mark.security
def test_top_level_supabase_role_authenticated_is_not_an_app_role():
    token = generate_test_jwt(
        custom_claims={
            "role": "authenticated",
            "app_metadata": {},
            "user_metadata": {"role": "admin", "tenant_id": "ten-evil"},
        }
    )
    ctx = JWTValidator(jwt_secret=JWT_TEST_SECRET).decode_and_validate(token)

    assert ctx.role == "student"
    assert ctx.tenant_id == "ten-00000001"
    assert ctx.is_admin is False


@pytest.mark.security
def test_missing_jwt_secret_uses_remote_supabase_verifier(mock_supabase, monkeypatch):
    monkeypatch.delenv("SUPABASE_JWT_SECRET", raising=False)
    mock_supabase.auth.users["real-access-token"] = {
        "id": "usr-remote-1",
        "email": "remote@example.com",
        "app_metadata": {"role": "teacher", "tenant_id": "ten-remote"},
    }

    validator = JWTValidator(supabase_client=mock_supabase)
    first = validator.decode_and_validate("real-access-token")
    second = validator.decode_and_validate("real-access-token")

    assert first.user_id == "usr-remote-1"
    assert first.role == "teacher"
    assert first.tenant_id == "ten-remote"
    assert second.user_id == "usr-remote-1"
    # The verified result is cached briefly instead of calling Auth on every request.
    assert mock_supabase.auth.get_user_calls == 1


@pytest.mark.security
def test_service_role_key_is_never_used_as_hmac_secret(mock_supabase, monkeypatch):
    monkeypatch.delenv("SUPABASE_JWT_SECRET", raising=False)
    monkeypatch.setenv("SUPABASE_SERVICE_ROLE_KEY", "mock-test-service-role-key")

    forged = generate_test_jwt(secret="mock-test-service-role-key")
    validator = JWTValidator(supabase_client=mock_supabase)

    with pytest.raises(HTTPException) as exc_info:
        validator.decode_and_validate(forged)

    assert exc_info.value.status_code == 401
    assert mock_supabase.auth.get_user_calls == 1


@pytest.mark.security
def test_mock_token_rejected_in_production_even_with_mock_auth(monkeypatch):
    monkeypatch.setenv("ENV", "production")
    monkeypatch.setenv("MOCK_AUTH", "1")

    validator = JWTValidator(jwt_secret=JWT_TEST_SECRET)
    with pytest.raises(HTTPException) as exc_info:
        validator.decode_and_validate("mock-jwt:usr-x:ten-x:teacher")

    assert exc_info.value.status_code == 401


@pytest.mark.security
def test_remote_user_response_shape_is_normalized():
    class UserModel:
        def model_dump(self):
            return {
                "id": "usr-model",
                "email": "model@example.com",
                "app_metadata": {"role": "teacher", "tenant_id": "ten-model"},
            }

    class UserResponse:
        def __init__(self, user):
            self.user = user

    claims = JWTValidator._remote_response_to_claims(UserResponse(UserModel()))

    assert claims["sub"] == "usr-model"
    assert claims["app_metadata"]["role"] == "teacher"
    assert claims["email"] == "model@example.com"


@pytest.mark.security
def test_role_endpoint_writes_trusted_app_metadata(test_client, mock_supabase):
    token = generate_test_jwt(user_id="usr-chooser", tenant_id="ten-choice", role="student")
    headers = {"Authorization": f"Bearer {token}"}

    res = test_client.post("/auth/role", json={"role": "teacher"}, headers=headers)

    assert res.status_code == 200
    assert res.json()["role"] == "teacher"
    assert mock_supabase.auth.admin.updated_users == [
        (
            "usr-chooser",
            {
                "app_metadata": {
                    "role": "teacher",
                    "tenant_id": "ten-choice",
                }
            },
        )
    ]


@pytest.mark.security
def test_role_endpoint_never_allows_admin_self_selection(test_client, mock_supabase):
    token = generate_test_jwt(user_id="usr-chooser-2", tenant_id="ten-choice", role="student")
    headers = {"Authorization": f"Bearer {token}"}

    res = test_client.post("/auth/role", json={"role": "admin"}, headers=headers)

    assert res.status_code == 400
    assert mock_supabase.auth.admin.updated_users == []


@pytest.mark.security
def test_role_endpoint_requires_authentication(test_client, mock_supabase):
    res = test_client.post("/auth/role", json={"role": "teacher"})
    assert res.status_code == 401
    assert mock_supabase.auth.admin.updated_users == []
