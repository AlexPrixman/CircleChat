import { test, expect, type BrowserContext, type Page } from "@playwright/test";

async function instrumentAudio(context: BrowserContext) {
  await context.addInitScript(() => {
    const w = window as Window & { __soundEvents: { action: string; loop: boolean; samples: number }[] };
    w.__soundEvents = [];
    const create = AudioContext.prototype.createBufferSource;
    AudioContext.prototype.createBufferSource = function () {
      const source = create.call(this);
      const start = source.start.bind(source);
      const stop = source.stop.bind(source);
      source.start = (when = 0, offset = 0, duration?: number) => {
        w.__soundEvents.push({ action: "start", loop: source.loop, samples: source.buffer?.length || 0 });
        if (duration === undefined) start(when, offset); else start(when, offset, duration);
      };
      source.stop = (when = 0) => {
        w.__soundEvents.push({ action: "stop", loop: source.loop, samples: source.buffer?.length || 0 });
        stop(when);
      };
      return source;
    };
  });
}
async function soundCount(page: Page, action: string, loop: boolean) {
  return page.evaluate(({ action, loop }) =>
    (window as Window & { __soundEvents: { action: string; loop: boolean; samples: number }[] }).__soundEvents
      .filter((event) => event.action === action && event.loop === loop && event.samples > 1).length, { action, loop });
}
async function register(page: Page, name: string) {
  await page.goto("/");
  await page.getByRole("button", { name: "New here? Create an account" }).click();
  await page.getByLabel("Your name").fill(name);
  await page.getByLabel("Email address").fill(`sound-${Date.now()}-${Math.random().toString(16).slice(2)}@example.test`);
  await page.getByLabel("Password", { exact: true }).fill("TestPassword123!");
  await page.getByRole("button", { name: "Create account", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Messages." })).toBeVisible();
}

test("incoming messages pop once, video calls ring and connect, and media stops on leave", async ({ page, browser }, info) => {
  test.setTimeout(90000);
  await instrumentAudio(page.context());
  const otherContext = await browser.newContext(info.project.use);
  await instrumentAudio(otherContext);
  const other = await otherContext.newPage();
  const caller = `Sound caller ${info.project.name} ${Date.now()}`;
  const recipient = `Sound recipient ${info.project.name} ${Date.now()}`;
  try {
    await register(page, caller);
    await register(other, recipient);
    await page.getByRole("button", { name: "New conversation" }).click();
    await page.getByLabel("Find people").fill(recipient);
    await page.locator("label.person").filter({ hasText: recipient }).getByRole("checkbox").check();
    await page.getByRole("button", { name: "Start chatting" }).click();
    await expect(page.getByRole("heading", { name: recipient, exact: true })).toBeVisible();

    const bearer = (await (await page.request.get("/api/auth/token")).json()).token as string;
    const headers = { Authorization: `Bearer ${bearer}` };
    const conversations = await (await page.request.get("/api/conversations", { headers })).json();
    const chat = conversations.find((c: { members: { name: string }[] }) => c.members.some((m) => m.name === recipient));
    const body = { clientId: crypto.randomUUID(), text: "A notification pop" };
    const popBefore = await soundCount(other, "start", false);
    const ownBefore = await soundCount(page, "start", false);
    expect((await page.request.post(`/api/conversations/${chat.id}/messages`, { headers, data: body })).status()).toBe(201);
    await expect.poll(() => soundCount(other, "start", false)).toBe(popBefore + 1);
    expect((await page.request.post(`/api/conversations/${chat.id}/messages`, { headers, data: body })).status()).toBe(201);
    await page.waitForTimeout(300);
    expect(await soundCount(other, "start", false)).toBe(popBefore + 1);
    expect(await soundCount(page, "start", false)).toBe(ownBefore);

    await page.getByRole("button", { name: "Start video call" }).click();
    await expect(other.getByRole("region", { name: "Video call" })).toContainText("Incoming video call");
    await expect.poll(() => soundCount(page, "start", true)).toBe(1);
    await expect.poll(() => soundCount(other, "start", true)).toBe(1);
    await other.getByRole("button", { name: "Join call" }).click();
    await expect.poll(() => soundCount(other, "stop", true)).toBe(1);
    await expect.poll(() => soundCount(page, "stop", true)).toBe(1);
    await expect(page.getByRole("region", { name: "Video call" })).toContainText("2 in call");
    await expect(page.getByLabel("Your camera preview")).toBeVisible();
    await expect(other.getByLabel("Your camera preview")).toBeVisible();
    await expect(page.getByLabel(`${recipient} video`)).toBeVisible();
    await expect(page.getByLabel(`${recipient} video`)).toBeInViewport();
    await expect(other.getByLabel(`${caller} video`)).toBeVisible();
    await expect.poll(() => other.getByLabel(`${caller} video`).evaluate((el: HTMLVideoElement) =>
      el.srcObject instanceof MediaStream && el.srcObject.getVideoTracks().some((track) => track.readyState === "live"))).toBe(true);
    for (const [participant, name] of [[page, recipient], [other, caller]] as const) {
      await expect.poll(() => participant.getByLabel(`${name} video`).evaluate((el: HTMLVideoElement) =>
        !el.paused && el.videoWidth > 0), { timeout: 20000 }).toBe(true);
    }
    await page.screenshot({ path: info.outputPath("video-call.png") });
    await other.getByRole("button", { name: "Turn camera off" }).click();
    await expect(other.getByRole("button", { name: "Turn camera on" })).toBeVisible();
    expect(await other.getByLabel("Your camera preview").evaluate((el: HTMLVideoElement) =>
      (el.srcObject as MediaStream).getVideoTracks()[0].enabled)).toBe(false);
    await other.getByRole("button", { name: "Turn camera on" }).click();
    expect(await other.getByLabel("Your camera preview").evaluate((el: HTMLVideoElement) =>
      (el.srcObject as MediaStream).getVideoTracks()[0].enabled)).toBe(true);
    await other.getByRole("button", { name: "Mute", exact: true }).click();
    await expect(other.getByRole("button", { name: "Unmute" })).toBeVisible();
    await other.getByLabel("Your camera preview").evaluate((el: HTMLVideoElement) => {
      (window as Window & { __localTracks: MediaStreamTrack[] }).__localTracks = (el.srcObject as MediaStream).getTracks();
    });
    await other.getByRole("button", { name: "Leave call" }).click();
    await expect(other.getByRole("region", { name: "Video call" })).toHaveCount(0);
    expect(await other.evaluate(() => (window as Window & { __localTracks: MediaStreamTrack[] }).__localTracks.every((track) => track.readyState === "ended"))).toBe(true);
    await expect(page.getByRole("region", { name: "Video call" })).toHaveCount(0);
  } finally { await otherContext.close(); }
});

test("alert mute persists, and enabling it during a voice invite rings until declined", async ({ page, browser }, info) => {
  test.setTimeout(90000);
  await instrumentAudio(page.context());
  const context = await browser.newContext(info.project.use);
  await instrumentAudio(context);
  const other = await context.newPage();
  const caller = `Mute caller ${info.project.name} ${Date.now()}`;
  const recipient = `Mute recipient ${info.project.name} ${Date.now()}`;
  try {
    await register(page, caller);
    await register(other, recipient);
    await other.getByRole("button", { name: "Profile and settings" }).click();
    await other.getByRole("button", { name: "Sounds on" }).click();
    await expect(other.getByRole("button", { name: "Test pop" })).toBeDisabled();
    await other.getByRole("button", { name: "Close dialog" }).click();
    await other.reload();
    await other.getByRole("button", { name: "Profile and settings" }).click();
    await expect(other.getByRole("button", { name: "Sounds off" })).toBeVisible();
    await other.getByRole("button", { name: "Close dialog" }).click();
    await page.getByRole("button", { name: "New conversation" }).click();
    await page.getByLabel("Find people").fill(recipient);
    await page.locator("label.person").filter({ hasText: recipient }).getByRole("checkbox").check();
    await page.getByRole("button", { name: "Start chatting" }).click();
    await page.getByRole("textbox", { name: "Message" }).fill("Muted notification");
    await page.getByRole("button", { name: "Send message" }).click();
    await expect(other.getByRole("button").filter({ hasText: caller }).first()).toBeVisible();
    expect(await soundCount(other, "start", false)).toBe(0);
    await page.getByRole("button", { name: "Start voice call" }).click();
    await expect(other.getByRole("region", { name: "Voice call" })).toContainText("Incoming voice call");
    await expect.poll(() => soundCount(page, "start", true)).toBe(1);
    expect(await soundCount(other, "start", true)).toBe(0);
    await other.getByRole("button", { name: "Profile and settings" }).click();
    await other.getByRole("button", { name: "Sounds off" }).click();
    await expect.poll(() => soundCount(other, "start", true)).toBe(1);
    await other.getByRole("button", { name: "Close dialog" }).click();
    await other.getByRole("button", { name: "Decline" }).click();
    await expect.poll(() => soundCount(other, "stop", true)).toBe(1);
    await expect.poll(() => soundCount(page, "stop", true)).toBe(1);
    await expect(page.getByRole("region", { name: "Voice call" })).toHaveCount(0);

    await page.getByRole("button", { name: "Conversation members" }).click();
    await page.getByRole("button", { name: "Sounds on" }).click();
    await page.getByRole("button", { name: "Close dialog" }).click();
    await page.getByRole("button", { name: "Start video call" }).click();
    await expect(other.getByRole("region", { name: "Video call" })).toContainText("Incoming video call");
    expect(await soundCount(page, "start", true)).toBe(1);
    await page.getByRole("button", { name: "Conversation members" }).click();
    await page.getByRole("button", { name: "Sounds off" }).click();
    await expect.poll(() => soundCount(page, "start", true)).toBe(2);
    await page.getByRole("button", { name: "Close dialog" }).click();
    await page.getByRole("button", { name: "Leave call" }).click();
    await expect.poll(() => soundCount(page, "stop", true)).toBe(2);
    await expect(other.getByRole("region", { name: "Video call" })).toHaveCount(0);
  } finally { await context.close(); }
});

test("three people join a group video call", async ({ page, browser }, info) => {
  test.setTimeout(90000);
  await instrumentAudio(page.context());
  const bobContext = await browser.newContext(info.project.use);
  const eveContext = await browser.newContext(info.project.use);
  const bob = await bobContext.newPage();
  const eve = await eveContext.newPage();
  const names = ["Video A", "Video B", "Video C"].map((name) => `${name} ${info.project.name} ${Date.now()}`);
  try {
    await register(page, names[0]);
    await register(bob, names[1]);
    await register(eve, names[2]);
    await page.getByRole("button", { name: "New conversation" }).click();
    await page.getByLabel("Make it a group").check();
    await page.getByLabel("Group name").fill(`Video room ${Date.now()}`);
    for (const name of names.slice(1)) {
      await page.getByLabel("Find people").fill(name);
      await page.locator("label.person").filter({ hasText: name }).getByRole("checkbox").check();
    }
    await page.getByRole("button", { name: "Start chatting" }).click();
    await page.getByRole("button", { name: "Start video call" }).click();
    await expect(bob.getByRole("region", { name: "Video call" })).toContainText("Incoming video call");
    await expect(eve.getByRole("region", { name: "Video call" })).toContainText("Incoming video call");
    await expect.poll(() => soundCount(page, "start", true)).toBe(1);
    await bob.getByRole("button", { name: "Join call" }).click();
    await expect.poll(() => soundCount(page, "stop", true)).toBe(1);
    await eve.getByRole("button", { name: "Join call" }).click();
    for (const participant of [page, bob, eve]) {
      await expect(participant.getByRole("region", { name: "Video call" })).toContainText("3 in call");
      await expect(participant.locator(".call-video video:not([aria-label='Your camera preview'])")).toHaveCount(2);
      await expect.poll(() => participant.locator(".call-video video:not([aria-label='Your camera preview'])").evaluateAll((elements) =>
        elements.every((el) => (el as HTMLVideoElement).srcObject instanceof MediaStream &&
          ((el as HTMLVideoElement).srcObject as MediaStream).getVideoTracks().some((track) => track.readyState === "live")))).toBe(true);
    }
    await eve.getByRole("button", { name: "Leave call" }).click();
    await expect(page.getByRole("region", { name: "Video call" })).toContainText("2 in call");
    expect(await soundCount(page, "start", true)).toBe(1);
    await bob.getByRole("button", { name: "Leave call" }).click();
    await expect(page.getByRole("region", { name: "Video call" })).toContainText("1 in call");
    await page.waitForTimeout(300);
    expect(await soundCount(page, "start", true)).toBe(1);
    await page.getByRole("button", { name: "Leave call" }).click();
  } finally { await bobContext.close(); await eveContext.close(); }
});

test("denied camera access fails gracefully without starting a video call", async ({ page }, info) => {
  await page.addInitScript(() => {
    const original = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    navigator.mediaDevices.getUserMedia = (constraints) => constraints?.video
      ? Promise.reject(new DOMException("Permission denied", "NotAllowedError"))
      : original(constraints);
  });
  await register(page, `No camera ${info.project.name}`);
  await page.getByRole("button", { name: "New conversation" }).click();
  await page.getByLabel("Find people").fill("Bob");
  await page.locator("label.person").filter({ hasText: "Bob" }).getByRole("checkbox").check();
  await page.getByRole("button", { name: "Start chatting" }).click();
  await page.getByRole("button", { name: "Start video call" }).click();
  await expect(page.getByRole("alert")).toContainText("Allow microphone and camera access");
  await expect(page.getByRole("region", { name: "Video call" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Start voice call" })).toBeEnabled();
});
