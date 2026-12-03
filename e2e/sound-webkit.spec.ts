import { test, expect } from "@playwright/test";

test("alert sounds unlock and play from a user gesture", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("button", { name: "New here? Create an account" }).click();
  await page.getByLabel("Your name").fill("Sound preview");
  await page.getByLabel("Email address").fill(`sound-preview-${Date.now()}-${Math.random()}@example.test`);
  await page.getByLabel("Password", { exact: true }).fill("TestPassword123!");
  await page.getByRole("button", { name: "Create account", exact: true }).click();
  await page.getByRole("button", { name: "Profile and settings" }).click();
  await page.getByRole("button", { name: "Test pop" }).click();
  await expect(page.getByRole("status")).toContainText("Sound played");
  await page.getByRole("button", { name: "Test ringtone" }).click();
  await expect(page.getByRole("status")).toContainText("Sound played");
  await page.getByRole("button", { name: "Sounds on" }).click();
  await expect(page.getByRole("button", { name: "Test pop" })).toBeDisabled();
});
