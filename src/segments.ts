/**
 * Chapters derived from cues: a new segment starts where a cue's `segment` number or its speaker
 * changes (or wherever `startsSegment` says). Pure, no DOM.
 *
 * For captions that carry their own chapters file, `parseWebVtt` already gives one cue per chapter,
 * and `segmentAt` and the previous/next functions work on those cues as they are.
 */
import { CUE_EPSILON_S, cueAt, type CueLike } from './cues.js';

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

/**
 * A new segment where the cue's `segment` or `speaker` differs from the one before. A cue that
 * does not say (no voice tag on a WebVTT line) goes on as before: as `segmentsOf`'s default rule,
 * it is given for `previous` the last values any cue said. (Called from your own rule, `previous`
 * is just the cue before, so an untagged one there counts as a change.)
 */
export function segmentOrSpeakerChanges(cue: SegmentableCue, previous: SegmentableCue): boolean {
  return (
    (cue.segment !== undefined && previous.segment !== cue.segment) ||
    (cue.speaker !== undefined && previous.speaker !== cue.speaker)
  );
}

/** A cue's text without a leading delivery tag such as `[warmly]`. */
function withoutDeliveryTag(text: string): string {
  return text.replace(/^\s*\[[^\]]*\]\s*/, '').trim();
}

export interface SegmentsOfOptions<C extends SegmentableCue = SegmentableCue> {
  /**
   * Whether `cue` opens a new segment after `previous`, the cue just before it. Default:
   * `segmentOrSpeakerChanges`, against the last speaker and segment any cue said.
   */
  startsSegment?: (cue: C, previous: C) => boolean;
  /** The longest `lead`, its `…` included; a longer text is cut, at a word when one is near. */
  leadChars?: number;
  /** Fewer segments than this and there are none: one chapter is not worth showing. */
  minSegments?: number;
}

/** The first words of `text` in at most `maxChars` code points, cut at a word boundary. */
function leadOf(text: string, maxChars: number): string {
  const chars = Array.from(text);
  if (chars.length <= maxChars) return text;
  // One place is the `…`'s. A boundary in the first half would leave too little to read.
  const room = Math.max(0, maxChars - 1);
  const cut = chars.slice(0, room + 1).join('');
  const atWord = cut.replace(/\s+\S*$/, '');
  const whole = atWord !== cut && Array.from(atWord).length * 2 >= room;
  return `${(whole ? atWord : chars.slice(0, room).join('')).trimEnd()}…`;
}

/** The segments of `cues` (in time order). Empty when there are fewer than `minSegments`. */
export function segmentsOf<C extends SegmentableCue>(
  cues: readonly C[],
  options: SegmentsOfOptions<C> = {},
): Segment[] {
  const { startsSegment, leadChars = DEFAULT_LEAD_CHARS, minSegments = 2 } = options;
  const out: Segment[] = [];
  // What the cues so far last said, for the default rule.
  let known: SegmentableCue = { start: 0, end: 0 };
  cues.forEach((cue, i) => {
    const lead = leadOf(withoutDeliveryTag(cue.text ?? ''), leadChars);
    const open = out[out.length - 1];
    const starts = i === 0 || (startsSegment ? startsSegment(cue, cues[i - 1]) : segmentOrSpeakerChanges(cue, known));
    if (starts) {
      out.push({ index: out.length, start: cue.start, end: cue.end, speaker: cue.speaker ?? known.speaker ?? '', lead, cue: i });
    } else {
      open.end = Math.max(open.end, cue.end);
      open.lead ||= lead; // a segment opening on `[music]` is labelled by its first words
      open.speaker ||= cue.speaker ?? '';
    }
    known = { start: cue.start, end: cue.end, speaker: cue.speaker ?? known.speaker, segment: cue.segment ?? known.segment };
  });
  return out.length >= minSegments ? out : [];
}

/** The index of the segment playing at `time`: the last one (in time order) that has started, or -1. */
export function segmentAt(segments: readonly CueLike[], time: number): number {
  return cueAt(segments, time);
}

/**
 * Where "previous chapter" goes, as on a CD player: the start of the current one when more than
 * `graceS` into it, else the start of the one before. 0 before the first, and with no segments
 * (so it restarts the item). `segments` are in time order, here and for the two other lookups.
 */
export function previousSegmentStart(
  segments: readonly CueLike[],
  time: number,
  { graceS = DEFAULT_PREVIOUS_GRACE_S }: { graceS?: number } = {},
): number {
  let i = segmentAt(segments, time);
  if (i < 0) return 0;
  const { start } = segments[i];
  if (time - start > graceS) return start;
  // Segments that start together (two voices at once) are one place to go back from.
  while (i > 0 && segments[i].start >= start - CUE_EPSILON_S) i--;
  return segments[i].start;
}

/** Where "next chapter" goes, or `null` in the last one. */
export function nextSegmentStart(segments: readonly CueLike[], time: number): number | null {
  const next = segmentAt(segments, time) + 1;
  return next < segments.length ? segments[next].start : null;
}
