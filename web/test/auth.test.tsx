import { it, expect } from "vitest";
import { act, fireEvent } from "@testing-library/react";
import { start, ok } from "./fixture";
it.each(["注册", "登录"])("%s validates credentials before submitting", async (mode) => {
  const s = start(() => ok({ code: "unauthorized" }, 401));
  await s.findByLabelText("用户名");
  if (mode === "注册") fireEvent.click(s.getByText("注册"));
  fireEvent.click(s.getByRole("button", { name: mode }));
  expect(s.getByRole("alert").textContent).toContain("用户名");
  fireEvent.change(s.getByLabelText("用户名"), { target: { value: "tester" } });
  fireEvent.click(s.getByRole("button", { name: mode }));
  expect(s.getByRole("alert").textContent).toContain("密码");
});
it("expires while reading history", async () => {
  const s = start((p) => (p.includes("messages") ? ok({ code: "unauthorized" }, 401) : undefined));
  await s.findByLabelText("密码");
  expect(location.pathname).toBe("/");
});
it("aborts prior work and ignores a late 401 after account change", async () => {
  let finish!: (r: Response) => void;
  let signal: AbortSignal | null | undefined;
  const s = start((path, init) => {
    if (path.endsWith("/turns")) {
      signal = init?.signal;
      return new Promise<Response>((resolve) => (finish = resolve));
    }
    if (path.endsWith("/login")) return ok({ username: "next_user" });
    if (path.endsWith("/logout")) return new Response(null, { status: 204 });
  });
  fireEvent.change(await s.findByLabelText("消息"), { target: { value: "first task" } });
  fireEvent.click(s.getByLabelText("发送"));
  fireEvent.click(s.getByLabelText("退出登录"));
  fireEvent.change(await s.findByLabelText("用户名"), { target: { value: "next_user" } });
  fireEvent.change(s.getByLabelText("密码"), { target: { value: "browser-test-only" } });
  fireEvent.click(s.getByText("登录"));
  await s.findByText("next_user");
  await act(async () => finish(ok({ code: "unauthorized" }, 401)));
  expect(s.queryByText("next_user")).not.toBeNull();
  expect(signal?.aborted).toBe(true);
});
