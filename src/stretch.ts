/**
 * Synchronised stems on one `AudioContext`, each through its own gain: `StemPlayer`, and the
 * player of plain buffer sources.
 *
 * `capabilities` says what a player can change: the buffer player plays the mix with no key or
 * tempo change (`setRate` and `setSemitones` do nothing), so a UI hides those dials. A
 * time-stretching strategy (Signalsmith Stretch, i2mint/zodal-media#10) is to share this
 * interface. Every stem starts at the same audio-clock time, so they never drift apart.
 *
 * Positions are in song seconds and come from the player's own time map over the context's clock:
 * between changes, `position = input + (now - output) * rate`.
 */

export interface StemPlayerCapabilities {
  /** Key shift without changing the tempo. */
  readonly pitch: boolean;
  /** Tempo change without changing the key. */
  readonly rate: boolean;
}

export interface StemPlayer<S extends string = string> {
  /**
   * Loads the stems (URLs), replacing any loaded before; resolves when all are ready. A later
   * `load` or a `dispose` wins over one still loading.
   */
  load(urls: Partial<Record<S, string>>, onProgress?: (done: number, total: number) => void): Promise<void>;
  play(): void;
  pause(): void;
  seek(seconds: number): void;
  /** Song seconds now (the audio leaving the speakers, before any output latency). */
  position(): number;
  duration(): number;
  /** False once the end is reached. */
  playing(): boolean;
  stems(): S[];
  /** A linear gain: 0 is silent, 1 leaves the stem as it is (the limiter after it may still shape the sum). Kept for a stem not loaded yet. */
  setGain(stem: S, gain: number): void;
  setRate(rate: number): void;
  setSemitones(semitones: number): void;
  /** Read it after `load` resolves: a strategy may only then know what it can do. */
  readonly capabilities: StemPlayerCapabilities;
  dispose(): void;
}

export type StemPlayerFactory<S extends string = string> = (ctx: AudioContext) => StemPlayer<S>;

/** Seconds ahead a start is scheduled, so all stems take it at the same sample. */
export const STEM_LEAD_S = 0.06;
/** Seconds a gain change takes to all but settle (no clicks). */
export const STEM_GAIN_RAMP_S = 0.05;
const END_EPSILON_S = 0.01;
/** A `setTargetAtTime` time constant is about a third of the time the change takes. */
const TIME_CONSTANTS_PER_RAMP = 3;

/** Where a song is, from a clock: anchored at each change. Pure. */
export interface TimeMap {
  readonly running: boolean;
  readonly rate: number;
  position(): number;
  /** From clock time `when`, the song is at `position`, moving at `rate` if `running`. */
  anchor(position: number, when: number, state?: { rate?: number; running?: boolean }): void;
}

export function createTimeMap(now: () => number): TimeMap {
  let pos = 0;
  let at = 0;
  let rate = 1;
  let running = false;
  return {
    get running() {
      return running;
    },
    get rate() {
      return rate;
    },
    position: () => (running ? pos + Math.max(0, now() - at) * rate : pos),
    anchor(position, when, state = {}) {
      pos = position;
      at = when;
      rate = state.rate ?? rate;
      running = state.running ?? running;
    },
  };
}

/** A limiter in front of the speakers, so stems summed at high gains do not clip. */
export function createLimiter(ctx: AudioContext): AudioNode {
  const limiter = ctx.createDynamicsCompressor();
  limiter.threshold.value = -3;
  limiter.knee.value = 0;
  limiter.ratio.value = 20;
  limiter.attack.value = 0.003;
  limiter.release.value = 0.1;
  limiter.connect(ctx.destination);
  return limiter;
}

async function fetchAndDecode(ctx: AudioContext, url: string): Promise<AudioBuffer> {
  const response = await fetch(url, { credentials: 'same-origin' });
  if (!response.ok) throw new Error(`could not load a stem (${response.status}): ${url}`);
  return ctx.decodeAudioData(await response.arrayBuffer());
}

export interface BufferStemPlayerOptions {
  /** A URL to a decoded buffer; default: a same-origin `fetch` and `decodeAudioData`. */
  decode?: (ctx: AudioContext, url: string) => Promise<AudioBuffer>;
  /** Where the stems' gains connect; default: a limiter of the player's own, then the speakers. */
  out?: AudioNode;
}

/** One buffer source per stem, started together. No key or tempo change. */
export function createBufferStemPlayer<S extends string = string>(
  ctx: AudioContext,
  options: BufferStemPlayerOptions = {},
): StemPlayer<S> {
  const { decode = fetchAndDecode } = options;
  const out = options.out ?? createLimiter(ctx);
  const map = createTimeMap(() => ctx.currentTime);
  const wanted = new Map<S, number>();
  const gains = new Map<S, GainNode>();
  let buffers: Array<[S, AudioBuffer]> = [];
  let sources: AudioBufferSourceNode[] = [];
  let duration = 0;
  let generation = 0;
  let disposed = false;

  const stopSources = () => {
    sources.forEach((source) => {
      source.stop();
      source.disconnect();
    });
    sources = [];
  };
  const start = (from: number) => {
    stopSources();
    const when = ctx.currentTime + STEM_LEAD_S;
    sources = buffers.map(([stem, buffer]) => {
      const source = ctx.createBufferSource();
      source.buffer = buffer;
      source.connect(gains.get(stem)!);
      source.start(when, from);
      return source;
    });
    map.anchor(from, when, { running: true });
  };
  const halt = (at: number) => {
    stopSources();
    map.anchor(at, ctx.currentTime, { running: false });
  };
  const settle = () => {
    if (map.running && map.position() >= duration - END_EPSILON_S) halt(duration);
  };
  const clamped = (seconds: number) => Math.max(0, Math.min(duration, seconds));
  const unload = () => {
    halt(0);
    gains.forEach((gain) => gain.disconnect());
    gains.clear();
    buffers = [];
    duration = 0;
  };

  return {
    capabilities: { pitch: false, rate: false },
    async load(urls, onProgress) {
      if (disposed) return;
      const mine = ++generation;
      const stale = () => mine !== generation;
      unload();
      const entries = (Object.entries(urls) as Array<[S, string | undefined]>).filter((e): e is [S, string] => !!e[1]);
      let done = 0;
      let failed = false;
      let decoded: Array<[S, AudioBuffer]>;
      try {
        decoded = await Promise.all(
          entries.map(async ([stem, url]): Promise<[S, AudioBuffer]> => {
            const buffer = await decode(ctx, url);
            if (!stale() && !failed) onProgress?.(++done, entries.length);
            return [stem, buffer];
          }),
        );
      } catch (error) {
        failed = true;
        if (stale()) return; // a load that was replaced has nothing to report
        throw error;
      }
      if (stale()) return;
      buffers = decoded;
      duration = Math.max(0, ...decoded.map(([, buffer]) => buffer.duration));
      for (const [stem] of decoded) {
        const gain = ctx.createGain();
        gain.gain.value = wanted.get(stem) ?? 1;
        gain.connect(out);
        gains.set(stem, gain);
      }
    },
    play() {
      settle();
      if (!buffers.length) return;
      // Before the running check: a resume the browser refused (no gesture yet), or a context it
      // interrupted, is asked again by the next `play`.
      if (ctx.state !== 'running' && ctx.state !== 'closed') void ctx.resume().catch(() => {});
      if (map.running) return;
      const at = map.position();
      start(at >= duration - END_EPSILON_S ? 0 : at);
    },
    pause() {
      settle();
      if (map.running) halt(clamped(map.position()));
    },
    seek(seconds) {
      if (!Number.isFinite(seconds)) return;
      settle();
      const to = clamped(seconds);
      if (map.running) start(to);
      else map.anchor(to, ctx.currentTime);
    },
    position() {
      settle();
      return clamped(map.position());
    },
    duration: () => duration,
    playing() {
      settle();
      return map.running;
    },
    stems: () => buffers.map(([stem]) => stem),
    setGain(stem, value) {
      if (!Number.isFinite(value)) return;
      const level = Math.max(0, value);
      wanted.set(stem, level);
      const param = gains.get(stem)?.gain;
      if (!param) return;
      param.cancelScheduledValues(ctx.currentTime);
      param.setTargetAtTime(level, ctx.currentTime, STEM_GAIN_RAMP_S / TIME_CONSTANTS_PER_RAMP);
    },
    setRate() {},
    setSemitones() {},
    dispose() {
      if (disposed) return;
      disposed = true;
      generation++;
      unload();
      if (!options.out) out.disconnect();
    },
  };
}
