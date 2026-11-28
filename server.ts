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

// Enable CORS for all routes (important for Vercel Serverless)
app.use((req, res, next) => {
  res.header("Access-Control-Allow-Origin", "*");
  res.header("Access-Control-Allow-Methods", "GET, POST, PUT, DELETE, OPTIONS");
  res.header("Access-Control-Allow-Headers", "Origin, X-Requested-With, Content-Type, Accept, Authorization");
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

const VERIFICATION_SECRET = process.env.VERIFICATION_SECRET || "fennec-local-dev-secret-change-in-prod";

function signVerificationToken(email: string, code: string, expiresAt: number): string {
  const payload = `${email}|${code}|${expiresAt}`;
  const sig = crypto.createHmac("sha256", VERIFICATION_SECRET).update(payload).digest("hex");
  return Buffer.from(`${payload}|${sig}`).toString("base64url");
}

function verifyVerificationToken(token: string): { email: string; code: string; expiresAt: number } | null {
  try {
    const decoded = Buffer.from(token, "base64url").toString("utf8");
    const parts = decoded.split("|");
    if (parts.length !== 4) return null;
    const [email, code, expiresAtStr, sig] = parts;
    const expiresAt = parseInt(expiresAtStr, 10);
    const payload = `${email}|${code}|${expiresAt}`;
    const expectedSig = crypto.createHmac("sha256", VERIFICATION_SECRET).update(payload).digest("hex");
    if (sig !== expectedSig) return null;
    if (Date.now() > expiresAt) return null;
    return { email, code, expiresAt };
  } catch {
    return null;
  }
}

// Legacy in-memory fallback (only used if token not provided — keeps backwards compat)
const verificationCodes = new Map<string, { code: string; expiresAt: number; phone?: string; firstName?: string; lastName?: string }>();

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

// API endpoint to send real verification code via email
app.post("/api/send-verification-code", async (req, res) => {
  try {
    const { email, firstName, lastName, phone } = req.body;

    if (!email || typeof email !== "string" || !email.includes("@")) {
      return res.status(400).json({ error: "Adresse e-mail valide requise." });
    }

    const cleanEmail = email.trim().toLowerCase();
    
    // Generate random 4-digit code
    const generatedCode = Math.floor(1000 + Math.random() * 9000).toString();
    const expiresAt = Date.now() + 10 * 60 * 1000; // 10 minutes expiry

    // Store in-memory (works for long-running servers)
    verificationCodes.set(cleanEmail, {
      code: generatedCode,
      expiresAt,
      phone,
      firstName,
      lastName
    });

    // Also create a signed token (works across serverless instances)
    const verificationToken = signVerificationToken(cleanEmail, generatedCode, expiresAt);

    // Get logo data
    const logoData = getLogoData();
    const logoImgSrc = logoData ? "cid:fenneclogo" : "https://www.lefennecmalin.ch/fennec-logo.jpg";

    const safeFirstName = escapeHtml(firstName || "");
    const subject = sanitizeHeader(`🔒 Votre code de sécurité Le Fennec Malin : ${generatedCode}`);
    const textBody = `Bonjour ${firstName || ''},\n\nVotre code de vérification pour accéder à votre comparatif d'assurances est : ${generatedCode}\n\nCe code est valable pendant 10 minutes.\n\nCordialement,\nL'équipe Le Fennec Malin`;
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

    console.log(`[Verification] Email to ${cleanEmail}: ${emailResult.sent ? "SENT via " + emailResult.provider : "NOT SENT (" + (emailResult.reason || "") + ": " + (emailResult.error || "") + ")"}. Verification code: ${generatedCode}`);

    return res.json({ 
      success: true, 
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

// API endpoint to verify code
app.post("/api/verify-code", async (req, res) => {
  try {
    const { email, code, verificationToken } = req.body;

    if (!email || !code) {
      return res.status(400).json({ error: "L'adresse e-mail et le code sont obligatoires." });
    }

    const cleanEmail = String(email).trim().toLowerCase();
    const cleanCode = String(code).trim();

    // Primary: verify via signed token (works on serverless — no shared state needed)
    if (verificationToken) {
      const tokenData = verifyVerificationToken(String(verificationToken));
      if (!tokenData) {
        return res.status(400).json({ success: false, error: "Ce code a expiré ou est invalide. Veuillez demander un nouveau code." });
      }
      if (tokenData.email !== cleanEmail) {
        return res.status(400).json({ success: false, error: "L'adresse e-mail ne correspond pas." });
      }
      if (tokenData.code !== cleanCode) {
        return res.status(400).json({ success: false, error: "Code de vérification incorrect. Veuillez vérifier votre e-mail." });
      }
      return res.json({ success: true, verified: true });
    }

    // Fallback: in-memory map (works on long-running servers)
    const record = verificationCodes.get(cleanEmail);

    if (!record) {
      return res.status(400).json({ 
        success: false, 
        error: "Aucun code trouvé pour cet e-mail. Veuillez demander un nouveau code." 
      });
    }

    if (Date.now() > record.expiresAt) {
      verificationCodes.delete(cleanEmail);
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

    verificationCodes.delete(cleanEmail);
    return res.json({ success: true, verified: true });
  } catch (error: any) {
    console.error("[VerifyCodeError]", error);
    return res.status(500).json({ error: error.message || "Erreur lors de la vérification du code." });
  }
});

// API endpoint for form lead submission
app.post("/api/submit-lead", async (req, res) => {
  try {
    const { type, lead, filters, caisse, details, assureur } = req.body;
    
    if (!lead || !lead.firstName || !lead.lastName || !lead.email || !lead.phone) {
      return res.status(400).json({ error: "Missing required lead contact fields." });
    }

    const primaryAdminEmail = "lefennecmalin@gmail.com";
    const envRecipient = process.env.LEAD_RECIPIENT_EMAIL?.trim();
    const adminRecipients = Array.from(
      new Set([primaryAdminEmail, ...(envRecipient && envRecipient.includes("@") ? [envRecipient] : [])])
    );
    const recipientEmail = primaryAdminEmail;

    const isHealth = typeof type === "string" && type.startsWith("health");
    const isPlanSelected = typeof type === "string" && (type.includes("plan_selected") || type === "health" || type === "life_pension");
    const isVerified = typeof type === "string" && (type.includes("verified") || isPlanSelected);
    const isPreVerify = typeof type === "string" && type.includes("pre_verify");
    const leadStatusLabel = isPreVerify
      ? "⏳ PRÉ-VÉRIFICATION (En attente code e-mail)"
      : isPlanSelected
        ? "🎯 PLAN CHOISI PAR LE CLIENT (DEMANDE COMPLÈTE)"
        : isVerified
          ? "✅ LEAD VÉRIFIÉ / DEMANDE COMPLÈTE"
          : "🔥 NOUVELLE DEMANDE";

    const logoData = getLogoData();
    const logoImgSrc = logoData ? "cid:fenneclogo" : "https://www.lefennecmalin.ch/fennec-logo.jpg";

    const timeSlotLabel =
      lead.timeSlot === "morning" ? "Matin (8h - 12h)" :
      lead.timeSlot === "lunch" ? "Midi (12h - 14h)" :
      lead.timeSlot === "afternoon" ? "Après-midi (14h - 17h)" :
      lead.timeSlot === "evening" ? "Soir (17h - 20h)" :
      lead.timeSlot === "anytime" ? "N'importe quand" :
      lead.timeSlot ? String(lead.timeSlot) : "N'importe quand";

    const langLabel = details?.language ? String(details.language).toUpperCase() : "FR";
    const safeFirstName = escapeHtml(lead.firstName);
    const safeLastName = escapeHtml(lead.lastName);
    const safeEmail = escapeHtml(lead.email);
    const safePhone = escapeHtml(lead.phone);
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

    const buildAllFieldsRows = (): Array<[string, string, boolean?]> => {
      const rows: Array<[string, string, boolean?]> = [];
      const pushFlat = (prefix: string, obj: any) => {
        if (!obj || typeof obj !== "object") return;
        for (const [k, v] of Object.entries(obj)) {
          if (v === undefined || v === null || v === "") continue;
          if (k === "topOffers" && Array.isArray(v)) {
            rows.push([
              `${prefix}.topOffers`,
              v.map((o: any, idx: number) => `#${idx + 1} ${o.name || o.insurerName || "?"}: ${o.computedPremium !== undefined ? `CHF ${Number(o.computedPremium).toFixed(2)}/mois` : o.expectedSum !== undefined ? `CHF ${Number(o.expectedSum).toLocaleString("fr-CH")}` : ""}`).join(" | ")
            ]);
          } else if (Array.isArray(v)) {
            rows.push([`${prefix}.${k}`, v.map((item) => (typeof item === "object" ? JSON.stringify(item) : String(item))).join(", ")]);
          } else if (typeof v === "object") {
            pushFlat(`${prefix}.${k}`, v);
          } else if (typeof v === "boolean") {
            rows.push([`${prefix}.${k}`, v ? "Oui" : "Non"]);
          } else {
            rows.push([`${prefix}.${k}`, String(v)]);
          }
        }
      };
      pushFlat("lead", lead);
      pushFlat("filters", filters);
      pushFlat("details", details);
      if (caisse) pushFlat("caisse", caisse);
      if (assureur) pushFlat("assureur", assureur);
      return rows;
    };
    const allRawFieldRows = buildAllFieldsRows();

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
        filters?.nationality === "other" ? "Autre permis / Frontaliers" : "Non renseignée";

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

      const accidentExcluded = filters?.accidentCoverage === false || filters?.accident === false;
      const accidentLabel = accidentExcluded ? "Exclue (Sans accident — couvert via employeur)" : "Incluse (Avec accident)";

      const npaVal = filters?.zipCode || filters?.npa || lead.zipCode || "";
      const communeVal = filters?.commune || details?.selectedLocality || lead.commune || "";
      const zoneVal = filters?.zone ? `Région ${filters.zone}` : (details?.selectedRegionCode ? `Région ${details.selectedRegionCode}` : "");
      const npaDisplay = [npaVal, communeVal, zoneVal ? `(${zoneVal})` : ""].filter(Boolean).join(" ") || "Non renseigné";

      const fullAddress = [
        lead.street && lead.houseNumber ? `${lead.street} ${lead.houseNumber}` : lead.street || null,
        [npaVal, communeVal].filter(Boolean).join(" ") || null,
        filters?.canton ? `Canton ${filters.canton}` : null
      ].filter(Boolean).join(", ") || "Non spécifiée";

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

      // Current insurance
      const hasCurrentLabel = formatBoolFr(filters?.hasCurrentInsurer, "Oui, déjà assuré(e)", "Non (nouvelle affiliation / arrivée en Suisse)");
      const currentCaisseName = filters?.currentCaisseName || filters?.currentCaisse || lead.currentCaisse || (filters?.currentInsurerId ? `ID ${filters.currentInsurerId}` : "Non renseignée");
      const rawCurrentPrem = filters?.currentPremium ?? details?.currentPremiumInput;
      const currentPrem = rawCurrentPrem !== undefined && rawCurrentPrem !== null && Number(rawCurrentPrem) > 0 ? Number(rawCurrentPrem) : null;
      const yearsLabel =
        filters?.yearsWithCurrent === 1 ? "Moins de 2 ans" :
        filters?.yearsWithCurrent === 3 ? "2 à 5 ans" :
        filters?.yearsWithCurrent === 5 ? "Plus de 5 ans" :
        filters?.yearsWithCurrent ? `${filters.yearsWithCurrent} an(s)` : "Non renseignée";
      const termLabel =
        filters?.terminationOption === "december" ? "Pour le 1er janvier (résiliation avant fin nov.)" :
        filters?.terminationOption === "june" ? "Pour le 1er juillet (franchise 300.- / standard)" :
        filters?.terminationOption === "unknown" ? "À vérifier avec un conseiller" : "Non renseignée";

      // Supplementary (LCA)
      const suppLevelMap: Record<string, string> = {
        none: "Aucune (LAMal de base uniquement)",
        essential: "Essentielle (Ambulatoire / Prévention)",
        confort: "Confort (Médecines douces + Dentaire)",
        premium: "Premium (Complète + Privé / International)"
      };
      const suppLevelLabel = suppLevelMap[filters?.supplementaryType] || (Array.isArray(filters?.supplementaryInsurances) && filters.supplementaryInsurances.length > 0 ? filters.supplementaryInsurances.join(", ") : "Aucune (LAMal de base uniquement)");
      const hospitalMap: Record<string, string> = {
        none: "Aucune (Division commune LAMal)",
        commune: "Division commune toute la Suisse",
        "semi-private": "Division semi-privée (Chambre à 2 lits)",
        private: "Division privée (Chambre individuelle)"
      };
      const hospitalLabel = hospitalMap[filters?.hospitalDivision] || "Non précisée";
      const suppNeedsList: string[] = [];
      if (filters?.hasAlternativeMedicine) suppNeedsList.push("Médecines douces / alternatives");
      if (filters?.hasDental) suppNeedsList.push("Soins dentaires / orthodontie");
      if (filters?.hasRiskySports) suppNeedsList.push("Sports à risque / montagne");
      if (filters?.hasFrequentTravel) suppNeedsList.push("Voyages fréquents / étranger");
      if (filters?.isExpecting) suppNeedsList.push("Maternité / grossesse prévue");
      if (Array.isArray(filters?.supplementaryInsurances)) {
        for (const item of filters.supplementaryInsurances) {
          if (!suppNeedsList.includes(item)) suppNeedsList.push(item);
        }
      }
      const suppNeedsDisplay = suppNeedsList.length > 0 ? suppNeedsList.join(", ") : "Aucun besoin spécifique coché";

      // Health & Service preferences
      const servicePrefMap: Record<string, string> = {
        online: "100% digital / application mobile",
        human: "Conseiller dédié / agence locale",
        hybrid: "Hybride (digital + contact humain)"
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

      let monthlySavingsStr = details?.estimatedMonthlySavings ? `CHF ${Number(details.estimatedMonthlySavings).toFixed(2)} / mois` : "À valider avec conseiller";
      let annualSavingsStr = details?.estimatedAnnualSavings ? `CHF ${Number(details.estimatedAnnualSavings).toFixed(2)} / an` : "À valider avec conseiller";
      if (currentPrem && computedPrem && currentPrem > computedPrem) {
        monthlySavingsStr = `CHF ${(currentPrem - computedPrem).toFixed(2)} / mois`;
        annualSavingsStr = `CHF ${((currentPrem - computedPrem) * 12).toFixed(2)} / an`;
      }

      const healthPriorityRows: Array<[string, string, boolean?]> = [
        [caisse ? "🎯 Offre sélectionnée" : "Meilleure offre (#1)", `${effectiveCaisse?.name || "Simulation générale"}${effectiveCaisse?.realModelName ? ` — ${effectiveCaisse.realModelName}` : ""}`, true],
        ["Prime nette mensuelle", computedPrem ? `CHF ${computedPrem.toFixed(2)} / mois` : "À calculer", true],
        ["Nom & Prénom", `${lead.firstName} ${lead.lastName}`, true],
        ["Numéro de téléphone", lead.phone, true],
        ["Âge du client", `${ageLabel}${birthDateRaw ? ` (né(e) le ${formatDateCH(birthDateRaw)})` : ""}`, true],
        ["Adresse E-mail", lead.email, true],
        ["Canton / NPA / Franchise", `${filters?.canton || "N/A"} — ${npaDisplay} — Franchise CHF ${filters?.franchise ?? "300"}.-`]
      ];

      const personalRows: Array<[string, string, boolean?]> = [
        ["Prénom & Nom", `${lead.firstName} ${lead.lastName}`, true],
        ["Téléphone Mobile", lead.phone, true],
        ["Adresse E-mail", lead.email, true],
        ["Âge", ageLabel, true],
        ["Date de naissance", birthDateDisplay],
        ["Date saisie (JJ.MM.AAAA)", details?.typedBirthDate || formatDateCH(birthDateRaw)],
        ["Créneau de rappel", timeSlotLabel],
        ["Tranche d'âge LAMal", ageCatLabel],
        ["Genre", genderLabel],
        ["Nationalité / Permis", nationalityLabel],
        ["Taille du ménage", householdLabel],
        ["Adresse / Localisation", fullAddress],
        ["Langue / Consentement nLPD", `${langLabel} — ${details?.consentAccepted === false ? "Non confirmé" : "Accepté (nLPD)"}`]
      ];

      const situationRows: Array<[string, string, boolean?]> = [
        ["Canton de résidence", filters?.canton || "Non renseigné", true],
        ["NPA / Commune / Région", npaDisplay],
        ["Déjà assuré(e) en Suisse", hasCurrentLabel],
        ["Caisse maladie actuelle", currentCaisseName],
        ["Prime actuelle déclarée", currentPrem ? `CHF ${currentPrem.toFixed(2)} / mois` : "Non renseignée"],
        ["Prime actuelle modifiée manuellement", formatBoolFr(details?.userHasEditedCurrentPremium, "Oui (saisie utilisateur)", "Non (estimation auto)")],
        ["Ancienneté caisse actuelle", yearsLabel],
        ["Échéance de résiliation", termLabel],
        ["Franchise annuelle LAMal", `CHF ${filters?.franchise ?? "300"}.- / an`, true],
        ["Couverture Accident (SLA)", accidentLabel],
        ["Modèle(s) souhaité(s)", modelLabel],
        ["Critère de tri résultats", filters?.sortBy || "price"]
      ];

      const lcaAndPrefsRows: Array<[string, string, boolean?]> = [
        ["Niveau LCA souhaité", suppLevelLabel],
        ["Division hospitalière", hospitalLabel],
        ["Options LCA cochées", suppNeedsDisplay],
        ["Maladies chroniques", formatBoolFr(filters?.hasChronicConditions)],
        ["Traitements médicaux en cours", formatBoolFr(filters?.hasActiveTreatments)],
        ["Antécédents médicaux / hosp.", formatBoolFr(filters?.hasMedicalHistory)],
        ["Préférence de service", servicePrefMap[filters?.servicePreference] || "Non renseignée"],
        ["Importance service client", serviceImpMap[filters?.clientServiceImportance] || "Non renseignée"],
        ["Budget mensuel max.", filters?.maxMonthlyBudget ? `CHF ${Number(filters.maxMonthlyBudget)}.- / mois` : "Non spécifié"],
        ["Priorité de comparaison", prioMap[filters?.comparisonPriority] || "Non renseignée"]
      ];

      const selectedOfferRows: Array<[string, string, boolean?]> = [
        [caisse ? "Caisse sélectionnée par le client" : "Meilleure offre calculée (#1)", effectiveCaisse?.name || "Simulation comparative générale", true],
        ["Modèle de l'offre", effectiveCaisse?.realModelName || effectiveCaisse?.modelType || modelLabel],
        ["Prime nette mensuelle (après -4.75 CHF)", computedPrem ? `CHF ${computedPrem.toFixed(2)} / mois` : "Non sélectionnée", true],
        ["Prime brute OFSP", rawGrossPrem ? `CHF ${rawGrossPrem.toFixed(2)} / mois` : "N/A"],
        ["Note satisfaction client", effectiveCaisse?.rating ? `${effectiveCaisse.rating} / 6` : "N/A"],
        ["Économie mensuelle estimée", monthlySavingsStr],
        ["Économie annuelle estimée", annualSavingsStr]
      ];

      const topHealthOffersRows: Array<[string, string, boolean?]> = Array.isArray(details?.topOffers)
        ? details.topOffers.map((o: any, idx: number) => [
            `Offre #${idx + 1}`,
            `${o.name} (${o.realModelName || o.modelType || "LAMal"}) — CHF ${Number(o.computedPremium || 0).toFixed(2)} / mois net (OFSP: CHF ${Number(o.rawPremium || 0).toFixed(2)})`,
            idx === 0
          ])
        : [];

      subject = sanitizeHeader(`${isPreVerify ? "⏳ [PRÉ-VÉRIF]" : isPlanSelected ? "🎯 [PLAN CHOISI]" : isVerified ? "✅ [LEAD VÉRIFIÉ]" : "🔥 [NOUVEAU LEAD]"} Assurance Maladie (LAMal)${caisse?.name ? ` (${caisse.name})` : ""} - ${lead.firstName} ${lead.lastName} (${ageLabel} | ${lead.phone})`);

      textBody = `
=== RAPPORT COMPLET ASSURANCE MALADIE (LAMal & LCA) ===
Statut : ${leadStatusLabel}
Type d'événement : ${type || "health"}
Horodatage : ${new Date().toISOString()}

--- 0. RÉSUMÉ PRIORITAIRE (OFFRE CHOISIE, TÉLÉPHONE & ÂGE) ---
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

--- 6. RÉCAPITULATIF EXHAUSTIF DE TOUS LES CHAMPS REÇUS ---
${renderTextRows(allRawFieldRows.map(([k, v]) => [k, v]))}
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

            <div style="margin-bottom: 20px; background-color: #2F2921; color: #FFFFFF; border-radius: 12px; padding: 20px; text-align: center;">
              <span style="font-size: 11px; text-transform: uppercase; letter-spacing: 1px; color: #ECE1D4; font-weight: bold;">${caisse ? "Offre / Caisse Sélectionnée" : "Meilleure Offre Calculée (#1)"}</span>
              <div style="font-size: 22px; font-weight: 900; color: #FFFFFF; margin: 6px 0;">${escapeHtml(effectiveCaisse?.name || "Simulation générale")}</div>
              ${effectiveCaisse?.realModelName ? `<div style="font-size: 13px; color: #ECE1D4; margin-bottom: 6px;">Modèle : ${escapeHtml(effectiveCaisse.realModelName)}</div>` : ""}
              <div style="font-size: 30px; font-weight: 900; color: #D36D53; margin: 8px 0;">
                ${computedPrem ? `CHF ${computedPrem.toFixed(2)}` : "À calculer"}<span style="font-size: 14px; font-weight: normal; color: #ECE1D4;"> / mois (net -4.75 CHF)</span>
              </div>
              ${rawGrossPrem ? `<div style="font-size: 12px; color: #ECE1D4;">Prime brute OFSP : CHF ${rawGrossPrem.toFixed(2)} / mois</div>` : ""}
              ${(currentPrem && computedPrem && currentPrem > computedPrem) || details?.estimatedMonthlySavings ? `
                <div style="background-color: rgba(211, 109, 83, 0.2); border: 1px solid #D36D53; border-radius: 8px; padding: 10px; margin-top: 12px; font-size: 13px; color: #FFF;">
                  💰 <strong>Économie estimée :</strong> ${escapeHtml(monthlySavingsStr)} (${escapeHtml(annualSavingsStr)})
                </div>
              ` : ""}
            </div>

            <div style="background-color: #FFFFFF; border: 1px solid #ECE1D4; border-radius: 12px; padding: 18px;">
              <h3 style="color: #7F7366; font-size: 12px; margin-top: 0; margin-bottom: 10px; border-bottom: 1px solid #F7F1EB; padding-bottom: 6px; text-transform: uppercase; letter-spacing: 0.5px;">
                🧾 Annexe : Tous les champs bruts du formulaire (${allRawFieldRows.length} champs)
              </h3>
              <table style="width: 100%; border-collapse: collapse; font-size: 11px;">
                ${renderHtmlRows(allRawFieldRows)}
              </table>
            </div>
          </div>

          <div style="background-color: #2F2921; color: #ECE1D4; font-size: 12px; text-align: center; padding: 14px; border-top: 1px solid rgba(255,255,255,0.1);">
            © FENY SA — Le Fennec Malin 🇨🇭 | Rapport Complet Automatique
          </div>
        </div>
      `;

      userConfirmationText = `Bonjour ${lead.firstName},\n\nNous avons bien reçu votre demande d'offre comparative d'Assurance Maladie (LAMal) auprès de ${caisse?.name || "nos caisses partenaires"}.\n\n=== RÉCAPITULATIF COMPLET DE VOTRE DEMANDE ===\n${renderTextRows(healthPriorityRows.map(([k, v]) => [k, v]))}\n\n--- Vos coordonnées & Profil ---\n${renderTextRows(personalRows.map(([k, v]) => [k, v]))}\n\n--- Localisation & Situation LAMal ---\n${renderTextRows(situationRows.map(([k, v]) => [k, v]))}\n\n--- Complémentaires (LCA) & Préférences ---\n${renderTextRows(lcaAndPrefsRows.map(([k, v]) => [k, v]))}\n\n--- Offre sélectionnée ---\n${renderTextRows(selectedOfferRows.map(([k, v]) => [k, v]))}\n\nUn conseiller Feny étudie votre dossier pour optimiser votre tarif.\n\nCordialement,\nL'équipe Le Fennec Malin`;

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
              L'équipe de Fenny, Le Fennec Malin 🇨🇭
            </p>
          </div>

          <div style="background-color: #2F2921; color: #ECE1D4; font-size: 11px; text-align: center; padding: 14px;">
            © FENY SA — Comparateur neutre &amp; certifié en Suisse
          </div>
        </div>
      `;
    } else {
      // 3rd Pillar (Prévoyance)
      const empStatus = filters?.employmentStatus || lead.profession || "salaried";
      const empStatusLabel =
        empStatus === "independent" ? "Indépendant(e)" :
        empStatus === "unemployed" ? "Sans activité lucrative / En transition" : "Salarié(e)";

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
      const incomeDisplay = incomeVal ? `CHF ${Number(incomeVal).toLocaleString("fr-CH")}.- / an` : "Non renseigné";

      const savingFreq = filters?.savingFrequency === "yearly" ? "Annuelle" : "Mensuelle";
      const rawSavingAmt = details?.monthlyAmount ?? filters?.savingAmount;
      const monthlyAmt = rawSavingAmt ? Number(rawSavingAmt) : null;
      const annualAmt = details?.annualAmount ? Number(details.annualAmount) : (monthlyAmt ? monthlyAmt * 12 : null);
      const dur = details?.duration ?? filters?.investmentHorizon ?? filters?.duration;
      const durNum = dur ? Number(dur) : null;

      const productTypeMap: Record<string, string> = {
        "pure-savings": "Épargne pure (Taux garanti / Compte)",
        "equity-savings": "Épargne liée à des fonds / titres",
        "life-insurance": "Assurance-vie avec couverture de risque",
        mixed: "Solution mixte (Garantie + Fonds)"
      };
      const commitmentMap: Record<string, string> = {
        fixed: "Prime fixe (Assurance)",
        flexible: "Versements flexibles (Banque / Fintech)",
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
        none: "Aucun"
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

      const effectiveAssureur = assureur || details?.bestAssureur || null;
      const taxSavingsYr = effectiveAssureur?.taxSavingsPerYear ? Number(effectiveAssureur.taxSavingsPerYear) : null;
      const totalTaxSavings = details?.totalTaxSavingsOverTerm
        ? Number(details.totalTaxSavingsOverTerm)
        : (taxSavingsYr && durNum ? taxSavingsYr * durNum : null);

      const lifePriorityRows: Array<[string, string, boolean?]> = [
        [assureur ? "🎯 Offre / Compagnie sélectionnée" : "Meilleure compagnie (#1)", `${effectiveAssureur?.name || "Solution 3e Pilier"} (${pillarLabel})`, true],
        ["Capital projeté / Garanti", `${effectiveAssureur?.expectedSum ? `CHF ${Number(effectiveAssureur.expectedSum).toLocaleString("fr-CH")}.-` : "N/A"} / Garanti: ${effectiveAssureur?.guaranteedSum ? `CHF ${Number(effectiveAssureur.guaranteedSum).toLocaleString("fr-CH")}.-` : "N/A"}`, true],
        ["Nom & Prénom", `${lead.firstName} ${lead.lastName}`, true],
        ["Numéro de téléphone", lead.phone, true],
        ["Âge du client", `${lifeAgeLabel}${birthDateRaw ? ` (né(e) le ${formatDateCH(birthDateRaw)})` : ""}`, true],
        ["Adresse E-mail", lead.email, true],
        ["Canton / Épargne / Durée", `${filters?.canton || "N/A"} — ${monthlyAmt ? `CHF ${monthlyAmt}.-/mois` : "N/A"} sur ${durNum || "?"} ans`]
      ];

      const lifePersonalRows: Array<[string, string, boolean?]> = [
        ["Prénom & Nom", `${lead.firstName} ${lead.lastName}`, true],
        ["Téléphone Mobile", lead.phone, true],
        ["Adresse E-mail", lead.email, true],
        ["Âge", lifeAgeLabel, true],
        ["Date de naissance", birthDisplay],
        ["Date saisie (JJ.MM.AAAA)", details?.typedBirthDate || formatDateCH(birthDateRaw)],
        ["Créneau de rappel", timeSlotLabel],
        ["Genre", genderLabel],
        ["Canton de résidence", filters?.canton || "Non renseigné", true],
        ["Statut professionnel", empStatusLabel, true],
        ["Affilié(e) 2ème pilier (LPP)", formatBoolFr(filters?.hasSecondPillar)],
        ["Revenu annuel brut", incomeDisplay],
        ["Plafond légal 3a applicable", details?.maxAnnualDeduction ? `CHF ${Number(details.maxAnnualDeduction).toLocaleString("fr-CH")}.- / an` : "Selon statut"],
        ["Langue / Consentement nLPD", `${langLabel} — ${details?.consentAccepted === false ? "Non confirmé" : "Accepté (nLPD)"}`]
      ];

      const lifeProductRows: Array<[string, string, boolean?]> = [
        ["Type de prévoyance", pillarLabel, true],
        ["Profil utilisateur", filters?.profile || "Non spécifié"],
        ["Type de produit souhaité", productTypeMap[filters?.productType] || "Non spécifié"],
        ["Part en actions souhaitée", filters?.equityPart || "Non spécifiée"],
        ["Couverture décès souhaitée", formatBoolFr(filters?.deathCoverageNeeded)],
        ["Capital décès souhaité", filters?.deathCoverageNeeded && filters?.deathCoverageAmount ? `CHF ${Number(filters.deathCoverageAmount).toLocaleString("fr-CH")}.-` : "Non applicable / Non précisé"],
        ["Couverture incapacité / invalidité", filters?.disabilityCoverageNeeded === "rente" || filters?.disabilityCoverageNeeded === "monthly-pension" ? "Rente mensuelle" : filters?.disabilityCoverageNeeded === "capital" ? "Capital" : "Aucune"],
        ["Rente invalidité souhaitée", filters?.disabilityPensionAmount ? `CHF ${Number(filters.disabilityPensionAmount).toLocaleString("fr-CH")}.- / mois` : "Non spécifiée"],
        ["Libération du paiement des primes", formatBoolFr(filters?.premiumExemptionNeeded)],
        ["Personnes à charge / Famille", formatBoolFr(filters?.hasDependents)]
      ];

      const lifeSavingsRows: Array<[string, string, boolean?]> = [
        ["Épargne mensuelle", monthlyAmt ? `CHF ${monthlyAmt}.- / mois` : "N/A", true],
        ["Épargne annuelle estimée", annualAmt ? `CHF ${annualAmt}.- / an` : "N/A"],
        ["Fréquence de versement", savingFreq],
        ["Type d'engagement", commitmentMap[filters?.commitmentPreference] || "Non spécifié"],
        ["Horizon / Durée du contrat", durNum ? `${durNum} ans` : "N/A", true],
        ["Profil de risque", riskMap[filters?.riskTolerance || filters?.riskProfile] || "Non spécifié"],
        ["Réaction en cas de baisse boursière", reactionMap[filters?.reactionToDrop] || "Non spécifiée"],
        ["Préférence investissements ESG", formatBoolFr(filters?.prefersEsg, "Oui (Durable / ESG)", "Non / Indifférent")],
        ["Projet de retrait anticipé", withdrawalReasonMap[filters?.earlyWithdrawalReason] || "Aucun"],
        ["Horizon de retrait anticipé", withdrawalHorizonMap[filters?.earlyWithdrawalHorizon] || "Non applicable"]
      ];

      const lifeExistingRows: Array<[string, string, boolean?]> = [
        ["3ème pilier déjà existant", formatBoolFr(filters?.hasExistingThirdPillar)],
        ["Prestataire actuel", filters?.existingInsurer || details?.currentPillar || filters?.currentPillar || "Aucun"],
        ["Avoir déjà accumulé", filters?.existingAmount ? `CHF ${Number(filters.existingAmount).toLocaleString("fr-CH")}.-` : "CHF 0.- / Non précisé"],
        ["Démarche souhaitée", filters?.transferType === "transfer" ? "Transfert / Rachat d'un contrat existant" : filters?.transferType === "new" ? "Nouveau contrat complémentaire" : "Non précisée"],
        ["Objectif principal", priorityMap[filters?.priority || filters?.objective] || "Non précisé"],
        ["Priorité #1", priorityMap[filters?.priorityRank1] || "Non précisée"],
        ["Priorité #2", priorityMap[filters?.priorityRank2] || "Non précisée"],
        ["Onglet tri résultats", details?.offersTab || "all"]
      ];

      const lifeOfferRows: Array<[string, string, boolean?]> = [
        [assureur ? "Compagnie sélectionnée par le client" : "Meilleure offre calculée (#1)", effectiveAssureur?.name || "Simulation générale", true],
        ["Score comparateur", effectiveAssureur?.score ? `${effectiveAssureur.score} / 100` : "N/A"],
        ["Capital projeté à terme", effectiveAssureur?.expectedSum ? `CHF ${Number(effectiveAssureur.expectedSum).toLocaleString("fr-CH")}.-` : "N/A", true],
        ["Capital garanti", effectiveAssureur?.guaranteedSum ? `CHF ${Number(effectiveAssureur.guaranteedSum).toLocaleString("fr-CH")}.-` : "N/A"],
        ["Total capital investi", effectiveAssureur?.totalInvested ? `CHF ${Number(effectiveAssureur.totalInvested).toLocaleString("fr-CH")}.-` : "N/A"],
        ["Gain fiscal annuel estimé", taxSavingsYr ? `CHF ${taxSavingsYr.toLocaleString("fr-CH")}.- / an` : "N/A"],
        ["Gain fiscal total estimé", totalTaxSavings ? `CHF ${totalTaxSavings.toLocaleString("fr-CH")}.- sur ${durNum || "?"} ans` : "N/A"]
      ];

      const topLifeOffersRows: Array<[string, string, boolean?]> = Array.isArray(details?.topOffers)
        ? details.topOffers.map((o: any, idx: number) => [
            `Offre #${idx + 1}`,
            `${o.name} — Capital projeté: CHF ${Number(o.expectedSum || 0).toLocaleString("fr-CH")}.- | Garanti: CHF ${Number(o.guaranteedSum || 0).toLocaleString("fr-CH")}.- | Gain fiscal/an: CHF ${Number(o.taxSavingsPerYear || 0).toLocaleString("fr-CH")}.-`,
            idx === 0
          ])
        : [];

      subject = sanitizeHeader(`${isPreVerify ? "⏳ [PRÉ-VÉRIF]" : isPlanSelected ? "🎯 [PLAN CHOISI]" : isVerified ? "✅ [LEAD VÉRIFIÉ]" : "💎 [NOUVEAU LEAD]"} Prévoyance (3ème Pilier)${assureur?.name ? ` (${assureur.name})` : ""} - ${lead.firstName} ${lead.lastName} (${lifeAgeLabel} | ${lead.phone})`);

      textBody = `
=== RAPPORT COMPLET PRÉVOYANCE (3e PILIER) ===
Statut : ${leadStatusLabel}
Type d'événement : ${type || "life_pension"}
Horodatage : ${new Date().toISOString()}

--- 0. RÉSUMÉ PRIORITAIRE (OFFRE CHOISIE, TÉLÉPHONE & ÂGE) ---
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

--- 7. RÉCAPITULATIF EXHAUSTIF DE TOUS LES CHAMPS REÇUS ---
${renderTextRows(allRawFieldRows.map(([k, v]) => [k, v]))}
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

            <div style="margin-bottom: 20px; background-color: #2F2921; color: #FFFFFF; border-radius: 12px; padding: 20px; text-align: center;">
              <span style="font-size: 11px; text-transform: uppercase; letter-spacing: 1px; color: #ECE1D4; font-weight: bold;">${assureur ? "Compagnie Sélectionnée" : "Meilleure Compagnie Calculée (#1)"}</span>
              <div style="font-size: 22px; font-weight: 900; color: #FFFFFF; margin: 6px 0;">${escapeHtml(effectiveAssureur?.name || "Solution Optimisée 3e Pilier")}</div>
              <div style="font-size: 28px; font-weight: 900; color: #D36D53; margin: 8px 0;">
                ${effectiveAssureur?.expectedSum ? `CHF ${Number(effectiveAssureur.expectedSum).toLocaleString("fr-CH")}.-` : "À calculer"}<span style="font-size: 14px; font-weight: normal; color: #ECE1D4;"> de capital projeté</span>
              </div>
              ${effectiveAssureur?.guaranteedSum ? `<div style="font-size: 12px; color: #ECE1D4;">Capital garanti : CHF ${Number(effectiveAssureur.guaranteedSum).toLocaleString("fr-CH")}.-</div>` : ""}
              ${taxSavingsYr ? `
                <div style="background-color: rgba(19, 115, 51, 0.3); border: 1px solid #137333; border-radius: 8px; padding: 12px; margin-top: 12px; font-size: 13px; color: #E6F4EA;">
                  🍃 <strong>Économie d'impôts :</strong> CHF ${taxSavingsYr.toLocaleString("fr-CH")}.- / an
                  ${totalTaxSavings ? `(soit <strong>CHF ${totalTaxSavings.toLocaleString("fr-CH")}.-</strong> sur ${durNum} ans)` : ""}
                </div>
              ` : ""}
            </div>

            <div style="background-color: #FFFFFF; border: 1px solid #ECE1D4; border-radius: 12px; padding: 18px;">
              <h3 style="color: #7F7366; font-size: 12px; margin-top: 0; margin-bottom: 10px; border-bottom: 1px solid #F7F1EB; padding-bottom: 6px; text-transform: uppercase; letter-spacing: 0.5px;">
                🧾 Annexe : Tous les champs bruts du formulaire (${allRawFieldRows.length} champs)
              </h3>
              <table style="width: 100%; border-collapse: collapse; font-size: 11px;">
                ${renderHtmlRows(allRawFieldRows)}
              </table>
            </div>
          </div>

          <div style="background-color: #2F2921; color: #ECE1D4; font-size: 12px; text-align: center; padding: 14px; border-top: 1px solid rgba(255,255,255,0.1);">
            © FENY SA — Le Fennec Malin 🇨🇭 | Rapport Complet Automatique
          </div>
        </div>
      `;

      userConfirmationText = `Bonjour ${lead.firstName},\n\nNous avons bien reçu votre demande d'étude de Prévoyance (3ème Pilier) pour ${assureur?.name || "votre 3e pilier"}.\n\n=== RÉCAPITULATIF COMPLET DE VOTRE DEMANDE ===\n${renderTextRows(lifePriorityRows.map(([k, v]) => [k, v]))}\n\n--- Vos coordonnées & Profil ---\n${renderTextRows(lifePersonalRows.map(([k, v]) => [k, v]))}\n\n--- Produit & Couvertures Risques ---\n${renderTextRows(lifeProductRows.map(([k, v]) => [k, v]))}\n\n--- Épargne, Risque & Retrait ---\n${renderTextRows(lifeSavingsRows.map(([k, v]) => [k, v]))}\n\n--- Situation Existante & Priorités ---\n${renderTextRows(lifeExistingRows.map(([k, v]) => [k, v]))}\n\n--- Offre sélectionnée ---\n${renderTextRows(lifeOfferRows.map(([k, v]) => [k, v]))}\n\nUn conseiller spécialisé étudie vos données afin d'optimiser vos déductions fiscales.\n\nCordialement,\nL'équipe Le Fennec Malin`;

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
                <li>Votre projet d'épargne complet avec tableaux d'amortissement vous sera envoyé par e-mail au format PDF.</li>
                <li>Votre conseiller est disponible au <strong>${safePhone}</strong> (${safeTimeSlot}) pour ajuster votre plan sans engagement.</li>
              </ul>
            </div>

            <p style="font-size: 13px; color: #7F7366; margin-bottom: 6px;">
              Une question sur la fiscalité ou vos contrats ? Écrivez-nous à <a href="mailto:contact@lefennecmalin.ch" style="color: #D36D53; font-weight: bold;">contact@lefennecmalin.ch</a>.
            </p>
            <p style="font-size: 14px; color: #2F2921; font-weight: bold; margin-top: 16px; margin-bottom: 0;">
              L'équipe de Fenny, Le Fennec Malin 🇨🇭
            </p>
          </div>

          <div style="background-color: #2F2921; color: #ECE1D4; font-size: 11px; text-align: center; padding: 14px;">
            © FENY SA — Comparateur neutre de prévoyance &amp; assurances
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

    // Reuse a single SMTP transporter for all emails in this request to prevent concurrent Gmail login throttling
    const sharedSmtp = createSmtpTransporter();
    const adminResults: SendEmailResult[] = [];
    const replyToClient = lead.email && typeof lead.email === "string" && lead.email.includes("@") ? lead.email.trim() : undefined;

    try {
      // 1. Send Admin Lead Email to lefennecmalin@gmail.com (and optional LEAD_RECIPIENT_EMAIL)
      for (const addr of adminRecipients) {
        const resItem = await sendEmail({
          to: addr,
          subject,
          text: textBody,
          html: htmlBody,
          replyTo: replyToClient,
          transporter: sharedSmtp?.transporter || null,
          attachments
        });
        adminResults.push(resItem);
      }

      // 2. Send User Confirmation Email to the user AND also a copy to lefennecmalin@gmail.com (if not pre-verify step)
      if (!isPreVerify) {
        const confirmationTargets: Array<{ to: string; subject: string; bcc?: string[]; replyTo?: string }> = [];
        if (lead.email) {
          const isLeadAdmin = adminRecipients.some((addr) => addr.toLowerCase() === lead.email.toLowerCase());
          const bccAdmins = !isLeadAdmin
            ? adminRecipients.map((a) => (normalizeGmailBase(a) ? buildGmailPlusAlias(a, "copie") : a))
            : undefined;
          confirmationTargets.push({
            to: lead.email,
            subject: sanitizeHeader(`✅ Confirmation de votre demande — Le Fennec Malin`),
            bcc: bccAdmins
          });
        }
        for (const adminAddr of adminRecipients) {
          if (!lead.email || adminAddr.toLowerCase() !== lead.email.toLowerCase()) {
            confirmationTargets.push({
              to: adminAddr,
              subject: sanitizeHeader(`✅ [COPIE CONFIRMATION CLIENT] ${lead.firstName} ${lead.lastName} — Le Fennec Malin`),
              replyTo: replyToClient
            });
          }
        }

        for (const target of confirmationTargets) {
          await sendEmail({
            to: target.to,
            subject: target.subject,
            text: userConfirmationText,
            html: userConfirmationHtml,
            bcc: target.bcc,
            replyTo: target.replyTo,
            transporter: sharedSmtp?.transporter || null,
            attachments
          }).catch(err => console.error("[LeadUserConfirmation] Error:", err));
        }
      }
    } finally {
      if (sharedSmtp?.transporter) {
        try { sharedSmtp.transporter.close(); } catch {}
      }
    }

    const adminEmailResult = adminResults.find((r) => r.sent) || adminResults[0] || { sent: false, provider: "none", reason: "NO_RECIPIENT" };

    if (adminEmailResult.sent) {
      return res.json({
        success: true,
        emailSent: true,
        method: adminEmailResult.provider,
        recipients: adminRecipients
      });
    } else {
      console.log("\n=======================================================");
      console.log("⚠️ EMAIL NOT SENT (" + adminEmailResult.reason + "): " + (adminEmailResult.error || "No SMTP / Resend credentials"));
      console.log(`Recipients: ${adminRecipients.join(", ")}`);
      console.log(`Subject: ${subject}`);
      console.log(textBody);
      console.log("=======================================================\n");

      return res.json({ 
        success: true, 
        emailSent: false,
        method: "console_log",
        emailError: adminEmailResult.error || adminEmailResult.reason,
        recipients: adminRecipients,
        info: "Lead logged to server console. To receive actual emails at lefennecmalin@gmail.com, configure RESEND_API_KEY or SMTP_HOST / SMTP_USER / SMTP_PASS."
      });
    }
  } catch (error: any) {
    console.error("[SubmitLeadError]", error);
    res.status(500).json({ error: error.message || "An error occurred while saving the lead." });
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
  
  res.json({
    success: true,
    env: {
      PRIMINFO_API_KEY: priminfoApiKeyPresent,
      SWISS_API_KEY: swissApiKeyPresent,
      EMAIL_RESEND_CONFIGURED: resendConfigured,
      EMAIL_SMTP_CONFIGURED: smtpConfigured,
      SMTP_USER_MATCHES_ADMIN: smtpUserMatchesAdmin,
      LEAD_RECIPIENT_EMAIL: adminRecipient,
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