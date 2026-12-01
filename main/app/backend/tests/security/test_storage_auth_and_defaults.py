"""
Storage authentication and provider defaults (audit findings 9, 18).
"""
import pytest

import main
from storage.storage_service import (
    LocalStorageService,
    SupabaseStorageService,
    get_storage_service,
)
from tests.conftest import MockSupabaseClient, generate_test_jwt


@pytest.mark.security
def test_supabase_mode_download_requires_authentication(
    test_client, mock_supabase: MockSupabaseClient, monkeypatch
):
    supabase_storage = SupabaseStorageService(mock_supabase, bucket_name="chronos-artifacts")
    supabase_storage.upload_file(
        "sessions/ses-storage/resources/res-1_paper.pdf",
        b"%PDF-1.4 storage",
        "application/pdf",
    )
    monkeypatch.setattr(main, "storage_service", supabase_storage)

    res = test_client.get(
        "/api/v1/storage/download",
        params={
            "path": "sessions/ses-storage/resources/res-1_paper.pdf",
            "expires_at": 9999999999,
            "signature": "not-used-for-supabase",
        },
    )

    assert res.status_code == 401


@pytest.mark.security
def test_download_rejects_another_students_answer(
    test_client, mock_supabase: MockSupabaseClient, monkeypatch
):
    mock_supabase.reset()
    mock_supabase.table("sessions").insert(
        {
            "session_id": "ses-download",
            "tenant_id": "ten-download",
            "teacher_id": "usr-teacher",
            "status": "ACTIVE",
        }
    ).execute()
    mock_supabase.table("session_participants").insert(
        [
            {"session_id": "ses-download", "user_id": "usr-owner", "tenant_id": "ten-download"},
            {"session_id": "ses-download", "user_id": "usr-other", "tenant_id": "ten-download"},
        ]
    ).execute()
    storage = LocalStorageService()
    path = "sessions/ses-download/answers/usr-owner_1_final.pdf"
    storage.upload_file(path, b"%PDF-1.4 answer", "application/pdf")
    monkeypatch.setattr(main, "storage_service", storage)
    url = storage.create_signed_url(path)
    from urllib.parse import parse_qs, urlparse

    query = parse_qs(urlparse(url).query)
    token = generate_test_jwt(user_id="usr-other", tenant_id="ten-download", role="student")

    res = test_client.get(
        "/api/v1/storage/download",
        params={
            "path": path,
            "expires_at": query["expires_at"][0],
            "signature": query["signature"][0],
        },
        headers={"Authorization": f"Bearer {token}"},
    )

    assert res.status_code == 403


@pytest.mark.security
def test_production_refuses_local_in_memory_storage(monkeypatch):
    monkeypatch.setenv("ENV", "production")
    monkeypatch.setenv("STORAGE_PROVIDER", "local")
    monkeypatch.delenv("STORAGE_LOCAL_DIR", raising=False)

    with pytest.raises(RuntimeError, match="storage"):
        get_storage_service(provider="local")


@pytest.mark.security
def test_local_development_storage_still_works(monkeypatch):
    monkeypatch.setenv("ENV", "development")
    monkeypatch.setenv("STORAGE_PROVIDER", "local")

    service = get_storage_service(provider="local")
    assert isinstance(service, LocalStorageService)


@pytest.mark.security
def test_download_rejects_path_traversal_and_non_session_paths(test_client, monkeypatch):
    storage = LocalStorageService()
    monkeypatch.setattr(main, "storage_service", storage)
    token = generate_test_jwt(user_id="usr-teacher", tenant_id="ten-download", role="teacher")
    headers = {"Authorization": f"Bearer {token}"}

    traversal = test_client.get(
        "/api/v1/storage/download",
        params={
            "path": "sessions/../tenants/ten-download/paper.pdf",
            "expires_at": 9999999999,
            "signature": "unused",
        },
        headers=headers,
    )
    assert traversal.status_code == 400

    outside_root = test_client.get(
        "/api/v1/storage/download",
        params={
            "path": "tenants/ten-download/paper.pdf",
            "expires_at": 9999999999,
            "signature": "unused",
        },
        headers=headers,
    )
    assert outside_root.status_code == 403


@pytest.mark.security
def test_download_enforces_resource_availability_window(
    test_client, mock_supabase: MockSupabaseClient, monkeypatch
):
    mock_supabase.reset()
    session_id = "ses-window"
    tenant_id = "ten-window"
    student_id = "usr-window-student"
    mock_supabase.table("sessions").insert(
        {
            "session_id": session_id,
            "tenant_id": tenant_id,
            "teacher_id": "usr-window-teacher",
            "status": "ACTIVE",
        }
    ).execute()
    mock_supabase.table("session_participants").insert(
        {
            "session_id": session_id,
            "user_id": student_id,
            "tenant_id": tenant_id,
            "status": "ADMITTED",
            "role": "student",
        }
    ).execute()

    storage = LocalStorageService()
    monkeypatch.setattr(main, "storage_service", storage)
    token = generate_test_jwt(user_id=student_id, tenant_id=tenant_id, role="student")
    headers = {"Authorization": f"Bearer {token}"}

    expired_path = f"sessions/{session_id}/resources/res-expired_paper.pdf"
    future_path = f"sessions/{session_id}/resources/res-future_paper.pdf"
    storage.upload_file(expired_path, b"%PDF-1.4 expired", "application/pdf")
    storage.upload_file(future_path, b"%PDF-1.4 future", "application/pdf")
    mock_supabase.table("resource_projections").insert(
        [
            {
                "resource_id": "res-expired",
                "session_id": session_id,
                "type": "uploaded_pdf",
                "title": "Expired",
                "storage_path": expired_path,
                "allowed_until": "2000-01-01T00:00:00Z",
                "created_by": "usr-window-teacher",
            },
            {
                "resource_id": "res-future",
                "session_id": session_id,
                "type": "uploaded_pdf",
                "title": "Future",
                "storage_path": future_path,
                "allowed_from": "2999-01-01T00:00:00Z",
                "created_by": "usr-window-teacher",
            },
        ]
    ).execute()

    from urllib.parse import parse_qs, urlparse

    for path in (expired_path, future_path):
        signed = storage.create_signed_url(path)
        query = parse_qs(urlparse(signed).query)
        res = test_client.get(
            "/api/v1/storage/download",
            params={
                "path": path,
                "expires_at": query["expires_at"][0],
                "signature": query["signature"][0],
            },
            headers=headers,
        )
        assert res.status_code == 403


@pytest.mark.unit
def test_supabase_client_defaults_to_supabase_storage(mock_supabase, monkeypatch):
    monkeypatch.setenv("ENV", "production")
    monkeypatch.delenv("STORAGE_PROVIDER", raising=False)

    service = get_storage_service(supabase_client=mock_supabase)
    assert isinstance(service, SupabaseStorageService)
