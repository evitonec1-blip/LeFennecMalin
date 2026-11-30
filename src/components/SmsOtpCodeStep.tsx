import React, { useEffect, useState } from 'react';
import { CheckCircle2, AlertCircle, Clock, Loader2, RefreshCw, ShieldCheck, Smartphone } from 'lucide-react';
import { OTP_UI_MESSAGES } from '../utils/verificationService';

interface SmsOtpCodeStepProps {
  phoneDisplay: string;
  codeValue: string;
  onCodeChange: (val: string) => void;
  onVerify: () => void | Promise<void>;
  onResend: () => void | Promise<void>;
  onEditDetails: () => void;
  expiresAtMs: number | null;
  resendAvailableAtMs: number | null;
  statusMessage: string | null;
  errorMessage: string | null;
  isVerifying: boolean;
  isResending: boolean;
  isVerified?: boolean;
  attemptsRemaining?: number | null;
  verifyButtonLabel?: string;
  editDetailsLabel?: string;
}

function formatCountdown(totalSeconds: number): string {
  const clamped = Math.max(0, Math.floor(totalSeconds));
  const mins = Math.floor(clamped / 60);
  const secs = clamped % 60;
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

export default function SmsOtpCodeStep({
  phoneDisplay,
  codeValue,
  onCodeChange,
  onVerify,
  onResend,
  onEditDetails,
  expiresAtMs,
  resendAvailableAtMs,
  statusMessage,
  errorMessage,
  isVerifying,
  isResending,
  isVerified = false,
  attemptsRemaining = null,
  verifyButtonLabel = 'Valider le code SMS',
  editDetailsLabel = 'Modifier mes coordonnées',
}: SmsOtpCodeStepProps) {
  const [nowMs, setNowMs] = useState<number>(() => Date.now());

  useEffect(() => {
    const timer = setInterval(() => {
      setNowMs(Date.now());
    }, 1000);
    return () => clearInterval(timer);
  }, []);

  const expirySecondsLeft = expiresAtMs ? Math.max(0, Math.ceil((expiresAtMs - nowMs) / 1000)) : 0;
  const isExpired = Boolean(expiresAtMs && expirySecondsLeft <= 0);
  const resendSecondsLeft = resendAvailableAtMs
    ? Math.max(0, Math.ceil((resendAvailableAtMs - nowMs) / 1000))
    : 0;
  const canResend = !isResending && !isVerifying && resendSecondsLeft <= 0;

  return (
    <div className="space-y-4 text-left">
      {/* Status Banner */}
      {isVerified ? (
        <div className="bg-emerald-50 border border-emerald-200 text-xs text-emerald-950 p-3.5 rounded-xl leading-relaxed flex items-start gap-2.5 shadow-2xs">
          <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0 mt-0.5" />
          <div>
            <strong className="font-bold text-emerald-950 block mb-0.5">
              {OTP_UI_MESSAGES.VERIFIED}
            </strong>
            <span className="text-[11px] text-emerald-900 font-mono">{phoneDisplay}</span>
          </div>
        </div>
      ) : (
        <div className="bg-emerald-50/90 border border-emerald-200 text-xs text-emerald-950 p-3.5 rounded-xl leading-relaxed flex items-start gap-2.5 shadow-2xs">
          <Smartphone className="w-4 h-4 text-emerald-700 shrink-0 mt-0.5" />
          <div className="flex-1">
            <strong className="font-bold text-emerald-950 block mb-0.5">
              {statusMessage || OTP_UI_MESSAGES.SENT}
            </strong>
            <span className="text-[11px] text-emerald-900">
              Code à 6 chiffres envoyé au numéro <strong className="font-mono">{phoneDisplay}</strong>.
            </span>
          </div>
        </div>
      )}

      {/* Countdown + Code Input */}
      {!isVerified && (
        <>
          <div className="space-y-1.5">
            <div className="flex items-center justify-between gap-2">
              <label className="text-[10px] font-black text-fennec-brown uppercase tracking-wider">
                Code de vérification SMS (6 chiffres) *
              </label>
              {expiresAtMs && (
                <span
                  className={`inline-flex items-center gap-1 text-[10px] font-bold px-2 py-0.5 rounded-full ${
                    isExpired
                      ? 'bg-red-50 text-red-700 border border-red-200'
                      : 'bg-fennec-cream/35 text-fennec-dark border border-fennec-cream'
                  }`}
                >
                  <Clock className="w-3 h-3" />
                  {isExpired ? 'Code expiré' : `Expire dans ${formatCountdown(expirySecondsLeft)}`}
                </span>
              )}
            </div>

            <input
              type="text"
              inputMode="numeric"
              pattern="\d*"
              autoComplete="one-time-code"
              maxLength={6}
              placeholder="Ex: 482910"
              value={codeValue}
              onChange={(e) => onCodeChange(e.target.value.replace(/\D/g, '').slice(0, 6))}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && codeValue.length === 6 && !isVerifying && !isExpired) {
                  e.preventDefault();
                  onVerify();
                }
              }}
              className="w-full text-center tracking-[0.45em] font-mono font-bold bg-white border-2 border-fennec-cream/90 rounded-xl px-3 py-3 text-base text-fennec-dark focus:outline-none focus:border-fennec-terracotta transition-colors"
            />
          </div>

          {/* Error or Expiry Banner */}
          {(errorMessage || isExpired) && (
            <div className="text-[11px] font-semibold text-red-700 bg-red-50 p-2.5 rounded-xl border border-red-200 flex items-start gap-2">
              <AlertCircle className="w-4 h-4 shrink-0 mt-0.5 text-red-600" />
              <div className="space-y-0.5">
                <p>{errorMessage || OTP_UI_MESSAGES.EXPIRED}</p>
                {typeof attemptsRemaining === 'number' && attemptsRemaining > 0 && attemptsRemaining < 5 && (
                  <p className="text-[10px] text-red-600/90 font-medium">
                    Tentatives restantes : {attemptsRemaining}
                  </p>
                )}
              </div>
            </div>
          )}

          {/* Verify Button */}
          <button
            type="button"
            disabled={isVerifying || isExpired || codeValue.replace(/\D/g, '').length !== 6}
            onClick={onVerify}
            className="w-full py-3 bg-fennec-red hover:bg-red-600 disabled:opacity-50 disabled:cursor-not-allowed text-white font-display font-bold rounded-xl text-xs uppercase tracking-wider transition-all shadow-md shadow-fennec-red/25 flex items-center justify-center gap-2 cursor-pointer"
          >
            {isVerifying ? (
              <>
                <Loader2 className="w-4 h-4 animate-spin" />
                <span>Vérification en cours...</span>
              </>
            ) : (
              <>
                <ShieldCheck className="w-4 h-4" />
                <span>{verifyButtonLabel}</span>
              </>
            )}
          </button>

          {/* Edit Phone & Resend with 60s Cooldown */}
          <div className="flex items-center justify-between pt-1 text-[11px] gap-2">
            <button
              type="button"
              onClick={onEditDetails}
              className="text-fennec-dark/65 hover:text-fennec-dark underline font-semibold cursor-pointer"
            >
              {editDetailsLabel}
            </button>

            <button
              type="button"
              disabled={!canResend}
              onClick={onResend}
              className={`inline-flex items-center gap-1 font-bold transition-colors ${
                canResend
                  ? 'text-fennec-terracotta hover:text-fennec-dark underline cursor-pointer'
                  : 'text-fennec-dark/45 cursor-not-allowed'
              }`}
            >
              {isResending ? (
                <>
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  <span>Envoi en cours...</span>
                </>
              ) : resendSecondsLeft > 0 ? (
                <>
                  <RefreshCw className="w-3.5 h-3.5" />
                  <span>Renvoyer le code ({resendSecondsLeft}s)</span>
                </>
              ) : (
                <>
                  <RefreshCw className="w-3.5 h-3.5" />
                  <span>Renvoyer le code</span>
                </>
              )}
            </button>
          </div>
        </>
      )}
    </div>
  );
}
