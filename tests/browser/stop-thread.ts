import { expect, type Page } from "@playwright/test";

// The simulated sandbox leaves open-ended tasks running until the owner stops them.
// Wait for the stop barrier before the next test uses the shared five-slot pool.
export async function stopTestThread(page: Page) {
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  await button("停止全部").click();
  await button("确认停止全部").click();
  await expect(button("重新开启")).toBeVisible({ timeout: 20000 });
}
