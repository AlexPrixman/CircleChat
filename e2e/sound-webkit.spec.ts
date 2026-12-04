import { test, expect } from "@playwright/test";

test("alert sounds unlock and play from a user gesture", async ({ page }) => {
  await page.addInitScript(() => {
    const w = window as Window & { __ringPreview?: { duration: number; first: number; gap: number; second: number; pause: number } };
    const create = AudioContext.prototype.createBufferSource;
    AudioContext.prototype.createBufferSource = function () {
      const source = create.call(this);
      const start = source.start.bind(source);
      source.start = (when = 0, offset = 0, duration?: number) => {
        const buffer = source.buffer;
        if (buffer && buffer.duration > 1) {
          const samples = buffer.getChannelData(0);
          const peak = (from: number, to: number) => samples.slice(from * buffer.sampleRate, to * buffer.sampleRate)
            .reduce((max, value) => Math.max(max, Math.abs(value)), 0);
          w.__ringPreview = { duration: buffer.duration, first: peak(0.1, 0.4), gap: peak(0.52, 0.65), second: peak(0.75, 1.05), pause: peak(1.2, 3) };
        }
        if (duration === undefined) start(when, offset); else start(when, offset, duration);
      };
      return source;
    };
  });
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
  const ring = await page.evaluate(() => (window as Window & { __ringPreview?: { duration: number; first: number; gap: number; second: number; pause: number } }).__ringPreview);
  expect(ring).toBeDefined();
  expect(ring!.duration).toBeCloseTo(3, 2);
  expect(ring!.first).toBeGreaterThan(0.1);
  expect(ring!.gap).toBe(0);
  expect(ring!.second).toBeGreaterThan(0.1);
  expect(ring!.pause).toBe(0);
  await page.getByRole("button", { name: "Sounds on" }).click();
  await expect(page.getByRole("button", { name: "Test pop" })).toBeDisabled();
});
