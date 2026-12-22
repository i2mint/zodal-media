/**
 * Getting recordings in: recognise an audio file (a phone's voice memo, a chat app's voice note)
 * and write it to a content sink. No DOM; the browser's answer to "can this play here" is asked
 * through an injectable `canPlayType`.
 *
 * The type is read from the file's first bytes, then from the type it declares, then from its
 * name: a file shared from a chat app often says nothing, or says it wrong. The two errors do
 * not cost the same (`IMPORT_ERROR_COSTS`), so a file that is audio but cannot play here is
 * still imported, with `playable: 'no'`.
 */

export const IMPORT_ERROR_COSTS = {
  'refuse a recording': 'high: what a person said is not in the app, and nothing later catches it',
  'keep a file that will not play': 'low: the bytes are kept, the app says it cannot play it here',
} as const;

export interface AudioFormat {
  ext: string;
  mimeType: string;
}

const FORMATS = {
  m4a: { ext: 'm4a', mimeType: 'audio/mp4' },
  mp3: { ext: 'mp3', mimeType: 'audio/mpeg' },
  aac: { ext: 'aac', mimeType: 'audio/aac' },
  wav: { ext: 'wav', mimeType: 'audio/wav' },
  ogg: { ext: 'ogg', mimeType: 'audio/ogg' },
  opus: { ext: 'opus', mimeType: 'audio/ogg; codecs=opus' },
  webm: { ext: 'webm', mimeType: 'audio/webm' },
  flac: { ext: 'flac', mimeType: 'audio/flac' },
  amr: { ext: 'amr', mimeType: 'audio/amr' },
  aiff: { ext: 'aiff', mimeType: 'audio/aiff' },
  caf: { ext: 'caf', mimeType: 'audio/x-caf' },
  '3gp': { ext: '3gp', mimeType: 'audio/3gpp' },
  amrwb: { ext: 'awb', mimeType: 'audio/amr-wb' },
  mka: { ext: 'mka', mimeType: 'audio/x-matroska' },
  wma: { ext: 'wma', mimeType: 'audio/x-ms-wma' },
  au: { ext: 'au', mimeType: 'audio/basic' },
  w64: { ext: 'w64', mimeType: 'audio/x-w64' },
  silk: { ext: 'silk', mimeType: 'audio/silk' },
  mov: { ext: 'mov', mimeType: 'video/quicktime' },
} as const satisfies Record<string, AudioFormat>;

/** Declared types and extensions that name one of `FORMATS`. */
const ALIASES: Record<string, keyof typeof FORMATS> = {
  'audio/mp4': 'm4a', 'audio/x-m4a': 'm4a', 'audio/m4a': 'm4a', 'video/mp4': 'm4a', mp4: 'm4a', m4b: 'm4a',
  'audio/mpeg': 'mp3', 'audio/mp3': 'mp3', 'audio/aac': 'aac', 'audio/wav': 'wav', 'audio/x-wav': 'wav',
  'audio/wave': 'wav', 'audio/ogg': 'ogg', 'application/ogg': 'ogg', oga: 'ogg', 'audio/opus': 'opus',
  'audio/webm': 'webm', 'video/webm': 'webm', 'audio/flac': 'flac', 'audio/x-flac': 'flac',
  'audio/amr': 'amr', 'audio/aiff': 'aiff', 'audio/x-aiff': 'aiff', aif: 'aiff', 'audio/x-caf': 'caf',
  'audio/3gpp': '3gp', 'audio/3gpp2': '3gp', 'video/3gpp': '3gp', '3g2': '3gp', 'audio/amr-wb': 'amrwb', awb: 'amrwb',
  'audio/x-matroska': 'mka', 'audio/x-ms-wma': 'wma', 'audio/basic': 'au', snd: 'au', 'video/quicktime': 'mov', qt: 'mov',
  slk: 'silk',
};

/** Bytes read to recognise a file: an Ogg page's codec header, and an MPEG frame and the next. */
export const SNIFF_BYTES = 8192;
/** `ftyp` brands of pictures, which share the container with m4a. */
const PICTURE_BRANDS = /^(heic|heix|heim|heis|hevc|hevm|hevx|mif1|mif2|msf1|avif|avis|jxl |crx )$/;

const ascii = (bytes: Uint8Array, from: number, to: number) => String.fromCharCode(...bytes.subarray(from, to));

/** The format a file's first bytes show, `'not-audio'` for a picture, or `null` when they do not say. */
export function sniffAudio(head: Uint8Array): AudioFormat | 'not-audio' | null {
  const at = (from: number, text: string) => ascii(head, from, from + text.length) === text;
  if (at(4, 'ftyp')) {
    const brand = ascii(head, 8, 12);
    if (PICTURE_BRANDS.test(brand)) return 'not-audio';
    return brand.startsWith('3g') ? FORMATS['3gp'] : FORMATS.m4a;
  }
  if (at(0, 'RIFF') || at(0, 'RF64') || at(0, 'BW64')) return at(8, 'WAVE') ? FORMATS.wav : 'not-audio';
  if (at(0, '\x30\x26\xb2\x75')) return FORMATS.wma;
  if (at(0, '.snd')) return FORMATS.au;
  if (at(0, 'riff\x2e\x91\xcf\x11')) return FORMATS.w64;
  if (at(0, '#!SILK') || at(1, '#!SILK')) return FORMATS.silk;
  if (at(0, 'OggS')) return ascii(head, 0, Math.min(head.length, 64)).includes('OpusHead') ? FORMATS.opus : FORMATS.ogg;
  // Matroska and WebM share the container; the header names which.
  if (at(0, '\x1a\x45\xdf\xa3')) return ascii(head, 0, Math.min(head.length, 64)).includes('matroska') ? FORMATS.mka : FORMATS.webm;
  if (at(0, 'fLaC')) return FORMATS.flac;
  if (at(0, '#!AMR')) return at(5, '-WB') ? FORMATS.amrwb : FORMATS.amr;
  if (at(0, 'FORM') && (at(8, 'AIFF') || at(8, 'AIFC'))) return FORMATS.aiff;
  if (at(0, 'caff')) return FORMATS.caf;
  // An ID3 tag may stand before AAC or anything else: look behind it, where it is in view.
  if (at(0, 'ID3')) {
    if (head.length < 10) return FORMATS.mp3;
    const size = ((head[6] & 0x7f) << 21) | ((head[7] & 0x7f) << 14) | ((head[8] & 0x7f) << 7) | (head[9] & 0x7f);
    const behind = sniffAudio(head.subarray(10 + size));
    return behind && behind !== 'not-audio' ? behind : FORMATS.mp3;
  }
  // UTF-16 text starts FF FE, which is also a Layer I frame's start: left to the type and name.
  if (head[0] === 0xff && head[1] === 0xfe) return null;
  if (isFrame(head, 0)) return frameFormat(head, 0);
  return null;
}

/** An MPEG frame header at `i`: 11 set bits, then a version, layer, bitrate and rate that exist. */
function isFrame(head: Uint8Array, i: number): boolean {
  if (head[i] !== 0xff || (head[i + 1] & 0xe0) !== 0xe0) return false;
  if ((head[i + 1] & 0x06) === 0) return (head[i + 1] & 0xf0) === 0xf0; // AAC's ADTS
  return (head[i + 1] & 0x18) !== 0x08 && (head[i + 2] & 0xf0) !== 0xf0 && (head[i + 2] & 0x0c) !== 0x0c;
}

const frameFormat = (head: Uint8Array, i: number): AudioFormat => ((head[i + 1] & 0x06) === 0 ? FORMATS.aac : FORMATS.mp3);

/**
 * A stream cut mid-frame or after junk: two frames of one kind, the second a frame's length on.
 * Only asked when nothing else names the file.
 */
function findFrames(head: Uint8Array): AudioFormat | null {
  for (let i = 1; i + 4 < head.length; i++) {
    if (!isFrame(head, i) || (head[i + 1] & 0x06) !== 0x02) continue; // layer III
    const mpeg1 = (head[i + 1] & 0x18) === 0x18;
    const kbps = (mpeg1 ? [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320] : [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160])[head[i + 2] >> 4];
    const hz = ([44100, 48000, 32000][(head[i + 2] >> 2) & 3] ?? 0) / (mpeg1 ? 1 : (head[i + 1] & 0x18) === 0x10 ? 2 : 4);
    if (!kbps || !hz) continue;
    const next = i + Math.floor(((mpeg1 ? 144 : 72) * kbps * 1000) / hz) + ((head[i + 2] >> 1) & 1);
    if (next + 4 < head.length && isFrame(head, next) && head[next + 1] === head[i + 1]) return FORMATS.mp3;
  }
  return null;
}

export type Playability = 'probably' | 'maybe' | 'no' | 'unknown';

export interface AudioInfo extends AudioFormat {
  name: string;
  size: number;
  /** When the file says it was last written, as an ISO string; often when it was recorded. */
  modifiedAt?: string;
  /** What this browser says it can do; `'unknown'` where it cannot be asked. */
  playable: Playability;
}

/** A `File`, or any blob with a name. */
export type AudioFile = Blob & { name?: string; lastModified?: number };

export class NotAudioError extends Error {
  constructor(name: string, why: string) {
    super(`${name || 'This file'} is not an audio file: ${why}.`);
    this.name = 'NotAudioError';
  }
}

export interface DescribeAudioOptions {
  /** `HTMLMediaElement.canPlayType`; default: a detached `<audio>` where there is a document. */
  canPlayType?: (mimeType: string) => string;
}

function browserCanPlayType(): ((mimeType: string) => string) | undefined {
  if (typeof document === 'undefined') return undefined;
  const audio = document.createElement('audio');
  return (mimeType) => audio.canPlayType(mimeType);
}

/** `modifiedAt`, when the time is one a date can hold. */
function modifiedAt(time: number | undefined): { modifiedAt?: string } {
  const date = new Date(time || NaN);
  return Number.isNaN(date.getTime()) ? {} : { modifiedAt: date.toISOString() };
}

/** What `file` is, or `NotAudioError` when nothing says it is audio. */
export async function describeAudio(file: AudioFile, options: DescribeAudioOptions = {}): Promise<AudioInfo> {
  const name = file.name ?? '';
  if (!file.size) throw new NotAudioError(name, 'it is empty');
  const head = new Uint8Array(await file.slice(0, SNIFF_BYTES).arrayBuffer());
  const sniffed = sniffAudio(head);
  if (sniffed === 'not-audio') throw new NotAudioError(name, 'its contents are a picture or other media');
  const declared = file.type.split(';')[0].trim().toLowerCase();
  const extension = /\.([a-z0-9]+)$/i.exec(name)?.[1].toLowerCase() ?? '';
  const known = (key: string): AudioFormat | undefined =>
    FORMATS[(Object.hasOwn(FORMATS, key) ? key : ALIASES[key]) as keyof typeof FORMATS];
  // An audio type this table does not list is kept as declared.
  const format =
    sniffed ??
    known(declared) ??
    known(extension) ??
    (declared.startsWith('audio/') ? { ext: extension, mimeType: declared } : null) ??
    findFrames(head);
  if (!format) throw new NotAudioError(name, 'its contents, type and name do not say it is one');
  const canPlayType = options.canPlayType ?? browserCanPlayType();
  const answer = canPlayType?.(format.mimeType);
  return {
    ...format,
    name,
    size: file.size,
    ...modifiedAt(file.lastModified),
    playable: answer === undefined ? 'unknown' : answer === 'probably' || answer === 'maybe' ? answer : 'no',
  };
}

/**
 * Where the bytes go: the `setContent` of a `@zodal/store` content provider. `DataProvider`
 * declares it optional, so a provider typed as that is passed once it is known to have one:
 * `{ setContent: provider.setContent!.bind(provider) }`.
 */
export interface AudioSink<Ref = unknown> {
  setContent(id: string, field: string, content: unknown, init?: { mimeType?: string }): Promise<Ref>;
}

export interface ImportAudioOptions<Ref> extends DescribeAudioOptions {
  sink: AudioSink<Ref>;
  /** The record the content belongs to. */
  id: string;
  /** Its content field. */
  field?: string;
}

export interface ImportedAudio<Ref> {
  info: AudioInfo;
  ref: Ref;
}

/** Recognises `file` and writes it to the sink under the recording's real type. */
export async function importAudio<Ref>(file: AudioFile, options: ImportAudioOptions<Ref>): Promise<ImportedAudio<Ref>> {
  const { sink, id, field = 'audio' } = options;
  const info = await describeAudio(file, options);
  // Typed as what it is, for a store that reads the blob's own type.
  const content = file.slice(0, file.size, info.mimeType);
  const ref = await sink.setContent(id, field, content, { mimeType: info.mimeType });
  return { info, ref };
}
