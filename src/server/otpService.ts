import crypto from "crypto";
import { validateInternationalPhone } from "../utils/phoneValidation.js";
import { buildOtpSmsMessage, sendTextbeeSms, TextbeeSendResult } from "./textbeeService.js";

export const OTP_LENGTH = 6;
export const OTP_TTL_MS = 5 * 60 * 1000; // 5 minutes
export const OTP_RESEND_COOLDOWN_MS = 60 * 1000; // 60 seconds
export const OTP_MAX_ATTEMPTS = 5;
export const OTP_MAX_REQUESTS_PER_PHONE_PER_HOUR = 5;
export const OTP_PHONE_RATE_WINDOW_MS = 60 * 60 * 1000; // 1 hour
export const OTP_IP_RATE_WINDOW_MS = 15 * 60 * 1000; // 15 minutes
export const OTP_MAX_SEND_PER_IP_WINDOW = 15;
export const OTP_MAX_VERIFY_PER_IP_WINDOW = 25;

export const OTP_MESSAGES_FR = {
  SENT: "Un code de vérification a été envoyé à votre numéro.",
  RESENT: "Un nouveau code de vérification a été envoyé.",
  INCORRECT: "Le code saisi est incorrect. Veuillez réessayer.",
  EXPIRED: "Ce code a expiré. Veuillez demander un nouveau code.",
  VERIFIED: "Votre numéro de téléphone a été vérifié avec succès.",
  MAX_ATTEMPTS: "Nombre maximal de tentatives atteint (5). Veuillez demander un nouveau code.",
  COOLDOWN: "Veuillez patienter avant de demander un nouveau code.",
  PHONE_RATE_LIMIT: "Trop de demandes de code pour ce numéro sur la dernière heure. Veuillez réessayer plus tard.",
  IP_RATE_LIMIT: "Trop de requêtes depuis votre connexion. Veuillez patienter avant de réessayer.",
  UNAUTHORIZED: "Session non autorisée ou invalide pour vérifier ce numéro.",
  NO_ACTIVE_OTP: "Aucun code actif trouvé pour ce numéro. Veuillez demander un nouveau code.",
} as const;

// Cryptographically random runtime fallback if env secret is not set in local dev
const EPHEMERAL_RUNTIME_SECRET = crypto.randomBytes(32).toString("hex");

function getOtpHmacSecret(): string {
  return (
    process.env.OTP_HMAC_SECRET ||
    process.env.VERIFICATION_SECRET ||
    EPHEMERAL_RUNTIME_SECRET
  );
}

export interface OtpRecord {
  id: string;
  userId: string;
  phoneE164: string;
  otpHash: string;
  expiresAtMs: number;
  attempts: number;
  maxAttempts: number;
  lastRequestedAtMs: number;
  verified: boolean;
  verifiedAtMs?: number | null;
  invalidated: boolean;
  createdAtMs: number;
}

export interface VerifiedPhoneState {
  userId: string;
  phoneE164: string;
  verified: boolean;
  verifiedAtMs: number;
}

export interface OtpStorageAdapter {
  readonly mode: "supabase" | "memory";
  countRecentIpRequests(ipHash: string, action: "send" | "verify", sinceMs: number): Promise<number>;
  recordIpRequest(ipHash: string, action: "send" | "verify", nowMs: number): Promise<void>;
  getPhoneSendStats(phoneE164: string, userId: string, windowStartMs: number): Promise<{
    hourlyCount: number;
    lastDeliveredAtMs: number | null;
  }>;
  invalidateActiveOtps(userId: string, phoneE164: string): Promise<void>;
  createOtpRecord(record: OtpRecord, requestIpHash?: string): Promise<void>;
  getLatestOtpRecord(userId: string, phoneE164: string): Promise<OtpRecord | null>;
  getOtpRecordById(id: string): Promise<OtpRecord | null>;
  incrementOtpAttempt(id: string, nextAttempts: number, invalidate: boolean): Promise<void>;
  markOtpVerified(id: string, verifiedAtMs: number): Promise<void>;
  getVerifiedPhone(userId: string): Promise<VerifiedPhoneState | null>;
  setVerifiedPhone(userId: string, phoneE164: string, verifiedAtMs: number): Promise<void>;
  clearVerifiedPhone(userId: string): Promise<void>;
}

// ─── In-Memory Adapter (standalone Node / fallback when Supabase is not configured) ───
export class MemoryOtpStorage implements OtpStorageAdapter {
  readonly mode = "memory" as const;
  private recordsById = new Map<string, OtpRecord>();
  private latestIdByUserPhone = new Map<string, string>();
  private phoneRequests = new Map<string, number[]>();
  private ipRequests = new Map<string, number[]>();
  private verifiedPhones = new Map<string, VerifiedPhoneState>();

  private userPhoneKey(userId: string, phoneE164: string): string {
    return `${userId}::${phoneE164}`;
  }

  clear(): void {
    this.recordsById.clear();
    this.latestIdByUserPhone.clear();
    this.phoneRequests.clear();
    this.ipRequests.clear();
    this.verifiedPhones.clear();
  }

  async countRecentIpRequests(ipHash: string, action: "send" | "verify", sinceMs: number): Promise<number> {
    const key = `${action}:${ipHash}`;
    const list = (this.ipRequests.get(key) || []).filter((ts) => ts >= sinceMs);
    this.ipRequests.set(key, list);
    return list.length;
  }

  async recordIpRequest(ipHash: string, action: "send" | "verify", nowMs: number): Promise<void> {
    const key = `${action}:${ipHash}`;
    const list = (this.ipRequests.get(key) || []).filter((ts) => nowMs - ts <= OTP_IP_RATE_WINDOW_MS);
    list.push(nowMs);
    this.ipRequests.set(key, list);
    if (this.ipRequests.size > 10000) {
      const oldest = this.ipRequests.keys().next().value;
      if (oldest) this.ipRequests.delete(oldest);
    }
  }

  async getPhoneSendStats(phoneE164: string, userId: string, windowStartMs: number): Promise<{
    hourlyCount: number;
    lastDeliveredAtMs: number | null;
  }> {
    const list = (this.phoneRequests.get(phoneE164) || []).filter((ts) => ts >= windowStartMs);
    this.phoneRequests.set(phoneE164, list);
    const latestId = this.latestIdByUserPhone.get(this.userPhoneKey(userId, phoneE164));
    const latestRec = latestId ? this.recordsById.get(latestId) : null;
    const lastDeliveredAtMs = latestRec ? latestRec.lastRequestedAtMs : (list.length > 0 ? list[list.length - 1] : null);
    return { hourlyCount: list.length, lastDeliveredAtMs };
  }

  async invalidateActiveOtps(userId: string, phoneE164: string): Promise<void> {
    for (const rec of this.recordsById.values()) {
      if (rec.userId === userId && rec.phoneE164 === phoneE164 && !rec.invalidated) {
        rec.invalidated = true;
      }
    }
  }

  async createOtpRecord(record: OtpRecord): Promise<void> {
    this.recordsById.set(record.id, { ...record });
    this.latestIdByUserPhone.set(this.userPhoneKey(record.userId, record.phoneE164), record.id);

    const existingList = (this.phoneRequests.get(record.phoneE164) || []).filter(
      (ts) => record.createdAtMs - ts <= OTP_PHONE_RATE_WINDOW_MS
    );
    existingList.push(record.createdAtMs);
    this.phoneRequests.set(record.phoneE164, existingList);

    if (this.recordsById.size > 10000) {
      const oldest = this.recordsById.keys().next().value;
      if (oldest) this.recordsById.delete(oldest);
    }
  }

  async getLatestOtpRecord(userId: string, phoneE164: string): Promise<OtpRecord | null> {
    const id = this.latestIdByUserPhone.get(this.userPhoneKey(userId, phoneE164));
    if (!id) return null;
    const rec = this.recordsById.get(id);
    return rec ? { ...rec } : null;
  }

  async getOtpRecordById(id: string): Promise<OtpRecord | null> {
    const rec = this.recordsById.get(id);
    return rec ? { ...rec } : null;
  }

  async incrementOtpAttempt(id: string, nextAttempts: number, invalidate: boolean): Promise<void> {
    const rec = this.recordsById.get(id);
    if (!rec) return;
    rec.attempts = nextAttempts;
    if (invalidate) rec.invalidated = true;
  }

  async markOtpVerified(id: string, verifiedAtMs: number): Promise<void> {
    const rec = this.recordsById.get(id);
    if (!rec) return;
    rec.verified = true;
    rec.verifiedAtMs = verifiedAtMs;
    rec.invalidated = true;
  }

  async getVerifiedPhone(userId: string): Promise<VerifiedPhoneState | null> {
    const state = this.verifiedPhones.get(userId);
    return state ? { ...state } : null;
  }

  async setVerifiedPhone(userId: string, phoneE164: string, verifiedAtMs: number): Promise<void> {
    this.verifiedPhones.set(userId, {
      userId,
      phoneE164,
      verified: true,
      verifiedAtMs,
    });
  }

  async clearVerifiedPhone(userId: string): Promise<void> {
    this.verifiedPhones.delete(userId);
  }
}

// ─── Supabase PostgREST Adapter (persistent production storage across Vercel instances) ───
export class SupabaseOtpStorage implements OtpStorageAdapter {
  readonly mode = "supabase" as const;
  private baseUrl: string;
  private serviceRoleKey: string;

  constructor(supabaseUrl: string, serviceRoleKey: string) {
    this.baseUrl = supabaseUrl.replace(/\/+$/, "");
    this.serviceRoleKey = serviceRoleKey.trim();
  }

  private async rest<T = any>(
    tablePath: string,
    init: { method?: string; body?: unknown; prefer?: string } = {}
  ): Promise<T> {
    const url = `${this.baseUrl}/rest/v1/${tablePath}`;
    const headers: Record<string, string> = {
      apikey: this.serviceRoleKey,
      Authorization: `Bearer ${this.serviceRoleKey}`,
      "Content-Type": "application/json",
    };
    if (init.prefer) {
      headers["Prefer"] = init.prefer;
    }
    const res = await fetch(url, {
      method: init.method || "GET",
      headers,
      body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) {
      const errText = await res.text().catch(() => "");
      throw new Error(`Supabase REST ${res.status}: ${errText.slice(0, 200)}`);
    }
    const text = await res.text().catch(() => "");
    return text ? (JSON.parse(text) as T) : (null as T);
  }

  private mapRow(row: any): OtpRecord {
    return {
      id: String(row.id),
      userId: String(row.user_id),
      phoneE164: String(row.phone_e164),
      otpHash: String(row.otp_hash),
      expiresAtMs: new Date(row.expires_at).getTime(),
      attempts: Number(row.attempts || 0),
      maxAttempts: Number(row.max_attempts || OTP_MAX_ATTEMPTS),
      lastRequestedAtMs: new Date(row.last_requested_at || row.created_at).getTime(),
      verified: Boolean(row.verified),
      verifiedAtMs: row.verified_at ? new Date(row.verified_at).getTime() : null,
      invalidated: Boolean(row.invalidated),
      createdAtMs: new Date(row.created_at).getTime(),
    };
  }

  async countRecentIpRequests(ipHash: string, action: "send" | "verify", sinceMs: number): Promise<number> {
    const iso = new Date(sinceMs).toISOString();
    const qs = new URLSearchParams({
      select: "id",
      ip_hash: `eq.${ipHash}`,
      action: `eq.${action}`,
      created_at: `gte.${iso}`,
    });
    const rows = await this.rest<any[]>(`sms_otp_ip_requests?${qs.toString()}`);
    return Array.isArray(rows) ? rows.length : 0;
  }

  async recordIpRequest(ipHash: string, action: "send" | "verify", nowMs: number): Promise<void> {
    await this.rest("sms_otp_ip_requests", {
      method: "POST",
      body: {
        ip_hash: ipHash,
        action,
        created_at: new Date(nowMs).toISOString(),
      },
      prefer: "return=minimal",
    });
  }

  async getPhoneSendStats(phoneE164: string, userId: string, windowStartMs: number): Promise<{
    hourlyCount: number;
    lastDeliveredAtMs: number | null;
  }> {
    const iso = new Date(windowStartMs).toISOString();
    const qs = new URLSearchParams({
      select: "user_id,last_requested_at,created_at",
      phone_e164: `eq.${phoneE164}`,
      created_at: `gte.${iso}`,
      order: "created_at.desc",
    });
    const rows = await this.rest<any[]>(`sms_otp_verifications?${qs.toString()}`);
    const list = Array.isArray(rows) ? rows : [];
    const userLatest = list.find((r) => r.user_id === userId) || list[0];
    const lastDeliveredAtMs = userLatest
      ? new Date(userLatest.last_requested_at || userLatest.created_at).getTime()
      : null;
    return {
      hourlyCount: list.length,
      lastDeliveredAtMs,
    };
  }

  async invalidateActiveOtps(userId: string, phoneE164: string): Promise<void> {
    const qs = new URLSearchParams({
      user_id: `eq.${userId}`,
      phone_e164: `eq.${phoneE164}`,
      invalidated: "eq.false",
    });
    await this.rest(`sms_otp_verifications?${qs.toString()}`, {
      method: "PATCH",
      body: { invalidated: true },
      prefer: "return=minimal",
    });
  }

  async createOtpRecord(record: OtpRecord, requestIpHash?: string): Promise<void> {
    await this.rest("sms_otp_verifications", {
      method: "POST",
      body: {
        id: record.id,
        user_id: record.userId,
        phone_e164: record.phoneE164,
        otp_hash: record.otpHash,
        expires_at: new Date(record.expiresAtMs).toISOString(),
        attempts: record.attempts,
        max_attempts: record.maxAttempts,
        last_requested_at: new Date(record.lastRequestedAtMs).toISOString(),
        verified: record.verified,
        invalidated: record.invalidated,
        request_ip_hash: requestIpHash || null,
        created_at: new Date(record.createdAtMs).toISOString(),
      },
      prefer: "return=minimal",
    });
  }

  async getLatestOtpRecord(userId: string, phoneE164: string): Promise<OtpRecord | null> {
    const qs = new URLSearchParams({
      select: "*",
      user_id: `eq.${userId}`,
      phone_e164: `eq.${phoneE164}`,
      order: "created_at.desc",
      limit: "1",
    });
    const rows = await this.rest<any[]>(`sms_otp_verifications?${qs.toString()}`);
    if (!Array.isArray(rows) || rows.length === 0) return null;
    return this.mapRow(rows[0]);
  }

  async getOtpRecordById(id: string): Promise<OtpRecord | null> {
    const qs = new URLSearchParams({
      select: "*",
      id: `eq.${id}`,
      limit: "1",
    });
    const rows = await this.rest<any[]>(`sms_otp_verifications?${qs.toString()}`);
    if (!Array.isArray(rows) || rows.length === 0) return null;
    return this.mapRow(rows[0]);
  }

  async incrementOtpAttempt(id: string, nextAttempts: number, invalidate: boolean): Promise<void> {
    const qs = new URLSearchParams({ id: `eq.${id}` });
    const body: Record<string, any> = { attempts: nextAttempts };
    if (invalidate) body.invalidated = true;
    await this.rest(`sms_otp_verifications?${qs.toString()}`, {
      method: "PATCH",
      body,
      prefer: "return=minimal",
    });
  }

  async markOtpVerified(id: string, verifiedAtMs: number): Promise<void> {
    const qs = new URLSearchParams({ id: `eq.${id}` });
    await this.rest(`sms_otp_verifications?${qs.toString()}`, {
      method: "PATCH",
      body: {
        verified: true,
        verified_at: new Date(verifiedAtMs).toISOString(),
        invalidated: true,
      },
      prefer: "return=minimal",
    });
  }

  async getVerifiedPhone(userId: string): Promise<VerifiedPhoneState | null> {
    const qs = new URLSearchParams({
      select: "*",
      user_id: `eq.${userId}`,
      limit: "1",
    });
    const rows = await this.rest<any[]>(`verified_user_phones?${qs.toString()}`);
    if (!Array.isArray(rows) || rows.length === 0) return null;
    const row = rows[0];
    return {
      userId: String(row.user_id),
      phoneE164: String(row.phone_e164),
      verified: Boolean(row.phone_verified),
      verifiedAtMs: new Date(row.verified_at).getTime(),
    };
  }

  async setVerifiedPhone(userId: string, phoneE164: string, verifiedAtMs: number): Promise<void> {
    const iso = new Date(verifiedAtMs).toISOString();
    await this.rest("verified_user_phones?on_conflict=user_id", {
      method: "POST",
      body: {
        user_id: userId,
        phone_e164: phoneE164,
        phone_verified: true,
        verified_at: iso,
        updated_at: iso,
      },
      prefer: "resolution=merge-duplicates,return=minimal",
    });
  }

  async clearVerifiedPhone(userId: string): Promise<void> {
    const qs = new URLSearchParams({ user_id: `eq.${userId}` });
    await this.rest(`verified_user_phones?${qs.toString()}`, {
      method: "DELETE",
      prefer: "return=minimal",
    });
  }
}

const sharedMemoryStorage = new MemoryOtpStorage();

export function resolveOtpStorage(): OtpStorageAdapter {
  const url = (process.env.SUPABASE_URL || "").trim();
  const key = (process.env.SUPABASE_SERVICE_ROLE_KEY || "").trim();
  if (url && key) {
    return new SupabaseOtpStorage(url, key);
  }
  return sharedMemoryStorage;
}

// ─── Cryptographic Helpers (CSPRNG OTP, HMAC Hashing, Timing-Safe Verify) ────

export function generateCryptoOtp6(): string {
  return String(crypto.randomInt(100000, 1000000));
}

export function hashOtpValue(otpId: string, userId: string, phoneE164: string, otp: string): string {
  return crypto
    .createHmac("sha256", getOtpHmacSecret())
    .update(`otp|${otpId}|${userId}|${phoneE164}|${otp}`)
    .digest("hex");
}

export function timingSafeHexCompare(aHex: string, bHex: string): boolean {
  if (!aHex || !bHex || aHex.length !== bHex.length) return false;
  try {
    const aBuf = Buffer.from(aHex, "hex");
    const bBuf = Buffer.from(bHex, "hex");
    if (aBuf.length !== bBuf.length || aBuf.length === 0) return false;
    return crypto.timingSafeEqual(aBuf, bBuf);
  } catch {
    return false;
  }
}

export function hashClientIp(ip: string): string {
  return crypto
    .createHmac("sha256", getOtpHmacSecret())
    .update(`ip|${ip || "unknown"}`)
    .digest("hex");
}

// ─── Signed Session & Challenge Tokens (No OTP plaintext ever encoded) ────────

export interface SessionPayload {
  uid: string;
  iat: number;
}

export function createSessionToken(userId?: string): { userId: string; token: string } {
  const uid = userId || `usr_${crypto.randomUUID()}`;
  const iat = Date.now();
  const data = `${uid}|${iat}`;
  const sig = crypto.createHmac("sha256", getOtpHmacSecret()).update(`sess|${data}`).digest("hex");
  return {
    userId: uid,
    token: Buffer.from(`${data}|${sig}`).toString("base64url"),
  };
}

export function verifySessionToken(token?: string | null): SessionPayload | null {
  if (!token || typeof token !== "string") return null;
  try {
    const raw = Buffer.from(token.trim(), "base64url").toString("utf8");
    const parts = raw.split("|");
    if (parts.length !== 3) return null;
    const [uid, iatStr, sig] = parts;
    const iat = Number(iatStr);
    if (!uid || !Number.isFinite(iat)) return null;
    const expectedSig = crypto
      .createHmac("sha256", getOtpHmacSecret())
      .update(`sess|${uid}|${iatStr}`)
      .digest("hex");
    if (!timingSafeHexCompare(sig, expectedSig)) return null;
    // 30 days max session lifetime
    if (Date.now() - iat > 30 * 24 * 60 * 60 * 1000) return null;
    return { uid, iat };
  } catch {
    return null;
  }
}

export interface ChallengeTokenPayload {
  otpId: string;
  userId: string;
  phoneE164: string;
  otpHash: string;
  expiresAtMs: number;
}

export function signOtpChallengeToken(payload: ChallengeTokenPayload): string {
  const raw = JSON.stringify(payload);
  const sig = crypto.createHmac("sha256", getOtpHmacSecret()).update(`chal|${raw}`).digest("hex");
  return Buffer.from(JSON.stringify({ p: raw, s: sig })).toString("base64url");
}

export function verifyOtpChallengeToken(token?: string | null): ChallengeTokenPayload | null {
  if (!token || typeof token !== "string") return null;
  try {
    const decoded = JSON.parse(Buffer.from(token.trim(), "base64url").toString("utf8"));
    if (!decoded || typeof decoded.p !== "string" || typeof decoded.s !== "string") return null;
    const expectedSig = crypto
      .createHmac("sha256", getOtpHmacSecret())
      .update(`chal|${decoded.p}`)
      .digest("hex");
    if (!timingSafeHexCompare(decoded.s, expectedSig)) return null;
    const parsed = JSON.parse(decoded.p) as ChallengeTokenPayload;
    if (!parsed?.otpId || !parsed?.userId || !parsed?.phoneE164 || !parsed?.otpHash) return null;
    return parsed;
  } catch {
    return null;
  }
}

export function signPhoneVerifiedProof(userId: string, phoneE164: string, verifiedAtMs: number): string {
  const data = `${userId}|${phoneE164}|${verifiedAtMs}`;
  const sig = crypto.createHmac("sha256", getOtpHmacSecret()).update(`proof|${data}`).digest("hex");
  return Buffer.from(`${data}|${sig}`).toString("base64url");
}

export function verifyPhoneVerifiedProof(
  token: string | null | undefined,
  expectedUserId?: string,
  expectedPhoneE164?: string
): { userId: string; phoneE164: string; verifiedAtMs: number } | null {
  if (!token || typeof token !== "string") return null;
  try {
    const decoded = Buffer.from(token.trim(), "base64url").toString("utf8");
    const parts = decoded.split("|");
    if (parts.length !== 4) return null;
    const [userId, phoneE164, tsStr, sig] = parts;
    const verifiedAtMs = Number(tsStr);
    if (!userId || !phoneE164 || !Number.isFinite(verifiedAtMs)) return null;
    const expectedSig = crypto
      .createHmac("sha256", getOtpHmacSecret())
      .update(`proof|${userId}|${phoneE164}|${tsStr}`)
      .digest("hex");
    if (!timingSafeHexCompare(sig, expectedSig)) return null;
    if (Date.now() - verifiedAtMs > 24 * 60 * 60 * 1000) return null;
    if (expectedUserId && userId !== expectedUserId) return null;
    if (expectedPhoneE164 && phoneE164 !== expectedPhoneE164) return null;
    return { userId, phoneE164, verifiedAtMs };
  } catch {
    return null;
  }
}

// ─── Service Dependencies & Operations ───────────────────────────────────────

export interface OtpServiceDeps {
  storage?: OtpStorageAdapter;
  sendSms?: (params: { recipientE164: string; message: string }) => Promise<TextbeeSendResult>;
  now?: () => number;
}

export interface SendOtpInput {
  userId: string;
  phone: string;
  phoneDialCode?: string;
  clientIp: string;
  isResend?: boolean;
}

export interface SendOtpOutcome {
  ok: boolean;
  statusCode: number;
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
}

export async function requestSmsOtp(input: SendOtpInput, deps: OtpServiceDeps = {}): Promise<SendOtpOutcome> {
  const storage = deps.storage || resolveOtpStorage();
  const sendSms = deps.sendSms || ((p) => sendTextbeeSms(p));
  const nowMs = (deps.now || Date.now)();

  // 1. Strict international phone validation (libphonenumber-js/max)
  const phoneCheck = validateInternationalPhone(input.phone, input.phoneDialCode);
  if (!phoneCheck.valid || !phoneCheck.e164) {
    return {
      ok: false,
      statusCode: 400,
      code: "INVALID_PHONE",
      error: phoneCheck.error || "Numéro de téléphone international invalide.",
    };
  }
  const phoneE164 = phoneCheck.e164;
  const ipHash = hashClientIp(input.clientIp);

  // 2. IP-based rate limit check
  const recentIpSends = await storage.countRecentIpRequests(
    ipHash,
    "send",
    nowMs - OTP_IP_RATE_WINDOW_MS
  );
  if (recentIpSends >= OTP_MAX_SEND_PER_IP_WINDOW) {
    return {
      ok: false,
      statusCode: 429,
      code: "IP_RATE_LIMIT",
      error: OTP_MESSAGES_FR.IP_RATE_LIMIT,
      retryAfterSeconds: Math.ceil(OTP_IP_RATE_WINDOW_MS / 1000),
    };
  }
  await storage.recordIpRequest(ipHash, "send", nowMs);

  // 3. Phone hourly cap + 60s resend cooldown check
  const stats = await storage.getPhoneSendStats(
    phoneE164,
    input.userId,
    nowMs - OTP_PHONE_RATE_WINDOW_MS
  );

  if (stats.hourlyCount >= OTP_MAX_REQUESTS_PER_PHONE_PER_HOUR) {
    return {
      ok: false,
      statusCode: 429,
      code: "PHONE_RATE_LIMIT",
      error: OTP_MESSAGES_FR.PHONE_RATE_LIMIT,
      retryAfterSeconds: 3600,
    };
  }

  if (stats.lastDeliveredAtMs !== null) {
    const elapsed = nowMs - stats.lastDeliveredAtMs;
    if (elapsed < OTP_RESEND_COOLDOWN_MS) {
      const retryAfterSeconds = Math.max(1, Math.ceil((OTP_RESEND_COOLDOWN_MS - elapsed) / 1000));
      return {
        ok: false,
        statusCode: 429,
        code: "RESEND_COOLDOWN",
        error: `${OTP_MESSAGES_FR.COOLDOWN} (${retryAfterSeconds}s).`,
        retryAfterSeconds,
      };
    }
  }

  // 4. If user previously verified a different phone, invalidate prior verified status (phone change requires re-verification)
  const prevVerified = await storage.getVerifiedPhone(input.userId);
  if (prevVerified && prevVerified.phoneE164 !== phoneE164) {
    await storage.clearVerifiedPhone(input.userId);
  }

  // 5. Invalidate any prior active OTPs for this user/phone
  await storage.invalidateActiveOtps(input.userId, phoneE164);

  // 6. Generate crypto-random 6-digit OTP & HMAC-SHA256 hash (never store or log plaintext OTP)
  const otpId = crypto.randomUUID();
  const otp = generateCryptoOtp6();
  const otpHash = hashOtpValue(otpId, input.userId, phoneE164, otp);
  const expiresAtMs = nowMs + OTP_TTL_MS;

  // 7. Send SMS via Textbee BEFORE activating the OTP record so failed gateway deliveries do not block retries
  const smsBody = buildOtpSmsMessage(otp);
  const smsResult = await sendSms({
    recipientE164: phoneE164,
    message: smsBody,
  });

  if (!smsResult.acceptedByGateway) {
    return {
      ok: false,
      statusCode: smsResult.errorCode === "SMS_PROVIDER_NOT_CONFIGURED" ? 503 : 502,
      code: smsResult.errorCode || "SMS_GATEWAY_UNAVAILABLE",
      error: smsResult.error || "Le service SMS est temporairement indisponible. Veuillez réessayer.",
      retryable: true,
    };
  }

  // 8. Persist hashed OTP challenge
  const record: OtpRecord = {
    id: otpId,
    userId: input.userId,
    phoneE164,
    otpHash,
    expiresAtMs,
    attempts: 0,
    maxAttempts: OTP_MAX_ATTEMPTS,
    lastRequestedAtMs: nowMs,
    verified: false,
    invalidated: false,
    createdAtMs: nowMs,
  };
  await storage.createOtpRecord(record, ipHash);

  const challengeToken = signOtpChallengeToken({
    otpId,
    userId: input.userId,
    phoneE164,
    otpHash,
    expiresAtMs,
  });

  const isResendFlow = Boolean(input.isResend || stats.lastDeliveredAtMs !== null);
  return {
    ok: true,
    statusCode: 200,
    message: isResendFlow ? OTP_MESSAGES_FR.RESENT : OTP_MESSAGES_FR.SENT,
    phone: phoneE164,
    expiresAt: expiresAtMs,
    expiresInSeconds: Math.floor(OTP_TTL_MS / 1000),
    resendAvailableAt: nowMs + OTP_RESEND_COOLDOWN_MS,
    cooldownSeconds: Math.floor(OTP_RESEND_COOLDOWN_MS / 1000),
    challengeToken,
  };
}

export interface VerifyOtpInput {
  userId: string;
  phone: string;
  phoneDialCode?: string;
  code: string;
  clientIp: string;
  challengeToken?: string;
}

export interface VerifyOtpOutcome {
  ok: boolean;
  verified: boolean;
  statusCode: number;
  code?: string;
  message?: string;
  error?: string;
  phone?: string;
  attemptsRemaining?: number;
  verificationProofToken?: string;
}

export async function verifySmsOtp(input: VerifyOtpInput, deps: OtpServiceDeps = {}): Promise<VerifyOtpOutcome> {
  const storage = deps.storage || resolveOtpStorage();
  const nowMs = (deps.now || Date.now)();

  // 1. Validate phone & 6-digit OTP syntax
  const phoneCheck = validateInternationalPhone(input.phone, input.phoneDialCode);
  if (!phoneCheck.valid || !phoneCheck.e164) {
    return {
      ok: false,
      verified: false,
      statusCode: 400,
      code: "INVALID_PHONE",
      error: phoneCheck.error || "Numéro de téléphone international invalide.",
    };
  }
  const phoneE164 = phoneCheck.e164;

  const cleanCode = String(input.code || "").replace(/\s+/g, "").trim();
  if (!/^\d{6}$/.test(cleanCode)) {
    return {
      ok: false,
      verified: false,
      statusCode: 400,
      code: "INVALID_OTP_FORMAT",
      error: OTP_MESSAGES_FR.INCORRECT,
    };
  }

  // 2. IP verify rate limit
  const ipHash = hashClientIp(input.clientIp);
  const recentIpVerifies = await storage.countRecentIpRequests(
    ipHash,
    "verify",
    nowMs - OTP_IP_RATE_WINDOW_MS
  );
  if (recentIpVerifies >= OTP_MAX_VERIFY_PER_IP_WINDOW) {
    return {
      ok: false,
      verified: false,
      statusCode: 429,
      code: "IP_RATE_LIMIT",
      error: OTP_MESSAGES_FR.IP_RATE_LIMIT,
    };
  }
  await storage.recordIpRequest(ipHash, "verify", nowMs);

  // 3. Validate challenge token ownership if provided
  const tokenPayload = input.challengeToken ? verifyOtpChallengeToken(input.challengeToken) : null;
  if (input.challengeToken && !tokenPayload) {
    return {
      ok: false,
      verified: false,
      statusCode: 403,
      code: "UNAUTHORIZED_CHALLENGE",
      error: OTP_MESSAGES_FR.UNAUTHORIZED,
    };
  }
  if (tokenPayload && (tokenPayload.userId !== input.userId || tokenPayload.phoneE164 !== phoneE164)) {
    return {
      ok: false,
      verified: false,
      statusCode: 403,
      code: "UNAUTHORIZED_USER_MISMATCH",
      error: OTP_MESSAGES_FR.UNAUTHORIZED,
    };
  }

  // 4. Load active stored record for (userId, phoneE164)
  let record: OtpRecord | null = null;
  if (tokenPayload) {
    record = await storage.getOtpRecordById(tokenPayload.otpId);
  }
  if (!record) {
    record = await storage.getLatestOtpRecord(input.userId, phoneE164);
  }

  // If record exists for a different user, block immediately
  if (record && record.userId !== input.userId) {
    return {
      ok: false,
      verified: false,
      statusCode: 403,
      code: "UNAUTHORIZED_USER_MISMATCH",
      error: OTP_MESSAGES_FR.UNAUTHORIZED,
    };
  }

  // Fallback for stateless Vercel cold-start WITHOUT Supabase when challengeToken is valid & not previously recorded
  if (!record && tokenPayload && storage.mode === "memory") {
    // Check if there was a newer OTP issued in memory for this user/phone (prevent stale challenge replay)
    const latestInMem = await storage.getLatestOtpRecord(input.userId, phoneE164);
    if (latestInMem && latestInMem.id !== tokenPayload.otpId) {
      return {
        ok: false,
        verified: false,
        statusCode: 400,
        code: "OTP_INVALIDATED",
        error: OTP_MESSAGES_FR.EXPIRED,
      };
    }
    record = {
      id: tokenPayload.otpId,
      userId: tokenPayload.userId,
      phoneE164: tokenPayload.phoneE164,
      otpHash: tokenPayload.otpHash,
      expiresAtMs: tokenPayload.expiresAtMs,
      attempts: 0,
      maxAttempts: OTP_MAX_ATTEMPTS,
      lastRequestedAtMs: nowMs,
      verified: false,
      invalidated: false,
      createdAtMs: nowMs,
    };
    await storage.createOtpRecord(record, ipHash);
  }

  if (!record) {
    return {
      ok: false,
      verified: false,
      statusCode: 400,
      code: "NO_ACTIVE_OTP",
      error: OTP_MESSAGES_FR.NO_ACTIVE_OTP,
    };
  }

  // Reject if a newer OTP has superseded this one
  const latestRecord = await storage.getLatestOtpRecord(input.userId, phoneE164);
  if (latestRecord && latestRecord.id !== record.id) {
    return {
      ok: false,
      verified: false,
      statusCode: 400,
      code: "OTP_SUPERSEDED",
      error: OTP_MESSAGES_FR.EXPIRED,
    };
  }

  // Reject already verified / invalidated / exhausted OTP (blocks reuse & brute-force)
  if (record.verified) {
    return {
      ok: false,
      verified: false,
      statusCode: 400,
      code: "OTP_ALREADY_USED",
      error: OTP_MESSAGES_FR.NO_ACTIVE_OTP,
    };
  }

  if (record.attempts >= record.maxAttempts) {
    if (!record.invalidated) {
      await storage.incrementOtpAttempt(record.id, record.attempts, true);
    }
    return {
      ok: false,
      verified: false,
      statusCode: 429,
      code: "MAX_ATTEMPTS_EXCEEDED",
      error: OTP_MESSAGES_FR.MAX_ATTEMPTS,
      attemptsRemaining: 0,
    };
  }

  if (record.invalidated) {
    return {
      ok: false,
      verified: false,
      statusCode: 400,
      code: "OTP_INVALIDATED",
      error: OTP_MESSAGES_FR.NO_ACTIVE_OTP,
    };
  }

  // Check expiration (5 minutes)
  if (nowMs > record.expiresAtMs) {
    await storage.incrementOtpAttempt(record.id, record.attempts, true);
    return {
      ok: false,
      verified: false,
      statusCode: 400,
      code: "OTP_EXPIRED",
      error: OTP_MESSAGES_FR.EXPIRED,
    };
  }

  // Constant-time hash verification
  const candidateHash = hashOtpValue(record.id, record.userId, record.phoneE164, cleanCode);
  const matches = timingSafeHexCompare(candidateHash, record.otpHash);

  if (!matches) {
    const nextAttempts = record.attempts + 1;
    const exhausted = nextAttempts >= record.maxAttempts;
    await storage.incrementOtpAttempt(record.id, nextAttempts, exhausted);
    return {
      ok: false,
      verified: false,
      statusCode: exhausted ? 429 : 400,
      code: exhausted ? "MAX_ATTEMPTS_EXCEEDED" : "OTP_INCORRECT",
      error: exhausted ? OTP_MESSAGES_FR.MAX_ATTEMPTS : OTP_MESSAGES_FR.INCORRECT,
      attemptsRemaining: Math.max(0, record.maxAttempts - nextAttempts),
    };
  }

  // Success: consume OTP (one-time use) and store verified phone for user
  await storage.markOtpVerified(record.id, nowMs);
  await storage.setVerifiedPhone(record.userId, phoneE164, nowMs);

  const verificationProofToken = signPhoneVerifiedProof(record.userId, phoneE164, nowMs);
  return {
    ok: true,
    verified: true,
    statusCode: 200,
    message: OTP_MESSAGES_FR.VERIFIED,
    phone: phoneE164,
    verificationProofToken,
  };
}

export async function getOtpVerificationStatus(
  params: {
    userId: string;
    phone?: string;
    phoneDialCode?: string;
    proofToken?: string | null;
  },
  deps: OtpServiceDeps = {}
): Promise<{
  verified: boolean;
  phone: string | null;
  verifiedAt: string | null;
  requiresReverification: boolean;
}> {
  const storage = deps.storage || resolveOtpStorage();
  const stored = await storage.getVerifiedPhone(params.userId);

  let verifiedPhone: string | null = stored?.verified ? stored.phoneE164 : null;
  let verifiedAtMs: number | null = stored?.verified ? stored.verifiedAtMs : null;

  if (!verifiedPhone && params.proofToken) {
    const proof = verifyPhoneVerifiedProof(params.proofToken, params.userId);
    if (proof) {
      verifiedPhone = proof.phoneE164;
      verifiedAtMs = proof.verifiedAtMs;
    }
  }

  if (params.phone && params.phone.trim()) {
    const phoneCheck = validateInternationalPhone(params.phone, params.phoneDialCode);
    const requestedE164 = phoneCheck.valid && phoneCheck.e164 ? phoneCheck.e164 : params.phone.trim();
    if (!verifiedPhone) {
      return {
        verified: false,
        phone: requestedE164,
        verifiedAt: null,
        requiresReverification: false,
      };
    }
    if (verifiedPhone !== requestedE164) {
      return {
        verified: false,
        phone: requestedE164,
        verifiedAt: null,
        requiresReverification: true,
      };
    }
  }

  return {
    verified: Boolean(verifiedPhone),
    phone: verifiedPhone,
    verifiedAt: verifiedAtMs ? new Date(verifiedAtMs).toISOString() : null,
    requiresReverification: false,
  };
}

export function resetInMemoryOtpStateForTests(): void {
  sharedMemoryStorage.clear();
}
