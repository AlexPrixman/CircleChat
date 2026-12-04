import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from "react";

const storageKey = "circlechat-sound-alerts";
type SoundKind = "pop" | "ring";
type WebkitWindow = Window & { webkitAudioContext?: typeof AudioContext };

function savedPreference() {
  try { return localStorage.getItem(storageKey) !== "off"; }
  catch { return true; }
}

// Synthesizing the sounds avoids format/codec differences and external requests.
export function makeSound(context: AudioContext, kind: SoundKind) {
  const length = kind === "pop" ? 0.16 : 3;
  const buffer = context.createBuffer(1, Math.ceil(context.sampleRate * length), context.sampleRate);
  const samples = buffer.getChannelData(0);
  for (let i = 0; i < samples.length; i++) {
    const t = i / context.sampleRate;
    if (kind === "pop") {
      const envelope = Math.min(t / 0.004, 1) * Math.exp(-t * 30);
      samples[i] = 0.25 * envelope * Math.sin(2 * Math.PI * (760 * t - 1300 * t * t));
    } else {
      let sample = 0;
      // A gently faded, dual-frequency double ring, followed by a pause.
      // This is an original phone-style tone, not a recording from another app.
      for (const offset of [0.02, 0.68]) {
        const age = t - offset;
        if (age >= 0 && age < 0.48) {
          const envelope = Math.min(age / 0.02, 1) * Math.min((0.48 - age) / 0.04, 1);
          sample += 0.11 * envelope * (Math.sin(2 * Math.PI * 440 * age) + Math.sin(2 * Math.PI * 480 * age));
        }
      }
      samples[i] = sample;
    }
  }
  return buffer;
}

export class SoundController {
  enabled = savedPreference();
  private context: AudioContext | null = null;
  private buffers = new Map<SoundKind, AudioBuffer>();
  private sources = new Set<AudioBufferSourceNode>();
  private ringing: AudioBufferSourceNode | null = null;
  private ringWanted = false;

  // Must be called synchronously from a pointer or keyboard gesture on mobile.
  unlock(): Promise<boolean> {
    if (!this.enabled) return Promise.resolve(false);
    try {
      if (this.context?.state === "running") {
        if (this.ringWanted) this.playRingtone();
        return Promise.resolve(true);
      }
      const Audio = window.AudioContext || (window as WebkitWindow).webkitAudioContext;
      if (!Audio) return Promise.resolve(false);
      if (!this.context || this.context.state === "closed") {
        this.context = new Audio();
        this.buffers.clear();
      }
      const context = this.context;
      // A silent source started in the gesture helps older iOS Safari unlock output.
      const silent = context.createBufferSource();
      silent.buffer = context.createBuffer(1, 1, context.sampleRate);
      silent.connect(context.destination);
      silent.start();
      const resume = context.state === "running" ? Promise.resolve() : context.resume();
      return resume.then(() => {
        if (this.context !== context || !this.enabled || context.state !== "running") return false;
        if (this.ringWanted) this.playRingtone();
        return true;
      }).catch(() => false);
    } catch { return Promise.resolve(false); }
  }

  private source(kind: SoundKind, loop = false) {
    const context = this.context;
    if (!this.enabled || !context || context.state !== "running") return null;
    try {
      let buffer = this.buffers.get(kind);
      if (!buffer) { buffer = makeSound(context, kind); this.buffers.set(kind, buffer); }
      const source = context.createBufferSource();
      source.buffer = buffer;
      source.loop = loop;
      source.connect(context.destination);
      this.sources.add(source);
      source.onended = () => { this.sources.delete(source); if (this.ringing === source) this.ringing = null; };
      source.start();
      return source;
    } catch { return null; }
  }

  pop() { this.source("pop"); }
  private playRingtone() {
    if (!this.ringing) this.ringing = this.source("ring", true);
  }
  startRinging() {
    this.ringWanted = true;
    this.playRingtone();
    const context = this.context;
    // A mobile browser may interrupt audio when microphone capture starts.
    // Resume only an existing, user-unlocked context, and never play a stale ring.
    if (this.enabled && context && context.state !== "running" && context.state !== "closed") {
      try {
        void context.resume().then(() => {
          if (this.context === context && this.enabled && this.ringWanted && context.state === "running") this.playRingtone();
        }).catch(() => {});
      } catch { /* browser may deny audio until the next gesture */ }
    }
  }
  stopRinging() {
    this.ringWanted = false;
    if (this.ringing) {
      const source = this.ringing;
      this.ringing = null;
      try { source.stop(); } catch { /* already stopped */ }
    }
  }
  async preview(kind: SoundKind) {
    if (!await this.unlock()) return false;
    return !!this.source(kind);
  }
  setEnabled(enabled: boolean) {
    this.enabled = enabled;
    try { localStorage.setItem(storageKey, enabled ? "on" : "off"); } catch { /* still works for this session */ }
    if (!enabled) {
      for (const source of this.sources) { try { source.stop(); } catch { /* already stopped */ } }
      this.sources.clear();
      this.ringing = null;
    }
  }
  dispose() {
    this.stopRinging();
    for (const source of this.sources) { try { source.stop(); } catch { /* already stopped */ } }
    this.sources.clear();
    const context = this.context;
    this.context = null;
    this.buffers.clear();
    if (context && context.state !== "closed") void context.close().catch(() => {});
  }
}

const SoundContext = createContext<{
  controller: SoundController;
  enabled: boolean;
  setEnabled: (enabled: boolean) => void;
} | null>(null);

export function SoundProvider({ children }: { children: ReactNode }) {
  const controller = useRef<SoundController | null>(null);
  if (!controller.current) controller.current = new SoundController();
  const sound = controller.current;
  const [enabled, setEnabledState] = useState(sound.enabled);
  useEffect(() => {
    const unlock = () => { void sound.unlock(); };
    const sync = (event: StorageEvent) => {
      if (event.key === storageKey || event.key === null) {
        const next = savedPreference();
        sound.setEnabled(next);
        setEnabledState(next);
      }
    };
    document.addEventListener("pointerdown", unlock, true);
    document.addEventListener("keydown", unlock, true);
    document.addEventListener("click", unlock, true);
    window.addEventListener("storage", sync);
    return () => {
      document.removeEventListener("pointerdown", unlock, true);
      document.removeEventListener("keydown", unlock, true);
      document.removeEventListener("click", unlock, true);
      window.removeEventListener("storage", sync);
      sound.dispose();
    };
  }, [sound]);
  function setEnabled(next: boolean) {
    sound.setEnabled(next);
    setEnabledState(next);
    if (next) void sound.unlock();
  }
  return <SoundContext.Provider value={{ controller: sound, enabled, setEnabled }}>{children}</SoundContext.Provider>;
}

export function useSounds() {
  const value = useContext(SoundContext);
  if (!value) throw new Error("Sound alerts must be inside SoundProvider");
  return value;
}

export function SoundSettings() {
  const { controller, enabled, setEnabled } = useSounds();
  const [notice, setNotice] = useState("");
  async function test(kind: SoundKind) {
    const played = await controller.preview(kind);
    setNotice(played ? "Sound played. Check your device volume if you didn’t hear it." : "Sound couldn’t start. Check your browser and device sound settings.");
  }
  return (
    <section aria-labelledby="sound-heading" className="mb-6 rounded-xl border border-line bg-soft p-4">
      <h3 id="sound-heading" className="mb-2">Sound alerts</h3>
      <p className="muted">Hear a pop for new messages and ringing for incoming and outgoing calls while CircleChat is open. Your choice stays on this browser.</p>
      <div className="flex flex-wrap gap-2">
        <button type="button" aria-pressed={enabled} onClick={() => { setEnabled(!enabled); setNotice(""); }}
          className="rounded-xl border border-line bg-surface px-3 py-2 text-sm font-semibold">Sounds {enabled ? "on" : "off"}</button>
        <button type="button" disabled={!enabled} onClick={() => void test("pop")}
          className="rounded-xl border border-line bg-surface px-3 py-2 text-sm">Test pop</button>
        <button type="button" disabled={!enabled} onClick={() => void test("ring")}
          className="rounded-xl border border-line bg-surface px-3 py-2 text-sm">Test ringtone</button>
      </div>
      {notice && <p role="status" className="mt-2 mb-0">{notice}</p>}
    </section>
  );
}
