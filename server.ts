// bb-plugin-thread-status-badges — backend.
//
// One RPC method: threadStatuses. Given the thread ids visible in the
// sidebar, returns each thread's runtime status for the content script to
// render as a persistent badge on the thread row.
import { defineRpcContract, type BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";

const badgeSchema = z.object({
  kind: z.enum(["running", "attention", "error", "pending", "idle"]),
  label: z.string(),
  // Epoch ms of the moment the thread entered this state. For "running" this
  // is the real turn start from the thread timeline (survives restarts);
  // for every other kind it is the transition observed by this server.
  since: z.number(),
  // True when the thread is a bb subagent (has a parentThreadId). Subagent
  // rows always show a badge, idle included, so children stay visible.
  nested: z.boolean().optional(),
});
export type ThreadBadge = z.infer<typeof badgeSchema>;

export const rpcContract = defineRpcContract({
  threadStatuses: {
    input: z.object({
      threadIds: z.array(z.string().min(1)).min(1).max(200),
    }),
    output: z.object({
      statuses: z.record(z.string(), badgeSchema),
    }),
  },
});

// displayStatus values observed on bb threads (matches the built-in list's
// runtime model). Unknown values degrade to no badge.
type BadgeState = Omit<ThreadBadge, "since"> & { since?: number };
const BADGE_BY_DISPLAY_STATUS: Record<string, BadgeState> = {
  active: { kind: "running", label: "running" },
  "waiting-for-host": { kind: "attention", label: "waiting" },
  error: { kind: "error", label: "error" },
  starting: { kind: "pending", label: "starting" },
  provisioning: { kind: "pending", label: "starting" },
  stopping: { kind: "pending", label: "stopping" },
  "host-reconnecting": { kind: "attention", label: "reconnecting" },
  idle: { kind: "idle", label: "idle" },
};

const CACHE_TTL_MS = 2_000;
const LOOKUP_TIMEOUT_MS = 5_000;

// Timestamps of state transitions, kept across page reloads (server-side).
// Keyed by thread id; entries vanish when a thread returns to idle.
const sinceMap = new Map<string, { kind: string; since: number }>();

// The ROOT turn's start (the whole run), from the thread's event log. Tool
// calls spawn sub-turns with their own turn/started events, so the timeline's
// latest turn row would reset on every step; the root event is what we want.
// Cast through unknown: the SDK shape may lag behind the runtime API.
async function readTurnStart(
  bb: BbPluginApi,
  threadId: string,
): Promise<number | null> {
  try {
    const sdk = bb.sdk as unknown as {
      threads: {
        timeline(args: Record<string, unknown>): Promise<{
          timelinePage?: { olderCursor?: { anchorSeq?: number } | null };
        }>;
        events: {
          wait(args: Record<string, unknown>): Promise<{
            type?: string;
            createdAt?: number | string;
            data?: { parentToolCallId?: string | null };
            scope?: { kind?: string };
          } | null>;
        };
      };
    };
    const timeline = await sdk.threads.timeline({
      threadId,
      segmentLimit: "1",
      summaryOnly: "true",
      signal: AbortSignal.timeout(LOOKUP_TIMEOUT_MS),
    });
    const anchorSeq = timeline.timelinePage?.olderCursor?.anchorSeq ?? 1;
    const started = await sdk.threads.events.wait({
      afterSeq: String(Math.max(0, anchorSeq - 1)),
      threadId,
      type: "turn/started",
      waitMs: 250,
      signal: AbortSignal.timeout(LOOKUP_TIMEOUT_MS),
    });
    const isRootTurn =
      started?.type === "turn/started" &&
      started.data?.parentToolCallId === undefined &&
      started.scope?.kind === "turn";
    if (!isRootTurn) return null;
    const at = started.createdAt;
    if (typeof at === "number") return at;
    return at ? Date.parse(at) || null : null;
  } catch {
    // Timeline/events unavailable — fall back to the locally observed
    // transition, which keeps the counter continuous.
  }
  return null;
}

export default function factory(bb: BbPluginApi) {
  const cache = new Map<
    string,
    { at: number; state: { badge: ThreadBadge | null; since: number } }
  >();

  async function readState(
    threadId: string,
  ): Promise<{ badge: ThreadBadge | null; since: number }> {
    const hit = cache.get(threadId);
    if (hit && Date.now() - hit.at < CACHE_TTL_MS) return hit.state;
    const now = Date.now();
    let badge: BadgeState | null = null;
    let known = false; // false only on transient lookup errors
    try {
      const thread = await bb.sdk.threads.get({
        threadId,
        signal: AbortSignal.timeout(LOOKUP_TIMEOUT_MS),
      });
      known = true;
      const runtime = (thread as {
        runtime?: { displayStatus?: string };
        parentThreadId?: string | null;
      });
      const nested = runtime.parentThreadId != null;
      badge =
        (runtime.runtime?.displayStatus &&
          BADGE_BY_DISPLAY_STATUS[runtime.runtime.displayStatus]) ||
        null;
      // Badge only for in-progress/error states; idle read threads get none.
      if (badge && nested) badge = { ...badge, nested: true };
      // A pending interaction (agent question / permission confirm) keeps
      // runtime.displayStatus "active", so override it: the thread is not
      // running, it is waiting for the user. threads.get() does not expose
      // hasPendingInteraction, so ask the interactions area directly and use
      // the interaction's own createdAt as the amber snapshot time.
      if (badge) {
        const interactions = await bb.sdk.threads.interactions.list({
          threadId,
          signal: AbortSignal.timeout(LOOKUP_TIMEOUT_MS),
        });
        const pending = interactions[0];
        if (pending) {
          badge = { kind: "attention", label: "waiting", since: pending.createdAt, nested };
        }
      }
    } catch {
      badge = null;
    }

    let since = now;
    if (badge) {
      const prev = sinceMap.get(threadId);
      since = badge.since ?? (prev?.kind === badge.kind ? prev.since : now);
      if (badge.kind === "running") {
        const startedAt = await readTurnStart(bb, threadId);
        if (startedAt) since = startedAt;
        else if (prev && prev.kind === "running") since = prev.since;
      }
      sinceMap.set(threadId, { kind: badge.kind, since });
    } else if (known) {
      // Confirmed idle/unknown: drop the transition memory. A transient
      // lookup error keeps it, so the counter survives hiccups.
      sinceMap.delete(threadId);
    }

    const state = {
      badge: badge ? { ...badge, since } : null,
      since,
    };
    cache.set(threadId, { at: now, state });
    return state;
  }

  bb.rpc.register(rpcContract, {
    async threadStatuses({ threadIds }) {
      const unique = [...new Set(threadIds)].slice(0, 200);
      const states = await Promise.all(unique.map((id) => readState(id)));
      const statuses: Record<string, ThreadBadge> = {};
      unique.forEach((id, i) => {
        const { badge } = states[i];
        if (badge) statuses[id] = badge;
      });
      return { statuses };
    },
  });
}
