/**
 * Modular Verification Service Abstraction
 * Currently active channel: 'email'
 * Structured to allow seamless migration/extension to 'sms' OTP in the next stage
 * without rewriting the forms or verification workflow.
 */

export type VerificationChannel = 'email' | 'sms';

export const DEFAULT_VERIFICATION_CHANNEL: VerificationChannel = 'email';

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
  fallbackCode?: string;
  devCodeNotice?: string;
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
      channel: payload.channel || DEFAULT_VERIFICATION_CHANNEL,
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
      channel: payload.channel || DEFAULT_VERIFICATION_CHANNEL,
      email: payload.email,
      phone: payload.phone,
      code: payload.code,
      verificationToken: payload.verificationToken || undefined,
    }),
  });
  const data = await res.json();
  return { ok: res.ok, data };
}
