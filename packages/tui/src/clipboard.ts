import {
  createClipboard,
  createHostClipboard,
  createRendererClipboardAdapter,
  decodePasteBytes,
  stripAnsiSequences,
  type CliRenderer,
  type ClipboardService,
  type TextareaRenderable,
} from "@opentui/core";
import type { ImageAttachment } from "@cletus/ai";
import type { NoticeLevel, TuiAppOptions } from "./types.js";

const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const MAX_PENDING_IMAGES = 10;

export type ClipboardHost = {
  getRenderer: () => CliRenderer | undefined;
  isStopped: () => boolean;
  canInsertText: () => boolean;
  attachImage: TuiAppOptions["attachImage"];
  injectedClipboard: ClipboardService | undefined;
  notify: (text: string, level?: NoticeLevel) => void;
  toast: (text: string, level?: NoticeLevel, duration?: number) => void;
};

export class ClipboardController {
  private readonly host: ClipboardHost;
  private clipboard: ClipboardService | undefined;
  private readonly pendingImages: ImageAttachment[] = [];

  constructor(host: ClipboardHost) {
    this.host = host;
  }

  takePendingImages(): ImageAttachment[] {
    return this.pendingImages.splice(0);
  }

  clearPendingImages(): void {
    this.pendingImages.length = 0;
  }

  dispose(): void {
    void this.clipboard?.dispose();
    this.clipboard = undefined;
  }

  private getClipboard(): ClipboardService | undefined {
    const renderer = this.host.getRenderer();
    if (!renderer || this.host.isStopped()) return undefined;
    if (this.host.injectedClipboard) return this.host.injectedClipboard;
    if (!this.clipboard) {
      this.clipboard = createClipboard({
        host: createHostClipboard(),
        terminal: createRendererClipboardAdapter(renderer),
      });
    }
    return this.clipboard;
  }

  async writeText(text: string): Promise<void> {
    if (!text) return;
    const clipboard = this.getClipboard();
    if (!clipboard) return;
    try {
      const result = await clipboard.writeText(text, { destination: "best-available" });
      if (this.host.isStopped()) return;
      if (result.host.status === "written" || result.terminal.status === "attempted") {
        this.host.toast(`Copied ${text.length} chars`);
      } else {
        this.host.notify("Clipboard write failed", "warn");
      }
    } catch (error) {
      if (this.host.isStopped()) return;
      this.host.notify(error instanceof Error ? error.message : String(error), "error");
    }
  }

  async copyFromTextarea(textarea: TextareaRenderable | undefined): Promise<void> {
    if (!textarea) return;
    const text = textarea.hasSelection() ? textarea.getSelectedText() : textarea.plainText;
    if (!text) {
      this.host.notify("Nothing to copy", "warn");
      return;
    }
    await this.writeText(text);
  }

  async pasteIntoTextarea(textarea: TextareaRenderable | undefined): Promise<void> {
    if (!textarea) return;
    const clipboard = this.getClipboard();
    if (!clipboard) return;
    const canInsert = (): boolean =>
      !this.host.isStopped() && this.host.canInsertText() && textarea.focused;
    try {
      const result = await clipboard.read({
        preferredTypes: ["image/png", "image/jpeg", "text/plain"],
      });
      if (this.host.isStopped()) return;
      if (result.status !== "read") {
        this.host.notify(
          result.status === "empty" ? "Clipboard is empty" : `Clipboard read: ${result.status}`,
          "warn",
        );
        return;
      }
      const { mimeType, bytes } = result.representation;
      if (mimeType === "image/png" || mimeType === "image/jpeg") {
        if (!canInsert()) return;
        if (!this.host.attachImage) {
          this.host.notify("Image paste not available", "warn");
          return;
        }
        if (bytes.length > MAX_IMAGE_BYTES) {
          this.host.notify("Image exceeds 5MB limit", "warn");
          return;
        }
        if (this.pendingImages.length >= MAX_PENDING_IMAGES) {
          this.host.notify("At most 10 images per message", "warn");
          return;
        }
        const attachment = await this.host.attachImage(bytes, mimeType);
        if (this.host.isStopped()) return;
        if (!attachment) {
          this.host.notify("Could not save pasted image", "warn");
          return;
        }
        if (!canInsert()) return;
        if (this.pendingImages.length >= MAX_PENDING_IMAGES) {
          this.host.notify("At most 10 images per message", "warn");
          return;
        }
        this.pendingImages.push(attachment);
        textarea.insertText(`[图片 #${this.pendingImages.length}]`);
        return;
      }
      const text = stripAnsiSequences(decodePasteBytes(bytes));
      if (text && canInsert()) {
        textarea.insertText(text);
      }
    } catch (error) {
      if (this.host.isStopped()) return;
      this.host.notify(error instanceof Error ? error.message : String(error), "error");
    }
  }
}
