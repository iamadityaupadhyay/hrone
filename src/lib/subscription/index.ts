import { EmployeeProfile, EmployeeSubscription, SubscriptionPlan, SubscriptionStatus } from '@/lib/types/employee';
import { ALL_PLANS, PAYMENT_CONFIG, resolvePlan, SUBSCRIPTION_PLANS } from '@/lib/config/plans';

export { ALL_PLANS, PAYMENT_CONFIG, resolvePlan, SUBSCRIPTION_PLANS } from '@/lib/config/plans';

export interface SubscriptionEvaluation {
  status: SubscriptionStatus;
  plan: SubscriptionPlan;
  isValid: boolean;
  isPro: boolean;
  daysRemaining: number;
  formattedExpiry: string;
  isComped: boolean;
}

export const PLAN_PRICES: Record<string, number> = {
  BASIC_99: SUBSCRIPTION_PLANS.PRO_1M.price,
  PRO_149: SUBSCRIPTION_PLANS.PRO_3M.price,
};

// Global enforcement state (default: FALSE = DEACTIVATED / Free access for all)
let isEnforcedGlobal = false;

export function isSubscriptionEnforced(): boolean {
  return isEnforcedGlobal;
}

export function setSubscriptionEnforcedState(val: boolean) {
  isEnforcedGlobal = val;
}

/**
 * Resolves current subscription status with expiry checks and Super Admin VIP pass.
 * If global enforcement is OFF, grants full Pro access to everyone with zero restrictions.
 */
export function resolveSubscription(emp: EmployeeProfile, enforced?: boolean): SubscriptionEvaluation {
  const isEnforced = typeof enforced === 'boolean' ? enforced : isEnforcedGlobal;

  // When monetization is DEACTIVATED, all users enjoy full Pro features without restrictions
  if (!isEnforced) {
    return {
      status: 'LIFETIME_FREE',
      plan: 'PRO_149',
      isValid: true,
      isPro: true,
      daysRemaining: 9999,
      formattedExpiry: 'Unlimited (Free Mode)',
      isComped: true,
    };
  }

  // Super Admins or manually comped accounts get permanent Lifetime Free access to all Pro features
  if (emp.isSuperAdmin || emp.subscription?.isComped) {
    return {
      status: 'LIFETIME_FREE',
      plan: 'PRO_149',
      isValid: true,
      isPro: true,
      daysRemaining: 9999,
      formattedExpiry: 'Lifetime Pass',
      isComped: true,
    };
  }

  const sub = emp.subscription;

  // If no subscription record exists yet, grant a 7-day default Free Trial on Pro tier
  if (!sub || !sub.validUntil) {
    const trialDays = 7;
    const expiry = new Date(Date.now() + trialDays * 24 * 60 * 60 * 1000);
    return {
      status: 'TRIAL',
      plan: 'PRO_149',
      isValid: true,
      isPro: true,
      daysRemaining: trialDays,
      formattedExpiry: expiry.toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' }),
      isComped: false,
    };
  }

  const expiryDate = new Date(sub.validUntil);
  const now = new Date();
  const diffMs = expiryDate.getTime() - now.getTime();
  const daysRemaining = Math.max(0, Math.ceil(diffMs / (1000 * 60 * 60 * 24)));
  const isExpired = diffMs <= 0;

  const currentStatus: SubscriptionStatus = isExpired ? 'EXPIRED' : (sub.status === 'TRIAL' ? 'TRIAL' : 'ACTIVE');
  const plan: SubscriptionPlan = sub.plan || 'BASIC_99';
  // Both plans (₹99 1-month and ₹149 3-months) are full Pro tiers
  const isPro = !isExpired;

  return {
    status: currentStatus,
    plan,
    isValid: !isExpired,
    isPro,
    daysRemaining,
    formattedExpiry: expiryDate.toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' }),
    isComped: false,
  };
}

export function canUseAutopilot(emp: EmployeeProfile): boolean {
  return resolveSubscription(emp).isValid;
}

export function canUseWfh(emp: EmployeeProfile): boolean {
  const sub = resolveSubscription(emp);
  return sub.isValid && sub.isPro;
}

export function canUseRegularize(emp: EmployeeProfile): boolean {
  const sub = resolveSubscription(emp);
  return sub.isValid && sub.isPro;
}

/**
 * Builds the standard payment & Slice QR caption block used across sub/pay and QR broadcasts.
 */
export function formatPaymentSection(emp?: EmployeeProfile | null, upiId: string = PAYMENT_CONFIG.upiId): string {
  const baseUrl = (process.env.APP_URL || process.env.NEXT_PUBLIC_APP_URL || 'https://hrone-mod.vercel.app').replace(/\/$/, '');
  const payLink = emp ? `${baseUrl}/pay?emp=${emp.employeeId}` : `${baseUrl}/pay`;
  const plansList = ALL_PLANS.map(
    (p) => `• *${p.badge} — ₹${p.price} (${p.durationLabel}):* ${p.tagline}`
  ).join('\n');

  return (
    `💎 *Plans & Payment Options:*\n` +
    `${plansList}\n\n` +
    `📲 *How to Pay Easily:*\n` +
    `1️⃣ Save/Scan the *Slice QR Code* attached above in GPay / PhonePe / Paytm / Slice\n` +
    `2️⃣ Or pay via UPI ID: *${upiId}* (${PAYMENT_CONFIG.upiName})\n` +
    `3️⃣ Submit UTR on Checkout Link:\n${payLink}\n\n` +
    `_Or simply reply here with your 12-digit UTR / Ref No after paying!_`
  );
}

/**
 * Returns formatted WhatsApp message displaying user's current subscription card
 */
export function formatSubscriptionMessage(
  emp: EmployeeProfile,
  upiId: string = PAYMENT_CONFIG.upiId,
  enforced?: boolean
): string {
  const isEnforced = typeof enforced === 'boolean' ? enforced : isEnforcedGlobal;
  const paymentBlock = formatPaymentSection(emp, upiId);

  if (!isEnforced) {
    return (
      `💳 *HROne Pro Plans & Payment Card*\n` +
      `━━━━━━━━━━━━━━━━━━━━\n` +
      `👤 *Employee:* ${emp.name} (ID: ${emp.employeeId})\n` +
      `📊 *Current Access:* 🟢 *Free Mode Active*\n\n` +
      `${paymentBlock}`
    );
  }

  const sub = resolveSubscription(emp, true);

  const statusBadge =
    sub.status === 'LIFETIME_FREE'
      ? '👑 *VIP Lifetime Free*'
      : sub.status === 'TRIAL'
      ? `⏳ *Free Trial* (${sub.daysRemaining} days left)`
      : sub.status === 'ACTIVE'
      ? `🟢 *Active* (${sub.daysRemaining} days left)`
      : '🔴 *Expired*';

  const planDef = resolvePlan(sub.plan);
  const planBadge = `⭐ *${planDef.name} (₹${planDef.price} / ${planDef.durationLabel})*`;

  const featuresText =
    `• ✅ Auto Check-In & Check-Out\n` +
    `• ✅ Saturday Remote Punching\n` +
    `• ✅ Official Holiday Pause\n` +
    `• ✅ WhatsApp Live Punch Cards\n` +
    `• 🏠 *Unlimited WFH GPS Pin Mode*\n` +
    `• ⚡ *Attendance Auto-Regularization*`;

  return (
    `💳 *Attendance Subscription Status*\n` +
    `━━━━━━━━━━━━━━━━━━━━\n` +
    `👤 *Employee:* ${emp.name} (ID: ${emp.employeeId})\n` +
    `📦 *Current Tier:* ${planBadge}\n` +
    `📊 *Status:* ${statusBadge}\n` +
    `📅 *Valid Until:* ${sub.formattedExpiry}\n\n` +
    `✨ *Included Pro Features:*\n` +
    `${featuresText}\n\n` +
    `━━━━━━━━━━━━━━━━━━━━\n` +
    `${paymentBlock}`
  );
}

