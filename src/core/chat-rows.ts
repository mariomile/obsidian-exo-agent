/**
 * Chat-rows — the pure model behind the `exo-chats` sidebar list. UI-free and
 * Obsidian-free so the sectioning, search and grouping rules are testable
 * without mounting a view, same discipline as `history.ts` and
 * `session-cards.ts`.
 *
 * The default view is T3 Code's thread inbox (core/thread-lifecycle): what
 * you pinned, Active (everything not put away), then the Snoozed and
 * Settled shelves. What needs you also sits in the Inbox above it. A date
 * bucket answers "when did I touch this", which is a question you ask
 * occasionally; the sidebar's standing question is "what is my situation", and
 * only the state axis answers it. The date axis is still available whole, as
 * `days` mode — the two are peers, which is why this is a mode and not a
 * default that swallowed the other.
 *
 * Liveness is read off `deriveLane` rather than re-derived, because its
 * precedence (perm → ask → streaming) is the correctness core: a conversation
 * blocked on a permission prompt is STILL `streaming: true`, so any local
 * re-implementation that reads streaming first would label "waiting for you"
 * as "working".
 *
 * A row appears in exactly one section. `now` is a parameter, never read
 * internally — same rule, and same reason, as `history.ts`.
 */
import { deriveLane, type NeedsInputReason, type SessionBadge } from "./session-cards";
import { groupByTime, type TimeGroupLabel } from "./history";
import { findInChat, fold, snippetAround } from "./chat-search";
import { isListedChat, isUnseen } from "./inbox";
import type { ChatMessage } from "./recent-chats";
import {
  autoSettleMs,
  returnedAt,
  shelfOf,
  snoozeWakeLabel,
  type PlanProgress,
  type Shelf,
} from "./thread-lifecycle";

/** The per-conversation facts the list needs. Structural, not `Convo` — this
 *  module stays ignorant of the view's types, the enumerator adapts. */
export interface ChatRowSource {
  id: string;
  title: string;
  preview: string;
  provider: string;
  model: string;
  updatedAt?: number;
  archived: boolean;
  /** Currently a tab in the strip. This is what makes a row part of the working
   *  set, not merely a highlight: an open tab is a chat you have deliberately
   *  kept to hand, so it earns a rich row whether or not a turn is running. */
  open: boolean;
  /** Kept to hand across sessions. Independent of `open` — a pin survives
   *  closing the tab, which is the entire point of pinning. */
  pinned: boolean;
  /** User turns, not total messages: it answers "how much of this is mine",
   *  which is what makes a conversation feel long or throwaway. */
  messageCount: number;
  // Live signals, consumed by deriveLane.
  streaming: boolean;
  pendingPerm: boolean;
  pendingAsk: boolean;
  poisoned: boolean;
  stopped: boolean;
  hasMessages: boolean;
  /** What the tool running RIGHT NOW is doing, as a human phrase ("Searching
   *  the vault"). Written by the view per TOOL CALL and never per token, which
   *  is the whole reason it can sit in a row signature: a phrase that moved on
   *  every token would rebuild the row dozens of times a second. Absent between
   *  calls and whenever nothing is running. */
  activity?: string;
  /** The one-line permission rule the open permission prompt is asking about
   *  (`Bash(git)`), so the decision can be taken from the row without opening
   *  the transcript. Absent unless a permission card is open on this
   *  conversation. */
  permRule?: string;
  /** Lifecycle fields (core/thread-lifecycle), persisted on the conversation.
   *  Which shelf they put the row on is decided here, against `now`. */
  snoozedUntil?: number;
  snoozedAt?: number;
  settledOverride?: "settled" | "active";
  settledAt?: number;
  unsettledAt?: number;
  /** The chat in front of you: never put away on a shelf. */
  focused?: boolean;
  /** Last time the user had this chat in view, and the read watermark: both
   *  feed core/inbox `isUnseen`, which decides `unseen` on the row. */
  lastActiveAt?: number;
  seenAt?: number;
  /** The agent's checklist, shown on a running row. */
  planProgress?: PlanProgress;
  /** The conversation itself, by reference, for searching what was said
   *  (core/chat-search). Read only while a query is typed. */
  messages?: readonly ChatMessage[];
}

export interface ChatRow {
  id: string;
  title: string;
  preview: string;
  provider: string;
  model: string;
  updatedAt?: number;
  open: boolean;
  pinned: boolean;
  messageCount: number;
  /** A turn completed, or the chat woke from a snooze, since the user last had
   *  it in view (core/inbox `isUnseen`, the Inbox's own rule). The live tier
   *  answers "what is happening"; this answers the question that actually
   *  matters more often: "what happened while I was not looking". */
  unseen: boolean;
  /** A search matched inside the chat and `preview` holds the matching line,
   *  so the row needs its second line even where it would be compact. */
  snippet?: true;
  /** Present only while the conversation is running or blocked. */
  lane?: "running" | "needs-input";
  reason?: NeedsInputReason;
  badge?: SessionBadge;
  /** The running tool's human phrase — present only on a `running` row, and
   *  only once a tool call has actually started. Deliberately NOT carried on a
   *  blocked row: a conversation waiting on a permission prompt is still
   *  `streaming: true`, and its last tool phrase would read as progress on the
   *  one row that cannot progress. */
  activity?: string;
  /** The rule an approval would grant, on a row blocked on a PERMISSION only
   *  (`reason === "perm"`). An open question has no rule to grant, so the row
   *  offers no inline decision. */
  permRule?: string;
  /** Which shelf the row sits on (core/thread-lifecycle). Decided once, in
   *  `buildChatList`, against `now`. */
  shelf: Shelf;
  /** Wake time, present only on the Snoozed shelf. */
  snoozedUntil?: number;
  /** When the row last came back to the user: the Active sort key. */
  returnedAt?: number;
  /** When it went onto the Settled shelf by hand: that shelf's sort key. */
  settledAt?: number;
  /** Checklist progress, on a running row only. */
  progress?: PlanProgress;
}

/**
 * How the list is carved up.
 *
 *  - `activity`: the T3 shelves, pinned, active, snoozed, settled. Answers "what
 *    is my situation".
 *  - `days` — pure chronology by last message, with no promotion at all.
 *    Answers "what did I do on Tuesday", which the activity view cannot: there,
 *    a chat that needs you sits above chats you touched more recently, so a day
 *    column would lie about order.
 *
 * Both are legitimate readings of the same data and neither subsumes the other,
 * which is why this is a mode and not a default.
 */
export type ChatListMode = "activity" | "days";

/**
 * Stable identity for a section, independent of its label. The renderer keys
 * DOM reuse and per-section collapsed state off this, so it must survive a
 * label being reworded or localized — a section keyed by its display text
 * loses its collapsed state the day someone renames "Settled".
 *
 * `day:` sections only exist in `days` mode; the four shelves only in
 * `activity`. `related` can appear in either, and is always last.
 */
export type ChatSectionKey =
  | "pinned"
  | "active"
  | "snoozed"
  | "settled"
  | "related"
  | `day:${TimeGroupLabel}`;

export interface ChatSection {
  key: ChatSectionKey;
  /** Display text. Never parsed — see `ChatSectionKey`. */
  label: string;
  items: ChatRow[];
}

export interface ChatListVM {
  /**
   * Every section to render, in order, none of them empty. One ordered list
   * rather than named fields: the renderer's job is to iterate and paint, and
   * a fixed set of fields would make each new section a change in three files.
   *
   * In `activity` mode: `pinned`, `active`, `snoozed`, `settled`.
   * In `days` mode: one `day:` section per non-empty bucket, in time order.
   * Either way `related` comes last when a semantic pass supplied hits — rows
   * that do NOT contain what you typed, which is why they are a section of
   * their own rather than mixed into the results.
   */
  sections: ChatSection[];
  /**
   * Every conversation blocked on a human right now (a permission prompt or an
   * open question), newest first. The "next chat needing you" command's queue.
   *
   * Deliberately NOT a section: it is derived from the visible set BEFORE the
   * query filter and outside the section machinery entirely, because that is
   * the only thing "immune to collapse" can honestly mean. A chat that cannot
   * move without you must not be reachable only through a section the user put
   * away, or through a search they happen to be halfway through typing.
   *
   * Empty when nothing is blocked.
   */
  blocked: ChatRow[];
  /** Rows before the query filter. Distinguishes "no chats yet" from "no chats
   *  match" — different empty states, and collapsing them makes a search look
   *  like it deleted the user's data. */
  total: number;
  /** Rows after the query filter, across every section. */
  matched: number;
}

/** The shelves of `activity` mode, in paint order: T3 Code's thread inbox
 *  (core/thread-lifecycle). Which shelf a row lands on is `shelfOf`'s call. */
const ACTIVITY_SECTIONS = [
  ["pinned", "Pinned"],
  ["active", "Active"],
  ["snoozed", "Snoozed"],
  ["settled", "Settled"],
] as const satisfies readonly (readonly [ChatSectionKey, string])[];

type ActivityKey = (typeof ACTIVITY_SECTIONS)[number][0];

/**
 * The one definition of "this row wants a human", the same as a chat's Inbox
 * request or error: blocked on a permission or a question right now (`lane`),
 * or ended in an error you have not seen yet (`badge` plus `unseen`). An error
 * dismissed in the Inbox is marked read, so it stops asking here too. A STOPPED
 * turn is not on the list: you stopped it, so it is not news. Exported because
 * the list is not the only reader: the rows paint an attention state from it.
 */
export const needsYou = (r: ChatRow): boolean =>
  r.lane === "needs-input" || (r.badge === "error" && r.unseen);

const activityKey = (r: ChatRow): ActivityKey => r.shelf;

const MINUTE = 60_000;
const HOUR = 3_600_000;
const DAY = 86_400_000;

/**
 * Compact age label for a list row: `now` / `30m` / `19h` / `4d`. Clamped at
 * zero so a clock skew (or a timestamp written a tick into the future) reads as
 * `now` rather than a negative age.
 */
export function relativeTime(ts: number, now: number): string {
  const age = Math.max(0, now - ts);
  if (age < MINUTE) return "now";
  if (age < HOUR) return `${Math.floor(age / MINUTE)}m`;
  if (age < DAY) return `${Math.floor(age / HOUR)}h`;
  return `${Math.floor(age / DAY)}d`;
}

/**
 * Fold a string for matching: lowercase, and strip diacritics so `però` is
 * reachable by typing `pero`. Italian titles are full of accents nobody types
 * into a filter box, and an accent-sensitive search silently hides them.
 */

/**
 * Does this conversation match the query? EVERY whitespace-separated token has
 * to appear somewhere in the title or the preview, in any order.
 *
 * Deliberately not a contiguous substring: typing `gbrain garry` should find
 * "GBrain di Garry Tan", and it does not under `includes(query)` because the
 * words are separated by a `di` the user did not remember. Word-order
 * independence is what makes a filter usable from memory rather than from
 * recall of the exact phrasing.
 */
export function matchesQuery(s: { title: string; preview: string }, query: string): boolean {
  const tokens = fold(query).split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return true;
  const hay = `${fold(s.title)} ${fold(s.preview)}`;
  return tokens.every((t) => hay.includes(t));
}

/** Families rendered as acronyms rather than title-cased words. */
const ACRONYMS = new Set(["gpt", "o1", "o3"]);

/**
 * A model id as a person would say it: `claude-opus-4-8` → `Opus 4.8`,
 * `gpt-5.6-luna` → `GPT 5.6 Luna`.
 *
 * The provider name is stripped when the id repeats it, because the row already
 * has a provider and "Claude · claude-opus-5" spends a third of a 216px sidebar
 * saying Claude twice. Hyphens BETWEEN DIGITS become dots — `4-8` is a version,
 * not two tokens — while hyphens between words stay word breaks.
 */
export function modelLabel(provider: string, model: string): string {
  const raw = model.trim();
  if (!raw) return "";
  // opencode ids are `<provider>/<model>` (`ollama/qwen3-coder`): the model
  // half is the name; the serving provider is noise in a narrow row. Its own
  // spelling stays, since local model ids carry meaningful case and dots.
  // Only opencode: a Claude or Codex custom id with a slash keeps its label.
  const slash = raw.indexOf("/");
  if (provider.trim().toLowerCase() === "opencode" && slash > 0) return raw.slice(slash + 1);
  const prefix = `${provider.trim().toLowerCase()}-`;
  const body = raw.toLowerCase().startsWith(prefix) ? raw.slice(prefix.length) : raw;
  const parts = body.split("-").filter(Boolean);
  const merged: string[] = [];
  for (const part of parts) {
    const prev = merged[merged.length - 1];
    // A numeric token following a numeric token continues the same version.
    if (prev !== undefined && /^[\d.]+$/.test(prev) && /^\d+$/.test(part)) {
      merged[merged.length - 1] = `${prev}.${part}`;
      continue;
    }
    merged.push(part);
  }
  return merged
    .map((p) => (ACRONYMS.has(p) ? p.toUpperCase() : p.charAt(0).toUpperCase() + p.slice(1)))
    .join(" ");
}

/** The age slot of a row: when it wakes while snoozed, how old it is
 *  otherwise. One function so the signature and both row densities agree. */
export function rowAge(r: Pick<ChatRow, "updatedAt" | "snoozedUntil">, now: number): string {
  if (r.snoozedUntil !== undefined) return `wakes ${snoozeWakeLabel(r.snoozedUntil, now)}`;
  return r.updatedAt ? relativeTime(r.updatedAt, now) : "";
}

const byRecency = (a: ChatRow, b: ChatRow): number => (b.updatedAt ?? 0) - (a.updatedAt ?? 0);

/** Snoozed shelf order: soonest wake first, it is the next one coming back. */
const bySoonestWake = (a: ChatRow, b: ChatRow): number =>
  (a.snoozedUntil ?? 0) - (b.snoozedUntil ?? 0);

/** Active order: newest RETURN first, the last time the chat came back to the
 *  user. A row that wakes from a snooze keeps its place; the woke marker
 *  carries the signal, as in T3. */
const byReturn = (a: ChatRow, b: ChatRow): number => (b.returnedAt ?? 0) - (a.returnedAt ?? 0);

/** Settled shelf order: when the work ended, newest first. A settle by hand
 *  stamps that moment; an auto-settled chat falls back to its last turn. */
const bySettled = (a: ChatRow, b: ChatRow): number =>
  (b.settledAt ?? b.updatedAt ?? 0) - (a.settledAt ?? a.updatedAt ?? 0);

/** Per-section ordering; anything unlisted is plain recency. */
const SECTION_SORT: Partial<Record<ActivityKey, (a: ChatRow, b: ChatRow) => number>> = {
  active: byReturn,
  snoozed: bySoonestWake,
  settled: bySettled,
};

function toRow(s: ChatRowSource, now: number): ChatRow {
  const row: ChatRow = {
    id: s.id,
    title: s.title,
    preview: s.preview,
    provider: s.provider,
    model: s.model,
    open: s.open,
    pinned: s.pinned,
    unseen: isUnseen({ ...s, focused: s.focused === true }, now),
    messageCount: s.messageCount,
    shelf: "active",
  };
  if (s.updatedAt !== undefined) row.updatedAt = s.updatedAt;
  return row;
}

/**
 * Stamp the live facts on a row: which lane it is in, why, and the two live
 * strings the sidebar renders — the running tool's phrase and the rule an
 * approval would grant. One function because the section rows and the needs-you
 * strip are built by two different passes over the same conversations, and two
 * copies of this rule would drift the day one of them gained a third string.
 */
function stampLive(row: ChatRow, s: ChatRowSource, d: ReturnType<typeof deriveLane>): ChatRow {
  if (d.lane === "running" || d.lane === "needs-input") {
    row.lane = d.lane;
    if (d.reason) row.reason = d.reason;
  }
  // The badge is independent of the lane and survives into any section: a chat
  // whose last turn errored says so whether it is open, pinned or filed.
  if (d.badge) row.badge = d.badge;
  if (row.lane === "running" && s.activity) row.activity = s.activity;
  if (row.reason === "perm" && s.permRule) row.permRule = s.permRule;
  return row;
}

/** Stamp the lifecycle on a row: its shelf and the keys its shelf sorts by.
 *  The woke marker rides on `unseen`, decided in `toRow` by core/inbox. */
function stampShelf(row: ChatRow, s: ChatRowSource, now: number, quietMs: number | null): ChatRow {
  row.shelf = shelfOf({ ...s, focused: s.focused === true }, now, quietMs);
  row.returnedAt = returnedAt(s, now);
  if (row.shelf === "snoozed") row.snoozedUntil = s.snoozedUntil;
  if (row.shelf === "settled" && s.settledOverride === "settled" && s.settledAt !== undefined) {
    row.settledAt = s.settledAt;
  }
  if (row.lane === "running" && s.planProgress) row.progress = s.planProgress;
  return row;
}

/**
 * The next conversation to attend to, cycling and wrapping — the idle-worker
 * key. `fromId` is where the user is standing now; a `fromId` that is not
 * itself blocked (the usual case: you are reading something unrelated) starts
 * the walk at the first blocked chat rather than nowhere.
 *
 * Wrapping is right here and not in the sidebar's arrow keys, which
 * deliberately stop at both ends: this list is short and is a QUEUE, so the
 * gesture is "give me the next one" and running off the end would mean the last
 * unanswered chat is the one you cannot reach twice.
 */
export function nextNeedsInput(
  blocked: readonly { id: string }[],
  fromId: string | null,
): string | null {
  if (blocked.length === 0) return null;
  const at = fromId ? blocked.findIndex((r) => r.id === fromId) : -1;
  return blocked[(at + 1) % blocked.length].id;
}

/**
 * Build the list. Order of operations matters: exclusions, then the query
 * filter, then sectioning. Filtering first is what lets a zero-match search
 * return no sections at all, so the view renders one "no matches" state
 * instead of a stack of empty headers.
 */
export function buildChatList(
  sources: readonly ChatRowSource[],
  opts: {
    query: string;
    now: number;
    mode?: ChatListMode;
    semanticIds?: readonly string[];
    /** Auto-settle after this many quiet days; 0 = never. Default 3. */
    autoSettleDays?: number;
  },
): ChatListVM {
  const mode = opts.mode ?? "activity";
  const visible = sources.filter(isListedChat); // core/inbox: the Inbox counts the same chats
  const searching = opts.query.trim().length > 0;
  // A title match stands on its own. Otherwise the matching line of the chat
  // (core/chat-search), or of the preview, replaces the preview so the row
  // shows WHY it matched, also where it would be a one-line compact row.
  const snippets = new Map<string, string>();
  const firstToken = fold(opts.query).split(/\s+/).find(Boolean) ?? "";
  const matched = searching
    ? visible.filter((s) => {
        if (matchesQuery({ title: s.title, preview: "" }, opts.query)) return true;
        const hit = s.messages ? findInChat({ id: s.id, title: s.title, messages: s.messages }, opts.query) : null;
        const inPreview = matchesQuery(s, opts.query);
        if (hit && hit.source !== "title") snippets.set(s.id, hit.snippet);
        else if (inPreview) snippets.set(s.id, snippetAround(s.preview, firstToken));
        return hit !== null || inPreview;
      })
    : visible;

  // Semantic hits only ever ADD to a search, never reorder or replace it. The
  // literal filter is the contract — if you typed a word, rows containing it
  // stay where they are — and the semantic pass answers the different question
  // "what else is about this", for the case where you cannot remember the word
  // at all. It is skipped entirely when nothing is being searched.
  const literal = new Set(matched.map((s) => s.id));
  const related: ChatRow[] = [];
  if (searching && opts.semanticIds?.length) {
    const byId = new Map(visible.map((s) => [s.id, s]));
    for (const id of opts.semanticIds) {
      if (literal.has(id)) continue;
      const s = byId.get(id);
      if (s) related.push(toRow(s, opts.now));
    }
  }

  const rows: ChatRow[] = [];
  const quietMs = autoSettleMs(opts.autoSettleDays ?? 3);
  for (const s of matched) {
    const row = stampShelf(stampLive(toRow(s, opts.now), s, deriveLane(s)), s, opts.now, quietMs);
    const snippet = snippets.get(s.id);
    if (snippet) Object.assign(row, { preview: snippet, snippet: true });
    rows.push(row);
  }

  // The blocked queue, over `visible` rather than `matched`: see `blocked` on
  // ChatListVM for why it is built here, off to the side, instead of being read
  // back out of a section.
  const blocked: ChatRow[] = [];
  for (const s of visible) {
    const d = deriveLane(s);
    if (d.lane === "needs-input") blocked.push(stampLive(toRow(s, opts.now), s, d));
  }
  blocked.sort(byRecency);

  // Named sections, in paint order. `related` is deliberately NOT one of them:
  // it is the semantic tier, rows that do NOT contain what was typed.
  const homes = new Map<string, ChatRow[]>();
  const labels = new Map<string, string>();

  if (mode === "days") {
    // Nothing is promoted here — that is the whole point of the mode. The rows
    // keep their lane, pin and unseen flags, so the renderer still marks them;
    // only the GROUPING changes, never the information.
    //
    // groupByTime deliberately does not sort (history.ts:33-36) — the caller
    // owns the order, so sort before bucketing, not after.
    const chronological = [...rows].sort(byRecency);
    for (const g of groupByTime(chronological, opts.now)) {
      homes.set(`day:${g.label}`, g.items);
      labels.set(`day:${g.label}`, g.label);
    }
  } else {
    for (const [key, label] of ACTIVITY_SECTIONS) {
      homes.set(key, []);
      labels.set(key, label);
    }
    for (const row of rows) homes.get(activityKey(row))!.push(row);
    for (const [key] of ACTIVITY_SECTIONS) homes.get(key)!.sort(SECTION_SORT[key] ?? byRecency);
  }

  const sections: ChatSection[] = [...homes.keys()].map((key) => ({
    key: key as ChatSectionKey,
    label: labels.get(key) ?? key,
    items: homes.get(key) ?? [],
  }));
  sections.push({ key: "related", label: "Related", items: related });

  return {
    // An empty section is dropped rather than rendered as a header over
    // nothing: a label with no rows under it promises content that isn't there.
    sections: sections.filter((s) => s.items.length > 0),
    blocked,
    total: visible.length,
    // Related rows count as matches: without them a search whose only hits are
    // semantic would report zero and render the "no matches" empty state over a
    // list that is about to show results.
    matched: matched.length + related.length,
  };
}
