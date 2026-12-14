// Verify the Anthropic path end-to-end: read returns an image -> tool_result
// carries a real image block (not a placeholder).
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

const PNG = (() => {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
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
  return Buffer.concat([sig, ihdr, idat, iend]);
})();

const temp = await mkdtemp(join(tmpdir(), "anth-"));
const home = join(temp, "home");
const cwd = join(temp, "work");

let server;
let child;
let turn = 0;
let sawImageBlock = false;
let sawToolResult = false;
let failed = false;
const sse = (obj) => `data: ${JSON.stringify(obj)}\n\n`;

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
      for (const m of body.messages ?? []) {
        for (const b of Array.isArray(m.content) ? m.content : []) {
          if (b.type === "tool_result") {
            sawToolResult = true;
            for (const inner of b.content ?? []) {
              if (inner.type === "image" && inner.source?.type === "base64") sawImageBlock = true;
            }
          }
        }
      }
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(sse({ type: "message_start", message: { usage: { input_tokens: 10 } } }));
      if (turn === 0) {
        turn = 1;
        res.write(
          sse({
            type: "content_block_start",
            index: 0,
            content_block: { type: "tool_use", id: "tu1", name: "read" },
          }),
        );
        res.write(
          sse({
            type: "content_block_delta",
            index: 0,
            delta: { type: "input_json_delta", partial_json: '{"path":"shot.png"}' },
          }),
        );
        res.write(sse({ type: "content_block_stop", index: 0 }));
        res.write(
          sse({ type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 5 } }),
        );
      } else {
        res.write(sse({ type: "content_block_start", index: 0, content_block: { type: "text", text: "done" } }));
        res.write(sse({ type: "content_block_stop", index: 0 }));
        res.write(
          sse({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 3 } }),
        );
      }
      res.write(sse({ type: "message_stop" }));
      res.end();
    });
  });

  await new Promise((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(0, "127.0.0.1", resolveListen);
  });
  const port = server.address().port;

  await writeFile(
    join(home, "config.json"),
    JSON.stringify(
      {
        defaultModel: "anthropic/fake",
        providers: { anthropic: { baseUrl: `http://127.0.0.1:${port}`, apiKeyEnv: "AK" } },
        models: [
          {
            provider: "anthropic",
            id: "fake",
            ref: "anthropic/fake",
            baseUrl: `http://127.0.0.1:${port}`,
            apiKeyEnv: "AK",
            contextWindow: 100000,
            maxOutputTokens: 1000,
          },
        ],
        compaction: { reserveTokens: 16384, keepRecentTokens: 20000 },
        permissions: { allowWrite: [] },
        tui: { showThinking: true, theme: "dark", keybindings: {} },
      },
      null,
      2,
    ),
  );

  child = spawn(
    process.execPath,
    ["--disable-warning=ExperimentalWarning", "--experimental-ffi", cli, "-p", "read shot.png"],
    {
      cwd,
      env: { ...process.env, CLETUS_HOME: home, AK: "k", HOME: temp, CLETUS_MODEL: "anthropic/fake" },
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
      fail(`e2e-read-image-anthropic timed out after ${TIMEOUT_MS / 1000}s`);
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

  console.log("tool_result seen:", sawToolResult, "| image block inside it:", sawImageBlock);
  if (!timedOut && (code !== 0 || signal)) {
    fail(`child exited with code=${code} signal=${signal}; stdout=${out.trim().slice(0, 300)}; stderr=${err.trim().slice(0, 800)}`);
  }
  if (!sawToolResult) fail("no tool_result ever reached the provider");
  if (!sawImageBlock) fail("no image block inside tool_result");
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

if (failed) {
  console.log("FAIL anthropic image block");
  process.exitCode = 1;
} else {
  console.log("PASS anthropic image block");
}
