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
  { start: 0, end: 3, text: '[warmly] Tide tables first.', speaker: 'Ana', segment: 0 },
  { start: 3, end: 5, text: 'High water is at noon.', speaker: 'Ana', segment: 0 },
  { start: 5, end: 11, text: 'And the wind?', speaker: 'Bo', segment: 0 },
  { start: 11, end: 15, text: 'Moving on to moorings.', speaker: 'Bo', segment: 1 },
];

describe('segmentsOf', () => {
  it('opens a segment on a new speaker or segment number, spanning to its last cue', () => {
    const s = segmentsOf(cues);
    expect(s.map((x) => [x.index, x.start, x.end, x.speaker, x.cue])).toEqual([
      [0, 0, 5, 'Ana', 0],
      [1, 5, 11, 'Bo', 2],
      [2, 11, 15, 'Bo', 3],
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

  it('hands its own rule the cue before, as it is', () => {
    class Cue {
      constructor(private from: number) {}
      get start() {
        return this.from;
      }
      get end() {
        return this.from + 1;
      }
      gapAfter(previous: Cue) {
        return this.start - previous.end;
      }
    }
    const s = segmentsOf([new Cue(0), new Cue(1), new Cue(9)], { startsSegment: (c, p) => c.gapAfter(p) > 2 });
    expect(s.map((x) => x.cue)).toEqual([0, 2]);
  });

  it('cuts a long lead at a word, and a single long word at the limit', () => {
    const opts = { leadChars: 10, minSegments: 1 };
    const lead = (text: string) => segmentsOf([{ start: 0, end: 1, text }], opts)[0].lead;
    expect(lead('one two three four')).toBe('one two…');
    expect(lead('abcde fghi jkl')).toBe('abcde…');
    expect(lead('abcdefghijklmnop')).toBe('abcdefghi…');
    expect(lead('a bcdefghijklmnop')).toBe('a bcdefgh…');
    expect(lead('🌊'.repeat(20))).toBe(`${'🌊'.repeat(9)}…`);
    expect(lead('short')).toBe('short');
  });

  it('keeps the latest end when cues overlap', () => {
    const s = segmentsOf([{ start: 0, end: 10 }, { start: 2, end: 3 }], { minSegments: 1 });
    expect(s[0].end).toBe(10);
  });
});

describe('cues that do not say everything', () => {
  it('goes on with the last speaker where a WebVTT line has no voice tag', () => {
    const vtt = parseWebVtt(
      'WEBVTT\n\n00:00.000 --> 00:02.000\n<v Ana>One\n\n00:02.000 --> 00:04.000\ntwo\n\n' +
        '00:04.000 --> 00:06.000\n<v Ana>three\n\n00:06.000 --> 00:08.000\n<v Bo>four\n',
    );
    expect(segmentsOf(vtt).map((x) => [x.speaker, x.cue])).toEqual([['Ana', 0], ['Bo', 3]]);
  });

  it('labels a segment that opens without words from its first words', () => {
    const s = segmentsOf([{ start: 0, end: 1, text: '[music]' }, { start: 2, end: 3, text: 'Good morning.' }], { minSegments: 1 });
    expect(s[0].lead).toBe('Good morning.');
  });

  it('gets past segments that start together', () => {
    const s = [{ start: 0, end: 5 }, { start: 5, end: 9 }, { start: 5.005, end: 8 }];
    expect(previousSegmentStart(s, 5.02)).toBe(0);
  });

  it('holds the grace boundary and gaps between segments', () => {
    const s = [{ start: 0, end: 1 }, { start: 10, end: 11 }];
    expect(previousSegmentStart(s, 13)).toBe(0);
    expect(previousSegmentStart(s, 13.001)).toBe(10);
    expect(segmentAt(s, 5)).toBe(0);
    expect(previousSegmentStart([], 500)).toBe(0);
  });
});

describe('moving between segments', () => {
  const s = segmentsOf(cues);

  it('finds the segment playing, with the seek tolerance of cueAt', () => {
    expect(segmentAt(s, -1)).toBe(-1);
    expect(segmentAt(s, 6)).toBe(1);
    expect(segmentAt(s, 10.999)).toBe(2);
    expect(segmentAt([], 3)).toBe(-1);
  });

  it('goes to the next start, or null in the last', () => {
    expect(nextSegmentStart(s, -1)).toBe(0);
    expect(nextSegmentStart(s, 6)).toBe(11);
    expect(nextSegmentStart(s, 12)).toBeNull();
    expect(nextSegmentStart([], 0)).toBeNull();
  });

  it('goes back like a CD player', () => {
    expect(previousSegmentStart(s, 9)).toBe(5);
    expect(previousSegmentStart(s, 6)).toBe(0);
    expect(previousSegmentStart(s, 1)).toBe(0);
    expect(previousSegmentStart(s, -1)).toBe(0);
    expect(previousSegmentStart(s, 6, { graceS: 0.5 })).toBe(5);
  });

  it('works on the cues of a WebVTT chapters file as they are', () => {
    const chapters = parseWebVtt('WEBVTT\n\n00:00.000 --> 00:30.000\nIntro\n\n00:30.000 --> 01:00.000\nTides\n');
    expect(segmentAt(chapters, 45)).toBe(1);
    expect(previousSegmentStart(chapters, 31)).toBe(0);
  });
});
