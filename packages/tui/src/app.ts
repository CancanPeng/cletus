import {
  BoxRenderable,
  CliRenderEvents,
  TextRenderable,
  TextareaRenderable,
  createCliRenderer,
  type CliRenderer,
  type KeyEvent,
  type Selection,
} from "@opentui/core";
import { ClipboardController } from "./clipboard.js";
import { CompletionController } from "./completion.js";
import { EditorHandoff } from "./editor-handoff.js";
import type { KeybindingsManager } from "./keybindings.js";
import { ManagerPopupController } from "./manager-popup.js";
import { ModalsController } from "./modals.js";
import type { SymbolKey, Theme, ThemeToken } from "./theme.js";
import { TranscriptController, formatElapsed, progressBar } from "./transcript.js";
import type {
  ManagedTab,
  ModalDecision,
  NoticeLevel,
  SlashCommand,
  TranscriptBlock,
  TuiAppOptions,
  TuiStatus,
} from "./types.js";

export type {
  ManagedItem,
  ManagedListTab,
  ManagedPromptTab,
  ManagedResult,
  ManagedSearchTab,
  ManagedTab,
  ModalDecision,
  NoticeLevel,
  SlashCommand,
  TranscriptBlock,
  TuiAppOptions,
  TuiStatus,
} from "./types.js";
export { progressBar };

export class TuiApp {
  private readonly options: TuiAppOptions;
  private readonly history: string[];
  private readonly transcript: TranscriptController;
  private readonly completion: CompletionController;
  private readonly managerPopup: ManagerPopupController;
  private readonly modals: ModalsController;
  private readonly clipboardController: ClipboardController;
  private readonly editorHandoff: EditorHandoff;
  private renderer: CliRenderer | undefined;
  private ownsRenderer = true;
  private root: BoxRenderable | undefined;
  private footerInfo: TextRenderable | undefined;
  private editorBox: BoxRenderable | undefined;
  private textarea: TextareaRenderable | undefined;
  private footerBox: BoxRenderable | undefined;
  private footerRow: BoxRenderable | undefined;
  private footerLeft: TextRenderable | undefined;
  private footerRight: TextRenderable | undefined;
  private toastBox: BoxRenderable | undefined;
  private toastText: TextRenderable | undefined;
  private toastColor: ThemeToken = "success";
  private toastTimer: NodeJS.Timeout | undefined;
  private theme: Theme;
  private header: string;
  private status: TuiStatus = { busy: false, model: "", tokens: "", queue: 0 };
  private spinner = 0;
  private spinnerTimer: NodeJS.Timeout | undefined;
  private historyIndex = -1;
  private historyDraft = "";
  private browsingHistory = false;
  private yolo = false;
  private started = false;
  private stopped = false;

  private readonly onFocusChange = (current: unknown): void => {
    if (this.editorBox) {
      this.editorBox.borderColor =
        current === this.textarea ? this.color("inputFocus") : this.color("inputBorder");
    }
  };

  private readonly onSelection = (selection: Selection): void => {
    if (this.stopped) return;
    const text = selection.getSelectedText();
    if (text) void this.clipboardController.writeText(text);
  };

  private readonly onRendererDestroy = (): void => {
    this.stopInternal(true);
  };

  constructor(options: TuiAppOptions) {
    this.options = options;
    this.theme = options.theme;
    this.header = options.header;
    this.history = options.history;

    this.transcript = new TranscriptController(options.theme, options.showThinking ?? true);

    this.completion = new CompletionController({
      getRenderer: () => this.renderer,
      getRoot: () => this.root,
      getTheme: () => this.theme,
      updateFooter: () => this.updateFooter(),
    });

    this.managerPopup = new ManagerPopupController({
      getRenderer: () => this.renderer,
      getRoot: () => this.root,
      getTheme: () => this.theme,
      isStopped: () => this.stopped,
      hideCompletion: () => this.completion.hide(),
      blurEditor: () => this.textarea?.blur(),
      focusEditor: () => this.restoreFocus(),
      notify: (text, level) => this.notify(text, level),
      updateFooter: () => this.updateFooter(),
    });

    this.modals = new ModalsController({
      getRenderer: () => this.renderer,
      getRoot: () => this.root,
      getTheme: () => this.theme,
      isStopped: () => this.stopped,
      keybindings: options.keybindings,
      notify: (text, level) => this.notify(text, level),
      hideCompletion: () => this.completion.hide(),
      blurEditor: () => this.textarea?.blur(),
      focusEditor: () => this.restoreFocus(),
      blurManagerInput: () => this.managerPopup.blurInput(),
      restoreFocus: () => this.restoreFocus(),
      updateFooter: () => this.updateFooter(),
    });

    this.clipboardController = new ClipboardController({
      getRenderer: () => this.renderer,
      isStopped: () => this.stopped,
      canInsertText: () =>
        !this.stopped && !this.modals.hasAny() && !this.managerPopup.isBlockingInput(),
      attachImage: options.attachImage,
      injectedClipboard: options.clipboard,
      notify: (text, level) => this.notify(text, level),
      toast: (text, level, duration) => this.toast(text, level, duration),
    });

    this.editorHandoff = new EditorHandoff({
      getRenderer: () => this.renderer,
      isStopped: () => this.stopped,
      notify: (text, level) => this.notify(text, level),
    });
  }

  async start(): Promise<void> {
    if (this.started || this.stopped) return;
    const renderer =
      this.options.renderer ??
      (await createCliRenderer({
        exitOnCtrlC: false,
        targetFps: 30,
        useMouse: true,
        backgroundColor: this.theme.background,
        clearOnShutdown: true,
      }));
    const ownsRenderer = !this.options.renderer;
    if (this.stopped) {
      if (ownsRenderer && !renderer.isDestroyed) renderer.destroy();
      return;
    }
    this.renderer = renderer;
    this.ownsRenderer = ownsRenderer;
    this.started = true;
    this.renderer.setBackgroundColor(this.theme.background);

    this.root = new BoxRenderable(this.renderer, {
      id: "cletus-root",
      width: "100%",
      height: "100%",
      flexDirection: "column",
      backgroundColor: this.theme.background,
    });
    this.renderer.root.add(this.root);

    this.transcript.mount(this.renderer, this.root, this.theme);

    this.editorBox = new BoxRenderable(this.renderer, {
      height: 5,
      flexShrink: 0,
      marginX: 1,
      border: true,
      borderStyle: "rounded",
      borderColor: this.theme.colors.inputBorder,
      paddingX: 1,
      backgroundColor: this.theme.colors.inputBg,
    });
    this.textarea = new TextareaRenderable(this.renderer, {
      id: "editor",
      width: "100%",
      height: 3,
      placeholder: "Ask cletus to change code, run tests, or explain the repo…",
      placeholderColor: this.theme.colors.inputPlaceholder,
      backgroundColor: this.theme.colors.inputBg,
      textColor: this.theme.colors.inputText,
      focusedBackgroundColor: this.theme.colors.inputBg,
      focusedTextColor: this.theme.colors.inputText,
      cursorColor: this.theme.colors.inputFocus,
      keyBindings: [{ name: "return", shift: true, action: "newline" }],
      onSubmit: () => this.submitEditor(false),
      onContentChange: () => {
        // Typing exits history navigation; programmatic setText during
        // navigation keeps the index (content equals the recalled entry).
        const value = this.textarea?.plainText ?? "";
        const recalled =
          this.historyIndex >= 0
            ? this.history[this.history.length - 1 - this.historyIndex] ?? ""
            : this.historyDraft;
        if (value !== recalled) {
          this.historyIndex = -1;
          this.browsingHistory = false;
          this.historyDraft = value;
        }
        this.completion.update(value, this.options.commands);
      },
    });
    this.editorBox.add(this.textarea);
    this.root.add(this.editorBox);

    this.footerBox = new BoxRenderable(this.renderer, {
      height: 2,
      flexShrink: 0,
      flexDirection: "column",
      paddingX: 1,
      backgroundColor: this.theme.background,
    });
    this.footerInfo = new TextRenderable(this.renderer, {
      content: this.header,
      height: 1,
      fg: this.theme.colors.accent,
      wrapMode: "none",
      truncate: true,
    });
    this.footerRow = new BoxRenderable(this.renderer, {
      height: 1,
      flexDirection: "row",
    });
    this.footerLeft = new TextRenderable(this.renderer, {
      content: "",
      flexGrow: 1,
      height: 1,
      fg: this.theme.colors.success,
      wrapMode: "none",
      truncate: true,
    });
    this.footerRight = new TextRenderable(this.renderer, {
      content: "",
      flexShrink: 0,
      height: 1,
      fg: this.theme.colors.muted,
      wrapMode: "none",
      truncate: true,
    });
    this.footerRow.add(this.footerLeft);
    this.footerRow.add(this.footerRight);
    this.footerBox.add(this.footerInfo);
    this.footerBox.add(this.footerRow);
    this.root.add(this.footerBox);
    this.updateFooter();

    this.renderer.on(CliRenderEvents.FOCUSED_RENDERABLE, this.onFocusChange);
    this.renderer.on(CliRenderEvents.SELECTION, this.onSelection);
    this.renderer.on(CliRenderEvents.DESTROY, this.onRendererDestroy);
    this.renderer.keyInput.on("keypress", this.handleKey);
    this.textarea.focus();
    this.renderer.requestRender();
  }

  stop(): void {
    this.stopInternal(false);
  }

  private stopInternal(fromRendererDestroy: boolean): void {
    if (this.stopped) return;
    this.stopped = true;
    this.completion.dispose();
    clearInterval(this.spinnerTimer);
    this.spinnerTimer = undefined;
    clearTimeout(this.toastTimer);
    this.toastTimer = undefined;
    this.toastBox = undefined;
    this.toastText = undefined;
    this.transcript.dispose();
    this.clipboardController.dispose();
    this.modals.dispose();
    this.managerPopup.dispose();
    const renderer = this.renderer;
    renderer?.keyInput.off("keypress", this.handleKey);
    renderer?.off(CliRenderEvents.FOCUSED_RENDERABLE, this.onFocusChange);
    renderer?.off(CliRenderEvents.SELECTION, this.onSelection);
    renderer?.off(CliRenderEvents.DESTROY, this.onRendererDestroy);
    if (!fromRendererDestroy && renderer && !renderer.isDestroyed) {
      if (this.ownsRenderer) {
        renderer.destroy();
      } else {
        this.root?.destroyRecursively();
      }
    }
    this.root = undefined;
    this.renderer = undefined;
    this.footerInfo = undefined;
    this.editorBox = undefined;
    this.textarea = undefined;
    this.footerBox = undefined;
    this.footerRow = undefined;
    this.footerLeft = undefined;
    this.footerRight = undefined;
    this.options.onExit?.();
  }

  appendBlock(block: TranscriptBlock): void {
    if (this.stopped) return;
    this.transcript.appendBlock(block);
  }

  updateBlock(id: string, patch: Partial<TranscriptBlock>): void {
    if (this.stopped) return;
    this.transcript.updateBlock(id, patch);
  }

  setStatus(status: TuiStatus): void {
    if (this.stopped) return;
    this.status = {
      ...status,
      startedAt: status.busy ? status.startedAt ?? this.status.startedAt : undefined,
    };
    if (status.busy && !this.spinnerTimer) {
      this.spinnerTimer = setInterval(() => {
        this.spinner = (this.spinner + 1) % this.theme.spinner.length;
        this.updateFooter();
      }, 200);
    } else if (!status.busy) {
      clearInterval(this.spinnerTimer);
      this.spinnerTimer = undefined;
    }
    this.updateFooter();
  }

  setHeader(header: string): void {
    this.header = header;
    if (this.footerInfo) this.footerInfo.content = header;
  }

  setTheme(theme: Theme): void {
    this.theme = theme;
    if (!this.renderer || this.stopped) return;
    this.renderer.setBackgroundColor(theme.background);
    if (this.root) this.root.backgroundColor = theme.background;
    if (this.footerInfo) {
      this.footerInfo.fg = theme.colors.accent;
      this.footerInfo.bg = theme.background;
    }
    if (this.footerRow) this.footerRow.backgroundColor = theme.background;
    if (this.footerLeft) this.footerLeft.fg = theme.colors.success;
    if (this.footerRight) this.footerRight.fg = theme.colors.muted;
    if (this.footerBox) this.footerBox.backgroundColor = theme.background;
    if (this.toastBox && this.toastText) {
      this.toastBox.backgroundColor = theme.colors.toolBg;
      this.toastBox.borderColor = theme.colors[this.toastColor];
      this.toastText.fg = theme.colors[this.toastColor];
    }
    if (this.editorBox) {
      this.editorBox.backgroundColor = theme.colors.inputBg;
      this.editorBox.borderColor =
        this.textarea?.focused === true ? theme.colors.inputFocus : theme.colors.inputBorder;
    }
    if (this.textarea) {
      this.textarea.backgroundColor = theme.colors.inputBg;
      this.textarea.textColor = theme.colors.inputText;
      this.textarea.focusedBackgroundColor = theme.colors.inputBg;
      this.textarea.focusedTextColor = theme.colors.inputText;
      this.textarea.cursorColor = theme.colors.inputFocus;
      this.textarea.placeholderColor = theme.colors.inputPlaceholder;
    }
    this.completion.applyTheme(theme);
    this.transcript.applyTheme(theme);
    this.managerPopup.applyTheme(theme);
    this.modals.applyTheme(theme);
    this.updateFooter();
    this.renderer.requestRender();
  }

  clearTranscript(): void {
    this.transcript.clear();
    this.clipboardController.clearPendingImages();
  }

  manageTabs(title: string, tabs: ManagedTab[]): Promise<void> {
    return this.managerPopup.open(title, tabs);
  }

  /**
   * Hand the terminal to an external editor: suspend the renderer, run the
   * command with the file path appended (without invoking a shell), and always
   * resume — unless stopped — so the TUI can never be left suspended.
   */
  async editFile(path: string, editorCommand: string): Promise<void> {
    await this.editorHandoff.editFile(path, editorCommand);
  }

  promptInput(title: string, placeholder: string): Promise<string | undefined> {
    return this.modals.promptInput(title, placeholder);
  }

  addCommand(command: SlashCommand): void {
    if (this.options.commands.some((candidate) => candidate.name === command.name)) return;
    this.options.commands.push(command);
  }

  removeCommand(name: string): void {
    const index = this.options.commands.findIndex((command) => command.name === name);
    if (index >= 0) this.options.commands.splice(index, 1);
  }

  getKeybindings(): KeybindingsManager {
    return this.options.keybindings;
  }

  setYolo(enabled: boolean): void {
    this.yolo = enabled;
    this.updateFooter();
  }

  setShowThinking(enabled: boolean): void {
    this.transcript.setShowThinking(enabled);
  }

  setVerbose(enabled: boolean): void {
    this.transcript.setVerbose(enabled);
    this.updateFooter();
  }

  isVerbose(): boolean {
    return this.transcript.isVerbose();
  }

  notify(text: string, level: NoticeLevel = "info"): void {
    this.appendBlock({
      id: `notice-${Date.now()}-${this.transcript.blockCount()}`,
      kind: "notice",
      text,
      level,
    });
  }

  /**
   * Transient message floating over the transcript's bottom-right corner.
   * Unlike `notify` it never enters the transcript or steals a line from it.
   */
  toast(text: string, level: NoticeLevel = "info", duration = 2000): void {
    if (!this.renderer || !this.root || this.stopped) {
      this.notify(text, level);
      return;
    }
    const token: ThemeToken =
      level === "warn" ? "warning" : level === "error" ? "error" : "success";
    this.toastColor = token;
    const color = this.color(token);
    if (!this.toastBox || !this.toastText) {
      this.toastText = new TextRenderable(this.renderer, {
        content: text,
        fg: color,
        wrapMode: "none",
        truncate: true,
        selectable: false,
      });
      this.toastBox = new BoxRenderable(this.renderer, {
        id: "toast",
        position: "absolute",
        bottom: 8,
        right: 2,
        width: "auto",
        maxWidth: "70%",
        border: true,
        borderStyle: "rounded",
        borderColor: color,
        backgroundColor: this.color("toolBg"),
        paddingX: 1,
        zIndex: 100,
      });
      this.toastBox.add(this.toastText);
      this.root.add(this.toastBox);
    } else {
      this.toastText.content = text;
      this.toastText.fg = color;
      this.toastBox.borderColor = color;
      this.toastBox.backgroundColor = this.color("toolBg");
    }
    clearTimeout(this.toastTimer);
    this.toastTimer = setTimeout(() => this.hideToast(), duration);
    this.renderer.requestRender();
  }

  confirm(title: string, message: string): Promise<ModalDecision> {
    return this.modals.confirm(title, message);
  }

  select(
    title: string,
    items: Array<{ label: string; value: string }>,
  ): Promise<string | undefined> {
    return this.modals.select(title, items);
  }

  private hideToast(): void {
    clearTimeout(this.toastTimer);
    this.toastTimer = undefined;
    this.toastBox?.destroyRecursively();
    this.toastBox = undefined;
    this.toastText = undefined;
    this.renderer?.requestRender();
  }

  private color(token: ThemeToken): string {
    return this.theme.colors[token];
  }

  private symbol(key: SymbolKey): string {
    return this.theme.symbol(key);
  }

  /** Focus the manager's input when it is still open, otherwise the editor. */
  private restoreFocus(): void {
    if (this.stopped || this.modals.hasAny()) return;
    if (this.managerPopup.focusInput()) return;
    if (!this.managerPopup.isBlockingInput()) this.textarea?.focus();
  }

  private isCursorOnFirstLine(): boolean {
    const textarea = this.textarea;
    if (!textarea || textarea.editorView.isDestroyed) return true;
    const total = textarea.editorView.getTotalVirtualLineCount();
    if (total <= 1) return true;
    return textarea.scrollY + textarea.visualCursor.visualRow <= 0;
  }

  private isCursorOnLastLine(): boolean {
    const textarea = this.textarea;
    if (!textarea || textarea.editorView.isDestroyed) return true;
    const total = textarea.editorView.getTotalVirtualLineCount();
    if (total <= 1) return true;
    return textarea.scrollY + textarea.visualCursor.visualRow >= total - 1;
  }

  private intercept(key: KeyEvent): void {
    key.preventDefault();
    key.stopPropagation();
  }

  private handleKey = (key: KeyEvent): void => {
    const bindings = this.options.keybindings;
    // Abort/exit stay reachable while a modal or the manager is open.
    if (bindings.matches(key, "abort") || bindings.matches(key, "exit")) {
      this.intercept(key);
      if (this.modals.hasConfirm()) this.modals.cancelConfirm();
      else if (this.modals.hasSelect()) this.modals.cancelSelect();
      else if (this.modals.hasInputModal()) this.modals.cancelInput();
      else if (this.managerPopup.isOpen()) this.managerPopup.close();
      else if (this.managerPopup.isBlockingInput()) return;
      else if (this.status.busy) this.options.abort();
      else if (!this.textarea?.plainText) this.stop();
      else {
        this.textarea.setText("");
        this.clipboardController.clearPendingImages();
      }
      return;
    }
    // Modals and selects are asked for *by* the manager (install confirms),
    // so they sit above it: route keys to them first or the popup eats the
    // answer.
    if (this.modals.hasConfirm()) {
      this.modals.handleConfirmKey(key);
      return;
    }
    if (this.modals.hasSelect()) {
      this.modals.handleSelectKey(key);
      return;
    }
    if (this.modals.hasInputModal()) {
      this.modals.handleInputKey(key);
      return;
    }
    if (this.managerPopup.isBlockingInput()) {
      if (this.managerPopup.isOpen()) {
        this.managerPopup.handleKey(key);
      } else {
        this.intercept(key);
      }
      return;
    }
    if (bindings.matches(key, "copy")) {
      this.intercept(key);
      void this.clipboardController.copyFromTextarea(this.textarea);
      return;
    }
    if (bindings.matches(key, "paste")) {
      this.intercept(key);
      void this.clipboardController.pasteIntoTextarea(this.textarea);
      return;
    }
    if (this.completion.isVisible() && !key.ctrl && !key.meta && !key.option && !key.super) {
      if (key.name === "up") {
        this.intercept(key);
        this.completion.moveUp();
        return;
      }
      if (key.name === "down") {
        this.intercept(key);
        this.completion.moveDown();
        return;
      }
      if (key.name === "escape") {
        this.intercept(key);
        this.completion.hide();
        return;
      }
    }
    if (bindings.matches(key, "cancel")) {
      this.intercept(key);
      if (this.status.busy) this.options.abort();
      else {
        this.textarea?.setText("");
        this.clipboardController.clearPendingImages();
      }
      return;
    }
    if (bindings.matches(key, "scrollUp")) {
      this.intercept(key);
      this.transcript.scrollBy(-10);
      return;
    }
    if (bindings.matches(key, "scrollDown")) {
      this.intercept(key);
      this.transcript.scrollBy(10);
      return;
    }
    if (bindings.matches(key, "scrollBottom")) {
      this.intercept(key);
      this.transcript.scrollToBottom();
      return;
    }
    if (bindings.matches(key, "toggleToolOutput")) {
      this.intercept(key);
      this.setVerbose(!this.isVerbose());
      return;
    }
    if (bindings.matches(key, "complete")) {
      if (this.completion.isVisible()) {
        this.intercept(key);
        this.acceptCompletion();
      }
      return;
    }
    if (bindings.matches(key, "historyPrev")) {
      if (
        (this.browsingHistory || this.isCursorOnFirstLine()) &&
        this.history.length > 0 &&
        this.historyIndex < this.history.length - 1
      ) {
        this.intercept(key);
        if (this.historyIndex === -1) this.historyDraft = this.textarea?.plainText ?? "";
        this.historyIndex += 1;
        this.browsingHistory = true;
        this.textarea?.setText(this.history[this.history.length - 1 - this.historyIndex] ?? "");
        return;
      }
      if (!this.browsingHistory) this.browsingHistory = false;
      return;
    }
    if (bindings.matches(key, "historyNext")) {
      if (this.historyIndex >= 0 && (this.browsingHistory || this.isCursorOnLastLine())) {
        this.intercept(key);
        this.historyIndex -= 1;
        this.browsingHistory = this.historyIndex >= 0;
        this.textarea?.setText(
          this.historyIndex === -1
            ? this.historyDraft
            : this.history[this.history.length - 1 - this.historyIndex] ?? "",
        );
        return;
      }
      if (this.historyIndex < 0) this.browsingHistory = false;
      return;
    }
    this.browsingHistory = false;
    if (bindings.matches(key, "newline")) {
      this.intercept(key);
      this.textarea?.newLine();
      return;
    }
    if (bindings.matches(key, "followUp")) {
      this.intercept(key);
      this.submitEditor(true);
      return;
    }
    if (bindings.matches(key, "submit")) {
      if (this.completion.isVisible()) {
        this.intercept(key);
        const typed = this.textarea?.plainText.trim() ?? "";
        if (this.completion.isExactMatch(typed)) {
          this.completion.hide();
          this.submitEditor(false);
        } else {
          this.acceptCompletion();
        }
        return;
      }
      this.intercept(key);
      this.submitEditor(false);
    }
  };

  private acceptCompletion(): void {
    const item = this.completion.selectedCommand();
    if (!item) return;
    this.textarea?.setText(`/${item.name} `);
    this.textarea?.gotoBufferEnd();
    this.completion.hide();
  }

  private isSlashCommand(text: string): boolean {
    // Command names never contain "/"; anything else (e.g. an absolute
    // file path like /var/folders/.../paste.png) is a regular message.
    const commandToken = text.split(/\s/, 1)[0] ?? "";
    return text.startsWith("/") && !commandToken.slice(1).includes("/");
  }

  private submitEditor(asFollowUp = false): void {
    this.completion.hide();
    const text = this.textarea?.plainText.trim() ?? "";
    if (!text) return;
    this.textarea?.setText("");
    this.historyIndex = -1;
    this.browsingHistory = false;
    this.historyDraft = "";
    if (this.isSlashCommand(text)) {
      this.clipboardController.clearPendingImages();
      this.runCommand(text);
      return;
    }
    this.history.push(text);
    this.appendBlock({
      id: `user-${Date.now()}-${this.transcript.blockCount()}`,
      kind: "user",
      text,
    });
    const images = this.clipboardController.takePendingImages();
    if (asFollowUp && this.status.busy && this.options.followUp) {
      const prevQueue = this.status.queue;
      this.status = { ...this.status, queue: prevQueue + 1 };
      this.updateFooter();
      try {
        void Promise.resolve(
          this.options.followUp(text, ...(images.length ? [images] : [])),
        ).catch((error: unknown) => {
          this.notify(error instanceof Error ? error.message : String(error), "error");
        });
      } catch (error: unknown) {
        if (this.status.queue === prevQueue + 1) {
          this.status = { ...this.status, queue: prevQueue };
          this.updateFooter();
        }
        this.notify(error instanceof Error ? error.message : String(error), "error");
      }
      return;
    }
    void this.options.submit(text, ...(images.length ? [images] : [])).catch((error: unknown) => {
      this.notify(error instanceof Error ? error.message : String(error), "error");
    });
  }

  private runCommand(text: string): void {
    const body = text.slice(1);
    const space = body.indexOf(" ");
    const name = space < 0 ? body : body.slice(0, space);
    const args = space < 0 ? "" : body.slice(space + 1).trim();
    if (name === "help") {
      const lines = this.options.commands
        .map((command) => `/${command.name}  ${command.description}`)
        .join("\n");
      this.notify(lines || "No commands");
      return;
    }
    const command = this.options.commands.find((candidate) => candidate.name === name);
    if (!command) {
      this.notify(`Unknown command: /${name}`, "warn");
      return;
    }
    void Promise.resolve(command.run(args)).catch((error: unknown) => {
      this.notify(error instanceof Error ? error.message : String(error), "error");
    });
  }

  private footerLeftContent(): string {
    const inputTitle = this.modals.inputModalTitle();
    if (inputTitle !== undefined) return `${this.symbol("search")} ${inputTitle}`;
    const managerTitle = this.managerPopup.activeTitle();
    if (managerTitle !== undefined) {
      return `${this.symbol("skills")} managing ${managerTitle.toLowerCase()}`;
    }
    const usage = this.status.context
      ? `${this.symbol("context")} ${this.status.context}`
      : this.status.tokens
        ? `${this.symbol("context")} ${this.status.tokens} tok`
        : "";
    if (this.modals.hasConfirm()) return `${this.symbol("permission")} waiting for permission`;
    if (this.modals.hasSelect()) return "select an item";
    if (this.status.busy) {
      const activity = this.status.activity ?? "working";
      const elapsed = this.status.startedAt
        ? `${this.symbol("duration")} ${formatElapsed(Date.now() - this.status.startedAt)}`
        : "";
      const suffix = [
        elapsed,
        usage,
        this.status.queue > 0 ? `${this.symbol("queue")} ${this.status.queue} queued` : "",
        this.yolo ? `${this.symbol("yolo")} YOLO` : "",
      ]
        .filter(Boolean)
        .join(" · ");
      return `${this.theme.spinner[this.spinner % this.theme.spinner.length] ?? "⠋"} ${activity}${suffix ? ` · ${suffix}` : ""}`;
    }
    return `${this.symbol("ready")}${this.status.duration ? ` · ${this.symbol("duration")} ${this.status.duration}` : ""}${usage ? ` · ${usage}` : ""}${this.transcript.isVerbose() ? " · verbose" : ""}${this.yolo ? ` · ${this.symbol("yolo")} YOLO` : ""}`;
  }

  private footerRightContent(): string {
    const bindings = this.options.keybindings;
    if (this.modals.hasInputModal()) return "enter confirm · esc cancel";
    const managerHint = this.managerPopup.footerHint();
    if (managerHint !== undefined) return managerHint;
    if (this.modals.hasConfirm()) {
      return `${bindings.get("modalAllow")[0]} allow · ${bindings.get("modalSession")[0]} session · ${bindings.get("modalDeny")[0]} deny`;
    }
    if (this.modals.hasSelect()) return "↑↓ select · enter confirm · esc cancel";
    if (this.completion.isVisible()) return "↑↓ choose · tab insert · esc close";
    if (this.status.busy) {
      return `${bindings.get("cancel")[0]} abort · ${bindings.get("toggleToolOutput")[0]} tools`;
    }
    return `${bindings.get("submit")[0]} send · / commands · ${bindings.get("toggleToolOutput")[0]} tools`;
  }

  private updateFooter(): void {
    if (!this.footerLeft || !this.footerRight) return;
    this.footerLeft.content = this.footerLeftContent();
    this.footerRight.content = this.footerRightContent();
    this.footerLeft.fg =
      this.modals.hasConfirm() || this.yolo
        ? this.color("warning")
        : this.status.busy
          ? this.color("accent")
          : this.color("success");
    this.footerRight.fg = this.color("muted");
  }
}
