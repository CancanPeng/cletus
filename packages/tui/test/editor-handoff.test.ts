import { EventEmitter } from "node:events";
import type { ChildProcess, SpawnOptions } from "node:child_process";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createTestRenderer } from "@opentui/core/testing";
import { TuiApp } from "../src/app.js";
import { EditorHandoff, parseEditorCommand, type EditorSpawnFn } from "../src/editor-handoff.js";
import { KeybindingsManager } from "../src/keybindings.js";
import { getTheme } from "../src/theme.js";
import type { NoticeLevel } from "../src/types.js";

class FakeChildProcess extends EventEmitter {}

type SpawnCall = {
  command: string;
  args: string[];
  options: SpawnOptions;
};

function makeFakeSignalTarget() {
  const emitter = new EventEmitter();
  return {
    emitter,
    on: (event: "SIGINT", listener: () => void) => emitter.on(event, listener),
    off: (event: "SIGINT", listener: () => void) => emitter.off(event, listener),
    count: () => emitter.listenerCount("SIGINT"),
  };
}

describe("parseEditorCommand", () => {
  it("parses simple commands and flags", () => {
    expect(parseEditorCommand("vim", "darwin")).toEqual(["vim"]);
    expect(parseEditorCommand("code -w --reuse-window", "darwin")).toEqual([
      "code",
      "-w",
      "--reuse-window",
    ]);
    expect(parseEditorCommand("  nvim\t-u   NONE \n", "linux")).toEqual(["nvim", "-u", "NONE"]);
  });

  it("handles spaces inside double-quoted and single-quoted executable paths", () => {
    expect(
      parseEditorCommand(
        '"/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code" -w --new-window',
        "darwin",
      ),
    ).toEqual([
      "/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code",
      "-w",
      "--new-window",
    ]);

    expect(
      parseEditorCommand("'/Applications/Sublime Text.app/Contents/SharedSupport/bin/subl' -w", "darwin"),
    ).toEqual(["/Applications/Sublime Text.app/Contents/SharedSupport/bin/subl", "-w"]);
  });

  it("handles POSIX backslash escapes outside and inside double quotes", () => {
    expect(
      parseEditorCommand(
        "/Applications/Visual\\ Studio\\ Code.app/Contents/Resources/app/bin/code -w",
        "darwin",
      ),
    ).toEqual(["/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code", "-w"]);

    expect(parseEditorCommand('vim -c "echo \\"hi\\""', "linux")).toEqual([
      "vim",
      "-c",
      'echo "hi"',
    ]);

    expect(parseEditorCommand('vim -c "a\\\\b \\$HOME \\`id\\` \\n"', "linux")).toEqual([
      "vim",
      "-c",
      "a\\b $HOME `id` \\n",
    ]);
  });

  it("preserves everything literally inside single quotes", () => {
    expect(parseEditorCommand("vim -c 'echo \"$HOME\" \\\\; | $(id)'", "darwin")).toEqual([
      "vim",
      "-c",
      'echo "$HOME" \\\\; | $(id)',
    ]);
  });

  it("concatenates adjacent quoted and unquoted segments", () => {
    expect(parseEditorCommand('--title="hello world" foo\'bar baz\'qux', "darwin")).toEqual([
      "--title=hello world",
      "foobar bazqux",
    ]);
  });

  it("preserves Windows path backslashes while supporting double-quote escaping", () => {
    expect(
      parseEditorCommand('"C:\\Program Files\\Microsoft VS Code\\Code.exe" --wait', "win32"),
    ).toEqual(["C:\\Program Files\\Microsoft VS Code\\Code.exe", "--wait"]);

    expect(parseEditorCommand("C:\\Tools\\nvim.exe -u NONE", "win32")).toEqual([
      "C:\\Tools\\nvim.exe",
      "-u",
      "NONE",
    ]);

    expect(parseEditorCommand('"C:\\dir\\\\" --msg "say \\"hi\\""', "win32")).toEqual([
      "C:\\dir\\",
      "--msg",
      'say "hi"',
    ]);
  });

  it("returns an empty array for empty or whitespace-only input", () => {
    expect(parseEditorCommand("", "darwin")).toEqual([]);
    expect(parseEditorCommand("   \t\r\n  ", "darwin")).toEqual([]);
  });

  it("preserves explicit empty quoted arguments", () => {
    expect(parseEditorCommand('nvim -u ""', "darwin")).toEqual(["nvim", "-u", ""]);
  });

  it("throws on unclosed quotes and trailing POSIX escapes", () => {
    expect(() => parseEditorCommand('"/Applications/VS Code/code -w', "darwin")).toThrow(
      /Unclosed quote/,
    );
    expect(() => parseEditorCommand("'/Applications/VS Code/code", "darwin")).toThrow(
      /Unclosed quote/,
    );
    expect(() => parseEditorCommand("vim \\", "darwin")).toThrow(/Trailing escape/);
  });
});

describe("EditorHandoff", () => {
  it("spawns with shell: false and passes metacharacter filenames verbatim", async () => {
    const events: string[] = [];
    const calls: SpawnCall[] = [];
    const signals = makeFakeSignalTarget();
    const notifications: Array<{ text: string; level: NoticeLevel }> = [];

    const spawnFn: EditorSpawnFn = (command, args, options) => {
      events.push("spawn");
      calls.push({ command, args: [...args], options });
      const child = new FakeChildProcess();
      queueMicrotask(() => child.emit("close", 0, null));
      return child as unknown as ChildProcess;
    };

    const handoff = new EditorHandoff({
      getRenderer: () => ({
        suspend: async () => {
          events.push("suspend");
        },
        resume: async () => {
          events.push("resume");
        },
      }),
      isStopped: () => false,
      notify: (text, level) => notifications.push({ text, level }),
      spawnFn,
      signalTarget: signals,
      platform: "darwin",
    });

    const hostilePath = "/tmp/evil & | ^ $(touch /tmp/pwned) ; %PATH% 'quote' \"dq\".md";
    await handoff.editFile(hostilePath, '"/Applications/VS Code.app/code" --wait');

    expect(calls).toHaveLength(1);
    expect(calls[0]).toEqual({
      command: "/Applications/VS Code.app/code",
      args: ["--wait", hostilePath],
      options: { stdio: "inherit", shell: false },
    });
    expect(events).toEqual(["suspend", "spawn", "resume"]);
    expect(notifications).toEqual([]);
    expect(signals.count()).toBe(0);
  });

  it("rejects empty or invalid editor commands before suspending", async () => {
    const events: string[] = [];
    const notifications: Array<{ text: string; level: NoticeLevel }> = [];
    let spawned = false;

    const handoff = new EditorHandoff({
      getRenderer: () => ({
        suspend: async () => {
          events.push("suspend");
        },
        resume: async () => {
          events.push("resume");
        },
      }),
      isStopped: () => false,
      notify: (text, level) => notifications.push({ text, level }),
      spawnFn: () => {
        spawned = true;
        return new FakeChildProcess() as unknown as ChildProcess;
      },
      signalTarget: makeFakeSignalTarget(),
      platform: "darwin",
    });

    await handoff.editFile("/tmp/file.md", "   ");
    await handoff.editFile("/tmp/file.md", '"" -w');
    await handoff.editFile("/tmp/file.md", '"unclosed');

    expect(events).toEqual([]);
    expect(spawned).toBe(false);
    expect(notifications).toHaveLength(3);
    expect(notifications.every((n) => n.level === "warn")).toBe(true);
    expect(notifications[0]?.text).toContain("empty");
    expect(notifications[1]?.text).toContain("empty");
    expect(notifications[2]?.text).toContain("Unclosed quote");
  });

  it("attaches a no-op SIGINT listener only while the editor runs and removes it in finally", async () => {
    const signals = makeFakeSignalTarget();
    let countDuringSuspend = -1;
    let countDuringSpawn = -1;
    let countDuringResume = -1;
    let childRef: FakeChildProcess | undefined;

    const handoff = new EditorHandoff({
      getRenderer: () => ({
        suspend: async () => {
          countDuringSuspend = signals.count();
        },
        resume: async () => {
          countDuringResume = signals.count();
        },
      }),
      isStopped: () => false,
      notify: () => undefined,
      spawnFn: () => {
        countDuringSpawn = signals.count();
        childRef = new FakeChildProcess();
        return childRef as unknown as ChildProcess;
      },
      signalTarget: signals,
      platform: "darwin",
    });

    expect(signals.count()).toBe(0);
    const pending = handoff.editFile("/tmp/a.md", "vim");
    await Promise.resolve();
    await Promise.resolve();

    expect(countDuringSuspend).toBe(0);
    expect(countDuringSpawn).toBe(1);
    expect(signals.count()).toBe(1);
    // Delivering SIGINT while editor owns the TTY is handled safely by the no-op listener.
    expect(() => signals.emitter.emit("SIGINT")).not.toThrow();

    childRef!.emit("close", 0, null);
    await pending;

    expect(countDuringResume).toBe(0);
    expect(signals.count()).toBe(0);
  });

  it("detaches SIGINT listener even when spawn emits an error", async () => {
    const signals = makeFakeSignalTarget();
    const events: string[] = [];

    const handoff = new EditorHandoff({
      getRenderer: () => ({
        suspend: async () => {
          events.push("suspend");
        },
        resume: async () => {
          events.push("resume");
        },
      }),
      isStopped: () => false,
      notify: (text) => events.push(`notify:${text}`),
      spawnFn: () => {
        events.push(`spawn:sigint=${signals.count()}`);
        const child = new FakeChildProcess();
        queueMicrotask(() => child.emit("error", new Error("ENOENT")));
        return child as unknown as ChildProcess;
      },
      signalTarget: signals,
      platform: "darwin",
    });

    await handoff.editFile("/tmp/a.md", "missing-editor");
    expect(signals.count()).toBe(0);
    expect(events).toEqual([
      "suspend",
      "spawn:sigint=1",
      "resume",
      "notify:Editor failed: ENOENT",
    ]);
  });

  it("defers non-zero exit notifications until after renderer.resume() completes", async () => {
    const events: string[] = [];
    const resumeGate = Promise.withResolvers<void>();

    const handoff = new EditorHandoff({
      getRenderer: () => ({
        suspend: async () => {
          events.push("suspend");
        },
        resume: async () => {
          events.push("resume:start");
          await resumeGate.promise;
          events.push("resume:end");
        },
      }),
      isStopped: () => false,
      notify: (text, level) => events.push(`notify:${level}:${text}`),
      spawnFn: () => {
        events.push("spawn");
        const child = new FakeChildProcess();
        queueMicrotask(() => child.emit("close", 2, null));
        return child as unknown as ChildProcess;
      },
      signalTarget: makeFakeSignalTarget(),
      platform: "darwin",
    });

    const pending = handoff.editFile("/tmp/a.md", "vim");
    await new Promise((resolve) => setTimeout(resolve, 10));
    // While resume() is still pending, notify must not have been called yet.
    expect(events).toEqual(["suspend", "spawn", "resume:start"]);

    resumeGate.resolve();
    await pending;

    expect(events).toEqual([
      "suspend",
      "spawn",
      "resume:start",
      "resume:end",
      "notify:warn:Editor exited with code 2",
    ]);
  });

  it("reports signal termination after renderer.resume() completes", async () => {
    const events: string[] = [];

    const handoff = new EditorHandoff({
      getRenderer: () => ({
        suspend: async () => {
          events.push("suspend");
        },
        resume: async () => {
          events.push("resume");
        },
      }),
      isStopped: () => false,
      notify: (text, level) => events.push(`notify:${level}:${text}`),
      spawnFn: () => {
        events.push("spawn");
        const child = new FakeChildProcess();
        queueMicrotask(() => child.emit("close", null, "SIGTERM"));
        return child as unknown as ChildProcess;
      },
      signalTarget: makeFakeSignalTarget(),
      platform: "darwin",
    });

    await handoff.editFile("/tmp/a.md", "vim");
    expect(events).toEqual([
      "suspend",
      "spawn",
      "resume",
      "notify:warn:Editor exited with signal SIGTERM",
    ]);
  });

  it("guards against re-entrancy while an edit session is active", async () => {
    let suspends = 0;
    let spawns = 0;
    let firstChild: FakeChildProcess | undefined;

    const handoff = new EditorHandoff({
      getRenderer: () => ({
        suspend: async () => {
          suspends += 1;
        },
        resume: async () => undefined,
      }),
      isStopped: () => false,
      notify: () => undefined,
      spawnFn: () => {
        spawns += 1;
        const child = new FakeChildProcess();
        if (!firstChild) firstChild = child;
        else queueMicrotask(() => child.emit("close", 0, null));
        return child as unknown as ChildProcess;
      },
      signalTarget: makeFakeSignalTarget(),
      platform: "darwin",
    });

    const first = handoff.editFile("/tmp/one.md", "vim");
    // Concurrent call before first finishes must be ignored.
    await handoff.editFile("/tmp/two.md", "vim");
    expect(handoff.isActive()).toBe(true);
    expect(suspends).toBe(1);
    expect(spawns).toBe(1);

    firstChild!.emit("close", 0, null);
    await first;
    expect(handoff.isActive()).toBe(false);

    // Once finished, a new editFile call succeeds.
    await handoff.editFile("/tmp/three.md", "vim");
    expect(suspends).toBe(2);
    expect(spawns).toBe(2);
  });

  it("ignores editFile after stop() and skips resume/notify if stopped mid-edit", async () => {
    let stopped = false;
    const events: string[] = [];
    const signals = makeFakeSignalTarget();
    let childRef: FakeChildProcess | undefined;

    const handoff = new EditorHandoff({
      getRenderer: () => ({
        suspend: async () => {
          events.push("suspend");
        },
        resume: async () => {
          events.push("resume");
        },
      }),
      isStopped: () => stopped,
      notify: (text) => events.push(`notify:${text}`),
      spawnFn: () => {
        events.push("spawn");
        childRef = new FakeChildProcess();
        return childRef as unknown as ChildProcess;
      },
      signalTarget: signals,
      platform: "darwin",
    });

    const pending = handoff.editFile("/tmp/a.md", "vim");
    await Promise.resolve();
    await Promise.resolve();
    expect(signals.count()).toBe(1);

    // App stops while editor is running.
    stopped = true;
    childRef!.emit("close", 1, null);
    await pending;

    expect(signals.count()).toBe(0);
    expect(events).toEqual(["suspend", "spawn"]);
    expect(handoff.isActive()).toBe(false);

    // Subsequent editFile calls after stop() are no-ops.
    await handoff.editFile("/tmp/b.md", "vim");
    expect(events).toEqual(["suspend", "spawn"]);
  });

  it("does not spawn or resume if stop() runs while suspend() is awaiting", async () => {
    let stopped = false;
    const events: string[] = [];
    const suspendGate = Promise.withResolvers<void>();

    const handoff = new EditorHandoff({
      getRenderer: () => ({
        suspend: async () => {
          events.push("suspend");
          await suspendGate.promise;
        },
        resume: async () => {
          events.push("resume");
        },
      }),
      isStopped: () => stopped,
      notify: (text) => events.push(`notify:${text}`),
      spawnFn: () => {
        events.push("spawn");
        return new FakeChildProcess() as unknown as ChildProcess;
      },
      signalTarget: makeFakeSignalTarget(),
      platform: "darwin",
    });

    const pending = handoff.editFile("/tmp/a.md", "vim");
    stopped = true;
    suspendGate.resolve();
    await pending;

    expect(events).toEqual(["suspend"]);
    expect(handoff.isActive()).toBe(false);
  });
});

describe("TuiApp.editFile integration", () => {
  it("passes metacharacter filenames literally without shell execution and cleans up SIGINT", async () => {
    const dir = await mkdtemp(join(tmpdir(), "cletus-edit-sec-"));
    try {
      const marker = join(dir, "arg.txt");
      const injected = join(dir, "pwned");
      const script = join(dir, "my editor.sh");
      await writeFile(script, `#!/bin/sh\nprintf '%s' "$1" > "${marker}"\n`, "utf8");
      await chmod(script, 0o755);

      const hostileTarget = join(dir, `a&b|c^$(touch ${injected});%VAR%.md`);
      const test = await createTestRenderer({ width: 100, height: 30, exitOnCtrlC: false });
      const transitions: string[] = [];
      const renderer = test.renderer as unknown as {
        suspend: () => Promise<void>;
        resume: () => Promise<void>;
      };
      renderer.suspend = async () => {
        transitions.push("suspend");
      };
      renderer.resume = async () => {
        transitions.push("resume");
      };
      const app = new TuiApp({
        header: "cletus",
        theme: getTheme("dark", { preset: "unicode" }),
        keybindings: new KeybindingsManager({}),
        submit: async () => undefined,
        abort: () => undefined,
        commands: [],
        history: [],
        renderer: test.renderer,
      });
      await app.start();
      const beforeSigint = process.listenerCount("SIGINT");
      try {
        await app.editFile(hostileTarget, `"${script}"`);
        expect(await readFile(marker, "utf8")).toBe(hostileTarget);
        await expect(readFile(injected, "utf8")).rejects.toThrow();
        expect(transitions).toEqual(["suspend", "resume"]);
        expect(process.listenerCount("SIGINT")).toBe(beforeSigint);

        // Shell metacharacters inside editorCommand itself must never execute in a shell.
        await app.editFile(hostileTarget, `true; touch ${injected}`);
        await expect(readFile(injected, "utf8")).rejects.toThrow();
        expect(transitions).toEqual(["suspend", "resume", "suspend", "resume"]);
        expect(process.listenerCount("SIGINT")).toBe(beforeSigint);

        // Calling editFile after stop() must be a no-op.
        app.stop();
        await app.editFile(hostileTarget, `"${script}"`);
        expect(transitions).toEqual(["suspend", "resume", "suspend", "resume"]);
      } finally {
        app.stop();
        await test.dispose();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
