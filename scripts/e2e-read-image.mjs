// End-to-end: fake OpenAI server that asserts the image actually arrives.
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { access, mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const TIMEOUT_MS = 60_000;
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const cli = join(root, "packages/coding-agent/dist/cli.js");
try {
  await access(cli);
} catch {
  process.stderr.write(`FAIL: missing ${cli}. Run 'pnpm build' first.\n`);
  process.exit(1);
}

// Structurally complete 1x1 PNG: signature + IHDR + IDAT + IEND. `read`
// validates structure, so a bare signature would be rejected as binary.
const PNG = (() => {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(25);
  ihdr.writeUInt32BE(13, 0);
  ihdr.write("IHDR", 4, "ascii");
  ihdr.writeUInt32BE(1, 8);
  ihdr.writeUInt32BE(1, 12);
  ihdr[16] = 8;
  ihdr[17] = 2;
  const idat = Buffer.alloc(21);
  idat.writeUInt32BE(9, 0);
  idat.write("IDAT", 4, "ascii");
  const iend = Buffer.alloc(12);
  iend.write("IEND", 4, "ascii");
  return Buffer.concat([signature, ihdr, idat, iend]);
})();

const temp = await mkdtemp(join(tmpdir(), "e2e-img-"));
const home = join(temp, "home");
const cwd = join(temp, "work");

let server;
let child;
let sawImage = false;
let sawToolMsg = false;
let sawContiguous = false;
let nonContiguous = false;
let turn = 0;
let failed = false;

const fail = (message) => {
  failed = true;
  process.stderr.write(`FAIL: ${message}\n`);
};

try {
  await mkdir(home, { recursive: true });
  await mkdir(cwd, { recursive: true });
  await writeFile(join(cwd, "shot.png"), PNG);

  server = createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      let body;
      try {
        body = JSON.parse(raw);
      } catch {
        res.writeHead(400);
        res.end("invalid json");
        return;
      }
      const msgs = body.messages ?? [];
      // Assert shape every request once a tool result exists.
      const toolIdx = msgs.findIndex((m) => m.role === "tool");
      if (toolIdx >= 0) {
        const after = msgs.slice(toolIdx);
        const firstNonTool = after.findIndex((m) => m.role !== "tool");
        const tools = firstNonTool < 0 ? after : after.slice(0, firstNonTool);
        const tail = firstNonTool < 0 ? [] : after.slice(firstNonTool);
        const contiguous =
          tools.every((m) => m.role === "tool") && !tail.some((m) => m.role === "tool");
        const userAfter = firstNonTool < 0 ? undefined : after[firstNonTool];
        console.log(
          "SHAPE tool_msgs=" +
            tools.length +
            " contiguous=" +
            contiguous +
            " next_role=" +
            (userAfter?.role ?? "none"),
        );
        if (!contiguous) {
          nonContiguous = true;
        } else {
          sawContiguous = true;
        }
        if (userAfter?.role === "user") {
          const parts = userAfter.content;
          if (Array.isArray(parts)) {
            const img = parts.find((p) => p.type === "image_url");
            if (img?.image_url?.url?.startsWith("data:image/png;base64,")) {
              sawImage = true;
              console.log(
                "OK: image arrived as data url, base64 len=" +
                  img.image_url.url.split(",")[1].length,
              );
            }
          }
        }
        sawToolMsg = true;
      }

      res.writeHead(200, { "content-type": "text/event-stream" });
      if (turn === 0) {
        turn = 1;
        res.write('data: {"choices":[{"delta":{"content":"let me look","finish_reason":null}}]}\n\n');
        res.write(
          'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","function":{"name":"read","arguments":"{\\"path\\":\\"shot.png\\"}"}}]},"finish_reason":null}]}\n\n',
        );
        res.write('data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}]}\n\n');
      } else {
        res.write('data: {"choices":[{"delta":{"content":"done"},"finish_reason":"stop"}]}\n\n');
      }
      res.end("data: [DONE]\n\n");
    });
  });

  await new Promise((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(0, "127.0.0.1", resolveListen);
  });
  const port = server.address().port;

  const config = {
    providers: { openai: { baseUrl: `http://127.0.0.1:${port}/v1`, apiKeyEnv: "E2E_KEY" } },
    models: [
      {
        provider: "openai",
        id: "fake",
        ref: "openai/fake",
        baseUrl: `http://127.0.0.1:${port}/v1`,
        apiKeyEnv: "E2E_KEY",
        contextWindow: 100000,
        maxOutputTokens: 1000,
      },
    ],
    defaultModel: "openai/fake",
    compaction: { reserveTokens: 16384, keepRecentTokens: 20000 },
    webSearch: { enabled: false, order: [], timeoutSeconds: 5 },
    permissions: { allowWrite: [] },
    tui: { showThinking: true, theme: "dark", keybindings: {} },
  };
  await writeFile(join(home, "config.json"), JSON.stringify(config, null, 2));

  child = spawn(
    process.execPath,
    ["--disable-warning=ExperimentalWarning", "--experimental-ffi", cli, "-p", "what is in shot.png?"],
    {
      cwd,
      env: { ...process.env, CLETUS_HOME: home, E2E_KEY: "k", HOME: temp, CLETUS_MODEL: "openai/fake" },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  let out = "";
  let err = "";
  child.stdout.on("data", (d) => (out += d));
  child.stderr.on("data", (d) => (err += d));

  let timedOut = false;
  const { code, signal } = await new Promise((resolveExit, rejectExit) => {
    const watchdog = setTimeout(() => {
      timedOut = true;
      fail(`e2e-read-image timed out after ${TIMEOUT_MS / 1000}s`);
      child.kill("SIGKILL");
    }, TIMEOUT_MS);
    child.on("error", (error) => {
      clearTimeout(watchdog);
      rejectExit(error);
    });
    child.on("exit", (exitCode, exitSignal) => {
      clearTimeout(watchdog);
      resolveExit({ code: exitCode, signal: exitSignal });
    });
  });

  console.log("--- stdout ---");
  console.log(out.trim().slice(0, 300));
  console.log("--- stderr ---");
  console.log(err.trim().slice(0, 800));

  if (!timedOut && (code !== 0 || signal)) fail(`child exited with code=${code} signal=${signal}`);
  if (!sawToolMsg) fail("no tool result ever reached the provider");
  if (nonContiguous || !sawContiguous) fail("tool messages were not contiguous");
  if (!sawImage) fail("image never reached the provider");
} catch (error) {
  fail(error instanceof Error ? error.message : String(error));
} finally {
  if (child && child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  if (server) {
    server.closeAllConnections?.();
    server.close();
  }
  await rm(temp, { recursive: true, force: true });
}

if (failed) process.exitCode = 1;
else console.log("PASS: read returned the image and it arrived at the provider");
