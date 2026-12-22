import { describe, expect, it } from 'vitest';
import {
  nextSegmentStart,
  previousSegmentStart,
  segmentAt,
  segmentsOf,
  type SegmentableCue,
} from '../src/segments.js';
import { parseWebVtt } from '../src/vtt.js';

const cues: SegmentableCue[] = [
  { start: 0, end: 2, text: '[calm] Tide tables first.', speaker: 'Ana', segment: 0 },
  { start: 2, end: 4, text: 'High water is at noon.', speaker: 'Ana', segment: 0 },
  { start: 4, end: 9, text: 'And the wind?', speaker: 'Bo', segment: 0 },
  { start: 9, end: 12, text: 'Moving on to moorings.', speaker: 'Bo', segment: 1 },
];

describe('segmentsOf', () => {
  it('opens a segment on a new speaker or segment number, spanning to its last cue', () => {
    const s = segmentsOf(cues);
    expect(s.map((x) => [x.index, x.start, x.end, x.speaker, x.cue])).toEqual([
      [0, 0, 4, 'Ana', 0],
      [1, 4, 9, 'Bo', 2],
      [2, 9, 12, 'Bo', 3],
    ]);
    expect(s[0].lead).toBe('Tide tables first.');
  });

  it('has none when everything is one, unless one is asked for', () => {
    expect(segmentsOf(cues.slice(0, 2))).toEqual([]);
    expect(segmentsOf(cues.slice(0, 2), { minSegments: 1 })).toHaveLength(1);
    expect(segmentsOf([])).toEqual([]);
  });

  it('takes its own boundary rule', () => {
    const s = segmentsOf(cues, { startsSegment: (c, p) => c.segment !== p.segment });
    expect(s.map((x) => x.cue)).toEqual([0, 3]);
  });

  it('cuts a long lead at a word, and a single long word at the limit', () => {
    const opts = { leadChars: 10, minSegments: 1 };
    const lead = (text: string) => segmentsOf([{ start: 0, end: 1, text }], opts)[0].lead;
    expect(lead('one two three four')).toBe('one two…');
    expect(lead('abcde fghi jkl')).toBe('abcde fghi…');
    expect(lead('abcdefghijklmnop')).toBe('abcdefghij…');
    expect(lead('short')).toBe('short');
  });

  it('keeps the latest end when cues overlap', () => {
    const s = segmentsOf([{ start: 0, end: 10 }, { start: 2, end: 3 }], { minSegments: 1 });
    expect(s[0].end).toBe(10);
  });
});

describe('moving between segments', () => {
  const s = segmentsOf(cues);

  it('finds the segment playing, with the seek tolerance of cueAt', () => {
    expect(segmentAt(s, -1)).toBe(-1);
    expect(segmentAt(s, 5)).toBe(1);
    expect(segmentAt(s, 8.999)).toBe(2);
    expect(segmentAt([], 3)).toBe(-1);
  });

  it('goes to the next start, or null in the last', () => {
    expect(nextSegmentStart(s, -1)).toBe(0);
    expect(nextSegmentStart(s, 5)).toBe(9);
    expect(nextSegmentStart(s, 10)).toBeNull();
    expect(nextSegmentStart([], 0)).toBeNull();
  });

  it('goes back like a CD player', () => {
    expect(previousSegmentStart(s, 8)).toBe(4);
    expect(previousSegmentStart(s, 5)).toBe(0);
    expect(previousSegmentStart(s, 1)).toBe(0);
    expect(previousSegmentStart(s, -1)).toBe(0);
    expect(previousSegmentStart(s, 5, { graceS: 0.5 })).toBe(4);
  });

  it('works on the cues of a WebVTT chapters file as they are', () => {
    const chapters = parseWebVtt('WEBVTT\n\n00:00.000 --> 00:30.000\nIntro\n\n00:30.000 --> 01:00.000\nTides\n');
    expect(segmentAt(chapters, 45)).toBe(1);
    expect(previousSegmentStart(chapters, 31)).toBe(0);
  });
});
