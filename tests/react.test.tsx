import { act, StrictMode, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { TimedText, useMediaState, useSleepState, type TimedTextProps } from '../src/react.js';
import { createSleepTimer } from '../src/sleep.js';
import { createMediaPlayer } from '../src/transport.js';

const cues = [
  { start: 0, end: 2, text: 'Tide tables first.' },
  { start: 2, end: 4, text: 'High water is at noon.' },
  { start: 4, end: 6, text: 'Then the moorings.' },
];

/** A media element's part, as an event target. */
function fakeAudio() {
  const audio = Object.assign(new EventTarget(), {
    currentTime: 0,
    duration: 6,
    paused: true,
    playbackRate: 1,
    volume: 1,
    play: vi.fn(async () => {
      audio.paused = false;
      audio.dispatchEvent(new Event('play'));
    }),
    pause: () => {
      audio.paused = true;
    },
    at(t: number) {
      audio.currentTime = t;
      audio.dispatchEvent(new Event('timeupdate'));
    },
  });
  return audio;
}

beforeAll(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});

let root: Root | null = null;
let host: HTMLElement;
function mount(node: ReactNode) {
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
  act(() => root!.render(<StrictMode>{node}</StrictMode>));
}
afterEach(() => {
  vi.restoreAllMocks();
  act(() => root?.unmount());
  root = null;
  host?.remove();
});

const lines = () => [...host.querySelectorAll<HTMLElement>('[data-cue]')];
const lit = () => lines().findIndex((l) => l.dataset.on === 'true');
const view = (props: Partial<TimedTextProps> & { port: ReturnType<typeof fakeAudio> }) => (
  <TimedText cues={cues} {...props} />
);

describe('<TimedText>', () => {
  it('lights the line being heard as the port moves', () => {
    const audio = fakeAudio();
    mount(view({ port: audio }));
    expect(lines().map((l) => l.textContent)).toEqual(cues.map((c) => c.text));
    act(() => audio.at(2.5));
    expect(lit()).toBe(1);
    act(() => audio.at(5));
    expect(lit()).toBe(2);
  });

  it('starts on the line the port is already at', () => {
    const audio = fakeAudio();
    audio.currentTime = 4.5;
    mount(view({ port: audio }));
    expect(lit()).toBe(2);
  });

  it('plays from a tapped line, by click and by keyboard', async () => {
    const audio = fakeAudio();
    mount(view({ port: audio }));
    await act(async () => lines()[2].click());
    expect(audio.currentTime).toBe(4);
    expect(audio.play).toHaveBeenCalledTimes(1);
    expect(lit()).toBe(2);
    audio.paused = true;
    await act(async () => {
      lines()[1].dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true, cancelable: true }));
    });
    expect(audio.currentTime).toBe(2);
  });

  it('only moves with playOnTap false', async () => {
    const audio = fakeAudio();
    mount(view({ port: audio, playOnTap: false }));
    await act(async () => lines()[1].click());
    expect(audio.currentTime).toBe(2);
    expect(audio.play).not.toHaveBeenCalled();
  });

  it('stops following on a hand scroll, and comes back by the button', () => {
    const audio = fakeAudio();
    mount(view({ port: audio }));
    const list = host.querySelector<HTMLElement>('[role="region"]')!;
    const scrollTo = vi.fn();
    list.scrollTo = scrollTo as unknown as typeof list.scrollTo;
    expect(host.querySelector('[data-back-to-now]')).toBeNull();
    // Past the list's own scroll, which a hand scroll is not told apart from.
    const later = Date.now() + 10_000;
    vi.spyOn(Date, 'now').mockReturnValue(later);
    act(() => {
      list.dispatchEvent(new Event('wheel'));
    });
    act(() => audio.at(3));
    expect(scrollTo).not.toHaveBeenCalled();
    act(() => host.querySelector<HTMLButtonElement>('[data-back-to-now]')!.click());
    expect(scrollTo).toHaveBeenCalled();
    expect(host.querySelector('[data-back-to-now]')).toBeNull();
  });

  it('renders its own line content and hands it the word', () => {
    const audio = fakeAudio();
    const words = [{ start: 0, end: 2, text: 'a b', words: [[0, 1, 'a'], [1, 2, 'b']] as [number, number, string][] }];
    mount(<TimedText cues={words} port={audio} renderCue={(c, s) => `${c.text}:${s.word}`} />);
    act(() => audio.at(1.5));
    expect(lines()[0].textContent).toBe('a b:1');
  });

  it('stops listening when unmounted', () => {
    const audio = fakeAudio();
    const off = vi.spyOn(audio, 'removeEventListener');
    mount(view({ port: audio }));
    off.mockClear();
    act(() => root!.unmount());
    root = null;
    expect(off.mock.calls.map((c) => c[0])).toEqual(expect.arrayContaining(['timeupdate', 'seeked', 'play']));
  });
});

describe('<TimedText> with a host that is not careful', () => {
  it('leaves a link in a line alone', async () => {
    const audio = fakeAudio();
    mount(<TimedText cues={cues} port={audio} renderCue={(c) => <a href="#x">{c.text}</a>} />);
    const link = lines()[1].querySelector('a')!;
    await act(async () => {
      link.click();
      link.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    });
    expect(audio.currentTime).toBe(0);
    expect(audio.play).not.toHaveBeenCalled();
  });

  it('does not scroll again for a cues array re-made with the same lines', () => {
    const audio = fakeAudio();
    const render = () => <TimedText cues={cues.map((c) => ({ ...c }))} port={audio} />;
    mount(render());
    const list = host.querySelector<HTMLElement>('[role="region"]')!;
    const scrollTo = vi.fn();
    list.scrollTo = scrollTo as unknown as typeof list.scrollTo;
    act(() => root!.render(<StrictMode>{render()}</StrictMode>));
    expect(scrollTo).not.toHaveBeenCalled();
    act(() => audio.at(3));
    expect(scrollTo).toHaveBeenCalledTimes(1);
  });

  it('keeps a play held for its seek when the cues array is re-made', async () => {
    const audio = Object.assign(fakeAudio(), { ended: true, seeking: true });
    const render = () => <StrictMode><TimedText cues={cues.map((c) => ({ ...c }))} port={audio} /></StrictMode>;
    mount(render().props.children);
    await act(async () => lines()[1].click());
    expect(audio.play).not.toHaveBeenCalled();
    act(() => root!.render(render()));
    await act(async () => {
      audio.seeking = false;
      audio.dispatchEvent(new Event('seeked'));
    });
    expect(audio.play).toHaveBeenCalledTimes(1);
  });
});

describe('hooks', () => {
  it('useMediaState follows the player', () => {
    const audio = fakeAudio();
    const player = createMediaPlayer(audio);
    function Rate() {
      return <b>{useMediaState(player, (s) => s.rate)}</b>;
    }
    mount(<Rate />);
    act(() => player.setRate(1.5));
    expect(host.textContent).toBe('1.5');
  });

  it('useSleepState follows the timer', () => {
    const timer = createSleepTimer(fakeAudio());
    function Kind() {
      return <b>{useSleepState(timer, (s) => s.target?.kind ?? 'off')}</b>;
    }
    mount(<Kind />);
    act(() => timer.set({ kind: 'end' }));
    expect(host.textContent).toBe('end');
    act(() => timer.dispose());
  });
});
