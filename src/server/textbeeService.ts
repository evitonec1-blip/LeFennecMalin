export const DEFAULT_TEXTBEE_API_BASE_URL = "https://api.textbee.dev/api/v1";
export const DEFAULT_TEXTBEE_TIMEOUT_MS = 10000;
export const DEFAULT_SMS_TEMPLATE =
  "Le Fennec Malin : votre code de vérification est {{OTP}}. Il expire dans 5 minutes. Ne le partagez avec personne.";

export type TextbeeErrorCode =
  | "SMS_PROVIDER_NOT_CONFIGURED"
  | "SMS_TIMEOUT"
  | "SMS_DEVICE_OFFLINE"
  | "SMS_GATEWAY_UNAVAILABLE"
  | "SMS_GATEWAY_REJECTED";

export interface TextbeeSendResult {
  acceptedByGateway: boolean;
  statusCode?: number;
  gatewayMessageId?: string;
  errorCode?: TextbeeErrorCode;
  error?: string;
}

export function buildOtpSmsMessage(otp: string, template?: string): string {
  const activeTemplate = (template || process.env.TEXTBEE_SMS_TEMPLATE || DEFAULT_SMS_TEMPLATE).trim();
  if (activeTemplate.includes("{{OTP}}")) {
    return activeTemplate.replace(/\{\{OTP\}\}/g, otp);
  }
  return `${activeTemplate} ${otp}`.trim();
}

function resolveTextbeeEndpoint(): string {
  const baseUrl = (process.env.TEXTBEE_API_BASE_URL || DEFAULT_TEXTBEE_API_BASE_URL).replace(/\/+$/, "");
  const deviceId = (process.env.TEXTBEE_DEVICE_ID || "").trim();
  if (deviceId) {
    return `${baseUrl}/gateway/devices/${encodeURIComponent(deviceId)}/send-sms`;
  }
  return `${baseUrl}/gateway/send-sms`;
}

function classifyGatewayFailure(status: number, bodyText: string): {
  errorCode: TextbeeErrorCode;
  userError: string;
} {
  const lower = (bodyText || "").toLowerCase();
  if (
    lower.includes("offline") ||
    lower.includes("not connected") ||
    lower.includes("device not found") ||
    lower.includes("no active device") ||
    lower.includes("fcm") ||
    status === 503
  ) {
    return {
      errorCode: "SMS_DEVICE_OFFLINE",
      userError: "La passerelle d'envoi SMS est momentanément hors ligne. Veuillez réessayer dans quelques instants.",
    };
  }
  if (status === 429 || status >= 500) {
    return {
      errorCode: "SMS_GATEWAY_UNAVAILABLE",
      userError: "Le service SMS est temporairement surchargé ou indisponible. Veuillez réessayer dans un moment.",
    };
  }
  return {
    errorCode: "SMS_GATEWAY_REJECTED",
    userError: "Impossible d'envoyer le SMS de vérification pour le moment. Veuillez vérifier le numéro saisi et réessayer.",
  };
}

export async function sendTextbeeSms(params: {
  recipientE164: string;
  message: string;
  fetchImpl?: typeof fetch;
}): Promise<TextbeeSendResult> {
  const apiKey = (process.env.TEXTBEE_API_KEY || "").trim();
  if (!apiKey) {
    return {
      acceptedByGateway: false,
      errorCode: "SMS_PROVIDER_NOT_CONFIGURED",
      error: "Le service d'envoi SMS n'est pas configuré sur le serveur. Veuillez contacter le support.",
    };
  }

  const endpoint = resolveTextbeeEndpoint();
  const timeoutMs = Number(process.env.TEXTBEE_TIMEOUT_MS || DEFAULT_TEXTBEE_TIMEOUT_MS) || DEFAULT_TEXTBEE_TIMEOUT_MS;
  const fetchFn = params.fetchImpl || fetch;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const response = await fetchFn(endpoint, {
      method: "POST",
      headers: {
        "x-api-key": apiKey,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        recipients: [params.recipientE164],
        message: params.message,
      }),
      signal: controller.signal,
    });

    const rawText = await response.text().catch(() => "");
    let parsed: any = null;
    try {
      parsed = rawText ? JSON.parse(rawText) : null;
    } catch {
      parsed = null;
    }

    if (!response.ok) {
      const detail = String(parsed?.message || parsed?.error || rawText || "").slice(0, 240);
      const classified = classifyGatewayFailure(response.status, detail);
      // Never log OTP or full message body
      console.error(`[TextbeeSMS] HTTP ${response.status} (${classified.errorCode}) for ***${params.recipientE164.slice(-4)}`);
      return {
        acceptedByGateway: false,
        statusCode: response.status,
        errorCode: classified.errorCode,
        error: classified.userError,
      };
    }

    const gatewayMessageId =
      parsed?.data?.smsBatchId ||
      parsed?.smsBatchId ||
      parsed?.data?._id ||
      parsed?._id ||
      parsed?.id ||
      undefined;

    return {
      acceptedByGateway: true,
      statusCode: response.status,
      gatewayMessageId: gatewayMessageId ? String(gatewayMessageId) : undefined,
    };
  } catch (err: any) {
    const isTimeout = err?.name === "AbortError" || err?.name === "TimeoutError";
    console.error(
      `[TextbeeSMS] ${isTimeout ? "Timeout" : "Network error"} sending to ***${params.recipientE164.slice(-4)}: ${err?.message || "unknown"}`
    );
    return {
      acceptedByGateway: false,
      errorCode: isTimeout ? "SMS_TIMEOUT" : "SMS_GATEWAY_UNAVAILABLE",
      error: isTimeout
        ? "Le service d'envoi SMS met trop de temps à répondre. Veuillez réessayer."
        : "Le service d'envoi SMS est temporairement inaccessible. Veuillez réessayer.",
    };
  } finally {
    clearTimeout(timer);
  }
}
