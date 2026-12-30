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
[data-tsb-pi-card] .bb-thread-hover-card__access:not([data-tsb-gate]) { display: none !important; }
[data-tsb-pi-card] .bb-thread-hover-card__provider-identity { flex: 0 1 auto; }
[data-tsb-pi-card] [data-tsb-gate] { display: inline-flex; flex: none; align-items: center; gap: 3px; white-space: nowrap; }
[data-tsb-pi-card] [data-tsb-gate="off"] { color: #f87171; }
[data-tsb-pi-card] [data-tsb-gate="dangerous"] { color: #fbbf24; }
[data-tsb-pi-card] [data-tsb-gate="strict"] { color: #9ca3af; }
[data-tsb-card-status] > .bb-thread-hover-card__times { display: none !important; }
[data-tsb-card-status] > .tsb-chip { margin: 0 0 0 auto; }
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
.tsb-chip--waiting-on-thread {
  color: #c4b5fd;
  background: color-mix(in srgb, #8b5cf6 16%, transparent);
}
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
  "waiting-on-thread": `<svg ${ICON_ATTRS} aria-hidden="true"><path d="M10 13a5 5 0 0 0 7.5.5l3-3a5 5 0 0 0-7-7l-2 2"/><path d="M14 11a5 5 0 0 0-7.5-.5l-3 3a5 5 0 0 0 7 7l2-2"/></svg>`,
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

  const showsElapsed = (kind?: string) => kind === "running" || kind === "waiting-on-thread";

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

  function applyBadge(trigger: Element, threadId: string, badge: Badge | null) {
    const container = trigger.parentElement?.parentElement;
    // Unread beats the runtime status: bb's native unread dot is hidden by
    // our CSS, so read its aria-label right here in the row.
    const unreadLabel = container
      ?.querySelector('[aria-label^="Unread thread"]')
      ?.getAttribute("aria-label");
    let final: Badge | null = badge;
    if (unreadLabel && badge?.kind !== "waiting-on-thread" && badge?.kind !== "running") {
      if (!unreadSince.has(threadId)) unreadSince.set(threadId, Date.now());
      final = unreadLabel.includes("failed")
        ? { kind: "unread-error", label: "unread", since: unreadSince.get(threadId) }
        : { kind: "unread", label: "unread", since: unreadSince.get(threadId) };
    } else {
      unreadSince.delete(threadId);
    }
    if (!final || final.kind === "idle") {
      chips.get(threadId)?.remove();
      chips.delete(threadId);
      return;
    }
    const chip = ensureChip(trigger, threadId);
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
        showsElapsed(final.kind)
          ? fmtElapsed(Date.now() - Number(chip.dataset.since))
          : fmtClock(Number(chip.dataset.since));
      chip.append(time);
      chip.className = `tsb-chip tsb-chip--${final.kind}`;
    } else if (final.since && chip.dataset.since !== String(Math.round(final.since))) {
      chip.dataset.since = String(Math.round(final.since));
      if (!showsElapsed(final.kind)) {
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

  // Hover Cards already tags its card host with the recap thread id. Mirror
  // the resolved row (including unread priority), not the raw runtime state.
  const statuses = new Map<string, Badge>();
  const gateLabels = {off:'Yolo', dangerous:'Auto', strict:'Manual'} as const;
  type GateMode = keyof typeof gateLabels;
  let gate: {id:string; checked:number; pending:boolean; mode?:GateMode} | undefined;
  function syncGate(header:HTMLElement, id:string|undefined, provider:string|undefined) {
    const pi = !!id && provider === 'pi' && !signal.aborted;
    header.toggleAttribute('data-tsb-pi-card', pi);
    const old = header.querySelector<HTMLElement>('[data-tsb-gate]');
    if (!pi) { old?.remove(); return; }
    if (!gate || gate.id!==id) gate={id,checked:0,pending:false};
    const state=gate;
    if (!state.pending && Date.now()-state.checked >= POLL_MS) {
      state.pending=true;
      void fetch('/api/v1/plugins/pi-permission-gate/rpc/get', {method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({threadId:id}),signal})
        .then(async r=>{const data=r.ok ? await r.json() : null; const mode=data?.ok && data.result?.effectiveMode;
          state.mode=(mode==='off'||mode==='strict'||mode==='dangerous') ? mode : undefined;
        }).catch(()=>{state.mode=undefined;}).finally(()=>{state.checked=Date.now();state.pending=false;if(!signal.aborted && gate===state)syncCards();});
    }
    const display = state.mode ?? (state.checked ? 'unavailable' : 'loading');
    const text = state.mode ? gateLabels[state.mode] : display === 'loading' ? '…' : 'N/A';
    const slot=header.querySelector('.bb-thread-hover-card__provider') ?? header;
    if (old?.dataset.tsbGate===display)return;
    const label=old ?? document.createElement('span'); label.className='bb-thread-hover-card__access';
    label.dataset.tsbGate=display;
    // Same outline as the Pi Permission Gate composer control.
    label.innerHTML='<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1 1 0 0 1 1.52 0C14.5 3.8 17 5 19 5a1 1 0 0 1 1 1z"/></svg>';
    label.append(text); label.title='Pi Permission Gate: '+(state.mode ? text : display);
    label.setAttribute('aria-label',label.title); if(!old)slot.append(label);
  }
  function syncCards() {
    for (const header of document.querySelectorAll<HTMLElement>('.bb-thread-hover-card__header')) {
      const host = header.parentElement as (HTMLElement & {__recapThreadId?:string; __recapSummary?:{provider?:{id?:string}}}) | null;
      const id = host?.__recapThreadId;
      syncGate(header,id,host?.__recapSummary?.provider?.id);
      const row = id && statuses.has(id) ? chips.get(id) : null;
      // Idle, read rows have no chip. Keep the card's native completion icon and duration.
      header.toggleAttribute('data-tsb-card-status', !!row?.isConnected);
      const old = header.querySelector<HTMLElement>(':scope > .tsb-chip');
      if (!row?.isConnected) { old?.remove(); continue; }
      if (!old || old.dataset.kind !== row.dataset.kind || old.dataset.since !== row.dataset.since || old.title !== row.title) {
        const copy = row.cloneNode(true) as HTMLElement;
        if (old) old.replaceWith(copy); else header.append(copy);
      } else {
        const time = old.querySelector('.tsb-chip__time')?.firstChild;
        const value = row.querySelector('.tsb-chip__time')?.textContent;
        if (time && value && time.nodeValue !== value) time.nodeValue = value;
      }
    }
  }

  const rows = new Map<string, Element>();
  let requested = new Set<string>();
  let refreshing = false;

  function collectRows() {
    rows.clear();
    for (const trigger of document.querySelectorAll(THREAD_TRIGGER_SELECTOR)) {
      const id = trigger.getAttribute("data-sidebar-thread-id");
      if (id && !rows.has(id)) rows.set(id, trigger);
    }
    for (const id of requested) {
      if (rows.has(id)) continue;
      requested.delete(id);
      statuses.delete(id);
      unreadSince.delete(id);
      chips.get(id)?.remove();
      chips.delete(id);
    }
  }

  function paintRows() {
    for (const [id, trigger] of rows) applyBadge(trigger, id, statuses.get(id) ?? null);
    syncCards();
  }

  async function refresh(poll = false) {
    if (signal.aborted) return;
    collectRows();
    if (!poll) paintRows();
    if (refreshing || rows.size === 0 || rows.size > 200) return;
    if (!poll && [...rows.keys()].every(id => requested.has(id))) return;
    const ids = [...rows.keys()];
    requested = new Set(ids);
    refreshing = true;
    try {
      const response = await fetch(RPC_URL, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ threadIds: ids }),
        signal,
      });
      const envelope = (await response.json()) as
        | { ok: true; result: { statuses: Record<string, Badge> } }
        | { ok: false };
      if (!response.ok || !envelope.ok || signal.aborted) return;
      collectRows();
      statuses.clear();
      for (const [id, badge] of Object.entries(envelope.result.statuses)) {
        if (rows.has(id)) statuses.set(id, badge);
      }
      paintRows();
    } catch {
      // The timer retries after a transient failure.
    } finally {
      refreshing = false;
      // A different row can appear while the window is awaiting this reply.
      if (!signal.aborted && [...rows.keys()].some(id => !requested.has(id))) {
        void refresh();
      }
    }
  }

  const unreadSelector = '[aria-label^="Unread thread"]';
  const sidebarChanges = `${THREAD_TRIGGER_SELECTOR}, ${unreadSelector}`;
  const hoverHeader = ".bb-thread-hover-card__header";
  function contains(node: Node, selector: string) {
    return node instanceof Element &&
      (node.matches(selector) || node.querySelector(selector) !== null);
  }

  let debounce = 0;
  const observer = new MutationObserver((records) => {
    const changedNodes = records.flatMap(record => [...record.addedNodes, ...record.removedNodes]);
    if (changedNodes.some(node => contains(node, hoverHeader))) syncCards();
    const sidebarChanged = changedNodes.some(node => contains(node, sidebarChanges)) ||
      records.some(record => record.attributeName === "data-sidebar-thread-id" ||
        (record.attributeName === "aria-label" &&
          (record.oldValue?.startsWith("Unread thread") || contains(record.target, unreadSelector))));
    if (!sidebarChanged) return;
    window.clearTimeout(debounce);
    debounce = window.setTimeout(() => void refresh(), MUTATION_DEBOUNCE_MS);
  });
  observer.observe(document.body, {
    childList: true, subtree: true, attributeOldValue: true,
    attributeFilter: ["data-sidebar-thread-id", "aria-label"],
  });

  const interval = window.setInterval(() => void refresh(true), POLL_MS);
  // Running and dependency-wait chips share one ticker; update only the text
  // node (characterData), which our childList observer ignores.
  const ticker = window.setInterval(() => {
    for (const chip of chips.values()) {
      if (!chip.isConnected || !showsElapsed(chip.dataset.kind)) continue;
      const since = Number(chip.dataset.since);
      const time = chip.querySelector<HTMLElement>(".tsb-chip__time");
      if (!time?.firstChild || !Number.isFinite(since)) continue;
      const next = fmtElapsed(Date.now() - since);
      if (time.firstChild.nodeValue !== next) time.firstChild.nodeValue = next;
    }
    syncCards();
  }, 1000);
  void refresh(true);

  return () => {
    observer.disconnect();
    window.clearInterval(interval);
    window.clearInterval(ticker);
    window.clearTimeout(debounce);
    for (const chip of chips.values()) chip.remove();
    chips.clear();
    statuses.clear();
    rows.clear();
    syncCards();
    style.remove();
  };
}

export default definePluginApp((app) => {
  app.contentScripts.register({ id: "status-badges", mount });
});
