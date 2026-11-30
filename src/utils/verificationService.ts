/**
 * Modular Verification Service Abstraction
 * Active channel: 'sms' (Textbee SMS OTP with 6-digit codes, 5-min expiry, 60s resend cooldown).
 */

export type VerificationChannel = 'email' | 'sms';

export const DEFAULT_VERIFICATION_CHANNEL: VerificationChannel = 'sms';

export const OTP_UI_MESSAGES = {
  SENT: 'Un code de vérification a été envoyé à votre numéro.',
  RESENT: 'Un nouveau code de vérification a été envoyé.',
  INCORRECT: 'Le code saisi est incorrect. Veuillez réessayer.',
  EXPIRED: 'Ce code a expiré. Veuillez demander un nouveau code.',
  VERIFIED: 'Votre numéro de téléphone a été vérifié avec succès.',
} as const;

const SESSION_STORAGE_KEY = 'fennec_otp_session_token';
const PROOF_STORAGE_KEY = 'fennec_otp_verified_proof';

function safeStorageGet(key: string): string | null {
  try {
    return typeof window !== 'undefined' && window.sessionStorage ? window.sessionStorage.getItem(key) : null;
  } catch {
    return null;
  }
}

function safeStorageSet(key: string, val: string): void {
  try {
    if (typeof window !== 'undefined' && window.sessionStorage) {
      window.sessionStorage.setItem(key, val);
    }
  } catch {
    // ignore storage errors in restricted iframes
  }
}

function safeStorageRemove(key: string): void {
  try {
    if (typeof window !== 'undefined' && window.sessionStorage) {
      window.sessionStorage.removeItem(key);
    }
  } catch {
    // ignore
  }
}

export function getStoredOtpSessionToken(): string | null {
  return safeStorageGet(SESSION_STORAGE_KEY);
}

export function getStoredOtpProofToken(): string | null {
  return safeStorageGet(PROOF_STORAGE_KEY);
}

export function clearStoredOtpProofToken(): void {
  safeStorageRemove(PROOF_STORAGE_KEY);
}

export function buildOtpAuthHeaders(): Record<string, string> {
  const headers: Record<string, string> = {};
  const sessionToken = getStoredOtpSessionToken();
  const proofToken = getStoredOtpProofToken();
  if (sessionToken) {
    headers['X-Fennec-Session'] = sessionToken;
  }
  if (proofToken) {
    headers['X-Fennec-Otp-Proof'] = proofToken;
  }
  return headers;
}

export interface SmsOtpSendRequest {
  phone: string;
  phoneDialCode?: string;
  isResend?: boolean;
}

export interface SmsOtpSendResponse {
  success: boolean;
  code?: string;
  message?: string;
  error?: string;
  phone?: string;
  expiresAt?: number;
  expiresInSeconds?: number;
  resendAvailableAt?: number;
  cooldownSeconds?: number;
  retryAfterSeconds?: number;
  retryable?: boolean;
  challengeToken?: string;
  sessionToken?: string;
}

export interface SmsOtpVerifyRequest {
  phone: string;
  phoneDialCode?: string;
  code: string;
  challengeToken?: string | null;
}

export interface SmsOtpVerifyResponse {
  success: boolean;
  verified: boolean;
  code?: string;
  phone?: string;
  message?: string;
  error?: string;
  attemptsRemaining?: number;
  verificationProofToken?: string;
}

export interface SmsOtpStatusResponse {
  success: boolean;
  verified: boolean;
  phone: string | null;
  verifiedAt: string | null;
  requiresReverification?: boolean;
  sessionToken?: string;
}

export async function getOtpStatus(
  phone?: string,
  phoneDialCode?: string
): Promise<{ ok: boolean; data: SmsOtpStatusResponse }> {
  const params = new URLSearchParams();
  if (phone) params.set('phone', phone);
  if (phoneDialCode) params.set('phoneDialCode', phoneDialCode);
  const query = params.toString();
  const url = query ? `/api/otp/status/?${query}` : '/api/otp/status/';

  const res = await fetch(url, {
    method: 'GET',
    credentials: 'include',
    headers: buildOtpAuthHeaders(),
  });
  const data: SmsOtpStatusResponse = await res.json();
  if (data.sessionToken) {
    safeStorageSet(SESSION_STORAGE_KEY, data.sessionToken);
  }
  if (data.requiresReverification || !data.verified) {
    safeStorageRemove(PROOF_STORAGE_KEY);
  }
  return { ok: res.ok, data };
}

export async function sendSmsOtp(
  payload: SmsOtpSendRequest
): Promise<{ ok: boolean; data: SmsOtpSendResponse }> {
  const res = await fetch('/api/otp/send/', {
    method: 'POST',
    credentials: 'include',
    headers: {
      'Content-Type': 'application/json',
      ...buildOtpAuthHeaders(),
    },
    body: JSON.stringify({
      phone: payload.phone,
      phoneDialCode: payload.phoneDialCode,
      isResend: Boolean(payload.isResend),
    }),
  });
  const data: SmsOtpSendResponse = await res.json();
  if (data.sessionToken) {
    safeStorageSet(SESSION_STORAGE_KEY, data.sessionToken);
  }
  return { ok: res.ok, data };
}

export async function verifySmsOtp(
  payload: SmsOtpVerifyRequest
): Promise<{ ok: boolean; data: SmsOtpVerifyResponse }> {
  const res = await fetch('/api/otp/verify/', {
    method: 'POST',
    credentials: 'include',
    headers: {
      'Content-Type': 'application/json',
      ...buildOtpAuthHeaders(),
    },
    body: JSON.stringify({
      phone: payload.phone,
      phoneDialCode: payload.phoneDialCode,
      code: payload.code,
      challengeToken: payload.challengeToken || undefined,
    }),
  });
  const data: SmsOtpVerifyResponse = await res.json();
  if (res.ok && data.verified && data.verificationProofToken) {
    safeStorageSet(PROOF_STORAGE_KEY, data.verificationProofToken);
  }
  return { ok: res.ok, data };
}

// ─── Legacy exports preserved for compatibility ──────────────────────────────
export interface VerificationDispatchRequest {
  channel?: VerificationChannel;
  email: string;
  phone: string;
  firstName: string;
  lastName: string;
}

export interface VerificationDispatchResponse {
  success: boolean;
  channel: VerificationChannel;
  emailSent?: boolean;
  smsSent?: boolean;
  verificationToken?: string;
  error?: string;
  message?: string;
}

export interface VerificationCheckRequest {
  channel?: VerificationChannel;
  email: string;
  phone?: string;
  code: string;
  verificationToken?: string | null;
}

export interface VerificationCheckResponse {
  success: boolean;
  verified?: boolean;
  channel?: VerificationChannel;
  error?: string;
}

export async function dispatchVerificationCode(
  payload: VerificationDispatchRequest
): Promise<{ ok: boolean; data: VerificationDispatchResponse }> {
  const res = await fetch('/api/send-verification-code/', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      channel: payload.channel || 'email',
      email: payload.email,
      phone: payload.phone,
      firstName: payload.firstName,
      lastName: payload.lastName,
    }),
  });
  const data = await res.json();
  return { ok: res.ok, data };
}

export async function verifyVerificationCode(
  payload: VerificationCheckRequest
): Promise<{ ok: boolean; data: VerificationCheckResponse }> {
  const res = await fetch('/api/verify-code/', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      channel: payload.channel || 'email',
      email: payload.email,
      phone: payload.phone,
      code: payload.code,
      verificationToken: payload.verificationToken || undefined,
    }),
  });
  const data = await res.json();
  return { ok: res.ok, data };
}
