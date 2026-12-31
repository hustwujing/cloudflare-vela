/// <reference types="@cloudflare/vitest-pool-workers/types" />
import { runInDurableObject } from "cloudflare:test";
import { env as bindings } from "cloudflare:workers";
import { expect, it } from "vitest";
import type { SandboxDO } from "../../src/durable-objects/sandbox-do";

// The one-use spike proxy has been retired. Signed proxy tests live in tests/gateway.
const health = {
  ready: true, harness: "codex", sandboxName: "primary:spike", sandboxGeneration: 1, runtimeVersion: "0.1.0", bootId: "boot",
};
function sandbox(data: unknown, running = true) {
  const calls: string[] = [];
  const container = {
    images: { codex: "codex@sha256:test" }, running,
    async interceptOutboundHttp(host: string) { calls.push("http " + host); },
    async interceptOutboundHttps(host: string) { calls.push("https " + host); },
    start(options: ContainerStartupOptions) {
      calls.push("start");
      expect(options).toMatchObject({
        enableInternet: false, image: "codex@sha256:test",
        env: {
          SANDBOX_NAME: "primary:spike", SANDBOX_GENERATION: "1",
          NODE_EXTRA_CA_CERTS: "/etc/cloudflare/certs/cloudflare-containers-ca.crt",
        },
      });
      expect(options.env).not.toHaveProperty("VELA_SPIKE_TOKEN");
      expect(options.env).not.toHaveProperty("AI_GATEWAY_TOKEN");
    },
    getTcpPort(port: number) {
      expect(port).toBe(8080);
      return { fetch: async () => Response.json(data) };
    },
  };
  const namespace = (bindings as { SANDBOX: DurableObjectNamespace<SandboxDO> }).SANDBOX;
  const stub = namespace.getByName("primary:spike");
  const probe = () => runInDurableObject(stub, (instance, ctx) => {
    Object.defineProperty(ctx, "container", { configurable: true, value: container });
    return instance.health();
  });
  return { probe, calls };
}

it("installs both AI intercepts before starting the pinned image and checks identity", async () => {
  const { probe, calls } = sandbox(health, false);
  expect(await probe()).toEqual(health);
  expect(calls).toEqual(["http ai.vela.internal", "https ai.vela.internal", "http events.vela.internal", "https events.vela.internal", "start"]);
});

it.each([{ ready: false }, { sandboxName: "primary:other" }, { sandboxGeneration: 2 },
  { runtimeVersion: "other" }, { bootId: "" }])("rejects a listening runtime with wrong identity %j", async patch => {
  const { probe, calls } = sandbox({ ...health, ...patch });
  await expect(probe()).rejects.toThrow();
  expect(calls).toEqual([]);
});
