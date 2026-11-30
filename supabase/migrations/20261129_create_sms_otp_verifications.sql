-- Migration: SMS OTP Verification System (Textbee + Le Fennec Malin)
-- Creates secure OTP verification storage, verified user phone tracking, and IP rate-limit audit logs.
-- Strict Row Level Security (RLS) ensures clients NEVER access OTP hashes directly; only backend service_role operates on these tables.

CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- 1. OTP Challenge Records (stores ONLY cryptographic HMAC-SHA256 hashes, never plaintext OTPs)
CREATE TABLE IF NOT EXISTS public.sms_otp_verifications (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id text NOT NULL,
  phone_e164 text NOT NULL,
  otp_hash text NOT NULL,
  expires_at timestamptz NOT NULL,
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  max_attempts integer NOT NULL DEFAULT 5 CHECK (max_attempts > 0),
  last_requested_at timestamptz NOT NULL DEFAULT now(),
  verified boolean NOT NULL DEFAULT false,
  verified_at timestamptz,
  invalidated boolean NOT NULL DEFAULT false,
  request_ip_hash text,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_sms_otp_user_phone_created
  ON public.sms_otp_verifications (user_id, phone_e164, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_sms_otp_phone_created
  ON public.sms_otp_verifications (phone_e164, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_sms_otp_expires_at
  ON public.sms_otp_verifications (expires_at);

-- 2. Verified User Phone State (persists verified phone per user and triggers re-verification when phone changes)
CREATE TABLE IF NOT EXISTS public.verified_user_phones (
  user_id text PRIMARY KEY,
  phone_e164 text NOT NULL,
  phone_verified boolean NOT NULL DEFAULT true,
  verified_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_verified_user_phones_e164
  ON public.verified_user_phones (phone_e164);

-- 3. IP Rate-Limiting Audit Table (stores hashed IPs only)
CREATE TABLE IF NOT EXISTS public.sms_otp_ip_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  ip_hash text NOT NULL,
  action text NOT NULL CHECK (action IN ('send', 'verify')),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_sms_otp_ip_action_created
  ON public.sms_otp_ip_requests (ip_hash, action, created_at DESC);

-- Enable strict Row Level Security on all OTP tables
ALTER TABLE public.sms_otp_verifications ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.verified_user_phones ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.sms_otp_ip_requests ENABLE ROW LEVEL SECURITY;

-- Block direct client access (anon & authenticated roles) — backend uses SUPABASE_SERVICE_ROLE_KEY exclusively
DROP POLICY IF EXISTS "deny_all_sms_otp_verifications" ON public.sms_otp_verifications;
CREATE POLICY "deny_all_sms_otp_verifications"
  ON public.sms_otp_verifications
  AS RESTRICTIVE
  FOR ALL
  TO anon, authenticated
  USING (false)
  WITH CHECK (false);

DROP POLICY IF EXISTS "deny_all_verified_user_phones" ON public.verified_user_phones;
CREATE POLICY "deny_all_verified_user_phones"
  ON public.verified_user_phones
  AS RESTRICTIVE
  FOR ALL
  TO anon, authenticated
  USING (false)
  WITH CHECK (false);

DROP POLICY IF EXISTS "deny_all_sms_otp_ip_requests" ON public.sms_otp_ip_requests;
CREATE POLICY "deny_all_sms_otp_ip_requests"
  ON public.sms_otp_ip_requests
  AS RESTRICTIVE
  FOR ALL
  TO anon, authenticated
  USING (false)
  WITH CHECK (false);
