import { parsePhoneNumberFromString, CountryCode } from 'libphonenumber-js/max';

export interface PhonePrefixOption {
  dialCode: string;
  countryCode: CountryCode;
  labelFr: string;
  example: string;
}

export const PHONE_PREFIX_OPTIONS: PhonePrefixOption[] = [
  { dialCode: '+41', countryCode: 'CH', labelFr: 'Suisse (+41)', example: '79 123 45 67' },
  { dialCode: '+33', countryCode: 'FR', labelFr: 'France (+33)', example: '6 12 34 56 78' },
  { dialCode: '+216', countryCode: 'TN', labelFr: 'Tunisie (+216)', example: '20 123 456' },
  { dialCode: '+32', countryCode: 'BE', labelFr: 'Belgique (+32)', example: '470 12 34 56' },
  { dialCode: '+49', countryCode: 'DE', labelFr: 'Allemagne (+49)', example: '151 23456789' },
  { dialCode: '+39', countryCode: 'IT', labelFr: 'Italie (+39)', example: '347 123 4567' },
  { dialCode: '+43', countryCode: 'AT', labelFr: 'Autriche (+43)', example: '664 1234567' },
  { dialCode: '+352', countryCode: 'LU', labelFr: 'Luxembourg (+352)', example: '621 123 456' },
  { dialCode: '+423', countryCode: 'LI', labelFr: 'Liechtenstein (+423)', example: '660 1234' },
  { dialCode: '+351', countryCode: 'PT', labelFr: 'Portugal (+351)', example: '912 345 678' },
  { dialCode: '+34', countryCode: 'ES', labelFr: 'Espagne (+34)', example: '612 34 56 78' },
  { dialCode: '+44', countryCode: 'GB', labelFr: 'Royaume-Uni (+44)', example: '7700 900123' },
  { dialCode: '+212', countryCode: 'MA', labelFr: 'Maroc (+212)', example: '6 12 34 56 78' },
  { dialCode: '+213', countryCode: 'DZ', labelFr: 'Algérie (+213)', example: '551 23 45 67' },
  { dialCode: '+31', countryCode: 'NL', labelFr: 'Pays-Bas (+31)', example: '6 12345678' },
  { dialCode: '+1', countryCode: 'US', labelFr: 'USA / Canada (+1)', example: '514 555 0199' },
];

export const PHONE_COUNTRIES_FR: Record<string, string> = {
  CH: 'Suisse',
  FR: 'France',
  TN: 'Tunisie',
  BE: 'Belgique',
  DE: 'Allemagne',
  IT: 'Italie',
  AT: 'Autriche',
  LU: 'Luxembourg',
  LI: 'Liechtenstein',
  PT: 'Portugal',
  ES: 'Espagne',
  GB: 'Royaume-Uni',
  MA: 'Maroc',
  DZ: 'Algérie',
  NL: 'Pays-Bas',
  US: 'États-Unis',
  CA: 'Canada',
};

export const PHONE_VALIDATION_DISCLAIMER_FR =
  'La validation du format confirme le respect des règles de numérotation du pays, mais ne prouve pas que le numéro est actif ni qu’il appartient au prospect.';

export interface PhoneValidationResult {
  valid: boolean;
  e164?: string;
  international?: string;
  nationalNumber?: string;
  countryCode?: string;
  countryNameFr?: string;
  callingCode?: string;
  error?: string;
  disclaimer: string;
}

/**
 * Strips extra spacing/punctuation and normalizes leading "00" to "+".
 */
export function normalizePhoneInput(raw: string, selectedDialCode?: string): string {
  const trimmed = (raw || '').trim();
  if (!trimmed) return '';

  // Remove common visual separators while keeping '+' and digits
  const compact = trimmed.replace(/[\s().-]/g, '');

  if (compact.startsWith('+')) {
    return '+' + compact.slice(1).replace(/\D/g, '');
  }
  if (compact.startsWith('00')) {
    return '+' + compact.slice(2).replace(/\D/g, '');
  }

  // If the caller explicitly provided a selectedDialCode (e.g. from UI prefix selector),
  // combine prefix + national number cleanly (stripping a single trunk '0' when appropriate except Italy fixed lines).
  if (selectedDialCode && selectedDialCode.startsWith('+')) {
    const digitsOnly = compact.replace(/\D/g, '');
    if (!digitsOnly) return '';
    const dialDigits = selectedDialCode.replace(/\D/g, '');
    // Avoid duplicating dialCode if user typed e.g. 4179...
    if (digitsOnly.startsWith(dialDigits) && digitsOnly.length > dialDigits.length + 5) {
      return '+' + digitsOnly;
    }
    const cleanNational = dialDigits === '39' ? digitsOnly : digitsOnly.replace(/^0+/, '');
    return `${selectedDialCode}${cleanNational}`;
  }

  return compact;
}

function looksObviouslyDummyNational(nationalDigits: string): boolean {
  if (!nationalDigits || nationalDigits.length < 6) return true;
  // Reject numbers consisting of a single repeated digit (e.g. 000000000, 999999999)
  if (/^(\d)\1+$/.test(nationalDigits)) return true;
  // Reject 7+ identical trailing/consecutive digits (e.g. 790000000)
  if (/(\d)\1{6,}/.test(nationalDigits)) return true;
  return false;
}

/**
 * Validates a phone number using libphonenumber-js country numbering rules.
 * Requires an explicit international dialing code unless selectedDialCode is passed from the UI selector.
 */
export function validateInternationalPhone(
  rawPhone: string,
  selectedDialCode?: string
): PhoneValidationResult {
  const normalized = normalizePhoneInput(rawPhone, selectedDialCode);

  if (!normalized) {
    return {
      valid: false,
      error: 'Le numéro de téléphone est obligatoire (avec indicatif international, ex: +41 79 123 45 67).',
      disclaimer: PHONE_VALIDATION_DISCLAIMER_FR,
    };
  }

  if (!normalized.startsWith('+')) {
    return {
      valid: false,
      error: 'Indicatif international requis (+41, +33, +32, etc.). Exemple : +41 79 123 45 67.',
      disclaimer: PHONE_VALIDATION_DISCLAIMER_FR,
    };
  }

  const parsed = parsePhoneNumberFromString(normalized);
  if (!parsed || !parsed.isValid()) {
    return {
      valid: false,
      error: 'Numéro de téléphone invalide ou incomplet pour l’indicatif du pays sélectionné.',
      disclaimer: PHONE_VALIDATION_DISCLAIMER_FR,
    };
  }

  const nationalDigits = String(parsed.nationalNumber || '');
  if (looksObviouslyDummyNational(nationalDigits)) {
    return {
      valid: false,
      error: 'Veuillez saisir un numéro de téléphone réel conforme au format national du pays.',
      disclaimer: PHONE_VALIDATION_DISCLAIMER_FR,
    };
  }

  const countryCode = parsed.country ? String(parsed.country) : undefined;
  const countryNameFr = countryCode ? (PHONE_COUNTRIES_FR[countryCode] || countryCode) : 'International';

  return {
    valid: true,
    e164: parsed.number,
    international: parsed.formatInternational(),
    nationalNumber: parsed.nationalNumber,
    countryCode,
    countryNameFr,
    callingCode: `+${parsed.countryCallingCode}`,
    disclaimer: PHONE_VALIDATION_DISCLAIMER_FR,
  };
}
