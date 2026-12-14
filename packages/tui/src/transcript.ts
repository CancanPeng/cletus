import {
  BoxRenderable,
  MarkdownRenderable,
  ScrollBoxRenderable,
  SyntaxStyle,
  TextRenderable,
  type CliRenderer,
} from "@opentui/core";
import type { SymbolKey, Theme, ThemeToken } from "./theme.js";
import type { TranscriptBlock } from "./types.js";

type BlockView =
  | { kind: "user"; box: BoxRenderable; text: TextRenderable }
  | {
      kind: "assistant";
      box: BoxRenderable;
      thinking: TextRenderable;
      markdown: MarkdownRenderable;
    }
  | {
      kind: "tool";
      box: BoxRenderable;
      title: TextRenderable;
      args: TextRenderable;
      separator: TextRenderable;
      preview: TextRenderable;
      output: TextRenderable;
      outputPopulated: boolean;
    }
  | { kind: "notice"; box: BoxRenderable; text: TextRenderable }
  | { kind: "progress"; box: BoxRenderable; title: TextRenderable; bar: TextRenderable };

export function formatElapsed(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const seconds = Math.round(ms / 100) / 10;
  if (seconds < 60) return `${seconds.toFixed(1)}s`;
  const minutes = Math.floor(seconds / 60);
  const rest = Math.round(seconds % 60);
  return `${minutes}m ${rest}s`;
}

/** Indeterminate bar: a fixed-width chunk bouncing inside a 24-cell track. */
export function progressBar(phase: number, width = 24, chunk = 6): string {
  const travel = width - chunk;
  const cycle = travel * 2;
  const step = ((phase % cycle) + cycle) % cycle;
  const offset = step <= travel ? step : cycle - step;
  return "░".repeat(offset) + "█".repeat(chunk) + "░".repeat(travel - offset);
}

export function toolPreview(output: string, isError: boolean, arrow: string): string {
  // Scan lazily: outputs can be megabytes and this runs on every stream tick.
  let line: string | undefined;
  let start = 0;
  while (start < output.length) {
    const end = output.indexOf("\n", start);
    const raw = end < 0 ? output.slice(start) : output.slice(start, end);
    const trimmed = raw.trim();
    if (trimmed) {
      line = trimmed;
      break;
    }
    if (end < 0) break;
    start = end + 1;
  }
  if (!line) return isError ? `${arrow} error` : `${arrow} …`;
  const clipped = line.length > 118 ? `${line.slice(0, 118)}…` : line;
  return `${arrow} ${clipped}`;
}

export function createSyntaxStyle(renderer: CliRenderer, theme: Theme): SyntaxStyle {
  const c = theme.colors;
  return SyntaxStyle.fromStyles(
    {
      default: { fg: c.fg },
      "markup.heading": { fg: c.accent, bold: true },
      "markup.heading.1": { fg: c.accent, bold: true },
      "markup.heading.2": { fg: c.accent, bold: true },
      "markup.heading.3": { fg: c.accent, bold: true },
      "markup.raw": { fg: c.code },
      "markup.list": { fg: c.user },
      "markup.link": { fg: c.accent, underline: true },
      string: { fg: c.success },
      keyword: { fg: c.tool },
      comment: { fg: c.muted, italic: true },
      number: { fg: c.warning },
      function: { fg: c.accent },
      type: { fg: c.user },
      operator: { fg: c.fg },
      punctuation: { fg: c.muted },
    },
    renderer.nativeScene,
  );
}

export class TranscriptController {
  private renderer: CliRenderer | undefined;
  private scrollbox: ScrollBoxRenderable | undefined;
  private syntaxStyle: SyntaxStyle | undefined;
  private theme: Theme;
  private showThinking: boolean;
  private verbose = false;
  private toolSpinner = 0;
  private toolTicker: NodeJS.Timeout | undefined;
  private progressPhase = 0;
  private progressTicker: NodeJS.Timeout | undefined;
  private readonly blocks = new Map<string, TranscriptBlock>();
  private readonly order: string[] = [];
  private readonly views = new Map<string, BlockView>();
  private readonly runningTools = new Set<string>();
  private readonly runningProgress = new Set<string>();

  constructor(theme: Theme, showThinking: boolean) {
    this.theme = theme;
    this.showThinking = showThinking;
  }

  mount(renderer: CliRenderer, root: BoxRenderable, theme: Theme): ScrollBoxRenderable {
    this.renderer = renderer;
    this.theme = theme;
    this.syntaxStyle = createSyntaxStyle(renderer, theme);
    this.scrollbox = new ScrollBoxRenderable(renderer, {
      id: "transcript",
      flexGrow: 1,
      flexBasis: 0,
      minHeight: 0,
      stickyScroll: true,
      stickyStart: "bottom",
      paddingLeft: 1,
      paddingRight: 1,
      scrollbarOptions: {
        trackOptions: {
          foregroundColor: theme.colors.border,
          backgroundColor: theme.background,
        },
      },
    });
    // Selecting transcript text must not steal the editor's focus: the box
    // still selects and scrolls, it just never becomes the focused renderable.
    this.scrollbox.focusable = false;
    root.add(this.scrollbox);
    this.rebuildBlocks(true);
    this.updateToolTickerState();
    this.updateProgressTickerState();
    return this.scrollbox;
  }

  dispose(): void {
    clearInterval(this.toolTicker);
    this.toolTicker = undefined;
    clearInterval(this.progressTicker);
    this.progressTicker = undefined;
    this.syntaxStyle?.destroy();
    this.syntaxStyle = undefined;
    this.scrollbox = undefined;
    this.renderer = undefined;
  }

  blockCount(): number {
    return this.order.length;
  }

  scrollBy(delta: number): void {
    this.scrollbox?.scrollBy(delta);
  }

  scrollToBottom(): void {
    this.scrollbox?.scrollTo(Infinity);
  }

  appendBlock(block: TranscriptBlock): void {
    if (this.blocks.has(block.id)) {
      this.updateBlock(block.id, block);
      return;
    }
    let stored = block;
    if (stored.kind === "tool") {
      if (this.verbose) stored = { ...stored, expanded: true };
      if (stored.status === "running" && stored.startedAt === undefined) {
        stored = { ...stored, startedAt: Date.now() };
      }
    }
    this.blocks.set(stored.id, stored);
    this.order.push(stored.id);
    this.syncRunningSets(stored.id, stored);
    const follow = stored.kind === "user" || this.isAtBottom();
    this.addView(stored, follow);
    if (stored.kind === "tool") this.updateToolTickerState();
    else if (stored.kind === "progress") this.updateProgressTickerState();
  }

  updateBlock(id: string, patch: Partial<TranscriptBlock>): void {
    const current = this.blocks.get(id);
    if (!current) return;
    const next = { ...current, ...patch } as TranscriptBlock;
    if (next.kind === "tool" && this.verbose) next.expanded = true;
    this.blocks.set(id, next);
    this.updateView(next);
    if (
      current.kind === "tool" ||
      next.kind === "tool" ||
      current.kind === "progress" ||
      next.kind === "progress"
    ) {
      this.syncRunningSets(id, next);
      if (current.kind === "tool" || next.kind === "tool") {
        this.updateToolTickerState();
      }
      if (current.kind === "progress" || next.kind === "progress") {
        this.updateProgressTickerState();
      }
    }
  }

  clear(): void {
    for (const view of this.views.values()) view.box.destroyRecursively();
    this.views.clear();
    this.blocks.clear();
    this.order.length = 0;
    this.runningTools.clear();
    this.runningProgress.clear();
    this.scrollbox?.scrollTo(0);
    this.updateToolTickerState();
    this.updateProgressTickerState();
  }

  setShowThinking(enabled: boolean): void {
    this.showThinking = enabled;
    for (const block of this.blocks.values()) {
      if (block.kind !== "assistant") continue;
      const view = this.views.get(block.id);
      if (view?.kind === "assistant") {
        view.thinking.visible = enabled && Boolean(block.thinking);
      }
    }
  }

  setVerbose(enabled: boolean): void {
    this.verbose = enabled;
    for (const [id, block] of this.blocks) {
      if (block.kind !== "tool") continue;
      const next = { ...block, expanded: enabled };
      this.blocks.set(id, next);
      this.updateView(next);
    }
  }

  isVerbose(): boolean {
    return this.verbose;
  }

  applyTheme(theme: Theme): void {
    this.theme = theme;
    if (!this.renderer) return;
    this.syntaxStyle?.destroy();
    this.syntaxStyle = createSyntaxStyle(this.renderer, theme);
    if (this.scrollbox) {
      const wasAtBottom = this.isAtBottom();
      const savedScrollTop = this.scrollbox.scrollTop;
      this.scrollbox.scrollbarOptions = {
        trackOptions: {
          foregroundColor: theme.colors.border,
          backgroundColor: theme.background,
        },
      };
      for (const view of this.views.values()) view.box.destroyRecursively();
      this.views.clear();
      this.rebuildBlocks(wasAtBottom);
      if (!wasAtBottom) {
        this.scrollbox.scrollTo(savedScrollTop);
      }
    }
  }

  private color(token: ThemeToken): string {
    return this.theme.colors[token];
  }

  private symbol(key: SymbolKey): string {
    return this.theme.symbol(key);
  }

  private baseBox(id: string): BoxRenderable {
    return new BoxRenderable(this.renderer!, {
      id,
      width: "100%",
      flexShrink: 0,
      flexDirection: "column",
      marginBottom: 1,
    });
  }

  private addView(block: TranscriptBlock, follow = true): void {
    if (!this.renderer || !this.scrollbox) return;
    const view = this.createView(block);
    this.views.set(block.id, view);
    this.scrollbox.add(view.box);
    if (follow) this.scrollbox.scrollTo(Infinity);
  }

  private isAtBottom(): boolean {
    if (!this.scrollbox) return true;
    const viewport = this.scrollbox.viewport.height;
    return (
      this.scrollbox.scrollHeight <= viewport ||
      this.scrollbox.scrollTop >= this.scrollbox.scrollHeight - viewport - 1
    );
  }

  private toolStatus(
    block: Extract<TranscriptBlock, { kind: "tool" }>,
  ): "running" | "success" | "error" {
    return block.status ?? (block.isError ? "error" : block.output ? "success" : "running");
  }

  private toolColor(status: "running" | "success" | "error"): string {
    return status === "error"
      ? this.color("error")
      : status === "success"
        ? this.color("success")
        : this.color("tool");
  }

  private toolBackground(status: "running" | "success" | "error"): string {
    return status === "error"
      ? this.color("toolErrorBg")
      : status === "success"
        ? this.color("toolSuccessBg")
        : this.color("toolBg");
  }

  private toolTitle(block: Extract<TranscriptBlock, { kind: "tool" }>): string {
    const status = this.toolStatus(block);
    const icon =
      status === "error"
        ? this.symbol("toolError")
        : status === "success"
          ? this.symbol("toolSuccess")
          : this.theme.spinner[this.toolSpinner % this.theme.spinner.length] ??
            this.symbol("toolRunning");
    const chevron = block.expanded
      ? this.symbol("toolExpanded")
      : this.symbol("toolCollapsed");
    const elapsed =
      status === "running" && block.startedAt !== undefined
        ? formatElapsed(Date.now() - block.startedAt)
        : block.duration;
    return `${chevron} ${icon} ${block.name}${elapsed ? ` · ${elapsed}` : ""}`;
  }

  private syncRunningSets(id: string, block: TranscriptBlock | undefined): void {
    if (block?.kind === "tool" && this.toolStatus(block) === "running") {
      this.runningTools.add(id);
    } else {
      this.runningTools.delete(id);
    }
    if (block?.kind === "progress" && this.progressStatus(block) === "running") {
      this.runningProgress.add(id);
    } else {
      this.runningProgress.delete(id);
    }
  }

  private updateToolTickerState(): void {
    if (this.runningTools.size === 0 || !this.renderer) {
      clearInterval(this.toolTicker);
      this.toolTicker = undefined;
      return;
    }
    if (this.toolTicker) return;
    this.toolTicker = setInterval(() => {
      this.toolSpinner = (this.toolSpinner + 1) % this.theme.spinner.length;
      for (const id of this.runningTools) {
        const block = this.blocks.get(id);
        if (!block || block.kind !== "tool" || this.toolStatus(block) !== "running") continue;
        const view = this.views.get(id);
        if (view?.kind === "tool") {
          view.title.content = this.toolTitle(block);
        }
      }
    }, 100);
  }

  private progressStatus(
    block: Extract<TranscriptBlock, { kind: "progress" }>,
  ): "running" | "done" | "error" {
    return block.status ?? "running";
  }

  private progressTitle(block: Extract<TranscriptBlock, { kind: "progress" }>): string {
    const status = this.progressStatus(block);
    const icon =
      status === "error"
        ? this.symbol("toolError")
        : status === "done"
          ? this.symbol("toolSuccess")
          : this.theme.spinner[this.toolSpinner % this.theme.spinner.length] ??
            this.symbol("toolRunning");
    const elapsed =
      status === "running" && block.startedAt !== undefined
        ? formatElapsed(Date.now() - block.startedAt)
        : undefined;
    const suffix = block.detail ?? elapsed;
    return `${icon} ${block.label}${suffix ? ` · ${suffix}` : ""}`;
  }

  private updateProgressTickerState(): void {
    if (this.runningProgress.size === 0 || !this.renderer) {
      clearInterval(this.progressTicker);
      this.progressTicker = undefined;
      return;
    }
    if (this.progressTicker) return;
    this.progressTicker = setInterval(() => {
      this.progressPhase += 1;
      this.toolSpinner = (this.toolSpinner + 1) % this.theme.spinner.length;
      for (const id of this.runningProgress) {
        const block = this.blocks.get(id);
        if (!block || block.kind !== "progress" || this.progressStatus(block) !== "running") continue;
        const view = this.views.get(id);
        if (view?.kind === "progress") {
          view.title.content = this.progressTitle(block);
          view.bar.content = progressBar(this.progressPhase);
        }
      }
      this.renderer?.requestRender();
    }, 120);
  }

  private createView(block: TranscriptBlock): BlockView {
    const box = this.baseBox(`block-${block.id}`);
    if (block.kind === "user") {
      const text = new TextRenderable(this.renderer!, {
        content: `› ${block.text}`,
        fg: this.color("user"),
        wrapMode: "word",
        width: "100%",
      });
      box.add(text);
      return { kind: "user", box, text };
    }
    if (block.kind === "assistant") {
      const thinking = new TextRenderable(this.renderer!, {
        content: block.thinking ?? "",
        fg: this.color("muted"),
        wrapMode: "word",
        width: "100%",
        visible: this.showThinking && Boolean(block.thinking),
      });
      const markdown = new MarkdownRenderable(this.renderer!, {
        content: block.text,
        syntaxStyle: this.syntaxStyle!,
        fg: this.color("assistant"),
        width: "100%",
        conceal: true,
        streaming: block.done !== true,
      });
      box.add(thinking);
      box.add(markdown);
      return { kind: "assistant", box, thinking, markdown };
    }
    if (block.kind === "tool") {
      const status = this.toolStatus(block);
      box.border = true;
      box.borderStyle = "rounded";
      box.borderColor = this.toolColor(status);
      box.backgroundColor = this.toolBackground(status);
      box.paddingX = 1;
      box.paddingY = 0;
      const title = new TextRenderable(this.renderer!, {
        content: this.toolTitle(block),
        fg: this.toolColor(status),
        wrapMode: "none",
        truncate: true,
        width: "100%",
      });
      const args = new TextRenderable(this.renderer!, {
        content: block.argsSummary,
        fg: this.color("tool"),
        wrapMode: "word",
        width: "100%",
      });
      const separator = new TextRenderable(this.renderer!, {
        content: "─".repeat(200),
        fg: this.color("border"),
        wrapMode: "none",
        width: "100%",
      });
      const preview = new TextRenderable(this.renderer!, {
        content: block.expanded
          ? ""
          : toolPreview(block.output, block.isError, this.symbol("preview")),
        fg: block.isError ? this.color("error") : this.color("muted"),
        wrapMode: "none",
        truncate: true,
        width: "100%",
        visible: !block.expanded,
      });
      const output = new TextRenderable(this.renderer!, {
        content: block.expanded ? block.output : "",
        fg: block.isError ? this.color("error") : this.color("fg"),
        wrapMode: "word",
        width: "100%",
        visible: block.expanded,
      });
      box.add(title);
      box.add(args);
      box.add(separator);
      box.add(preview);
      box.add(output);
      return {
        kind: "tool",
        box,
        title,
        args,
        separator,
        preview,
        output,
        outputPopulated: block.expanded && block.output.length > 0,
      };
    }
    if (block.kind === "progress") {
      const status = this.progressStatus(block);
      const title = new TextRenderable(this.renderer!, {
        content: this.progressTitle(block),
        fg: status === "error" ? this.color("error") : this.color("accent"),
        wrapMode: "none",
        truncate: true,
        width: "100%",
      });
      const bar = new TextRenderable(this.renderer!, {
        content: progressBar(this.progressPhase),
        fg: this.color("accent"),
        wrapMode: "none",
        truncate: true,
        width: "100%",
        visible: status === "running",
      });
      box.add(title);
      box.add(bar);
      return { kind: "progress", box, title, bar };
    }
    const text = new TextRenderable(this.renderer!, {
      content: `! ${block.text}`,
      fg:
        block.level === "error"
          ? this.color("error")
          : block.level === "warn"
            ? this.color("warning")
            : this.color("muted"),
      wrapMode: "word",
      width: "100%",
    });
    box.add(text);
    return { kind: "notice", box, text };
  }

  private updateView(block: TranscriptBlock): void {
    const view = this.views.get(block.id);
    if (!view) return;
    const follow = this.isAtBottom();
    if (view.kind === "user" && block.kind === "user") {
      view.text.content = `› ${block.text}`;
    } else if (view.kind === "assistant" && block.kind === "assistant") {
      view.thinking.content = block.thinking ?? "";
      view.thinking.visible = this.showThinking && Boolean(block.thinking);
      view.markdown.content = block.text;
      if (block.done) view.markdown.streaming = false;
    } else if (view.kind === "tool" && block.kind === "tool") {
      const status = this.toolStatus(block);
      view.title.content = this.toolTitle(block);
      view.title.fg = this.toolColor(status);
      view.box.borderColor = this.toolColor(status);
      view.box.backgroundColor = this.toolBackground(status);
      view.args.content = block.argsSummary;
      view.args.fg = this.color("tool");
      view.separator.fg = this.color("border");
      view.preview.content = block.expanded
        ? ""
        : toolPreview(block.output, block.isError, this.symbol("preview"));
      view.preview.fg = block.isError ? this.color("error") : this.color("muted");
      view.preview.visible = !block.expanded;
      if (block.expanded) {
        view.output.content = block.output;
        view.outputPopulated = block.output.length > 0;
      } else if (view.outputPopulated) {
        view.output.content = "";
        view.outputPopulated = false;
      }
      view.output.fg = block.isError ? this.color("error") : this.color("fg");
      view.output.visible = block.expanded;
    } else if (view.kind === "progress" && block.kind === "progress") {
      const status = this.progressStatus(block);
      view.title.content = this.progressTitle(block);
      view.title.fg =
        status === "error"
          ? this.color("error")
          : status === "done"
            ? this.color("success")
            : this.color("accent");
      view.bar.visible = status === "running";
      if (status === "running") view.bar.content = progressBar(this.progressPhase);
    } else if (view.kind === "notice" && block.kind === "notice") {
      view.text.content = `! ${block.text}`;
    }
    if (follow) this.scrollbox?.scrollTo(Infinity);
  }

  private rebuildBlocks(follow = this.isAtBottom()): void {
    if (!this.scrollbox) return;
    for (const id of this.order) {
      const block = this.blocks.get(id);
      if (!block) continue;
      const view = this.createView(block);
      this.views.set(id, view);
      this.scrollbox.add(view.box);
    }
    if (follow) this.scrollbox.scrollTo(Infinity);
  }
}
