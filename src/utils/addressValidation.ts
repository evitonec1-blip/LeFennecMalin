export interface AddressCountryOption {
  code: string;
  labelFr: string;
  postalExample: string;
  postalRegex: RegExp;
  postalErrorFr: string;
}

export const ADDRESS_COUNTRIES: AddressCountryOption[] = [
  {
    code: 'CH',
    labelFr: 'Suisse',
    postalExample: '1204',
    postalRegex: /^[1-9]\d{3}$/,
    postalErrorFr: 'Le code postal suisse (NPA) doit comporter exactement 4 chiffres (1000 à 9999).',
  },
  {
    code: 'FR',
    labelFr: 'France',
    postalExample: '74100',
    postalRegex: /^\d{5}$/,
    postalErrorFr: 'Le code postal français doit comporter exactement 5 chiffres.',
  },
  {
    code: 'DE',
    labelFr: 'Allemagne',
    postalExample: '79539',
    postalRegex: /^\d{5}$/,
    postalErrorFr: 'Le code postal allemand doit comporter exactement 5 chiffres.',
  },
  {
    code: 'IT',
    labelFr: 'Italie',
    postalExample: '22100',
    postalRegex: /^\d{5}$/,
    postalErrorFr: 'Le code postal italien (CAP) doit comporter exactement 5 chiffres.',
  },
  {
    code: 'BE',
    labelFr: 'Belgique',
    postalExample: '1000',
    postalRegex: /^[1-9]\d{3}$/,
    postalErrorFr: 'Le code postal belge doit comporter exactement 4 chiffres.',
  },
  {
    code: 'AT',
    labelFr: 'Autriche',
    postalExample: '6800',
    postalRegex: /^[1-9]\d{3}$/,
    postalErrorFr: 'Le code postal autrichien doit comporter exactement 4 chiffres.',
  },
  {
    code: 'LU',
    labelFr: 'Luxembourg',
    postalExample: '1111',
    postalRegex: /^[1-9]\d{3}$/,
    postalErrorFr: 'Le code postal luxembourgeois doit comporter exactement 4 chiffres.',
  },
  {
    code: 'LI',
    labelFr: 'Liechtenstein',
    postalExample: '9490',
    postalRegex: /^94[89]\d$/,
    postalErrorFr: 'Le code postal du Liechtenstein doit comporter 4 chiffres (9485 à 9498).',
  },
];

export const ADDRESS_DISCLAIMER_FR =
  'La vérification de l’adresse confirme uniquement l’existence géographique du lieu et ne prouve pas que le prospect y réside effectivement.';

export interface StructuredAddress {
  houseNumber: string;
  street: string;
  postalCode: string;
  city: string;
  country: string;
  verified?: boolean;
  verificationSource?: 'geoadmin' | 'nominatim' | 'structure_only';
  formattedLabel?: string;
}

export interface AddressStructureValidation {
  valid: boolean;
  errors: Partial<Record<keyof StructuredAddress, string>>;
  firstError?: string;
  normalized: StructuredAddress;
}

const OBVIOUS_FAKE_TOKENS = ['test', 'asdf', 'qwerty', 'azerty', 'fake', 'none', 'null', 'undefined', 'xxx', 'inexistant', 'inexistante'];

function isSuspiciousText(value: string): boolean {
  const lower = value.trim().toLowerCase();
  if (!lower) return true;
  if (/^(.)\1{3,}$/.test(lower.replace(/\s+/g, ''))) return true;
  return OBVIOUS_FAKE_TOKENS.some((tok) => {
    const regex = new RegExp(`(^|\\s)${tok}($|\\s)`, 'i');
    return regex.test(lower);
  });
}

export function getCountryOption(countryCode?: string): AddressCountryOption {
  const code = (countryCode || 'CH').toUpperCase();
  return ADDRESS_COUNTRIES.find((c) => c.code === code) || ADDRESS_COUNTRIES[0];
}

export function getCountryNameFr(countryCode?: string): string {
  return getCountryOption(countryCode).labelFr;
}

/**
 * Validates that all 5 address components are present and well-structured
 * according to the selected country rules. Never invents missing values.
 */
export function validateAddressStructure(input?: Partial<StructuredAddress> | null): AddressStructureValidation {
  const country = (input?.country || 'CH').trim().toUpperCase();
  const countryOpt = ADDRESS_COUNTRIES.find((c) => c.code === country);
  const houseNumber = (input?.houseNumber || '').trim();
  const street = (input?.street || '').trim();
  const postalCode = (input?.postalCode || '').trim();
  const city = (input?.city || '').trim();

  const errors: Partial<Record<keyof StructuredAddress, string>> = {};

  if (!countryOpt) {
    errors.country = 'Veuillez sélectionner un pays valide.';
  }

  // 1. House number (e.g. 1, 12, 12A, 4 bis, 10-12)
  if (!houseNumber) {
    errors.houseNumber = 'Le numéro de rue est obligatoire.';
  } else if (!/^\d{1,5}([a-zA-Z]|(\s?(bis|ter|quater))|([/-]\d{1,4}[a-zA-Z]?))?$/i.test(houseNumber)) {
    errors.houseNumber = 'Numéro de rue invalide (ex: 12, 14A, 8 bis).';
  }

  // 2. Street name (must contain alphabetic characters, minimum length 3)
  if (!street) {
    errors.street = 'Le nom de rue, avenue ou chemin est obligatoire.';
  } else if (street.length < 3 || !/[a-zA-ZÀ-ÿ]{2,}/.test(street) || isSuspiciousText(street)) {
    errors.street = 'Veuillez saisir un nom de rue réel et complet.';
  }

  // 3. Postal code according to selected country
  if (!postalCode) {
    errors.postalCode = 'Le code postal est obligatoire.';
  } else if (countryOpt && !countryOpt.postalRegex.test(postalCode)) {
    errors.postalCode = countryOpt.postalErrorFr;
  }

  // 4. City / municipality
  if (!city) {
    errors.city = 'La ville ou commune est obligatoire.';
  } else if (city.length < 2 || !/[a-zA-ZÀ-ÿ]{2,}/.test(city) || isSuspiciousText(city)) {
    errors.city = 'Veuillez saisir un nom de localité / commune valide.';
  }

  const firstError =
    errors.country || errors.street || errors.houseNumber || errors.postalCode || errors.city;

  return {
    valid: Object.keys(errors).length === 0,
    errors,
    firstError,
    normalized: {
      houseNumber,
      street,
      postalCode,
      city,
      country: countryOpt ? countryOpt.code : 'CH',
      verified: input?.verified,
      verificationSource: input?.verificationSource,
      formattedLabel: input?.formattedLabel,
    },
  };
}

export function formatAddressFr(addr?: Partial<StructuredAddress> | null): string {
  if (!addr) return 'Non renseignée';
  const streetLine = [addr.street?.trim(), addr.houseNumber?.trim()].filter(Boolean).join(' ');
  const cityLine = [addr.postalCode?.trim(), addr.city?.trim()].filter(Boolean).join(' ');
  const countryLabel = addr.country ? getCountryNameFr(addr.country) : '';
  const parts = [streetLine, cityLine, countryLabel].filter(Boolean);
  return parts.length > 0 ? parts.join(', ') : 'Non renseignée';
}

export interface RealAddressVerificationResult {
  valid: boolean;
  exists: boolean;
  serviceUnavailable?: boolean;
  normalizedAddress?: StructuredAddress;
  error?: string;
}

/**
 * Calls the backend address verification endpoint (GeoAdmin CH/LI or Nominatim EU)
 * to confirm that a street, house number, postal code, and city actually exist.
 */
export async function verifyRealAddressOnServer(
  addr: StructuredAddress
): Promise<RealAddressVerificationResult> {
  if (addr.verified) {
    return { valid: true, exists: true, normalizedAddress: addr };
  }
  const structure = validateAddressStructure(addr);
  if (!structure.valid) {
    return { valid: false, exists: false, error: structure.firstError };
  }
  try {
    const res = await fetch('/api/address/validate/', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ address: structure.normalized }),
    });
    const data = await res.json();
    if (res.ok && data.valid && data.exists && data.normalizedAddress) {
      return {
        valid: true,
        exists: true,
        normalizedAddress: {
          ...data.normalizedAddress,
          verified: true,
          verificationSource: data.source || 'geoadmin',
          formattedLabel: data.formattedLabel,
        },
      };
    }
    if (data.serviceUnavailable) {
      return {
        valid: true,
        exists: false,
        serviceUnavailable: true,
        normalizedAddress: structure.normalized,
      };
    }
    return {
      valid: false,
      exists: false,
      error:
        data.error ||
        'Adresse introuvable dans le registre officiel. Veuillez vérifier le numéro, la rue, le code postal et la commune.',
    };
  } catch {
    return {
      valid: true,
      exists: false,
      serviceUnavailable: true,
      normalizedAddress: structure.normalized,
    };
  }
}

