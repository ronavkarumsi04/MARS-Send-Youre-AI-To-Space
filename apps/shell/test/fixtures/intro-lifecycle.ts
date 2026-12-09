import {
  createIntroScene,
  INTRO_DISSOLVE_AT,
  INTRO_STATIC_FRAME,
  INTRO_TRANSITION_MS,
} from "../../src/renderer/intro-scene";
import { mountWelcomeIntro } from "../../src/renderer/welcome-intro";
import type { WelcomeApi } from "../../src/shared/welcome";

function check(ok: unknown, message: string) {
  if (!ok) throw new Error(message);
}
const wait = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));
const next = () =>
  new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
const current = () =>
  document.querySelector<HTMLDialogElement>("dialog.intro-stage");
const keydown = (key: string) =>
  new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });

async function run() {
  const motion = Object.assign(new EventTarget(), { matches: false });
  Object.defineProperty(window, "matchMedia", { value: () => motion });
  const button = document.querySelector<HTMLButtonElement>(".task")!;
  const field = document.querySelector("textarea")!;
  let presses = 0;
  document.addEventListener("keydown", () => presses++);
  document.addEventListener("click", () => presses++);
  const setup = (eligible: boolean, ready = true) => {
    let finished = 0;
    let disposed = 0;
    let replay = () => {};
    let sample = () => {};
    let samples = 0;
    const times: number[] = [];
    const dissolves: number[] = [];
    const api: WelcomeApi = {
      claim: async () => eligible,
      present: async () => {
        check(
          !eligible || times[0] === 0,
          "native reveal was requested before drawing the splash",
        );
      },
      finish: async () => {
        finished++;
      },
      onReplay(fn) {
        replay = fn;
        return () => {};
      },
      onSample(fn) {
        sample = fn;
        return () => {};
      },
    };
    const intro = mountWelcomeIntro(
      api,
      document,
      () => samples++,
      () => ({
        draw(time, dissolve = 0) {
          times.push(time);
          dissolves.push(dissolve);
          return ready;
        },
        dispose() {
          disposed++;
        },
      }),
    );
    return {
      ...intro,
      finished: () => finished,
      disposed: () => disposed,
      replay: () => replay(),
      sample: () => sample(),
      samples: () => samples,
      times,
      dissolves,
    };
  };

  const returned = setup(false);
  await next();
  check(
    !current() && !returned.finished(),
    "returned profile replayed on launch",
  );
  returned.dispose();

  field.focus();
  const start = setup(true);
  const stage = current()!;
  check(stage?.matches(":modal"), "intro did not cover the pending launch");
  check(!stage.querySelector("button"), "intro should not prompt for input");
  const box = stage.getBoundingClientRect();
  check(
    box.x === 0 &&
      box.y === 0 &&
      box.width === innerWidth &&
      box.height === innerHeight,
    "intro left part of the window exposed",
  );
  check(
    document.elementFromPoint(8, 8) === stage,
    "intro did not cover the sidebar",
  );
  button.focus();
  check(document.activeElement !== button, "workspace took focus during intro");
  for (const type of [
    "pointerdown",
    "pointermove",
    "click",
    "wheel",
    "keydown",
    "cancel",
  ]) {
    const event =
      type === "keydown"
        ? new KeyboardEvent(type, {
            key: "Escape",
            bubbles: true,
            cancelable: true,
          })
        : new Event(type, { bubbles: true, cancelable: true });
    check(!stage.dispatchEvent(event), `intro accepted ${type}`);
  }
  check(!stage.dispatchEvent(keydown("Enter")), "intro accepted Enter early");
  check(!stage.dispatchEvent(keydown(" ")), "intro accepted Space early");
  start.sample();
  check(
    !presses && !start.samples() && stage.open && !start.finished(),
    "input escaped or dismissed intro",
  );
  const transitionDeadline =
    performance.now() + INTRO_DISSOLVE_AT * 1000 + 1200;
  while (
    !stage.getAnimations().length &&
    performance.now() < transitionDeadline
  )
    await next();
  await next();
  await next();
  const alpha = Number(getComputedStyle(stage).opacity);
  check(
    stage.matches(":modal") &&
      alpha > 0 &&
      alpha < 1 &&
      !stage.dispatchEvent(keydown("Enter")) &&
      getComputedStyle(document.getElementById("app")!).transform !== "none",
    "workspace did not ease in while the intro still blocked input",
  );
  await wait(INTRO_TRANSITION_MS);
  check(
    !current() &&
      start.finished() === 1 &&
      start.disposed() === 1 &&
      start.times.some((time) => time >= INTRO_DISSOLVE_AT) &&
      start.dissolves.some((progress) => progress > 0 && progress < 1),
    "timeline failed to animate or release the workspace",
  );
  check(
    field.value === "my draft" && document.activeElement === field,
    "draft or focus was lost",
  );
  button.click();
  start.sample();
  check(
    presses === 1 && start.samples() === 1,
    "workspace input remained blocked",
  );
  start.dispose();

  motion.matches = true;
  const replay = setup(false);
  await next();
  replay.replay();
  await next();
  check(
    current()?.matches(":modal") &&
      current()?.hasAttribute("data-intro-static"),
    "replay did not respect reduced motion",
  );
  await wait(1100);
  check(
    !current() &&
      replay.times.length === 1 &&
      replay.times[0] === INTRO_STATIC_FRAME &&
      replay.finished() === 1,
    "reduced-motion replay did not show one static frame and finish automatically",
  );
  replay.dispose();

  motion.matches = false;
  const fallback = setup(false, false);
  await next();
  fallback.replay();
  await next();
  await next();
  check(
    current()?.hasAttribute("data-intro-static"),
    "unavailable canvas did not fall back",
  );
  await wait(1100);
  check(fallback.finished() === 1, "unavailable canvas stranded the intro");
  fallback.dispose();
  check(!current(), "dispose left a modal behind");

  const canvas = document.createElement("canvas");
  const art = document.createElement("dialog");
  art.className = "intro-stage";
  canvas.className = "intro-canvas";
  art.append(canvas);
  document.body.append(art);
  art.showModal();
  const ctx = canvas.getContext("2d", {
    alpha: false,
    willReadFrequently: true,
  })!;
  const scene = createIntroScene(canvas)!;
  const counts = () => {
    const pixels = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
    let green = 0;
    let amber = 0;
    let offCenter = 0;
    for (let i = 0; i < pixels.length; i += 4) {
      const r = pixels[i]!;
      const g = pixels[i + 1]!;
      const b = pixels[i + 2]!;
      const y = Math.floor(i / 4 / canvas.width) / canvas.height;
      if (g > 55 && g > r + 16 && g > b + 12) green++;
      if (y > 0.38 && y < 0.64 && r > 90 && r > g + 24 && r > b + 22) amber++;
      if ((y < 0.36 || y > 0.64) && Math.max(r, g, b) > 32) offCenter++;
    }
    return { green, amber, offCenter };
  };
  scene.draw(0);
  const off = counts();
  scene.draw(2.15);
  const telemetry = counts();
  scene.draw(INTRO_STATIC_FRAME);
  const armed = counts();
  scene.draw(INTRO_DISSOLVE_AT, 0.8);
  check(
    telemetry.green > off.green + 1000 &&
      armed.amber > telemetry.amber + 1000 &&
      counts().offCenter < 100,
    "CRT did not power on, stamp ARMED, and collapse into a scanline",
  );
  scene.dispose();
  art.remove();
}

run().then(
  () => {
    document.title = "PASS";
  },
  (err) => {
    document.title = "FAIL: " + err.message;
  },
);
