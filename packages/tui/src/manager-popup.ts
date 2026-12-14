import {
  BoxRenderable,
  InputRenderable,
  TextRenderable,
  type CliRenderer,
  type KeyEvent,
} from "@opentui/core";
import type { Theme, ThemeToken } from "./theme.js";
import type {
  ManagedItem,
  ManagedPromptTab,
  ManagedResult,
  ManagedSearchTab,
  ManagedTab,
  NoticeLevel,
} from "./types.js";

type ManagerState = {
  title: string;
  tabs: ManagedTab[];
  tabIndex: number;
  index: number;
  filter: string;
  query: string;
  input: InputRenderable | undefined;
  inputBox: BoxRenderable | undefined;
  inputTabId: string | undefined;
  results: ManagedResult[];
  resultIndex: number;
  searching: boolean;
  searchError: string | undefined;
  debounce: NodeJS.Timeout | undefined;
  controller: AbortController | undefined;
  resolve: () => void;
  closing: boolean;
  box: BoxRenderable | undefined;
  headerRow: TextRenderable | undefined;
  tabRow: TextRenderable | undefined;
  bodyBox: BoxRenderable | undefined;
};

export type ManagerPopupHost = {
  getRenderer: () => CliRenderer | undefined;
  getRoot: () => BoxRenderable | undefined;
  getTheme: () => Theme;
  isStopped: () => boolean;
  hideCompletion: () => void;
  blurEditor: () => void;
  focusEditor: () => void;
  notify: (text: string, level?: NoticeLevel) => void;
  updateFooter: () => void;
};

function intercept(key: KeyEvent): void {
  key.preventDefault();
  key.stopPropagation();
}

function isEnterKey(key: KeyEvent): boolean {
  return key.name === "return" || key.name === "enter";
}

function searchActionLabel(manager: ManagerState, tab: ManagedSearchTab): string {
  if (tab.actionLabel) return tab.actionLabel;
  return manager.title.toLowerCase() === "skills" ? "install" : "select";
}

function promptActionLabel(tab: ManagedPromptTab): string {
  if (tab.actionLabel) return tab.actionLabel;
  const id = tab.id.toLowerCase();
  const title = tab.title.toLowerCase();
  if (id === "install" || title === "install") return "install";
  if (id === "new" || title === "new") return "create";
  return "submit";
}

export function filterManagedItems(items: ManagedItem[], query: string): ManagedItem[] {
  if (!query) return items;
  const needle = query.toLowerCase();
  return items.filter((item) => item.id.toLowerCase().includes(needle));
}

export class ManagerPopupController {
  private readonly host: ManagerPopupHost;
  private manager: ManagerState | undefined;

  constructor(host: ManagerPopupHost) {
    this.host = host;
  }

  isOpen(): boolean {
    return this.manager !== undefined && !this.manager.closing;
  }

  isBlockingInput(): boolean {
    return this.manager !== undefined;
  }

  activeTitle(): string | undefined {
    return this.manager && !this.manager.closing ? this.manager.title : undefined;
  }

  footerHint(): string | undefined {
    const manager = this.manager;
    if (!manager || manager.closing) return undefined;
    const tab = manager.tabs[manager.tabIndex];
    if (!tab) return undefined;
    if (tab.kind === "search") {
      return `↑↓ pick · enter ${searchActionLabel(manager, tab)} · esc back`;
    }
    if (tab.kind === "prompt") {
      return `enter ${promptActionLabel(tab)} · esc back`;
    }
    return tab.onOpen
      ? "type filter · ↑↓ move · space cycle · enter open · esc close"
      : "type filter · ↑↓ move · space cycle · enter/esc close";
  }

  blurInput(): void {
    this.manager?.input?.blur();
  }

  focusInput(): boolean {
    if (!this.manager || this.manager.closing || !this.manager.input) return false;
    this.manager.input.focus();
    return true;
  }

  open(title: string, tabs: ManagedTab[]): Promise<void> {
    if (this.host.isStopped() || !this.host.getRenderer() || !this.host.getRoot()) {
      return Promise.resolve();
    }
    this.host.hideCompletion();
    if (this.manager) this.dispose();
    const state = Promise.withResolvers<void>();
    this.manager = {
      title,
      tabs,
      tabIndex: 0,
      index: 0,
      filter: "",
      query: "",
      input: undefined,
      inputBox: undefined,
      inputTabId: undefined,
      results: [],
      resultIndex: 0,
      searching: false,
      searchError: undefined,
      debounce: undefined,
      controller: undefined,
      resolve: state.resolve,
      closing: false,
      box: undefined,
      headerRow: undefined,
      tabRow: undefined,
      bodyBox: undefined,
    };
    this.render();
    return state.promise;
  }

  close(): void {
    const manager = this.manager;
    if (!manager || manager.closing) return;
    this.destroyUi(manager);
    this.finishClose(manager);
  }

  applyTheme(theme: Theme): void {
    const manager = this.manager;
    if (!manager || manager.closing) return;
    if (manager.box) {
      manager.box.backgroundColor = theme.background;
      manager.box.borderColor = theme.colors.accent;
    }
    if (manager.headerRow) {
      manager.headerRow.fg = theme.colors.accent;
    }
    if (manager.tabRow) {
      manager.tabRow.fg = theme.colors.muted;
    }
    if (manager.input) {
      manager.input.backgroundColor = theme.colors.inputBg;
      manager.input.textColor = theme.colors.inputText;
      manager.input.focusedBackgroundColor = theme.colors.inputBg;
      manager.input.focusedTextColor = theme.colors.inputText;
      manager.input.cursorColor = theme.colors.inputFocus;
      manager.input.placeholderColor = theme.colors.inputPlaceholder;
    }
    this.render();
  }

  dispose(): void {
    const manager = this.manager;
    if (!manager) return;
    this.manager = undefined;
    this.destroyUi(manager);
    manager.resolve();
  }

  handleKey(key: KeyEvent): void {
    const manager = this.manager;
    if (!manager || manager.closing) return;
    if (key.name === "tab") {
      intercept(key);
      manager.tabIndex = key.shift
        ? (manager.tabIndex - 1 + manager.tabs.length) % manager.tabs.length
        : (manager.tabIndex + 1) % manager.tabs.length;
      this.clearSearch();
      manager.index = 0;
      manager.resultIndex = 0;
      this.render();
      this.refreshList();
      return;
    }
    const tab = manager.tabs[manager.tabIndex];
    if (!tab) return;
    if (tab.kind !== "list") {
      if (
        key.name === "escape" ||
        isEnterKey(key) ||
        key.name === "up" ||
        key.name === "down"
      ) {
        intercept(key);
      }
      this.handleInputKey(key, tab);
      return;
    }
    intercept(key);
    if (isEnterKey(key)) {
      const item = this.visibleItems()[manager.index];
      if (item && tab.onOpen) {
        this.closeAndRun(() => tab.onOpen!(item));
      } else {
        this.close();
      }
      return;
    }
    if (key.name === "escape") {
      if (manager.filter) {
        manager.filter = "";
        manager.index = 0;
        this.render();
        return;
      }
      this.close();
      return;
    }
    const visible = this.visibleItems();
    if (key.name === "up") {
      manager.index = Math.max(0, manager.index - 1);
      this.render();
      return;
    }
    if (key.name === "down") {
      manager.index = Math.max(0, Math.min(visible.length - 1, manager.index + 1));
      this.render();
      return;
    }
    if (key.name === "backspace") {
      if (!manager.filter) return;
      manager.filter = manager.filter.slice(0, -1);
      manager.index = 0;
      this.render();
      return;
    }
    if (key.name === "space") {
      const item = visible[manager.index];
      if (!item || item.states.length === 0) return;
      const index = item.states.indexOf(item.state);
      item.state = item.states[(index + 1) % item.states.length] ?? item.states[0] ?? item.state;
      this.render();
      this.runSafe(() => tab.onCycle(item.id, item.state));
      return;
    }
    if (!key.ctrl && !key.meta && !key.option && !key.super) {
      const typed = key.sequence;
      if (!typed || typed.length !== 1) return;
      manager.filter += typed;
      manager.index = 0;
      this.render();
    }
  }

  private color(token: ThemeToken): string {
    return this.host.getTheme().colors[token];
  }

  private items(): ManagedItem[] {
    const manager = this.manager;
    const tab = manager?.tabs[manager.tabIndex];
    return tab && tab.kind === "list" ? tab.items : [];
  }

  private visibleItems(): ManagedItem[] {
    const manager = this.manager;
    if (!manager) return [];
    return filterManagedItems(this.items(), manager.filter);
  }

  private destroyUi(manager: ManagerState): void {
    clearTimeout(manager.debounce);
    manager.debounce = undefined;
    manager.controller?.abort();
    manager.controller = undefined;
    manager.inputBox?.destroyRecursively();
    manager.inputBox = undefined;
    manager.input = undefined;
    manager.inputTabId = undefined;
    manager.box?.destroyRecursively();
    manager.box = undefined;
    manager.headerRow = undefined;
    manager.tabRow = undefined;
    manager.bodyBox = undefined;
  }

  private finishClose(manager: ManagerState): void {
    if (this.manager !== manager) return;
    this.manager = undefined;
    manager.resolve();
    if (!this.host.isStopped()) {
      this.host.focusEditor();
      this.host.updateFooter();
      this.host.getRenderer()?.requestRender();
    }
  }

  private closeAndRun(action: () => Promise<void> | void): void {
    const manager = this.manager;
    if (!manager || manager.closing) return;
    manager.closing = true;
    this.destroyUi(manager);
    this.host.blurEditor();
    this.host.updateFooter();
    this.host.getRenderer()?.requestRender();

    let result: Promise<void> | void;
    try {
      result = action();
    } catch (error: unknown) {
      if (!this.host.isStopped()) {
        this.host.notify(error instanceof Error ? error.message : String(error), "error");
      }
      this.finishClose(manager);
      return;
    }

    void Promise.resolve(result)
      .catch((error: unknown) => {
        if (this.host.isStopped()) return;
        this.host.notify(error instanceof Error ? error.message : String(error), "error");
      })
      .finally(() => {
        this.finishClose(manager);
      });
  }

  private runSafe(action: () => Promise<void> | void): void {
    try {
      void Promise.resolve(action()).catch((error: unknown) => {
        if (this.host.isStopped()) return;
        this.host.notify(error instanceof Error ? error.message : String(error), "error");
      });
    } catch (error: unknown) {
      if (this.host.isStopped()) return;
      this.host.notify(error instanceof Error ? error.message : String(error), "error");
    }
  }

  /** Reload the list tab's items, if it knows how. Keeps the popup open. */
  private refreshList(): void {
    const manager = this.manager;
    const tab = manager?.tabs[manager.tabIndex];
    if (!manager || manager.closing || tab?.kind !== "list" || !tab.refresh) return;
    let pending: Promise<ManagedItem[]>;
    try {
      pending = Promise.resolve(tab.refresh());
    } catch (error: unknown) {
      if (!this.host.isStopped()) {
        this.host.notify(error instanceof Error ? error.message : String(error), "error");
      }
      return;
    }
    void pending
      .then((items) => {
        if (this.manager !== manager || manager.closing || this.host.isStopped()) return;
        tab.items = items;
        if (manager.tabs[manager.tabIndex] === tab) {
          const visible = this.visibleItems();
          manager.index = visible.length === 0 ? 0 : Math.min(manager.index, visible.length - 1);
          this.render();
        }
      })
      .catch((error: unknown) => {
        if (this.manager !== manager || manager.closing || this.host.isStopped()) return;
        this.host.notify(error instanceof Error ? error.message : String(error), "error");
      });
  }

  private clearSearch(): void {
    const manager = this.manager;
    if (!manager) return;
    clearTimeout(manager.debounce);
    manager.debounce = undefined;
    manager.controller?.abort();
    manager.controller = undefined;
    manager.query = "";
    manager.searching = false;
    manager.searchError = undefined;
    manager.results = [];
  }

  private handleInputKey(key: KeyEvent, tab: ManagedSearchTab | ManagedPromptTab): void {
    const manager = this.manager;
    if (!manager || manager.closing) return;
    if (key.name === "escape") {
      const back = manager.tabs.findIndex((candidate) => candidate.kind === "list");
      if (back < 0) {
        this.close();
        return;
      }
      manager.tabIndex = back;
      this.clearSearch();
      manager.index = 0;
      manager.resultIndex = 0;
      this.render();
      this.refreshList();
      return;
    }
    if (tab.kind === "search" && (key.name === "up" || key.name === "down")) {
      if (manager.results.length === 0) return;
      manager.resultIndex =
        key.name === "up"
          ? Math.max(0, manager.resultIndex - 1)
          : Math.min(manager.results.length - 1, manager.resultIndex + 1);
      this.renderBody();
      this.host.getRenderer()?.requestRender();
      return;
    }
    if (isEnterKey(key)) {
      if (tab.kind === "search") {
        const result = manager.results[manager.resultIndex];
        if (!result) return;
        this.runSafe(() => tab.onAccept(result));
        return;
      }
      const value = manager.input?.value.trim() ?? "";
      if (!value) return;
      if (tab.closeOnSubmit) {
        this.closeAndRun(() => tab.onSubmit(value));
        return;
      }
      this.runSafe(() => tab.onSubmit(value));
      manager.input?.setText("");
      this.renderBody();
      this.host.getRenderer()?.requestRender();
    }
  }

  private ensureInput(): void {
    const manager = this.manager;
    const renderer = this.host.getRenderer();
    const tab = manager?.tabs[manager.tabIndex];
    if (!manager || !manager.box || !renderer) return;
    const wanted = tab && tab.kind !== "list" ? tab.id : undefined;
    if (manager.inputTabId === wanted) return;
    manager.inputBox?.destroyRecursively();
    manager.inputBox = undefined;
    manager.input = undefined;
    manager.inputTabId = wanted;
    if (!wanted || !tab || tab.kind === "list") return;
    const theme = this.host.getTheme();
    const inputBox = new BoxRenderable(renderer, {
      id: "skills-manager-input",
      width: "100%",
      height: 1,
      flexShrink: 0,
      flexDirection: "column",
    });
    const input: InputRenderable = new InputRenderable(renderer, {
      width: "100%",
      placeholder: tab.placeholder,
      placeholderColor: this.color("inputPlaceholder"),
      backgroundColor: theme.colors.inputBg,
      textColor: this.color("inputText"),
      focusedBackgroundColor: theme.colors.inputBg,
      focusedTextColor: this.color("inputText"),
      cursorColor: this.color("inputFocus"),
    });
    input.onContentChange = () => this.onInputChange();
    inputBox.add(input);
    manager.box.add(inputBox);
    manager.inputBox = inputBox;
    manager.input = input;
    input.focus();
  }

  private onInputChange(): void {
    const manager = this.manager;
    const tab = manager?.tabs[manager.tabIndex];
    if (!manager || tab?.kind !== "search") return;
    const query = manager.input?.value.trim() ?? "";
    manager.query = query;
    clearTimeout(manager.debounce);
    manager.debounce = undefined;
    manager.controller?.abort();
    manager.controller = undefined;
    manager.searching = false;
    manager.searchError = undefined;
    if (!query) {
      manager.results = [];
      manager.resultIndex = 0;
      this.render();
      return;
    }
    manager.results = [];
    manager.resultIndex = 0;
    manager.searching = true;
    this.render();
    manager.debounce = setTimeout(() => {
      manager.debounce = undefined;
      if (this.manager !== manager || manager.closing || this.host.isStopped()) return;
      void this.runSearch(tab, query);
    }, 250);
  }

  private async runSearch(tab: ManagedSearchTab, query: string): Promise<void> {
    const manager = this.manager;
    if (!manager || manager.closing || this.host.isStopped()) return;
    const controller = new AbortController();
    manager.controller = controller;
    try {
      const results = await tab.search(query, controller.signal);
      if (
        this.manager !== manager ||
        manager.closing ||
        this.host.isStopped() ||
        controller.signal.aborted
      ) {
        return;
      }
      manager.results = results;
      manager.resultIndex = 0;
      manager.searching = false;
      manager.searchError = undefined;
    } catch (error) {
      if (
        this.manager !== manager ||
        manager.closing ||
        this.host.isStopped() ||
        controller.signal.aborted
      ) {
        return;
      }
      manager.searching = false;
      manager.searchError = error instanceof Error ? error.message : String(error);
    }
    this.render();
  }

  private render(): void {
    const renderer = this.host.getRenderer();
    const root = this.host.getRoot();
    const manager = this.manager;
    if (!renderer || !root || !manager) return;
    const theme = this.host.getTheme();
    this.host.blurEditor();
    if (!manager.box) {
      const box = new BoxRenderable(renderer, {
        id: "skills-manager",
        position: "absolute",
        top: "12%",
        left: "8%",
        width: "84%",
        border: true,
        borderStyle: "rounded",
        borderColor: this.color("accent"),
        backgroundColor: theme.background,
        paddingX: 1,
        flexDirection: "column",
        zIndex: 110,
      });
      const headerRow = new TextRenderable(renderer, {
        content: "",
        fg: this.color("accent"),
        wrapMode: "none",
        truncate: true,
        width: "100%",
      });
      const tabRow = new TextRenderable(renderer, {
        content: "",
        fg: this.color("muted"),
        wrapMode: "none",
        truncate: true,
        width: "100%",
      });
      const bodyBox = new BoxRenderable(renderer, {
        id: "skills-manager-body",
        width: "100%",
        flexDirection: "column",
        flexShrink: 0,
      });
      box.add(headerRow);
      box.add(tabRow);
      box.add(bodyBox);
      root.add(box);
      manager.box = box;
      manager.headerRow = headerRow;
      manager.tabRow = tabRow;
      manager.bodyBox = bodyBox;
    }
    this.ensureInput();
    this.syncShell();
    this.renderBody();
    this.host.updateFooter();
    renderer.requestRender();
  }

  private syncShell(): void {
    const manager = this.manager;
    if (!manager || !manager.box || !manager.headerRow || !manager.tabRow) return;
    const tab = manager.tabs[manager.tabIndex];
    const visible = this.visibleItems();
    const total = this.items().length;
    const counts =
      tab?.kind === "list" && total > 0
        ? `${manager.title}  ${visible.length}/${total}`
        : manager.title;
    const active =
      tab?.kind === "list" ? manager.filter : tab?.kind === "search" ? manager.query : "";
    manager.headerRow.content = active ? `${counts}  /${active}` : counts;
    manager.tabRow.content = manager.tabs
      .map((candidate, index) =>
        index === manager.tabIndex ? `[${candidate.title}]` : ` ${candidate.title} `,
      )
      .join(" ");
    const rows =
      tab?.kind === "list"
        ? Math.min(8, Math.max(visible.length, 1))
        : tab?.kind === "search"
          ? Math.min(6, Math.max(manager.results.length, 1))
          : 1;
    manager.box.height = rows + (tab?.kind === "list" ? 6 : 7);
  }

  private renderBody(): void {
    const manager = this.manager;
    const renderer = this.host.getRenderer();
    if (!manager?.bodyBox || !renderer) return;
    const body = manager.bodyBox;
    for (const child of [...body.getChildren()]) child.destroyRecursively();
    const tab = manager.tabs[manager.tabIndex];
    if (!tab) return;
    const text = (content: string, fg: string): TextRenderable =>
      new TextRenderable(renderer, {
        content,
        fg,
        wrapMode: "none",
        truncate: true,
        width: "100%",
      });
    if (tab.kind === "search") {
      if (manager.searchError) {
        body.add(text(manager.searchError, this.color("error")));
      } else if (manager.searching) {
        body.add(text("searching…", this.color("muted")));
      } else if (manager.results.length === 0) {
        const emptyHint =
          tab.emptyHint ??
          (manager.title.toLowerCase() === "skills"
            ? "type to search skills.sh"
            : "type to search");
        body.add(text(manager.query ? "no results" : emptyHint, this.color("muted")));
      }
      const rows = Math.min(6, manager.results.length);
      const start = Math.max(0, Math.min(manager.resultIndex - 2, manager.results.length - rows));
      for (let rowIndex = 0; rowIndex < rows; rowIndex += 1) {
        const result = manager.results[start + rowIndex];
        if (!result) continue;
        const selected = start + rowIndex === manager.resultIndex;
        body.add(
          text(
            `${selected ? "› " : "  "}${result.label}`,
            selected ? this.color("accent") : this.color("fg"),
          ),
        );
      }
      body.add(
        text(
          `↑↓ pick · enter ${searchActionLabel(manager, tab)} · esc back`,
          this.color("muted"),
        ),
      );
      return;
    }
    if (tab.kind === "prompt") {
      body.add(text(`enter ${promptActionLabel(tab)} · esc back`, this.color("muted")));
      return;
    }
    const visible = this.visibleItems();
    const rows = Math.min(8, Math.max(visible.length, 1));
    if (visible.length === 0) {
      body.add(text("no matches", this.color("muted")));
    }
    const start = Math.max(0, Math.min(manager.index - 3, visible.length - rows));
    for (let rowIndex = 0; rowIndex < rows; rowIndex += 1) {
      const item = visible[start + rowIndex];
      if (!item) continue;
      const selected = start + rowIndex === manager.index;
      body.add(
        new TextRenderable(renderer, {
          content: `${selected ? "› " : "  "}[${item.state}] ${item.label}`,
          fg: selected ? this.color("accent") : this.color("fg"),
          wrapMode: "none",
          truncate: true,
          width: "100%",
        }),
      );
    }
    body.add(
      text(
        tab.onOpen
          ? "type to filter · space cycle · enter open · esc clear/close"
          : "type to filter · space cycle · esc clear/close",
        this.color("muted"),
      ),
    );
  }
}
