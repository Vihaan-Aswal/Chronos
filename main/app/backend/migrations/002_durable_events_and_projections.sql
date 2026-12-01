-- ============================================================================
-- Chronos Migration: 002_durable_events_and_projections.sql
-- Workstream W2: Domain Contracts, Event Log, and Projections
--
-- session_events.participant_id stores the authenticated user ID, not a
-- session_participants row ID, so it deliberately has no foreign key.
-- ============================================================================

-- 1. Custom Types & Enums
DO $$ BEGIN
    CREATE TYPE actor_role_enum AS ENUM ('participant', 'teacher', 'system', 'admin');
EXCEPTION
    WHEN duplicate_object THEN null;
END $$;

DO $$ BEGIN
    CREATE TYPE event_source_enum AS ENUM ('browser', 'camera', 'server', 'teacher', 'meeting_provider');
EXCEPTION
    WHEN duplicate_object THEN null;
END $$;

DO $$ BEGIN
    CREATE TYPE event_type_enum AS ENUM (
        'SESSION_CREATED',
        'SESSION_STARTED',
        'SESSION_ENDED',
        'POLICY_CHANGED',
        'PARTICIPANT_JOINED',
        'PARTICIPANT_LEFT',
        'OBSERVATION_SAMPLE',
        'WINDOW_FINALIZED',
        'NO_DATA_ENTERED',
        'NO_DATA_EXITED',
        'CAMERA_STATE_CHANGED',
        'NETWORK_STATE_CHANGED',
        'IDENTITY_RESULT',
        'ACTIVE_PRESENCE_REQUESTED',
        'ACTIVE_PRESENCE_STARTED',
        'ACTIVE_PRESENCE_PASSED',
        'ACTIVE_PRESENCE_RETRY_REQUIRED',
        'ACTIVE_PRESENCE_TIMED_OUT',
        'ACTIVE_PRESENCE_DECLINED',
        'ACTIVE_PRESENCE_UNAVAILABLE',
        'PAGE_HIDDEN',
        'PAGE_VISIBLE',
        'WINDOW_BLURRED',
        'WINDOW_FOCUSED',
        'FULLSCREEN_ENTERED',
        'FULLSCREEN_EXITED',
        'RESOURCE_PUBLISHED',
        'RESOURCE_OPENED',
        'RESOURCE_CLOSED',
        'EXTERNAL_RESOURCE_CLICKED',
        'ANSWER_DRAFT_SAVED',
        'ANSWER_SUBMITTED',
        'ANSWER_REPLACED',
        'ANSWER_MARKED_LATE',
        'STUDENT_NUDGED',
        'STUDENT_CONTEXT_ADDED',
        'CASE_CREATED',
        'CASE_UPDATED',
        'CASE_RESOLVED',
        'TEACHER_ACTION_RECORDED'
    );
EXCEPTION
    WHEN duplicate_object THEN null;
END $$;


-- 2. Durable Event Store
CREATE TABLE IF NOT EXISTS session_events (
    event_id TEXT PRIMARY KEY,
    server_sequence BIGSERIAL NOT NULL,
    tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    session_id TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
    participant_id TEXT NULL,
    event_type event_type_enum NOT NULL,
    schema_version INT NOT NULL DEFAULT 1,
    actor_id TEXT NOT NULL,
    actor_role actor_role_enum NOT NULL DEFAULT 'system',
    source event_source_enum NOT NULL DEFAULT 'server',
    occurred_at TIMESTAMPTZ NOT NULL,
    received_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    correlation_id TEXT NULL,
    causation_id TEXT NULL,
    policy_id policy_id_enum NOT NULL,
    policy_version TEXT NOT NULL DEFAULT 'v1',
    model_versions JSONB NOT NULL DEFAULT '{}'::jsonb,
    is_demo BOOLEAN NOT NULL DEFAULT FALSE,
    payload JSONB NOT NULL DEFAULT '{}'::jsonb,

    CONSTRAINT uq_session_server_sequence UNIQUE (session_id, server_sequence)
);

CREATE INDEX IF NOT EXISTS idx_session_events_session_seq ON session_events(tenant_id, session_id, server_sequence);
CREATE INDEX IF NOT EXISTS idx_session_events_participant ON session_events(session_id, participant_id, server_sequence);
CREATE INDEX IF NOT EXISTS idx_session_events_tenant_type_rec ON session_events(tenant_id, event_type, received_at DESC);
CREATE INDEX IF NOT EXISTS idx_session_events_session_rec ON session_events(session_id, received_at DESC);
CREATE INDEX IF NOT EXISTS idx_session_events_demo ON session_events(session_id, is_demo);

-- Maintenance rule (replaces the old blocking trigger):
--   1. Application code never UPDATEs session_events.
--   2. The retention / DSR deletion service is the only writer allowed to
--      DELETE events, and only after legal-hold checks pass.
-- Enforcing this in the application is required because a blanket trigger
-- would also block legitimate erasure requests.
--
-- Existing deployments may still have the old trigger from migration 002.
DROP TRIGGER IF EXISTS trg_session_events_append_only ON session_events;
DROP FUNCTION IF EXISTS prevent_session_event_modification();


-- 3. Participant Projections Table
CREATE TABLE IF NOT EXISTS participant_projections (
    session_id TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
    participant_id TEXT NOT NULL,
    observation_state TEXT NOT NULL DEFAULT 'OBSERVABLE',
    coverage_ratio NUMERIC(4, 2) NOT NULL DEFAULT 1.00 CHECK (coverage_ratio >= 0.00 AND coverage_ratio <= 1.00),
    active_reason_codes JSONB NOT NULL DEFAULT '[]'::jsonb,
    technical_reasons JSONB NOT NULL DEFAULT '[]'::jsonb,
    attention_pattern TEXT NOT NULL DEFAULT 'UNKNOWN',
    warning_streak INT NOT NULL DEFAULT 0 CHECK (warning_streak >= 0),
    clean_streak INT NOT NULL DEFAULT 0 CHECK (clean_streak >= 0),
    identity_state TEXT NOT NULL DEFAULT 'NOT_REQUESTED',
    active_presence_state TEXT NOT NULL DEFAULT 'NOT_REQUESTED',
    browser_context TEXT NOT NULL DEFAULT 'NO_ACTIVE_EVENT',
    case_state TEXT NOT NULL DEFAULT 'NONE',
    student_context_count INT NOT NULL DEFAULT 0 CHECK (student_context_count >= 0),
    teacher_action_count INT NOT NULL DEFAULT 0 CHECK (teacher_action_count >= 0),
    last_event_sequence BIGINT NOT NULL DEFAULT 0,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),

    PRIMARY KEY (session_id, participant_id)
);

CREATE INDEX IF NOT EXISTS idx_participant_projections_case ON participant_projections(session_id, case_state);
CREATE INDEX IF NOT EXISTS idx_participant_projections_observation ON participant_projections(session_id, observation_state);


-- 4. Finalized Windows Table
CREATE TABLE IF NOT EXISTS finalized_windows (
    window_id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
    participant_id TEXT NOT NULL,
    window_start TIMESTAMPTZ NOT NULL,
    window_end TIMESTAMPTZ NOT NULL,
    expected_segments INT NOT NULL CHECK (expected_segments > 0),
    usable_segments INT NOT NULL CHECK (usable_segments >= 0),
    coverage_ratio NUMERIC(4, 2) NOT NULL CHECK (coverage_ratio >= 0.00 AND coverage_ratio <= 1.00),
    observation_state TEXT NOT NULL,
    classification TEXT NOT NULL,
    cue_exposure_seconds NUMERIC(5, 2) NOT NULL DEFAULT 0.00 CHECK (cue_exposure_seconds >= 0.00),
    warning_streak INT NOT NULL DEFAULT 0 CHECK (warning_streak >= 0),
    clean_streak INT NOT NULL DEFAULT 0 CHECK (clean_streak >= 0),
    reason_codes JSONB NOT NULL DEFAULT '[]'::jsonb,
    technical_reasons JSONB NOT NULL DEFAULT '[]'::jsonb,
    is_demo BOOLEAN NOT NULL DEFAULT FALSE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),

    CONSTRAINT chk_window_usable_lte_expected CHECK (usable_segments <= expected_segments),
    CONSTRAINT chk_window_timerange CHECK (window_end > window_start)
);

CREATE INDEX IF NOT EXISTS idx_finalized_windows_session_participant ON finalized_windows(session_id, participant_id, window_start ASC);
CREATE INDEX IF NOT EXISTS idx_finalized_windows_classification ON finalized_windows(session_id, classification);


-- 5. Session Summaries Table
CREATE TABLE IF NOT EXISTS session_summaries (
    session_id TEXT PRIMARY KEY REFERENCES sessions(session_id) ON DELETE CASCADE,
    tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    total_participants INT NOT NULL DEFAULT 0 CHECK (total_participants >= 0),
    avg_attention_score NUMERIC(5, 2) NULL CHECK (avg_attention_score IS NULL OR (avg_attention_score >= 0.00 AND avg_attention_score <= 100.00)),
    total_cases INT NOT NULL DEFAULT 0 CHECK (total_cases >= 0),
    unresolved_cases INT NOT NULL DEFAULT 0 CHECK (unresolved_cases >= 0),
    technical_incidents_count INT NOT NULL DEFAULT 0 CHECK (technical_incidents_count >= 0),
    windows_evaluated INT NOT NULL DEFAULT 0 CHECK (windows_evaluated >= 0),
    warning_windows INT NOT NULL DEFAULT 0 CHECK (warning_windows >= 0),
    clean_windows INT NOT NULL DEFAULT 0 CHECK (clean_windows >= 0),
    no_data_windows INT NOT NULL DEFAULT 0 CHECK (no_data_windows >= 0),
    final_status TEXT NOT NULL DEFAULT 'ACTIVE',
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_session_summaries_tenant ON session_summaries(tenant_id, updated_at DESC);


-- 6. Resource Projections Table
CREATE TABLE IF NOT EXISTS resource_projections (
    resource_id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
    type TEXT NOT NULL CHECK (type IN ('uploaded_pdf', 'uploaded_image', 'external_link')),
    title TEXT NOT NULL,
    description TEXT NULL,
    storage_path TEXT NULL,
    declared_url TEXT NULL,
    allowed_domain TEXT NULL,
    allowed_from TIMESTAMPTZ NULL,
    allowed_until TIMESTAMPTZ NULL,
    required BOOLEAN NOT NULL DEFAULT FALSE,
    is_primary BOOLEAN NOT NULL DEFAULT FALSE,
    immutable_after_start BOOLEAN NOT NULL DEFAULT TRUE,
    content_hash TEXT NULL,
    size_bytes BIGINT NOT NULL DEFAULT 0 CHECK (size_bytes >= 0),
    created_by TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_resource_projections_session ON resource_projections(session_id);


-- 7. Answer Projections Table
CREATE TABLE IF NOT EXISTS answer_projections (
    answer_id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
    participant_id TEXT NOT NULL,
    version INT NOT NULL DEFAULT 1 CHECK (version >= 0),
    status TEXT NOT NULL DEFAULT 'DRAFT' CHECK (status IN ('DRAFT', 'SUBMITTED', 'REPLACED', 'LATE')),
    artifact_type TEXT NOT NULL DEFAULT 'pdf_upload',
    typed_content TEXT NULL,
    client_submission_id TEXT NULL,
    content_hash TEXT NULL,
    byte_size BIGINT NOT NULL DEFAULT 0 CHECK (byte_size >= 0),
    storage_path TEXT NULL,
    submitted_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    is_late BOOLEAN NOT NULL DEFAULT FALSE
);

-- Drafts are version 0 and may be saved repeatedly; only final versions must be
-- unique per participant.
CREATE UNIQUE INDEX IF NOT EXISTS uq_answer_submitted_version
ON answer_projections(session_id, participant_id, version)
WHERE status IN ('SUBMITTED', 'REPLACED', 'LATE');

CREATE INDEX IF NOT EXISTS idx_answer_projections_lookup ON answer_projections(session_id, participant_id, status);


-- 8. Report Read Models Table
CREATE TABLE IF NOT EXISTS report_read_models (
    session_id TEXT PRIMARY KEY REFERENCES sessions(session_id) ON DELETE CASCADE,
    tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    report JSONB NOT NULL DEFAULT '{}'::jsonb,
    generated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_report_read_models_tenant ON report_read_models(tenant_id, generated_at DESC);
