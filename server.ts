// bb-plugin-thread-status-badges — backend.
//
// One RPC method: threadStatuses. Given the thread ids visible in the
// sidebar, returns each thread's runtime status for the content script to
// render as a persistent badge on the thread row.
import { cliCommand, defineCli, defineRpcContract, type BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";

const badgeSchema = z.object({
  kind: z.enum(["running", "attention", "error", "pending", "idle", "waiting-on-thread"]),
  label: z.string(),
  // Epoch ms of the moment the thread entered this state. For "running" this
  // is reconstructed from persisted turn and workflow history;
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

// This RPC lists only active runs owned by the requested thread, including
// runs outside the current project. Workflows is optional.
const activeRunsSchema = z.object({
  runs: z.array(z.object({
    status: z.string(), startedAt: z.number().nullable(), createdAt: z.number(),
  })),
});
async function workflowBadge(bb: BbPluginApi, threadId: string): Promise<BadgeState | null> {
  try {
    const { runs } = await bb.sdk.plugins.callRpc({
      pluginId: "workflows", method: "workflowActiveRuns", input: { threadId },
      outputSchema: activeRunsSchema, signal: AbortSignal.timeout(LOOKUP_TIMEOUT_MS),
    });
    const running = runs.filter(run => run.status === "running");
    if (running.length) return {
      kind: "running", label: "Workflow running",
      since: Math.min(...running.map(run => run.startedAt ?? run.createdAt)),
    };
    const queued = runs.filter(run => run.status === "queued");
    if (queued.length) return {
      kind: "pending", label: "Workflow queued",
      since: Math.min(...queued.map(run => run.createdAt)),
    };
  } catch { /* Missing or unavailable Workflows must not hide native status. */ }
  return null;
}

const CACHE_TTL_MS = 2_000;
const LOOKUP_TIMEOUT_MS = 5_000;

// Fetch only lifecycle events. BB indexes these by thread, type and sequence.
const EVENT_PAGE_SIZE = 32;
async function readTurnStart(bb: BbPluginApi, threadId: string) {
  const signal = AbortSignal.timeout(LOOKUP_TIMEOUT_MS);
  const completed = new Set<string>();
  let beforeSeq: string | undefined;
  try {
    for (;;) {
      const events = await bb.sdk.threads.events.list({
        threadId, types: ["turn/started", "turn/completed"],
        order: "desc", limit: String(EVENT_PAGE_SIZE), beforeSeq, signal,
      });
      for (const event of events) {
        if (event.scope.kind !== "turn") continue;
        if (event.type === "turn/completed") completed.add(event.scope.turnId);
        if (event.type === "turn/started" && event.data.parentToolCallId == null) {
          return completed.has(event.scope.turnId) ? null : event;
        }
      }
      if (events.length < EVENT_PAGE_SIZE) return null;
      beforeSeq = String(events[events.length - 1].seq);
    }
  } catch {
    return null;
  }
}

export default function factory(bb: BbPluginApi) {
  const cache = new Map<string, { at: number; badge: ThreadBadge | null }>();
  const pending = new Map<string, { dirty: boolean; badge: Promise<ThreadBadge | null> }>();
  const sinceMap = new Map<string, { kind: string; since: number }>();

  function invalidate(threadId: string) {
    cache.delete(threadId);
    const lookup = pending.get(threadId);
    if (lookup) lookup.dirty = true;
  }

  // A workflow completion is delivered as another turn request. It continues
  // the existing job rather than starting a new elapsed-time clock.
  const anchors = new Map<string, { stageKey: string; since: number }>();
  const recentlyWorking = new Map<string, {badge:BadgeState; at:number}>();
  async function workStart(threadId: string, stage: number, stageKey: string): Promise<number> {
    const cached=anchors.get(threadId);
    if (cached?.stageKey === stageKey) return cached.since;
    try {
      let beforeSeq:string|undefined;
      for(let page=0;page<8;page++) {
        const events=await bb.sdk.threads.events.list({threadId,types:['client/turn/requested'],order:'desc',limit:'32',beforeSeq,signal:AbortSignal.timeout(LOOKUP_TIMEOUT_MS)});
        for(const event of events){
          if(event.createdAt>stage)continue;
          const data=event.data as {originPluginId?:string|null};
          if(data.originPluginId==='workflows')continue;
          anchors.set(threadId, { stageKey, since: event.createdAt });
          return event.createdAt;
        }
        if(events.length<32)break;
        beforeSeq=String(events[events.length-1].seq);
      }
    } catch { /* Runtime history unavailable: keep a known clock for this stage. */ }
    return stage;
  }
  type Dependency = { target: string; note: string; since: number; requestId?: string };
  const busy = new Set<string>();
  async function exclusive<T>(id: string, action: () => Promise<T>) {
    if (busy.has(id)) throw new Error("Dependency update in progress; try again");
    busy.add(id);
    try { return await action(); } finally { busy.delete(id); }
  }
  bb.agents.configure(() => ({tools: [], skills: [], instructions:
    `When already authorized to contact another thread, use bb thread-dependency ask <target> '<question>' if you need a result. For a tracked request, return the final result with the exact reply command and request ID in its header. Use bb thread tell only for FYIs and interim updates; they do not finish a request. Do not send both ask/reply and tell for the same message. Normal parent-thread final responses and bb thread wait are unchanged.`
  }));
  async function send(from: string, to: string, text: string) {
    const result = await bb.sdk.threads.send({threadId:to, senderThreadId:from, mode:'steer', input:[{type:'text', text, mentions:[]}]});
    if (!result.ok) throw new Error('Message was not accepted');
    return result.delivery;
  }
  const key = (id: string) => "waiting-on-thread:" + id;
  const waiter = { name: "waiter", description: "Thread waiting for the result", required: true } as const;
  bb.cli.register(defineCli({
    name: "thread-dependency", summary: "Mark or clear a thread waiting for another thread's result",
    commands: {
      ask: cliCommand({
        summary: 'Send a request from the current thread and track its result',
        positionals: [{name:'target', required:true, description:'Responding thread'}, {name:'message', required:true, description:'Request text'}],
        async run({positionals:{target,message}}, ctx) {
          const from=ctx.threadId;
          if (!from || from===target || !message.trim()) throw new Error('Use a thread context, a different target and a nonempty message');
          return exclusive(from, async()=>{
            if(await bb.storage.kv.get(key(from))) throw new Error('This thread already has an outstanding request');
            const requestId=crypto.randomUUID(); const since=Date.now();
            const delivery=await send(from,target,`[Tracked request from ${from}. Final result: bb thread-dependency reply ${from} ${requestId} '<result>']\n\n${message}`);
            try { await bb.storage.kv.set(key(from), {target,note:'',since,requestId}); }
            catch { throw new Error(`Request ${requestId} accepted but marker was not saved; do not resend. Use set/clear for manual tracking.`); }
            invalidate(from); return {exitCode:0, stdout:`Request ${requestId} ${delivery}; waiting on ${target}`};
          });
        }
      }),
      reply: cliCommand({
        summary:'Send a final result and close only the matching request',
        positionals:[waiter,{name:'request',required:true,description:'Request ID from the header'},{name:'message',required:true,description:'Final result'}],
        async run({positionals:{waiter,request,message}},ctx) {
          if(!ctx.threadId || !message.trim()) throw new Error('Use a thread context and a nonempty result');
          const from=ctx.threadId;
          return exclusive(waiter,async()=>{
            const dep=await bb.storage.kv.get<Dependency>(key(waiter));
            if(dep?.target!==from || dep.requestId!==request) throw new Error('No matching outstanding request for this responder');
            const delivery=await send(from,waiter,`[Final result from ${from}; request ${request}]\n\n${message}`);
            try { await bb.storage.kv.delete(key(waiter)); }
            catch { throw new Error('Result accepted but wait was not cleared; use clear, do not resend.'); }
            invalidate(waiter); return {exitCode:0,stdout:`Result ${delivery}; wait cleared`};
          });
        }
      }),
      set: cliCommand({
        summary: "Mark an explicit wait; does not message or wake either thread",
        positionals: [waiter, {name:"target", description:"Thread providing the result", required:true}],
        options: {
          note: { type:"string", description:"Short description of the expected result" },
          since: { type:"string", description:"Actual request time (ISO 8601 with timezone), for a retroactive marker" },
        },
        async run({positionals:{waiter, target}, options}) {
          return exclusive(waiter, async()=>{
          if(waiter === target) throw new Error("A thread cannot wait on itself");
          const note = (options.note ?? "").trim();
          if(note.length > 200) throw new Error("Keep the note under 201 characters");
          const [owner, peer] = await Promise.all([waiter,target].map(threadId=>bb.sdk.threads.get({threadId})));
          if(owner.archivedAt || peer.archivedAt) throw new Error("Use non-archived threads");
          const previous = await bb.storage.kv.get<Dependency>(key(waiter));
          const now = Date.now();
          let since = previous?.target === target ? previous.since : now;
          if (options.since !== undefined) {
            since = Date.parse(options.since);
            if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d.*(?:Z|[+-]\d\d:\d\d)$/i.test(options.since) ||
                !Number.isFinite(since) || since < Math.max(owner.createdAt,peer.createdAt) || since > now) {
              throw new Error("Use an ISO timestamp with timezone between thread creation and now");
            }
          }
          if(previous?.requestId && previous.target!==target) throw new Error('Clear the tracked request before replacing it');
          await bb.storage.kv.set(key(waiter), {...previous,target,note,since});
          invalidate(waiter);
          return {exitCode:0, stdout:"Waiting on thread " + target};
          });
        }
      }),
      clear: cliCommand({
        summary: "Remove the wait after delivery or cancellation",
        positionals: [waiter],
        async run({positionals:{waiter}}) {
          return exclusive(waiter,async()=>{
            await bb.storage.kv.delete(key(waiter)); invalidate(waiter);
            return {exitCode:0,stdout:"Wait cleared"};
          });
        }
      }),
    },
  }));

  // The outer poll also reconciles states without lifecycle events, such as
  // host connectivity, pending interactions and external workflow changes.
  bb.events.on("thread.active", ({ thread }) => invalidate(thread.id));
  bb.events.on("thread.idle", ({ thread }) => invalidate(thread.id));
  bb.events.on("thread.failed", ({ thread }) => invalidate(thread.id));
  bb.events.on("thread.archived", ({ thread }) => invalidate(thread.id));
  bb.events.on("thread.unarchived", ({ thread }) => invalidate(thread.id));
  bb.events.on("thread.deleted", ({ thread }) => {
    invalidate(thread.id);
    anchors.delete(thread.id);
    recentlyWorking.delete(thread.id);
    sinceMap.delete(thread.id);
  });

  async function readBadge(threadId: string): Promise<ThreadBadge | null> {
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
        } else if (badge.kind === "idle") {
          const workflow = await workflowBadge(bb, threadId);
          if (workflow) badge = { ...workflow, nested };
          else {
            const dep = await bb.storage.kv.get<Dependency>(key(threadId));
            if (dep) badge = { kind:"waiting-on-thread", label:"Waiting on thread " + dep.target + (dep.note ? " — " + dep.note : ""), since:dep.since, nested };
          }
        }
      }
    } catch {
      badge = null;
    }

    const last=recentlyWorking.get(threadId);
    if(badge?.kind==='idle' && last && now-last.at<8_000) {
      // Allow two sidebar polls for the workflow -> agent handoff. Do not
      // refresh the grace period on idle reads or conceal actionable states.
      badge=last.badge;
    } else if(badge?.kind==='running') {
      if (badge.since !== undefined) {
        badge.since = await workStart(threadId, badge.since, `workflow:${badge.since}`);
      } else {
        const root = await readTurnStart(bb, threadId);
        if (root) {
          badge = { ...badge, since: await workStart(threadId, root.createdAt, root.id) };
        }
      }
      recentlyWorking.set(threadId, { at: now, badge });
    } else if(badge) recentlyWorking.delete(threadId);
    let since = now;
    if (badge) {
      const prev = sinceMap.get(threadId);
      since = badge.since ?? (prev?.kind === badge.kind ? prev.since : now);
      sinceMap.set(threadId, { kind: badge.kind, since });
    } else if (known) {
      // Confirmed idle/unknown: drop the transition memory. A transient
      // lookup error keeps it, so the counter survives hiccups.
      sinceMap.delete(threadId);
    }

    return badge ? { ...badge, since } : null;
  }

  function readState(threadId: string): Promise<ThreadBadge | null> {
    const hit = cache.get(threadId);
    if (hit && Date.now() - hit.at < CACHE_TTL_MS) return Promise.resolve(hit.badge);
    const existing = pending.get(threadId);
    if (existing) return existing.badge;

    const badge = readBadge(threadId).then(async (result) => {
      const lookup = pending.get(threadId);
      pending.delete(threadId);
      // A lifecycle change or CLI update raced the read. Share a fresh lookup
      // with every caller that was waiting on the old snapshot.
      if (lookup?.dirty) return readState(threadId);
      cache.set(threadId, { at: Date.now(), badge: result });
      return result;
    }, (error: unknown) => {
      pending.delete(threadId);
      throw error;
    });
    pending.set(threadId, { dirty: false, badge });
    return badge;
  }

  bb.rpc.register(rpcContract, {
    async threadStatuses({ threadIds }) {
      const unique = [...new Set(threadIds)].slice(0, 200);
      const states = await Promise.all(unique.map((id) => readState(id)));
      const statuses: Record<string, ThreadBadge> = {};
      unique.forEach((id, i) => {
        const badge = states[i];
        if (badge) statuses[id] = badge;
      });
      return { statuses };
    },
  });
}
