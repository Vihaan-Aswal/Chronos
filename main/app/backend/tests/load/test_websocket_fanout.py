"""
Opt-in WebSocket fan-out load / soak test.

Not part of the default CI run. Marked `load`; execute with:

    pytest -m load tests/load/test_websocket_fanout.py -s

Thresholds (documented in TESTING.md):
- p95 teacher broadcast latency < 250 ms
- zero dropped or reordered broadcasts
- bounded memory growth (< 30 MB over the measured window)

Knobs:
- LOAD_STUDENTS (default 50, max 200)
- LOAD_ROUNDS (default 20)
- LOAD_SOAK_SECONDS (default 0; set 600 for a 10-minute soak)
"""
import os
import statistics
import time
import tracemalloc
from contextlib import ExitStack
from datetime import datetime, timezone

import pytest
from fastapi.testclient import TestClient

import main
from tests.conftest import generate_test_jwt
from tests.fixtures.synthetic_factories import (
    make_synthetic_session,
    make_synthetic_tenant,
    make_synthetic_tenant_member,
    make_synthetic_user,
)

pytestmark = pytest.mark.load

P95_BUDGET_MS = 250.0
MEMORY_GROWTH_BUDGET_BYTES = 30 * 1024 * 1024


@pytest.fixture
def load_db(mock_supabase):
    mock_supabase.reset()
    mock_supabase.table("tenants").insert(make_synthetic_tenant("ten-load", "Load Tenant")).execute()
    mock_supabase.table("tenant_members").insert(
        [
            make_synthetic_tenant_member("usr-load-teach", "ten-load", "teacher"),
            *[
                make_synthetic_tenant_member(f"usr-load-{i:03d}", "ten-load", "student")
                for i in range(1, 201)
            ],
        ]
    ).execute()
    mock_supabase.table("users").insert(
        [
            make_synthetic_user("usr-load-teach", "ten-load", "teacher"),
            *[
                make_synthetic_user(f"usr-load-{i:03d}", "ten-load", "student")
                for i in range(1, 201)
            ],
        ]
    ).execute()
    mock_supabase.table("sessions").insert(
        make_synthetic_session("ses-load", "ten-load", "usr-load-teach", status="ACTIVE")
    ).execute()
    mock_supabase.table("session_participants").insert(
        [
            {
                "session_id": "ses-load",
                "user_id": f"usr-load-{i:03d}",
                "tenant_id": "ten-load",
                "status": "ADMITTED",
                "role": "student",
            }
            for i in range(1, 201)
        ]
    ).execute()
    return mock_supabase


@pytest.mark.load
def test_websocket_fanout_latency_loss_and_memory(test_client: TestClient, load_db):
    student_count = min(int(os.getenv("LOAD_STUDENTS", "50")), 200)
    rounds = int(os.getenv("LOAD_ROUNDS", "20"))
    soak_seconds = int(os.getenv("LOAD_SOAK_SECONDS", "0"))
    cadence_seconds = float(os.getenv("LOAD_CADENCE_SECONDS", "0"))

    teacher_token = generate_test_jwt("usr-load-teach", "ten-load", "teacher")
    student_tokens = {
        f"usr-load-{i:03d}": generate_test_jwt(f"usr-load-{i:03d}", "ten-load", "student")
        for i in range(1, student_count + 1)
    }

    latencies_ms = []
    received = 0
    sent = 0
    sequences = []

    tracemalloc.start()
    baseline, _ = tracemalloc.get_traced_memory()
    started = time.monotonic()

    with test_client.websocket_connect(f"/ws/teacher/ses-load?token={teacher_token}") as teacher_ws:
        with ExitStack() as stack:
            sockets = [
                stack.enter_context(
                    test_client.websocket_connect(f"/ws/engagement/ses-load?token={token}")
                )
                for token in student_tokens.values()
            ]
            for round_index in range(rounds):
                for participant_id, ws in zip(student_tokens.keys(), sockets):
                    sent += 1
                    sample = {
                        "type": "OBSERVATION_SAMPLE",
                        "event_id": f"load-{participant_id}-{round_index}",
                        "occurred_at": datetime.now(timezone.utc).isoformat(),
                        "payload": {
                            "sample_id": f"load-{participant_id}-{round_index}",
                            "usable": True,
                            "face_count": 1,
                            "quality_score": 0.95,
                            "head_pose": {"yaw_deg": 0.0, "pitch_deg": 0.0, "roll_deg": 0.0},
                            "technical_reasons": [],
                        },
                    }
                    sent_at = time.perf_counter()
                    ws.send_json(sample)
                    broadcast = teacher_ws.receive_json()
                    latencies_ms.append((time.perf_counter() - sent_at) * 1000)
                    received += 1
                    assert broadcast["participant_id"] == participant_id
                    sequences.append(broadcast["payload"].get("sample_id"))
                if cadence_seconds:
                    time.sleep(cadence_seconds)
                if soak_seconds and (time.monotonic() - started) >= soak_seconds:
                    break

    elapsed = time.monotonic() - started
    current, _ = tracemalloc.get_traced_memory()
    growth = current - baseline
    tracemalloc.stop()

    p95 = statistics.quantiles(latencies_ms, n=100)[94] if len(latencies_ms) >= 100 else max(latencies_ms)
    p50 = statistics.median(latencies_ms)

    print(
        f"\n[load] students={student_count} rounds={rounds} sent={sent} received={received} "
        f"elapsed={elapsed:.2f}s p50={p50:.2f}ms p95={p95:.2f}ms growth={growth / 1024 / 1024:.1f}MB"
    )

    assert received == sent, f"dropped broadcasts: sent={sent} received={received}"
    assert len(sequences) == len(set(sequences)), "duplicate broadcasts detected"
    assert p95 < P95_BUDGET_MS, f"p95 {p95:.1f}ms exceeds budget {P95_BUDGET_MS}ms"
    assert growth < MEMORY_GROWTH_BUDGET_BYTES, f"memory grew {growth} bytes"

    # Every student must be disconnected cleanly (no lingering connections)
    assert not any(
        session.get("students") for session in main.manager.connections.values()
    ), "student sockets were not cleaned up"
