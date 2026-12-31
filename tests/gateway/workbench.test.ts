import { expect, it } from "vitest";
import { publicGet } from "../../src/services/workbench";

it("accepts only bounded allowlisted GETs, with neither ambient headers nor redirects", async () => {
  let calls = 0;
  const get = (url: string, response: Response) =>
    publicGet(url, new AbortController().signal, async (target, init) => {
      calls++;
      expect(target).toBe(url);
      expect(init).toMatchObject({ method: "GET", redirect: "manual" });
      expect(new Headers(init?.headers).get("authorization")).toBe(null);
      expect(new Headers(init?.headers).get("cookie")).toBe(null);
      return response;
    });
  for (const bad of [
    "https://127.0.0.1:8080/",
    "https://registry.npmjs.org@169.254.169.254/",
    "https://ai.vela.internal/",
    "https://nodejs.org.evil/",
    "http://nodejs.org/",
  ])
    await expect(get(bad, new Response("unsafe"))).rejects.toThrow();
  expect(calls).toBe(0);
  const url = "https://nodejs.org/api/fs.html";
  await expect(
    get(url, new Response(null, { status: 302, headers: { location: "http://localhost" } })),
  ).rejects.toThrow();
  await expect(get(url, new Response(new Uint8Array(4194305)))).rejects.toThrow();
  const ok = await get(url, new Response("body", { headers: { "set-cookie": "internal" } }));
  expect(ok.headers.has("set-cookie")).toBe(false);
  expect(await ok.text()).toBe("body");
});
