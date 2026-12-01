"""Opt-in live smoke tests for the real Supabase project.

Offline CI never collects this directory (`pytest.ini` has `testpaths = tests`).
Run explicitly after configuring `main/app/backend/.env` and
`main/app/frontend/.env`:

    cd main/app/backend
    RUN_LIVE_SUPABASE_TESTS=1 .venv/Scripts/python -m pytest tests_live -q

Creates only `qa-` users and deletes them before finishing.
"""
import os
import time
import uuid
from pathlib import Path

import pytest

pytestmark = [
    pytest.mark.integration,
    pytest.mark.skipif(
        os.getenv("RUN_LIVE_SUPABASE_TESTS") != "1",
        reason="live Supabase tests are opt-in: set RUN_LIVE_SUPABASE_TESTS=1",
    ),
]

BACKEND_DIR = Path(__file__).resolve().parents[1]
APP_DIR = BACKEND_DIR.parent
BUCKET = "chronos-artifacts"

REQUIRED_TABLES = [
    "tenants",
    "tenant_members",
    "sessions",
    "session_participants",
    "session_events",
    "identity_embeddings",
    "session_analytics",
    "participant_projections",
    "finalized_windows",
    "session_summaries",
    "resource_projections",
    "answer_projections",
    "report_read_models",
    "consent_records",
    "legal_holds",
    "deletion_requests",
    "deletion_audit_tombstones",
    "audit_logs",
]


@pytest.fixture(scope="module")
def credentials():
    from dotenv import load_dotenv

    load_dotenv(BACKEND_DIR / ".env")
    load_dotenv(APP_DIR / "frontend" / ".env")
    url = os.getenv("SUPABASE_URL")
    service_key = os.getenv("SUPABASE_SERVICE_ROLE_KEY")
    anon_key = os.getenv("VITE_SUPABASE_ANON_KEY")
    if not url or not service_key:
        pytest.skip("SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY are not configured")
    return url.strip().strip('"'), service_key.strip().strip('"'), (
        anon_key.strip().strip('"') if anon_key else None
    )


@pytest.fixture(scope="module")
def live(credentials):
    from supabase import create_client

    url, service_key, _ = credentials
    return create_client(url, service_key)


def test_live_schema_has_every_application_table(live):
    missing = {}
    for table in REQUIRED_TABLES:
        try:
            live.table(table).select("*", count="exact").limit(1).execute()
        except Exception as exc:  # noqa: BLE001 - report the provider error verbatim
            missing[table] = str(exc)

    assert not missing, (
        "Missing/incompatible live tables. Run migrations/000_live_preflight.sql, "
        f"then 001-003. Failures: {missing}"
    )


def test_live_storage_has_private_artifact_bucket(live):
    buckets = live.storage.list_buckets()
    by_name = {}
    for bucket in buckets:
        name = bucket.get("name") if isinstance(bucket, dict) else bucket.name
        is_public = (
            bucket.get("public") if isinstance(bucket, dict) else getattr(bucket, "public", None)
        )
        by_name[name] = is_public

    assert BUCKET in by_name, f"bucket '{BUCKET}' is missing; create it as a private bucket"
    assert by_name[BUCKET] is False, f"bucket '{BUCKET}' must be private"

    path = f"qa/{uuid.uuid4().hex}/probe.txt"
    try:
        live.storage.from_(BUCKET).upload(path, b"qa-probe", {"content-type": "text/plain"})
        assert live.storage.from_(BUCKET).download(path) == b"qa-probe"
    finally:
        live.storage.from_(BUCKET).remove([path])


def test_live_auth_qa_user_roundtrip(credentials):
    from supabase import create_client

    url, service_key, anon_key = credentials
    if not anon_key:
        pytest.skip("VITE_SUPABASE_ANON_KEY is required for the sign-in roundtrip")

    admin = create_client(url, service_key)
    anon = create_client(url, anon_key)
    email = f"qa-live-{int(time.time())}-{uuid.uuid4().hex[:6]}@chronos.test"
    password = f"Qa!{uuid.uuid4().hex[:16]}"
    user_id = None
    try:
        created = admin.auth.admin.create_user(
            {
                "email": email,
                "password": password,
                "email_confirm": True,
                "app_metadata": {"role": "teacher", "tenant_id": f"ten-qa-{uuid.uuid4().hex[:6]}"},
            }
        )
        user_id = created.user.id

        session = anon.auth.sign_in_with_password(
            {"email": email, "password": password}
        ).session
        assert session.access_token
        assert session.user.id == user_id
    finally:
        if user_id:
            admin.auth.admin.delete_user(user_id)


def _create_qa_user(admin, role, tenant):
    email = f"qa-live-{role}-{int(time.time())}-{uuid.uuid4().hex[:6]}@chronos.test"
    password = f"Qa!{uuid.uuid4().hex[:16]}"
    created = admin.auth.admin.create_user(
        {
            "email": email,
            "password": password,
            "email_confirm": True,
            "app_metadata": {"role": role, "tenant_id": tenant},
        }
    )
    return created.user.id, email, password


def test_live_end_to_end_flow(credentials):
    """Session lifecycle, telemetry, report and analytics on the live project."""
    from fastapi.testclient import TestClient
    from supabase import create_client

    url, service_key, anon_key = credentials
    if not anon_key:
        pytest.skip("VITE_SUPABASE_ANON_KEY is required for the sign-in roundtrip")

    import main

    tenant = f"ten-qa-{uuid.uuid4().hex[:8]}"
    admin = create_client(url, service_key)
    anon = create_client(url, anon_key)
    teacher_id = student_id = session_id = None
    try:
        admin.table("tenants").upsert({"id": tenant, "name": "QA live tenant"}).execute()
        teacher_id, teacher_email, teacher_password = _create_qa_user(admin, "teacher", tenant)
        student_id, student_email, student_password = _create_qa_user(admin, "student", tenant)
        teacher_token = anon.auth.sign_in_with_password(
            {"email": teacher_email, "password": teacher_password}
        ).session.access_token
        student_token = anon.auth.sign_in_with_password(
            {"email": student_email, "password": student_password}
        ).session.access_token
        teacher_h = {"Authorization": f"Bearer {teacher_token}"}
        student_h = {"Authorization": f"Bearer {student_token}"}

        with TestClient(main.app) as client:
            res = client.post(
                "/session/create",
                headers=teacher_h,
                json={"title": "qa live e2e", "policy_id": "CLASSROOM"},
            )
            assert res.status_code == 200, res.text
            session_id = res.json()["session"]["session_id"]

            res = client.post(f"/session/{session_id}/start", headers=teacher_h)
            assert res.status_code == 200, res.text

            res = client.post(
                f"/session/{session_id}/admission",
                headers=student_h,
                json={"consent_granted": True},
            )
            assert res.status_code == 200, res.text

            for headers, role in ((teacher_h, "teacher"), (student_h, "student")):
                res = client.post(f"/session/{session_id}/meeting-token", headers=headers)
                assert res.status_code == 200, res.text
                assert res.json()["role"] == role

            res = client.post(
                "/api/v1/events/ingest",
                headers=student_h,
                json={
                    "event_id": str(uuid.uuid4()),
                    "event_type": "OBSERVATION_SAMPLE",
                    "tenant_id": tenant,
                    "session_id": session_id,
                    "participant_id": student_id,
                    "actor_id": student_id,
                    "actor_role": "participant",
                    "source": "browser",
                    "occurred_at": "2026-11-25T10:00:00+00:00",
                    "policy_id": "CLASSROOM",
                    "is_demo": False,
                    "payload": {"attention_score": 0.8},
                },
            )
            assert res.status_code == 200, res.text

            res = client.get(f"/api/v1/sessions/{session_id}/events", headers=teacher_h)
            assert res.status_code == 200, res.text
            assert res.json()["count"] >= 1

            res = client.get(f"/api/v1/sessions/{session_id}/report", headers=teacher_h)
            assert res.status_code == 200, res.text

            res = client.post(
                "/session/save-analytics",
                headers=teacher_h,
                json={
                    "session_id": session_id,
                    "start_time": "2026-11-25T10:00:00+00:00",
                    "end_time": "2026-11-25T10:30:00+00:00",
                    "duration_minutes": 30,
                    "avg_engagement_score": 0.8,
                    "total_students": 1,
                    "metrics_timeline": [],
                    "tpi": 80,
                },
            )
            assert res.status_code == 200, res.text

            res = client.get(f"/session/{session_id}/analytics", headers=teacher_h)
            assert res.status_code == 200, res.text
            assert res.json()["exists"] is True

            res = client.get("/session/analytics/list", headers=teacher_h)
            assert res.status_code == 200, res.text
            assert any(s["session_id"] == session_id for s in res.json()["sessions"])

            res = client.post(f"/session/{session_id}/end", headers=teacher_h)
            assert res.status_code == 200, res.text
    finally:
        if session_id:
            try:
                admin.table("session_analytics").delete().eq("session_id", session_id).execute()
                admin.table("sessions").delete().eq("session_id", session_id).execute()
            except Exception as exc:  # noqa: BLE001
                print("live cleanup rows failed:", exc)
        try:
            admin.table("tenants").delete().eq("id", tenant).execute()
        except Exception as exc:  # noqa: BLE001
            print("live cleanup tenant failed:", exc)
        for user_id in (teacher_id, student_id):
            if user_id:
                try:
                    admin.auth.admin.delete_user(user_id)
                except Exception as exc:  # noqa: BLE001
                    print("live cleanup user failed:", exc)
