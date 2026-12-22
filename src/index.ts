/**
 * `@zodal/media`: the fleet's audio and media UI affordances, headless first.
 *
 * - `./cues`: timed text looked up by time (`cueAt`, `wordAt`, `formatTime`).
 * - `./vtt`: `parseWebVtt`, WebVTT or SRT captions and chapters to cues.
 * - `./segments`: chapters derived from cues, and previous/next chapter.
 * - `./playback`: `seekThenPlay`, playing from a chosen point safely on every engine.
 * - `./follow`: keep the current line in view until a person scrolls, scrolling one container.
 * - `./timed-text`: a timed text over a media port: current cue and word, tap a line.
 * - `./sleep`: a sleep timer: pause after listening minutes or at a point, with a fade.
 * - `./end-mode`: what plays when an item ends (stop, repeat one, in order, repeat all, shuffle).
 * - `./transport`: a headless player with a queue over any `MediaPort`.
 * - `./stretch`: synchronised stems (`StemPlayer`) on one AudioContext.
 * - `./import`: recognise an audio file and write it to a content sink.
 * - `./record`: record in the page, surviving a killed tab.
 * - `./commands`: the transport's and the sleep timer's actions as acture commands (needs `acture` and `zod`).
 *
 * - `./react`: `<TimedText>`, `useTimedText`, `useMediaState`, `useSleepState` (needs `react`).
 *
 * The root re-exports the pure parts (cues, vtt, segments, playback, follow, timed text, sleep, end mode, import): no zustand, acture or
 * zod. Import the transport, the stems, the commands and the React
 * bindings from their subpaths.
 */
export * from './cues.js';
export * from './vtt.js';
export * from './segments.js';
export * from './playback.js';
export * from './follow.js';
export * from './timed-text.js';
export * from './sleep.js';
export * from './end-mode.js';
export * from './import.js';
export * from './record.js';
