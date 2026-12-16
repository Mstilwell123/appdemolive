/** A launch is paid when Stripe or Whop has a succeeded payment. Refunded and disputed rows do not count. */
export function isLaunchPaid(payments: { provider: string; status: string }[]): boolean {
  return payments.some((p) => (p.provider === "stripe" || p.provider === "whop") && p.status === "succeeded");
}
