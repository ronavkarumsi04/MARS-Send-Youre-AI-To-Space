import { copyFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { type IpcEventLike, registerAssistantBridge } from "../src/main/ipc";
import { ASSISTANT_CHANNEL } from "../src/shared/assistant";

async function countIpcEvents() {
  let handler: ((event: IpcEventLike, payload: unknown) => unknown) | undefined;
  let events = 0;
  const frame = {
    url: "mars-shell://app/index.html",
    send: () => {
      events++;
    },
  };
  const sender = { mainFrame: frame };
  registerAssistantBridge(
    {
      handle: (channel, fn) => {
        if (channel === ASSISTANT_CHANNEL) handler = fn;
      },
    },
    {
      setup: async () => undefined,
      call: async (_payload, emit) => {
        for (let i = 0; i < 3040; i++)
          emit?.({ turnId: "benchmark", text: "a token " });
        return { ok: false, error: "End of fixture" };
      },
    },
    { trustedOrigin: "mars-shell://app", trustedContents: sender },
  );
  await handler?.({ sender, senderFrame: frame }, undefined);
  console.log(`Assistant IPC messages (3,040-chunk burst): ${events}`);
}

// Run on Linux with the shell's installed Electron and xvfb-run:
// bun apps/shell/scripts/benchmark-chat-streaming.ts
const dir = await mkdtemp(join(tmpdir(), "mars-chat-streaming-bench-"));
try {
  const shell = resolve(import.meta.dir, "..");
  const result = await Bun.build({
    entrypoints: [join(shell, "test/fixtures/chat-streaming-benchmark.ts")],
    outdir: dir,
    target: "browser",
    plugins: [
      {
        name: "ui-core-browser-projection",
        setup(build) {
          build.onResolve({ filter: /^@mars\/ui-core$/ }, () => ({
            path: resolve(shell, "../../packages/ui-core/src/projection.ts"),
          }));
        },
      },
    ],
  });
  if (!result.success) throw Error(result.logs.join("\n"));
  await copyFile(join(shell, "src/renderer/shell.css"), join(dir, "shell.css"));
  await writeFile(
    join(dir, "index.html"),
    '<!doctype html><link rel="stylesheet" href="shell.css"><div id="app"></div><script type="module" src="chat-streaming-benchmark.js"></script>',
  );
  await writeFile(
    join(dir, "run.cjs"),
    `const {app,BrowserWindow}=require("electron");
     const timeout=setTimeout(()=>app.exit(2),120000);
     app.whenReady().then(async()=>{
       const win=new BrowserWindow({width:1280,height:840,show:false});
       try {
         await win.loadFile(require("node:path").join(__dirname,"index.html"));
         console.log(await win.webContents.executeJavaScript("window.chatBenchmark"));
         clearTimeout(timeout);
         app.exit(0);
       } catch (error) {
         console.error(error);
         app.exit(1);
       }
     });`,
  );
  const child = Bun.spawn(
    [
      "xvfb-run",
      "-a",
      join(shell, "node_modules/electron/dist/electron"),
      join(dir, "run.cjs"),
      "--disable-gpu",
    ],
    {
      stdout: "inherit",
      stderr: "inherit",
      env: { ...process.env, HOME: dir },
    },
  );
  if ((await child.exited) !== 0) process.exitCode = 1;
  else await countIpcEvents();
} finally {
  await rm(dir, { recursive: true, force: true });
}
