// @vitest-environment node
import 'fake-indexeddb/auto';
import { describe, expect, it, vi } from 'vitest';
import {
  createIndexedDbChunkStore,
  createMemoryChunkStore,
  createRecorder,
  listRecoverable,
  recoverRecording,
  type ChunkStore,
  type Locks,
} from '../src/record.js';

const HEADER = '\x1a\x45\xdf\xa3'; // how a WebM file starts
const tick = () => new Promise((r) => setTimeout(r, 0));

function fakes() {
  const track = { stop: vi.fn() };
  const media = { getUserMedia: vi.fn(async () => ({ getTracks: () => [track] }) as unknown as MediaStream) };
  let made: FakeRecorder;
  class FakeRecorder {
    static isTypeSupported = (m: string) => m.startsWith('audio/webm');
    state = 'inactive';
    mimeType: string;
    ondataavailable?: (e: { data: Blob }) => void;
    onstop?: () => void;
    constructor(_: MediaStream, options?: { mimeType?: string }) {
      this.mimeType = options?.mimeType ?? '';
      made = this;
    }
    start() {
      this.state = 'recording';
    }
    pause() {
      this.state = 'paused';
    }
    resume() {
      this.state = 'recording';
    }
    emit(text: string) {
      const data = new Blob([Uint8Array.from(text, (c) => c.charCodeAt(0))]);
      this.ondataavailable?.({ data });
    }
    stop() {
      this.state = 'inactive';
      queueMicrotask(() => {
        this.emit('end');
        this.onstop?.();
      });
    }
  }
  const held = new Set<string>();
  // As the real one: the grant comes later, never inside `request`.
  const locks = {
    request: async (name: string, a: unknown, b?: unknown) => {
      const run = (b ?? a) as (lock: unknown) => unknown;
      await tick();
      if (b && held.has(name)) return run(null);
      held.add(name);
      try {
        return await run({ name });
      } finally {
        held.delete(name);
      }
    },
    query: async () => ({ held: [...held].map((name) => ({ name })) }),
  } as unknown as Locks;
  const written: { id: string; field: string; text: string; mimeType?: string }[] = [];
  const sink = {
    setContent: vi.fn(async (id: string, field: string, content: unknown, init?: { mimeType?: string }) => {
      written.push({ id, field, text: await (content as Blob).text(), mimeType: init?.mimeType });
      return `${id}/${field}`;
    }),
  };
  const options = { sink, id: 'note1', media, Recorder: FakeRecorder as unknown as typeof MediaRecorder, locks };
  return { options, sink, written, track, locks, held, recorder: () => made! };
}

let db = 0;
const stores: [string, () => ChunkStore][] = [
  ['memory', createMemoryChunkStore],
  ['IndexedDB', () => createIndexedDbChunkStore({ name: `takes-${db++}` })],
];

describe.each(stores)('a recorder over the %s chunk store', (_, makeStore) => {
  it('writes the whole take to the sink, then clears its chunks and frees the microphone', async () => {
    const f = fakes();
    const chunks = makeStore();
    const r = createRecorder({ ...f.options, chunks });
    await r.start();
    f.recorder().emit(HEADER);
    f.recorder().emit('one');
    r.pause();
    expect(r.state()).toBe('paused');
    r.resume();
    const { ref, info } = await r.stop();
    expect(ref).toBe('note1/audio');
    expect(info.ext).toBe('webm');
    expect(f.written[0]!.text.endsWith('oneend')).toBe(true);
    expect(await chunks.takes()).toEqual([]);
    expect(f.track.stop).toHaveBeenCalled();
    expect(f.held.size).toBe(0);
  });

  it('leaves a killed tab’s take to be found and sent, and hides one still being recorded', async () => {
    const f = fakes();
    const chunks = makeStore();
    const r = createRecorder({ ...f.options, chunks });
    await r.start();
    f.recorder().emit(HEADER);
    f.recorder().emit('said');
    await vi.waitFor(async () => expect((await chunks.takes()).length).toBe(1));
    expect(await listRecoverable({ chunks, locks: f.locks })).toEqual([]);
    await tick();
    await tick();
    f.held.clear(); // the tab dies
    const [take] = await listRecoverable({ chunks, locks: f.locks });
    await vi.waitFor(async () => expect((await chunks.read(take!.takeId)).length).toBe(2));
    await recoverRecording(take!, { sink: f.sink, chunks, locks: f.locks });
    expect(f.written[0]).toMatchObject({ id: 'note1', field: 'audio' });
    expect(f.written[0]!.text.endsWith('said')).toBe(true);
    expect(await chunks.takes()).toEqual([]);
  });
});

describe('when things fail', () => {
  it('keeps the chunks when the sink refuses, and sends them on a second stop', async () => {
    const f = fakes();
    const chunks = createMemoryChunkStore();
    const r = createRecorder({ ...f.options, chunks });
    await r.start();
    f.recorder().emit(HEADER);
    f.sink.setContent.mockRejectedValueOnce(new Error('offline'));
    await expect(r.stop()).rejects.toThrow('offline');
    expect((await chunks.takes()).length).toBe(1);
    await r.stop();
    expect(await chunks.takes()).toEqual([]);
  });

  it('records on when nothing can be kept, and says so', async () => {
    const f = fakes();
    const onStorageError = vi.fn();
    const full = { ...createMemoryChunkStore(), append: () => Promise.reject(new Error('quota')) };
    const r = createRecorder({ ...f.options, chunks: full, onStorageError });
    await r.start();
    f.recorder().emit(HEADER);
    await r.stop();
    expect(f.written[0]!.text.endsWith('end')).toBe(true);
    expect(onStorageError).toHaveBeenCalled();
  });

  it('keeps the take when the browser stops by itself', async () => {
    const f = fakes();
    const r = createRecorder({ ...f.options, chunks: createMemoryChunkStore() });
    await r.start();
    f.recorder().emit(HEADER);
    f.recorder().stop();
    await tick();
    expect(r.state()).toBe('stopped');
    expect((await r.stop()).ref).toBe('note1/audio');
  });

  it('recovers only up to a hole', async () => {
    const f = fakes();
    const chunks = createMemoryChunkStore();
    const take = { takeId: 't', id: 'note1', field: 'audio', mimeType: 'audio/webm', startedAt: '' };
    await chunks.begin(take);
    await chunks.append('t', 0, new Blob([Uint8Array.from(HEADER, (c) => c.charCodeAt(0))]));
    await chunks.append('t', 2, new Blob(['late']));
    await recoverRecording(take, { sink: f.sink, chunks, locks: f.locks });
    expect((await chunks.takes()).length).toBe(1); // what is past the hole is not thrown away
    expect(f.written[0]!.text).not.toContain('late');
  });

  it('gives the microphone back when cancelled, while asking or while recording', async () => {
    const early = fakes();
    const a = createRecorder({ ...early.options, chunks: createMemoryChunkStore() });
    const starting = a.start();
    await a.cancel();
    await starting;
    expect(early.track.stop).toHaveBeenCalled();
    expect(a.state()).toBe('stopped');

    const f = fakes();
    const chunks = createMemoryChunkStore();
    const b = createRecorder({ ...f.options, chunks });
    await b.start();
    f.recorder().emit(HEADER);
    await b.cancel();
    expect(await chunks.takes()).toEqual([]);
    expect(f.sink.setContent).not.toHaveBeenCalled();
    await expect(b.stop()).rejects.toThrow();
    await expect(b.start()).rejects.toThrow(/new one/);
  });

  it('frees the microphone when cancelled while the lock is pending', async () => {
    const f = fakes();
    const r = createRecorder({ ...f.options, chunks: createMemoryChunkStore() });
    const starting = r.start();
    await Promise.resolve();
    await Promise.resolve();
    await r.cancel();
    await starting;
    expect(f.track.stop).toHaveBeenCalled();
    expect(f.recorder()?.state ?? 'inactive').toBe('inactive');
    expect(r.state()).toBe('stopped');
  });

  it('records when the lock is refused', async () => {
    const f = fakes();
    const locks = { ...f.locks, request: () => Promise.reject(new Error('SecurityError')) } as unknown as Locks;
    const r = createRecorder({ ...f.options, locks, chunks: createMemoryChunkStore() });
    await r.start();
    expect(r.state()).toBe('recording');
    await r.cancel();
  });

  it('retries a failed write, so what is kept has no hole', async () => {
    const f = fakes();
    const chunks = createMemoryChunkStore();
    const append = chunks.append;
    let fail = true;
    chunks.append = (...args) => (fail ? ((fail = false), Promise.reject(new Error('busy'))) : append(...args));
    const r = createRecorder({ ...f.options, chunks, onStorageError: () => {
      throw new Error('handler bug');
    } });
    await r.start();
    f.recorder().emit(HEADER);
    f.recorder().emit('two');
    await vi.waitFor(async () => {
      const [take] = await chunks.takes();
      expect((await chunks.read(take!.takeId)).map((c) => c.seq)).toEqual([0, 1]);
    });
    await r.cancel();
  });

  it('sends the take even when the store hangs', async () => {
    vi.useFakeTimers();
    const f = fakes();
    const hung = { ...createMemoryChunkStore(), begin: () => new Promise<void>(() => {}) };
    const r = createRecorder({ ...f.options, locks: undefined, chunks: hung });
    await r.start();
    f.recorder().emit(HEADER);
    const stopped = r.stop();
    await vi.advanceTimersByTimeAsync(5000);
    expect((await stopped).ref).toBe('note1/audio');
    vi.useRealTimers();
  });

  it('lets a stop finish when cancel comes during it', async () => {
    const f = fakes();
    const r = createRecorder({ ...f.options, chunks: createMemoryChunkStore() });
    await r.start();
    f.recorder().emit(HEADER);
    const stopped = r.stop();
    await r.cancel();
    await stopped;
    expect(f.written[0]!.text.endsWith('end')).toBe(true);
  });

  it('tells of the browser stopping by itself, and refuses to recover a live take', async () => {
    const f = fakes();
    const states: string[] = [];
    const chunks = createMemoryChunkStore();
    const r = createRecorder({ ...f.options, chunks, onStateChange: (s) => states.push(s) });
    await r.start();
    f.recorder().emit(HEADER);
    await vi.waitFor(async () => expect((await chunks.takes()).length).toBe(1));
    const [take] = await chunks.takes();
    await expect(recoverRecording(take!, { sink: f.sink, chunks, locks: f.locks })).rejects.toThrow(/still/);
    f.recorder().stop();
    await tick();
    expect(states).toEqual(['starting', 'recording', 'stopped']);
    await r.stop();
  });

  it('cancels when the store hangs, and after a recorder that would not start', async () => {
    vi.useFakeTimers();
    const f = fakes();
    const hung = { ...createMemoryChunkStore(), begin: () => new Promise<void>(() => {}) };
    const a = createRecorder({ ...f.options, locks: undefined, chunks: hung });
    await a.start();
    f.recorder().emit(HEADER);
    const cancelled = a.cancel();
    await vi.advanceTimersByTimeAsync(5000);
    await cancelled;
    vi.useRealTimers();

    class Broken extends (f.options.Recorder as unknown as new (...args: unknown[]) => object) {
      static isTypeSupported = () => false;
      start() {
        throw new Error('NotSupportedError');
      }
    }
    const b = createRecorder({ ...f.options, Recorder: Broken as unknown as typeof MediaRecorder, chunks: createMemoryChunkStore() });
    await expect(b.start()).rejects.toThrow('NotSupportedError');
    await b.cancel();
  });

  it('records on when the state handler throws', async () => {
    const f = fakes();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const r = createRecorder({ ...f.options, chunks: createMemoryChunkStore(), onStateChange: () => {
      throw new Error('handler bug');
    } });
    await r.start();
    expect(r.state()).toBe('recording');
    await r.cancel();
    warn.mockRestore();
  });
});
