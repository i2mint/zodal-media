/**
 * Chapters derived from cues: a new segment starts where a cue's `segment` number or its speaker
 * changes (or wherever `startsSegment` says). Pure, no DOM.
 *
 * For captions that carry their own chapters file, `parseWebVtt` already gives one cue per chapter,
 * and `segmentAt` and the previous/next functions work on those cues as they are.
 */
import { cueAt, type CueLike } from './cues.js';

/** A cue that may say who speaks it and which part it belongs to. */
export interface SegmentableCue extends CueLike {
  speaker?: string;
  segment?: number | string;
}

export interface Segment {
  index: number;
  start: number;
  end: number;
  speaker: string;
  /** The opening words of the segment, for its label. */
  lead: string;
  /** Index of the segment's first cue. */
  cue: number;
}

export const DEFAULT_LEAD_CHARS = 90;
export const DEFAULT_PREVIOUS_GRACE_S = 3;

/** A new segment where the cue's `segment` or `speaker` differs from the one before. */
export function segmentOrSpeakerChanges(cue: SegmentableCue, previous: SegmentableCue): boolean {
  return previous.segment !== cue.segment || previous.speaker !== cue.speaker;
}

/** A cue's text without a leading delivery tag such as `[curious]`. */
export function withoutDeliveryTag(text: string): string {
  return text.replace(/^\s*\[[^\]]*\]\s*/, '').trim();
}

export interface SegmentsOfOptions<C extends SegmentableCue = SegmentableCue> {
  /** Whether `cue` opens a new segment after `previous`. Default: `segment` or `speaker` changed. */
  startsSegment?: (cue: C, previous: C) => boolean;
  /** The longest `lead`; a longer one is cut at a word and ends with `…`. */
  leadChars?: number;
  /** Fewer segments than this and there are none: one chapter is not worth showing. */
  minSegments?: number;
}

/** The first words of `text`, cut at a word boundary. */
function leadOf(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const cut = text.slice(0, maxChars + 1);
  const atWord = /\s/.test(cut) ? cut.replace(/\s+\S*$/, '') : cut.slice(0, maxChars);
  return `${atWord.trimEnd()}…`;
}

/** The segments of `cues` (in time order). Empty when there are fewer than `minSegments`. */
export function segmentsOf<C extends SegmentableCue>(
  cues: readonly C[],
  options: SegmentsOfOptions<C> = {},
): Segment[] {
  const { startsSegment = segmentOrSpeakerChanges, leadChars = DEFAULT_LEAD_CHARS, minSegments = 2 } = options;
  const out: Segment[] = [];
  cues.forEach((cue, i) => {
    if (i === 0 || startsSegment(cue, cues[i - 1])) {
      out.push({
        index: out.length,
        start: cue.start,
        end: cue.end,
        speaker: cue.speaker ?? '',
        lead: leadOf(withoutDeliveryTag(cue.text ?? ''), leadChars),
        cue: i,
      });
    } else {
      const open = out[out.length - 1];
      open.end = Math.max(open.end, cue.end);
    }
  });
  return out.length >= minSegments ? out : [];
}

/** The index of the segment playing at `time`: the last one that has started, or -1. */
export function segmentAt(segments: readonly CueLike[], time: number): number {
  return cueAt(segments, time);
}

/**
 * Where "previous chapter" goes, as on a CD player: the start of the current one when more than
 * `graceS` into it, else the start of the one before. 0 before the first.
 */
export function previousSegmentStart(
  segments: readonly CueLike[],
  time: number,
  { graceS = DEFAULT_PREVIOUS_GRACE_S }: { graceS?: number } = {},
): number {
  const i = segmentAt(segments, time);
  if (i < 0) return 0;
  if (i === 0 || time - segments[i].start > graceS) return segments[i].start;
  return segments[i - 1].start;
}

/** Where "next chapter" goes, or `null` in the last one. */
export function nextSegmentStart(segments: readonly CueLike[], time: number): number | null {
  const next = segmentAt(segments, time) + 1;
  return next < segments.length ? segments[next].start : null;
}
