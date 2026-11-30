import React, { useState, useEffect, useRef } from 'react';
import { MapPin, Phone, CheckCircle2, AlertCircle, Loader2, Search } from 'lucide-react';
import {
  PHONE_PREFIX_OPTIONS,
  PHONE_VALIDATION_DISCLAIMER_FR,
  normalizePhoneInput,
  validateInternationalPhone,
} from '../utils/phoneValidation';
import {
  ADDRESS_COUNTRIES,
  ADDRESS_DISCLAIMER_FR,
  StructuredAddress,
  getCountryOption,
  validateAddressStructure,
} from '../utils/addressValidation';

export interface AddressSuggestion {
  label: string;
  street: string;
  houseNumber: string;
  postalCode: string;
  city: string;
  country: string;
  source: 'geoadmin' | 'nominatim';
}

interface StructuredContactFieldsProps {
  phone: string;
  phoneDialCode: string;
  onPhoneChange: (e164OrRaw: string, dialCode: string) => void;
  address: StructuredAddress;
  onAddressChange: (updated: StructuredAddress) => void;
  verifiedPhoneE164?: string | null;
  compact?: boolean;
  showDisclaimer?: boolean;
}

export default function StructuredContactFields({
  phone,
  phoneDialCode,
  onPhoneChange,
  address,
  onAddressChange,
  verifiedPhoneE164 = null,
  compact = false,
  showDisclaimer = true,
}: StructuredContactFieldsProps) {
  const [phoneInput, setPhoneInput] = useState<string>(phone || '');
  const [suggestions, setSuggestions] = useState<AddressSuggestion[]>([]);
  const [isSearchingAddr, setIsSearchingAddr] = useState<boolean>(false);
  const [isVerifyingAddr, setIsVerifyingAddr] = useState<boolean>(false);
  const [addrVerifyFeedback, setAddrVerifyFeedback] = useState<{
    status: 'idle' | 'verified' | 'not_found' | 'unavailable';
    message?: string;
  }>(() =>
    address.verified
      ? { status: 'verified', message: address.formattedLabel || 'Adresse vérifiée dans le registre officiel.' }
      : { status: 'idle' }
  );
  const [showSuggestions, setShowSuggestions] = useState<boolean>(false);
  const searchTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const wrapperRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    setPhoneInput(phone || '');
  }, [phone]);

  useEffect(() => {
    const handleClickOutside = (e: MouseEvent) => {
      if (wrapperRef.current && !wrapperRef.current.contains(e.target as Node)) {
        setShowSuggestions(false);
      }
    };
    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, []);

  const currentPhoneCheck = phoneInput.trim()
    ? validateInternationalPhone(phoneInput, phoneDialCode)
    : null;

  const countryOpt = getCountryOption(address.country);
  const structureCheck = validateAddressStructure(address);
  const hasAnyAddressInput = Boolean(
    address.street || address.houseNumber || address.postalCode || address.city
  );

  const handlePhoneTextChange = (rawVal: string) => {
    setPhoneInput(rawVal);
    // If user types full "+33..." or "+41...", detect prefix automatically
    const matchedPrefix = PHONE_PREFIX_OPTIONS.find((opt) =>
      rawVal.trim().startsWith(opt.dialCode)
    );
    const nextDial = matchedPrefix ? matchedPrefix.dialCode : phoneDialCode;
    const normalized = normalizePhoneInput(rawVal, nextDial);
    const check = validateInternationalPhone(normalized);
    onPhoneChange(check.valid && check.e164 ? check.e164 : normalized || rawVal, nextDial);
  };

  const handleDialCodeSelect = (newDialCode: string) => {
    const normalized = normalizePhoneInput(phoneInput.replace(/^\+\d+/, ''), newDialCode);
    const check = validateInternationalPhone(normalized);
    onPhoneChange(check.valid && check.e164 ? check.e164 : normalized, newDialCode);
  };

  const triggerAddressSearch = (nextAddr: StructuredAddress) => {
    if (searchTimerRef.current) clearTimeout(searchTimerRef.current);
    const query = [nextAddr.street, nextAddr.houseNumber, nextAddr.postalCode, nextAddr.city]
      .filter(Boolean)
      .join(' ')
      .trim();
    if (nextAddr.street.trim().length < 3) {
      setSuggestions([]);
      return;
    }

    searchTimerRef.current = setTimeout(async () => {
      setIsSearchingAddr(true);
      try {
        const params = new URLSearchParams({
          q: query,
          country: nextAddr.country || 'CH',
        });
        const res = await fetch(`/api/address/search/?${params.toString()}`);
        if (res.ok) {
          const data = await res.json();
          setSuggestions(Array.isArray(data.suggestions) ? data.suggestions : []);
          setShowSuggestions((data.suggestions || []).length > 0);
        }
      } catch {
        setSuggestions([]);
      } finally {
        setIsSearchingAddr(false);
      }
    }, 350);
  };

  const updateAddrField = <K extends keyof StructuredAddress>(key: K, val: StructuredAddress[K]) => {
    const updated: StructuredAddress = {
      ...address,
      [key]: val,
      verified: false,
      verificationSource: undefined,
      formattedLabel: undefined,
    };
    setAddrVerifyFeedback({ status: 'idle' });
    onAddressChange(updated);
    if (key === 'street' || key === 'houseNumber' || key === 'postalCode') {
      triggerAddressSearch(updated);
    }
  };

  const handleSelectSuggestion = (s: AddressSuggestion) => {
    const updated: StructuredAddress = {
      street: s.street || address.street,
      houseNumber: s.houseNumber || address.houseNumber,
      postalCode: s.postalCode || address.postalCode,
      city: s.city || address.city,
      country: s.country || address.country,
      verified: true,
      verificationSource: s.source,
      formattedLabel: s.label,
    };
    setSuggestions([]);
    setShowSuggestions(false);
    setAddrVerifyFeedback({
      status: 'verified',
      message: `Adresse reconnue : ${s.label}`,
    });
    onAddressChange(updated);
  };

  const handleVerifyAddressClick = async () => {
    if (!structureCheck.valid) {
      setAddrVerifyFeedback({
        status: 'not_found',
        message: structureCheck.firstError || 'Veuillez compléter tous les champs d’adresse.',
      });
      return;
    }
    setIsVerifyingAddr(true);
    try {
      const res = await fetch('/api/address/validate/', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ address }),
      });
      const data = await res.json();
      if (res.ok && data.valid && data.exists) {
        const verifiedAddr: StructuredAddress = {
          ...(data.normalizedAddress || address),
          verified: true,
          verificationSource: data.source || 'geoadmin',
          formattedLabel: data.formattedLabel,
        };
        onAddressChange(verifiedAddr);
        setAddrVerifyFeedback({
          status: 'verified',
          message: `Adresse existante confirmée : ${data.formattedLabel || ''}`.trim(),
        });
      } else if (data.serviceUnavailable) {
        setAddrVerifyFeedback({
          status: 'unavailable',
          message: 'Service d’annuaire temporairement indisponible. Format vérifié.',
        });
      } else {
        onAddressChange({ ...address, verified: false });
        setAddrVerifyFeedback({
          status: 'not_found',
          message:
            data.error ||
            'Adresse introuvable. Veuillez vérifier le numéro, la rue, le code postal et la commune.',
        });
      }
    } catch {
      setAddrVerifyFeedback({
        status: 'unavailable',
        message: 'Vérification en ligne momentanément indisponible.',
      });
    } finally {
      setIsVerifyingAddr(false);
    }
  };

  return (
    <div ref={wrapperRef} className={compact ? 'space-y-3 text-left' : 'space-y-4 text-left'}>
      {/* TELEPHONE INTERNATIONAL (E.164) */}
      <div className="space-y-1.5">
        <div className="flex items-center justify-between gap-2">
          <label className="text-[10px] font-black text-fennec-brown uppercase tracking-wider flex items-center gap-1.5">
            <Phone className="w-3 h-3 text-fennec-terracotta" />
            <span>Téléphone (format international obligatoire) *</span>
          </label>
          {verifiedPhoneE164 &&
            currentPhoneCheck?.valid &&
            currentPhoneCheck.e164 === verifiedPhoneE164 && (
              <span className="inline-flex items-center gap-1 text-[10px] font-bold text-emerald-700 bg-emerald-50 border border-emerald-200 px-2 py-0.5 rounded-full">
                <CheckCircle2 className="w-3 h-3 shrink-0" />
                Vérifié par SMS
              </span>
            )}
        </div>
        <div className="flex gap-2">
          <select
            aria-label="Indicatif pays"
            value={phoneDialCode}
            onChange={(e) => handleDialCodeSelect(e.target.value)}
            className="w-36 shrink-0 bg-white border border-fennec-cream/80 rounded-xl px-2.5 py-2 text-xs font-bold text-fennec-dark focus:outline-none focus:ring-1 focus:ring-fennec-terracotta"
          >
            {PHONE_PREFIX_OPTIONS.map((opt) => (
              <option key={opt.dialCode} value={opt.dialCode}>
                {opt.labelFr}
              </option>
            ))}
          </select>
          <input
            type="tel"
            required
            placeholder={`Ex: ${PHONE_PREFIX_OPTIONS.find((p) => p.dialCode === phoneDialCode)?.dialCode || '+41'} ${PHONE_PREFIX_OPTIONS.find((p) => p.dialCode === phoneDialCode)?.example || '79 123 45 67'}`}
            value={phoneInput}
            onChange={(e) => handlePhoneTextChange(e.target.value)}
            className="flex-1 bg-white border border-fennec-cream/80 rounded-xl px-3 py-2 text-xs font-mono font-semibold text-fennec-dark focus:outline-none focus:ring-1 focus:ring-fennec-terracotta"
          />
        </div>
        {currentPhoneCheck && (
          <div className="flex items-start gap-1.5 text-[10px] pt-0.5">
            {currentPhoneCheck.valid ? (
              <span className="text-emerald-700 font-bold flex items-center gap-1">
                <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
                Format valide ({currentPhoneCheck.countryNameFr}) : {currentPhoneCheck.international} — enregistré en {currentPhoneCheck.e164}
              </span>
            ) : (
              <span className="text-red-600 font-semibold flex items-center gap-1">
                <AlertCircle className="w-3.5 h-3.5 shrink-0" />
                {currentPhoneCheck.error}
              </span>
            )}
          </div>
        )}
        {showDisclaimer && (
          <p className="text-[9px] text-fennec-dark/55 leading-snug">
            {PHONE_VALIDATION_DISCLAIMER_FR}
          </p>
        )}
      </div>

      {/* ADRESSE POSTALE COMPLÈTE */}
      <div className="p-3.5 rounded-2xl border border-fennec-cream/80 bg-fennec-cream/10 space-y-3">
        <div className="flex items-center justify-between gap-2">
          <span className="text-[10px] font-black text-fennec-brown uppercase tracking-wider flex items-center gap-1.5">
            <MapPin className="w-3.5 h-3.5 text-fennec-terracotta" />
            <span>Adresse complète de domicile *</span>
          </span>
          <button
            type="button"
            disabled={isVerifyingAddr}
            onClick={handleVerifyAddressClick}
            className="text-[10px] font-bold text-fennec-terracotta hover:text-fennec-dark flex items-center gap-1 cursor-pointer disabled:opacity-50"
          >
            {isVerifyingAddr ? (
              <Loader2 className="w-3 h-3 animate-spin" />
            ) : (
              <Search className="w-3 h-3" />
            )}
            <span>Vérifier l’adresse</span>
          </button>
        </div>

        {/* Country + Postal Code */}
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
          <div className="space-y-1">
            <label className="text-[9px] font-bold text-fennec-brown uppercase block">Pays *</label>
            <select
              value={address.country || 'CH'}
              onChange={(e) => updateAddrField('country', e.target.value)}
              className="w-full bg-white border border-fennec-cream/80 rounded-xl px-2.5 py-2 text-xs font-semibold text-fennec-dark focus:outline-none focus:ring-1 focus:ring-fennec-terracotta"
            >
              {ADDRESS_COUNTRIES.map((c) => (
                <option key={c.code} value={c.code}>
                  {c.labelFr} ({c.code})
                </option>
              ))}
            </select>
          </div>
          <div className="space-y-1">
            <label className="text-[9px] font-bold text-fennec-brown uppercase block">
              Code postal / NPA *
            </label>
            <input
              type="text"
              required
              placeholder={`Ex: ${countryOpt.postalExample}`}
              value={address.postalCode || ''}
              onChange={(e) => updateAddrField('postalCode', e.target.value)}
              className="w-full bg-white border border-fennec-cream/80 rounded-xl px-3 py-2 text-xs font-mono font-bold text-fennec-dark focus:outline-none focus:ring-1 focus:ring-fennec-terracotta"
            />
          </div>
        </div>

        {/* Street + House Number */}
        <div className="relative grid grid-cols-1 sm:grid-cols-3 gap-2.5">
          <div className="sm:col-span-2 space-y-1">
            <label className="text-[9px] font-bold text-fennec-brown uppercase flex items-center justify-between">
              <span>Rue / Avenue / Chemin *</span>
              {isSearchingAddr && <Loader2 className="w-3 h-3 animate-spin text-fennec-terracotta" />}
            </label>
            <input
              type="text"
              required
              placeholder="Ex: Rue du Rhône"
              value={address.street || ''}
              onChange={(e) => updateAddrField('street', e.target.value)}
              onFocus={() => suggestions.length > 0 && setShowSuggestions(true)}
              className="w-full bg-white border border-fennec-cream/80 rounded-xl px-3 py-2 text-xs font-medium text-fennec-dark focus:outline-none focus:ring-1 focus:ring-fennec-terracotta"
            />
          </div>
          <div className="space-y-1">
            <label className="text-[9px] font-bold text-fennec-brown uppercase block">N° de rue *</label>
            <input
              type="text"
              required
              placeholder="Ex: 42"
              value={address.houseNumber || ''}
              onChange={(e) => updateAddrField('houseNumber', e.target.value)}
              className="w-full bg-white border border-fennec-cream/80 rounded-xl px-3 py-2 text-xs font-mono font-bold text-fennec-dark focus:outline-none focus:ring-1 focus:ring-fennec-terracotta"
            />
          </div>

          {/* Autocomplete dropdown */}
          {showSuggestions && suggestions.length > 0 && (
            <div className="absolute left-0 right-0 top-full mt-1 z-50 bg-white border border-fennec-cream rounded-xl shadow-lg max-h-44 overflow-y-auto divide-y divide-fennec-cream/30">
              {suggestions.map((s, idx) => (
                <button
                  key={`${s.label}-${idx}`}
                  type="button"
                  onClick={() => handleSelectSuggestion(s)}
                  className="w-full text-left px-3 py-2 text-xs hover:bg-fennec-cream/25 flex items-center justify-between gap-2 cursor-pointer"
                >
                  <span className="font-medium text-fennec-dark truncate">{s.label}</span>
                  <span className="text-[9px] font-bold uppercase text-fennec-terracotta shrink-0">
                    {s.source === 'geoadmin' ? 'Officiel CH' : 'Vérifié'}
                  </span>
                </button>
              ))}
            </div>
          )}
        </div>

        {/* City / Municipality */}
        <div className="space-y-1">
          <label className="text-[9px] font-bold text-fennec-brown uppercase block">
            Ville / Commune *
          </label>
          <input
            type="text"
            required
            placeholder="Ex: Genève"
            value={address.city || ''}
            onChange={(e) => updateAddrField('city', e.target.value)}
            className="w-full bg-white border border-fennec-cream/80 rounded-xl px-3 py-2 text-xs font-medium text-fennec-dark focus:outline-none focus:ring-1 focus:ring-fennec-terracotta"
          />
        </div>

        {/* Address validation status */}
        {hasAnyAddressInput && !structureCheck.valid && structureCheck.firstError && (
          <p className="text-[10px] font-semibold text-red-600 flex items-center gap-1">
            <AlertCircle className="w-3.5 h-3.5 shrink-0" />
            <span>{structureCheck.firstError}</span>
          </p>
        )}

        {addrVerifyFeedback.status === 'verified' && (
          <p className="text-[10px] font-bold text-emerald-700 flex items-center gap-1">
            <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
            <span>{addrVerifyFeedback.message}</span>
          </p>
        )}
        {addrVerifyFeedback.status === 'not_found' && (
          <p className="text-[10px] font-semibold text-red-600 flex items-center gap-1">
            <AlertCircle className="w-3.5 h-3.5 shrink-0" />
            <span>{addrVerifyFeedback.message}</span>
          </p>
        )}
        {addrVerifyFeedback.status === 'unavailable' && (
          <p className="text-[10px] font-medium text-amber-700 flex items-center gap-1">
            <AlertCircle className="w-3.5 h-3.5 shrink-0" />
            <span>{addrVerifyFeedback.message}</span>
          </p>
        )}

        {showDisclaimer && (
          <p className="text-[9px] text-fennec-dark/55 leading-snug">
            {ADDRESS_DISCLAIMER_FR}
          </p>
        )}
      </div>
    </div>
  );
}
