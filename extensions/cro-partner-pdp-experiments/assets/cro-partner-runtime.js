(() => {
  "use strict";

  const shopifyNamespace = window.Shopify || (window.Shopify = {});

  if (shopifyNamespace.croPartner?.initialized) {
    return;
  }

  const VISITOR_COOKIE = "cro_partner_vid";
  const ASSIGNMENT_STORAGE_PREFIX = "cro_partner_assignment:";

  const productContext = readProductContext();
  let visitorId = null;
  let revoked = false;
  const ownedKeys = new Set();
  const pendingTimers = new Set();
  let activeObserver = null;
  let renderedTreatment = null;
  function analyticsAllowed() {
    try {
      return !revoked && window.Shopify?.customerPrivacy?.analyticsProcessingAllowed?.() === true;
    } catch { return false; }
  }
  function canEnroll() {
    return Boolean(productContext?.id) && analyticsAllowed();
  }
  function schedule(callback, delay) {
    const id = window.setTimeout(() => {
      pendingTimers.delete(id);
      if (canEnroll()) callback();
    }, delay);
    pendingTimers.add(id);
    return id;
  }
  function revoke() {
    revoked = true;
    activeObserver?.disconnect();
    for (const timer of pendingTimers) window.clearTimeout(timer);
    pendingTimers.clear();
    if (renderedTreatment) {
      const { element, key, original, value } = renderedTreatment;
      if (element.dataset.croPartnerRender === key) {
        if (element.textContent === value) element.textContent = original;
        delete element.dataset.croPartnerRender;
        delete element.dataset.croPartnerOriginalText;
      }
    }
    // Remove only keys exclusively owned by CRO Partner, including older assignments.
    for (const storageName of ["localStorage", "sessionStorage"]) {
      try {
        const storage = window[storageName];
        for (let i = storage.length - 1; i >= 0; i--) {
          const key = storage.key(i);
          if (key?.startsWith(ASSIGNMENT_STORAGE_PREFIX) || key?.startsWith("cro_partner_exposure:")) storage.removeItem(key);
        }
        for (const key of ownedKeys) storage.removeItem(key);
      } catch { /* Storage may be unavailable. */ }
    }
    try { document.cookie = VISITOR_COOKIE + "=; Path=/; Max-Age=0; SameSite=Lax"; } catch {}
    runtimeContext.visitorId = null;
    runtimeContext.activeExperiment = null;
    visitorId = null;
  }

  const runtimeContext = {
    initialized: true,
    isProductPage: productContext !== null,
    product: productContext,
    visitorId,
    getAssignment,
    assignExperiment,
    activeExperiment: null,
  };

  shopifyNamespace.croPartner = runtimeContext;

  // Do not enroll on a late grant: wait for the next eligible page navigation.
  if (canEnroll()) {
    document.addEventListener("visitorConsentCollected", () => {
      if (!analyticsAllowed() && !revoked) revoke();
    });
    loadActiveExperiment();
  }

  async function loadActiveExperiment() {
    try {
      const response = await fetch(
        `/apps/cro-partner?ts=${Date.now()}`,
        {
          headers: {
            Accept: "application/json",
            "Cache-Control": "no-cache",
          },
          credentials: "same-origin",
          cache: "no-store",
        },
      );

      if (!response.ok || !canEnroll()) {
        return;
      }

      const payload = await response.json();
      if (!canEnroll()) return;
      const activeExperiment = payload?.activeExperiment;

      if (
        !activeExperiment ||
        activeExperiment.status !== "RUNNING" ||
        !activeExperiment.trackingKey ||
        !activeExperiment.productId ||
        !Array.isArray(activeExperiment.variants)
      ) {
        return;
      }

      const controlVariant =
        activeExperiment.variants.find(
          (variant) => variant.isControl,
        );

      const treatmentVariant =
        activeExperiment.variants.find(
          (variant) => !variant.isControl,
        );

      if (!controlVariant || !treatmentVariant) {
        return;
      }

      const experimentConfig = {
        id: activeExperiment.trackingKey,
        controlId: controlVariant.id,
        databaseExperimentId: activeExperiment.experimentId,
        productId: activeExperiment.productId,
        variants: [
          controlVariant.id,
          treatmentVariant.id,
        ],
        variantDatabaseIds: {
          [controlVariant.id]: controlVariant.databaseId,
          [treatmentVariant.id]: treatmentVariant.databaseId,
        },
        variantContent: {
          [treatmentVariant.id]: {
            target:
              treatmentVariant.target ??
              (treatmentVariant.titleOverride
                ? "PRODUCT_TITLE"
                : null),
            changeType:
              treatmentVariant.changeType ??
              (treatmentVariant.titleOverride
                ? "REPLACE_TEXT"
                : null),
            value:
              treatmentVariant.changeValue ??
              treatmentVariant.titleOverride,
          },
        },
      };

      runActiveExperiment(experimentConfig);
    } catch {
      /*
       * Fail closed. If CRO Partner cannot confirm that the
       * experiment is running, do not render an experiment.
       */
    }
  }

  function runActiveExperiment(experimentConfig) {
    if (!canEnroll()) {
      return;
    }

    if (
      normalizeProductId(productContext.id) !== normalizeProductId(experimentConfig.productId) ||
      !normalizeProductId(experimentConfig.productId)
    ) {
      return;
    }

    visitorId = getOrCreateVisitorId();
    if (!visitorId || !canEnroll()) return;
    runtimeContext.visitorId = visitorId;
    const assignment = assignExperiment(
      experimentConfig.id,
      experimentConfig.variants,
    );

    if (!assignment) {
      return;
    }

    const runtimeAssignment = {
      ...assignment,
      databaseExperimentId: experimentConfig.databaseExperimentId,
      databaseVariantId:
        experimentConfig.variantDatabaseIds[assignment.variantId],
    };

    runtimeContext.activeExperiment = {
      experimentId: experimentConfig.databaseExperimentId,
      trackingKey: experimentConfig.id,
      assignment: runtimeAssignment,
      rendered: false,
    };

    if (assignment.variantId === experimentConfig.controlId) {
      runtimeContext.activeExperiment.rendered = true;
      publishExposure(runtimeAssignment);
      return;
    }

    const variant =
      experimentConfig.variantContent[assignment.variantId];

    if (!variant) {
      return;
    }

    renderVariantWhenReady(runtimeAssignment, variant);
  }

  function renderVariantWhenReady(assignment, variant) {
    if (renderVariant(assignment, variant)) {
      return;
    }

    const root =
      document.querySelector("#MainContent") ||
      document.querySelector("main") ||
      document.body;

    if (!root) {
      return;
    }

    let observer = null;

    const timeoutId = schedule(() => {
      observer?.disconnect();
    }, 5000);

    observer = new MutationObserver(() => {
      if (!canEnroll()) { observer.disconnect(); return; }
      if (!renderVariant(assignment, variant)) {
        return;
      }

      observer.disconnect();
      window.clearTimeout(timeoutId);
    });

    activeObserver = observer;
    observer.observe(root, {
      childList: true,
      subtree: true,
    });
  }

  function renderVariant(assignment, variant) {
    if (!canEnroll()) return false;
    if (
      variant.changeType !== "REPLACE_TEXT" ||
      typeof variant.value !== "string" ||
      !variant.value.trim()
    ) {
      return false;
    }

    const targetElement = findTargetElement(variant.target);

    if (!targetElement) {
      return false;
    }

    const renderKey =
      `${assignment.experimentId}:${assignment.variantId}`;

    if (
      targetElement.dataset.croPartnerRender === renderKey
    ) {
      runtimeContext.activeExperiment.rendered = true;
      return true;
    }

    if (!targetElement.dataset.croPartnerOriginalText) {
      targetElement.dataset.croPartnerOriginalText =
        targetElement.textContent?.trim() ?? "";
    }

    renderedTreatment = { element: targetElement, key: renderKey, original: targetElement.textContent, value: variant.value };
    targetElement.textContent = variant.value;
    targetElement.dataset.croPartnerRender = renderKey;

    runtimeContext.activeExperiment.rendered = true;

    publishExposure(assignment);

    return true;
  }

  function findTargetElement(target) {
    if (target === "PRODUCT_TITLE") {
      return findProductTitle();
    }

    if (target === "ADD_TO_CART_BUTTON") {
      return findAddToCartTextTarget();
    }

    return null;
  }

  function publishExposure(
    assignment,
    attempt = 0,
  ) {
    if (!canEnroll()) return;
    const exposureExperimentId =
      assignment.databaseExperimentId ?? assignment.experimentId;
    const exposureVariantId =
      assignment.databaseVariantId ?? assignment.variantId;

    const exposureKey =
      `cro_partner_exposure:${exposureExperimentId}`;

    try {
      if (
        window.sessionStorage.getItem(exposureKey) ===
        exposureVariantId
      ) {
        return;
      }
    } catch {
      return;
    }

    if (
      !window.Shopify?.analytics ||
      typeof window.Shopify.analytics.publish !== "function"
    ) {
      if (attempt < 50) {
        schedule(() => {
          publishExposure(
            assignment,
            attempt + 1,
          );
        }, 100);
      }

      return;
    }

    // Set the dedup marker only after Shopify accepts publication.
    Promise.resolve(window.Shopify.analytics.publish(
      "cro_partner:experiment_exposure",
      { experimentId: exposureExperimentId, variantId: exposureVariantId },
    )).then((accepted) => {
      if (accepted === false || !canEnroll()) return;
      window.sessionStorage.setItem(exposureKey, exposureVariantId);
      ownedKeys.add(exposureKey);
    }).catch(() => { /* No false successful marker on rejection. */ });
  }

  function findProductTitle() {
    const selectors = [
      "h1.product__title",
      ".product__title h1",
      "h1.product-title",
      "[data-product-title]",
      "main h1",
    ];

    for (const selector of selectors) {
      const element = document.querySelector(selector);

      if (element) {
        return element;
      }
    }

    return null;
  }

  function findAddToCartTextTarget() {
    const selectors = [
      "[data-add-to-cart-text]",
      ".product-form__submit span",
      "button[name=\"add\"] span",
      "[data-add-to-cart] span",
      ".product-form__submit",
      "button[name=\"add\"]",
      "[data-add-to-cart]",
      "form[action*=\"/cart/add\"] button[type=\"submit\"]",
    ];

    for (const selector of selectors) {
      const element = document.querySelector(selector);

      if (element) {
        return element;
      }
    }

    return null;
  }

  function getOrCreateVisitorId() {
    if (!canEnroll()) return null;
    const existingVisitorId = readCookie(VISITOR_COOKIE);

    if (existingVisitorId) {
      return existingVisitorId;
    }

    const visitorId = createId();

    writeCookie(
      VISITOR_COOKIE,
      visitorId,
      365,
    );

    return readCookie(VISITOR_COOKIE) === visitorId ? visitorId : null;
  }

  function getAssignment(experimentId) {
    if (!canEnroll() || !experimentId) {
      return null;
    }

    const storageKey =
      `${ASSIGNMENT_STORAGE_PREFIX}${experimentId}`;

    try {
      const rawValue = window.localStorage.getItem(storageKey);

      if (!rawValue) {
        return null;
      }

      const parsedValue = JSON.parse(rawValue);

      if (
        !parsedValue ||
        parsedValue.experimentId !== experimentId ||
        typeof parsedValue.variantId !== "string"
      ) {
        return null;
      }

      return parsedValue;
    } catch {
      return null;
    }
  }

  function assignExperiment(experimentId, variantIds) {
    if (
      !canEnroll() || !visitorId || !experimentId ||
      !Array.isArray(variantIds) ||
      variantIds.length < 1
    ) {
      return null;
    }

    try {
      const probe = "cro_partner_exposure:storage-probe";
      window.sessionStorage.setItem(probe, "1");
      const usable = window.sessionStorage.getItem(probe) === "1";
      window.sessionStorage.removeItem(probe);
      if (!usable) return null;
    } catch { return null; }
    const existingAssignment = getAssignment(experimentId);

    if (
      existingAssignment && existingAssignment.visitorId === visitorId &&
      variantIds.includes(existingAssignment.variantId)
    ) {
      return existingAssignment;
    }

    const variantId =
      variantIds[randomIndex(variantIds.length)];

    const assignment = {
      experimentId,
      variantId,
      visitorId,
      assignedAt: new Date().toISOString(),
    };

    const storageKey =
      `${ASSIGNMENT_STORAGE_PREFIX}${experimentId}`;

    try {
      window.localStorage.setItem(storageKey, JSON.stringify(assignment));
      ownedKeys.add(storageKey);
      if (window.localStorage.getItem(storageKey) !== JSON.stringify(assignment)) return null;

    } catch {
      return null;
    }

    return assignment;
  }

  function randomIndex(length) {
    if (
      window.crypto &&
      typeof window.crypto.getRandomValues === "function"
    ) {
      const randomValues = new Uint32Array(1);

      window.crypto.getRandomValues(randomValues);

      return randomValues[0] % length;
    }

    return Math.floor(Math.random() * length);
  }

  function createId() {
    if (
      window.crypto &&
      typeof window.crypto.randomUUID === "function"
    ) {
      return window.crypto.randomUUID();
    }

    return [
      Date.now().toString(36),
      Math.random().toString(36).slice(2),
      Math.random().toString(36).slice(2),
    ].join("-");
  }

  function readCookie(name) {
    const prefix = `${name}=`;

    const cookie = document.cookie
      .split(";")
      .map((value) => value.trim())
      .find((value) => value.startsWith(prefix));

    return cookie
      ? decodeURIComponent(cookie.slice(prefix.length))
      : null;
  }

  function writeCookie(name, value, days) {
    const maxAge = Math.max(days, 1) * 24 * 60 * 60;

    document.cookie = [
      `${name}=${encodeURIComponent(value)}`,
      "Path=/",
      `Max-Age=${maxAge}`,
      "SameSite=Lax",
    ].join("; ");
  }

  function readProductContext() {
    const pageType = getPageType();

    if (pageType !== "product") {
      return null;
    }

    const analyticsProduct = window.ShopifyAnalytics?.meta?.product;
    const structuredProduct = readStructuredProduct();

    return {
      id: normalizeProductId(analyticsProduct?.id),
      handle:
        analyticsProduct?.handle ??
        structuredProduct?.handle ??
        null,
      url: window.location.href,
    };
  }

  function normalizeProductId(id) {
    if (typeof id === "number") {
      if (!Number.isSafeInteger(id) || id <= 0) return null;
      id = String(id);
    }
    if (typeof id !== "string") return null;
    if (/^[1-9][0-9]*$/.test(id)) return "gid://shopify/Product/" + id;
    // Match the typed ID as an opaque string; don't parse or order the suffix.
    return /^gid:\/\/shopify\/Product\/[^/?#\s]+$/.test(id) ? id : null;
  }

  function getPageType() {
    const pageTypeMeta = document.querySelector(
      'meta[property="og:type"]',
    );

    const pageType =
      pageTypeMeta?.getAttribute("content")?.toLowerCase();

    if (pageType === "product") {
      return "product";
    }

    const productPath =
      window.location.pathname.match(/^\/products\/[^/]+/);

    return productPath ? "product" : null;
  }

  function readStructuredProduct() {
    const structuredData = document.querySelector(
      'script[type="application/ld+json"]',
    );

    if (!structuredData?.textContent) {
      return null;
    }

    try {
      const parsedData = JSON.parse(structuredData.textContent);

      const product = Array.isArray(parsedData)
        ? parsedData.find(
            (entry) => entry?.["@type"] === "Product",
          )
        : parsedData?.["@type"] === "Product"
          ? parsedData
          : null;

      return product
        ? {
            id: null,
            handle: product.url
              ? product.url.split("/").pop()
              : null,
          }
        : null;
    } catch {
      return null;
    }
  }
})();
