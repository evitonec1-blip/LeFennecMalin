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
  monthlyDifference: number | null; // currentPremium - proposedPremium
  annualDifference: number | null;  // monthlyDifference * 12
  monthlyDisplayFr: string;
  annualDisplayFr: string;
  summaryBannerTitleFr: string;
  summaryBannerDescFr: string;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

/**
 * Single authoritative source for health insurance savings calculations.
 * - Never invents premiums or savings when data is missing.
 * - Never displays negative savings as positive when the proposed offer costs more.
 * - Always keeps annual = round2(monthly * 12).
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

  if (hasCurrentInsurer === false) {
    return {
      status: 'not_applicable',
      comparable: false,
      currentPremium: null,
      proposedPremium: validProposed,
      monthlySavings: null,
      annualSavings: null,
      monthlyDifference: null,
      annualDifference: null,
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

  // Require an explicit, valid current premium and a valid proposed offer
  const hasExplicitCurrent =
    hasCurrentInsurer === true &&
    validCurrent !== null &&
    (userProvidedCurrentPremium !== false);

  if (!hasExplicitCurrent || validProposed === null) {
    return {
      status: 'insufficient_data',
      comparable: false,
      currentPremium: validCurrent,
      proposedPremium: validProposed,
      monthlySavings: null,
      annualSavings: null,
      monthlyDifference: null,
      annualDifference: null,
      monthlyDisplayFr: 'Non calculable (informations insuffisantes)',
      annualDisplayFr: 'Non calculable (informations insuffisantes)',
      summaryBannerTitleFr: 'Économie : Non calculable',
      summaryBannerDescFr:
        'Saisissez votre prime mensuelle actuelle exacte pour calculer la différence réelle sur votre budget.',
    };
  }

  const monthlyDiff = round2(validCurrent - validProposed);
  const annualDiff = round2(monthlyDiff * 12);

  if (monthlyDiff > 0) {
    return {
      status: 'positive',
      comparable: true,
      currentPremium: validCurrent,
      proposedPremium: validProposed,
      monthlySavings: monthlyDiff,
      annualSavings: annualDiff,
      monthlyDifference: monthlyDiff,
      annualDifference: annualDiff,
      monthlyDisplayFr: `CHF ${monthlyDiff.toFixed(2)} / mois`,
      annualDisplayFr: `CHF ${annualDiff.toFixed(2)} / an`,
      summaryBannerTitleFr: `Économie estimée : CHF ${monthlyDiff.toFixed(2)} / mois (CHF ${annualDiff.toFixed(2)} / an)`,
      summaryBannerDescFr: `Calculée sur la différence réelle entre votre prime actuelle (CHF ${validCurrent.toFixed(2)}) et l'offre la moins chère (CHF ${validProposed.toFixed(2)}).`,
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
      monthlyDifference: 0,
      annualDifference: 0,
      monthlyDisplayFr: 'CHF 0.00 / mois (tarif identique)',
      annualDisplayFr: 'CHF 0.00 / an (tarif identique)',
      summaryBannerTitleFr: 'Aucune économie (CHF 0.00 / an)',
      summaryBannerDescFr: `Votre prime actuelle (CHF ${validCurrent.toFixed(2)} / mois) correspond exactement à cette offre.`,
    };
  }

  const excessMonthly = round2(Math.abs(monthlyDiff));
  const excessAnnual = round2(excessMonthly * 12);

  return {
    status: 'more_expensive',
    comparable: true,
    currentPremium: validCurrent,
    proposedPremium: validProposed,
    monthlySavings: 0,
    annualSavings: 0,
    monthlyDifference: monthlyDiff,
    annualDifference: annualDiff,
    monthlyDisplayFr: `Aucune économie (offre plus chère de CHF ${excessMonthly.toFixed(2)} / mois)`,
    annualDisplayFr: `Aucune économie (+CHF ${excessAnnual.toFixed(2)} / an par rapport à la prime actuelle)`,
    summaryBannerTitleFr: 'Aucune économie sur cette base tarifaire',
    summaryBannerDescFr: `Cette offre est plus chère de CHF ${excessMonthly.toFixed(2)} / mois (+CHF ${excessAnnual.toFixed(2)} / an) que votre prime actuelle (CHF ${validCurrent.toFixed(2)}).`,
  };
}
