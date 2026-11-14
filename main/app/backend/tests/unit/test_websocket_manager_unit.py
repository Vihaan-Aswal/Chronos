"""Unit coverage for the WebSocket fan-out manager."""
import asyncio
import json

import pytest

import websocket_manager
from websocket_manager import ConnectionManager


class FakeSocket:
    def __init__(self, fail=False):
        self.accepted = False
        self.sent = []
        self.fail = fail

    async def accept(self):
        self.accepted = True

    async def send_text(self, text):
        if self.fail:
            raise RuntimeError("socket closed")
        self.sent.append(text)


@pytest.fixture
def manager():
    m = ConnectionManager()
    websocket_manager.manager = m
    return m


def run(coro):
    return asyncio.run(coro)


@pytest.mark.unit
def test_connect_and_disconnect_student_cleans_empty_session(manager):
    ws = FakeSocket()
    run(manager.connect_student("s1", "u1", ws))
    assert ws.accepted is True
    assert manager.connections["s1"]["students"]["u1"] is ws

    manager.disconnect_student("s1", "u1")
    assert "s1" not in manager.connections

    # Unknown session/user is a no-op, never raises
    manager.disconnect_student("missing", "u1")
    manager.disconnect_student("s1", "u1")


@pytest.mark.unit
def test_disconnect_student_keeps_session_when_teacher_present(manager):
    student, teacher = FakeSocket(), FakeSocket()
    run(manager.connect_student("s1", "u1", student))
    run(manager.connect_teacher("s1", teacher, teacher_id="t1"))
    manager.disconnect_student("s1", "u1")
    assert "s1" in manager.connections
    assert manager.connections["s1"]["students"] == {}


@pytest.mark.unit
def test_teacher_connect_disconnect_tracks_ids(manager):
    ws = FakeSocket()
    run(manager.connect_teacher("s1", ws, teacher_id="t1"))
    assert manager.connections["s1"]["teacher_ids"][ws] == "t1"
    manager.disconnect_teacher("s1", ws)
    assert "s1" not in manager.connections
    manager.disconnect_teacher("missing", ws)


@pytest.mark.unit
def test_broadcast_to_teachers_fanout_and_dead_socket_cleanup(manager):
    live, dead = FakeSocket(), FakeSocket(fail=True)
    run(manager.connect_teacher("s1", live, teacher_id="t1"))
    run(manager.connect_teacher("s1", dead, teacher_id="t2"))

    run(manager.broadcast_to_teachers("s1", {"type": "cases_update"}))
    assert json.loads(live.sent[0]) == {"type": "cases_update"}
    assert dead not in manager.connections["s1"]["teachers"]

    # No session / no teachers: silent no-op
    run(manager.broadcast_to_teachers("missing", {"x": 1}))
    manager.connections["s2"] = {"students": {}, "teachers": set(), "teacher_ids": {}}
    run(manager.broadcast_to_teachers("s2", {"x": 1}))


@pytest.mark.unit
def test_broadcast_to_students_removes_dead_sockets(manager):
    live, dead = FakeSocket(), FakeSocket(fail=True)
    run(manager.connect_student("s1", "u1", live))
    run(manager.connect_student("s1", "u2", dead))
    run(manager.broadcast_to_students("s1", {"type": "session_mode"}))
    assert json.loads(live.sent[0])["type"] == "session_mode"
    assert "u2" not in manager.connections["s1"]["students"]
    run(manager.broadcast_to_students("missing", {"x": 1}))


@pytest.mark.unit
def test_send_to_student_paths(manager):
    assert run(manager.send_to_student("missing", "u1", {"x": 1})) is False
    run(manager.connect_student("s1", "u1", FakeSocket()))
    assert run(manager.send_to_student("s1", "ghost", {"x": 1})) is False
    assert run(manager.send_to_student("s1", "u1", {"type": "nudge"})) is True

    broken = FakeSocket(fail=True)
    run(manager.connect_student("s1", "u2", broken))
    assert run(manager.send_to_student("s1", "u2", {"x": 1})) is False
    assert "u2" not in manager.connections["s1"]["students"]


@pytest.mark.unit
def test_disconnect_tolerates_malformed_connection_state(manager):
    class Exploding:
        def __contains__(self, item):
            raise RuntimeError("boom")

    manager.connections["s1"] = {"students": Exploding(), "teachers": set(), "teacher_ids": {}}
    assert manager.disconnect_student("s1", "u1") is None
