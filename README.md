# @zodal/media

Headless audio and media UI affordances for the zodal ecosystem: timed text (a transcript, song lyrics, subtitles) that follows the voice and plays from a tapped line, a seek-and-play that works on every engine, and a transport with a queue whose actions are commands.

```bash
pnpm add @zodal/media
# ./transport also needs zustand; ./commands also needs acture and zod; ./react needs react
```

## A transcript or lyrics panel in a few lines

```ts
import { createTimedText, createFollow, attachFollow } from '@zodal/media';

const audio = document.querySelector('audio')!;
const panel = document.querySelector('.lyrics') as HTMLElement;     // the list's own scroll box
const lines = [...panel.querySelectorAll('p')] as HTMLElement[];

const follow = createFollow({ resumeAfterMs: 4000 });                // lyrics: come back by itself
const view = attachFollow(panel, follow, { anchor: 0.35 });          // scrolls the panel only
const text = createTimedText(cues, audio, { follow });               // cues: [{start, end, text, words?}]

text.subscribe((now, before) => {
  lines[before.cue]?.classList.remove('on');
  lines[now.cue]?.classList.add('on');
  view.bring(lines[now.cue]);
});
lines.forEach((line, i) => line.addEventListener('click', () => text.tapCue(i)));
audio.addEventListener('timeupdate', text.tick);
audio.addEventListener('seeked', text.tick);
```

A transcript plays from a tapped line (the default). A lyrics panel whose player lives elsewhere passes `playOnTap: false` and only moves there. `createFollow()` without `resumeAfterMs` never comes back by itself: show a "Back to now" button that calls `follow.resume()`.

## In React

```tsx
import { TimedText } from '@zodal/media/react';

// `cues` must be stable between renders; the box around it needs a height.
<TimedText cues={cues} port={audio} anchor={0.35} />
```

Lines carry `data-on` on the current one and there is a "Back to now" button after a hand scroll; the styling is yours. `renderCue(cue, { current, word })` draws a line another way. `useTimedText` is the same without the markup; `useMediaState(player, select)` and `useSleepState(timer, select)` read the headless parts.

## What is in it

| Subpath | What |
|---|---|
| `./cues` | `cueAt` (with a 10 ms tolerance, and `gaps: true` for subtitles), `wordAt`, `cuesDuration`, `formatTime`. Pure. |
| `./vtt` | `parseWebVtt(text)`: a WebVTT (or SRT) file of captions or chapters as cues, with ids and voice-tag speakers. Pure. |
| `./segments` | `segmentsOf(cues)`: chapters where the `segment` number or speaker changes (`startsSegment` to decide otherwise), `segmentAt`, and `previousSegmentStart` (a CD player's) / `nextSegmentStart`. Pure; the three lookups also work on a WebVTT chapters file's cues as they are. |
| `./playback` | `seekThenPlay(el, t)` and `seekLanded(el)`: play from a chosen point, safely on Safari too (below). |
| `./follow` | `createFollow` (headless: following, finger-down hold, optional auto-resume) and `attachFollow` (one scroll container, never `scrollIntoView`). |
| `./timed-text` | `createTimedText(cues, port, options)`: the current cue and word, `tapCue`, `cancelHeldPlay`. |
| `./sleep` | `createSleepTimer(port)`: pause after listening minutes, at a media time or at the end, with a fade; `formatCountdown`, `SLEEP_MINUTES`. |
| `./end-mode` | `createEndPolicy()`: what plays when an item ends (stop, repeat one, in order, repeat all, shuffle) over the set playback started from; `END_MODE_INFO` holds the words and standard icons. |
| `./transport` | `createMediaPlayer(port)`: a zustand store with play, pause, seek, skip, rate, volume and a queue, over any `MediaPort`. |
| `./react` | `<TimedText>`, `useTimedText`, `useMediaState`, `useSleepState`. React 18 or later. |
| `./stretch` | `createBufferStemPlayer(ctx)`: several stems started together on one AudioContext, each with its own gain (`StemPlayer`). `createStretchStemPlayer(ctx, { stretch })` changes key and tempo apart through `signalsmith-stretch` (MIT), which your app loads and passes in, and falls back to the buffer player; `capabilities` say what it can do. |
| `./import` | `importAudio(file, { sink, id })`: recognise a voice memo or a chat app's voice note from its first bytes (m4a, mp3, ogg/opus, webm, wav, amr…), write it to a content sink (a `@zodal/store` content provider), and say whether this browser can play it. `describeAudio` without writing. Pure. |
| `./record` | `createRecorder({ sink, id })`: record the microphone, keep each chunk in IndexedDB as it arrives, write the whole take to the sink on `stop()`. After a killed tab, `listRecoverable()` and `recoverRecording(take, { sink })`. A locked phone stops the microphone; at most the last few seconds of a dead tab are lost. |
| `./commands` | `mediaCommands(player)`: the transport's actions as [acture](https://www.npmjs.com/package/acture) commands, continuous ones marked. |

The root export is the pure part (cues, vtt, segments, playback, follow, timed text), with no dependency at all; the transport and its commands come from their subpaths.

## A sleep timer

```ts
import { createSleepTimer, formatCountdown } from '@zodal/media';

const sleep = createSleepTimer(audio);              // listens to `timeupdate` itself
sleep.set({ kind: 'after', minutes: 15 });          // 15 minutes of listening (a pause stops the count)
sleep.set({ kind: 'at', seconds: 1260, label: 'end of chapter' });
sleep.set({ kind: 'end' });                          // the end of the item
sleep.subscribe((s) => chip.textContent = s.remainingMs == null ? 'Sleep' : formatCountdown(s.remainingMs));
```

It fades the volume over the last 10 s (`fadeMs`) and restores it after the pause, a cancel or an `extend(minutes)`. A seek past an `at` point ends the timer (`ended: 'passed'`) rather than pausing at once. `sleepCommands(timer)` in `./commands` gives `sleep.after`, `sleep.at`, `sleep.end`, `sleep.extend` and `sleep.cancel`.

## When an item ends

```ts
import { createEndPolicy, END_MODE_INFO, type EndMode } from '@zodal/media';

const policy = createEndPolicy();
let mode: EndMode = 'next';                         // persist it: a listener's choice survives a reload
audio.addEventListener('ended', () => {
  const d = policy.take(mode, listIds, currentId);  // the ids of the list playback started from
  if (d.kind === 'play') open(d.id);
  else if (d.kind === 'replay') { audio.currentTime = 0; audio.play(); }
});
upNext.textContent = describe(policy.peek(mode, listIds, currentId));   // the same decision, ahead
chip.textContent = END_MODE_INFO[mode].short;        // always the word beside the icon
```

One mode instead of a repeat button that cycles plus a shuffle toggle: `stop`, `repeat-one`, `next` (the default: in order, stop after the last), `repeat-all` and `shuffle` (each item once per round, never the one that just ended, endless). `END_MODE_INFO` gives each its label, short word, description and Material Symbols / Lucide icon names. `endModeCommands({ get, set })` in `./commands` gives `end.setMode` and `end.cycle`. The Media Session API has no repeat or shuffle action, so a lock screen cannot show it.

The transport's buttons follow the same set and mode. `policy.skip(mode, ids, current)` is Next (▶|): the next item in order ("Repeat this one" and "Stop after this one" do not trap it), wrapping under "Repeat all", the next of the round under "Shuffle", and `stop` at the end of the list (`peekSkip` tells a host to disable the button). `policy.back(mode, ids, current, position)` is Previous (|◀): it restarts the item past `PREVIOUS_RESTARTS_AFTER_S` (3 s, option `restartAfterS`), else goes to the item before (the one played before under "Shuffle", the last under "Repeat all" from the first), else restarts. `endModeCommands({ …, skip, back })` registers them as `end.skip` and `end.back`, which is what a lock screen's next and previous track should dispatch.

## The trap it closes: tapping a line after the end

In WebKit (Safari, and every browser on an iPhone or iPad), `el.currentTime = t; el.play()` on a media element that has *ended* starts from the end, which ends again at once, or from 0, because the seek has not landed when `play()` runs. Chromium and Firefox apply the seek first. It showed as "after the overview finished, tapping the transcript played it from the start" (2026-11-13). `seekThenPlay` reads whether the element had ended before seeking and, if its seek is still landing, plays on `seeked`; a pause meanwhile cancels it (an `AbortSignal`). `createTimedText` and `createMediaPlayer` use it. Measured in Playwright WebKit: 12 of 12 taps restarted at 0 before, 16 of 16 played from the line after.

## Where it comes from

It pools the fleet's copies of the same ideas: `@zodal/speech` (i2mint/zodal-speech: the transcript player of spoken overviews, whose `./media` seed became `./transport`), arioso's lyrics navigator (container scroll at 35 %, auto-resume, finger hold), and srtplay (gaps between subtitles). The name and scope were decided in media_hub's research (`@zodal/media`, with `@zodal/speech` kept as a preset; i2mint/zodal-speech#4). The timed-text wire model belongs to lacing (`AlignedTrackV1`); this package reads cues structurally.

Next: `./media-session` (lock-screen controls with `setPositionState`), `./waveform`, `./range` (loop, A–B), and `@zodal/speech` re-based on this package.

Part of [zodal](https://github.com/i2mint/zodal). MIT.
