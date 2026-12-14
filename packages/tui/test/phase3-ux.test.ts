import { describe, expect, it, vi } from "vitest";
import { KeyCodes, createTestRenderer } from "@opentui/core/testing";
import {
  RGBA,
  type ClipboardService,
  type InputRenderable,
  type KeyEvent,
  type Renderable,
  type ScrollBoxRenderable,
  type TextRenderable,
} from "@opentui/core";
import type { ImageAttachment } from "@cletus/ai";
import { TuiApp, type ManagedItem, type SlashCommand } from "../src/app.js";
import { KeybindingsManager } from "../src/keybindings.js";
import { getTheme } from "../src/theme.js";

function fakeClipboard(mimeType: string, bytes: Uint8Array): ClipboardService {
  return {
    read: async () => ({ status: "read", representation: { mimeType, bytes } }),
    writeText: async () => ({
      host: { status: "not-attempted" },
      terminal: { status: "not-attempted" },
    }),
    clear: async () => ({
      host: { status: "not-attempted" },
      terminal: { status: "not-attempted" },
    }),
    dispose: async () => undefined,
  } as unknown as ClipboardService;
}

async function waitUntil(
  predicate: () => boolean,
  flush: () => Promise<void>,
  timeoutMs = 2000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await flush();
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  await flush();
  if (!predicate()) {
    throw new Error(`waitUntil timed out after ${timeoutMs}ms`);
  }
}

async function pressEscapeSettled(
  test: Awaited<ReturnType<typeof createTestRenderer>>,
): Promise<void> {
  test.mockInput.pressEscape();
  // Stdin parser holds a lone ESC briefly (~20ms) to disambiguate escape sequences.
  await new Promise((resolve) => setTimeout(resolve, 40));
  await test.flush();
}

function syntheticEnterKey(): KeyEvent {
  return {
    name: "enter",
    sequence: "\r",
    ctrl: false,
    shift: false,
    meta: false,
    option: false,
    super: false,
    preventDefault: () => undefined,
    stopPropagation: () => undefined,
  } as unknown as KeyEvent;
}

function findRenderableById(root: Renderable, id: string): Renderable | undefined {
  if (root.id === id) return root;
  for (const child of root.getChildren()) {
    const found = findRenderableById(child, id);
    if (found) return found;
  }
  return undefined;
}

describe("Phase 3 TUI UX & lifecycle fixes", () => {
  describe("H42: Esc and arrows in slash-command completion palette", () => {
    it("hides completion on Esc without clearing editor, pending images, or aborting busy agent", async () => {
      const test = await createTestRenderer({ width: 100, height: 30, exitOnCtrlC: false });
      const submissions: Array<{ text: string; images?: ImageAttachment[] }> = [];
      let aborts = 0;
      const att: ImageAttachment = { mediaType: "image/png", path: "/tmp/h42.png" };
      const commands: SlashCommand[] = [
        { name: "alpha", description: "first cmd", run: () => undefined },
        { name: "alt", description: "second cmd", run: () => undefined },
      ];
      const app = new TuiApp({
        header: "cletus test",
        theme: getTheme("dark", { preset: "unicode" }),
        keybindings: new KeybindingsManager({}),
        submit: async (text, images) => {
          submissions.push({ text, ...(images ? { images } : {}) });
        },
        abort: () => {
          aborts += 1;
        },
        commands,
        history: ["earlier prompt"],
        renderer: test.renderer,
        clipboard: fakeClipboard("image/png", new Uint8Array([1, 2, 3])),
        attachImage: async () => att,
      });
      await app.start();
      try {
        // Attach a pending image, then clear placeholder text and start typing a slash command.
        test.mockInput.pressKey("v", { ctrl: true });
        await test.flush();
        // Replace placeholder with "/al" while keeping pending image intact (type backspaces would leave image).
        for (let i = 0; i < 10; i += 1) test.mockInput.pressBackspace();
        await test.flush();

        app.setStatus({ busy: true, model: "m", tokens: "", queue: 0 });
        test.mockInput.typeText("/al");
        await test.flush();
        expect(test.captureCharFrame()).toContain("/alpha");
        expect(test.captureCharFrame()).toContain("/alt");

        // Down arrow moves palette selection rather than history.
        test.mockInput.pressArrow("down");
        await test.flush();
        expect(test.captureCharFrame()).toContain("› /alt");

        // First Esc only hides the palette: does NOT abort, does NOT clear "/al", does NOT clear pendingImages.
        await pressEscapeSettled(test);
        const afterFirstEsc = test.captureCharFrame();
        expect(aborts).toBe(0);
        expect(afterFirstEsc).not.toContain("first cmd");
        expect(afterFirstEsc).toContain("/al");

        // Second Esc (palette now hidden) triggers cancel -> aborts busy agent.
        await pressEscapeSettled(test);
        expect(aborts).toBe(1);

        // When idle, verifying pending image survived the palette-closing Esc:
        app.setStatus({ busy: false, model: "m", tokens: "", queue: 0 });
        test.mockInput.typeText("/foo");
        await test.flush();
        // Now text is "/al/foo" (contains inner slash -> regular message, not command).
        test.mockInput.pressEnter();
        await test.flush();
        expect(submissions).toEqual([{ text: "/al/foo", images: [att] }]);
      } finally {
        app.stop();
        await test.dispose();
      }
    });
  });

  describe("H52: Up/Down history navigation respects multi-line cursor movement", () => {
    it("allows Up/Down cursor movement within multi-line input and triggers history only at top/bottom or while browsing", async () => {
      const test = await createTestRenderer({ width: 100, height: 30, exitOnCtrlC: false });
      const submissions: string[] = [];
      const app = new TuiApp({
        header: "cletus test",
        theme: getTheme("dark", { preset: "unicode" }),
        keybindings: new KeybindingsManager({}),
        submit: async (text) => {
          submissions.push(text);
        },
        abort: () => undefined,
        commands: [],
        history: ["older entry", "hist line1\nhist line2"],
        renderer: test.renderer,
      });
      await app.start();
      try {
        // Build a 2-line draft: "top" + newline + "bot"
        test.mockInput.typeText("top");
        test.mockInput.pressKey("j", { ctrl: true });
        test.mockInput.typeText("bot");
        await test.flush();

        // Cursor is on line 2 ("bot"): Up must move cursor to line 1, NOT recall history.
        test.mockInput.pressArrow("up");
        await test.flush();
        test.mockInput.typeText("!");
        await test.flush();
        expect(test.captureCharFrame()).toContain("top!");
        expect(test.captureCharFrame()).toContain("bot");
        expect(test.captureCharFrame()).not.toContain("hist line1");

        // Cursor is on line 1 ("top!"): Down must move cursor to line 2, NOT touch history.
        test.mockInput.pressArrow("down");
        await test.flush();
        test.mockInput.typeText("?");
        await test.flush();
        expect(test.captureCharFrame()).toContain("bot?");

        // Move back up to line 1, then Up again from line 1 recalls history.
        test.mockInput.pressArrow("up");
        await test.flush();
        test.mockInput.pressArrow("up");
        await test.flush();
        expect(test.captureCharFrame()).toContain("hist line1");
        expect(test.captureCharFrame()).toContain("hist line2");

        // While actively browsing history, Up goes to older entry and Down walks back to draft.
        test.mockInput.pressArrow("up");
        await test.flush();
        expect(test.captureCharFrame()).toContain("older entry");

        test.mockInput.pressArrow("down");
        await test.flush();
        expect(test.captureCharFrame()).toContain("hist line1");

        test.mockInput.pressArrow("down");
        await test.flush();
        expect(test.captureCharFrame()).toContain("top!");
        expect(test.captureCharFrame()).toContain("bot?");
      } finally {
        app.stop();
        await test.dispose();
      }
    });
  });

  describe("H53: post-stop and pre-start modals resolve immediately", () => {
    it("resolves confirm, select, manageTabs, and promptInput immediately before start() and after stop()", async () => {
      const test = await createTestRenderer({ width: 100, height: 30, exitOnCtrlC: false });
      const app = new TuiApp({
        header: "cletus test",
        theme: getTheme("dark", { preset: "unicode" }),
        keybindings: new KeybindingsManager({}),
        submit: async () => undefined,
        abort: () => undefined,
        commands: [],
        history: [],
        renderer: test.renderer,
      });

      // Before start()
      await expect(app.confirm("Title", "Body")).resolves.toBe("deny");
      await expect(app.select("Pick", [{ label: "a", value: "a" }])).resolves.toBeUndefined();
      await expect(
        app.manageTabs("Skills", [
          { kind: "list", id: "skills", title: "Skills", items: [], onCycle: () => undefined },
        ]),
      ).resolves.toBeUndefined();
      await expect(app.promptInput("Prompt", "type")).resolves.toBeUndefined();

      await app.start();

      // Pending overlays at stop() time all resolve cleanly.
      const pendingConfirm = app.confirm("Confirm", "Run rm -rf?");
      const pendingSelect = app.select("Pick", [{ label: "a", value: "a" }]);
      const pendingManager = app.manageTabs("Skills", [
        { kind: "list", id: "skills", title: "Skills", items: [], onCycle: () => undefined },
      ]);
      const pendingInput = app.promptInput("Input", "placeholder");
      await test.flush();

      app.stop();

      await expect(pendingConfirm).resolves.toBe("deny");
      await expect(pendingSelect).resolves.toBeUndefined();
      await expect(pendingManager).resolves.toBeUndefined();
      await expect(pendingInput).resolves.toBeUndefined();

      // After stop()
      await expect(app.confirm("After", "Body")).resolves.toBe("deny");
      await expect(app.select("After", [{ label: "a", value: "a" }])).resolves.toBeUndefined();
      await expect(
        app.manageTabs("After", [
          { kind: "list", id: "skills", title: "Skills", items: [], onCycle: () => undefined },
        ]),
      ).resolves.toBeUndefined();
      await expect(app.promptInput("After", "type")).resolves.toBeUndefined();

      await test.dispose();
    });
  });

  describe("H45: renderer DESTROY triggers stop(), onExit once, and clears all intervals", () => {
    it("runs stop() and onExit once when renderer is destroyed externally and stops tickers", async () => {
      const test = await createTestRenderer({ width: 100, height: 30, exitOnCtrlC: false });
      let exitCount = 0;
      const app = new TuiApp({
        header: "cletus test",
        theme: getTheme("dark", { preset: "unicode" }),
        keybindings: new KeybindingsManager({}),
        submit: async () => undefined,
        abort: () => undefined,
        commands: [],
        history: [],
        renderer: test.renderer,
        onExit: () => {
          exitCount += 1;
        },
      });
      await app.start();

      // Start spinner, tool ticker, and progress ticker + open a pending modal.
      app.setStatus({ busy: true, model: "m", tokens: "", queue: 0, activity: "working" });
      app.appendBlock({
        id: "t-run",
        kind: "tool",
        name: "bash",
        argsSummary: "sleep",
        output: "",
        isError: false,
        expanded: false,
        status: "running",
      });
      app.appendBlock({
        id: "p-run",
        kind: "progress",
        label: "Compacting",
        status: "running",
      });
      const pendingConfirm = app.confirm("Perm", "Allow?");
      await test.flush();

      const clearIntervalSpy = vi.spyOn(globalThis, "clearInterval");
      try {
        // Simulate external signal causing renderer.destroy().
        await test.dispose();

        expect(exitCount).toBe(1);
        await expect(pendingConfirm).resolves.toBe("deny");
        // Spinner + tool + progress tickers were cleared.
        expect(clearIntervalSpy.mock.calls.length).toBeGreaterThanOrEqual(3);

        // Calling stop() again is an idempotent no-op.
        app.stop();
        expect(exitCount).toBe(1);
      } finally {
        clearIntervalSpy.mockRestore();
      }
    });
  });

  describe("H55: Alt+Enter followUp dispatches commands, appends block, pushes history, updates queue", () => {
    it("routes /commands via command dispatch and never sends them to followUp", async () => {
      const test = await createTestRenderer({ width: 100, height: 30, exitOnCtrlC: false });
      const followUps: string[] = [];
      const submissions: string[] = [];
      let quitCalled = 0;
      const app = new TuiApp({
        header: "cletus test",
        theme: getTheme("dark", { preset: "unicode" }),
        keybindings: new KeybindingsManager({}),
        submit: async (text) => {
          submissions.push(text);
        },
        followUp: (text) => {
          followUps.push(text);
        },
        abort: () => undefined,
        commands: [
          {
            name: "quit",
            description: "Exit",
            run: () => {
              quitCalled += 1;
            },
          },
        ],
        history: [],
        renderer: test.renderer,
      });
      await app.start();
      try {
        app.setStatus({ busy: true, model: "m", tokens: "", queue: 0, activity: "thinking" });
        test.mockInput.typeText("/quit");
        await test.flush();
        expect(test.captureCharFrame()).toContain("Exit");

        test.mockInput.pressKey(KeyCodes.RETURN, { meta: true });
        await test.flush();
        expect(quitCalled).toBe(1);
        expect(followUps).toEqual([]);
        expect(submissions).toEqual([]);
        expect(test.captureCharFrame()).not.toContain("Exit");
      } finally {
        app.stop();
        await test.dispose();
      }
    });

    it("appends visible user block, pushes history, and updates queued status count on Alt+Enter", async () => {
      const test = await createTestRenderer({ width: 100, height: 30, exitOnCtrlC: false });
      const followUps: string[] = [];
      const history: string[] = [];
      const app = new TuiApp({
        header: "cletus test",
        theme: getTheme("dark", { preset: "unicode" }),
        keybindings: new KeybindingsManager({}),
        submit: async () => undefined,
        followUp: (text) => {
          followUps.push(text);
        },
        abort: () => undefined,
        commands: [],
        history,
        renderer: test.renderer,
      });
      await app.start();
      try {
        app.setStatus({ busy: true, model: "m", tokens: "", queue: 0, activity: "thinking" });
        test.mockInput.typeText("check failing tests too");
        await test.flush();

        test.mockInput.pressKey(KeyCodes.RETURN, { meta: true });
        await test.flush();

        expect(followUps).toEqual(["check failing tests too"]);
        expect(history).toEqual(["check failing tests too"]);
        const frame = test.captureCharFrame();
        expect(frame).toContain("› check failing tests too");
        expect(frame).toContain("1 queued");
      } finally {
        app.stop();
        await test.dispose();
      }
    });
  });

  describe("H48: manager popup waits for async onOpen/onSubmit before resolving or restoring focus", () => {
    it("hides popup visually but keeps manageTabs pending and blocks editor input until onOpen settles", async () => {
      const test = await createTestRenderer({ width: 100, height: 30, exitOnCtrlC: false });
      const submissions: string[] = [];
      const app = new TuiApp({
        header: "cletus test",
        theme: getTheme("dark", { preset: "unicode" }),
        keybindings: new KeybindingsManager({}),
        submit: async (text) => {
          submissions.push(text);
        },
        abort: () => undefined,
        commands: [],
        history: [],
        renderer: test.renderer,
      });
      await app.start();
      try {
        const editGate = Promise.withResolvers<void>();
        const events: string[] = [];
        const items: ManagedItem[] = [
          { id: "reviewer", label: "reviewer · personal", state: "on", states: ["on", "off"] },
        ];
        const done = app.manageTabs("Agents", [
          {
            kind: "list",
            id: "agents",
            title: "Agents",
            items,
            onCycle: () => undefined,
            onOpen: async (item) => {
              events.push(`open-start:${item.id}`);
              await editGate.promise;
              events.push(`open-end:${item.id}`);
            },
          },
        ]);
        let resolved = false;
        void done.then(() => {
          resolved = true;
          events.push("manage-resolved");
        });
        await test.flush();
        expect(test.captureCharFrame()).toContain("[Agents]");

        test.mockInput.pressEnter();
        await test.flush();

        // Popup is visually closed, but manageTabs has NOT resolved and editor does NOT accept input.
        expect(test.captureCharFrame()).not.toContain("[Agents]");
        expect(resolved).toBe(false);
        expect(test.renderer.currentFocusedRenderable?.id).not.toBe("editor");

        test.mockInput.typeText("should-be-blocked");
        test.mockInput.pressEnter();
        await test.flush();
        expect(submissions).toEqual([]);
        expect(test.captureCharFrame()).not.toContain("should-be-blocked");

        // Now finish the async edit callback.
        editGate.resolve();
        await done;
        await test.flush();

        expect(events).toEqual(["open-start:reviewer", "open-end:reviewer", "manage-resolved"]);
        expect(test.renderer.currentFocusedRenderable?.id).toBe("editor");

        // Main editor works again now that manageTabs resolved.
        test.mockInput.typeText("after edit");
        test.mockInput.pressEnter();
        await test.flush();
        expect(submissions).toEqual(["after edit"]);
      } finally {
        app.stop();
        await test.dispose();
      }
    });

    it("surfaces rejected closeOnSubmit promises via notify without unhandled rejections", async () => {
      const test = await createTestRenderer({ width: 100, height: 30, exitOnCtrlC: false });
      const app = new TuiApp({
        header: "cletus test",
        theme: getTheme("dark", { preset: "unicode" }),
        keybindings: new KeybindingsManager({}),
        submit: async () => undefined,
        abort: () => undefined,
        commands: [],
        history: [],
        renderer: test.renderer,
      });
      await app.start();
      try {
        const gate = Promise.withResolvers<void>();
        const done = app.manageTabs("Agents", [
          {
            kind: "prompt",
            id: "new",
            title: "New",
            placeholder: "agent name",
            closeOnSubmit: true,
            onSubmit: async () => {
              await gate.promise;
              throw new Error("editor launch exploded");
            },
          },
        ]);
        let settled = false;
        void done.then(() => {
          settled = true;
        });
        await test.flush();
        test.mockInput.typeText("my-agent");
        await test.flush();
        test.mockInput.pressEnter();
        await test.flush();

        expect(settled).toBe(false);
        expect(test.captureCharFrame()).not.toContain("[New]");

        gate.resolve();
        await done;
        await test.flush();
        expect(test.captureCharFrame()).toContain("editor launch exploded");
        expect(test.renderer.currentFocusedRenderable?.id).toBe("editor");
      } finally {
        app.stop();
        await test.dispose();
      }
    });

    it("resolves manageTabs immediately if stop() runs while async onOpen is still pending", async () => {
      const test = await createTestRenderer({ width: 100, height: 30, exitOnCtrlC: false });
      const app = new TuiApp({
        header: "cletus test",
        theme: getTheme("dark", { preset: "unicode" }),
        keybindings: new KeybindingsManager({}),
        submit: async () => undefined,
        abort: () => undefined,
        commands: [],
        history: [],
        renderer: test.renderer,
      });
      await app.start();
      const neverSettling = Promise.withResolvers<void>();
      const done = app.manageTabs("Agents", [
        {
          kind: "list",
          id: "agents",
          title: "Agents",
          items: [{ id: "a1", label: "a1", state: "on", states: ["on", "off"] }],
          onCycle: () => undefined,
          onOpen: () => neverSettling.promise,
        },
      ]);
      await test.flush();
      test.mockInput.pressEnter();
      await test.flush();
      app.stop();
      await expect(done).resolves.toBeUndefined();
      neverSettling.resolve();
      await test.dispose();
    });
  });

  describe("H56: leaks and races (stop cleanup, clearTranscript, slash pendingImages, paste re-checks)", () => {
    it("stop() cancels manager search debounce and aborts in-flight search AbortController", async () => {
      const test = await createTestRenderer({ width: 100, height: 30, exitOnCtrlC: false });
      const app = new TuiApp({
        header: "cletus test",
        theme: getTheme("dark", { preset: "unicode" }),
        keybindings: new KeybindingsManager({}),
        submit: async () => undefined,
        abort: () => undefined,
        commands: [],
        history: [],
        renderer: test.renderer,
      });
      await app.start();
      let observedSignal: AbortSignal | undefined;
      let searchCalls = 0;
      const done = app.manageTabs("Skills", [
        {
          kind: "search",
          id: "search",
          title: "Search",
          placeholder: "query",
          search: async (_query, signal) => {
            searchCalls += 1;
            observedSignal = signal;
            return await new Promise(() => undefined);
          },
          onAccept: () => undefined,
        },
      ]);
      await test.flush();
      test.mockInput.typeText("abc");
      await waitUntil(() => observedSignal !== undefined, test.flush);
      expect(searchCalls).toBe(1);
      expect(observedSignal!.aborted).toBe(false);

      app.stop();
      await expect(done).resolves.toBeUndefined();
      expect(observedSignal!.aborted).toBe(true);
      await test.dispose();
    });

    it("stop() cancels pending manager search debounce before search() ever fires", async () => {
      const test = await createTestRenderer({ width: 100, height: 30, exitOnCtrlC: false });
      const app = new TuiApp({
        header: "cletus test",
        theme: getTheme("dark", { preset: "unicode" }),
        keybindings: new KeybindingsManager({}),
        submit: async () => undefined,
        abort: () => undefined,
        commands: [],
        history: [],
        renderer: test.renderer,
      });
      await app.start();
      let searchCalls = 0;
      const done = app.manageTabs("Skills", [
        {
          kind: "search",
          id: "search",
          title: "Search",
          placeholder: "query",
          search: async () => {
            searchCalls += 1;
            return [];
          },
          onAccept: () => undefined,
        },
      ]);
      await test.flush();
      test.mockInput.typeText("abc");
      await test.flush();
      app.stop();
      await expect(done).resolves.toBeUndefined();
      await new Promise((resolve) => setTimeout(resolve, 320));
      expect(searchCalls).toBe(0);
      await test.dispose();
    });

    it("clearTranscript() stops tool ticker and clears pendingImages, and slash commands clear pendingImages", async () => {
      const test = await createTestRenderer({ width: 100, height: 30, exitOnCtrlC: false });
      const submissions: Array<{ text: string; images?: ImageAttachment[] }> = [];
      let cmdRuns = 0;
      const app = new TuiApp({
        header: "cletus test",
        theme: getTheme("dark", { preset: "unicode" }),
        keybindings: new KeybindingsManager({}),
        submit: async (text, images) => {
          submissions.push({ text, ...(images ? { images } : {}) });
        },
        abort: () => undefined,
        commands: [
          {
            name: "new",
            description: "New session",
            run: () => {
              cmdRuns += 1;
            },
          },
        ],
        history: [],
        renderer: test.renderer,
        clipboard: fakeClipboard("image/png", new Uint8Array([1, 2])),
        attachImage: async () => ({ mediaType: "image/png", path: "/tmp/img.png" }),
      });
      await app.start();
      const clearIntervalSpy = vi.spyOn(globalThis, "clearInterval");
      try {
        // 1. clearTranscript() stops running tool ticker & clears pending images.
        app.appendBlock({
          id: "tool-1",
          kind: "tool",
          name: "bash",
          argsSummary: "sleep",
          output: "",
          isError: false,
          expanded: false,
          status: "running",
        });
        test.mockInput.pressKey("v", { ctrl: true });
        await test.flush();

        const beforeClear = clearIntervalSpy.mock.calls.length;
        app.clearTranscript();
        expect(clearIntervalSpy.mock.calls.length).toBeGreaterThan(beforeClear);

        // Clear placeholder and submit normal message -> must have NO stale images.
        for (let i = 0; i < 12; i += 1) test.mockInput.pressBackspace();
        test.mockInput.typeText("fresh");
        test.mockInput.pressEnter();
        await test.flush();
        expect(submissions).toEqual([{ text: "fresh" }]);

        // 2. Slash command clears pending images.
        test.mockInput.pressKey("v", { ctrl: true });
        await test.flush();
        for (let i = 0; i < 12; i += 1) test.mockInput.pressBackspace();
        test.mockInput.typeText("/new");
        test.mockInput.pressEnter();
        await test.flush();
        expect(cmdRuns).toBe(1);

        test.mockInput.typeText("after slash");
        test.mockInput.pressEnter();
        await test.flush();
        expect(submissions).toEqual([{ text: "fresh" }, { text: "after slash" }]);
      } finally {
        clearIntervalSpy.mockRestore();
        app.stop();
        await test.dispose();
      }
    });

    it("enforces 10-image cap and insertability after await attachImage()", async () => {
      const test = await createTestRenderer({ width: 100, height: 30, exitOnCtrlC: false });
      const submissions: Array<{ text: string; images?: ImageAttachment[] }> = [];
      const gates: Array<PromiseWithResolvers<ImageAttachment | undefined>> = [];
      const app = new TuiApp({
        header: "cletus test",
        theme: getTheme("dark", { preset: "unicode" }),
        keybindings: new KeybindingsManager({}),
        submit: async (text, images) => {
          submissions.push({ text, ...(images ? { images } : {}) });
        },
        abort: () => undefined,
        commands: [],
        history: [],
        renderer: test.renderer,
        clipboard: fakeClipboard("image/png", new Uint8Array([1, 2])),
        attachImage: () => {
          const gate = Promise.withResolvers<ImageAttachment | undefined>();
          gates.push(gate);
          return gate.promise;
        },
      });
      await app.start();
      try {
        // Trigger 11 concurrent image pastes while attachImage is still pending!
        for (let i = 0; i < 11; i += 1) {
          test.mockInput.pressKey("v", { ctrl: true });
        }
        await waitUntil(() => gates.length === 11, test.flush);

        for (let i = 0; i < 11; i += 1) {
          gates[i]!.resolve({ mediaType: "image/png", path: `/tmp/i${i}.png` });
        }
        await test.flush();
        await new Promise((resolve) => setTimeout(resolve, 20));
        await test.flush();

        expect(test.captureCharFrame()).toContain("At most 10 images per message");
        test.mockInput.pressEnter();
        await test.flush();
        expect(submissions).toHaveLength(1);
        expect(submissions[0]!.images).toHaveLength(10);

        // Now verify that opening a modal during await attachImage() prevents insertion.
        const countBefore = gates.length;
        test.mockInput.pressKey("v", { ctrl: true });
        await waitUntil(() => gates.length === countBefore + 1, test.flush);
        const modal = app.confirm("Wait", "Blocking focus");
        await test.flush();
        gates.at(-1)!.resolve({ mediaType: "image/png", path: "/tmp/late.png" });
        await test.flush();
        await new Promise((resolve) => setTimeout(resolve, 20));
        await test.flush();
        test.mockInput.pressKey("n");
        await expect(modal).resolves.toBe("deny");
        await test.flush();

        test.mockInput.typeText("plain");
        test.mockInput.pressEnter();
        await test.flush();
        expect(submissions[1]).toEqual({ text: "plain" });
      } finally {
        app.stop();
        await test.dispose();
      }
    });
  });

  describe("Medium polish: modals, transcript, manager popup, theme, keybindings", () => {
    it("clamps manager.index on refreshManagerList() and catches refresh errors", async () => {
      const test = await createTestRenderer({ width: 100, height: 30, exitOnCtrlC: false });
      const app = new TuiApp({
        header: "cletus test",
        theme: getTheme("dark", { preset: "unicode" }),
        keybindings: new KeybindingsManager({}),
        submit: async () => undefined,
        abort: () => undefined,
        commands: [],
        history: [],
        renderer: test.renderer,
      });
      await app.start();
      try {
        const cycled: Array<[string, string]> = [];
        let failNext = false;
        const done = app.manageTabs("Skills", [
          {
            kind: "list",
            id: "skills",
            title: "Skills",
            items: [
              { id: "a", label: "a", state: "on", states: ["on", "off"] },
              { id: "b", label: "b", state: "on", states: ["on", "off"] },
              { id: "c", label: "c", state: "on", states: ["on", "off"] },
            ],
            refresh: async () => {
              if (failNext) throw new Error("refresh exploded");
              return [{ id: "only", label: "only", state: "on", states: ["on", "off"] }];
            },
            onCycle: (id, state) => {
              cycled.push([id, state]);
            },
          },
          {
            kind: "prompt",
            id: "install",
            title: "Install",
            placeholder: "pkg",
            onSubmit: () => undefined,
          },
        ]);
        await test.flush();

        // Tab to prompt and back to trigger refresh; move selection to index 2 while refresh is running.
        test.mockInput.pressTab();
        await test.flush();
        test.mockInput.pressTab();
        test.mockInput.pressArrow("down");
        test.mockInput.pressArrow("down");
        await waitUntil(() => test.captureCharFrame().includes("[on] only"), test.flush);

        // Index must be clamped to 0 so space cycles "only".
        test.mockInput.typeText(" ");
        await test.flush();
        expect(cycled).toEqual([["only", "off"]]);

        // Refresh error surfaces via notify, not unhandled rejection.
        failNext = true;
        test.mockInput.pressTab();
        await test.flush();
        test.mockInput.pressTab();
        await waitUntil(() => test.captureCharFrame().includes("refresh exploded"), test.flush);

        await pressEscapeSettled(test);
        await expect(done).resolves.toBeUndefined();
      } finally {
        app.stop();
        await test.dispose();
      }
    });

    it("sizes permission modal dynamically, keeps key hints visible, and scrolls long commands", async () => {
      const test = await createTestRenderer({ width: 80, height: 24, exitOnCtrlC: false });
      const app = new TuiApp({
        header: "cletus test",
        theme: getTheme("dark", { preset: "unicode" }),
        keybindings: new KeybindingsManager({}),
        submit: async () => undefined,
        abort: () => undefined,
        commands: [],
        history: [],
        renderer: test.renderer,
      });
      await app.start();
      try {
        const longCmd = Array.from(
          { length: 30 },
          (_, i) => `cmd-line-${i + 1}: echo payload-${i + 1}`,
        ).join("\n");
        const decision = app.confirm("Permission required", longCmd);
        await test.flush();

        const initial = test.captureCharFrame();
        expect(initial).toContain("Permission required");
        expect(initial).toContain("cmd-line-1:");
        expect(initial).toContain("[y] allow once");
        expect(initial).toContain("[a] allow for session");
        expect(initial).toContain("[n] deny");

        // Scroll down to reveal later lines while hints stay pinned.
        for (let i = 0; i < 6; i += 1) test.mockInput.pressKey("\u001B[6~");
        await test.flush();
        const scrolled = test.captureCharFrame();
        expect(scrolled).toContain("cmd-line-30:");
        expect(scrolled).toContain("[y] allow once");
        expect(scrolled).toContain("[n] deny");

        test.mockInput.pressKey("y");
        await test.flush();
        await expect(decision).resolves.toBe("allow");
      } finally {
        app.stop();
        await test.dispose();
      }
    });

    it("keeps collapsed tool output empty in hidden renderables and clears it on collapse", async () => {
      const test = await createTestRenderer({ width: 100, height: 30, exitOnCtrlC: false });
      const app = new TuiApp({
        header: "cletus test",
        theme: getTheme("dark", { preset: "unicode" }),
        keybindings: new KeybindingsManager({}),
        submit: async () => undefined,
        abort: () => undefined,
        commands: [],
        history: [],
        renderer: test.renderer,
      });
      await app.start();
      try {
        const payload = "first line\nSECOND_SECRET_LINE\nthird line";
        app.appendBlock({
          id: "big-tool",
          kind: "tool",
          name: "read",
          argsSummary: "big.log",
          output: payload,
          isError: false,
          expanded: false,
        });
        await test.flush();

        const card = findRenderableById(test.renderer.root, "block-big-tool");
        expect(card).toBeDefined();
        const children = card!.getChildren();
        const outputNode = children[4] as TextRenderable;
        expect(outputNode.plainText).toBe("");

        // Expanding populates output.
        app.updateBlock("big-tool", { expanded: true });
        await test.flush();
        expect(outputNode.plainText).toContain("SECOND_SECRET_LINE");

        // Collapsing clears hidden renderable content again.
        app.updateBlock("big-tool", { expanded: false });
        await test.flush();
        expect(outputNode.plainText).toBe("");
      } finally {
        app.stop();
        await test.dispose();
      }
    });

    it("resets manager.query on tab switch, accepts enter key, lets Ctrl+C/D dismiss promptInput, and shows manager-specific footer strings", async () => {
      const test = await createTestRenderer({ width: 110, height: 30, exitOnCtrlC: false });
      const app = new TuiApp({
        header: "cletus test",
        theme: getTheme("dark", { preset: "unicode" }),
        keybindings: new KeybindingsManager({}),
        submit: async () => undefined,
        abort: () => undefined,
        commands: [],
        history: [],
        renderer: test.renderer,
      });
      await app.start();
      try {
        // Ctrl+C dismisses input modal.
        const input1 = app.promptInput("Find", "query");
        await test.flush();
        test.mockInput.pressCtrlC();
        await test.flush();
        await expect(input1).resolves.toBeUndefined();

        // Ctrl+D dismisses input modal.
        const input2 = app.promptInput("Find", "query");
        await test.flush();
        test.mockInput.pressKey("d", { ctrl: true });
        await test.flush();
        await expect(input2).resolves.toBeUndefined();

        // Agents manager uses agent-specific footer text, NOT "managing skills" / "enter install".
        const agentsDone = app.manageTabs("Agents", [
          {
            kind: "list",
            id: "agents",
            title: "Agents",
            items: [{ id: "reviewer", label: "reviewer", state: "on", states: ["on", "off"] }],
            onCycle: () => undefined,
            onOpen: () => undefined,
          },
          {
            kind: "prompt",
            id: "new",
            title: "New",
            placeholder: "name",
            onSubmit: () => undefined,
          },
        ]);
        await test.flush();
        const agentsFrame = test.captureCharFrame();
        expect(agentsFrame).toContain("managing agents");
        expect(agentsFrame).not.toContain("managing skills");
        expect(agentsFrame).toContain("enter open");

        test.mockInput.pressTab();
        await test.flush();
        const newTabFrame = test.captureCharFrame();
        expect(newTabFrame).toContain("enter create");
        expect(newTabFrame).not.toContain("enter install");

        await pressEscapeSettled(test);
        await pressEscapeSettled(test);
        await expect(agentsDone).resolves.toBeUndefined();

        // clearSearch resets manager.query when switching from search to prompt tab.
        const skillsDone = app.manageTabs("Skills", [
          {
            kind: "search",
            id: "search",
            title: "Search",
            placeholder: "q",
            search: async () => [],
            onAccept: () => undefined,
          },
          {
            kind: "prompt",
            id: "install",
            title: "Install",
            placeholder: "owner/repo#skill",
            onSubmit: () => undefined,
          },
        ]);
        await test.flush();
        test.mockInput.typeText("pdf");
        await test.flush();
        expect(test.captureCharFrame()).toContain("/pdf");

        test.mockInput.pressTab();
        await test.flush();
        expect(test.captureCharFrame()).not.toContain("/pdf");
        expect(test.captureCharFrame()).toContain("enter install");

        test.mockInput.pressTab();
        await test.flush();
        expect(test.captureCharFrame()).not.toContain("/pdf");

        // Switch theme while manager input is open: updates header/tab/input colors.
        const light = getTheme("light", { preset: "unicode" });
        app.setTheme(light);
        await test.flush();
        const managerBox = findRenderableById(test.renderer.root, "skills-manager");
        expect(managerBox).toBeDefined();
        const headerRow = managerBox!.getChildren()[0] as TextRenderable;
        const tabRow = managerBox!.getChildren()[1] as TextRenderable;
        const inputBox = findRenderableById(test.renderer.root, "skills-manager-input");
        const inputNode = inputBox!.getChildren()[0] as InputRenderable;
        expect(headerRow.fg.equals(RGBA.fromHex(light.colors.accent))).toBe(true);
        expect(tabRow.fg.equals(RGBA.fromHex(light.colors.muted))).toBe(true);
        expect(inputNode.textColor.equals(RGBA.fromHex(light.colors.inputText))).toBe(true);
        expect(inputNode.backgroundColor.equals(RGBA.fromHex(light.colors.inputBg))).toBe(true);

        await pressEscapeSettled(test);
        await expect(skillsDone).resolves.toBeUndefined();

        // select() accepts "enter" key name as well as "return".
        const sel = app.select("Pick", [{ label: "Alpha", value: "alpha" }]);
        await test.flush();
        test.renderer.keyInput.emit("keypress", syntheticEnterKey());
        await test.flush();
        await expect(sel).resolves.toBe("alpha");

        // Manager list tab and prompt tab also accept "enter" key name.
        const openedWithEnter: string[] = [];
        const submittedWithEnter: string[] = [];
        const enterDone = app.manageTabs("Agents", [
          {
            kind: "list",
            id: "agents",
            title: "Agents",
            items: [{ id: "alpha", label: "alpha", state: "on", states: ["on", "off"] }],
            onCycle: () => undefined,
            onOpen: (item) => {
              openedWithEnter.push(item.id);
            },
          },
        ]);
        await test.flush();
        test.renderer.keyInput.emit("keypress", syntheticEnterKey());
        await enterDone;
        expect(openedWithEnter).toEqual(["alpha"]);

        const promptDone = app.manageTabs("Agents", [
          {
            kind: "prompt",
            id: "new",
            title: "New",
            placeholder: "name",
            closeOnSubmit: true,
            onSubmit: (v) => {
              submittedWithEnter.push(v);
            },
          },
        ]);
        await test.flush();
        test.mockInput.typeText("beta");
        await test.flush();
        test.renderer.keyInput.emit("keypress", syntheticEnterKey());
        await promptDone;
        expect(submittedWithEnter).toEqual(["beta"]);
      } finally {
        app.stop();
        await test.dispose();
      }
    });

    it("preserves transcript scroll position across setTheme() when scrolled up", async () => {
      const test = await createTestRenderer({ width: 80, height: 20, exitOnCtrlC: false });
      const app = new TuiApp({
        header: "cletus test",
        theme: getTheme("dark", { preset: "unicode" }),
        keybindings: new KeybindingsManager({}),
        submit: async () => undefined,
        abort: () => undefined,
        commands: [],
        history: [],
        renderer: test.renderer,
      });
      await app.start();
      try {
        for (let i = 0; i < 30; i += 1) {
          app.appendBlock({ id: `u-${i}`, kind: "user", text: `message-${i}` });
        }
        await test.flush();

        const scrollbox = findRenderableById(
          test.renderer.root,
          "transcript",
        ) as ScrollBoxRenderable;
        expect(scrollbox).toBeDefined();
        expect(scrollbox.scrollTop).toBeGreaterThan(10);

        scrollbox.scrollTo(4);
        await test.flush();
        expect(scrollbox.scrollTop).toBe(4);

        app.setTheme(getTheme("light", { preset: "unicode" }));
        await test.flush();
        expect(scrollbox.scrollTop).toBe(4);
      } finally {
        app.stop();
        await test.dispose();
      }
    });

    it("KeybindingsManager maps meta/option/cmd/command, warns on unknown modifiers, dedupes per action, and handles ctrl++", () => {
      const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
      try {
        const kb = new KeybindingsManager({
          scrollUp: ["meta+k", "option+k"],
          scrollDown: ["cmd+j", "command+j"],
          submit: ["enter", "return"],
          toggleToolOutput: "ctrl++",
        });

        // meta/option -> alt (and deduped!)
        expect(kb.get("scrollUp")).toEqual(["alt+k"]);
        expect(kb.matches({ name: "k", meta: true }, "scrollUp")).toBe(true);
        expect(kb.matches({ name: "k", option: true }, "scrollUp")).toBe(true);

        // cmd/command -> super (and deduped!)
        expect(kb.get("scrollDown")).toEqual(["super+j"]);
        expect(kb.matches({ name: "j", super: true }, "scrollDown")).toBe(true);
        expect(kb.matches({ name: "j" }, "scrollDown")).toBe(false);

        // Duplicate aliases within same action do not raise conflict error.
        expect(kb.get("submit")).toEqual(["enter"]);
        expect(kb.conflicts()).toEqual([]);

        // ctrl++ parses and matches literal '+' with ctrl.
        expect(kb.get("toggleToolOutput")).toEqual(["ctrl++"]);
        expect(kb.matches({ name: "+", ctrl: true }, "toggleToolOutput")).toBe(true);

        // Unknown modifier warns on stderr and does NOT silently collapse into bare "k".
        const kbUnknown = new KeybindingsManager({ toggleToolOutput: "hyper+k" });
        expect(kbUnknown.matches({ name: "k" }, "toggleToolOutput")).toBe(false);
        expect(kbUnknown.get("toggleToolOutput")).toEqual(["ctrl+o"]);
        expect(
          stderrSpy.mock.calls.some((args) =>
            String(args[0]).includes("unknown keybinding modifier hyper"),
          ),
        ).toBe(true);
      } finally {
        stderrSpy.mockRestore();
      }
    });
  });
});
