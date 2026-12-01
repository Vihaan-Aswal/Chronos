"""Shared ISO date helper contracts (lean follow-up)."""
from datetime import datetime, timezone

import pytest

import observation.state_machine as state_machine
import observation.window_evaluator as window_evaluator
from time_utils import normalize_optional_dt, parse_iso_datetime


@pytest.mark.unit
def test_optional_helper_handles_none_malformed_and_naive_values():
    assert normalize_optional_dt(None) is None
    assert normalize_optional_dt("not-a-date") is None
    assert normalize_optional_dt("2026-08-20T10:00:00Z").tzinfo == timezone.utc
    assert normalize_optional_dt(datetime(2026, 8, 20, 10, 0, 0)).tzinfo == timezone.utc


@pytest.mark.unit
def test_fallback_now_behaviour_is_preserved():
    assert parse_iso_datetime(None, fallback_now=True).tzinfo == timezone.utc
    assert parse_iso_datetime("not-a-date", fallback_now=True).tzinfo == timezone.utc


@pytest.mark.unit
def test_observation_modules_use_the_shared_helpers():
    assert state_machine.normalize_optional_dt is normalize_optional_dt
    assert window_evaluator.normalize_optional_dt is normalize_optional_dt
