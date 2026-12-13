import { BoxRenderable, TextRenderable, type CliRenderer } from "@opentui/core";
import type { Theme, ThemeToken } from "./theme.js";
import type { SlashCommand } from "./types.js";

export type CompletionHost = {
  getRenderer: () => CliRenderer | undefined;
  getRoot: () => BoxRenderable | undefined;
  getTheme: () => Theme;
  updateFooter: () => void;
};

export class CompletionController {
  private readonly host: CompletionHost;
  private box: BoxRenderable | undefined;
  private rows: TextRenderable[] = [];
  private items: SlashCommand[] = [];
  private index = 0;

  constructor(host: CompletionHost) {
    this.host = host;
  }

  isVisible(): boolean {
    return this.items.length > 0 && this.box?.visible === true;
  }

  update(inputValue: string, commands: readonly SlashCommand[]): void {
    if (!inputValue.startsWith("/") || inputValue.includes(" ")) {
      this.hide();
      return;
    }
    const query = inputValue.slice(1).toLowerCase();
    const items = commands.filter((command) => command.name.toLowerCase().startsWith(query));
    this.items = items;
    if (this.index >= items.length) this.index = 0;
    this.render();
  }

  moveUp(): void {
    if (this.items.length === 0) return;
    this.index = (this.index - 1 + this.items.length) % this.items.length;
    this.render();
  }

  moveDown(): void {
    if (this.items.length === 0) return;
    this.index = (this.index + 1) % this.items.length;
    this.render();
  }

  isExactMatch(trimmedInput: string): boolean {
    return this.items.some((command) => trimmedInput === `/${command.name}`);
  }

  selectedCommand(): SlashCommand | undefined {
    return this.items[this.index];
  }

  hide(): void {
    this.items = [];
    this.index = 0;
    if (this.box) this.box.visible = false;
    this.host.updateFooter();
  }

  applyTheme(theme: Theme): void {
    if (this.box) {
      this.box.backgroundColor = theme.background;
      this.box.borderColor = theme.colors.border;
    }
    if (this.items.length > 0) this.render();
  }

  dispose(): void {
    this.hide();
    this.box = undefined;
    this.rows = [];
  }

  private color(token: ThemeToken): string {
    return this.host.getTheme().colors[token];
  }

  private render(): void {
    const renderer = this.host.getRenderer();
    const root = this.host.getRoot();
    if (!renderer || !root) return;
    if (this.items.length === 0) {
      this.hide();
      return;
    }
    const theme = this.host.getTheme();
    if (!this.box) {
      this.box = new BoxRenderable(renderer, {
        id: "command-palette",
        position: "absolute",
        left: "2%",
        bottom: 7,
        width: "60%",
        height: 10,
        border: true,
        borderStyle: "rounded",
        borderColor: this.color("border"),
        backgroundColor: theme.background,
        paddingX: 1,
        flexDirection: "column",
        zIndex: 90,
      });
      for (let idx = 0; idx < 8; idx += 1) {
        const row = new TextRenderable(renderer, {
          content: "",
          fg: this.color("fg"),
          wrapMode: "none",
          truncate: true,
          width: "100%",
          visible: false,
        });
        this.rows.push(row);
        this.box.add(row);
      }
      root.add(this.box);
    }
    const count = Math.min(8, this.items.length);
    const start = Math.max(0, Math.min(this.index - 3, this.items.length - count));
    this.box.height = count + 2;
    this.box.title = `${this.items.length} commands`;
    this.box.titleColor = this.color("muted");
    this.box.visible = true;
    for (let rowIndex = 0; rowIndex < this.rows.length; rowIndex += 1) {
      const row = this.rows[rowIndex];
      const itemIndex = start + rowIndex;
      const item = this.items[itemIndex];
      if (!row) continue;
      if (!item || rowIndex >= count) {
        row.visible = false;
        continue;
      }
      const selected = itemIndex === this.index;
      row.visible = true;
      row.content = `${selected ? "› " : "  "}/${item.name}  ${item.description}`;
      row.fg = selected ? this.color("accent") : this.color("fg");
    }
    this.host.updateFooter();
    renderer.requestRender();
  }
}
