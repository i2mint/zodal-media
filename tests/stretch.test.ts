import { describe, expect, it, vi } from 'vitest';
import { createBufferStemPlayer, createTimeMap, STEM_LEAD_S } from '../src/stretch.js';

/** The part of an AudioContext the player uses, with a clock the test moves. */
function fakeContext() {
  const started: Array<{ when: number; from: number; stopped: boolean }> = [];
  const gains: Array<{ gain: { value: number; setTargetAtTime: ReturnType<typeof vi.fn> }; off: boolean }> = [];
  const ctx = {
    currentTime: 0,
    state: 'suspended',
    destination: {},
    resume: vi.fn(async () => {}),
    createDynamicsCompressor() {
      const p = () => ({ value: 0 });
      return { threshold: p(), knee: p(), ratio: p(), attack: p(), release: p(), connect() {}, disconnect() {} };
    },
    createGain() {
      const node = {
        off: false,
        gain: { value: 1, cancelScheduledValues() {}, setTargetAtTime: vi.fn() },
        connect() {},
        disconnect() {
          node.off = true;
        },
      };
      gains.push(node);
      return node;
    },
    createBufferSource() {
      const record = { when: 0, from: 0, stopped: false };
      return {
        buffer: null,
        connect() {},
        disconnect() {},
        start(when: number, from: number) {
          Object.assign(record, { when, from });
          started.push(record);
        },
        stop() {
          record.stopped = true;
        },
      };
    },
  };
  return { ctx, audio: ctx as unknown as AudioContext, started, gains };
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
