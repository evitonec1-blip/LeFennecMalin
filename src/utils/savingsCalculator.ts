export type HealthSavingsStatus =
  | 'positive'
  | 'zero'
  | 'more_expensive'
  | 'insufficient_data'
  | 'not_applicable';

export interface HealthSavingsResult {
  status: HealthSavingsStatus;
  comparable: boolean;
  currentPremium: number | null;
  proposedPremium: number | null;
  monthlySavings: number | null;
  annualSavings: number | null;
  monthlyExtraCost: number | null;
  annualExtraCost: number | null;
  monthlyDifference: number | null; // currentPremium - proposedPremium
  annualDifference: number | null;  // monthlyDifference * 12
  currentFormatted: string;
  proposedFormatted: string;
  monthlyFormatted: string;
  annualFormatted: string;
  monthlyDisplayFr: string;
  annualDisplayFr: string;
  summaryBannerTitleFr: string;
  summaryBannerDescFr: string;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

/**
 * Formats a CHF amount in clean French-Swiss style (e.g. "1 560 CHF", "320.40 CHF").
 * Whole amounts omit ".00" for crisp readability while fractional amounts preserve 2 decimals.
 */
export function formatChf(amount: number): string {
  const rounded = round2(amount);
  const absVal = Math.abs(rounded);
  const isWhole = Math.abs(absVal - Math.round(absVal)) < 0.005;
  const raw = isWhole ? String(Math.round(absVal)) : absVal.toFixed(2);
  const [intPart, decPart] = raw.split('.');
  const withSpaces = intPart.replace(/\B(?=(\d{3})+(?!\d))/g, ' ');
  const sign = rounded < 0 ? '-' : '';
  return decPart !== undefined ? `${sign}${withSpaces}.${decPart} CHF` : `${sign}${withSpaces} CHF`;
}

/**
 * Single authoritative source for health insurance savings calculations.
 * Formula:
 *   Économie mensuelle = Prime mensuelle actuelle - Nouvelle prime mensuelle proposée
 *   Économie annuelle  = Économie mensuelle × 12
 *
 * - Never invents premiums or savings when data is missing.
 * - Never displays negative savings as positive when the proposed offer costs more (displays surcoût instead).
 * - Never compares against another offer instead of the prospect's declared current monthly premium.
 */
export function computeHealthSavings(params: {
  hasCurrentInsurer?: boolean;
  userProvidedCurrentPremium?: boolean;
  currentPremium?: number | null;
  proposedPremium?: number | null;
}): HealthSavingsResult {
  const {
    hasCurrentInsurer,
    userProvidedCurrentPremium,
    currentPremium,
    proposedPremium,
  } = params;

  const validProposed =
    typeof proposedPremium === 'number' && Number.isFinite(proposedPremium) && proposedPremium > 0
      ? round2(proposedPremium)
      : null;

  const proposedFormatted = validProposed !== null ? formatChf(validProposed) : '—';

  if (hasCurrentInsurer === false) {
    return {
      status: 'not_applicable',
      comparable: false,
      currentPremium: null,
      proposedPremium: validProposed,
      monthlySavings: null,
      annualSavings: null,
      monthlyExtraCost: null,
      annualExtraCost: null,
      monthlyDifference: null,
      annualDifference: null,
      currentFormatted: '—',
      proposedFormatted,
      monthlyFormatted: '—',
      annualFormatted: '—',
      monthlyDisplayFr: 'Non applicable (nouvelle affiliation en Suisse)',
      annualDisplayFr: 'Non applicable (nouvelle affiliation en Suisse)',
      summaryBannerTitleFr: 'Comparatif des primes officielles 2027',
      summaryBannerDescFr:
        'Nouvelle affiliation : aucune économie par rapport à une caisse actuelle n’est calculée.',
    };
  }

  const validCurrent =
    typeof currentPremium === 'number' && Number.isFinite(currentPremium) && currentPremium > 0
      ? round2(currentPremium)
      : null;

  const currentFormatted = validCurrent !== null ? formatChf(validCurrent) : '—';

  // Require an explicit, valid current monthly premium and a valid proposed monthly offer
  const hasExplicitCurrent =
    validCurrent !== null &&
    userProvidedCurrentPremium !== false;

  if (!hasExplicitCurrent || validProposed === null) {
    return {
      status: 'insufficient_data',
      comparable: false,
      currentPremium: validCurrent,
      proposedPremium: validProposed,
      monthlySavings: null,
      annualSavings: null,
      monthlyExtraCost: null,
      annualExtraCost: null,
      monthlyDifference: null,
      annualDifference: null,
      currentFormatted,
      proposedFormatted,
      monthlyFormatted: '—',
      annualFormatted: '—',
      monthlyDisplayFr: 'Non calculable (informations insuffisantes)',
      annualDisplayFr: 'Non calculable (informations insuffisantes)',
      summaryBannerTitleFr: 'Économie : Non calculable',
      summaryBannerDescFr:
        'Saisissez votre prime mensuelle actuelle exacte pour calculer vos économies mensuelles et annuelles.',
    };
  }

  const monthlyDiff = round2(validCurrent - validProposed);
  const annualDiff = round2(monthlyDiff * 12);

  if (monthlyDiff > 0) {
    const mFmt = formatChf(monthlyDiff);
    const aFmt = formatChf(annualDiff);
    return {
      status: 'positive',
      comparable: true,
      currentPremium: validCurrent,
      proposedPremium: validProposed,
      monthlySavings: monthlyDiff,
      annualSavings: annualDiff,
      monthlyExtraCost: 0,
      annualExtraCost: 0,
      monthlyDifference: monthlyDiff,
      annualDifference: annualDiff,
      currentFormatted,
      proposedFormatted,
      monthlyFormatted: mFmt,
      annualFormatted: aFmt,
      monthlyDisplayFr: `${mFmt} / mois`,
      annualDisplayFr: `${aFmt} / an`,
      summaryBannerTitleFr: `ÉCONOMIE ANNUELLE : ${aFmt}`,
      summaryBannerDescFr: `Prime actuelle : ${currentFormatted}/mois → Meilleure offre : ${proposedFormatted}/mois • Économie mensuelle : ${mFmt}`,
    };
  }

  if (monthlyDiff === 0) {
    return {
      status: 'zero',
      comparable: true,
      currentPremium: validCurrent,
      proposedPremium: validProposed,
      monthlySavings: 0,
      annualSavings: 0,
      monthlyExtraCost: 0,
      annualExtraCost: 0,
      monthlyDifference: 0,
      annualDifference: 0,
      currentFormatted,
      proposedFormatted,
      monthlyFormatted: '0 CHF',
      annualFormatted: '0 CHF',
      monthlyDisplayFr: '0 CHF / mois (tarif identique)',
      annualDisplayFr: '0 CHF / an (tarif identique)',
      summaryBannerTitleFr: 'ÉCONOMIE ANNUELLE : 0 CHF',
      summaryBannerDescFr: `Prime actuelle (${currentFormatted}/mois) identique à l'offre proposée (${proposedFormatted}/mois).`,
    };
  }

  const excessMonthly = round2(Math.abs(monthlyDiff));
  const excessAnnual = round2(excessMonthly * 12);
  const excessMFmt = formatChf(excessMonthly);
  const excessAFmt = formatChf(excessAnnual);

  return {
    status: 'more_expensive',
    comparable: true,
    currentPremium: validCurrent,
    proposedPremium: validProposed,
    monthlySavings: 0,
    annualSavings: 0,
    monthlyExtraCost: excessMonthly,
    annualExtraCost: excessAnnual,
    monthlyDifference: monthlyDiff,
    annualDifference: annualDiff,
    currentFormatted,
    proposedFormatted,
    monthlyFormatted: `+${excessMFmt}`,
    annualFormatted: `+${excessAFmt}`,
    monthlyDisplayFr: `Surcoût mensuel : +${excessMFmt} / mois`,
    annualDisplayFr: `Surcoût annuel : +${excessAFmt} / an`,
    summaryBannerTitleFr: `Surcoût annuel : +${excessAFmt} / an`,
    summaryBannerDescFr: `Prime actuelle : ${currentFormatted}/mois → Meilleure offre : ${proposedFormatted}/mois • Surcoût mensuel : +${excessMFmt}/mois (aucune économie).`,
  };
}
