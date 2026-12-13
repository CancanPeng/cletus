import {
  BoxRenderable,
  InputRenderable,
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
  input: InputRenderable;
  resolve: (value: string | undefined) => void;
};

export type ModalsHost = {
  getRenderer: () => CliRenderer | undefined;
  getRoot: () => BoxRenderable | undefined;
  getTheme: () => Theme;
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

export class ModalsController {
  private readonly host: ModalsHost;
  private modal: ConfirmState | undefined;
  private modalBox: BoxRenderable | undefined;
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
    if (!renderer || !root) return Promise.resolve(undefined);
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
    box.add(
      new TextRenderable(renderer, {
        content: title,
        fg: this.color("accent"),
        wrapMode: "none",
        truncate: true,
        width: "100%",
      }),
    );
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
    this.inputModal = { title, box, input, resolve: state.resolve };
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
    }
  }

  handleSelectKey(key: KeyEvent): void {
    intercept(key);
    const state = this.selectState;
    if (!state) return;
    if (key.name === "up") state.index = Math.max(0, state.index - 1);
    else if (key.name === "down") state.index = Math.min(state.items.length - 1, state.index + 1);
    else if (key.name === "return") {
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
    }
    if (this.modal) this.renderModal();
    if (this.selectState) this.renderSelect();
  }

  dispose(): void {
    this.modal?.resolve("deny");
    this.modal = undefined;
    this.modalBox = undefined;
    this.inputModal?.resolve(undefined);
    this.inputModal = undefined;
    this.selectState?.resolve(undefined);
    this.selectState = undefined;
    this.selectBox = undefined;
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
    this.host.focusEditor();
    this.host.updateFooter();
  }

  private finishModal(decision: ModalDecision): void {
    const modal = this.modal;
    this.modal = undefined;
    this.modalBox?.destroyRecursively();
    this.modalBox = undefined;
    modal?.resolve(decision);
    this.host.restoreFocus();
    this.host.updateFooter();
  }

  private finishSelect(value: string | undefined): void {
    const state = this.selectState;
    if (!state) return;
    this.selectState = undefined;
    this.selectBox?.destroyRecursively();
    this.selectBox = undefined;
    state.resolve(value);
    this.host.restoreFocus();
    this.host.updateFooter();
  }

  private renderModal(): void {
    const renderer = this.host.getRenderer();
    const root = this.host.getRoot();
    if (!renderer || !root || !this.modal) return;
    const theme = this.host.getTheme();
    this.modalBox?.destroyRecursively();
    this.host.blurEditor();
    this.host.blurManagerInput();
    const box = new BoxRenderable(renderer, {
      id: "permission-modal",
      position: "absolute",
      top: "28%",
      left: "10%",
      width: "80%",
      height: 10,
      border: true,
      borderStyle: "rounded",
      borderColor: this.color("warning"),
      backgroundColor: theme.background,
      padding: 1,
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
      }),
    );
    box.add(
      new TextRenderable(renderer, {
        content: this.modal.message,
        fg: this.color("fg"),
        wrapMode: "word",
        width: "100%",
        marginTop: 1,
      }),
    );
    const bindings = this.host.keybindings;
    box.add(
      new TextRenderable(renderer, {
        content: `[${bindings.get("modalAllow")[0]}] allow once   [${bindings.get("modalSession")[0]}] allow for session   [${bindings.get("modalDeny")[0]}] deny`,
        fg: this.color("muted"),
        wrapMode: "word",
        width: "100%",
        marginTop: 1,
      }),
    );
    root.add(box);
    this.modalBox = box;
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
