// All events supplied to this helper must belong to the same authenticated shop.
// IDs are opaque strings. An event ID is not an order ID.
export type OrderEvidence = {
  eventName: string;
  clientId: string | null;
  orderId?: string | null;
  value: number | null;
  currency: string | null;
  occurredAt: Date;
};

type Order = { clientId: string; value: number; currency: string; occurredAt: Date };
export function inspectOrders(events: OrderEvidence[]) {
  const orders = new Map<string, Order>();
  const conflicts = new Set<string>();
  for (const event of events) {
    if (event.eventName !== "checkout_completed" || !event.orderId) continue;
    const { orderId, clientId, value, currency, occurredAt } = event;
    if (!clientId || value === null || !currency || moneyUnits(value, currency) === null) {
      conflicts.add(orderId);
      continue;
    }
    const prior = orders.get(orderId);
    if (prior && (prior.clientId !== clientId || prior.value !== value || prior.currency !== currency)) {
      conflicts.add(orderId);
    }
    if (!prior || occurredAt < prior.occurredAt) {
      orders.set(orderId, { clientId, value, currency, occurredAt });
    }
  }
  return { orders, conflicts };
}

// Convert the existing Float payload to integer minor units without silently
// accepting excess precision or unsafe integers. Exact upstream decimals
// remain a separate schema/provenance gate.
export function moneyUnits(value: number, currency: string): bigint | null {
  if (!Number.isFinite(value) || value < 0 || !/^[A-Z]{3}$/.test(currency)) return null;
  try {
    const digits = new Intl.NumberFormat("en", { style: "currency", currency })
      .resolvedOptions().maximumFractionDigits;
    if (digits === undefined) return null;
    const fixed = value.toFixed(digits);
    if (Number(fixed) !== value) return null;
    const units = BigInt(fixed.replace(".", ""));
    return units <= BigInt(Number.MAX_SAFE_INTEGER) ? units : null;
  } catch {
    return null;
  }
}
export function sumMoney(orders: OrderEvidence[]): { revenue: number; currency: string | null; mixed: boolean } {
  const currencies = new Set(orders.map(order => order.currency));
  if (currencies.size !== 1) return { revenue: 0, currency: null, mixed: currencies.size > 1 };
  const currency = orders[0].currency!;
  let total = 0n;
  for (const order of orders) {
    const units = order.value === null ? null : moneyUnits(order.value, currency);
    if (units === null) return { revenue: 0, currency: null, mixed: true };
    total += units;
  }
  if (total > BigInt(Number.MAX_SAFE_INTEGER)) return { revenue: 0, currency: null, mixed: true };
  const digits = new Intl.NumberFormat("en", {style:"currency",currency}).resolvedOptions().maximumFractionDigits;
  if (digits === undefined) return { revenue: 0, currency: null, mixed: true };
  return { revenue: Number(total) / 10 ** digits, currency, mixed: false };
}
