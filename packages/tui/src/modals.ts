import {
  BoxRenderable,
  InputRenderable,
  ScrollBoxRenderable,
  TextRenderable,
  type CliRenderer,
  type KeyEvent,
} from "@opentui/core";
import type { KeybindingsManager } from "./keybindings.js";
import type { Theme, ThemeToken } from "./theme.js";
import type { ModalDecision, NoticeLevel } from "./types.js";

type SelectState = {
  title: string;
  items: Array<{ label: string; value: string }>;
  index: number;
  resolve: (value: string | undefined) => void;
};

type ConfirmState = {
  title: string;
  message: string;
  resolve: (value: ModalDecision) => void;
};

type InputModalState = {
  title: string;
  box: BoxRenderable;
  titleText: TextRenderable;
  input: InputRenderable;
  resolve: (value: string | undefined) => void;
};

export type ModalsHost = {
  getRenderer: () => CliRenderer | undefined;
  getRoot: () => BoxRenderable | undefined;
  getTheme: () => Theme;
  isStopped: () => boolean;
  keybindings: KeybindingsManager;
  notify: (text: string, level?: NoticeLevel) => void;
  hideCompletion: () => void;
  blurEditor: () => void;
  focusEditor: () => void;
  blurManagerInput: () => void;
  restoreFocus: () => void;
  updateFooter: () => void;
};

function intercept(key: KeyEvent): void {
  key.preventDefault();
  key.stopPropagation();
}

function countWrappedLines(text: string, width: number): number {
  const maxW = Math.max(1, width);
  let total = 0;
  for (const line of text.split("\n")) {
    if (line.length === 0) {
      total += 1;
      continue;
    }
    let current = 0;
    let lineCount = 1;
    for (const token of line.split(/(\s+)/)) {
      if (!token) continue;
      if (current === 0) {
        if (token.length <= maxW) {
          current = token.length;
        } else {
          const extra = Math.ceil(token.length / maxW) - 1;
          lineCount += extra;
          current = token.length - extra * maxW;
        }
      } else if (current + token.length <= maxW) {
        current += token.length;
      } else {
        lineCount += 1;
        const trimmed = token.trimStart();
        if (trimmed.length <= maxW) {
          current = trimmed.length;
        } else {
          const extra = Math.ceil(trimmed.length / maxW) - 1;
          lineCount += extra;
          current = trimmed.length - extra * maxW;
        }
      }
    }
    total += lineCount;
  }
  return Math.max(1, total);
}

export class ModalsController {
  private readonly host: ModalsHost;
  private modal: ConfirmState | undefined;
  private modalBox: BoxRenderable | undefined;
  private modalScroll: ScrollBoxRenderable | undefined;
  private selectState: SelectState | undefined;
  private selectBox: BoxRenderable | undefined;
  private inputModal: InputModalState | undefined;

  constructor(host: ModalsHost) {
    this.host = host;
  }

  hasConfirm(): boolean {
    return this.modal !== undefined;
  }

  hasSelect(): boolean {
    return this.selectState !== undefined;
  }

  hasInputModal(): boolean {
    return this.inputModal !== undefined;
  }

  inputModalTitle(): string | undefined {
    return this.inputModal?.title;
  }

  hasAny(): boolean {
    return this.hasConfirm() || this.hasSelect() || this.hasInputModal();
  }

  confirm(title: string, message: string): Promise<ModalDecision> {
    if (this.host.isStopped() || !this.host.getRenderer() || !this.host.getRoot()) {
      return Promise.resolve("deny");
    }
    this.host.hideCompletion();
    this.modal?.resolve("deny");
    const state = Promise.withResolvers<ModalDecision>();
    this.modal = { title, message, resolve: state.resolve };
    this.renderModal();
    return state.promise;
  }

  select(
    title: string,
    items: Array<{ label: string; value: string }>,
  ): Promise<string | undefined> {
    if (this.host.isStopped() || !this.host.getRenderer() || !this.host.getRoot()) {
      return Promise.resolve(undefined);
    }
    if (items.length === 0) {
      this.host.notify("Nothing to select", "warn");
      return Promise.resolve(undefined);
    }
    this.host.hideCompletion();
    this.selectState?.resolve(undefined);
    const state = Promise.withResolvers<string | undefined>();
    this.selectState = { title, items, index: 0, resolve: state.resolve };
    this.renderSelect();
    return state.promise;
  }

  promptInput(title: string, placeholder: string): Promise<string | undefined> {
    const renderer = this.host.getRenderer();
    const root = this.host.getRoot();
    if (this.host.isStopped() || !renderer || !root) return Promise.resolve(undefined);
    this.host.hideCompletion();
    this.inputModal?.resolve(undefined);
    this.inputModal?.box.destroyRecursively();
    const theme = this.host.getTheme();
    const state = Promise.withResolvers<string | undefined>();
    const box = new BoxRenderable(renderer, {
      id: "input-modal",
      position: "absolute",
      top: "34%",
      left: "15%",
      width: "70%",
      height: 5,
      border: true,
      borderStyle: "rounded",
      borderColor: this.color("accent"),
      backgroundColor: theme.background,
      paddingX: 1,
      flexDirection: "column",
      zIndex: 120,
    });
    const titleText = new TextRenderable(renderer, {
      content: title,
      fg: this.color("accent"),
      wrapMode: "none",
      truncate: true,
      width: "100%",
    });
    box.add(titleText);
    const input: InputRenderable = new InputRenderable(renderer, {
      width: "100%",
      placeholder,
      placeholderColor: this.color("inputPlaceholder"),
      backgroundColor: theme.colors.inputBg,
      textColor: this.color("inputText"),
      focusedBackgroundColor: theme.colors.inputBg,
      focusedTextColor: this.color("inputText"),
      cursorColor: this.color("inputFocus"),
      onSubmit: () => this.finishInput(input.value),
    });
    box.add(input);
    root.add(box);
    this.host.blurEditor();
    this.host.blurManagerInput();
    this.inputModal = { title, box, titleText, input, resolve: state.resolve };
    input.focus();
    this.host.updateFooter();
    renderer.requestRender();
    return state.promise;
  }

  handleInputKey(key: KeyEvent): void {
    if (!this.inputModal) return;
    if (key.name === "escape") {
      intercept(key);
      this.finishInput(undefined);
    } else if (key.name === "return" || key.name === "enter") {
      intercept(key);
      this.finishInput(this.inputModal.input.value);
    }
  }

  handleConfirmKey(key: KeyEvent): void {
    intercept(key);
    const bindings = this.host.keybindings;
    if (bindings.matches(key, "modalAllow")) this.finishModal("allow");
    else if (bindings.matches(key, "modalSession")) this.finishModal("session");
    else if (bindings.matches(key, "modalDeny") || bindings.matches(key, "cancel")) {
      this.finishModal("deny");
    } else if (key.name === "up") {
      this.modalScroll?.scrollBy(-1);
      this.host.getRenderer()?.requestRender();
    } else if (key.name === "down") {
      this.modalScroll?.scrollBy(1);
      this.host.getRenderer()?.requestRender();
    } else if (bindings.matches(key, "scrollUp")) {
      this.modalScroll?.scrollBy(-5);
      this.host.getRenderer()?.requestRender();
    } else if (bindings.matches(key, "scrollDown")) {
      this.modalScroll?.scrollBy(5);
      this.host.getRenderer()?.requestRender();
    }
  }

  handleSelectKey(key: KeyEvent): void {
    intercept(key);
    const state = this.selectState;
    if (!state) return;
    if (key.name === "up") state.index = Math.max(0, state.index - 1);
    else if (key.name === "down") state.index = Math.min(state.items.length - 1, state.index + 1);
    else if (key.name === "return" || key.name === "enter") {
      this.finishSelect(state.items[state.index]?.value);
      return;
    } else if (key.name === "escape") {
      this.finishSelect(undefined);
      return;
    }
    this.renderSelect();
    this.host.getRenderer()?.requestRender();
  }

  cancelConfirm(): void {
    this.finishModal("deny");
  }

  cancelSelect(): void {
    this.finishSelect(undefined);
  }

  cancelInput(): void {
    this.finishInput(undefined);
  }

  applyTheme(theme: Theme): void {
    if (this.inputModal) {
      this.inputModal.box.backgroundColor = theme.background;
      this.inputModal.box.borderColor = theme.colors.accent;
      this.inputModal.titleText.fg = theme.colors.accent;
      this.inputModal.input.backgroundColor = theme.colors.inputBg;
      this.inputModal.input.textColor = theme.colors.inputText;
      this.inputModal.input.focusedBackgroundColor = theme.colors.inputBg;
      this.inputModal.input.focusedTextColor = theme.colors.inputText;
      this.inputModal.input.cursorColor = theme.colors.inputFocus;
      this.inputModal.input.placeholderColor = theme.colors.inputPlaceholder;
    }
    if (this.modal) this.renderModal();
    if (this.selectState) this.renderSelect();
  }

  dispose(): void {
    const modal = this.modal;
    this.modal = undefined;
    this.modalBox?.destroyRecursively();
    this.modalBox = undefined;
    this.modalScroll = undefined;
    modal?.resolve("deny");

    const inputModal = this.inputModal;
    this.inputModal = undefined;
    inputModal?.box.destroyRecursively();
    inputModal?.resolve(undefined);

    const selectState = this.selectState;
    this.selectState = undefined;
    this.selectBox?.destroyRecursively();
    this.selectBox = undefined;
    selectState?.resolve(undefined);
  }

  private color(token: ThemeToken): string {
    return this.host.getTheme().colors[token];
  }

  private finishInput(value: string | undefined): void {
    const modal = this.inputModal;
    if (!modal) return;
    this.inputModal = undefined;
    modal.box.destroyRecursively();
    modal.resolve(value);
    if (!this.host.isStopped()) {
      this.host.restoreFocus();
      this.host.updateFooter();
    }
  }

  private finishModal(decision: ModalDecision): void {
    const modal = this.modal;
    this.modal = undefined;
    this.modalBox?.destroyRecursively();
    this.modalBox = undefined;
    this.modalScroll = undefined;
    modal?.resolve(decision);
    if (!this.host.isStopped()) {
      this.host.restoreFocus();
      this.host.updateFooter();
    }
  }

  private finishSelect(value: string | undefined): void {
    const state = this.selectState;
    if (!state) return;
    this.selectState = undefined;
    this.selectBox?.destroyRecursively();
    this.selectBox = undefined;
    state.resolve(value);
    if (!this.host.isStopped()) {
      this.host.restoreFocus();
      this.host.updateFooter();
    }
  }

  private renderModal(): void {
    const renderer = this.host.getRenderer();
    const root = this.host.getRoot();
    if (!renderer || !root || !this.modal) return;
    const theme = this.host.getTheme();
    this.modalBox?.destroyRecursively();
    this.modalBox = undefined;
    this.modalScroll = undefined;
    this.host.blurEditor();
    this.host.blurManagerInput();

    const bindings = this.host.keybindings;
    const hintsText = `[${bindings.get("modalAllow")[0]}] allow once   [${bindings.get("modalSession")[0]}] allow for session   [${bindings.get("modalDeny")[0]}] deny`;
    const viewportW = Math.max(20, renderer.width);
    const viewportH = Math.max(6, renderer.height);
    // 80% box width minus border (2), horizontal padding (2), and 1 col for scrollbar
    const innerW = Math.max(12, Math.floor(viewportW * 0.8) - 5);
    const hintLines = countWrappedLines(hintsText, innerW);
    const messageLines = countWrappedLines(this.modal.message, innerW);

    const maxBoxHeight = Math.max(
      4 + hintLines,
      Math.min(viewportH - 2, Math.floor(viewportH * 0.85)),
    );
    const normalFixedRows = 4 + 1 + 1 + 1 + hintLines; // border(2) + padY(2) + title(1) + 2 gaps + hints
    const compact = maxBoxHeight <= normalFixedRows;
    const paddingY = compact ? 0 : 1;
    const gap = compact ? 0 : 1;
    const fixedRows = 2 + paddingY * 2 + 1 + gap * 2 + hintLines;
    const maxMessageHeight = Math.max(1, maxBoxHeight - fixedRows);
    const messageHeight = Math.min(messageLines, maxMessageHeight);
    const boxHeight = Math.min(viewportH, fixedRows + messageHeight);
    const top = Math.max(0, Math.floor((viewportH - boxHeight) / 2));

    const box = new BoxRenderable(renderer, {
      id: "permission-modal",
      position: "absolute",
      top,
      left: "10%",
      width: "80%",
      height: boxHeight,
      border: true,
      borderStyle: "rounded",
      borderColor: this.color("warning"),
      backgroundColor: theme.background,
      paddingX: 1,
      paddingY,
      flexDirection: "column",
      zIndex: 130,
    });
    box.add(
      new TextRenderable(renderer, {
        content: this.modal.title,
        fg: this.color("warning"),
        wrapMode: "none",
        truncate: true,
        width: "100%",
        height: 1,
        flexShrink: 0,
      }),
    );
    const scroll = new ScrollBoxRenderable(renderer, {
      id: "permission-modal-body",
      width: "100%",
      height: messageHeight,
      flexGrow: 1,
      minHeight: 1,
      marginTop: gap,
      scrollbarOptions: {
        trackOptions: {
          foregroundColor: theme.colors.border,
          backgroundColor: theme.background,
        },
      },
    });
    scroll.focusable = false;
    scroll.add(
      new TextRenderable(renderer, {
        content: this.modal.message,
        fg: this.color("fg"),
        wrapMode: "word",
        width: "100%",
      }),
    );
    box.add(scroll);
    box.add(
      new TextRenderable(renderer, {
        content: hintsText,
        fg: this.color("muted"),
        wrapMode: "word",
        width: "100%",
        height: hintLines,
        flexShrink: 0,
        marginTop: gap,
      }),
    );
    root.add(box);
    this.modalBox = box;
    this.modalScroll = scroll;
    this.host.updateFooter();
    renderer.requestRender();
  }

  private renderSelect(): void {
    const renderer = this.host.getRenderer();
    const root = this.host.getRoot();
    if (!renderer || !root || !this.selectState) return;
    const theme = this.host.getTheme();
    this.selectBox?.destroyRecursively();
    this.host.blurEditor();
    const state = this.selectState;
    const visible = Math.min(6, state.items.length);
    const box = new BoxRenderable(renderer, {
      id: "select-modal",
      position: "absolute",
      top: "22%",
      left: "12%",
      width: "76%",
      height: visible + 7,
      border: true,
      borderStyle: "rounded",
      borderColor: this.color("accent"),
      backgroundColor: theme.background,
      padding: 1,
      flexDirection: "column",
      zIndex: 130,
    });
    box.add(
      new TextRenderable(renderer, {
        content: state.title,
        fg: this.color("accent"),
        wrapMode: "none",
        truncate: true,
        width: "100%",
      }),
    );
    const start = Math.max(0, Math.min(state.index - 3, state.items.length - visible));
    for (let index = start; index < start + visible; index += 1) {
      const item = state.items[index];
      if (!item) continue;
      box.add(
        new TextRenderable(renderer, {
          content: `${index === state.index ? "› " : "  "}${item.label}`,
          fg: index === state.index ? this.color("accent") : this.color("fg"),
          wrapMode: "none",
          truncate: true,
          width: "100%",
        }),
      );
    }
    box.add(
      new TextRenderable(renderer, {
        content: "Enter select · Esc cancel",
        fg: this.color("muted"),
        wrapMode: "none",
        truncate: true,
        width: "100%",
        marginTop: 1,
      }),
    );
    root.add(box);
    this.selectBox = box;
    this.host.updateFooter();
    renderer.requestRender();
  }
}
