/// <reference types="vite/client" />
import { expect, test } from "vitest";
import { executionLimits } from "../../src/config";
import { handleRequest } from "../../src/api/router";
import { env } from "cloudflare:workers";
import config from "../../cloudflare.config.ts?raw";
import sandbox from "../../src/durable-objects/sandbox-do.ts?raw";
import { aiHost } from "../../src/services/outbound-ai";
import { eventsHost } from "../../src/services/outbound-events";

test("release configuration", () => {
  for (const declaration of [
    "VELA_OPERATOR_TOKEN: bindings.secret()", "VELA_CAPABILITY_KEY: bindings.secret()",
    "DB: bindings.d1(", "FILES: bindings.r2(", 'dockerfile: "./container/Dockerfile"',
    "headSamplingRate:", "previewUrls: false",
  ]) expect(config).toContain(declaration);
  expect(config).not.toMatch(/fake|pending_migration/i);
  expect(sandbox).toContain("enableInternet: false");
  expect(sandbox).toMatch(/for \(const \[host, service\] of \[\s*\[aiHost, ai\],\s*\[eventsHost, events\],?\s*\] as const\)/);
  expect([aiHost, eventsHost]).toEqual(["ai.vela.internal","events.vela.internal"]);
  expect(executionLimits).toMatchObject({dailyGlobalMicroUsd:50_000_000,dailyUserMicroUsd:5_000_000});
});

test("staging website and API require the access cookie", async () => {
  const origin = "https://example.com";
  const code = "a".repeat(48);
  const staging = {...env as unknown as import("../../src/auth/session").Env, VELA_ENV:"staging", VELA_ACCESS_CODE:code};
  const req = (path:string, init?:RequestInit) => handleRequest(new Request(origin+path,init), staging);
  expect((await req("/api/config")).status).toBe(403);
  const path = "/threads/abc-123";
  const page = await req(path);
  expect(page.status).toBe(200);
  expect(await page.text()).toContain("/internal/unlock?thread=abc-123");
  expect((await req("/")).headers.get("content-type")).toContain("text/html");
  const submit = (value:string) => req("/internal/unlock",{method:"POST",headers:{origin},body:"code="+value});
  expect((await submit("wrong")).status).toBe(403);
  const result = await submit(code);
  expect(result.status).toBe(303);
  const next = (suffix:string) => req("/internal/unlock?thread="+suffix,
    {method:"POST",headers:{origin},body:"code="+code});
  expect((await next("abc-123")).headers.get("location")).toBe(path);
  expect((await next("//example.org")).headers.get("location")).toBe("/");
  const cookie = result.headers.get("set-cookie")!;
  expect(cookie).toContain("HttpOnly");
  expect(cookie).not.toContain(code);
  const assets = { ...staging, ASSETS: { fetch: async () => new Response("SPA") } as unknown as Fetcher };
  const refreshed = await handleRequest(new Request(origin+path,{headers:{cookie:cookie.split(";")[0]}}),assets);
  expect(await refreshed.text()).toBe("SPA");
  expect((await req("/api/config",{headers:{cookie:cookie.split(";")[0]}})).status).toBe(200);
});
