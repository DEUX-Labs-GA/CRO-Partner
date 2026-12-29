import "@shopify/shopify-app-react-router/adapters/node";
import {
  ApiVersion,
  AppDistribution,
  boundary,
  shopifyApp,
} from "@shopify/shopify-app-react-router/server";
import { createHmac } from "node:crypto";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

// These values are synthetic. The test does not use the network, a database,
// an installed Shopify app, or the application's actual credentials.
const testSecret = "synthetic-test-key-not-a-credential";
const loadSession = vi.fn(async () => undefined);
const sessionStorage = {
  loadSession,
  storeSession: vi.fn(async () => true),
  deleteSession: vi.fn(async () => true),
  deleteSessions: vi.fn(async () => true),
  findSessionsByShop: vi.fn(async () => []),
};
const app = shopifyApp({
  apiKey: "synthetic-api-key",
  apiSecretKey: testSecret,
  apiVersion: ApiVersion.July26,
  appUrl: "https://example.invalid",
  scopes: ["read_products"],
  authPathPrefix: "/auth",
  sessionStorage,
  distribution: AppDistribution.AppStore,
  future: { expiringOfflineAccessTokens: true },
});

function proxyRequest(validSignature: boolean) {
  const params = new URLSearchParams({
    shop: "example.myshopify.com",
    logged_in_customer_id: "",
    path_prefix: "/apps/cro-partner",
    timestamp: String(Math.floor(Date.now() / 1000)),
  });
  const signedQuery = [...params.entries()]
    .map(([key, value]) => `${key}=${value}`)
    .sort()
    .join("");
  params.set(
    "signature",
    validSignature
      ? createHmac("sha256", testSecret).update(signedQuery).digest("hex")
      : "0".repeat(64),
  );
  return new Request(
    `https://example.invalid/api/experiment-runtime?${params}`,
  );
}

describe("Shopify SDK security compatibility", () => {
  beforeEach(() => {
    loadSession.mockClear();
  });

  it("rejects an invalid proxy signature before session lookup", async () => {
    await expect(
      app.authenticate.public.appProxy(proxyRequest(false)),
    ).rejects.toMatchObject({ status: 400 });
    expect(loadSession).not.toHaveBeenCalled();
  });

  it("accepts a correctly signed proxy request without inventing a session", async () => {
    const context = await app.authenticate.public.appProxy(proxyRequest(true));
    expect(context.session).toBeUndefined();
    expect(loadSession).toHaveBeenCalled();
  });

  it("renders markup from an ordinary error response as escaped text", () => {
    class ErrorResponse {
      status = 400;
      statusText = "Bad Request";
      data = "<b>synthetic</b>";
    }
    const html = renderToStaticMarkup(boundary.error(new ErrorResponse()));
    expect(html).toContain("&lt;b&gt;synthetic&lt;/b&gt;");
    expect(html).not.toContain("<b>synthetic</b>");
  });
});
