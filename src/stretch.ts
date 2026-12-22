/**
 * Synchronised stems on one `AudioContext`, each through its own gain: `StemPlayer`, and the
 * player of plain buffer sources.
 *
 * Two players share it. `createStretchStemPlayer` changes key and tempo apart, through Signalsmith
 * Stretch (MIT), which the app loads and passes in; `createBufferStemPlayer` plays plain buffer
 * sources, and is what the first falls back to. `capabilities` says what a player can change, so a
 * UI hides the dials that do nothing. Every stem takes each change at the same audio-clock time,
 * so they never drift apart.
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
  /** At clock time `at`; default: now. */
  position(at?: number): number;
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
    position: (time = now()) => (running ? pos + Math.max(0, time - at) * rate : pos),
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

/** What the stems are to do from clock time `when`. */
export interface StemState {
  playing: boolean;
  /** Song seconds at `when`. */
  position: number;
  when: number;
  rate: number;
  semitones: number;
}

/** The sounding part of a player: what differs between strategies. */
interface Voices {
  readonly capabilities: StemPlayerCapabilities;
  /** How far ahead a stop is scheduled. */
  readonly stopLead: number;
  apply(state: StemState): void;
  dispose(): void;
}

type Engine<S extends string> = (
  buffers: ReadonlyArray<[S, AudioBuffer]>,
  outputOf: (stem: S) => AudioNode,
  stale: () => boolean,
) => Promise<Voices>;

function bufferVoices<S extends string>(
  ctx: AudioContext,
  buffers: ReadonlyArray<[S, AudioBuffer]>,
  outputOf: (stem: S) => AudioNode,
): Voices {
  let sources: AudioBufferSourceNode[] = [];
  const stop = () => {
    sources.forEach((source) => {
      source.stop();
      source.disconnect();
    });
    sources = [];
  };
  return {
    capabilities: { pitch: false, rate: false },
    stopLead: 0,
    apply({ playing, position, when }) {
      stop();
      if (!playing) return;
      sources = buffers.map(([stem, buffer]) => {
        const source = ctx.createBufferSource();
        source.buffer = buffer;
        source.connect(outputOf(stem));
        source.start(when, position);
        return source;
      });
    },
    dispose: stop,
  };
}

/** One buffer source per stem, started together. No key or tempo change. */
export function createBufferStemPlayer<S extends string = string>(
  ctx: AudioContext,
  options: BufferStemPlayerOptions = {},
): StemPlayer<S> {
  return createPlayer<S>(ctx, options, async (buffers, outputOf) => bufferVoices(ctx, buffers, outputOf));
}

/** What `signalsmith-stretch` resolves to for each stem. */
interface StretchNode extends AudioNode {
  schedule(change: { active: boolean; input: number; output: number; rate: number; semitones: number }): unknown;
  addBuffers(channels: Float32Array[], transfer?: ArrayBufferLike[]): Promise<unknown>;
  dropBuffers(): Promise<unknown>;
}

/** The default export of `signalsmith-stretch`. */
export type StretchFactory = (ctx: BaseAudioContext) => Promise<AudioNode>;

export interface StretchStemPlayerOptions extends BufferStemPlayerOptions {
  /**
   * Loads `signalsmith-stretch`. Its worklet is built from the text of its own code, which a
   * bundler's minifier breaks: import its file verbatim (with Vite, `?url` and then `import()`).
   */
  stretch: () => Promise<StretchFactory>;
  /** How long the library and its worklet have to be ready before buffer sources play instead. */
  startTimeoutMs?: number;
  /** Why the buffer player plays instead. */
  onFallback?: (reason: unknown) => void;
}

const START_TIMEOUT_MS = 8000;

/**
 * Idle stretch nodes of each context. The library has no shutdown: a node lives until its
 * context closes, so a released one is used again rather than left behind.
 */
const idle = new WeakMap<BaseAudioContext, StretchNode[]>();

function silence(ctx: AudioContext, node: StretchNode): void {
  node.schedule({ active: false, input: 0, output: ctx.currentTime, rate: 1, semitones: 0 });
  node.disconnect();
  void node.dropBuffers().catch(() => {});
}

/** Apart from `stretchVoices`, so that nothing here keeps the decoded samples alive. */
function voicesOf(ctx: AudioContext, nodes: StretchNode[]): Voices {
  return {
    capabilities: { pitch: true, rate: true },
    stopLead: STEM_LEAD_S,
    apply({ playing, position, when, rate, semitones }) {
      nodes.forEach((node) => node.schedule({ active: playing, input: position, output: when, rate, semitones }));
    },
    dispose() {
      nodes.forEach((node) => silence(ctx, node));
      idle.set(ctx, [...(idle.get(ctx) ?? []), ...nodes.splice(0)]);
    },
  };
}

async function stretchVoices<S extends string>(
  ctx: AudioContext,
  { stretch, startTimeoutMs = START_TIMEOUT_MS }: StretchStemPlayerOptions,
  buffers: ReadonlyArray<[S, AudioBuffer]>,
  outputOf: (stem: S) => AudioNode,
  stale: () => boolean,
): Promise<Voices> {
  const nodes: StretchNode[] = [];
  let timer: ReturnType<typeof setTimeout> | undefined;
  let givenUp = false;
  const build = async () => {
    const factory = await stretch();
    for (const [stem, buffer] of buffers) {
      if (givenUp || stale()) return;
      const node = idle.get(ctx)?.pop() ?? ((await factory(ctx)) as StretchNode);
      if (givenUp) return silence(ctx, node);
      nodes.push(node);
      // Copies: the worklet takes ownership of what it is handed.
      const channels = Array.from({ length: buffer.numberOfChannels }, (_, c) => buffer.getChannelData(c).slice());
      await node.addBuffers(channels, channels.map((channel) => channel.buffer));
      if (givenUp) return; // silenced while it was taking the samples
      node.connect(outputOf(stem));
    }
  };
  try {
    await Promise.race([
      build(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('The stretcher did not start in time.')), startTimeoutMs);
      }),
    ]);
  } catch (error) {
    givenUp = true;
    nodes.forEach((node) => silence(ctx, node)); // not reused: it may be what failed
    throw error;
  } finally {
    clearTimeout(timer);
  }
  return voicesOf(ctx, nodes);
}

/**
 * Stems whose key and tempo change apart. Where the stretcher cannot start (no AudioWorklet,
 * WebAssembly refused, no answer in time), buffer sources play the mix and `capabilities` says so.
 */
export function createStretchStemPlayer<S extends string = string>(
  ctx: AudioContext,
  options: StretchStemPlayerOptions,
): StemPlayer<S> {
  return createPlayer<S>(ctx, options, async (buffers, outputOf, stale) => {
    try {
      return await stretchVoices(ctx, options, buffers, outputOf, stale);
    } catch (error) {
      if (!stale()) options.onFallback?.(error);
      return bufferVoices(ctx, buffers, outputOf);
    }
  });
}

function createPlayer<S extends string>(
  ctx: AudioContext,
  options: BufferStemPlayerOptions,
  engine: Engine<S>,
): StemPlayer<S> {
  const { decode = fetchAndDecode } = options;
  const out = options.out ?? createLimiter(ctx);
  const map = createTimeMap(() => ctx.currentTime);
  const wanted = new Map<S, number>();
  const gains = new Map<S, GainNode>();
  let names: S[] = [];
  let voices: Voices | undefined;
  let duration = 0;
  // Asked for, and kept across loads; a strategy that cannot change them ignores them.
  let rate = 1;
  let semitones = 0;
  let generation = 0;
  let disposed = false;

  const effectiveRate = () => (voices?.capabilities.rate ? rate : 1);
  /** Has every stem, and the time map, take the same change at the same clock time. */
  const apply = (playing: boolean, position: number, lead: number) => {
    const when = ctx.currentTime + lead;
    voices?.apply({ playing, position, when, rate: effectiveRate(), semitones });
    map.anchor(position, when, { running: playing, rate: effectiveRate() });
  };
  const start = (from: number) => apply(true, from, STEM_LEAD_S);
  /** The position `lead` seconds from now, where a change scheduled then takes over. */
  const ahead = (lead: number) => clamped(map.position(ctx.currentTime + lead));
  const halt = (at: number, lead = 0) => apply(false, at, lead);
  const settle = () => {
    if (map.running && map.position() >= duration - END_EPSILON_S) halt(duration);
  };
  const clamped = (seconds: number) => Math.max(0, Math.min(duration, seconds));
  const unload = () => {
    voices?.dispose();
    voices = undefined;
    map.anchor(0, ctx.currentTime, { running: false });
    gains.forEach((gain) => gain.disconnect());
    gains.clear();
    names = [];
    duration = 0;
  };

  return {
    get capabilities() {
      return voices?.capabilities ?? { pitch: false, rate: false };
    },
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
      const made = new Map<S, GainNode>();
      for (const [stem] of decoded) {
        const gain = ctx.createGain();
        gain.gain.value = wanted.get(stem) ?? 1;
        gain.connect(out);
        made.set(stem, gain);
      }
      const ready = await engine(decoded, (stem) => made.get(stem)!, stale);
      if (stale()) {
        ready.dispose();
        made.forEach((gain) => gain.disconnect());
        return;
      }
      voices = ready;
      made.forEach((gain, stem) => {
        // A gain asked for while the strategy was starting.
        gain.gain.value = wanted.get(stem) ?? 1;
        gains.set(stem, gain);
      });
      names = decoded.map(([stem]) => stem);
      duration = Math.max(0, ...decoded.map(([, buffer]) => buffer.duration));
    },
    play() {
      settle();
      if (!names.length) return;
      // Before the running check: a resume the browser refused (no gesture yet), or a context it
      // interrupted, is asked again by the next `play`.
      if (ctx.state !== 'running' && ctx.state !== 'closed') void ctx.resume().catch(() => {});
      if (map.running) return;
      const at = map.position();
      start(at >= duration - END_EPSILON_S ? 0 : at);
    },
    pause() {
      settle();
      if (!map.running) return;
      const lead = voices!.stopLead;
      halt(ahead(lead), lead);
    },
    seek(seconds) {
      if (!Number.isFinite(seconds)) return;
      settle();
      const to = clamped(seconds);
      if (map.running) start(to);
      else halt(to, voices?.stopLead ?? 0);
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
    stems: () => [...names],
    setGain(stem, value) {
      if (!Number.isFinite(value)) return;
      const level = Math.max(0, value);
      wanted.set(stem, level);
      const param = gains.get(stem)?.gain;
      if (!param) return;
      param.cancelScheduledValues(ctx.currentTime);
      param.setTargetAtTime(level, ctx.currentTime, STEM_GAIN_RAMP_S / TIME_CONSTANTS_PER_RAMP);
    },
    setRate(value) {
      if (!(value > 0) || !Number.isFinite(value)) return;
      settle();
      rate = value;
      if (voices?.capabilities.rate) apply(map.running, ahead(STEM_LEAD_S), STEM_LEAD_S);
    },
    setSemitones(value) {
      if (!Number.isFinite(value)) return;
      settle();
      semitones = value;
      if (voices?.capabilities.pitch) apply(map.running, ahead(STEM_LEAD_S), STEM_LEAD_S);
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      generation++;
      unload();
      if (!options.out) out.disconnect();
    },
  };
}
