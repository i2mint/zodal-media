import { describe, expect, it, vi } from 'vitest';
import { createBufferStemPlayer, createStretchStemPlayer, createTimeMap, STEM_LEAD_S, type StretchFactory } from '../src/stretch.js';

/** The part of an AudioContext the player uses, with a clock the test moves. */
function fakeContext() {
  const started: Array<{ when: number; from: number; stopped: boolean }> = [];
  const gains: Array<{ gain: { value: number; setTargetAtTime: ReturnType<typeof vi.fn> }; off: boolean }> = [];
  const links = new Map<object, object>();
  const wire = <N extends object>(node: N) =>
    Object.assign(node, {
      connect(to: object) {
        links.set(node, to);
      },
    });
  const sourceNodes: Array<{ buffer: unknown } & object> = [];
  const ctx = {
    currentTime: 0,
    state: 'suspended',
    destination: { name: 'speakers' },
    resume: vi.fn(async () => {}),
    createDynamicsCompressor() {
      const p = () => ({ value: 0 });
      return wire({ threshold: p(), knee: p(), ratio: p(), attack: p(), release: p(), disconnect() {} });
    },
    createGain() {
      const node = {
        off: false,
        gain: { value: 1, cancelScheduledValues() {}, setTargetAtTime: vi.fn() },
        disconnect() {
          node.off = true;
        },
      };
      wire(node);
      gains.push(node);
      return node;
    },
    createBufferSource() {
      const record = { when: 0, from: 0, stopped: false };
      const node = wire({
        buffer: null as unknown,
        disconnect() {},
        start(when: number, from: number) {
          Object.assign(record, { when, from });
          started.push(record);
        },
        stop() {
          record.stopped = true;
        },
      });
      sourceNodes.push(node);
      return node;
    },
  };
  /** The nodes from `node` to the last one it reaches. */
  const path = (node: object): object[] => (links.has(node) ? [node, ...path(links.get(node)!)] : [node]);
  return { ctx, audio: ctx as unknown as AudioContext, started, gains, sourceNodes, path };
}

const lengths: Record<string, number> = { 'lead.mp3': 10, 'band.mp3': 12 };
const decode = async (_: AudioContext, url: string) => ({ duration: lengths[url] }) as AudioBuffer;
const urls = { lead: 'lead.mp3', band: 'band.mp3' };

async function loaded() {
  const fake = fakeContext();
  const player = createBufferStemPlayer<'lead' | 'band'>(fake.audio, { decode });
  await player.load(urls);
  return { ...fake, player };
}

describe('createTimeMap', () => {
  it('moves with the clock at its rate, only while running', () => {
    let now = 0;
    const map = createTimeMap(() => now);
    map.anchor(5, 1, { rate: 2, running: true });
    expect(map.position()).toBe(5);
    now = 3;
    expect(map.position()).toBe(9);
    map.anchor(9, now, { running: false });
    now = 100;
    expect([map.position(), map.rate]).toEqual([9, 2]);
  });
});

describe('createBufferStemPlayer', () => {
  it('loads the stems and takes the longest as the duration', async () => {
    const onProgress = vi.fn();
    const { audio } = fakeContext();
    const player = createBufferStemPlayer(audio, { decode });
    await player.load({ ...urls, other: undefined }, onProgress);
    expect(player.stems()).toEqual(['lead', 'band']);
    expect(player.duration()).toBe(12);
    expect(onProgress.mock.calls).toEqual([[1, 2], [2, 2]]);
    expect(player.capabilities).toEqual({ pitch: false, rate: false });
  });

  it('starts every stem at the same time and resumes a suspended context', async () => {
    const { ctx, player, started } = await loaded();
    player.play();
    expect(ctx.resume).toHaveBeenCalled();
    expect(started.map((s) => [s.when, s.from])).toEqual([[STEM_LEAD_S, 0], [STEM_LEAD_S, 0]]);
    ctx.currentTime = 2 + STEM_LEAD_S;
    expect(player.position()).toBeCloseTo(2);
    expect(player.playing()).toBe(true);
  });

  it('wires each stem through its gain and the limiter to the speakers', async () => {
    const { ctx, player, gains, sourceNodes, path } = await loaded();
    player.play();
    sourceNodes.forEach((source, i) => {
      const route = path(source);
      expect(route).toHaveLength(4);
      expect(route[1]).toBe(gains[i]);
      expect(route[3]).toBe(ctx.destination);
    });
    expect(sourceNodes.map((s) => (s.buffer as AudioBuffer).duration)).toEqual([10, 12]);
  });

  it('asks a context that stayed suspended to resume on the next play', async () => {
    const { ctx, player } = await loaded();
    ctx.resume.mockImplementation(async () => {
      throw new Error('no gesture yet');
    });
    player.play();
    ctx.state = 'interrupted';
    player.play();
    expect(ctx.resume).toHaveBeenCalledTimes(2);
  });

  it('stops what was playing when another song loads', async () => {
    const { player, started, gains } = await loaded();
    player.play();
    await player.load({ lead: 'lead.mp3' });
    expect(started.every((s) => s.stopped)).toBe(true);
    expect(gains.slice(0, 2).every((g) => g.off)).toBe(true);
    expect(player.playing()).toBe(false);
  });

  it('reports a failed decode to the load that is current, and only to it', async () => {
    const { audio } = fakeContext();
    const bad = async (c: AudioContext, url: string) => {
      if (url === 'gone') throw new Error('404');
      return decode(c, url);
    };
    const player = createBufferStemPlayer(audio, { decode: bad });
    await expect(player.load({ lead: 'gone' })).rejects.toThrow('404');
    const replaced = player.load({ lead: 'gone' });
    const next = player.load({ band: 'band.mp3' });
    await expect(Promise.all([replaced, next])).resolves.toBeDefined();
    expect(player.stems()).toEqual(['band']);
  });

  it('pauses where it is and plays on from there', async () => {
    const { ctx, player, started } = await loaded();
    player.play();
    ctx.currentTime = 3 + STEM_LEAD_S;
    player.pause();
    ctx.currentTime = 50;
    expect(player.position()).toBeCloseTo(3);
    expect(started.every((s) => s.stopped)).toBe(true);
    player.play();
    expect(started.at(-1)!.from).toBeCloseTo(3);
  });

  it('seeks, paused or playing, within the song', async () => {
    const { player, started } = await loaded();
    player.seek(100);
    expect(player.position()).toBe(12);
    player.seek(4);
    expect(started).toHaveLength(0);
    player.play();
    player.seek(7);
    expect(started.at(-1)!.from).toBe(7);
    expect(started.filter((s) => !s.stopped)).toHaveLength(2);
    player.seek(Number.NaN);
    expect(player.position()).toBe(7);
  });

  it('stops at the end, and plays again from the start', async () => {
    const { ctx, player, started } = await loaded();
    player.play();
    ctx.currentTime = 99;
    expect(player.playing()).toBe(false);
    expect(player.position()).toBe(12);
    player.play();
    expect(started.at(-1)!.from).toBe(0);
  });

  it('keeps a gain set before the stem is loaded, and ramps one set after', async () => {
    const { audio, gains } = fakeContext();
    const player = createBufferStemPlayer<'lead' | 'band'>(audio, { decode });
    player.setGain('lead', 0);
    await player.load(urls);
    expect(gains.map((g) => g.gain.value)).toEqual([0, 1]);
    player.setGain('band', -3);
    expect(gains[1].gain.setTargetAtTime).toHaveBeenCalledWith(0, 0, expect.any(Number));
  });

  it('lets a later load win over one still decoding', async () => {
    const { audio } = fakeContext();
    const releases: Array<() => void> = [];
    const slow = (c: AudioContext, url: string) =>
      new Promise<AudioBuffer>((resolve) => releases.push(() => void decode(c, url).then(resolve)));
    const player = createBufferStemPlayer(audio, { decode: slow });
    const first = player.load({ lead: 'lead.mp3' });
    const second = player.load({ band: 'band.mp3' });
    releases[1]();
    releases[0]();
    await Promise.all([first, second]);
    expect(player.stems()).toEqual(['band']);
    expect(player.duration()).toBe(12);
  });

  it('plays nothing before a load or after dispose', async () => {
    const fake = fakeContext();
    const player = createBufferStemPlayer(fake.audio, { decode });
    player.play();
    expect(player.playing()).toBe(false);
    const loading = player.load(urls);
    player.dispose();
    await loading;
    player.play();
    expect(player.stems()).toEqual([]);
    expect(fake.started).toHaveLength(0);
  });
});

/** A stand-in for `signalsmith-stretch`: records what each node is told. */
function fakeStretch() {
  const nodes: Array<{ changes: Array<Record<string, unknown>>; off: boolean; dropped: boolean }> = [];
  const factory = (async () => {
    const node = {
      changes: [] as Array<Record<string, unknown>>,
      off: false,
      dropped: false,
      schedule: (change: Record<string, unknown>) => node.changes.push(change),
      addBuffers: async () => 0,
      dropBuffers: async () => {
        node.dropped = true;
      },
      connect() {},
      disconnect() {
        node.off = true;
      },
    };
    nodes.push(node);
    return node;
  }) as unknown as StretchFactory;
  return { nodes, factory };
}

const decodeChannels = async (_: AudioContext, url: string) =>
  ({ duration: lengths[url], numberOfChannels: 2, getChannelData: () => new Float32Array(4) }) as unknown as AudioBuffer;

describe('createStretchStemPlayer', () => {
  async function stretched() {
    const fake = fakeContext();
    const s = fakeStretch();
    const player = createStretchStemPlayer<'lead' | 'band'>(fake.audio, { decode: decodeChannels, stretch: async () => s.factory });
    await player.load(urls);
    return { ...fake, ...s, player };
  }

  it('changes key and tempo on every stem at one clock time, and keeps its own position', async () => {
    const { player, nodes, ctx } = await stretched();
    expect(player.capabilities).toEqual({ pitch: true, rate: true });
    player.play();
    ctx.currentTime = 2;
    player.setRate(0.5);
    const [a, b] = nodes.map((n) => n.changes.at(-1)!);
    expect(a).toEqual(b);
    expect(a).toMatchObject({ active: true, rate: 0.5, output: 2 + STEM_LEAD_S });
    ctx.currentTime = 2 + STEM_LEAD_S + 4;
    expect(player.position()).toBeCloseTo((a!.input as number) + 2, 6);
    player.setSemitones(-3);
    expect(nodes[1]!.changes.at(-1)).toMatchObject({ active: true, semitones: -3, rate: 0.5 });
  });

  it('pauses, seeks while paused, and stops at the end', async () => {
    const { player, nodes, ctx } = await stretched();
    player.play();
    ctx.currentTime = 3;
    player.pause();
    expect(nodes[0]!.changes.at(-1)).toMatchObject({ active: false });
    player.seek(11);
    expect(nodes[0]!.changes.at(-1)).toMatchObject({ active: false, input: 11 });
    player.play();
    ctx.currentTime = 100;
    expect([player.playing(), player.position()]).toEqual([false, 12]);
    expect(nodes[0]!.changes.at(-1)).toMatchObject({ active: false, input: 12 });
  });

  it('reuses its nodes across loads, silenced and emptied in between', async () => {
    const { player, nodes } = await stretched();
    player.play();
    await player.load({ lead: 'lead.mp3' });
    expect(nodes).toHaveLength(2);
    expect(nodes.every((n) => n.dropped && n.changes.some((c) => c.active === false))).toBe(true);
    player.dispose();
    expect(nodes.every((n) => n.off && n.changes.at(-1)!.active === false)).toBe(true);
  });

  it('does not skip forward when a dial is dragged', async () => {
    const { player, ctx } = await stretched();
    player.play();
    for (let i = 1; i <= 100; i++) {
      ctx.currentTime = i * 0.016;
      player.setRate(1 + (i % 2) * 0.001);
    }
    expect(player.position()).toBeCloseTo(1.6, 1);
  });

  it.each([
    ['the library will not load', async () => Promise.reject(new Error('no wasm'))],
    ['the worklet never answers', async () => (() => new Promise(() => {})) as unknown as StretchFactory],
  ])('plays buffer sources when %s', async (_, stretch) => {
    const fake = fakeContext();
    const onFallback = vi.fn();
    const player = createStretchStemPlayer(fake.audio, {
      decode: decodeChannels,
      stretch: stretch as () => Promise<StretchFactory>,
      startTimeoutMs: 5,
      onFallback,
    });
    await player.load(urls);
    expect(onFallback).toHaveBeenCalled();
    expect(player.capabilities).toEqual({ pitch: false, rate: false });
    player.setRate(2);
    player.play();
    expect(fake.started).toHaveLength(2);
    fake.ctx.currentTime = STEM_LEAD_S + 1;
    expect(player.position()).toBeCloseTo(1, 6);
  });
});
