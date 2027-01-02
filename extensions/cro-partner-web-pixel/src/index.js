import { register } from "@shopify/web-pixels-extension";
import {
  CRO_PARTNER_EVENT_NAMES,
  CRO_PARTNER_EXPOSURE_EVENT,
  normalizeShopifyEvent,
} from "./event-schema";

register(({ analytics, settings, init, customerPrivacy }) => {
  let allowed = init?.customerPrivacy?.analyticsProcessingAllowed === true;
  let consentEpoch = 0;
  const active = new Set();
  const pending = new Set();
  function stop() {
    allowed = false;
    consentEpoch++;
    for (const controller of active) controller.abort();
    for (const timer of pending) clearTimeout(timer);
    pending.clear();
  }
  try {
    Promise.resolve(customerPrivacy.subscribe("visitorConsentCollected", event => {
      if (event?.customerPrivacy?.analyticsProcessingAllowed === true) allowed = true;
      else stop();
    })).catch(stop);
  } catch { stop(); }
  const sourceId =
    typeof settings.sourceID === "string" &&
    settings.sourceID.trim()
      ? settings.sourceID.trim()
      : "cro-partner";

  const endpointURL =
    typeof settings.endpointURL === "string"
      ? settings.endpointURL.trim()
      : "";

  const shopDomain =
    typeof settings.shopDomain === "string"
      ? settings.shopDomain.trim()
      : "";

  const sendEvent = (event) => {
    if (!allowed || !event?.id) return;
    const payload = {
      ...normalizeShopifyEvent(event, { sourceId }),
      shop: shopDomain || null,
    };

    if (!endpointURL || !shopDomain) {
      console.warn(
        "[CRO Partner pixel] Transport skipped: endpointURL or shopDomain missing.",
      );
      return;
    }

    // Stable serialized event ID across bounded retries. Never log the payload.
    const body = JSON.stringify(payload);
    const epoch = consentEpoch;
    async function attempt(number) {
      if (!allowed || epoch !== consentEpoch) return;
      const controller = new AbortController();
      active.add(controller);
      const timeout = setTimeout(() => controller.abort(), 5000);
      let retryable = false;
      try {
        const response = await fetch(endpointURL, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          credentials: "omit",
          body,
          signal: controller.signal,
        });
        if (response.ok) return;
        retryable = response.status === 429 || response.status >= 500;
      } catch {
        retryable = true;
      } finally {
        clearTimeout(timeout);
        active.delete(controller);
      }
      if (!allowed || epoch !== consentEpoch) return;
      if (retryable && number < 2) {
        const timer = setTimeout(() => {
          pending.delete(timer);
          void attempt(number + 1);
        }, 500 * 2 ** number);
        pending.add(timer);
      } else {
        console.warn("[CRO Partner pixel] Event delivery failed.");
      }
    }
    void attempt(0);
  };

  CRO_PARTNER_EVENT_NAMES.forEach((eventName) => {
    analytics.subscribe(eventName, sendEvent);
  });

  analytics.subscribe(
    CRO_PARTNER_EXPOSURE_EVENT,
    sendEvent,
  );
});
