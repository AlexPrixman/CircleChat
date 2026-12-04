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
  it("generates a short non-silent notification pop", () => {
    const context = new FakeContext() as unknown as AudioContext;
    const pop = makeSound(context, "pop").getChannelData(0);
    expect(pop.length).toBeLessThan(0.2 * context.sampleRate);
    expect(pop.some((x) => Math.abs(x) > 0.01)).toBe(true);
  });
  it.each([44100, 48000])("generates a safe phone-style double ring at %i Hz", (sampleRate) => {
    const context = new FakeContext();
    context.sampleRate = sampleRate;
    const ring = makeSound(context as unknown as AudioContext, "ring").getChannelData(0);
    const peak = (from: number, to: number) => ring.slice(from * sampleRate, to * sampleRate)
      .reduce((max, value) => Math.max(max, Math.abs(value)), 0);
    const magnitude = (frequency: number) => {
      let real = 0;
      let imaginary = 0;
      const start = 0.1 * sampleRate;
      const end = 0.4 * sampleRate;
      for (let i = start; i < end; i++) {
        const phase = 2 * Math.PI * frequency * i / sampleRate;
        real += ring[i] * Math.cos(phase);
        imaginary += ring[i] * Math.sin(phase);
      }
      return 2 * Math.hypot(real, imaginary) / (end - start);
    };
    expect(ring.length).toBe(3 * sampleRate);
    expect(peak(0.1, 0.4)).toBeGreaterThan(0.1);
    expect(peak(0.52, 0.65)).toBe(0);
    expect(peak(0.75, 1.05)).toBeGreaterThan(0.1);
    expect(peak(1.2, 3)).toBe(0);
    expect(peak(0, 3)).toBeLessThan(0.23);
    expect(magnitude(440)).toBeCloseTo(0.11, 2);
    expect(magnitude(480)).toBeCloseTo(0.11, 2);
    expect(ring[0]).toBe(0);
    expect(ring[ring.length - 1]).toBe(0);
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
