export interface PlanDefinition {
  id: string;
  name: string;
  badge: string;
  price: number;
  durationDays: number;
  durationLabel: string;
  tagline: string;
  isPopular?: boolean;
  features: string[];
  aliases: string[];
}

export const SUBSCRIPTION_PLANS: Record<'PRO_1M' | 'PRO_3M', PlanDefinition> = {
  PRO_1M: {
    id: 'BASIC_99',
    name: 'Pro (1 Month)',
    badge: '⭐ Pro 1M',
    price: 99,
    durationDays: 30,
    durationLabel: '1 month',
    tagline: 'Full Pro suite: Autopilot, WFH Mode & Regularization',
    features: [
      'Daily Automated Check-In & Check-Out',
      '🏠 Unlimited WFH Location Pin Mode',
      '⚡ Missed Punch Auto-Regularization',
      'Saturday Remote Punching & Official Holidays Pause',
      'WhatsApp Live Punch Cards & Session Refresh',
    ],
    aliases: ['99', 'basic', 'basic_99', 'pro_99', '1m', '1 month'],
  },
  PRO_3M: {
    id: 'PRO_149',
    name: 'Pro (3 Months)',
    badge: '⭐ Pro 3M',
    price: 149,
    durationDays: 90,
    durationLabel: '3 months',
    tagline: 'Full 3-Month Access (90 Days) • Save ₹148',
    isPopular: true,
    features: [
      'All Pro features included for 90 Days',
      '🏠 Unlimited WFH Location Pin Mode',
      '⚡ Missed Punch Auto-Regularization',
      'Priority sliding token auto-refresh queue',
    ],
    aliases: ['149', 'pro', 'pro_149', '3m', '3 months', 'quarterly'],
  },
};

/**
 * Resolves any plan identifier (alias, price number, or ID) to the canonical PlanDefinition.
 * Defaults to the 3-month Pro plan if unspecified.
 */
export function resolvePlan(query?: string | number | null): PlanDefinition {
  if (!query) return SUBSCRIPTION_PLANS.PRO_3M;
  const q = String(query).trim().toLowerCase();

  for (const plan of Object.values(SUBSCRIPTION_PLANS)) {
    if (
      plan.id.toLowerCase() === q ||
      String(plan.price) === q ||
      plan.aliases.some((a) => a.toLowerCase() === q)
    ) {
      return plan;
    }
  }

  return SUBSCRIPTION_PLANS.PRO_3M;
}

export const ALL_PLANS = Object.values(SUBSCRIPTION_PLANS);

export const PAYMENT_CONFIG = {
  upiId: process.env.UPI_ID || '8840250583@slc',
  upiName: process.env.UPI_NAME || 'UPADHYAY ADITYA',
  qrPublicPath: '/slice-qr.jpg',
};

