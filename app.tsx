// bb-plugin-thread-status-badges — frontend.
//
// A content script that puts a persistent pill-style status badge on every
// thread row in the sidebar. Data comes from the plugin's own RPC via
// bb.sdk.threads; the DOM work mirrors how the bundled Thread list marks
// rows (a[data-sidebar-thread-id] inside .group/thread-row).
import { definePluginApp } from "@get-bb/plugin-sdk/app";

const PLUGIN_ID = "thread-status-badges";
const RPC_URL = `/api/v1/plugins/${PLUGIN_ID}/rpc/threadStatuses`;
const THREAD_TRIGGER_SELECTOR = "a[data-sidebar-thread-id]";
const STYLE_ID = "tsb-styles";
const POLL_MS = 4_000;
const MUTATION_DEBOUNCE_MS = 250;

const CSS = `
/* (no row-level class needed — the chip sits inside the row container) */
/* Hide the split mini-map indicator (bb renders it on rows whose thread is
   open in a split pane; the user opted out of it). Hide the sized wrapper
   span too, so no invisible placeholder keeps the row space. */
span[data-sidebar-thread-trailing-indicator]:has(> svg[aria-label*="open in split"]) { display: none !important; }
svg[aria-label*="open in split"] { display: none !important; }
/* Replace bb's native unread dot and runtime cycle spinner with our chips:
   hide the whole indicator wrapper for those kinds (no leftover space).
   Draft pencil, waiting-for-input and queued icons stay native. */
span[data-sidebar-thread-trailing-indicator]:has([aria-label="Unread thread succeeded"], [aria-label="Unread thread failed"], [aria-label="Thread working"], [aria-label="Thread needs user input"]) { display: none !important; }
.tsb-chip {
  /* In-flow flex child of the row container: the title truncates around it,
     so nothing overlaps. ensureChip() pulls it flush to the row's right
     border with a measured negative margin-right. */
  position: static;
  margin-left: auto;
  margin-right: 4px;
  flex: none;
  display: inline-flex;
  align-items: center;
  gap: 3px;
  pointer-events: none;
  font-size: 10px;
  line-height: 1;
  font-weight: 500;
  letter-spacing: 0.02em;
  padding: 3px 5px;
  border-radius: 9999px;
  max-width: 45%;
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
  font-family: ui-sans-serif, system-ui, sans-serif;
}
.group\\/thread-row:hover .tsb-chip { display: none; }
.tsb-chip svg { display: block; }
.tsb-chip__time {
  font-size: 10px;
  line-height: 1;
  font-variant-numeric: tabular-nums;
  opacity: 0.85;
}
.tsb-chip--running {
  color: #60a5fa;
  background: color-mix(in srgb, #3b82f6 16%, transparent);
}
.tsb-chip--running svg { animation: tsb-spin 0.9s linear infinite; }
.tsb-chip--attention {
  color: #fbbf24;
  background: color-mix(in srgb, #f59e0b 18%, transparent);
}
.tsb-chip--error {
  color: #f87171;
  background: color-mix(in srgb, #ef4444 16%, transparent);
}
.tsb-chip--pending {
  color: #9ca3af;
  background: color-mix(in srgb, #9ca3af 16%, transparent);
}
.tsb-chip--idle {
  color: #8b909a;
  background: color-mix(in srgb, #9ca3af 10%, transparent);
}
.tsb-chip--unread {
  color: #4ade80;
  background: color-mix(in srgb, #22c55e 16%, transparent);
}
.tsb-chip--unread-error {
  color: #f87171;
  background: color-mix(in srgb, #ef4444 16%, transparent);
}
@keyframes tsb-spin {
  to { transform: rotate(360deg); }
}
@media (prefers-reduced-motion: reduce) {
  .tsb-chip--running svg { animation: none; }
}
`;

type Badge = { kind: string; label: string; since?: number; nested?: boolean };

// Colored icons replace text labels inside the chip pill.
const ICON_ATTRS =
  'width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"';
const CHIP_ICONS: Record<string, string> = {
  running: `<svg ${ICON_ATTRS}><path d="M21 12a9 9 0 1 1-9-9"/></svg>`,
  attention: `<svg ${ICON_ATTRS}><path d="M10.29 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"/><path d="M12 9v4"/><path d="M12 17h.01"/></svg>`,
  error: `<svg ${ICON_ATTRS}><circle cx="12" cy="12" r="10"/><path d="m15 9-6 6"/><path d="m9 9 6 6"/></svg>`,
  pending: `<svg ${ICON_ATTRS}><circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/></svg>`,
  idle: `<svg ${ICON_ATTRS}><circle cx="12" cy="12" r="8"/></svg>`,
  unread: `<svg ${ICON_ATTRS}><circle cx="12" cy="12" r="6" fill="currentColor" stroke="none"/></svg>`,
  "unread-error": `<svg ${ICON_ATTRS}><circle cx="12" cy="12" r="10"/><path d="m15 9-6 6"/><path d="m9 9 6 6"/></svg>`,
};

function mount({ signal }: { signal: AbortSignal }) {
  const style = document.createElement("style");
  style.id = STYLE_ID;
  style.textContent = CSS;
  document.head.append(style);

  const chips = new Map<string, HTMLElement>();
  // When a thread first appeared unread in this page session (unread state
  // is DOM-derived, so the transition can only be observed here).
  const unreadSince = new Map<string, number>();

  function fmtElapsed(ms: number): string {
    const s = Math.max(0, Math.floor(ms / 1000));
    if (s < 60) return `${s}s`;
    const m = Math.floor(s / 60);
    if (m < 60) return `${m}m`;
    return `${Math.floor(m / 60)}h${String(m % 60).padStart(2, "0")}m`;
  }

  // Wall-clock snapshot of when the status was set ("10:54"), with the date
  // when it happened on a previous day ("Nov 3, 21:37").
  const monthDay = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric" });
  function fmtClock(ms: number): string {
    const d = new Date(ms);
    const hm = `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
    if (d.toDateString() === new Date().toDateString()) return hm;
    return `${monthDay.format(d)}, ${hm}`;
  }

  function ensureChip(trigger: Element, threadId: string): HTMLElement {
    // The visual row content lives in the anchor's parent: a flex line span
    // (the anchor itself is an absolute inset-0 click overlay). Appending
    // there keeps the badge in the layout flow.
    // Row container = the main line's parent; it is the positioning
    // context for the absolutely-placed chip.
    const container = trigger.parentElement?.parentElement;
    if (!container) throw new Error("thread row has no container");
    let chip = chips.get(threadId) ?? null;
    if (!chip || !chip.isConnected) {
      chip = document.createElement("span");
      chip.className = "tsb-chip";
      chips.set(threadId, chip);
      container.append(chip);
    } else if (chip.parentElement !== container) {
      container.append(chip);
    }
    // Pull the chip to the row's right border by measuring the ACTUAL gap:
    // reset the margin, measure the natural distance from the chip's right
    // edge to the row's border edge, then pull by (gap - 4px). This does not
    // depend on where bb keeps its reserved right zone (padding, trailing
    // span, or inset variable). Idempotent: each pass resets first.
    // The gap to the row's right border comes from CSS (.tsb-chip
    // margin-right): nothing follows the chip in the row container.
    return chip;
  }

  function applyBadge(threadId: string, badge: Badge | null) {
    const trigger = document.querySelector(
      `${THREAD_TRIGGER_SELECTOR}[data-sidebar-thread-id="${threadId}"]`,
    );
    if (!trigger) return;
    const container = trigger.parentElement?.parentElement;
    const chip = ensureChip(trigger, threadId);
    // Unread beats the runtime status: bb's native unread dot is hidden by
    // our CSS, so read its aria-label right here in the row.
    const unreadLabel = container
      ?.querySelector('[aria-label^="Unread thread"]')
      ?.getAttribute("aria-label");
    let final: Badge | null = badge;
    if (unreadLabel) {
      if (!unreadSince.has(threadId)) unreadSince.set(threadId, Date.now());
      final = unreadLabel.includes("failed")
        ? { kind: "unread-error", label: "unread", since: unreadSince.get(threadId) }
        : { kind: "unread", label: "unread", since: unreadSince.get(threadId) };
    } else {
      unreadSince.delete(threadId);
    }
    if (!final || final.kind === "idle") {
      chip.remove();
      chips.delete(threadId);
      return;
    }
    // Touch the DOM only when the kind actually changed: rewriting innerHTML
    // on every refresh would restart the running loader's animation and feed
    // our own MutationObserver (churn loop). The time span is updated by the
    // per-second ticker below, never by a refresh pass.
    if (chip.dataset.kind !== final.kind) {
      chip.dataset.kind = final.kind;
      chip.dataset.since = String(Math.round(final.since ?? Date.now()));
      chip.innerHTML = CHIP_ICONS[final.kind] ?? "";
      const time = document.createElement("span");
      time.className = "tsb-chip__time";
      time.textContent =
        final.kind === "running"
          ? fmtElapsed(Date.now() - Number(chip.dataset.since))
          : fmtClock(Number(chip.dataset.since));
      chip.append(time);
      chip.className = `tsb-chip tsb-chip--${final.kind}`;
    } else if (final.since && chip.dataset.since !== String(Math.round(final.since))) {
      chip.dataset.since = String(Math.round(final.since));
      if (final.kind !== "running") {
        const time = chip.querySelector<HTMLElement>(".tsb-chip__time");
        const next = fmtClock(Number(chip.dataset.since));
        if (time?.firstChild && time.firstChild.nodeValue !== next) {
          time.firstChild.nodeValue = next;
        }
      }
    }
    const title = final.kind === "running" ? final.label : `${final.label} since ${fmtClock(Number(chip.dataset.since))}`;
    if (chip.title !== title) chip.title = title;
    if (chip.getAttribute("aria-label") !== title) chip.setAttribute("aria-label", title);
  }

  async function refresh() {
    const ids = new Set<string>();
    for (const trigger of document.querySelectorAll(THREAD_TRIGGER_SELECTOR)) {
      const id = trigger.getAttribute("data-sidebar-thread-id");
      if (id) ids.add(id);
    }
    if (ids.size === 0 || ids.size > 200) return;
    try {
      const response = await fetch(RPC_URL, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ threadIds: [...ids] }),
        signal,
      });
      const envelope = (await response.json()) as
        | { ok: true; result: { statuses: Record<string, Badge> } }
        | { ok: false };
      if (!response.ok || !envelope.ok) return;
      for (const id of ids) {
        applyBadge(id, envelope.result.statuses[id] ?? null);
      }
    } catch {
      // Transient (window closing, server restarting) — try again on the
      // next tick.
    }
  }

  let debounce = 0;
  const observer = new MutationObserver((records) => {
    // Our own chips mutate the DOM every second (time ticker) and whenever a
    // badge appears — none of that needs a refresh round-trip.
    const relevant = records.some((r) => {
      if (r.target instanceof Element && r.target.closest(".tsb-chip")) {
        return false;
      }
      for (const n of r.addedNodes) {
        if (n instanceof Element && n.classList.contains("tsb-chip")) {
          return false;
        }
      }
      for (const n of r.removedNodes) {
        if (n instanceof Element && n.classList.contains("tsb-chip")) {
          return false;
        }
      }
      return true;
    });
    if (!relevant) return;
    window.clearTimeout(debounce);
    debounce = window.setTimeout(() => void refresh(), MUTATION_DEBOUNCE_MS);
  });
  observer.observe(document.body, { childList: true, subtree: true });

  const interval = window.setInterval(() => void refresh(), POLL_MS);
  // Elapsed-time ticker for running chips only: rewrites just the time text
  // node (characterData), which our childList observer ignores.
  const ticker = window.setInterval(() => {
    for (const chip of chips.values()) {
      if (!chip.isConnected || chip.dataset.kind !== "running") continue;
      const since = Number(chip.dataset.since);
      const time = chip.querySelector<HTMLElement>(".tsb-chip__time");
      if (!time?.firstChild || !Number.isFinite(since)) continue;
      const next = fmtElapsed(Date.now() - since);
      if (time.firstChild.nodeValue !== next) time.firstChild.nodeValue = next;
    }
  }, 1000);
  void refresh();

  return () => {
    observer.disconnect();
    window.clearInterval(interval);
    window.clearInterval(ticker);
    window.clearTimeout(debounce);
    for (const chip of chips.values()) chip.remove();
    chips.clear();
    style.remove();
  };
}

export default definePluginApp((app) => {
  app.contentScripts.register({ id: "status-badges", mount });
});
