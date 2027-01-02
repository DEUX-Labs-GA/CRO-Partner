import prisma from "../db.server";
import { inspectOrders, sumMoney, type OrderEvidence } from "./order-integrity";

const EXPOSURE_EVENT = "cro_partner:experiment_exposure";

const OUTCOME_EVENTS = [
  "product_added_to_cart",
  "checkout_started",
  "checkout_completed",
] as const;

type OutcomeEventName = (typeof OUTCOME_EVENTS)[number];

type ExperimentResultEvent = {
  eventId: string;
  eventName: string;
  clientId: string | null;
  experimentId: string | null;
  experimentVariantId: string | null;
  occurredAt: Date;
  value: number | null;
  currency: string | null;
  orderId: string | null;
};

type VariantResult = {
  variantId: string;
  visitors: number;
  addedToCart: number;
  checkoutStarted: number;
  purchases: number;
  conversionRate: number | null;
  revenue: number;
  uniqueOrders: number;
  revenuePerVisitor: number | null;
};

export async function loadExperimentResults(
  shop: string,
  experimentId: string,
) {
  /*
   * Start with visitors who were exposed to this experiment.
   * Then load all experiment exposures for those same clients so
   * a later experiment can close this experiment's attribution window.
   */
  const targetExposures = await prisma.behaviorEvent.findMany({
    where: {
      shop,
      eventName: EXPOSURE_EVENT,
      experimentId,
      clientId: {
        not: null,
      },
    },
    select: {
      clientId: true,
    },
  });

  const clientIds = [
    ...new Set(
      targetExposures
        .map((event) => event.clientId)
        .filter((clientId): clientId is string => Boolean(clientId)),
    ),
  ];

  if (clientIds.length === 0) {
    return summarizeExperimentResults([], experimentId);
  }

  const events = await prisma.behaviorEvent.findMany({
    where: {
      shop,
      clientId: {
        in: clientIds,
      },
      OR: [
        {
          eventName: EXPOSURE_EVENT,
        },
        {
          eventName: {
            in: [...OUTCOME_EVENTS],
          },
        },
      ],
    },
    select: {
      eventId: true,
      eventName: true,
      clientId: true,
      experimentId: true,
      experimentVariantId: true,
      occurredAt: true,
      value: true,
      currency: true,
      orderId: true,
    },
    orderBy: {
      occurredAt: "asc",
    },
  });

  const orderIds = [...new Set(events.map(event => event.orderId).filter((id): id is string => Boolean(id)))];
  const orderEvidence: OrderEvidence[] = [];
  for (let i = 0; i < orderIds.length; i += 500) {
    orderEvidence.push(...await prisma.behaviorEvent.findMany({
      where: { shop, eventName: "checkout_completed", orderId: { in: orderIds.slice(i, i + 500) } },
      select: { eventName: true, clientId: true, orderId: true, value: true, currency: true, occurredAt: true },
    }));
  }
  return summarizeExperimentResults(events, experimentId, orderEvidence);
}

export function summarizeExperimentResults(
  events: ExperimentResultEvent[],
  experimentId: string,
  orderEvidence: OrderEvidence[] = [],
) {
  const { orders, conflicts } = inspectOrders([...events, ...orderEvidence]);
  const unresolved = new Set<string>();
  let missingOrderEvents = 0;
  const sortedEvents = [...events].sort(
    (a, b) => a.occurredAt.getTime() - b.occurredAt.getTime(),
  );

  /*
   * One client should have one sticky experiment assignment.
   * If conflicting variant exposures appear for the same client,
   * exclude that client rather than attributing outcomes incorrectly.
   */
  const exposureByClient = new Map<
    string,
    {
      variantId: string;
      occurredAt: Date;
    }
  >();

  const ambiguousClients = new Set<string>();

  for (const event of sortedEvents) {
    if (
      event.eventName !== EXPOSURE_EVENT ||
      event.experimentId !== experimentId ||
      !event.clientId ||
      !event.experimentVariantId
    ) {
      continue;
    }

    const existing = exposureByClient.get(event.clientId);

    if (
      existing &&
      existing.variantId !== event.experimentVariantId
    ) {
      ambiguousClients.add(event.clientId);
      continue;
    }

    if (!existing) {
      exposureByClient.set(event.clientId, {
        variantId: event.experimentVariantId,
        occurredAt: event.occurredAt,
      });
    }
  }

  for (const clientId of ambiguousClients) {
    exposureByClient.delete(clientId);
  }

  /*
   * A visitor belongs to this experiment only until they are exposed
   * to a different experiment. That later exposure closes the current
   * experiment's attribution window.
   */
  const nextExperimentExposureByClient = new Map<string, Date>();

  for (const event of sortedEvents) {
    if (
      event.eventName !== EXPOSURE_EVENT ||
      !event.clientId ||
      !event.experimentId ||
      event.experimentId === experimentId
    ) {
      continue;
    }

    const exposure = exposureByClient.get(event.clientId);

    if (!exposure || event.occurredAt <= exposure.occurredAt) {
      continue;
    }

    if (!nextExperimentExposureByClient.has(event.clientId)) {
      nextExperimentExposureByClient.set(
        event.clientId,
        event.occurredAt,
      );
    }
  }

  const outcomesByClient = new Map<
    string,
    {
      addedToCart: boolean;
      checkoutStarted: boolean;
      purchased: boolean;
      acceptedOrders: ExperimentResultEvent[];
    }
  >();

  const acceptedOrderIds = new Set<string>();

  for (const event of sortedEvents) {
    if (
      !event.clientId ||
      !isOutcomeEvent(event.eventName)
    ) {
      continue;
    }

    const exposure = exposureByClient.get(event.clientId);

    if (!exposure) {
      continue;
    }

    /*
     * Never attribute behavior that happened before the visitor
     * was actually exposed to the experiment.
     */
    if (event.occurredAt < exposure.occurredAt) {
      continue;
    }

    const nextExperimentExposure =
      nextExperimentExposureByClient.get(event.clientId);

    if (
      nextExperimentExposure &&
      event.occurredAt >= nextExperimentExposure
    ) {
      continue;
    }

    const outcome =
      outcomesByClient.get(event.clientId) ?? {
        addedToCart: false,
        checkoutStarted: false,
        purchased: false,
        acceptedOrders: [],
      };

    if (event.eventName === "product_added_to_cart") {
      outcome.addedToCart = true;
    }

    if (event.eventName === "checkout_started") {
      outcome.checkoutStarted = true;
    }

    if (event.eventName === "checkout_completed") {
      if (!event.orderId) { missingOrderEvents++; continue; }
      if (conflicts.has(event.orderId)) { unresolved.add(event.orderId); continue; }
      if (orders.get(event.orderId)?.occurredAt.getTime() !== event.occurredAt.getTime() ||
          acceptedOrderIds.has(event.orderId)) continue;
      acceptedOrderIds.add(event.orderId);
      outcome.purchased = true;
      outcome.acceptedOrders.push(event);
    }

    outcomesByClient.set(event.clientId, outcome);
  }

  const variantVisitors = new Map<string, Set<string>>();

  for (const [clientId, exposure] of exposureByClient) {
    const visitors =
      variantVisitors.get(exposure.variantId) ??
      new Set<string>();

    visitors.add(clientId);
    variantVisitors.set(exposure.variantId, visitors);
  }

  const variants: VariantResult[] = [];
  const money = sumMoney([...outcomesByClient.values()].flatMap(outcome => outcome.acceptedOrders));
  let measurementHold = unresolved.size > 0 || missingOrderEvents > 0 || money.mixed;

  for (const [variantId, visitors] of variantVisitors) {
    let addedToCart = 0;
    let checkoutStarted = 0;
    let purchases = 0;
    const variantOrders: ExperimentResultEvent[] = [];

    for (const clientId of visitors) {
      const outcome = outcomesByClient.get(clientId);

      if (!outcome) {
        continue;
      }

      if (outcome.addedToCart) {
        addedToCart += 1;
      }

      if (outcome.checkoutStarted) {
        checkoutStarted += 1;
      }

      if (outcome.purchased) {
        purchases += 1;
      }

      variantOrders.push(...outcome.acceptedOrders);
    }

    const variantMoney = sumMoney(variantOrders);
    measurementHold ||= variantMoney.mixed;
    const revenue = money.mixed ? 0 : variantMoney.revenue;
    variants.push({
      variantId,
      visitors: visitors.size,
      addedToCart,
      checkoutStarted,
      purchases,
      conversionRate: rate(purchases, visitors.size),
      revenue,
      uniqueOrders: variantOrders.length,
      revenuePerVisitor:
        visitors.size > 0 ? revenue / visitors.size : null,
    });
  }

  variants.sort((a, b) =>
    a.variantId.localeCompare(b.variantId),
  );

  return {
    experimentId,
    variants,
    currency: money.currency,
    uniqueOrders: acceptedOrderIds.size,
    unresolvedOrders: unresolved.size,
    missingOrderEvents,
    measurementHold,
    totalExposedVisitors: exposureByClient.size,
    excludedAmbiguousVisitors: ambiguousClients.size,
  };
}

function rate(numerator: number, denominator: number) {
  if (denominator <= 0) {
    return null;
  }

  return numerator / denominator;
}

function isOutcomeEvent(
  value: string,
): value is OutcomeEventName {
  return OUTCOME_EVENTS.includes(
    value as OutcomeEventName,
  );
}
