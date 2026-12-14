import type { ImageAttachment } from "@cletus/ai";
import type { CliRenderer, ClipboardService } from "@opentui/core";
import type { KeybindingsManager } from "./keybindings.js";
import type { Theme } from "./theme.js";

export type NoticeLevel = "info" | "warn" | "error";

export type ModalDecision = "allow" | "session" | "deny";

export type ManagedItem = {
  id: string;
  label: string;
  state: string;
  states: string[];
};

export type ManagedResult = { id: string; label: string };

export type ManagedListTab = {
  kind: "list";
  id: string;
  title: string;
  items: ManagedItem[];
  onCycle: (id: string, state: string) => Promise<void> | void;
  refresh?: () => Promise<ManagedItem[]>;
  /** Enter action: closes the popup visually and runs before manageTabs() resolves. Without it Enter just closes. */
  onOpen?: (item: ManagedItem) => Promise<void> | void;
};

export type ManagedSearchTab = {
  kind: "search";
  id: string;
  title: string;
  placeholder: string;
  search: (query: string, signal: AbortSignal) => Promise<ManagedResult[]>;
  onAccept: (result: ManagedResult) => Promise<void> | void;
  /** Optional footer action verb (e.g. "install", "select"). */
  actionLabel?: string;
  /** Optional hint shown when the search input is empty. */
  emptyHint?: string;
};

export type ManagedPromptTab = {
  kind: "prompt";
  id: string;
  title: string;
  placeholder: string;
  onSubmit: (value: string) => Promise<void> | void;
  /** Close the popup before onSubmit (e.g. external editor handoff). */
  closeOnSubmit?: boolean;
  /** Optional footer action verb (e.g. "install", "create", "submit"). */
  actionLabel?: string;
};

export type ManagedTab = ManagedListTab | ManagedSearchTab | ManagedPromptTab;

export type SlashCommand = {
  name: string;
  description: string;
  run: (args: string) => void | Promise<void>;
};

export type TuiStatus = {
  busy: boolean;
  model: string;
  tokens: string;
  queue: number;
  activity?: string;
  context?: string;
  duration?: string;
  startedAt?: number | undefined;
};

export type TuiAppOptions = {
  header: string;
  theme: Theme;
  keybindings: KeybindingsManager;
  showThinking?: boolean;
  submit: (text: string, images?: ImageAttachment[]) => Promise<void>;
  followUp?: (text: string, images?: ImageAttachment[]) => void;
  attachImage?: (
    bytes: Uint8Array,
    mediaType: "image/png" | "image/jpeg",
  ) => Promise<ImageAttachment | undefined>;
  abort: () => void;
  commands: SlashCommand[];
  history: string[];
  onExit?: () => void;
  /** Test seam: use a pre-created renderer instead of taking over the terminal. */
  renderer?: CliRenderer;
  /** Test seam: inject a clipboard instead of the host/terminal clipboard. */
  clipboard?: ClipboardService;
};

export type TranscriptBlock =
  | { id: string; kind: "user"; text: string }
  | { id: string; kind: "assistant"; text: string; thinking?: string; done?: boolean }
  | {
      id: string;
      kind: "tool";
      name: string;
      argsSummary: string;
      output: string;
      isError: boolean;
      expanded: boolean;
      status?: "running" | "success" | "error";
      duration?: string;
      startedAt?: number;
    }
  | { id: string; kind: "notice"; text: string; level: NoticeLevel }
  | {
      id: string;
      kind: "progress";
      label: string;
      status?: "running" | "done" | "error";
      detail?: string;
      startedAt?: number;
    };
