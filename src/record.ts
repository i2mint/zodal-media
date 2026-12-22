/**
 * Record audio in the page, keeping what was said when the tab dies.
 *
 * The browser's `MediaRecorder` hands over a chunk every few seconds, and each is written to a
 * {@link ChunkStore} (IndexedDB by default) as it arrives. `stop()` writes the whole take to the
 * sink and only then clears the chunks, so a failed upload loses nothing either. After a crash,
 * {@link listRecoverable} names the takes left behind and {@link recoverRecording} sends one on.
 *
 * Limits: a phone that locks its screen stops the microphone (a wake lock holds it open where the
 * browser has one); at most the last `timesliceMs` of a killed tab are lost.
 *
 * Seams: `chunks`, `media`, `Recorder`, `locks`, `wakeLock`.
 */
import { importAudio, type AudioSink, type ImportedAudio } from './import.js';

/** One take: where it was going, and how to read its chunks. */
export interface Take {
  takeId: string;
  /** The record and field the audio belongs to. */
  id: string;
  field: string;
  mimeType: string;
  startedAt: string;
}

/** Where a take's chunks wait until the sink has the whole of it. */
export interface ChunkStore {
  begin(take: Take): Promise<void>;
  append(takeId: string, seq: number, chunk: Blob): Promise<void>;
  takes(): Promise<Take[]>;
  /** The chunks by their numbers, in order. */
  read(takeId: string): Promise<{ seq: number; chunk: Blob }[]>;
  remove(takeId: string): Promise<void>;
}

export function createMemoryChunkStore(): ChunkStore {
  const takes = new Map<string, { take: Take; chunks: Map<number, Blob> }>();
  return {
    begin: async (take) => void takes.set(take.takeId, { take, chunks: new Map() }),
    append: async (takeId, seq, chunk) => void takes.get(takeId)?.chunks.set(seq, chunk),
    takes: async () => [...takes.values()].map((t) => t.take),
    read: async (takeId) => [...(takes.get(takeId)?.chunks ?? [])].sort((a, b) => a[0] - b[0]).map(([seq, chunk]) => ({ seq, chunk })),
    remove: async (takeId) => void takes.delete(takeId),
  };
}

const TAKES = 'takes';
const CHUNKS = 'chunks';

/** Chunks in IndexedDB: they outlive the tab. */
export function createIndexedDbChunkStore({ name = 'zodal-media-takes', indexedDB = globalThis.indexedDB } = {}): ChunkStore {
  let opening: Promise<IDBDatabase> | undefined;
  const open = () =>
    (opening ??= new Promise<IDBDatabase>((resolve, reject) => {
      if (!indexedDB) return reject(new Error('This browser has no IndexedDB to keep a recording in.'));
      const request = indexedDB.open(name, 1);
      request.onupgradeneeded = () => {
        request.result.createObjectStore(TAKES, { keyPath: 'takeId' });
        request.result.createObjectStore(CHUNKS, { keyPath: ['takeId', 'seq'] });
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    }).catch((error) => {
      opening = undefined; // try again next time
      throw error;
    }));

  /** Runs `work` in one transaction and resolves when it is committed. */
  async function transact<T>(mode: IDBTransactionMode, work: (tx: IDBTransaction) => IDBRequest<T> | void): Promise<T> {
    const db = await open();
    return new Promise<T>((resolve, reject) => {
      const tx = db.transaction([TAKES, CHUNKS], mode);
      const request = work(tx);
      tx.oncomplete = () => resolve(request?.result as T);
      tx.onerror = tx.onabort = () => reject(tx.error);
    });
  }
  const of = (takeId: string) => IDBKeyRange.bound([takeId, 0], [takeId, Number.MAX_SAFE_INTEGER]);

  return {
    begin: (take) => transact('readwrite', (tx) => void tx.objectStore(TAKES).put(take)),
    append: (takeId, seq, chunk) => transact('readwrite', (tx) => void tx.objectStore(CHUNKS).put({ takeId, seq, chunk })),
    takes: () => transact<Take[]>('readonly', (tx) => tx.objectStore(TAKES).getAll()),
    read: (takeId) => transact<{ seq: number; chunk: Blob }[]>('readonly', (tx) => tx.objectStore(CHUNKS).getAll(of(takeId))),
    remove: (takeId) =>
      transact('readwrite', (tx) => {
        tx.objectStore(TAKES).delete(takeId);
        tx.objectStore(CHUNKS).delete(of(takeId));
      }),
  };
}

/** The part of the Web Locks API used to tell a take in progress from one left behind. */
export type Locks = Pick<LockManager, 'request' | 'query'>;

const lockName = (takeId: string) => `zodal-media:take:${takeId}`;

/** Holds the take's lock until the returned function is called (or the tab dies). */
function hold(locks: Locks | undefined, takeId: string): Promise<() => void> {
  if (!locks) return Promise.resolve(() => {});
  return new Promise((granted) => {
    void locks.request(lockName(takeId), () => new Promise<void>((release) => granted(release)));
  });
}

export const RECORDING_MIME_TYPES = ['audio/webm;codecs=opus', 'audio/mp4', 'audio/ogg;codecs=opus', 'audio/webm'] as const;

export interface RecorderOptions<Ref> {
  sink: AudioSink<Ref>;
  /** The record the audio belongs to. */
  id: string;
  field?: string;
  chunks?: ChunkStore;
  /** How often a chunk is written: what a killed tab loses at most. */
  timesliceMs?: number;
  /** Preferred containers, first supported wins. */
  mimeTypes?: readonly string[];
  media?: Pick<MediaDevices, 'getUserMedia'>;
  Recorder?: typeof MediaRecorder;
  locks?: Locks;
  wakeLock?: Pick<WakeLock, 'request'>;
  /** A chunk could not be kept: the take goes on, but would not survive the tab. */
  onStorageError?: (error: unknown) => void;
}

export type RecorderState = 'idle' | 'starting' | 'recording' | 'paused' | 'stopped';

export interface AudioRecorder<Ref> {
  state(): RecorderState;
  /** Asks for the microphone and records. One take per recorder. */
  start(): Promise<void>;
  pause(): void;
  resume(): void;
  /** Writes the take to the sink. On failure the take stays recoverable, and `stop` can be retried. */
  stop(): Promise<ImportedAudio<Ref>>;
  /** Gives the take up: nothing is written, nothing is kept. */
  cancel(): Promise<void>;
}

export function createRecorder<Ref>(options: RecorderOptions<Ref>): AudioRecorder<Ref> {
  const {
    sink,
    id,
    field = 'audio',
    chunks = createIndexedDbChunkStore(),
    timesliceMs = 5000,
    mimeTypes = RECORDING_MIME_TYPES,
    media = globalThis.navigator?.mediaDevices,
    Recorder = globalThis.MediaRecorder,
    locks = globalThis.navigator?.locks,
    wakeLock = globalThis.navigator?.wakeLock,
    onStorageError = (error) => console.warn('Recording chunk not kept:', error),
  } = options;

  const takeId = globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  // Kept in memory too: a full or missing store costs crash safety, never the take.
  const parts: Blob[] = [];
  let state: RecorderState = 'idle';
  let cancelled = false;
  let recorder: MediaRecorder | undefined;
  let take: Take | undefined;
  let written: Promise<void> = Promise.resolve();
  let ended: Promise<void> = Promise.resolve();
  let release = () => {};
  let sentinel: WakeLockSentinel | undefined;
  let stopping: Promise<ImportedAudio<Ref>> | undefined;

  const keep = (work: () => Promise<void>) => {
    written = written.then(work).catch(onStorageError);
  };
  const awake = () => {
    if (state !== 'recording' && state !== 'paused') return;
    if (globalThis.document?.visibilityState === 'hidden') return;
    wakeLock?.request('screen').then(
      (s) => (state === 'recording' || state === 'paused' ? (sentinel = s) : void s.release()),
      () => {}, // refused (low battery): recording goes on
    );
  };
  const letSleep = () => {
    globalThis.document?.removeEventListener('visibilitychange', awake);
    void sentinel?.release().catch(() => {});
    sentinel = undefined;
  };

  async function start(): Promise<void> {
    if (state !== 'idle') throw new Error(`This recorder is ${state}: make a new one for another take.`);
    if (!media || !Recorder) throw new Error('This browser cannot record sound. Use a recent browser over https or localhost.');
    state = 'starting';
    let stream: MediaStream | undefined;
    const free = () => stream?.getTracks().forEach((t) => t.stop());
    try {
      stream = await media.getUserMedia({ audio: true });
      if (cancelled) return free();
      const preferred = mimeTypes.find((m) => Recorder.isTypeSupported?.(m));
      recorder = new Recorder(stream, preferred ? { mimeType: preferred } : undefined);
      release = await hold(locks, takeId);
      take = { takeId, id, field, mimeType: recorder.mimeType || preferred || '', startedAt: new Date().toISOString() };
      const begun = take;
      keep(() => chunks.begin(begun));
      recorder.ondataavailable = ({ data }) => {
        if (!data.size || cancelled) return;
        const seq = parts.push(data) - 1;
        // A recorder may only name its type once it has data.
        if (!begun.mimeType && data.type) {
          begun.mimeType = data.type;
          keep(() => chunks.begin(begun));
        }
        keep(() => chunks.append(takeId, seq, data));
      };
      // Also reached when the browser stops by itself (microphone unplugged, a phone call).
      ended = new Promise((resolve) => {
        recorder!.onstop = () => {
          state = 'stopped';
          letSleep();
          free();
          resolve();
        };
      });
      recorder.start(timesliceMs);
      state = 'recording';
      globalThis.document?.addEventListener('visibilitychange', awake);
      awake();
    } catch (error) {
      free();
      release();
      state = 'idle';
      throw error;
    }
  }

  async function finish(): Promise<ImportedAudio<Ref>> {
    if (recorder!.state !== 'inactive') recorder!.stop();
    await ended;
    await written;
    const done = await send(parts, take!, sink);
    await chunks.remove(takeId).catch(onStorageError);
    release();
    return done;
  }

  return {
    state: () => state,
    start,
    pause() {
      if (state !== 'recording') return;
      recorder!.pause();
      state = 'paused';
    },
    resume() {
      if (state !== 'paused') return;
      recorder!.resume();
      state = 'recording';
    },
    stop() {
      if (!take || cancelled) return Promise.reject(new Error('Nothing is being recorded.'));
      return (stopping ??= finish().catch((error) => {
        stopping = undefined; // the chunks are kept: stop again, or recover later
        throw error;
      }));
    },
    async cancel() {
      cancelled = true;
      if (recorder && recorder.state !== 'inactive') recorder.stop();
      await ended;
      state = 'stopped';
      await written;
      if (take) await chunks.remove(takeId);
      release();
    },
  };
}

function send<Ref>(parts: Blob[], take: Take, sink: AudioSink<Ref>): Promise<ImportedAudio<Ref>> {
  if (!parts.length) return Promise.reject(new Error('Nothing was recorded.'));
  const blob = new Blob(parts, { type: take.mimeType });
  return importAudio(blob, { sink, id: take.id, field: take.field });
}

/** The takes left behind: kept, and not being recorded by any open tab (where locks can tell). */
export async function listRecoverable({
  chunks = createIndexedDbChunkStore(),
  locks = globalThis.navigator?.locks,
}: { chunks?: ChunkStore; locks?: Locks } = {}): Promise<Take[]> {
  const takes = await chunks.takes();
  const held = new Set((await locks?.query())?.held?.map((l) => l.name));
  return takes.filter((t) => !held.has(lockName(t.takeId)));
}

/**
 * Sends a take left behind to the sink, then clears it. Only the unbroken run from the first
 * chunk is used: a container cannot be read past a hole, or without its first chunk.
 */
export async function recoverRecording<Ref>(
  take: Take,
  { sink, chunks = createIndexedDbChunkStore() }: { sink: AudioSink<Ref>; chunks?: ChunkStore },
): Promise<ImportedAudio<Ref>> {
  const kept = await chunks.read(take.takeId);
  const hole = kept.findIndex((c, i) => c.seq !== i);
  const done = await send(kept.slice(0, hole < 0 ? kept.length : hole).map((c) => c.chunk), take, sink);
  await chunks.remove(take.takeId);
  return done;
}
