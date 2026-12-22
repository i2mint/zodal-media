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
} as const satisfies Record<string, AudioFormat>;

/** Declared types and extensions that name one of `FORMATS`. */
const ALIASES: Record<string, keyof typeof FORMATS> = {
  'audio/mp4': 'm4a', 'audio/x-m4a': 'm4a', 'audio/m4a': 'm4a', 'video/mp4': 'm4a', mp4: 'm4a', m4b: 'm4a',
  'audio/mpeg': 'mp3', 'audio/mp3': 'mp3', 'audio/aac': 'aac', 'audio/wav': 'wav', 'audio/x-wav': 'wav',
  'audio/wave': 'wav', 'audio/ogg': 'ogg', 'application/ogg': 'ogg', oga: 'ogg', 'audio/opus': 'opus',
  'audio/webm': 'webm', 'video/webm': 'webm', 'audio/flac': 'flac', 'audio/x-flac': 'flac',
  'audio/amr': 'amr', 'audio/aiff': 'aiff', 'audio/x-aiff': 'aiff', aif: 'aiff', 'audio/x-caf': 'caf',
  'audio/3gpp': '3gp', 'audio/3gpp2': '3gp', 'video/3gpp': '3gp', '3g2': '3gp',
};

/** Bytes read to recognise a file: enough for an Ogg page's codec header. */
export const SNIFF_BYTES = 64;
/** `ftyp` brands of pictures, which share the container with m4a. */
const PICTURE_BRANDS = /^(heic|heix|hevc|mif1|msf1|avif|avis|crx )$/;

const ascii = (bytes: Uint8Array, from: number, to: number) => String.fromCharCode(...bytes.subarray(from, to));

/** The format a file's first bytes show, `'not-audio'` for a picture, or `null` when they do not say. */
export function sniffAudio(head: Uint8Array): AudioFormat | 'not-audio' | null {
  const at = (from: number, text: string) => ascii(head, from, from + text.length) === text;
  if (at(4, 'ftyp')) {
    const brand = ascii(head, 8, 12);
    if (PICTURE_BRANDS.test(brand)) return 'not-audio';
    return brand.startsWith('3g') ? FORMATS['3gp'] : FORMATS.m4a;
  }
  if (at(0, 'RIFF')) return at(8, 'WAVE') ? FORMATS.wav : 'not-audio';
  if (at(0, 'OggS')) return ascii(head, 0, head.length).includes('OpusHead') ? FORMATS.opus : FORMATS.ogg;
  if (at(0, '\x1a\x45\xdf\xa3')) return FORMATS.webm;
  if (at(0, 'fLaC')) return FORMATS.flac;
  if (at(0, '#!AMR')) return FORMATS.amr;
  if (at(0, 'FORM') && (at(8, 'AIFF') || at(8, 'AIFC'))) return FORMATS.aiff;
  if (at(0, 'caff')) return FORMATS.caf;
  if (at(0, 'ID3')) return FORMATS.mp3;
  // An MPEG frame header: 11 set bits, then the layer. Layer 00 is AAC's ADTS.
  if (head[0] === 0xff && (head[1] & 0xe0) === 0xe0) return (head[1] & 0x06) === 0 ? FORMATS.aac : FORMATS.mp3;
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

/** What `file` is, or `NotAudioError` when nothing says it is audio. */
export async function describeAudio(file: AudioFile, options: DescribeAudioOptions = {}): Promise<AudioInfo> {
  const name = file.name ?? '';
  if (!file.size) throw new NotAudioError(name, 'it is empty');
  const sniffed = sniffAudio(new Uint8Array(await file.slice(0, SNIFF_BYTES).arrayBuffer()));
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
    (declared.startsWith('audio/') ? { ext: extension, mimeType: declared } : null);
  if (!format) throw new NotAudioError(name, 'its contents, type and name do not say it is one');
  const canPlayType = options.canPlayType ?? browserCanPlayType();
  const answer = canPlayType?.(format.mimeType);
  return {
    ...format,
    name,
    size: file.size,
    ...(file.lastModified ? { modifiedAt: new Date(file.lastModified).toISOString() } : {}),
    playable: answer === undefined ? 'unknown' : answer === 'probably' || answer === 'maybe' ? answer : 'no',
  };
}

/**
 * Where the bytes go: the part of a `@zodal/store` `DataProvider` this uses, so a content
 * provider is a sink as it is.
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
  const ref = await sink.setContent(id, field, file, { mimeType: info.mimeType });
  return { info, ref };
}
