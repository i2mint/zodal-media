/**
 * React bindings: `<TimedText>` (lines that follow the voice and play from a tap) and hooks over
 * the headless parts. Only React is needed here; the player and the sleep timer are passed in.
 *
 * `<TimedText>` renders unstyled markup with `data-*` hooks: style the current line with
 * `[data-on="true"]`. Keep `port` stable between renders (a new one restarts the timed text), and
 * `cues` and `renderCue` too if lines are many (each new one redraws them).
 */
import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
  type ReactNode,
} from 'react';
import { cueAt, type CueLike } from './cues.js';
import { attachFollow, createFollow, type AttachedFollow, type Follow } from './follow.js';
import {
  createTimedText,
  type TimedText as TimedTextController,
  type TimedTextOptions,
  type TimedTextPort,
  type TimedTextState,
} from './timed-text.js';
import type { SleepState, SleepTimer } from './sleep.js';
import type { MediaState } from './transport.js';

/** What `useMediaState` needs of a player: `createMediaPlayer`'s is one. */
export interface PlayerStore {
  store: { getState(): MediaState; subscribe(listener: () => void): () => void };
}

/** A selected part of a player's state. Select a primitive or a stored object, not a new one. */
export function useMediaState<T>(player: PlayerStore, select: (state: MediaState) => T): T {
  const snapshot = () => select(player.store.getState());
  return useSyncExternalStore(player.store.subscribe, snapshot, snapshot);
}

/** A selected part of a sleep timer's state (the whole state by default): not a new object each call. */
export function useSleepState<T = SleepState>(timer: SleepTimer, select?: (state: SleepState) => T): T {
  const subscribe = useCallback((changed: () => void) => timer.subscribe(changed), [timer]);
  const snapshot = () => (select ? select(timer.get()) : (timer.get() as unknown as T));
  return useSyncExternalStore(subscribe, snapshot, snapshot);
}

type Listenable = Partial<Pick<EventTarget, 'addEventListener' | 'removeEventListener'>>;

/**
 * Calls `tick` as the port's position moves: on its media events and, while it plays, on each
 * frame (for word times). A port with `addEventListener` must send `play`, `timeupdate` and
 * `seeked`, as a media element does; one without (a wall clock) is read on every frame.
 */
function watchPort(port: TimedTextPort, tick: () => void): () => void {
  const events = port as unknown as Listenable;
  const hasEvents = !!events.addEventListener;
  const frames = typeof requestAnimationFrame === 'function';
  let frame: number | null = null;
  const stop = () => {
    if (frame !== null) cancelAnimationFrame(frame);
    frame = null;
  };
  const loop = () => {
    tick();
    frame = hasEvents && port.paused ? null : requestAnimationFrame(loop);
  };
  const start = () => {
    if (frames && frame === null) frame = requestAnimationFrame(loop);
  };
  const names: Array<[string, () => void]> = [
    ['timeupdate', tick],
    ['seeked', tick],
    ['play', start],
  ];
  names.forEach(([name, fn]) => events.addEventListener?.(name, fn));
  if (!hasEvents || !port.paused) start();
  return () => {
    names.forEach(([name, fn]) => events.removeEventListener?.(name, fn));
    stop();
  };
}

const NOTHING: TimedTextState = { cue: -1, word: -1 };

export interface UseTimedText {
  state: TimedTextState;
  /** A person chose line `index`. Stable across renders. */
  tapCue: (index: number) => void;
}

/** `createTimedText` as a hook, kept up to date from the port while mounted. See `watchPort`'s events. */
export function useTimedText(cues: readonly CueLike[], port: TimedTextPort, options: TimedTextOptions = {}): UseTimedText {
  const { playOnTap, gaps, epsilonS, follow, play } = options;
  const [state, setState] = useState<TimedTextState>(NOTHING);
  const controller = useRef<TimedTextController | null>(null);
  const playRef = useRef(play);
  playRef.current = play;
  const cuesRef = useRef(cues);
  cuesRef.current = cues;

  useEffect(() => {
    const text = createTimedText(() => cuesRef.current, port, {
      playOnTap,
      gaps,
      epsilonS,
      follow,
      play: () => (playRef.current ? playRef.current() : port.play()),
    });
    controller.current = text;
    const show = (next: TimedTextState) =>
      setState((old) => (old.cue === next.cue && old.word === next.word ? old : next));
    const off = text.subscribe(show);
    text.tick();
    show(text.get());
    const unwatch = watchPort(port, text.tick);
    return () => {
      unwatch();
      off();
      text.dispose();
      controller.current = null;
    };
  }, [port, playOnTap, gaps, epsilonS, follow]);

  useEffect(() => controller.current?.tick(), [cues]);

  const tapCue = useCallback((index: number) => controller.current?.tapCue(index), []);
  return { state, tapCue };
}

export interface CueRenderState {
  index: number;
  current: boolean;
  /** The word being heard, on the current line only; -1 otherwise. */
  word: number;
}

export interface TimedTextProps<C extends CueLike = CueLike> extends Omit<TimedTextOptions, 'follow'> {
  cues: readonly C[];
  port: TimedTextPort;
  /** What a line shows; default its `text`. */
  renderCue?: (cue: C, state: CueRenderState) => ReactNode;
  /** See `createFollow`: `null` (default) only the button comes back. */
  resumeAfterMs?: number | null;
  /** Where the current line sits in the list: 0 top, 0.5 (default) middle. */
  anchor?: number;
  /** The "Back to now" button's content; `null` for none. */
  backToNow?: ReactNode;
  /** Over its default place: bottom centre of the list. `[data-back-to-now]` selects it. */
  backToNowStyle?: CSSProperties;
  className?: string;
  listClassName?: string;
  listStyle?: CSSProperties;
  'aria-label'?: string;
}

const INTERACTIVE = 'a[href],button,input,select,textarea,label,summary,[role="button"],[role="link"]';

interface LineProps<C extends CueLike> {
  cue: C;
  index: number;
  current: boolean;
  word: number;
  render: (cue: C, state: CueRenderState) => ReactNode;
  onTap: (index: number) => void;
  setRef: (index: number, el: HTMLElement | null) => void;
}

function LineView<C extends CueLike>({ cue, index, current, word, render, onTap, setRef }: LineProps<C>) {
  return (
    <p
      ref={(el) => setRef(index, el)}
      data-cue={index}
      data-on={current}
      aria-current={current || undefined}
      role="button"
      tabIndex={0}
      onClick={(e) => {
        // A link or button that `renderCue` put in the line does its own thing.
        if ((e.target as Element).closest(INTERACTIVE) === e.currentTarget) onTap(index);
      }}
      onKeyDown={(e) => {
        if (e.target !== e.currentTarget || (e.key !== 'Enter' && e.key !== ' ')) return;
        e.preventDefault();
        onTap(index);
      }}
    >
      {render(cue, { index, current, word })}
    </p>
  );
}
const Line = memo(LineView) as typeof LineView;

const cueText = (cue: CueLike): ReactNode => cue.text;

/** A transcript, lyrics or captions list that follows the voice and plays from a tapped line. */
export function TimedText<C extends CueLike = CueLike>(props: TimedTextProps<C>) {
  const {
    cues,
    port,
    renderCue = cueText,
    resumeAfterMs = null,
    anchor = 0.5,
    backToNow = 'Back to now',
    backToNowStyle,
    className,
    listClassName,
    listStyle,
    'aria-label': label = 'Timed text',
    ...options
  } = props;
  const list = useRef<HTMLDivElement>(null);
  const lines = useRef<Array<HTMLElement | null>>([]);
  const view = useRef<AttachedFollow | null>(null);
  const follow: Follow = useMemo(() => createFollow({ resumeAfterMs }), [resumeAfterMs]);
  const following = useSyncExternalStore(
    follow.subscribe,
    () => follow.get().following,
    () => true,
  );
  const { state, tapCue } = useTimedText(cues, port, { ...options, follow });

  /** The line last brought into view: `bring` again only when it, or what places it, changed. */
  const brought = useRef('');
  useEffect(() => {
    brought.current = '';
    view.current = attachFollow(list.current!, follow, { anchor });
    return () => {
      view.current?.detach();
      view.current = null;
    };
  }, [follow, anchor]);

  // Apart from the above: it cancels a planned return, which a new `anchor` must not.
  useEffect(() => () => follow.dispose(), [follow]);

  const { epsilonS } = options;
  useEffect(() => {
    // With no line lit (before the first cue, or in a gap with `gaps`), the last one started.
    const at = state.cue >= 0 ? state.cue : Math.max(0, cueAt(cues, port.currentTime, { epsilonS }));
    // Not on every render: each `bring` would claim a hand scroll that follows it as its own.
    const key = JSON.stringify([at, following, anchor, cues.length, cues[at]?.start, cues[at]?.text]);
    if (key === brought.current) return;
    brought.current = key;
    view.current?.bring(lines.current[at]);
  }, [state.cue, following, anchor, cues, port, epsilonS]);

  const setRef = useCallback((i: number, el: HTMLElement | null) => {
    lines.current[i] = el;
  }, []);

  return (
    <div className={className} data-following={following} style={{ position: 'relative', height: '100%' }}>
      <div
        ref={list}
        role="region"
        aria-label={label}
        className={listClassName}
        style={{ height: '100%', overflowY: 'auto', ...listStyle }}
      >
        {cues.map((cue, i) => (
          <Line<C>
            key={i}
            cue={cue}
            index={i}
            current={i === state.cue}
            // The state is a render behind new cues: never a word the cue does not have.
            word={i === state.cue && state.word < (cue.words?.length ?? 0) ? state.word : -1}
            render={renderCue}
            onTap={tapCue}
            setRef={setRef}
          />
        ))}
      </div>
      {!following && backToNow !== null && (
        <button
          type="button"
          data-back-to-now=""
          onClick={follow.resume}
          style={{ position: 'absolute', bottom: 8, left: '50%', transform: 'translateX(-50%)', ...backToNowStyle }}
        >
          {backToNow}
        </button>
      )}
    </div>
  );
}
