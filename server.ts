import { checkApiHealth } from "./src/utils/checkApiHealth.js";
import express from "express";
import path from "path";
import dotenv from "dotenv";
import nodemailer from "nodemailer";
import fs from "fs";
import zlib from "zlib";
import crypto from "crypto";
import { fileURLToPath } from "url";
import { getInsurerDisplayName, getInsurerModelFallbackName, translateModelNameToFrench, lookupPremium, getAgeCategoryFromYob, getRegionCode, ACTIVE_INSURER_IDS } from "./src/utils/premiumLookupService.js";
import { resolveZipCode } from "./src/utils/swissZipCodes.js";
import {
  validateInternationalPhone,
  PHONE_VALIDATION_DISCLAIMER_FR,
} from "./src/utils/phoneValidation.js";
import {
  validateAddressStructure,
  formatAddressFr,
  getCountryNameFr,
  ADDRESS_DISCLAIMER_FR,
  StructuredAddress,
} from "./src/utils/addressValidation.js";
import { computeHealthSavings, formatChf } from "./src/utils/savingsCalculator.js";
import {
  createSessionToken,
  verifySessionToken,
  requestSmsOtp,
  verifySmsOtp,
  getOtpVerificationStatus,
  verifyPhoneVerifiedProof,
  OTP_MESSAGES_FR,
} from "./src/server/otpService.js";

// Safe __dirname for both tsx (ESM) and esbuild (CJS bundle)
const __dirname_resolved = typeof __dirname !== "undefined" 
  ? __dirname 
  : (typeof import.meta !== "undefined" && import.meta.url ? path.dirname(fileURLToPath(import.meta.url)) : process.cwd());


// Load environment variables
dotenv.config();


const app = express();

// Gzip compression for all responses (critical for 10MB premiums_2026.json)
app.use((req, res, next) => {
  const ae = req.headers["accept-encoding"] || "";
  if (!ae.includes("gzip")) return next();
  const _json = res.json.bind(res);
  res.json = (body: any) => {
    const str = JSON.stringify(body);
    if (str.length < 1024) return _json(body);
    res.setHeader("Content-Encoding", "gzip");
    res.setHeader("Content-Type", "application/json");
    zlib.gzip(Buffer.from(str), (err, buf) => {
      if (err) return _json(body);
      res.end(buf);
    });
    return res;
  };
  next();
});

const PORT = 3000;


app.use(express.json());

// Global error handler — always returns JSON, never HTML
// This satisfies Fix 4: JSON error responses for agents
app.use((err: any, req: any, res: any, next: any) => {
  const status = err.status || err.statusCode || 500;
  const accept = req.headers['accept'] || '';
  
  // Always respond JSON to API paths and JSON-accepting clients
  if (req.path.startsWith('/api/') || (accept.includes('application/json') && !accept.includes('text/html'))) {
    return res.status(status).json({
      error: err.message || 'Internal server error',
      code: err.code || 'INTERNAL_ERROR',
      links: {
        docs: 'https://www.lefennecmalin.ch/api/docs',
        sitemap: 'https://www.lefennecmalin.ch/sitemap.xml',
      }
    });
  }
  next(err);
});

// Enable CORS cleanly (supports credentials for signed session cookies + Vercel Serverless)
const ALLOWED_CORS_ORIGINS = new Set([
  "https://www.lefennecmalin.ch",
  "https://lefennecmalin.ch",
  "http://localhost:3000",
  "https://localhost:3000",
]);

function isAllowedCorsOrigin(origin?: string): boolean {
  if (!origin) return false;
  if (ALLOWED_CORS_ORIGINS.has(origin)) return true;
  if (process.env.APP_URL && origin === process.env.APP_URL.replace(/\/+$/, "")) return true;
  return /^https:\/\/[a-z0-9-]+(\.[a-z0-9-]+)*\.(vercel\.app|run\.app|aistudio\.google\.com|googleusercontent\.com)$/i.test(origin);
}

app.use((req, res, next) => {
  const origin = req.headers.origin;
  if (origin && isAllowedCorsOrigin(origin)) {
    res.header("Access-Control-Allow-Origin", origin);
    res.header("Access-Control-Allow-Credentials", "true");
    res.header("Vary", "Origin");
  } else if (!origin) {
    res.header("Access-Control-Allow-Origin", "*");
  }
  res.header("Access-Control-Allow-Methods", "GET, POST, PUT, DELETE, OPTIONS");
  res.header("Access-Control-Allow-Headers", "Origin, X-Requested-With, Content-Type, Accept, Authorization, X-Fennec-Session, X-Fennec-Otp-Proof");
  if (req.method === "OPTIONS") {
    return res.status(200).end();
  }
  next();
});

// Permanent 301 redirect for legacy WordPress / Hello World URLs to homepage
app.use((req, res, next) => {
  const cleanPath = req.path.toLowerCase();
  if (
    cleanPath.includes('hello-world') ||
    cleanPath.startsWith('/wp-') ||
    cleanPath.startsWith('/wordpress') ||
    cleanPath === '/xmlrpc.php' ||
    cleanPath.endsWith('/wp-login.php') ||
    req.query.p === '1'
  ) {
    return res.redirect(301, '/');
  }
  next();
});


// ─── Verification code storage ────────────────────────────────────────────────
// On Vercel (serverless), every request may hit a fresh instance — an in-memory
// Map is wiped between invocations, making verification always fail.
// Fix: encode the code + expiry into a signed HMAC token returned to the client,
// then verify the signature server-side. No shared state needed.

const EPHEMERAL_VERIFICATION_SECRET = crypto.randomBytes(32).toString("hex");
const VERIFICATION_SECRET = process.env.VERIFICATION_SECRET || EPHEMERAL_VERIFICATION_SECRET;

function signVerificationToken(target: string, code: string, expiresAt: number, channel: "email" | "sms" = "email"): string {
  const payload = `${channel}|${target}|${code}|${expiresAt}`;
  const sig = crypto.createHmac("sha256", VERIFICATION_SECRET).update(payload).digest("hex");
  return Buffer.from(`${payload}|${sig}`).toString("base64url");
}

function verifyVerificationToken(token: string): { channel: "email" | "sms"; target: string; code: string; expiresAt: number } | null {
  try {
    const decoded = Buffer.from(token, "base64url").toString("utf8");
    const parts = decoded.split("|");
    // Support both new 5-part format (channel|target|code|expiresAt|sig) and legacy 4-part format
    if (parts.length === 5) {
      const [channelRaw, target, code, expiresAtStr, sig] = parts;
      const channel = channelRaw === "sms" ? "sms" : "email";
      const expiresAt = parseInt(expiresAtStr, 10);
      const payload = `${channel}|${target}|${code}|${expiresAt}`;
      const expectedSig = crypto.createHmac("sha256", VERIFICATION_SECRET).update(payload).digest("hex");
      if (sig !== expectedSig || Date.now() > expiresAt) return null;
      return { channel, target, code, expiresAt };
    }
    if (parts.length === 4) {
      const [email, code, expiresAtStr, sig] = parts;
      const expiresAt = parseInt(expiresAtStr, 10);
      const payload = `${email}|${code}|${expiresAt}`;
      const expectedSig = crypto.createHmac("sha256", VERIFICATION_SECRET).update(payload).digest("hex");
      if (sig !== expectedSig || Date.now() > expiresAt) return null;
      return { channel: "email", target: email, code, expiresAt };
    }
    return null;
  } catch {
    return null;
  }
}

// Legacy in-memory fallback (only used if token not provided — keeps backwards compat)
const verificationCodes = new Map<string, { code: string; expiresAt: number; channel?: "email" | "sms"; phone?: string; firstName?: string; lastName?: string }>();

// ─── Lead Idempotency & Deduplication Store (bounded for high-volume scale) ──
const SUBMISSION_TTL_MS = 24 * 60 * 60 * 1000;
const PROSPECT_DEDUP_TTL_MS = 15 * 60 * 1000;
const MAX_TRACKED_SUBMISSIONS = 10000;
const processedSubmissions = new Map<string, { timestamp: number; ttlMs: number; offerKey: string }>();
const inFlightSubmissions = new Set<string>();

function pruneTrackedSubmissions(now: number) {
  for (const [k, v] of processedSubmissions.entries()) {
    if (now - v.timestamp > v.ttlMs) {
      processedSubmissions.delete(k);
    }
  }
  while (processedSubmissions.size > MAX_TRACKED_SUBMISSIONS) {
    const oldestKey = processedSubmissions.keys().next().value;
    if (!oldestKey) break;
    processedSubmissions.delete(oldestKey);
  }
}

// ─── Address Geocoding Cache (bounded, SSRF-safe hardcoded providers) ─────────
const ADDRESS_CACHE_TTL_MS = 30 * 60 * 1000;
const addressLookupCache = new Map<string, { timestamp: number; value: any }>();

function getCachedAddressLookup(key: string): any | null {
  const entry = addressLookupCache.get(key);
  if (!entry) return null;
  if (Date.now() - entry.timestamp > ADDRESS_CACHE_TTL_MS) {
    addressLookupCache.delete(key);
    return null;
  }
  return entry.value;
}

function setCachedAddressLookup(key: string, value: any) {
  if (addressLookupCache.size > 500) {
    const oldest = addressLookupCache.keys().next().value;
    if (oldest) addressLookupCache.delete(oldest);
  }
  addressLookupCache.set(key, { timestamp: Date.now(), value });
}

function normalizeTextMatch(val: string): string {
  return (val || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

const STREET_TYPE_STOPWORDS = new Set([
  "rue", "avenue", "ave", "chemin", "boulevard", "blvd", "place", "impasse",
  "route", "rte", "allee", "sentier", "passage", "quai", "cours", "square",
  "strasse", "str", "weg", "gasse", "platz", "via", "piazza", "viale", "corso",
  "les", "des", "aux", "sur", "sous", "par", "pour", "von", "der", "die", "das",
]);

function extractDistinctiveStreetTokens(street: string): string[] {
  const tokens = normalizeTextMatch(street).split(" ").filter((t) => t.length >= 3);
  const distinctive = tokens.filter((t) => !STREET_TYPE_STOPWORDS.has(t));
  return distinctive.length > 0 ? distinctive : tokens;
}

function parseGeoAdminAddressLabel(rawHtmlLabel: string): {
  label: string;
  street: string;
  houseNumber: string;
  postalCode: string;
  city: string;
} {
  const cleanLabel = (rawHtmlLabel || "").replace(/<\/?b>/gi, "").replace(/\s+/g, " ").trim();
  const match = cleanLabel.match(/^(.+?)\s+(\d+[a-zA-Z]?)\s+(\d{4})\s+(.+)$/);
  if (match) {
    return {
      label: cleanLabel,
      street: match[1].trim(),
      houseNumber: match[2].trim(),
      postalCode: match[3].trim(),
      city: match[4].trim(),
    };
  }
  const zipMatch = cleanLabel.match(/^(.+?)\s+(\d{4})\s+(.+)$/);
  if (zipMatch) {
    return {
      label: cleanLabel,
      street: zipMatch[1].trim(),
      houseNumber: "",
      postalCode: zipMatch[2].trim(),
      city: zipMatch[3].trim(),
    };
  }
  return { label: cleanLabel, street: cleanLabel, houseNumber: "", postalCode: "", city: "" };
}

interface SendEmailOptions {
  to: string;
  subject: string;
  text: string;
  html: string;
  replyTo?: string;
  bcc?: string | string[];
  transporter?: nodemailer.Transporter | null;
  attachments?: Array<{
    filename: string;
    content: Buffer;
    cid?: string;
    contentDisposition?: "inline" | "attachment";
  }>;
}

interface SendEmailResult {
  sent: boolean;
  provider: "resend" | "smtp" | "none";
  error?: string;
  reason?: string;
}

function normalizeGmailBase(addr?: string): string | null {
  if (!addr || typeof addr !== "string") return null;
  const trimmed = addr.trim().toLowerCase();
  const match = trimmed.match(/^([^@]+)@(gmail\.com|googlemail\.com)$/);
  if (!match) return null;
  const local = match[1].split("+")[0].replace(/\./g, "");
  return `${local}@gmail.com`;
}

function buildGmailPlusAlias(addr: string, tag: string): string {
  const atIdx = addr.indexOf("@");
  if (atIdx === -1) return addr;
  const local = addr.slice(0, atIdx).split("+")[0];
  const domain = addr.slice(atIdx + 1);
  return `${local}+${tag}@${domain}`;
}

function createSmtpTransporter(): { transporter: nodemailer.Transporter; smtpUser: string; isGmail: boolean } | null {
  const smtpHost = process.env.SMTP_HOST;
  const smtpPort = process.env.SMTP_PORT;
  const smtpUser = process.env.SMTP_USER;
  const smtpPass = process.env.SMTP_PASS;
  const inferredGmail = !smtpHost && !process.env.SMTP_SERVICE && !!smtpUser?.toLowerCase().includes("@gmail.com");

  if (!smtpUser || !smtpPass || (!smtpHost && !process.env.SMTP_SERVICE && !inferredGmail)) {
    return null;
  }

  const portNum = parseInt(smtpPort || "587", 10);
  const isSecure = process.env.SMTP_SECURE === "true" || portNum === 465;
  const isGmail = Boolean(
    process.env.SMTP_SERVICE?.toLowerCase() === "gmail" ||
    inferredGmail ||
    smtpHost?.toLowerCase().includes("gmail.com")
  );

  const transportOptions: any = {
    connectionTimeout: 8000,
    greetingTimeout: 8000,
    socketTimeout: 10000,
    auth: {
      user: smtpUser,
      pass: smtpPass
    }
  };

  if (process.env.SMTP_SERVICE) {
    transportOptions.service = process.env.SMTP_SERVICE;
  } else if (isGmail) {
    transportOptions.service = "gmail";
  } else {
    transportOptions.host = smtpHost;
    transportOptions.port = portNum;
    transportOptions.secure = isSecure;
    if (!isSecure) {
      transportOptions.tls = {
        rejectUnauthorized: false
      };
    }
  }

  return {
    transporter: nodemailer.createTransport(transportOptions),
    smtpUser,
    isGmail
  };
}

async function sendEmail(options: SendEmailOptions): Promise<SendEmailResult> {
  let resendFailure: SendEmailResult | null = null;

  // 1. Resend API (HTTP REST — reliable across Vercel & Cloud containers without SMTP port blocks)
  const resendApiKey = process.env.RESEND_API_KEY;
  if (resendApiKey) {
    try {
      const fromAddr = process.env.RESEND_FROM || process.env.SMTP_FROM || "Le Fennec Malin <contact@lefennecmalin.ch>";
      // Resend HTTP payload without inline buffer attachments: replace cid:fenneclogo with public URL
      const resendHtml = options.html.replace(/cid:fenneclogo/g, "https://www.lefennecmalin.ch/fennec-logo.jpg");
      const resendPayload: Record<string, any> = {
        from: fromAddr,
        to: [options.to],
        subject: options.subject,
        text: options.text,
        html: resendHtml
      };
      if (options.replyTo) resendPayload.reply_to = options.replyTo;
      if (options.bcc) resendPayload.bcc = Array.isArray(options.bcc) ? options.bcc : [options.bcc];

      const res = await fetch("https://api.resend.com/emails", {
        method: "POST",
        headers: {
          "Authorization": `Bearer ${resendApiKey}`,
          "Content-Type": "application/json"
        },
        body: JSON.stringify(resendPayload)
      });
      if (res.ok) {
        return { sent: true, provider: "resend" };
      }
      const errData: any = await res.json().catch(() => ({}));
      const errMsg = errData.message || `Resend HTTP ${res.status}`;
      console.error(`[Email/Resend] Error sending to ${options.to}:`, errMsg);
      resendFailure = { sent: false, provider: "resend", error: errMsg, reason: "RESEND_ERROR" };
    } catch (err: any) {
      console.error(`[Email/Resend] Network exception:`, err.message);
      resendFailure = { sent: false, provider: "resend", error: err.message, reason: "RESEND_EXCEPTION" };
    }
  }

  // 2. SMTP Transport via Nodemailer (also acts as fallback if Resend fails and SMTP is configured)
  const smtpUserEnv = process.env.SMTP_USER || "";
  const created = options.transporter ? null : createSmtpTransporter();
  const activeTransporter = options.transporter || created?.transporter || null;

  if (activeTransporter && smtpUserEnv) {
    try {
      const isSelfGmailSend =
        normalizeGmailBase(options.to) !== null &&
        normalizeGmailBase(options.to) === normalizeGmailBase(smtpUserEnv);

      let fromAddr = process.env.SMTP_FROM || `"Le Fennec Malin" <${smtpUserEnv}>`;
      let toAddr = options.to;
      const bccSet = new Set<string>(
        Array.isArray(options.bcc) ? options.bcc : options.bcc ? [options.bcc] : []
      );

      // Gmail suppresses Inbox delivery when SMTP_USER sends directly From/To the same Gmail account
      // (it only stores a read copy in Sent). Use a +alias for From & To plus BCC to force Inbox delivery.
      if (isSelfGmailSend) {
        const senderIsSameGmail = !process.env.SMTP_FROM || normalizeGmailBase(process.env.SMTP_FROM.replace(/.*<([^>]+)>.*/, "$1")) === normalizeGmailBase(smtpUserEnv);
        if (senderIsSameGmail) {
          fromAddr = `"Le Fennec Malin Leads" <${buildGmailPlusAlias(smtpUserEnv, "noreply")}>`;
        }
        if (!options.to.includes("+")) {
          toAddr = buildGmailPlusAlias(options.to, "leads");
        }
        bccSet.add(options.to);
      }

      const mailOptions: any = {
        from: fromAddr,
        to: toAddr,
        subject: options.subject,
        text: options.text,
        html: options.html,
        attachments: options.attachments || []
      };
      if (options.replyTo) {
        mailOptions.replyTo = options.replyTo;
      }
      if (bccSet.size > 0) {
        mailOptions.bcc = Array.from(bccSet);
      }

      await activeTransporter.sendMail(mailOptions);

      return { sent: true, provider: "smtp" };
    } catch (mailErr: any) {
      console.error(`[Email/SMTP] Failed sending to ${options.to}:`, mailErr.message);
      return { sent: false, provider: "smtp", error: mailErr.message, reason: "SMTP_ERROR" };
    } finally {
      if (created?.transporter) {
        try { created.transporter.close(); } catch {}
      }
    }
  }

  return resendFailure || { sent: false, provider: "none", reason: "SMTP_NOT_CONFIGURED" };
}

// Helper to get Fennec logo buffer and base64 URI across Vercel/Node environments
function getLogoData() {
  const possiblePaths = [
    path.join(process.cwd(), "public", "fennec-logo.jpg"),
    path.join(process.cwd(), "dist", "fennec-logo.jpg"),
    path.join(__dirname_resolved, "public", "fennec-logo.jpg"),
    path.join(__dirname_resolved, "..", "public", "fennec-logo.jpg"),
    path.join(process.cwd(), "src", "assets", "images", "feny_logo_1783331214351.jpg"),
    path.join(__dirname_resolved, "src", "assets", "images", "feny_logo_1783331214351.jpg"),
  ];

  for (const p of possiblePaths) {
    if (fs.existsSync(p)) {
      try {
        const buffer = fs.readFileSync(p);
        const base64Uri = `data:image/jpeg;base64,${buffer.toString("base64")}`;
        return { buffer, base64Uri, path: p };
      } catch (err) {
        // continue search
      }
    }
  }
  return null;
}

function escapeHtml(value: unknown): string {
  if (value === null || value === undefined) return "";
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function sanitizeHeader(value: unknown): string {
  if (value === null || value === undefined) return "";
  return String(value).replace(/[\r\n]+/g, " ").trim();
}

function formatDateCH(isoDate?: string): string {
  if (!isoDate || typeof isoDate !== "string") return "Non spécifiée";
  const parts = isoDate.split("-");
  if (parts.length === 3) {
    return `${parts[2]}.${parts[1]}.${parts[0]}`;
  }
  return isoDate;
}

function computeAgeFromBirthDate(isoDate?: string): number | null {
  if (!isoDate || typeof isoDate !== "string") return null;
  const parsed = new Date(isoDate);
  if (Number.isNaN(parsed.getTime())) return null;
  const now = new Date();
  let age = now.getFullYear() - parsed.getFullYear();
  const m = now.getMonth() - parsed.getMonth();
  if (m < 0 || (m === 0 && now.getDate() < parsed.getDate())) {
    age--;
  }
  return age >= 0 && age <= 120 ? age : null;
}

function formatBoolFr(val: unknown, trueText = "Oui", falseText = "Non", unsetText = "Non renseigné"): string {
  if (val === true) return trueText;
  if (val === false) return falseText;
  return unsetText;
}

// ─── Address Autocomplete & Existence Verification Endpoints ─────────────────
app.get("/api/address/search", async (req, res) => {
  try {
    const q = String(req.query.q || "").trim();
    const country = String(req.query.country || "CH").trim().toUpperCase();
    if (q.length < 3) {
      return res.json({ success: true, suggestions: [] });
    }

    const cacheKey = `search|${country}|${q.toLowerCase()}`;
    const cached = getCachedAddressLookup(cacheKey);
    if (cached) {
      return res.json({ success: true, suggestions: cached, cached: true });
    }

    const suggestions: Array<{
      label: string;
      street: string;
      houseNumber: string;
      postalCode: string;
      city: string;
      country: string;
      source: "geoadmin" | "nominatim";
    }> = [];

    if (country === "CH" || country === "LI") {
      const geoUrl = `https://api3.geo.admin.ch/rest/services/api/SearchServer?searchText=${encodeURIComponent(q)}&type=locations&origins=address&limit=8`;
      const upstream = await fetch(geoUrl, { signal: AbortSignal.timeout(5000) });
      if (upstream.ok) {
        const payload: any = await upstream.json();
        const rows = Array.isArray(payload?.results) ? payload.results : [];
        for (const r of rows) {
          const rawLabel = r?.attrs?.label || "";
          const parsed = parseGeoAdminAddressLabel(rawLabel);
          if (parsed.street && parsed.postalCode) {
            suggestions.push({
              ...parsed,
              country: country === "LI" && parsed.postalCode.startsWith("94") ? "LI" : "CH",
              source: "geoadmin",
            });
          }
        }
      }
    } else {
      const nomUrl = `https://nominatim.openstreetmap.org/search?format=jsonv2&addressdetails=1&countrycodes=${encodeURIComponent(country.toLowerCase())}&q=${encodeURIComponent(q)}&limit=6`;
      const upstream = await fetch(nomUrl, {
        headers: {
          "User-Agent": "LeFennecMalin-LeadValidator/1.0 (https://www.lefennecmalin.ch)",
          "Accept-Language": "fr",
        },
        signal: AbortSignal.timeout(5000),
      });
      if (upstream.ok) {
        const rows: any[] = await upstream.json();
        for (const r of Array.isArray(rows) ? rows : []) {
          const a = r?.address || {};
          const street = a.road || a.pedestrian || a.residential || a.footway || "";
          const houseNumber = a.house_number || "";
          const postalCode = a.postcode || "";
          const city = a.city || a.town || a.village || a.municipality || "";
          if (street && postalCode) {
            suggestions.push({
              label: [street, houseNumber, postalCode, city].filter(Boolean).join(" "),
              street,
              houseNumber,
              postalCode,
              city,
              country,
              source: "nominatim",
            });
          }
        }
      }
    }

    setCachedAddressLookup(cacheKey, suggestions);
    return res.json({ success: true, suggestions });
  } catch (err: any) {
    console.warn("[AddressSearchWarning]", err?.message || err);
    return res.json({ success: false, suggestions: [], serviceUnavailable: true });
  }
});

async function verifyAddressExistenceOnServer(rawAddr: Partial<StructuredAddress>) {
  const structure = validateAddressStructure(rawAddr);
  if (!structure.valid) {
    return {
      statusCode: 400,
      valid: false,
      exists: false,
      error: structure.firstError,
      errors: structure.errors,
      disclaimer: ADDRESS_DISCLAIMER_FR,
    };
  }

  const norm = structure.normalized;
  if (norm.verified && (norm.verificationSource === "geoadmin" || norm.verificationSource === "nominatim")) {
    return {
      statusCode: 200,
      valid: true,
      exists: true,
      source: norm.verificationSource,
      formattedLabel: norm.formattedLabel || formatAddressFr(norm),
      normalizedAddress: norm,
      disclaimer: ADDRESS_DISCLAIMER_FR,
    };
  }

  const cacheKey = `validate|${norm.country}|${norm.postalCode}|${normalizeTextMatch(norm.street)}|${norm.houseNumber.toLowerCase()}|${normalizeTextMatch(norm.city)}`;
  const cached = getCachedAddressLookup(cacheKey);
  if (cached) {
    return { statusCode: 200, ...cached };
  }

  const streetTokens = extractDistinctiveStreetTokens(norm.street);
  const numPrefixMatch = norm.houseNumber.match(/^\d+/);
  const expectedNumDigits = numPrefixMatch ? numPrefixMatch[0] : norm.houseNumber.toLowerCase();

  if (norm.country === "CH" || norm.country === "LI") {
    try {
      const queryText = `${norm.street} ${norm.houseNumber} ${norm.postalCode} ${norm.city}`;
      const geoUrl = `https://api3.geo.admin.ch/rest/services/api/SearchServer?searchText=${encodeURIComponent(queryText)}&type=locations&origins=address&limit=8`;
      const upstream = await fetch(geoUrl, { signal: AbortSignal.timeout(5000) });
      if (!upstream.ok) {
        throw new Error(`GeoAdmin HTTP ${upstream.status}`);
      }
      const payload: any = await upstream.json();
      const rows = Array.isArray(payload?.results) ? payload.results : [];

      const matchedRow = rows.find((r: any) => {
        const parsed = parseGeoAdminAddressLabel(r?.attrs?.label || "");
        if (parsed.postalCode !== norm.postalCode) return false;
        const normResultStreet = normalizeTextMatch(parsed.street);
        const matchedTokens = streetTokens.filter((tok) => normResultStreet.includes(tok));
        const streetMatches =
          streetTokens.length > 0
            ? matchedTokens.length >= Math.ceil(streetTokens.length / 2)
            : normResultStreet === normalizeTextMatch(norm.street);
        const resultNumDigits = (parsed.houseNumber.match(/^\d+/) || [""])[0];
        const numberMatches =
          parsed.houseNumber.toLowerCase() === norm.houseNumber.toLowerCase() ||
          (Boolean(expectedNumDigits) && resultNumDigits === expectedNumDigits);
        return streetMatches && numberMatches;
      });

      if (matchedRow) {
        const parsed = parseGeoAdminAddressLabel(matchedRow.attrs.label || "");
        const responsePayload = {
          valid: true,
          exists: true,
          source: "geoadmin" as const,
          formattedLabel: parsed.label,
          normalizedAddress: {
            ...norm,
            street: parsed.street || norm.street,
            houseNumber: parsed.houseNumber || norm.houseNumber,
            postalCode: parsed.postalCode || norm.postalCode,
            city: parsed.city || norm.city,
            verified: true,
            verificationSource: "geoadmin" as const,
            formattedLabel: parsed.label,
          },
          disclaimer: ADDRESS_DISCLAIMER_FR,
        };
        setCachedAddressLookup(cacheKey, responsePayload);
        return { statusCode: 200, ...responsePayload };
      }

      const notFoundPayload = {
        valid: false,
        exists: false,
        source: "geoadmin" as const,
        error: `L’adresse « ${formatAddressFr(norm)} » est introuvable dans le registre officiel. Vérifiez le numéro, la rue, le NPA et la commune.`,
        disclaimer: ADDRESS_DISCLAIMER_FR,
      };
      setCachedAddressLookup(cacheKey, notFoundPayload);
      return { statusCode: 200, ...notFoundPayload };
    } catch (err: any) {
      console.warn("[GeoAdminValidateWarning]", err?.message || err);
      return {
        statusCode: 200,
        valid: true,
        exists: false,
        serviceUnavailable: true,
        source: "structure_only" as const,
        normalizedAddress: norm,
        disclaimer: ADDRESS_DISCLAIMER_FR,
      };
    }
  }

  // Neighboring countries (FR, DE, IT, BE, AT, LU) via Nominatim
  try {
    const q = `${norm.houseNumber} ${norm.street}, ${norm.postalCode} ${norm.city}`;
    const nomUrl = `https://nominatim.openstreetmap.org/search?format=jsonv2&addressdetails=1&countrycodes=${encodeURIComponent(norm.country.toLowerCase())}&q=${encodeURIComponent(q)}&limit=5`;
    const upstream = await fetch(nomUrl, {
      headers: {
        "User-Agent": "LeFennecMalin-LeadValidator/1.0 (https://www.lefennecmalin.ch)",
        "Accept-Language": "fr",
      },
      signal: AbortSignal.timeout(5000),
    });
    if (!upstream.ok) {
      throw new Error(`Nominatim HTTP ${upstream.status}`);
    }
    const rows: any[] = await upstream.json();
    const matched = (Array.isArray(rows) ? rows : []).find((r) => {
      const a = r?.address || {};
      const road = normalizeTextMatch(a.road || a.pedestrian || a.residential || "");
      const postcode = String(a.postcode || "").trim();
      const matchedTokens = streetTokens.filter((tok) => road.includes(tok));
      const streetMatches =
        streetTokens.length > 0
          ? matchedTokens.length >= Math.ceil(streetTokens.length / 2)
          : Boolean(road);
      const postcodeMatches = !postcode || postcode.startsWith(norm.postalCode.slice(0, 3));
      return streetMatches && postcodeMatches;
    });

    if (matched) {
      const a = matched.address || {};
      const verifiedLabel = [
        a.road || norm.street,
        a.house_number || norm.houseNumber,
        a.postcode || norm.postalCode,
        a.city || a.town || a.village || norm.city,
        getCountryNameFr(norm.country),
      ]
        .filter(Boolean)
        .join(", ");
      const responsePayload = {
        valid: true,
        exists: true,
        source: "nominatim" as const,
        formattedLabel: verifiedLabel,
        normalizedAddress: {
          ...norm,
          street: a.road || norm.street,
          houseNumber: a.house_number || norm.houseNumber,
          postalCode: a.postcode || norm.postalCode,
          city: a.city || a.town || a.village || norm.city,
          verified: true,
          verificationSource: "nominatim" as const,
          formattedLabel: verifiedLabel,
        },
        disclaimer: ADDRESS_DISCLAIMER_FR,
      };
      setCachedAddressLookup(cacheKey, responsePayload);
      return { statusCode: 200, ...responsePayload };
    }

    const notFoundPayload = {
      valid: false,
      exists: false,
      source: "nominatim" as const,
      error: `L’adresse « ${formatAddressFr(norm)} » n’a pas pu être localisée. Vérifiez la rue, le numéro et le code postal.`,
      disclaimer: ADDRESS_DISCLAIMER_FR,
    };
    setCachedAddressLookup(cacheKey, notFoundPayload);
    return { statusCode: 200, ...notFoundPayload };
  } catch (err: any) {
    console.warn("[NominatimValidateWarning]", err?.message || err);
    return {
      statusCode: 200,
      valid: true,
      exists: false,
      serviceUnavailable: true,
      source: "structure_only" as const,
      normalizedAddress: norm,
      disclaimer: ADDRESS_DISCLAIMER_FR,
    };
  }
}

app.post("/api/address/validate", async (req, res) => {
  try {
    const rawAddr: Partial<StructuredAddress> = req.body?.address || req.body || {};
    const result = await verifyAddressExistenceOnServer(rawAddr);
    const { statusCode, ...payload } = result;
    return res.status(statusCode).json(payload);
  } catch (error: any) {
    console.error("[AddressValidateError]", error);
    return res.status(500).json({ valid: false, error: "Erreur lors de la validation de l'adresse." });
  }
});

// API endpoint to send verification code (channel-ready architecture: 'email' active, 'sms' staged)
app.post("/api/send-verification-code", async (req, res) => {
  try {
    const { email, firstName, lastName, phone, phoneDialCode } = req.body;
    const channel: "email" | "sms" = req.body?.channel === "sms" ? "sms" : "email";

    if (phone) {
      const phoneCheck = validateInternationalPhone(String(phone), phoneDialCode ? String(phoneDialCode) : undefined);
      if (!phoneCheck.valid) {
        return res.status(400).json({ error: phoneCheck.error, field: "phone", code: "INVALID_PHONE" });
      }
    }

    if (channel === "sms") {
      return res.status(501).json({
        success: false,
        channel: "sms",
        code: "SMS_NOT_ACTIVATED",
        error: "La vérification par SMS sera activée prochainement (service SMS payant non activé). Veuillez utiliser la vérification par e-mail.",
      });
    }

    if (!email || typeof email !== "string" || !email.includes("@")) {
      return res.status(400).json({ error: "Adresse e-mail valide requise." });
    }

    const cleanEmail = email.trim().toLowerCase();
    const generatedCode = Math.floor(1000 + Math.random() * 9000).toString();
    const expiresAt = Date.now() + 10 * 60 * 1000; // 10 minutes expiry

    verificationCodes.set(cleanEmail, {
      code: generatedCode,
      expiresAt,
      channel: "email",
      phone,
      firstName,
      lastName
    });

    const verificationToken = signVerificationToken(cleanEmail, generatedCode, expiresAt, "email");

    const logoData = getLogoData();
    const logoImgSrc = logoData ? "cid:fenneclogo" : "https://www.lefennecmalin.ch/fennec-logo.jpg";

    const safeFirstName = escapeHtml(firstName || "");
    const subject = sanitizeHeader(`🔒 Votre code de sécurité Le Fennec Malin : ${generatedCode}`);
    const textBody = `Bonjour ${firstName || ""},\n\nVotre code de vérification pour accéder à votre comparatif d'assurances est : ${generatedCode}\n\nCe code est valable pendant 10 minutes.\n\nCordialement,\nL'équipe Le Fennec Malin`;
    const htmlBody = `
      <div style="font-family: Arial, Helvetica, sans-serif; padding: 0; color: #2F2921; max-width: 500px; border: 1px solid #ECE1D4; border-radius: 16px; background-color: #FCFAF8; margin: 0 auto; overflow: hidden; box-shadow: 0 4px 12px rgba(0,0,0,0.06);">
        <div style="background-color: #2F2921; color: #FFFFFF; padding: 20px; text-align: center; border-bottom: 3px solid #D36D53;">
          <div style="margin-bottom: 8px;">
            <img src="${logoImgSrc}" alt="Le Fennec Malin" style="width: 64px; height: 64px; border-radius: 50%; object-fit: cover; border: 2px solid #D36D53; display: inline-block; vertical-align: middle;" />
          </div>
          <h2 style="color: #FFFFFF; margin: 0; font-size: 18px; font-weight: 800; letter-spacing: 1px;">LE FENNEC MALIN 🇨🇭</h2>
          <p style="margin: 4px 0 0; font-size: 12px; color: #ECE1D4; font-weight: 500;">Code de vérification de sécurité</p>
        </div>
        <div style="padding: 24px;">
          <p style="margin-top: 0; font-size: 14px; color: #2F2921;">Bonjour <strong>${safeFirstName}</strong>,</p>
          <p style="font-size: 14px; color: #4A4036; line-height: 1.5;">Voici votre code de sécurité unique à 4 chiffres pour valider votre demande et débloquer vos résultats comparatifs :</p>
          <div style="text-align: center; margin: 24px 0; padding: 18px; background-color: #2F2921; color: #D36D53; font-size: 38px; font-weight: 900; letter-spacing: 12px; border-radius: 12px; box-shadow: 0 2px 6px rgba(0,0,0,0.12);">
            ${generatedCode}
          </div>
          <p style="font-size: 12px; color: #7F7366; margin-bottom: 0; text-align: center;">Ce code expire dans 10 minutes. Si vous n'avez pas demandé ce code, vous pouvez ignorer cet e-mail.</p>
        </div>
      </div>
    `;

    const attachments = logoData ? [
      {
        filename: "fennec-logo.jpg",
        content: logoData.buffer,
        cid: "fenneclogo",
        contentDisposition: "inline" as const
      }
    ] : [];

    const emailResult = await sendEmail({
      to: cleanEmail,
      subject,
      text: textBody,
      html: htmlBody,
      attachments
    });

    console.log(`[Verification/email] To ${cleanEmail}: ${emailResult.sent ? "SENT via " + emailResult.provider : "NOT SENT (" + (emailResult.reason || "") + ")"}.`);

    return res.json({
      success: true,
      channel: "email",
      emailSent: emailResult.sent,
      emailProvider: emailResult.provider,
      emailError: emailResult.sent ? undefined : emailResult.error,
      deliveryStatus: emailResult.sent ? "sent" : (emailResult.reason || "not_configured"),
      message: emailResult.sent
        ? `Code de vérification envoyé à ${cleanEmail}`
        : (emailResult.reason === "SMTP_NOT_CONFIGURED"
            ? `Serveur SMTP non configuré (mode démonstration). Utilisez le code de secours ci-dessous pour continuer.`
            : `L'envoi par e-mail a échoué (${emailResult.error || "erreur serveur"}). Utilisez le code de secours ci-dessous pour continuer.`),
      verificationToken,
      devCodeNotice: !emailResult.sent ? generatedCode : undefined,
      fallbackCode: !emailResult.sent ? generatedCode : undefined
    });
  } catch (error: any) {
    console.error("[SendVerificationError]", error);
    return res.status(500).json({ error: error.message || "Impossible d'envoyer le code de vérification." });
  }
});

// API endpoint to verify code (supports channel 'email' active and 'sms' staged)
app.post("/api/verify-code", async (req, res) => {
  try {
    const { email, phone, code, verificationToken } = req.body;
    const channel: "email" | "sms" = req.body?.channel === "sms" ? "sms" : "email";
    const targetRaw = channel === "sms" ? phone : email;

    if (!targetRaw || !code) {
      return res.status(400).json({ error: "La coordonnée de contact et le code sont obligatoires." });
    }

    const cleanTarget = String(targetRaw).trim().toLowerCase();
    const cleanCode = String(code).trim();

    if (verificationToken) {
      const tokenData = verifyVerificationToken(String(verificationToken));
      if (!tokenData) {
        return res.status(400).json({ success: false, error: "Ce code a expiré ou est invalide. Veuillez demander un nouveau code." });
      }
      if (tokenData.target !== cleanTarget) {
        return res.status(400).json({ success: false, error: "L'adresse e-mail ou le contact ne correspond pas." });
      }
      if (tokenData.code !== cleanCode) {
        return res.status(400).json({ success: false, error: "Code de vérification incorrect. Veuillez vérifier votre saisie." });
      }
      return res.json({ success: true, verified: true, channel: tokenData.channel });
    }

    const record = verificationCodes.get(cleanTarget);
    if (!record) {
      return res.status(400).json({
        success: false,
        error: "Aucun code trouvé pour ce contact. Veuillez demander un nouveau code."
      });
    }

    if (Date.now() > record.expiresAt) {
      verificationCodes.delete(cleanTarget);
      return res.status(400).json({
        success: false,
        error: "Ce code a expiré. Veuillez cliquer sur 'Recevoir mon code' à nouveau."
      });
    }

    if (record.code !== cleanCode) {
      return res.status(400).json({
        success: false,
        error: "Code de vérification incorrect. Veuillez vérifier votre e-mail."
      });
    }

    verificationCodes.delete(cleanTarget);
    return res.json({ success: true, verified: true, channel });
  } catch (error: any) {
    console.error("[VerifyCodeError]", error);
    return res.status(500).json({ error: error.message || "Erreur lors de la vérification du code." });
  }
});

// ─── SMS OTP Verification API (Textbee + Signed Session Binding) ───────────
const OTP_SESSION_COOKIE = "fennec_otp_session";

function parseCookieHeader(cookieHeader?: string): Record<string, string> {
  const result: Record<string, string> = {};
  if (!cookieHeader) return result;
  for (const part of cookieHeader.split(";")) {
    const idx = part.indexOf("=");
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key) {
      try {
        result[key] = decodeURIComponent(val);
      } catch {
        result[key] = val;
      }
    }
  }
  return result;
}

function extractClientIp(req: express.Request): string {
  const xff = req.headers["x-forwarded-for"];
  if (typeof xff === "string" && xff.trim()) {
    return xff.split(",")[0].trim();
  }
  if (Array.isArray(xff) && xff[0]) {
    return String(xff[0]).split(",")[0].trim();
  }
  return req.ip || req.socket?.remoteAddress || "unknown";
}

function readCallerSessionToken(req: express.Request): string | null {
  const authHeader = req.headers.authorization;
  if (typeof authHeader === "string" && authHeader.toLowerCase().startsWith("bearer ")) {
    const token = authHeader.slice(7).trim();
    if (token) return token;
  }
  const customHeader = req.headers["x-fennec-session"];
  if (typeof customHeader === "string" && customHeader.trim()) {
    return customHeader.trim();
  }
  const cookies = parseCookieHeader(req.headers.cookie);
  if (cookies[OTP_SESSION_COOKIE]) {
    return cookies[OTP_SESSION_COOKIE];
  }
  return null;
}

function setSessionCookie(req: express.Request, res: express.Response, token: string) {
  const isHttps =
    req.secure ||
    req.headers["x-forwarded-proto"] === "https" ||
    process.env.NODE_ENV === "production";
  const attrs = [
    `${OTP_SESSION_COOKIE}=${encodeURIComponent(token)}`,
    "Path=/",
    "HttpOnly",
    `Max-Age=${30 * 24 * 60 * 60}`,
    isHttps ? "SameSite=None; Secure" : "SameSite=Lax",
  ];
  res.setHeader("Set-Cookie", attrs.join("; "));
}

app.get("/api/otp/status", async (req, res) => {
  try {
    const existingToken = readCallerSessionToken(req);
    const verifiedSession = verifySessionToken(existingToken);
    let sessionToken = existingToken || "";
    let userId = verifiedSession?.uid || "";

    if (!verifiedSession) {
      const issued = createSessionToken();
      userId = issued.userId;
      sessionToken = issued.token;
      setSessionCookie(req, res, sessionToken);
    }

    const requestedPhone = typeof req.query.phone === "string" ? req.query.phone : undefined;
    const requestedDial = typeof req.query.phoneDialCode === "string" ? req.query.phoneDialCode : undefined;
    const proofHeader = typeof req.headers["x-fennec-otp-proof"] === "string" ? req.headers["x-fennec-otp-proof"] : null;

    const status = await getOtpVerificationStatus({
      userId,
      phone: requestedPhone,
      phoneDialCode: requestedDial,
      proofToken: proofHeader,
    });

    return res.json({
      success: true,
      verified: status.verified,
      phone: status.phone,
      verifiedAt: status.verifiedAt,
      requiresReverification: status.requiresReverification,
      sessionToken,
    });
  } catch (error: any) {
    console.error("[OtpStatusError]", error?.message || error);
    return res.status(500).json({ success: false, error: "Impossible de récupérer l'état de vérification." });
  }
});

app.post("/api/otp/send", async (req, res) => {
  try {
    const { phone, phoneDialCode, isResend } = req.body || {};
    const existingToken = readCallerSessionToken(req);
    const verifiedSession = verifySessionToken(existingToken);

    let userId = verifiedSession?.uid || "";
    let sessionToken = existingToken || "";
    if (!verifiedSession) {
      const issued = createSessionToken();
      userId = issued.userId;
      sessionToken = issued.token;
      setSessionCookie(req, res, sessionToken);
    }

    const outcome = await requestSmsOtp({
      userId,
      phone: String(phone || ""),
      phoneDialCode: phoneDialCode ? String(phoneDialCode) : undefined,
      clientIp: extractClientIp(req),
      isResend: Boolean(isResend),
    });

    if (!outcome.ok) {
      return res.status(outcome.statusCode).json({
        success: false,
        code: outcome.code,
        error: outcome.error,
        retryAfterSeconds: outcome.retryAfterSeconds,
        retryable: outcome.retryable,
        sessionToken,
      });
    }

    return res.status(200).json({
      success: true,
      message: outcome.message,
      phone: outcome.phone,
      expiresAt: outcome.expiresAt,
      expiresInSeconds: outcome.expiresInSeconds,
      resendAvailableAt: outcome.resendAvailableAt,
      cooldownSeconds: outcome.cooldownSeconds,
      challengeToken: outcome.challengeToken,
      sessionToken,
    });
  } catch (error: any) {
    console.error("[OtpSendError]", error?.message || error);
    return res.status(500).json({
      success: false,
      error: "Une erreur est survenue lors de l'envoi du code SMS. Veuillez réessayer.",
      retryable: true,
    });
  }
});

app.post("/api/otp/verify", async (req, res) => {
  try {
    const { phone, phoneDialCode, code, challengeToken } = req.body || {};
    const existingToken = readCallerSessionToken(req);
    const verifiedSession = verifySessionToken(existingToken);

    if (!verifiedSession) {
      return res.status(401).json({
        success: false,
        verified: false,
        code: "UNAUTHORIZED_SESSION",
        error: OTP_MESSAGES_FR.UNAUTHORIZED,
      });
    }

    const outcome = await verifySmsOtp({
      userId: verifiedSession.uid,
      phone: String(phone || ""),
      phoneDialCode: phoneDialCode ? String(phoneDialCode) : undefined,
      code: String(code || ""),
      clientIp: extractClientIp(req),
      challengeToken: challengeToken ? String(challengeToken) : undefined,
    });

    if (!outcome.ok || !outcome.verified) {
      return res.status(outcome.statusCode).json({
        success: false,
        verified: false,
        code: outcome.code,
        error: outcome.error,
        attemptsRemaining: outcome.attemptsRemaining,
      });
    }

    return res.status(200).json({
      success: true,
      verified: true,
      phone: outcome.phone,
      message: outcome.message,
      verificationProofToken: outcome.verificationProofToken,
    });
  } catch (error: any) {
    console.error("[OtpVerifyError]", error?.message || error);
    return res.status(500).json({
      success: false,
      verified: false,
      error: "Erreur lors de la vérification du code SMS.",
    });
  }
});

// API endpoint for form lead submission (Strictly ONE admin email per completed lead)
app.post("/api/submit-lead", async (req, res) => {
  const trackedKeys: string[] = [];
  try {
    const { type, lead, filters, caisse, details, assureur, submissionId } = req.body || {};

    // Never send intermediate step emails (one email per lead once final report is ready)
    if (typeof type === "string" && type.includes("pre_verify")) {
      return res.json({
        success: true,
        emailSent: false,
        skippedIntermediate: true,
        message: "Étape intermédiaire ignorée : un seul e-mail complet est envoyé à la finalisation."
      });
    }

    if (!lead || !lead.firstName || !lead.lastName || !lead.email || !lead.phone) {
      return res.status(400).json({
        error: "Les champs obligatoires (prénom, nom, e-mail, téléphone international) sont requis."
      });
    }

    const cleanEmail = String(lead.email).trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
      return res.status(400).json({ error: "Veuillez saisir une adresse e-mail valide.", field: "email" });
    }

    // 1. Validate international phone format strictly (libphonenumber-js/max)
    const phoneCheck = validateInternationalPhone(
      String(lead.phone),
      lead.phoneDialCode ? String(lead.phoneDialCode) : undefined
    );
    if (!phoneCheck.valid || !phoneCheck.e164) {
      return res.status(400).json({
        error: phoneCheck.error || "Numéro de téléphone invalide.",
        field: "phone",
        code: "INVALID_PHONE"
      });
    }

    // 2. Validate complete 5-part structured address (never invent missing fields)
    const rawAddressInput: Partial<StructuredAddress> = lead.address && typeof lead.address === "object"
      ? lead.address
      : {
          houseNumber: lead.houseNumber || "",
          street: lead.street || "",
          postalCode: lead.postalCode || lead.zipCode || filters?.zipCode || filters?.npa || "",
          city: lead.city || lead.commune || filters?.commune || "",
          country: lead.country || "CH",
        };
    let addrCheck = validateAddressStructure(rawAddressInput);
    if (!addrCheck.valid) {
      return res.status(400).json({
        error: addrCheck.firstError || "Adresse postale complète obligatoire (numéro, rue, code postal, ville, pays).",
        field: "address",
        errors: addrCheck.errors,
        code: "INVALID_ADDRESS"
      });
    }

    if (!addrCheck.normalized.verified) {
      const existenceCheck = await verifyAddressExistenceOnServer(addrCheck.normalized);
      if (existenceCheck.exists && existenceCheck.normalizedAddress) {
        addrCheck = {
          ...addrCheck,
          normalized: existenceCheck.normalizedAddress,
        };
      } else if (!existenceCheck.exists && !existenceCheck.serviceUnavailable) {
        return res.status(400).json({
          error: existenceCheck.error || "L'adresse saisie n'a pas été trouvée dans le registre officiel.",
          field: "address",
          code: "ADDRESS_NOT_FOUND"
        });
      }
    }

    // 3. Idempotency & Duplicate Prevention
    const isHealth = typeof type === "string" && type.startsWith("health");
    const domainTag = isHealth ? "health" : "life";
    const selectedOfferKey = String(
      caisse?.id || caisse?.name || assureur?.id || assureur?.name || "simulation"
    ).trim().toLowerCase();

    const now = Date.now();
    pruneTrackedSubmissions(now);

    const explicitSubKey = submissionId ? `sub:${String(submissionId).trim()}` : null;
    const prospectDedupKey = `prospect:${domainTag}:${cleanEmail}:${phoneCheck.e164}:${selectedOfferKey}`;

    if (
      (explicitSubKey && (processedSubmissions.has(explicitSubKey) || inFlightSubmissions.has(explicitSubKey))) ||
      processedSubmissions.has(prospectDedupKey) ||
      inFlightSubmissions.has(prospectDedupKey)
    ) {
      return res.json({
        success: true,
        duplicatePrevented: true,
        emailSent: false,
        emailsDispatchedCount: 0,
        message: "Notification déjà envoyée pour ce prospect (doublon évité)."
      });
    }

    if (explicitSubKey) trackedKeys.push(explicitSubKey);
    trackedKeys.push(prospectDedupKey);
    for (const k of trackedKeys) inFlightSubmissions.add(k);

    const primaryAdminEmail = process.env.LEAD_RECIPIENT_EMAIL?.trim() || "lefennecmalin@gmail.com";
    const isPlanSelected = typeof type === "string" && (type.includes("plan_selected") || type === "health" || type === "life_pension");
    const isVerified = typeof type === "string" && (type.includes("verified") || isPlanSelected);
    const leadStatusLabel = isPlanSelected
      ? "🎯 OFFRE CHOISIE PAR LE CLIENT — DOSSIER COMPLET"
      : isVerified
        ? "✅ LEAD VÉRIFIÉ — DOSSIER COMPLET"
        : "🔥 NOUVELLE DEMANDE COMPLÈTE";

    const logoData = getLogoData();
    const logoImgSrc = logoData ? "cid:fenneclogo" : "https://www.lefennecmalin.ch/fennec-logo.jpg";

    const timeSlotLabel =
      lead.timeSlot === "morning" ? "Matin (8h - 12h)" :
      lead.timeSlot === "lunch" ? "Midi (12h - 14h)" :
      lead.timeSlot === "afternoon" ? "Après-midi (14h - 17h)" :
      lead.timeSlot === "evening" ? "Soir (17h - 20h)" :
      lead.timeSlot === "anytime" ? "À tout moment" :
      "À tout moment";

    const langMap: Record<string, string> = {
      fr: "Français",
      de: "Allemand",
      it: "Italien",
      en: "Anglais",
      es: "Espagnol",
      pt: "Portugais"
    };
    const langCode = String(details?.language || "fr").toLowerCase();
    const langLabel = langMap[langCode] || "Français";

    const callerSession = verifySessionToken(readCallerSessionToken(req));
    const otpProofToken = typeof (req.body?.otpProofToken) === "string" ? req.body.otpProofToken : null;
    const proofCheck = otpProofToken
      ? verifyPhoneVerifiedProof(otpProofToken, callerSession?.uid, phoneCheck.e164)
      : null;
    let isPhoneSmsVerified = Boolean(proofCheck);
    if (!isPhoneSmsVerified && callerSession) {
      const otpStatus = await getOtpVerificationStatus({
        userId: callerSession.uid,
        phone: phoneCheck.e164,
      });
      isPhoneSmsVerified = otpStatus.verified && otpStatus.phone === phoneCheck.e164;
    }

    const phoneDisplayFull = `${phoneCheck.international} (${phoneCheck.e164}) — ${phoneCheck.countryNameFr}${isPhoneSmsVerified ? " [Vérifié par SMS OTP]" : ""}`;
    const addressDisplayFull = formatAddressFr(addrCheck.normalized);
    const addressCountryFr = getCountryNameFr(addrCheck.normalized.country);
    const addressVerificationNote = addrCheck.normalized.verified
      ? `Lieu vérifié via ${addrCheck.normalized.verificationSource === "geoadmin" ? "Registre officiel suisse GeoAdmin" : "OpenStreetMap"}`
      : "Structure postale validée (pays et format)";

    const safeFirstName = escapeHtml(lead.firstName);
    const safePhone = escapeHtml(phoneCheck.international || phoneCheck.e164);
    const safeTimeSlot = escapeHtml(timeSlotLabel);

    let subject = "";
    let textBody = "";
    let htmlBody = "";
    let userConfirmationHtml = "";
    let userConfirmationText = "";

    const renderHtmlRows = (rows: Array<[string, string, boolean?]>) =>
      rows.map(([label, val, highlight]) => `
        <tr>
          <td style="padding: 6px 8px 6px 0; font-weight: bold; color: #7F7366; width: 44%; vertical-align: top; border-bottom: 1px solid #F7F1EB;">${escapeHtml(label)}</td>
          <td style="padding: 6px 0; color: ${highlight ? "#D36D53" : "#2F2921"}; font-weight: ${highlight ? "700" : "500"}; vertical-align: top; border-bottom: 1px solid #F7F1EB;">${escapeHtml(val)}</td>
        </tr>
      `).join("");

    const renderTextRows = (rows: Array<[string, string]>) =>
      rows.map(([label, val]) => `${label} : ${val}`).join("\n");

    if (isHealth) {
      const ageCatLabel =
        filters?.ageCategory === "adult" ? "Adulte (26 ans et +)" :
        filters?.ageCategory === "young" ? "Jeune adulte (19-25 ans)" :
        filters?.ageCategory === "child" ? "Enfant (0-18 ans)" : "Non spécifiée";

      const genderLabel =
        filters?.gender === "M" ? "Homme" :
        filters?.gender === "F" ? "Femme" :
        filters?.gender === "none" ? "Non précisé" : "Non renseigné";

      const nationalityLabel =
        filters?.nationality === "swiss" ? "Nationalité suisse" :
        filters?.nationality === "permis-c" ? "Permis C (Établissement)" :
        filters?.nationality === "permis-b" ? "Permis B (Séjour)" :
        filters?.nationality === "other" ? "Autre permis / Frontalier" : "Non renseignée";

      const householdLabel =
        filters?.householdSize === "single" ? "Personne seule" :
        filters?.householdSize === "couple" ? "Couple" :
        filters?.householdSize === "family" ? "Famille avec enfant(s)" : "Non renseigné";

      const modelNamesMap: Record<string, string> = {
        family: "Médecin de famille",
        telemed: "Télémédecine (Telmed)",
        hmo: "HMO / Réseau de soins",
        standard: "Standard (Libre choix)"
      };
      const selectedModelsArr: string[] = Array.isArray(filters?.selectedModels) && filters.selectedModels.length > 0
        ? filters.selectedModels.map((m: string) => modelNamesMap[m] || m)
        : [];
      const modelLabel = selectedModelsArr.length > 0
        ? selectedModelsArr.join(", ")
        : (modelNamesMap[filters?.model] || "Tous les modèles");

      const sortByMap: Record<string, string> = {
        price: "Prix le plus bas",
        rating: "Note de satisfaction client",
        name: "Ordre alphabétique",
        popularity: "Popularité de la caisse"
      };
      const sortByLabel = sortByMap[filters?.sortBy] || "Prix le plus bas";

      const accidentExcluded = filters?.accidentCoverage === false || filters?.accident === false;
      const accidentLabel = accidentExcluded ? "Exclue (Sans accident — couvert via employeur)" : "Incluse (Avec accident)";

      const npaVal = filters?.zipCode || filters?.npa || addrCheck.normalized.postalCode || "";
      const communeVal = filters?.commune || details?.selectedLocality || addrCheck.normalized.city || "";
      const zoneVal = filters?.zone ? `Région ${filters.zone}` : (details?.selectedRegionCode ? `Région ${details.selectedRegionCode}` : "");
      const npaDisplay = [npaVal, communeVal, zoneVal ? `(${zoneVal})` : ""].filter(Boolean).join(" ") || "Non renseigné";

      const birthDateRaw = filters?.birthDate || lead.birthDate;
      const computedAge = computeAgeFromBirthDate(birthDateRaw);
      const finalAge = computedAge ?? (
        details?.calculatedAge !== undefined && details?.calculatedAge !== null && !Number.isNaN(Number(details.calculatedAge))
          ? Number(details.calculatedAge)
          : (filters?.age ?? lead.age ?? null)
      );
      const ageLabel = finalAge !== null ? `${finalAge} ans` : "Non renseigné";
      const birthDateDisplay = birthDateRaw
        ? `${formatDateCH(birthDateRaw)}${finalAge !== null ? ` (${finalAge} ans)` : ""}`
        : (filters?.yearOfBirth || lead.birthYear
            ? `Année ${filters?.yearOfBirth || lead.birthYear}${finalAge !== null ? ` (${finalAge} ans)` : ""}`
            : (finalAge !== null ? `${finalAge} ans` : "Non spécifiée"));

      // Strict Section 2 conditional consistency: if hasCurrentInsurer === false, current insurer fields are N/A
      const hasCurrentInsurerRaw = filters?.hasCurrentInsurer;
      const isNewArrival =
        hasCurrentInsurerRaw === false ||
        hasCurrentInsurerRaw === "false" ||
        hasCurrentInsurerRaw === "no" ||
        hasCurrentInsurerRaw === "non";
      const hasCurrentInsurer = isNewArrival
        ? false
        : (hasCurrentInsurerRaw === true || hasCurrentInsurerRaw === "true" || hasCurrentInsurerRaw === "yes" || hasCurrentInsurerRaw === "oui" ? true : undefined);
      const hasCurrentLabel = formatBoolFr(
        hasCurrentInsurer,
        "Oui, déjà assuré(e) en Suisse",
        "Non, nouvelle arrivée / affiliation en Suisse"
      );

      const currentCaisseName = isNewArrival
        ? "Non applicable (nouvelle affiliation en Suisse)"
        : (filters?.currentCaisseName || filters?.currentCaisse || lead.currentCaisse || "Non renseignée");

      const rawCurrentPrem = !isNewArrival ? (filters?.currentPremium ?? details?.currentPremiumInput) : null;
      const currentPrem = rawCurrentPrem !== undefined && rawCurrentPrem !== null && Number(rawCurrentPrem) > 0
        ? Number(rawCurrentPrem)
        : null;

      const yearsLabel = isNewArrival
        ? "Non applicable (nouvelle affiliation)"
        : filters?.yearsWithCurrent === 1 ? "Moins de 2 ans"
        : filters?.yearsWithCurrent === 3 ? "2 à 5 ans"
        : filters?.yearsWithCurrent === 5 ? "Plus de 5 ans"
        : filters?.yearsWithCurrent ? `${filters.yearsWithCurrent} an(s)` : "Non renseignée";

      const termLabel = isNewArrival
        ? "Non applicable (nouvelle affiliation)"
        : filters?.terminationOption === "december" ? "Pour le 1er janvier (résiliation avant fin nov.)"
        : filters?.terminationOption === "june" ? "Pour le 1er juillet (franchise CHF 300.- / standard)"
        : filters?.terminationOption === "unknown" ? "À vérifier avec un conseiller" : "Non renseignée";

      // Supplementary (LCA) & conditional health questions
      const noSuppRequested = filters?.supplementaryType === "none";
      const suppLevelMap: Record<string, string> = {
        none: "Aucune (LAMal de base uniquement)",
        essential: "Essentielle (Ambulatoire / Prévention)",
        confort: "Confort (Médecines douces + Dentaire)",
        premium: "Premium (Complète + Privé / International)"
      };
      const suppItemMap: Record<string, string> = {
        alternative: "Médecines douces / alternatives",
        dental: "Soins dentaires / orthodontie",
        sports: "Sports à risque / montagne",
        travel: "Voyages fréquents / étranger",
        maternity: "Maternité / grossesse",
        hospital: "Division hospitalière",
        glasses: "Lunettes & optique",
      };
      const suppLevelLabel =
        suppLevelMap[filters?.supplementaryType] ||
        (Array.isArray(filters?.supplementaryInsurances) && filters.supplementaryInsurances.length > 0
          ? filters.supplementaryInsurances.map((s: string) => suppItemMap[s] || s).join(", ")
          : "Aucune (LAMal de base uniquement)");
      const hospitalMap: Record<string, string> = {
        none: "Aucune (Division commune LAMal)",
        commune: "Division commune toute la Suisse",
        "semi-private": "Division semi-privée (Chambre à 2 lits)",
        private: "Division privée (Chambre individuelle)"
      };
      const hospitalLabel = noSuppRequested
        ? "Non applicable (LAMal de base uniquement)"
        : (hospitalMap[filters?.hospitalDivision] || "Non précisée");

      const suppNeedsList: string[] = [];
      if (!noSuppRequested) {
        if (filters?.hasAlternativeMedicine) suppNeedsList.push("Médecines douces / alternatives");
        if (filters?.hasDental) suppNeedsList.push("Soins dentaires / orthodontie");
        if (filters?.hasRiskySports) suppNeedsList.push("Sports à risque / montagne");
        if (filters?.hasFrequentTravel) suppNeedsList.push("Voyages fréquents / étranger");
        if (filters?.isExpecting && filters?.gender !== "M") suppNeedsList.push("Maternité / grossesse prévue");
        if (Array.isArray(filters?.supplementaryInsurances)) {
          for (const item of filters.supplementaryInsurances) {
            const label = suppItemMap[item] || item;
            if (!suppNeedsList.includes(label)) suppNeedsList.push(label);
          }
        }
      }
      const suppNeedsDisplay = noSuppRequested
        ? "Non applicable (aucune complémentaire demandée)"
        : (suppNeedsList.length > 0 ? suppNeedsList.join(", ") : "Aucun besoin spécifique coché");

      const servicePrefMap: Record<string, string> = {
        online: "100% numérique / application mobile",
        human: "Conseiller dédié / agence locale",
        hybrid: "Hybride (numérique + contact humain)"
      };
      const serviceImpMap: Record<string, string> = {
        low: "Secondaire (prix prioritaire)",
        medium: "Équilibrée",
        high: "Très élevée (remboursement rapide)"
      };
      const prioMap: Record<string, string> = {
        price: "Prix le plus bas",
        coverage: "Couverture maximale",
        reputation: "Qualité & satisfaction client",
        flexibility: "Flexibilité des modèles"
      };

      const effectiveCaisse = caisse || details?.bestOffer || null;
      const computedPrem = effectiveCaisse?.computedPremium !== undefined && effectiveCaisse?.computedPremium !== null ? Number(effectiveCaisse.computedPremium) : null;
      const rawGrossPrem = effectiveCaisse?.rawPremium !== undefined && effectiveCaisse?.rawPremium !== null ? Number(effectiveCaisse.rawPremium) : null;

      // Authoritative shared savings calculator — NEVER invents figures
      const savingsResult = computeHealthSavings({
        hasCurrentInsurer,
        userProvidedCurrentPremium: details?.userHasEditedCurrentPremium === false ? false : Boolean(currentPrem),
        currentPremium: currentPrem,
        proposedPremium: computedPrem
      });

      const monthlySavingsStr = savingsResult.monthlyDisplayFr;
      const annualSavingsStr = savingsResult.annualDisplayFr;

      const offerModelFr =
        effectiveCaisse?.realModelName ||
        (effectiveCaisse?.modelType ? (modelNamesMap[effectiveCaisse.modelType] || effectiveCaisse.modelType) : null) ||
        modelLabel;

      const healthPriorityRows: Array<[string, string, boolean?]> = [
        [caisse ? "🎯 Offre sélectionnée" : "Meilleure offre (#1)", `${effectiveCaisse?.name || "Simulation générale"}${offerModelFr ? ` — ${offerModelFr}` : ""}`, true],
        ["Prime nette mensuelle", computedPrem ? `CHF ${computedPrem.toFixed(2)} / mois` : "À calculer", true],
        ["Nom & Prénom", `${lead.firstName} ${lead.lastName}`, true],
        ["Téléphone (E.164)", phoneDisplayFull, true],
        ["Âge du prospect", `${ageLabel}${birthDateRaw ? ` (né(e) le ${formatDateCH(birthDateRaw)})` : ""}`, true],
        ["Adresse e-mail", cleanEmail, true],
        ["Adresse de domicile", addressDisplayFull, true],
        ["Canton / NPA / Franchise", `${filters?.canton || "Non renseigné"} — ${npaDisplay} — Franchise CHF ${filters?.franchise ?? "300"}.-`]
      ];

      const personalRows: Array<[string, string, boolean?]> = [
        ["Prénom & Nom", `${lead.firstName} ${lead.lastName}`, true],
        ["Téléphone (format international)", phoneDisplayFull, true],
        ["Vérification du format téléphone", PHONE_VALIDATION_DISCLAIMER_FR],
        ["Adresse e-mail", cleanEmail, true],
        ["Adresse complète", addressDisplayFull, true],
        ["Détail de l'adresse", `N° ${addrCheck.normalized.houseNumber}, ${addrCheck.normalized.street}, ${addrCheck.normalized.postalCode} ${addrCheck.normalized.city}, ${addressCountryFr}`],
        ["Statut vérification adresse", `${addressVerificationNote}. ${ADDRESS_DISCLAIMER_FR}`],
        ["Âge", ageLabel, true],
        ["Date de naissance", birthDateDisplay],
        ["Créneau de rappel", timeSlotLabel],
        ["Tranche d'âge LAMal", ageCatLabel],
        ["Genre", genderLabel],
        ["Nationalité / Permis", nationalityLabel],
        ["Taille du ménage", householdLabel],
        ["Langue / Consentement nLPD", `${langLabel} — ${details?.consentAccepted === false ? "Non confirmé" : "Accepté (nLPD)"}`]
      ];

      const situationRows: Array<[string, string, boolean?]> = [
        ["Canton de résidence", filters?.canton || "Non renseigné", true],
        ["NPA / Commune / Région", npaDisplay],
        ["Déjà assuré(e) en Suisse", hasCurrentLabel, true],
        ["Caisse maladie actuelle", currentCaisseName],
        ["Prime actuelle déclarée", isNewArrival ? "Non applicable (nouvelle affiliation)" : (currentPrem ? `CHF ${currentPrem.toFixed(2)} / mois` : "Non renseignée")],
        ["Ancienneté caisse actuelle", yearsLabel],
        ["Échéance de résiliation", termLabel],
        ["Franchise annuelle LAMal", `CHF ${filters?.franchise ?? "300"}.- / an`, true],
        ["Couverture Accident (LAA)", accidentLabel],
        ["Modèle(s) souhaité(s)", modelLabel],
        ["Critère de tri des résultats", sortByLabel]
      ];

      const lcaAndPrefsRows: Array<[string, string, boolean?]> = [
        ["Niveau LCA souhaité", suppLevelLabel],
        ["Division hospitalière", hospitalLabel],
        ["Options LCA cochées", suppNeedsDisplay],
        ["Maladies chroniques", noSuppRequested ? "Non applicable (LAMal de base uniquement)" : formatBoolFr(filters?.hasChronicConditions)],
        ["Traitements médicaux en cours", noSuppRequested ? "Non applicable (LAMal de base uniquement)" : formatBoolFr(filters?.hasActiveTreatments)],
        ["Antécédents médicaux / hosp.", noSuppRequested ? "Non applicable (LAMal de base uniquement)" : formatBoolFr(filters?.hasMedicalHistory)],
        ["Préférence de service", servicePrefMap[filters?.servicePreference] || "Non renseignée"],
        ["Importance du service client", serviceImpMap[filters?.clientServiceImportance] || "Non renseignée"],
        ["Budget mensuel maximum", filters?.maxMonthlyBudget ? `CHF ${Number(filters.maxMonthlyBudget)}.- / mois` : "Non spécifié"],
        ["Priorité de comparaison", prioMap[filters?.comparisonPriority] || "Non renseignée"]
      ];

      const isMoreExpensive = savingsResult.status === "more_expensive";
      const selectedOfferRows: Array<[string, string, boolean?]> = [
        [caisse ? "Caisse sélectionnée par le client" : "Meilleure offre calculée (#1)", effectiveCaisse?.name || "Simulation comparative générale", true],
        ["Modèle de l'offre", offerModelFr],
        ["Prime actuelle déclarée", isNewArrival ? "Non applicable (nouvelle affiliation)" : (currentPrem ? `${formatChf(currentPrem)} / mois` : "Non renseignée")],
        ["Nouvelle prime mensuelle (après redistribution)", computedPrem ? `${formatChf(computedPrem)} / mois` : "Non sélectionnée", true],
        ["Prime brute OFSP", rawGrossPrem ? `${formatChf(rawGrossPrem)} / mois` : "Non disponible"],
        ["Note satisfaction client", effectiveCaisse?.rating ? `${effectiveCaisse.rating} / 6` : "Non disponible"],
        [isMoreExpensive ? "Surcoût mensuel vs prime actuelle" : "Économie mensuelle estimée", monthlySavingsStr, savingsResult.status === "positive"],
        [isMoreExpensive ? "Surcoût annuel vs prime actuelle" : "ÉCONOMIE ANNUELLE ESTIMÉE", annualSavingsStr, savingsResult.status === "positive"]
      ];

      const topHealthOffersRows: Array<[string, string, boolean?]> = Array.isArray(details?.topOffers)
        ? details.topOffers.map((o: any, idx: number) => {
            const oPrem = Number(o.computedPremium || 0);
            const oSavings = computeHealthSavings({
              hasCurrentInsurer,
              userProvidedCurrentPremium: details?.userHasEditedCurrentPremium === false ? false : Boolean(currentPrem),
              currentPremium: currentPrem,
              proposedPremium: oPrem > 0 ? oPrem : null,
            });
            const savingsSuffix =
              oSavings.status === "positive"
                ? ` | Économie : ${oSavings.monthlyFormatted}/mois (${oSavings.annualFormatted}/an)`
                : oSavings.status === "more_expensive"
                  ? ` | Surcoût : ${oSavings.monthlyFormatted}/mois (${oSavings.annualFormatted}/an)`
                  : oSavings.status === "zero"
                    ? " | Économie : 0 CHF/an"
                    : "";
            return [
              `Offre #${idx + 1}`,
              `${o.name} (${o.realModelName || modelNamesMap[o.modelType] || "LAMal"}) — CHF ${oPrem.toFixed(2)} / mois net (OFSP : CHF ${Number(o.rawPremium || 0).toFixed(2)})${savingsSuffix}`,
              idx === 0
            ];
          })
        : [];

      subject = sanitizeHeader(`${isPlanSelected ? "🎯 [OFFRE CHOISIE]" : "✅ [NOUVEAU LEAD]"} Assurance Maladie (LAMal)${caisse?.name ? ` (${caisse.name})` : ""} — ${lead.firstName} ${lead.lastName} (${ageLabel} | ${phoneCheck.international})`);

      textBody = `
=== RAPPORT COMPLET ASSURANCE MALADIE (LAMal & LCA) ===
Statut : ${leadStatusLabel}
Horodatage : ${new Date().toISOString()}

--- 0. RÉSUMÉ PRIORITAIRE (OFFRE CHOISIE, TÉLÉPHONE, ADRESSE & ÂGE) ---
${renderTextRows(healthPriorityRows.map(([k, v]) => [k, v]))}

--- 1. COORDONNÉES & PROFIL PERSONNEL ---
${renderTextRows(personalRows.map(([k, v]) => [k, v]))}

--- 2. LOCALISATION, CAISSE ACTUELLE & LAMal ---
${renderTextRows(situationRows.map(([k, v]) => [k, v]))}

--- 3. ASSURANCES COMPLÉMENTAIRES (LCA), SANTÉ & PRÉFÉRENCES ---
${renderTextRows(lcaAndPrefsRows.map(([k, v]) => [k, v]))}

--- 4. OFFRE SÉLECTIONNÉE & ÉCONOMIE ---
${renderTextRows(selectedOfferRows.map(([k, v]) => [k, v]))}
${topHealthOffersRows.length > 0 ? `\n--- 5. TOP OFFRES CALCULÉES ---\n${renderTextRows(topHealthOffersRows.map(([k, v]) => [k, v]))}` : ""}

Le Fennec Malin 🇨🇭 | Rapport Complet Automatique
      `.trim();

      htmlBody = `
        <div style="font-family: Arial, Helvetica, sans-serif; line-height: 1.55; color: #2F2921; max-width: 680px; border: 1px solid #ECE1D4; border-radius: 16px; overflow: hidden; margin: 0 auto; background-color: #FFFFFF; box-shadow: 0 4px 12px rgba(0,0,0,0.06);">
          <div style="background-color: #2F2921; color: #FFFFFF; padding: 24px; text-align: center; border-bottom: 4px solid #D36D53;">
            <div style="margin-bottom: 10px;">
              <img src="${logoImgSrc}" alt="Le Fennec Malin" style="width: 68px; height: 68px; border-radius: 50%; object-fit: cover; border: 3px solid #D36D53; display: inline-block; vertical-align: middle;" />
            </div>
            <h1 style="margin: 0; font-size: 22px; font-weight: 800; letter-spacing: 1px; color: #FFFFFF;">LE FENNEC MALIN 🇨🇭</h1>
            <p style="margin: 6px 0 0; font-size: 13px; color: #ECE1D4; font-weight: 500;">
              ${escapeHtml(leadStatusLabel)} — Assurance Maladie (LAMal &amp; LCA)
            </p>
          </div>

          <div style="padding: 24px; background-color: #FCFAF8;">
            <div style="margin-bottom: 20px; background-color: #FFF5F2; border: 2px solid #D36D53; border-radius: 12px; padding: 18px;">
              <h3 style="color: #D36D53; font-size: 14px; margin-top: 0; margin-bottom: 12px; border-bottom: 2px solid #FAD1C7; padding-bottom: 8px; text-transform: uppercase; letter-spacing: 0.5px;">
                🎯 Résumé Prioritaire — Offre choisie, Téléphone &amp; Âge
              </h3>
              <table style="width: 100%; border-collapse: collapse; font-size: 13px;">
                ${renderHtmlRows(healthPriorityRows)}
              </table>
            </div>

            <div style="margin-bottom: 20px; background-color: #FFFFFF; border: 1px solid #ECE1D4; border-radius: 12px; padding: 18px;">
              <h3 style="color: #D36D53; font-size: 14px; margin-top: 0; margin-bottom: 12px; border-bottom: 2px solid #F7F1EB; padding-bottom: 8px; text-transform: uppercase; letter-spacing: 0.5px;">
                👤 1. Coordonnées &amp; Profil Personnel
              </h3>
              <table style="width: 100%; border-collapse: collapse; font-size: 13px;">
                ${renderHtmlRows(personalRows)}
              </table>
            </div>

            <div style="margin-bottom: 20px; background-color: #FFFFFF; border: 1px solid #ECE1D4; border-radius: 12px; padding: 18px;">
              <h3 style="color: #D36D53; font-size: 14px; margin-top: 0; margin-bottom: 12px; border-bottom: 2px solid #F7F1EB; padding-bottom: 8px; text-transform: uppercase; letter-spacing: 0.5px;">
                ⚙️ 2. Localisation, Situation Actuelle &amp; LAMal
              </h3>
              <table style="width: 100%; border-collapse: collapse; font-size: 13px;">
                ${renderHtmlRows(situationRows)}
              </table>
            </div>

            <div style="margin-bottom: 20px; background-color: #FFFFFF; border: 1px solid #ECE1D4; border-radius: 12px; padding: 18px;">
              <h3 style="color: #D36D53; font-size: 14px; margin-top: 0; margin-bottom: 12px; border-bottom: 2px solid #F7F1EB; padding-bottom: 8px; text-transform: uppercase; letter-spacing: 0.5px;">
                🏥 3. Complémentaires (LCA), État de Santé &amp; Préférences
              </h3>
              <table style="width: 100%; border-collapse: collapse; font-size: 13px;">
                ${renderHtmlRows(lcaAndPrefsRows)}
              </table>
            </div>

            <div style="margin-bottom: 20px; background-color: #FFFFFF; border: 1px solid #ECE1D4; border-radius: 12px; padding: 18px;">
              <h3 style="color: #D36D53; font-size: 14px; margin-top: 0; margin-bottom: 12px; border-bottom: 2px solid #F7F1EB; padding-bottom: 8px; text-transform: uppercase; letter-spacing: 0.5px;">
                💎 4. Détails de l'Offre Sélectionnée &amp; Économie
              </h3>
              <table style="width: 100%; border-collapse: collapse; font-size: 13px;">
                ${renderHtmlRows(selectedOfferRows)}
              </table>
            </div>

            ${topHealthOffersRows.length > 0 ? `
              <div style="margin-bottom: 20px; background-color: #FFFFFF; border: 1px solid #ECE1D4; border-radius: 12px; padding: 18px;">
                <h3 style="color: #D36D53; font-size: 14px; margin-top: 0; margin-bottom: 12px; border-bottom: 2px solid #F7F1EB; padding-bottom: 8px; text-transform: uppercase; letter-spacing: 0.5px;">
                  📊 5. Top Offres Calculées pour ce Profil
                </h3>
                <table style="width: 100%; border-collapse: collapse; font-size: 13px;">
                  ${renderHtmlRows(topHealthOffersRows)}
                </table>
              </div>
            ` : ""}

            <div style="margin-bottom: 12px; background-color: #2F2921; color: #FFFFFF; border-radius: 12px; padding: 20px; text-align: center;">
              <span style="font-size: 11px; text-transform: uppercase; letter-spacing: 1px; color: #ECE1D4; font-weight: bold;">${caisse ? "Offre / Caisse Sélectionnée" : "Meilleure Offre Calculée (#1)"}</span>
              <div style="font-size: 22px; font-weight: 900; color: #FFFFFF; margin: 6px 0;">${escapeHtml(effectiveCaisse?.name || "Simulation générale")}</div>
              ${offerModelFr ? `<div style="font-size: 13px; color: #ECE1D4; margin-bottom: 6px;">Modèle : ${escapeHtml(offerModelFr)}</div>` : ""}
              <div style="font-size: 30px; font-weight: 900; color: #D36D53; margin: 8px 0;">
                ${computedPrem ? `CHF ${computedPrem.toFixed(2)}` : "À calculer"}<span style="font-size: 14px; font-weight: normal; color: #ECE1D4;"> / mois (net)</span>
              </div>
              ${rawGrossPrem ? `<div style="font-size: 12px; color: #ECE1D4;">Prime brute OFSP : CHF ${rawGrossPrem.toFixed(2)} / mois</div>` : ""}
              <div style="background-color: rgba(255, 255, 255, 0.08); border: 1px solid ${savingsResult.status === "positive" ? "#D36D53" : savingsResult.status === "more_expensive" ? "#F59E0B" : "rgba(236,225,212,0.3)"}; border-radius: 8px; padding: 10px; margin-top: 12px; font-size: 13px; color: #FFF;">
                ${savingsResult.status === "more_expensive" ? "⚠️ <strong>Surcoût vs prime actuelle :</strong>" : "💰 <strong>Économie :</strong>"} ${escapeHtml(monthlySavingsStr)}${savingsResult.status === "positive" || savingsResult.status === "more_expensive" ? ` (${escapeHtml(annualSavingsStr)})` : ""}
              </div>
            </div>
          </div>

          <div style="background-color: #2F2921; color: #ECE1D4; font-size: 12px; text-align: center; padding: 14px; border-top: 1px solid rgba(255,255,255,0.1);">
            Le Fennec Malin 🇨🇭 | Rapport Complet Automatique
          </div>
        </div>
      `;

      userConfirmationText = `Bonjour ${lead.firstName},\n\nNous avons bien reçu votre demande d'offre comparative d'Assurance Maladie (LAMal) auprès de ${caisse?.name || "nos caisses partenaires"}.\n\n=== RÉCAPITULATIF COMPLET DE VOTRE DEMANDE ===\n${renderTextRows(healthPriorityRows.map(([k, v]) => [k, v]))}\n\n--- Vos coordonnées & Profil ---\n${renderTextRows(personalRows.map(([k, v]) => [k, v]))}\n\n--- Localisation & Situation LAMal ---\n${renderTextRows(situationRows.map(([k, v]) => [k, v]))}\n\n--- Complémentaires (LCA) & Préférences ---\n${renderTextRows(lcaAndPrefsRows.map(([k, v]) => [k, v]))}\n\n--- Offre sélectionnée ---\n${renderTextRows(selectedOfferRows.map(([k, v]) => [k, v]))}\n\nUn conseiller Le Fennec Malin étudie votre dossier pour optimiser votre tarif.\n\nCordialement,\nL'équipe Le Fennec Malin`;

      userConfirmationHtml = `
        <div style="font-family: Arial, Helvetica, sans-serif; line-height: 1.6; color: #2F2921; max-width: 640px; border: 1px solid #ECE1D4; border-radius: 16px; overflow: hidden; margin: 0 auto; background-color: #FFFFFF; box-shadow: 0 4px 12px rgba(0,0,0,0.06);">
          <div style="background-color: #2F2921; color: #FFFFFF; padding: 24px; text-align: center; border-bottom: 4px solid #D36D53;">
            <div style="margin-bottom: 10px;">
              <img src="${logoImgSrc}" alt="Le Fennec Malin" style="width: 68px; height: 68px; border-radius: 50%; object-fit: cover; border: 3px solid #D36D53; display: inline-block; vertical-align: middle;" />
            </div>
            <h1 style="margin: 0; font-size: 22px; font-weight: 800; letter-spacing: 1px; color: #FFFFFF;">LE FENNEC MALIN 🇨🇭</h1>
            <p style="margin: 6px 0 0; font-size: 13px; color: #ECE1D4; font-weight: 500;">Confirmation de votre demande d'offre comparative</p>
          </div>

          <div style="padding: 28px; background-color: #FCFAF8;">
            <p style="font-size: 16px; color: #2F2921; margin-top: 0;">Bonjour <strong>${safeFirstName}</strong>,</p>
            <p style="font-size: 14px; color: #4A4036; margin-bottom: 20px;">
              Nous avons bien enregistré votre demande d'étude comparative d'assurance maladie pour <strong>${escapeHtml(effectiveCaisse?.name || "Assurance Maladie LAMal")}</strong>.
            </p>

            <div style="background-color: #FFF5F2; border: 2px solid #D36D53; border-radius: 12px; padding: 18px; margin-bottom: 20px;">
              <h3 style="color: #D36D53; font-size: 14px; margin-top: 0; margin-bottom: 12px; border-bottom: 1px solid #FAD1C7; padding-bottom: 6px; text-transform: uppercase;">
                🎯 Offre choisie &amp; Informations essentielles
              </h3>
              <table style="width: 100%; border-collapse: collapse; font-size: 13px; color: #4A4036;">
                ${renderHtmlRows(healthPriorityRows)}
              </table>
            </div>

            <div style="background-color: #FFFFFF; border: 1px solid #ECE1D4; border-radius: 12px; padding: 18px; margin-bottom: 20px;">
              <h3 style="color: #D36D53; font-size: 14px; margin-top: 0; margin-bottom: 12px; border-bottom: 1px solid #F7F1EB; padding-bottom: 6px; text-transform: uppercase;">
                👤 Coordonnées &amp; Profil Personnel
              </h3>
              <table style="width: 100%; border-collapse: collapse; font-size: 13px; color: #4A4036;">
                ${renderHtmlRows(personalRows)}
              </table>
            </div>

            <div style="background-color: #FFFFFF; border: 1px solid #ECE1D4; border-radius: 12px; padding: 18px; margin-bottom: 20px;">
              <h3 style="color: #D36D53; font-size: 14px; margin-top: 0; margin-bottom: 12px; border-bottom: 1px solid #F7F1EB; padding-bottom: 6px; text-transform: uppercase;">
                ⚙️ Localisation, Situation Actuelle &amp; LAMal
              </h3>
              <table style="width: 100%; border-collapse: collapse; font-size: 13px; color: #4A4036;">
                ${renderHtmlRows(situationRows)}
              </table>
            </div>

            <div style="background-color: #FFFFFF; border: 1px solid #ECE1D4; border-radius: 12px; padding: 18px; margin-bottom: 20px;">
              <h3 style="color: #D36D53; font-size: 14px; margin-top: 0; margin-bottom: 12px; border-bottom: 1px solid #F7F1EB; padding-bottom: 6px; text-transform: uppercase;">
                🏥 Complémentaires (LCA), Santé &amp; Préférences
              </h3>
              <table style="width: 100%; border-collapse: collapse; font-size: 13px; color: #4A4036;">
                ${renderHtmlRows(lcaAndPrefsRows)}
              </table>
            </div>

            <div style="background-color: #FFFFFF; border: 1px solid #ECE1D4; border-radius: 12px; padding: 18px; margin-bottom: 24px;">
              <h3 style="color: #D36D53; font-size: 14px; margin-top: 0; margin-bottom: 12px; border-bottom: 1px solid #F7F1EB; padding-bottom: 6px; text-transform: uppercase;">
                💎 Détails de l'Offre Sélectionnée
              </h3>
              <table style="width: 100%; border-collapse: collapse; font-size: 13px; color: #4A4036;">
                ${renderHtmlRows(selectedOfferRows)}
              </table>
            </div>

            <div style="background-color: #FFF3F0; border: 1px solid #FAD1C7; border-radius: 12px; padding: 18px; margin-bottom: 24px;">
              <h4 style="margin: 0 0 10px; color: #D36D53; font-size: 14px; text-transform: uppercase; font-weight: bold;">
                🚀 Que va-t-il se passer maintenant ?
              </h4>
              <ul style="margin: 0; padding-left: 20px; font-size: 13px; color: #4A4036; line-height: 1.7;">
                <li>Un conseiller accrédité vérifie vos réductions de prime cantonales et subventions.</li>
                <li>Votre dossier d'offre officiel et personnalisé vous sera transmis par e-mail en format PDF.</li>
                <li>Si souhaité, notre conseiller vous recontactera au <strong>${safePhone}</strong> (${safeTimeSlot}) sans aucun engagement.</li>
              </ul>
            </div>

            <p style="font-size: 13px; color: #7F7366; margin-bottom: 6px;">
              Des questions sur vos assurances ? Contactez-nous à <a href="mailto:contact@lefennecmalin.ch" style="color: #D36D53; font-weight: bold;">contact@lefennecmalin.ch</a>.
            </p>
            <p style="font-size: 14px; color: #2F2921; font-weight: bold; margin-top: 16px; margin-bottom: 0;">
              L'équipe Le Fennec Malin 🇨🇭
            </p>
          </div>

          <div style="background-color: #2F2921; color: #ECE1D4; font-size: 11px; text-align: center; padding: 14px;">
            Le Fennec Malin 🇨🇭 | Rapport Complet Automatique
          </div>
        </div>
      `;
    } else {
      // 3rd Pillar (Prévoyance) — 100% French & Conditionally Consistent
      const empStatus = filters?.employmentStatus || lead.profession || "salaried";
      const isUnemployed = empStatus === "unemployed";
      const empStatusLabel =
        empStatus === "independent" ? "Indépendant(e)" :
        isUnemployed ? "Sans activité lucrative / En transition" : "Salarié(e)";

      const pillarTypeRaw = details?.pillarType || filters?.type || "3a";
      const pillarTypeMap: Record<string, string> = {
        "3a": "Pilier 3a (Lié déductible)",
        "3b": "Pilier 3b (Libre)",
        deces: "Assurance décès pure",
        mixte: "Assurance vie mixte (3a/3b)",
        "dont-know": "À définir avec conseiller",
        all: "Tous types (3a & 3b)"
      };
      const pillarLabel = pillarTypeMap[pillarTypeRaw] || `Pilier ${pillarTypeRaw}`;

      const birthDateRaw = filters?.birthDate || lead.birthDate;
      const computedAge = computeAgeFromBirthDate(birthDateRaw);
      const finalAge = computedAge ?? (
        details?.calculatedAge !== undefined && details?.calculatedAge !== null && !Number.isNaN(Number(details.calculatedAge))
          ? Number(details.calculatedAge)
          : (filters?.age ?? lead.age ?? null)
      );
      const lifeAgeLabel = finalAge !== null ? `${finalAge} ans` : "Non renseigné";
      const birthDisplay = birthDateRaw
        ? `${formatDateCH(birthDateRaw)}${finalAge !== null ? ` (${finalAge} ans)` : ""}`
        : (finalAge !== null ? `${finalAge} ans` : "Non renseignée");

      const genderLabel =
        filters?.gender === "M" ? "Homme" :
        filters?.gender === "F" ? "Femme" :
        filters?.gender === "none" ? "Non précisé" : "Non renseigné";

      const incomeVal = filters?.annualIncome ?? filters?.grossIncome ?? filters?.income;
      const incomeDisplay = isUnemployed
        ? "CHF 0.- / an (sans activité lucrative)"
        : incomeVal !== undefined && incomeVal !== null && Number(incomeVal) > 0
          ? `CHF ${Number(incomeVal).toLocaleString("fr-CH")}.- / an`
          : "Non renseigné";

      const savingFreq = filters?.savingFrequency === "yearly" ? "Annuelle" : "Mensuelle";
      const rawSavingAmt = details?.monthlyAmount ?? filters?.savingAmount;
      const monthlyAmt = rawSavingAmt ? Number(rawSavingAmt) : null;
      const annualAmt = details?.annualAmount ? Number(details.annualAmount) : (monthlyAmt ? monthlyAmt * 12 : null);
      const dur = details?.duration ?? filters?.investmentHorizon ?? filters?.duration;
      const durNum = dur ? Number(dur) : null;

      const userProfileMap: Record<string, string> = {
        young: "Jeune actif / Début de carrière",
        family: "Famille / Parent",
        career: "Carrière / Cadre",
        senior: "Pré-retraite (50 ans et +)",
        independent: "Indépendant(e)"
      };
      const offersTabMap: Record<string, string> = {
        all: "Toutes les offres",
        yield: "Rendement maximum (Actions)",
        guaranteed: "Sécurité & capital garanti",
        partner: "Partenaires recommandés",
        insurance: "Assurances-vie",
        bank: "Banques & Solutions numériques",
        savings: "Épargne / Compte",
        pension: "Prévoyance complète"
      };

      const productTypeMap: Record<string, string> = {
        "pure-savings": "Épargne pure (Taux garanti / Compte)",
        "equity-savings": "Épargne liée à des fonds / titres",
        "life-insurance": "Assurance-vie avec couverture de risque",
        mixed: "Solution mixte (Garantie + Fonds)"
      };
      const commitmentMap: Record<string, string> = {
        fixed: "Prime fixe (Assurance)",
        flexible: "Versements flexibles (Banque / Solution numérique)",
        both: "Comparaison des deux (Fixe & Flexible)"
      };
      const riskMap: Record<string, string> = {
        prudent: "Prudent (Sécurité / Garantie de capital)",
        balanced: "Équilibré (Modéré)",
        dynamic: "Dynamique (Croissance)",
        offensive: "Offensif (Performance long terme)"
      };
      const reactionMap: Record<string, string> = {
        sell: "Sécuriser / Vendre",
        hold: "Conserver sans paniquer",
        buy: "Renforcer les versements",
        "buy-more": "Renforcer les versements",
        panic: "Inquiet(ète) — préfère la stabilité"
      };
      const withdrawalReasonMap: Record<string, string> = {
        residence: "Achat immobilier / Résidence principale (EPL)",
        property: "Achat immobilier (EPL)",
        independent: "Passage à l'activité indépendante",
        abroad: "Départ définitif de Suisse",
        "leave-switzerland": "Départ définitif de Suisse",
        none: "Aucun retrait anticipé prévu (jusqu'à la retraite)"
      };
      const withdrawalHorizonMap: Record<string, string> = {
        short: "Moins de 5 ans",
        "under-5": "Moins de 5 ans",
        medium: "Dans 5 à 10 ans",
        "5-10": "Dans 5 à 10 ans",
        long: "Dans plus de 10 ans",
        "over-10": "Dans plus de 10 ans",
        none: "Non applicable (aucun retrait anticipé)"
      };
      const priorityMap: Record<string, string> = {
        all: "Vue d'ensemble équilibrée",
        "tax-saving": "Économie d'impôts maximale",
        "high-yield": "Rendement maximal",
        "low-premium": "Prime / frais les plus bas",
        guaranteed: "Sécurité & capital garanti",
        fees: "Frais minimaux",
        yield: "Performance / Rendement",
        flexibility: "Flexibilité des versements",
        security: "Sécurité du capital",
        coverage: "Couverture décès / invalidité"
      };

      const isPureSavings = filters?.productType === "pure-savings";
      const equityDisplay = isPureSavings
        ? "0% (Épargne pure sans actions)"
        : (filters?.equityPart || "Non spécifiée");

      const earlyReason = filters?.earlyWithdrawalReason || "none";
      const earlyHorizonDisplay = earlyReason === "none"
        ? "Non applicable (conservation jusqu'à la retraite)"
        : (withdrawalHorizonMap[filters?.earlyWithdrawalHorizon] || "Non précisé");

      const hasExisting3P = filters?.hasExistingThirdPillar;
      const existingInsurerDisplay = hasExisting3P === false
        ? "Non applicable (aucun 3e pilier existant)"
        : (filters?.existingInsurer || details?.currentPillar || filters?.currentPillar || "Non précisé");
      const existingAmountDisplay = hasExisting3P === false
        ? "Non applicable (aucun avoir existant)"
        : (filters?.existingAmount ? `CHF ${Number(filters.existingAmount).toLocaleString("fr-CH")}.-` : "CHF 0.- / Non précisé");
      const transferDisplay = hasExisting3P === false
        ? "Ouverture d'un premier contrat"
        : (filters?.transferType === "transfer" ? "Transfert / Rachat d'un contrat existant" : filters?.transferType === "new" ? "Nouveau contrat complémentaire" : "Non précisée");

      const secondPillarDisplay = isUnemployed
        ? "Non applicable (sans activité lucrative)"
        : formatBoolFr(filters?.hasSecondPillar);

      const maxDeductDisplay = isUnemployed
        ? "Non applicable (Pilier 3a réservé aux revenus soumis à l'AVS)"
        : pillarTypeRaw === "3b"
          ? "Non applicable (Pilier 3b libre sans plafond fiscal 3a)"
          : (details?.maxAnnualDeduction && Number(details.maxAnnualDeduction) > 0
              ? `CHF ${Number(details.maxAnnualDeduction).toLocaleString("fr-CH")}.- / an`
              : "Selon statut professionnel");

      const effectiveAssureur = assureur || details?.bestAssureur || null;
      const taxSavingsYr =
        effectiveAssureur?.taxSavingsPerYear !== undefined && effectiveAssureur?.taxSavingsPerYear !== null
          ? Math.max(0, Number(effectiveAssureur.taxSavingsPerYear))
          : null;
      const totalTaxSavings =
        taxSavingsYr !== null && durNum
          ? Math.round(taxSavingsYr * durNum * 100) / 100
          : (details?.totalTaxSavingsOverTerm !== undefined && details?.totalTaxSavingsOverTerm !== null
              ? Math.max(0, Number(details.totalTaxSavingsOverTerm))
              : null);

      const lifePriorityRows: Array<[string, string, boolean?]> = [
        [assureur ? "🎯 Offre / Compagnie sélectionnée" : "Meilleure compagnie (#1)", `${effectiveAssureur?.name || "Solution 3e Pilier"} (${pillarLabel})`, true],
        ["Capital projeté / Garanti", `${effectiveAssureur?.expectedSum ? `CHF ${Number(effectiveAssureur.expectedSum).toLocaleString("fr-CH")}.-` : "Non disponible"} / Garanti : ${effectiveAssureur?.guaranteedSum ? `CHF ${Number(effectiveAssureur.guaranteedSum).toLocaleString("fr-CH")}.-` : "Non disponible"}`, true],
        ["Nom & Prénom", `${lead.firstName} ${lead.lastName}`, true],
        ["Téléphone (E.164)", phoneDisplayFull, true],
        ["Âge du prospect", `${lifeAgeLabel}${birthDateRaw ? ` (né(e) le ${formatDateCH(birthDateRaw)})` : ""}`, true],
        ["Adresse e-mail", cleanEmail, true],
        ["Adresse de domicile", addressDisplayFull, true],
        ["Canton / Épargne / Durée", `${filters?.canton || "Non renseigné"} — ${monthlyAmt ? `CHF ${monthlyAmt}.-/mois` : "Non précisée"} sur ${durNum || "?"} ans`]
      ];

      const lifePersonalRows: Array<[string, string, boolean?]> = [
        ["Prénom & Nom", `${lead.firstName} ${lead.lastName}`, true],
        ["Téléphone (format international)", phoneDisplayFull, true],
        ["Vérification du format téléphone", PHONE_VALIDATION_DISCLAIMER_FR],
        ["Adresse e-mail", cleanEmail, true],
        ["Adresse complète", addressDisplayFull, true],
        ["Détail de l'adresse", `N° ${addrCheck.normalized.houseNumber}, ${addrCheck.normalized.street}, ${addrCheck.normalized.postalCode} ${addrCheck.normalized.city}, ${addressCountryFr}`],
        ["Statut vérification adresse", `${addressVerificationNote}. ${ADDRESS_DISCLAIMER_FR}`],
        ["Âge", lifeAgeLabel, true],
        ["Date de naissance", birthDisplay],
        ["Créneau de rappel", timeSlotLabel],
        ["Genre", genderLabel],
        ["Canton de résidence", filters?.canton || "Non renseigné", true],
        ["Statut professionnel", empStatusLabel, true],
        ["Affilié(e) 2ème pilier (LPP)", secondPillarDisplay],
        ["Revenu annuel brut", incomeDisplay],
        ["Plafond légal 3a applicable", maxDeductDisplay],
        ["Langue / Consentement nLPD", `${langLabel} — ${details?.consentAccepted === false ? "Non confirmé" : "Accepté (nLPD)"}`]
      ];

      const disabilityNeeded = filters?.disabilityCoverageNeeded || "none";
      const lifeProductRows: Array<[string, string, boolean?]> = [
        ["Type de prévoyance", pillarLabel, true],
        ["Profil utilisateur", userProfileMap[filters?.profile] || "Non spécifié"],
        ["Type de produit souhaité", productTypeMap[filters?.productType] || "Non spécifié"],
        ["Part en actions souhaitée", equityDisplay],
        ["Couverture décès souhaitée", formatBoolFr(filters?.deathCoverageNeeded)],
        ["Capital décès souhaité", filters?.deathCoverageNeeded && filters?.deathCoverageAmount ? `CHF ${Number(filters.deathCoverageAmount).toLocaleString("fr-CH")}.-` : "Non applicable"],
        ["Couverture incapacité / invalidité", disabilityNeeded === "rente" || disabilityNeeded === "monthly-pension" ? "Rente mensuelle" : disabilityNeeded === "capital" ? "Capital" : "Aucune"],
        ["Rente invalidité souhaitée", disabilityNeeded !== "none" && filters?.disabilityPensionAmount ? `CHF ${Number(filters.disabilityPensionAmount).toLocaleString("fr-CH")}.- / mois` : "Non applicable"],
        ["Libération du paiement des primes", formatBoolFr(filters?.premiumExemptionNeeded)],
        ["Personnes à charge / Famille", formatBoolFr(filters?.hasDependents)]
      ];

      const lifeSavingsRows: Array<[string, string, boolean?]> = [
        ["Épargne mensuelle", monthlyAmt ? `CHF ${monthlyAmt}.- / mois` : "Non renseignée", true],
        ["Épargne annuelle estimée", annualAmt ? `CHF ${annualAmt}.- / an` : "Non renseignée"],
        ["Fréquence de versement", savingFreq],
        ["Type d'engagement", commitmentMap[filters?.commitmentPreference] || "Non spécifié"],
        ["Horizon / Durée du contrat", durNum ? `${durNum} ans` : "Non renseignée", true],
        ["Profil de risque", riskMap[filters?.riskTolerance || filters?.riskProfile] || "Non spécifié"],
        ["Réaction en cas de baisse boursière", isPureSavings ? "Non applicable (épargne pure sans actions)" : (reactionMap[filters?.reactionToDrop] || "Non spécifiée")],
        ["Préférence investissements durables (ESG)", formatBoolFr(filters?.prefersEsg, "Oui (Durable / ESG)", "Non / Indifférent")],
        ["Projet de retrait anticipé", withdrawalReasonMap[earlyReason] || "Aucun"],
        ["Horizon de retrait anticipé", earlyHorizonDisplay]
      ];

      const lifeExistingRows: Array<[string, string, boolean?]> = [
        ["3ème pilier déjà existant", formatBoolFr(hasExisting3P)],
        ["Prestataire actuel", existingInsurerDisplay],
        ["Avoir déjà accumulé", existingAmountDisplay],
        ["Démarche souhaitée", transferDisplay],
        ["Objectif principal", priorityMap[filters?.priority || filters?.objective] || "Non précisé"],
        ["Priorité n° 1", priorityMap[filters?.priorityRank1] || "Non précisée"],
        ["Priorité n° 2", priorityMap[filters?.priorityRank2] || "Non précisée"],
        ["Filtre d'affichage des résultats", offersTabMap[details?.offersTab] || "Toutes les offres"]
      ];

      const lifeOfferRows: Array<[string, string, boolean?]> = [
        [assureur ? "Compagnie sélectionnée par le client" : "Meilleure offre calculée (#1)", effectiveAssureur?.name || "Simulation générale", true],
        ["Score comparateur", effectiveAssureur?.score ? `${effectiveAssureur.score} / 100` : "Non disponible"],
        ["Capital projeté à terme", effectiveAssureur?.expectedSum ? `CHF ${Number(effectiveAssureur.expectedSum).toLocaleString("fr-CH")}.-` : "Non disponible", true],
        ["Capital garanti", effectiveAssureur?.guaranteedSum ? `CHF ${Number(effectiveAssureur.guaranteedSum).toLocaleString("fr-CH")}.-` : "Non disponible"],
        ["Total capital investi", effectiveAssureur?.totalInvested ? `CHF ${Number(effectiveAssureur.totalInvested).toLocaleString("fr-CH")}.-` : "Non disponible"],
        ["Économie fiscale annuelle estimée", isUnemployed ? "Non applicable (sans revenu AVS)" : (taxSavingsYr !== null ? (taxSavingsYr === 0 && pillarTypeRaw === "3b" ? "CHF 0.- / an (Pilier 3b non déductible dans ce canton)" : `CHF ${taxSavingsYr.toLocaleString("fr-CH")}.- / an`) : "Non disponible")],
        ["Économie fiscale totale estimée", isUnemployed ? "Non applicable" : (totalTaxSavings !== null ? `CHF ${totalTaxSavings.toLocaleString("fr-CH")}.- sur ${durNum || "?"} ans` : "Non disponible")]
      ];

      const topLifeOffersRows: Array<[string, string, boolean?]> = Array.isArray(details?.topOffers)
        ? details.topOffers.map((o: any, idx: number) => [
            `Offre #${idx + 1}`,
            `${o.name} — Capital projeté : CHF ${Number(o.expectedSum || 0).toLocaleString("fr-CH")}.- | Garanti : CHF ${Number(o.guaranteedSum || 0).toLocaleString("fr-CH")}.- | Gain fiscal/an : CHF ${Number(o.taxSavingsPerYear || 0).toLocaleString("fr-CH")}.-`,
            idx === 0
          ])
        : [];

      subject = sanitizeHeader(`${isPlanSelected ? "🎯 [OFFRE CHOISIE]" : "✅ [NOUVEAU LEAD]"} Prévoyance (3ème Pilier)${assureur?.name ? ` (${assureur.name})` : ""} — ${lead.firstName} ${lead.lastName} (${lifeAgeLabel} | ${phoneCheck.international})`);

      textBody = `
=== RAPPORT COMPLET PRÉVOYANCE (3e PILIER) ===
Statut : ${leadStatusLabel}
Horodatage : ${new Date().toISOString()}

--- 0. RÉSUMÉ PRIORITAIRE (OFFRE CHOISIE, TÉLÉPHONE, ADRESSE & ÂGE) ---
${renderTextRows(lifePriorityRows.map(([k, v]) => [k, v]))}

--- 1. COORDONNÉES & PROFIL PERSONNEL ---
${renderTextRows(lifePersonalRows.map(([k, v]) => [k, v]))}

--- 2. PRODUIT & COUVERTURES RISQUES ---
${renderTextRows(lifeProductRows.map(([k, v]) => [k, v]))}

--- 3. CAPACITÉ D'ÉPARGNE, RISQUE & RETRAIT ---
${renderTextRows(lifeSavingsRows.map(([k, v]) => [k, v]))}

--- 4. SITUATION EXISTANTE & PRIORITÉS ---
${renderTextRows(lifeExistingRows.map(([k, v]) => [k, v]))}

--- 5. OFFRE & COMPAGNIE SÉLECTIONNÉE ---
${renderTextRows(lifeOfferRows.map(([k, v]) => [k, v]))}
${topLifeOffersRows.length > 0 ? `\n--- 6. TOP COMPAGNIES SIMULÉES ---\n${renderTextRows(topLifeOffersRows.map(([k, v]) => [k, v]))}` : ""}

Le Fennec Malin 🇨🇭 | Rapport Complet Automatique
      `.trim();

      htmlBody = `
        <div style="font-family: Arial, Helvetica, sans-serif; line-height: 1.55; color: #2F2921; max-width: 680px; border: 1px solid #ECE1D4; border-radius: 16px; overflow: hidden; margin: 0 auto; background-color: #FFFFFF; box-shadow: 0 4px 12px rgba(0,0,0,0.06);">
          <div style="background-color: #2F2921; color: #FFFFFF; padding: 24px; text-align: center; border-bottom: 4px solid #D36D53;">
            <div style="margin-bottom: 10px;">
              <img src="${logoImgSrc}" alt="Le Fennec Malin" style="width: 68px; height: 68px; border-radius: 50%; object-fit: cover; border: 3px solid #D36D53; display: inline-block; vertical-align: middle;" />
            </div>
            <h1 style="margin: 0; font-size: 22px; font-weight: 800; letter-spacing: 1px; color: #FFFFFF;">LE FENNEC MALIN 🇨🇭</h1>
            <p style="margin: 6px 0 0; font-size: 13px; color: #ECE1D4; font-weight: 500;">
              ${escapeHtml(leadStatusLabel)} — Prévoyance 3ème Pilier
            </p>
          </div>

          <div style="padding: 24px; background-color: #FCFAF8;">
            <div style="margin-bottom: 20px; background-color: #FFF5F2; border: 2px solid #D36D53; border-radius: 12px; padding: 18px;">
              <h3 style="color: #D36D53; font-size: 14px; margin-top: 0; margin-bottom: 12px; border-bottom: 2px solid #FAD1C7; padding-bottom: 8px; text-transform: uppercase; letter-spacing: 0.5px;">
                🎯 Résumé Prioritaire — Offre choisie, Téléphone &amp; Âge
              </h3>
              <table style="width: 100%; border-collapse: collapse; font-size: 13px;">
                ${renderHtmlRows(lifePriorityRows)}
              </table>
            </div>

            <div style="margin-bottom: 20px; background-color: #FFFFFF; border: 1px solid #ECE1D4; border-radius: 12px; padding: 18px;">
              <h3 style="color: #D36D53; font-size: 14px; margin-top: 0; margin-bottom: 12px; border-bottom: 2px solid #F7F1EB; padding-bottom: 8px; text-transform: uppercase; letter-spacing: 0.5px;">
                👤 1. Coordonnées &amp; Profil Personnel
              </h3>
              <table style="width: 100%; border-collapse: collapse; font-size: 13px;">
                ${renderHtmlRows(lifePersonalRows)}
              </table>
            </div>

            <div style="margin-bottom: 20px; background-color: #FFFFFF; border: 1px solid #ECE1D4; border-radius: 12px; padding: 18px;">
              <h3 style="color: #D36D53; font-size: 14px; margin-top: 0; margin-bottom: 12px; border-bottom: 2px solid #F7F1EB; padding-bottom: 8px; text-transform: uppercase; letter-spacing: 0.5px;">
                🛡️ 2. Produit &amp; Couvertures Risques
              </h3>
              <table style="width: 100%; border-collapse: collapse; font-size: 13px;">
                ${renderHtmlRows(lifeProductRows)}
              </table>
            </div>

            <div style="margin-bottom: 20px; background-color: #FFFFFF; border: 1px solid #ECE1D4; border-radius: 12px; padding: 18px;">
              <h3 style="color: #D36D53; font-size: 14px; margin-top: 0; margin-bottom: 12px; border-bottom: 2px solid #F7F1EB; padding-bottom: 8px; text-transform: uppercase; letter-spacing: 0.5px;">
                📈 3. Épargne, Profil de Risque &amp; Retrait Anticipé
              </h3>
              <table style="width: 100%; border-collapse: collapse; font-size: 13px;">
                ${renderHtmlRows(lifeSavingsRows)}
              </table>
            </div>

            <div style="margin-bottom: 20px; background-color: #FFFFFF; border: 1px solid #ECE1D4; border-radius: 12px; padding: 18px;">
              <h3 style="color: #D36D53; font-size: 14px; margin-top: 0; margin-bottom: 12px; border-bottom: 2px solid #F7F1EB; padding-bottom: 8px; text-transform: uppercase; letter-spacing: 0.5px;">
                ⚙️ 4. Situation Existante &amp; Priorités
              </h3>
              <table style="width: 100%; border-collapse: collapse; font-size: 13px;">
                ${renderHtmlRows(lifeExistingRows)}
              </table>
            </div>

            <div style="margin-bottom: 20px; background-color: #FFFFFF; border: 1px solid #ECE1D4; border-radius: 12px; padding: 18px;">
              <h3 style="color: #D36D53; font-size: 14px; margin-top: 0; margin-bottom: 12px; border-bottom: 2px solid #F7F1EB; padding-bottom: 8px; text-transform: uppercase; letter-spacing: 0.5px;">
                💎 5. Détails de l'Offre &amp; Compagnie Sélectionnée
              </h3>
              <table style="width: 100%; border-collapse: collapse; font-size: 13px;">
                ${renderHtmlRows(lifeOfferRows)}
              </table>
            </div>

            ${topLifeOffersRows.length > 0 ? `
              <div style="margin-bottom: 20px; background-color: #FFFFFF; border: 1px solid #ECE1D4; border-radius: 12px; padding: 18px;">
                <h3 style="color: #D36D53; font-size: 14px; margin-top: 0; margin-bottom: 12px; border-bottom: 2px solid #F7F1EB; padding-bottom: 8px; text-transform: uppercase; letter-spacing: 0.5px;">
                  📊 6. Top Offres Simulées
                </h3>
                <table style="width: 100%; border-collapse: collapse; font-size: 13px;">
                  ${renderHtmlRows(topLifeOffersRows)}
                </table>
              </div>
            ` : ""}

            <div style="margin-bottom: 12px; background-color: #2F2921; color: #FFFFFF; border-radius: 12px; padding: 20px; text-align: center;">
              <span style="font-size: 11px; text-transform: uppercase; letter-spacing: 1px; color: #ECE1D4; font-weight: bold;">${assureur ? "Compagnie Sélectionnée" : "Meilleure Compagnie Calculée (#1)"}</span>
              <div style="font-size: 22px; font-weight: 900; color: #FFFFFF; margin: 6px 0;">${escapeHtml(effectiveAssureur?.name || "Solution Optimisée 3e Pilier")}</div>
              <div style="font-size: 28px; font-weight: 900; color: #D36D53; margin: 8px 0;">
                ${effectiveAssureur?.expectedSum ? `CHF ${Number(effectiveAssureur.expectedSum).toLocaleString("fr-CH")}.-` : "À calculer"}<span style="font-size: 14px; font-weight: normal; color: #ECE1D4;"> de capital projeté</span>
              </div>
              ${effectiveAssureur?.guaranteedSum ? `<div style="font-size: 12px; color: #ECE1D4;">Capital garanti : CHF ${Number(effectiveAssureur.guaranteedSum).toLocaleString("fr-CH")}.-</div>` : ""}
              ${taxSavingsYr && !isUnemployed ? `
                <div style="background-color: rgba(19, 115, 51, 0.3); border: 1px solid #137333; border-radius: 8px; padding: 12px; margin-top: 12px; font-size: 13px; color: #E6F4EA;">
                  🍃 <strong>Économie d'impôts estimée :</strong> CHF ${taxSavingsYr.toLocaleString("fr-CH")}.- / an
                  ${totalTaxSavings ? `(soit <strong>CHF ${totalTaxSavings.toLocaleString("fr-CH")}.-</strong> sur ${durNum} ans)` : ""}
                </div>
              ` : ""}
            </div>
          </div>

          <div style="background-color: #2F2921; color: #ECE1D4; font-size: 12px; text-align: center; padding: 14px; border-top: 1px solid rgba(255,255,255,0.1);">
            Le Fennec Malin 🇨🇭 | Rapport Complet Automatique
          </div>
        </div>
      `;

      userConfirmationText = `Bonjour ${lead.firstName},\n\nNous avons bien reçu votre demande d'étude de Prévoyance (3ème Pilier) pour ${assureur?.name || "votre 3e pilier"}.\n\n=== RÉCAPITULATIF COMPLET DE VOTRE DEMANDE ===\n${renderTextRows(lifePriorityRows.map(([k, v]) => [k, v]))}\n\n--- Vos coordonnées & Profil ---\n${renderTextRows(lifePersonalRows.map(([k, v]) => [k, v]))}\n\n--- Produit & Couvertures Risques ---\n${renderTextRows(lifeProductRows.map(([k, v]) => [k, v]))}\n\n--- Épargne, Risque & Retrait ---\n${renderTextRows(lifeSavingsRows.map(([k, v]) => [k, v]))}\n\n--- Situation Existante & Priorités ---\n${renderTextRows(lifeExistingRows.map(([k, v]) => [k, v]))}\n\n--- Offre sélectionnée ---\n${renderTextRows(lifeOfferRows.map(([k, v]) => [k, v]))}\n\nUn conseiller Le Fennec Malin étudie vos données afin d'optimiser vos déductions fiscales.\n\nCordialement,\nL'équipe Le Fennec Malin`;

      userConfirmationHtml = `
        <div style="font-family: Arial, Helvetica, sans-serif; line-height: 1.6; color: #2F2921; max-width: 640px; border: 1px solid #ECE1D4; border-radius: 16px; overflow: hidden; margin: 0 auto; background-color: #FFFFFF; box-shadow: 0 4px 12px rgba(0,0,0,0.06);">
          <div style="background-color: #2F2921; color: #FFFFFF; padding: 24px; text-align: center; border-bottom: 4px solid #D36D53;">
            <div style="margin-bottom: 10px;">
              <img src="${logoImgSrc}" alt="Le Fennec Malin" style="width: 68px; height: 68px; border-radius: 50%; object-fit: cover; border: 3px solid #D36D53; display: inline-block; vertical-align: middle;" />
            </div>
            <h1 style="margin: 0; font-size: 22px; font-weight: 800; letter-spacing: 1px; color: #FFFFFF;">LE FENNEC MALIN 🇨🇭</h1>
            <p style="margin: 6px 0 0; font-size: 13px; color: #ECE1D4; font-weight: 500;">Confirmation de votre simulation 3ème Pilier</p>
          </div>

          <div style="padding: 28px; background-color: #FCFAF8;">
            <p style="font-size: 16px; color: #2F2921; margin-top: 0;">Bonjour <strong>${safeFirstName}</strong>,</p>
            <p style="font-size: 14px; color: #4A4036; margin-bottom: 20px;">
              Nous avons bien enregistré votre demande de simulation et d'optimisation fiscale pour votre <strong>${escapeHtml(pillarLabel)}</strong> auprès de <strong>${escapeHtml(effectiveAssureur?.name || "nos partenaires prévoyance")}</strong>.
            </p>

            <div style="background-color: #FFF5F2; border: 2px solid #D36D53; border-radius: 12px; padding: 18px; margin-bottom: 20px;">
              <h3 style="color: #D36D53; font-size: 14px; margin-top: 0; margin-bottom: 12px; border-bottom: 1px solid #FAD1C7; padding-bottom: 6px; text-transform: uppercase;">
                🎯 Offre choisie &amp; Informations essentielles
              </h3>
              <table style="width: 100%; border-collapse: collapse; font-size: 13px; color: #4A4036;">
                ${renderHtmlRows(lifePriorityRows)}
              </table>
            </div>

            <div style="background-color: #FFFFFF; border: 1px solid #ECE1D4; border-radius: 12px; padding: 18px; margin-bottom: 20px;">
              <h3 style="color: #D36D53; font-size: 14px; margin-top: 0; margin-bottom: 12px; border-bottom: 1px solid #F7F1EB; padding-bottom: 6px; text-transform: uppercase;">
                👤 Coordonnées &amp; Profil Personnel
              </h3>
              <table style="width: 100%; border-collapse: collapse; font-size: 13px; color: #4A4036;">
                ${renderHtmlRows(lifePersonalRows)}
              </table>
            </div>

            <div style="background-color: #FFFFFF; border: 1px solid #ECE1D4; border-radius: 12px; padding: 18px; margin-bottom: 20px;">
              <h3 style="color: #D36D53; font-size: 14px; margin-top: 0; margin-bottom: 12px; border-bottom: 1px solid #F7F1EB; padding-bottom: 6px; text-transform: uppercase;">
                🛡️ Produit &amp; Couvertures Risques
              </h3>
              <table style="width: 100%; border-collapse: collapse; font-size: 13px; color: #4A4036;">
                ${renderHtmlRows(lifeProductRows)}
              </table>
            </div>

            <div style="background-color: #FFFFFF; border: 1px solid #ECE1D4; border-radius: 12px; padding: 18px; margin-bottom: 20px;">
              <h3 style="color: #D36D53; font-size: 14px; margin-top: 0; margin-bottom: 12px; border-bottom: 1px solid #F7F1EB; padding-bottom: 6px; text-transform: uppercase;">
                📈 Épargne, Profil de Risque &amp; Retrait Anticipé
              </h3>
              <table style="width: 100%; border-collapse: collapse; font-size: 13px; color: #4A4036;">
                ${renderHtmlRows(lifeSavingsRows)}
              </table>
            </div>

            <div style="background-color: #FFFFFF; border: 1px solid #ECE1D4; border-radius: 12px; padding: 18px; margin-bottom: 20px;">
              <h3 style="color: #D36D53; font-size: 14px; margin-top: 0; margin-bottom: 12px; border-bottom: 1px solid #F7F1EB; padding-bottom: 6px; text-transform: uppercase;">
                ⚙️ Situation Existante &amp; Priorités
              </h3>
              <table style="width: 100%; border-collapse: collapse; font-size: 13px; color: #4A4036;">
                ${renderHtmlRows(lifeExistingRows)}
              </table>
            </div>

            <div style="background-color: #FFFFFF; border: 1px solid #ECE1D4; border-radius: 12px; padding: 18px; margin-bottom: 24px;">
              <h3 style="color: #D36D53; font-size: 14px; margin-top: 0; margin-bottom: 12px; border-bottom: 1px solid #F7F1EB; padding-bottom: 6px; text-transform: uppercase;">
                💎 Détails de l'Offre &amp; Compagnie Sélectionnée
              </h3>
              <table style="width: 100%; border-collapse: collapse; font-size: 13px; color: #4A4036;">
                ${renderHtmlRows(lifeOfferRows)}
              </table>
            </div>

            <div style="background-color: #FFF3F0; border: 1px solid #FAD1C7; border-radius: 12px; padding: 18px; margin-bottom: 24px;">
              <h4 style="margin: 0 0 10px; color: #D36D53; font-size: 14px; text-transform: uppercase; font-weight: bold;">
                🚀 Prochaines étapes :
              </h4>
              <ul style="margin: 0; padding-left: 20px; font-size: 13px; color: #4A4036; line-height: 1.7;">
                <li>Un expert certifié en prévoyance suisse calcule votre déduction fiscale maximale selon votre canton (${escapeHtml(filters?.canton || "Suisse")}).</li>
                <li>Votre projet d'épargne complet vous sera envoyé par e-mail au format PDF.</li>
                <li>Votre conseiller est disponible au <strong>${safePhone}</strong> (${safeTimeSlot}) pour ajuster votre plan sans engagement.</li>
              </ul>
            </div>

            <p style="font-size: 13px; color: #7F7366; margin-bottom: 6px;">
              Une question sur la fiscalité ou vos contrats ? Écrivez-nous à <a href="mailto:contact@lefennecmalin.ch" style="color: #D36D53; font-weight: bold;">contact@lefennecmalin.ch</a>.
            </p>
            <p style="font-size: 14px; color: #2F2921; font-weight: bold; margin-top: 16px; margin-bottom: 0;">
              L'équipe Le Fennec Malin 🇨🇭
            </p>
          </div>

          <div style="background-color: #2F2921; color: #ECE1D4; font-size: 11px; text-align: center; padding: 14px;">
            Le Fennec Malin 🇨🇭 | Rapport Complet Automatique
          </div>
        </div>
      `;
    }

    const attachments = logoData ? [
      {
        filename: "fennec-logo.jpg",
        content: logoData.buffer,
        cid: "fenneclogo",
        contentDisposition: "inline" as const
      }
    ] : [];

    const sharedSmtp = createSmtpTransporter();
    let adminEmailResult: SendEmailResult = { sent: false, provider: "none", reason: "NOT_SENT" };
    let adminEmailsDispatched = 0;
    let clientEmailsDispatched = 0;

    try {
      // STRICTLY ONE admin email per lead to primaryAdminEmail (no BCC, no duplicate client copy)
      adminEmailResult = await sendEmail({
        to: primaryAdminEmail,
        subject,
        text: textBody,
        html: htmlBody,
        replyTo: cleanEmail,
        transporter: sharedSmtp?.transporter || null,
        attachments
      });
      if (adminEmailResult.sent) {
        adminEmailsDispatched = 1;
      }

      // Client confirmation ONLY to prospect when their email differs from primaryAdminEmail (no BCC)
      if (cleanEmail !== primaryAdminEmail.toLowerCase()) {
        const clientResult = await sendEmail({
          to: cleanEmail,
          subject: sanitizeHeader(`✅ Confirmation de votre demande — Le Fennec Malin`),
          text: userConfirmationText,
          html: userConfirmationHtml,
          transporter: sharedSmtp?.transporter || null,
          attachments
        }).catch(err => ({ sent: false, provider: "none" as const, error: err?.message }));
        if (clientResult?.sent) {
          clientEmailsDispatched = 1;
        }
      }
    } finally {
      if (sharedSmtp?.transporter) {
        try { sharedSmtp.transporter.close(); } catch {}
      }
    }

    // Record successful deduplication keys ONLY after processing finishes
    if (explicitSubKey) {
      processedSubmissions.set(explicitSubKey, { timestamp: now, ttlMs: SUBMISSION_TTL_MS, offerKey: selectedOfferKey });
    }
    processedSubmissions.set(prospectDedupKey, { timestamp: now, ttlMs: PROSPECT_DEDUP_TTL_MS, offerKey: selectedOfferKey });

    if (adminEmailResult.sent) {
      return res.json({
        success: true,
        emailSent: true,
        method: adminEmailResult.provider,
        recipients: [primaryAdminEmail],
        adminEmailsDispatched,
        clientEmailsDispatched,
        normalizedPhone: phoneCheck.e164,
        normalizedAddress: addrCheck.normalized
      });
    } else {
      console.log("\n=======================================================");
      console.log("⚠️ EMAIL NOT SENT (" + adminEmailResult.reason + "): " + (adminEmailResult.error || "No SMTP / Resend credentials"));
      console.log(`Recipient: ${primaryAdminEmail}`);
      console.log(`Subject: ${subject}`);
      console.log(textBody);
      console.log("=======================================================\n");

      return res.json({
        success: true,
        emailSent: false,
        method: "console_log",
        emailError: adminEmailResult.error || adminEmailResult.reason,
        recipients: [primaryAdminEmail],
        adminEmailsDispatched: 0,
        clientEmailsDispatched,
        normalizedPhone: phoneCheck.e164,
        normalizedAddress: addrCheck.normalized,
        info: "Lead traité (1 notification prévue pour lefennecmalin@gmail.com). Configurez RESEND_API_KEY ou SMTP_* pour l'envoi réel."
      });
    }
  } catch (error: any) {
    console.error("[SubmitLeadError]", error);
    res.status(500).json({ error: error.message || "Une erreur est survenue lors de l'enregistrement de la demande." });
  } finally {
    for (const k of trackedKeys) inFlightSubmissions.delete(k);
  }
});


// Load 2026 premiums database and NPA region map from data or public folder.
interface NpaEntry {
  npa: string;
  locality: string;
  canton: string;
  premium_region: string;
  bfs_number: string;
  commune: string;
  district: string;
  npa_spans_multiple_regions_flag: number;
  locality_spans_multiple_communes_flag: number;
}

let npaMap: Record<string, NpaEntry[]> = {};

function loadNpaToRegionMap() {
  if (Object.keys(npaMap).length > 0) return npaMap;
  const cwd = process.cwd();
  const candidatePaths = [
    path.join(cwd, "data", "npa_to_region_2027.csv"),
    path.join(cwd, "data", "npa_to_region_2026.csv"),
    path.join(cwd, "public", "npa_to_region_2027.csv"),
    path.join(cwd, "public", "npa_to_region_2026.csv"),
    path.join(__dirname_resolved, "data", "npa_to_region_2027.csv"),
    path.join(__dirname_resolved, "data", "npa_to_region_2026.csv"),
    path.join(__dirname_resolved, "..", "data", "npa_to_region_2027.csv"),
    path.join(__dirname_resolved, "..", "data", "npa_to_region_2026.csv"),
  ];
  const existingPath = candidatePaths.find(p => fs.existsSync(p));
  if (existingPath) {
    try {
      const raw = fs.readFileSync(existingPath, "utf-8");
      const lines = raw.split("\n");
      npaMap = {};
      for (let i = 1; i < lines.length; i++) {
        const line = lines[i].trim();
        if (!line) continue;
        const parts = line.split(",");
        if (parts.length >= 4) {
          const npa = parts[0].trim();
          const locality = parts[1].trim();
          const canton = parts[2].trim();
          const premium_region = parts[3].trim();
          const bfs_number = parts[4] ? parts[4].trim() : "";
          const commune = parts[5] ? parts[5].trim() : "";
          const district = parts[6] ? parts[6].trim() : "";
          const npa_spans_multiple_regions_flag = parts[7] ? parseInt(parts[7].trim(), 10) : 0;
          const locality_spans_multiple_communes_flag = parts[8] ? parseInt(parts[8].trim(), 10) : 0;

          if (!npaMap[npa]) npaMap[npa] = [];
          npaMap[npa].push({
            npa, locality, canton, premium_region, bfs_number, commune, district,
            npa_spans_multiple_regions_flag, locality_spans_multiple_communes_flag
          });
        }
      }
    } catch (err) {
      console.error("[Server] Error loading npa_to_region CSV:", err);
    }
  }
  return npaMap;
}

// Warm up NPA map in background — non-blocking, avoids cold-start latency spike
setImmediate(() => loadNpaToRegionMap());

let premiumsDb: Record<string, { premium: number; modelName: string }> = {};
let premiumsLoadError: string | null = null;

async function loadPremiums() {
  if (Object.keys(premiumsDb).length > 0) return premiumsDb;

  const cwd = process.cwd();
  const candidatePaths = [
    path.join(cwd, "public", "premiums_2027.json"),
    path.join(cwd, "premiums_2027.json"),
    path.join(cwd, "dist", "premiums_2027.json"),
    path.join(__dirname_resolved, "public", "premiums_2027.json"),
    path.join(__dirname_resolved, "..", "public", "premiums_2027.json"),
    path.join(cwd, "public", "premiums_2026.json"),
    path.join(cwd, "premiums_2026.json"),
    path.join(cwd, "dist", "premiums_2026.json"),
    path.join(__dirname_resolved, "public", "premiums_2026.json"),
    path.join(__dirname_resolved, "..", "public", "premiums_2026.json"),
  ];

  const existingPath = candidatePaths.find(p => fs.existsSync(p));

  if (!existingPath) {
    premiumsLoadError = `Neither premiums_2027.json nor premiums_2026.json found. Looked in: ${candidatePaths.join(", ")}`;
    console.error(`[Server] ${premiumsLoadError}`);
    return premiumsDb;
  }

  const raw = fs.readFileSync(existingPath, "utf-8");

  try {
    premiumsDb = JSON.parse(raw);
    premiumsLoadError = null;
    console.log(`[Server] Successfully loaded ${Object.keys(premiumsDb).length} premiums from ${existingPath}`);
  } catch (parseErr: any) {
    premiumsLoadError = `premiums JSON at ${existingPath} is not valid JSON (file length: ${raw.length} chars): ${parseErr.message}`;
    console.error(`[Server] ${premiumsLoadError}`);
  }

  return premiumsDb;
}

// Ensure it's loaded at startup if possible
loadPremiums();

// API endpoint for resolving NPA to locality / region
app.get("/api/priminfo/npa-lookup", (req, res) => {
  const npaStr = String(req.query.npa || req.query.zipCode || "").trim();
  if (!npaStr) {
    return res.status(400).json({ error: "NPA param est requis" });
  }

  if (Object.keys(npaMap).length === 0) {
    loadNpaToRegionMap();
  }

  const entries = npaMap[npaStr];
  if (!entries || entries.length === 0) {
    const fallback = resolveZipCode(npaStr);
    if (fallback) {
      return res.json({
        success: true,
        ambiguous: false,
        npa: npaStr,
        locality: fallback.city,
        canton: fallback.canton,
        premium_region: String(fallback.zone),
        premium_region_code: getRegionCode(fallback.canton, fallback.zone)
      });
    }
    return res.status(404).json({
      error: "Ce code postal n'a pas été trouvé dans le fichier officiel OFSP des régions de primes.",
      npa: npaStr
    });
  }

  const distinctRegions = new Set(entries.map(e => `${e.canton}_${e.premium_region}`));
  const distinctLocalities = new Set(entries.map(e => e.locality));
  const spansFlag = entries.some(e => e.npa_spans_multiple_regions_flag === 1);

  if (entries.length > 1 && (distinctRegions.size > 1 || distinctLocalities.size > 1 || spansFlag)) {
    return res.json({
      success: true,
      ambiguous: true,
      npa: npaStr,
      locality: entries[0].locality,
      canton: entries[0].canton,
      premium_region: entries[0].premium_region,
      premium_region_code: `PR-REG CH${entries[0].premium_region}`,
      message: `Le code postal ${npaStr} correspond à plusieurs localités ou régions de primes.`,
      localities: entries.map(e => ({
        locality: e.locality,
        canton: e.canton,
        premium_region: e.premium_region,
        premium_region_code: `PR-REG CH${e.premium_region}`,
        commune: e.commune
      }))
    });
  }

  const primary = entries[0];
  return res.json({
    success: true,
    ambiguous: false,
    npa: npaStr,
    locality: primary.locality,
    canton: primary.canton,
    premium_region: primary.premium_region,
    premium_region_code: `PR-REG CH${primary.premium_region}`
  });
});

// API endpoint for fetching local official premiums
app.get("/api/priminfo/praemien", async (req, res) => {
  try {
    if (Object.keys(premiumsDb).length === 0) {
      await loadPremiums();
    }

    if (Object.keys(premiumsDb).length === 0) {
       return res.status(500).json({
         error: "Could not load the premiums database.",
         reason: premiumsLoadError || "Unknown error while loading premiums_2026.json"
       });
    }

    const { zipCode, franchise, ageCategory, yob, accident, locality, region: customRegion } = req.query;

    if (!zipCode) {
      return res.status(400).json({ error: "zipCode is required" });
    }

    const cleanZip = String(zipCode).trim();
    const cleanFranchise = franchise ? parseInt(String(franchise), 10) : 2500;
    
    let cleanAgeCategory = ageCategory ? String(ageCategory) : "adult";
    if (yob) {
      const parsedYob = parseInt(String(yob), 10);
      if (!isNaN(parsedYob) && parsedYob > 1900) {
        cleanAgeCategory = getAgeCategoryFromYob(parsedYob);
      }
    }
    
    const cleanAccident = accident === "0" ? false : true;

    // Resolve canton and region strictly from the official npa_to_region data or fallback
    let canton = "";
    let region = "";

    if (Object.keys(npaMap).length === 0) loadNpaToRegionMap();
    const npaEntries = npaMap[cleanZip];

    if (npaEntries && npaEntries.length > 0) {
      let matched = npaEntries[0];
      if (locality) {
        const foundLoc = npaEntries.find(e => e.locality.toLowerCase() === String(locality).toLowerCase());
        if (foundLoc) matched = foundLoc;
      }
      canton = matched.canton;
      region = `PR-REG CH${matched.premium_region}`;
    } else {
      const fallback = resolveZipCode(cleanZip);
      if (fallback) {
        canton = fallback.canton;
        region = getRegionCode(fallback.canton, fallback.zone);
      }
    }

    if (!canton || !region) {
      return res.status(404).json({ error: "Code postal non trouvé dans le fichier officiel OFSP des régions de primes." });
    }

    if (customRegion) {
      const parsedRegNum = parseInt(String(customRegion).replace("PR-REG CH", ""), 10);
      if (!isNaN(parsedRegNum)) {
        region = `PR-REG CH${parsedRegNum}`;
      }
    }

    const activeInsurers = ACTIVE_INSURER_IDS;

    const modelTypes: ('standard' | 'family' | 'hmo' | 'telemed')[] = [
      'standard', 'family', 'hmo', 'telemed'
    ];

    const results: any[] = [];

    for (const insurerId of activeInsurers) {
      for (const modelType of modelTypes) {
        const record = lookupPremium(premiumsDb, {
          insurerId,
          canton,
          region,
          ageCategory: cleanAgeCategory,
          deductible: cleanFranchise,
          model: modelType,
          accidentCoverage: cleanAccident
        });

        if (record && record.premium > 0) {
          results.push({
            insurerId,
            insurerName: getInsurerDisplayName(insurerId),
            modelName: translateModelNameToFrench(record.modelName || getInsurerModelFallbackName(insurerId, modelType), modelType),
            modelType,
            premium: record.premium,
            sourceNotice: "Source : OFSP/priminfo, primes 2027"
          });
        }
      }
    }

    // Sort by monthly premium ascending
    results.sort((a, b) => a.premium - b.premium);

    res.json({
      success: true,
      source: "Source : OFSP/priminfo, primes 2027",
      canton,
      region,
      count: results.length,
      data: results
    });

  } catch (error: any) {
    console.error("[PremiumLookupError]", error);
    res.status(500).json({ error: error.message || "An error occurred while resolving premiums." });
  }
});


app.get("/api/health/priminfo", async (req, res) => {

  try {

    const result = await checkApiHealth();

    res.json({ success: true, ...result });

  } catch (error: any) {

    res.status(500).json({ success: false, error: error.message });

  }

});

app.get("/api/debug-priminfo", async (req, res) => {

  try {

    const result = await checkApiHealth();

    res.json({ success: true, ...result });

  } catch (error: any) {

    res.status(500).json({ success: false, error: error.message });

  }

});

app.get("/api/debug-config", (req, res) => {
  const priminfoApiKeyPresent = typeof process.env.PRIMINFO_API_KEY === "string" && process.env.PRIMINFO_API_KEY.length > 0;
  const swissApiKeyPresent = typeof process.env.SWISS_API_KEY === "string" && process.env.SWISS_API_KEY.length > 0;
  const resendConfigured = typeof process.env.RESEND_API_KEY === "string" && process.env.RESEND_API_KEY.length > 0;
  const smtpConfigured = !!(process.env.SMTP_USER && process.env.SMTP_PASS);
  const adminRecipient = process.env.LEAD_RECIPIENT_EMAIL || "lefennecmalin@gmail.com";
  const smtpUserMatchesAdmin = Boolean(
    process.env.SMTP_USER &&
    normalizeGmailBase(process.env.SMTP_USER) !== null &&
    normalizeGmailBase(process.env.SMTP_USER) === normalizeGmailBase(adminRecipient)
  );
  
  const textbeeConfigured = typeof process.env.TEXTBEE_API_KEY === "string" && process.env.TEXTBEE_API_KEY.trim().length > 0;
  const textbeeDeviceConfigured = typeof process.env.TEXTBEE_DEVICE_ID === "string" && process.env.TEXTBEE_DEVICE_ID.trim().length > 0;
  const supabaseConfigured = Boolean(process.env.SUPABASE_URL && process.env.SUPABASE_SERVICE_ROLE_KEY);
  
  res.json({
    success: true,
    env: {
      PRIMINFO_API_KEY: priminfoApiKeyPresent,
      SWISS_API_KEY: swissApiKeyPresent,
      EMAIL_RESEND_CONFIGURED: resendConfigured,
      EMAIL_SMTP_CONFIGURED: smtpConfigured,
      SMTP_USER_MATCHES_ADMIN: smtpUserMatchesAdmin,
      LEAD_RECIPIENT_EMAIL: adminRecipient,
      TEXTBEE_CONFIGURED: textbeeConfigured,
      TEXTBEE_DEVICE_CONFIGURED: textbeeDeviceConfigured,
      SUPABASE_CONFIGURED: supabaseConfigured,
      NODE_ENV: process.env.NODE_ENV || "not-set",
      VERCEL: !!process.env.VERCEL
    }
  });
});

// Ensure all unhandled /api/* requests return JSON 404, not HTML
app.use('/api', (req: any, res: any) => {
  if (!res.headersSent) {
    res.status(404).json({
      error: `API endpoint ${req.method} ${req.path} not found`,
      code: 'ENDPOINT_NOT_FOUND',
      links: { docs: 'https://www.lefennecmalin.ch/api/docs' }
    });
  }
});

export { app };

// Serve frontend assets & mount Vite middleware in development
async function startServer() {
  if (process.env.NODE_ENV !== "production") {
    const { createServer: createViteServer } = await import("vite");
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa"
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(process.cwd(), 'dist');
    app.use(express.static(distPath, { 
      setHeaders: (res, filePath) => {
        if (filePath.endsWith('.json')) {
          res.setHeader('Cache-Control', 'public, max-age=3600');
        }
      }
    }));

    // Known valid path prefixes that should serve the SPA shell
    const KNOWN_PREFIXES = [
      '/fr/', '/de/', '/it/', '/en/', '/es/', '/pt/', '/sp/',
      '/assurance-maladie', '/3eme-pilier', '/comparateur', '/subsides',
      '/lamal', '/local', '/guide', '/outil', '/caisse',
      '/observatoire', '/sources', '/faq', '/a-propos', '/methodologie',
      '/comment-fonctionne', '/article-45', '/qualifications',
      '/mentions-legales', '/confidentialite',
      '/assets/', '/api/',
      '/sitemap', '/robots', '/llms', '/openapi',
      '/fennec', '/premiums', '/npa_to', '/pilier3a',
    ];
    const KNOWN_EXACT = new Set([
      '/', '/fr', '/de', '/it', '/en', '/es', '/pt',
      '/assurance-maladie', '/3eme-pilier', '/comparateur', '/subsides',
      '/lamal', '/local', '/guide', '/observatoire', '/sources', '/faq',
      '/a-propos', '/methodologie', '/article-45-lsa', '/qualifications-intermediaire',
      '/mentions-legales', '/confidentialite',
      '/sitemap.xml', '/robots.txt', '/llms.txt', '/openapi.json'
    ]);

    app.get('*', (req, res) => {
      const pathname = req.path || '/';

      // Check if this is a known route or standard browser page request
      const isKnown = KNOWN_EXACT.has(pathname) ||
        KNOWN_EXACT.has(pathname.replace(/\/$/, '')) ||
        KNOWN_PREFIXES.some(p => pathname.startsWith(p));

      if (isKnown) {
        return res.sendFile(path.join(distPath, 'index.html'));
      }

      // Real 404 for unknown paths — agents get structured response
      const accept = req.headers['accept'] || '';
      res.setHeader('X-Robots-Tag', 'noindex');

      if (accept.includes('application/json') && !accept.includes('text/html')) {
        return res.status(404).json({
          error: 'Not Found',
          code: 'ROUTE_NOT_FOUND',
          path: pathname,
          message: 'This path does not exist on Le Fennec Malin.',
          links: {
            sitemap: 'https://www.lefennecmalin.ch/sitemap.xml',
            llms: 'https://www.lefennecmalin.ch/llms.txt',
            docs: 'https://www.lefennecmalin.ch/api/docs',
            home: 'https://www.lefennecmalin.ch/',
          }
        });
      }

      if (accept.includes('text/markdown')) {
        res.setHeader('Content-Type', 'text/markdown; charset=utf-8');
        res.setHeader('Vary', 'Accept, Accept-Encoding');
        return res.status(404).send(`# 404 — Page Not Found\n\nThe path \`${pathname}\` does not exist.\n\n- [Sitemap](https://www.lefennecmalin.ch/sitemap.xml)\n- [Agent instructions](https://www.lefennecmalin.ch/llms.txt)\n- [Homepage](https://www.lefennecmalin.ch/)\n`);
      }

      return res.status(404).sendFile(path.join(distPath, 'index.html'));
    });
  }

  app.listen(PORT, "0.0.0.0", () => {
  });
}

if (!process.env.VERCEL) {
  startServer();
}