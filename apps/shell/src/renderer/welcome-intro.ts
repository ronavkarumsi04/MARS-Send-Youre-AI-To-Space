import type { WelcomeApi } from "../shared/welcome";
import {
  createIntroScene,
  INTRO_DISSOLVE_AT,
  INTRO_STATIC_FRAME,
  INTRO_TRANSITION_MS,
  type IntroScene,
} from "./intro-scene";

const STATIC_HOLD_MS = 700;
const STATIC_TRANSITION_MS = 250;
const blockedEvents = [
  "pointerdown",
  "pointermove",
  "pointerup",
  "click",
  "dblclick",
  "contextmenu",
  "wheel",
  "touchstart",
  "touchmove",
  "touchend",
  "keydown",
  "keypress",
  "keyup",
  "beforeinput",
  "input",
] as const;

export function mountWelcomeIntro(
  api: WelcomeApi,
  doc: Document,
  sample: () => void,
  makeScene = createIntroScene,
) {
  const win = doc.defaultView ?? window;
  const workspace = doc.getElementById("app");
  const motion = win.matchMedia("(prefers-reduced-motion: reduce)");
  const life = new AbortController();
  let close: ((finish: boolean) => void) | undefined;

  function open() {
    if (close) return;
    const stage = doc.createElement("dialog");
    stage.className = "intro-stage";
    stage.setAttribute("aria-label", "MARS mission control intro");
    stage.setAttribute("closedby", "none");
    const canvas = doc.createElement("canvas");
    canvas.className = "intro-canvas";
    canvas.setAttribute("aria-hidden", "true");
    stage.append(canvas);
    doc.body.append(stage);

    const events = new AbortController();
    const swallow = (event: Event) => {
      event.preventDefault();
      event.stopImmediatePropagation();
    };
    for (const type of blockedEvents)
      win.addEventListener(type, swallow, {
        capture: true,
        passive: false,
        signal: events.signal,
      });
    stage.addEventListener("cancel", swallow, { signal: events.signal });
    stage.showModal();

    let frame = 0;
    let staticTimer = 0;
    let fade: Animation | undefined;
    let settle: Animation | undefined;
    let scene: IntroScene | undefined;
    const clear = () => {
      win.cancelAnimationFrame(frame);
      win.clearTimeout(staticTimer);
      fade?.cancel();
      settle?.cancel();
    };
    const end = (finish: boolean) => {
      clear();
      scene?.dispose();
      events.abort();
      stage.close();
      stage.remove();
      close = undefined;
      if (finish) void api.finish().catch(() => {});
    };
    close = end;
    function reveal(still: boolean) {
      const timing = {
        duration: still ? STATIC_TRANSITION_MS : INTRO_TRANSITION_MS,
        easing: "cubic-bezier(0.35, 0, 0.23, 1)",
        fill: "forwards",
      } as const;
      fade = stage.animate([{ opacity: 1 }, { opacity: 0 }], timing);
      if (!still)
        settle = workspace?.animate(
          [{ transform: "scale(1.04)" }, { transform: "scale(1)" }],
          timing,
        );
      void fade.finished.then(
        () => end(true),
        () => {},
      );
    }
    const begin = (still: boolean) => {
      if (fade) return;
      clear();
      const started = performance.now();
      stage.toggleAttribute("data-intro-static", still);
      const paint = () => {
        const elapsed = (performance.now() - started) / 1000;
        try {
          scene ??= makeScene(canvas);
          const dissolve = fade?.effect?.getComputedTiming().progress ?? 0;
          if (
            !scene?.draw(still ? INTRO_STATIC_FRAME : elapsed, dissolve) &&
            !still &&
            !fade
          )
            return begin(true);
        } catch {
          if (!still && !fade) return begin(true);
        }
        if (still) {
          staticTimer = win.setTimeout(() => reveal(true), STATIC_HOLD_MS);
          return;
        }
        if (!fade && elapsed >= INTRO_DISSOLVE_AT) reveal(false);
        frame = win.requestAnimationFrame(paint);
      };
      frame = win.requestAnimationFrame(paint);
    };
    return {
      async present() {
        await new Promise<void>((resolve) =>
          win.requestAnimationFrame(() => {
            try {
              scene = makeScene(canvas);
              scene?.draw(motion.matches ? INTRO_STATIC_FRAME : 0);
            } catch {
              // The timed playback can still fall back to the dark stage.
            }
            win.requestAnimationFrame(() => resolve());
          }),
        );
        if (close === end) await api.present();
      },
      begin() {
        if (close !== end) return;
        begin(motion.matches);
        motion.addEventListener(
          "change",
          () => {
            if (motion.matches) begin(true);
          },
          { signal: events.signal },
        );
      },
      end,
    };
  }

  const pending = open();
  void api
    .claim()
    .then(async (eligible) => {
      if (life.signal.aborted) return;
      if (!eligible) return pending?.end(false);
      await pending?.present();
      if (!life.signal.aborted) pending?.begin();
    })
    .catch(() => pending?.end(false));
  const offReplay = api.onReplay(() => {
    const replay = open();
    if (!replay) return;
    replay.begin();
    void api.present().catch(() => {});
  });
  const offSample = api.onSample(() => {
    if (!close) sample();
  });
  return {
    dispose() {
      life.abort();
      close?.(true);
      offReplay();
      offSample();
    },
  };
}
