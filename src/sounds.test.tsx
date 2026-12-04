import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { SoundController, SoundProvider, SoundSettings, makeSound } from "./sounds";

class FakeSource {
  buffer: { length: number } | null = null;
  loop = false;
  onended: (() => void) | null = null;
  started = false;
  stopped = false;
  connect() {}
  start() { this.started = true; }
  stop() { this.stopped = true; this.onended?.(); }
}
class FakeContext {
  static instances: FakeContext[] = [];
  sampleRate = 44100;
  state = "running";
  destination = {};
  sources: FakeSource[] = [];
  constructor() { FakeContext.instances.push(this); }
  createBuffer(_channels: number, length: number) {
    const data = new Float32Array(length);
    return { length, getChannelData: () => data };
  }
  createBufferSource() { const source = new FakeSource(); this.sources.push(source); return source; }
  async resume() { this.state = "running"; }
  async close() { this.state = "closed"; }
}
beforeEach(() => {
  localStorage.clear();
  FakeContext.instances = [];
  vi.stubGlobal("AudioContext", FakeContext);
});
afterEach(() => { vi.unstubAllGlobals(); });

describe("sound alerts", () => {
  it("generates a short non-silent pop and a ringtone with a quiet gap", () => {
    const context = new FakeContext() as unknown as AudioContext;
    const pop = makeSound(context, "pop").getChannelData(0);
    const ring = makeSound(context, "ring").getChannelData(0);
    expect(pop.length).toBeLessThan(0.2 * context.sampleRate);
    expect(pop.some((x) => Math.abs(x) > 0.01)).toBe(true);
    expect(ring.some((x) => Math.abs(x) > 0.01)).toBe(true);
    expect(ring.slice(-1000).every((x) => x === 0)).toBe(true);
  });
  it("plays a pop, loops one ringtone, and stops it when the call ends or sounds are muted", async () => {
    const sound = new SoundController();
    expect(await sound.unlock()).toBe(true);
    const context = FakeContext.instances[0];
    sound.pop();
    sound.startRinging();
    sound.startRinging();
    const loops = context.sources.filter((s) => s.loop);
    expect(context.sources.filter((s) => s.started && s.buffer!.length > 1 && !s.loop)).toHaveLength(1);
    expect(loops).toHaveLength(1);
    sound.stopRinging();
    expect(loops[0].stopped).toBe(true);
    sound.startRinging();
    const second = context.sources.filter((s) => s.loop).at(-1)!;
    sound.setEnabled(false);
    expect(second.stopped).toBe(true);
    const count = context.sources.length;
    sound.pop();
    expect(context.sources).toHaveLength(count);
    expect(localStorage.getItem("circlechat-sound-alerts")).toBe("off");
    sound.dispose();
  });
  it("uses the WebKit fallback and tolerates unavailable audio", async () => {
    vi.stubGlobal("AudioContext", undefined);
    Object.defineProperty(window, "webkitAudioContext", { configurable: true, value: FakeContext });
    const sound = new SoundController();
    expect(await sound.unlock()).toBe(true);
    sound.dispose();
    delete (window as Window & { webkitAudioContext?: unknown }).webkitAudioContext;
    expect(await new SoundController().unlock()).toBe(false);
  });
  it("does not start an obsolete ringtone when an interrupted context resumes", async () => {
    const pending: (() => void)[] = [];
    class Suspended extends FakeContext {
      state = "suspended";
      resume() { return new Promise<void>((resolve) => { pending.push(() => { this.state = "running"; resolve(); }); }); }
    }
    vi.stubGlobal("AudioContext", Suspended);
    const sound = new SoundController();
    const unlocking = sound.unlock();
    sound.startRinging();
    sound.stopRinging();
    pending.forEach((resolve) => resolve());
    expect(await unlocking).toBe(true);
    await Promise.resolve();
    expect(FakeContext.instances[0].sources.filter((s) => s.loop)).toHaveLength(0);
    sound.dispose();
  });
  it("resumes an interrupted, previously unlocked context before ringing", async () => {
    const sound = new SoundController();
    await sound.unlock();
    const context = FakeContext.instances[0];
    context.state = "suspended";
    sound.startRinging();
    await Promise.resolve();
    expect(context.sources.filter((source) => source.loop && source.started)).toHaveLength(1);
    sound.stopRinging();
    expect(context.sources.filter((source) => source.loop)[0].stopped).toBe(true);
    sound.dispose();
  });
  it("lets a user mute alerts and keeps the choice after remount", () => {
    const view = render(<SoundProvider><SoundSettings /></SoundProvider>);
    fireEvent.click(screen.getByRole("button", { name: "Sounds on" }));
    expect(screen.getByRole("button", { name: "Sounds off" })).toHaveAttribute("aria-pressed", "false");
    expect(screen.getByRole("button", { name: "Test pop" })).toBeDisabled();
    view.unmount();
    render(<SoundProvider><SoundSettings /></SoundProvider>);
    expect(screen.getByRole("button", { name: "Sounds off" })).toBeVisible();
  });
});
