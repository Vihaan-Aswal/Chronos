-- ============================================================================
-- Chronos preflight: 000_live_preflight.sql
--
-- Run this ONCE in the Supabase SQL editor before 001-003 when the project was
-- previously set up with the old hand-written tables.
--
-- The live project may already contain:
--   identity_embeddings  (embedding DOUBLE PRECISION[], no tenant_id)
--   session_analytics    (id UUID, no tenant_id, no tpi)
-- Migrations 001/003 use CREATE TABLE IF NOT EXISTS, so those two tables would
-- keep the old shape and every application query would fail. Renaming them is
-- non-destructive: the old rows are preserved for inspection/export.
--
-- This script never drops or truncates anything.
-- ============================================================================

DO $$
BEGIN
    IF to_regclass('public.identity_embeddings') IS NOT NULL
       AND to_regclass('public.legacy_identity_embeddings') IS NULL THEN
        ALTER TABLE public.identity_embeddings RENAME TO legacy_identity_embeddings;
    END IF;

    IF to_regclass('public.session_analytics') IS NOT NULL
       AND to_regclass('public.legacy_session_analytics') IS NULL THEN
        ALTER TABLE public.session_analytics RENAME TO legacy_session_analytics;
    END IF;
END $$;

-- Private artifact bucket used by the backend storage provider.
INSERT INTO storage.buckets (id, name, public)
VALUES ('chronos-artifacts', 'chronos-artifacts', false)
ON CONFLICT (id) DO NOTHING;
