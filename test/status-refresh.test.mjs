import assert from "node:assert/strict";
import test from "node:test";
import factory from "../dist/server.js";

function startHost({ kv = new Map(), threads, workflows = async () => ({ runs: [] }) }) {
  let rpc;
  let cli;
  const listeners = new Map();
  factory({
    events: { on(name, listener) { listeners.set(name, listener); } },
    agents: { configure() {} },
    cli: { register(command) { cli = command; } },
    rpc: { register(_, handlers) { rpc = handlers; } },
    storage: { kv },
    sdk: { threads, plugins: { callRpc: workflows } },
  });
  return {
    status: (...threadIds) => rpc.threadStatuses({ threadIds }).then(result => result.statuses),
    notify: (name, id) => listeners.get(name)({ thread: { id } }),
    run: (threadId, ...args) => cli.run(args, { threadId }),
  };
}

function started(seq, turnId, createdAt, parentToolCallId) {
  return {
    id: "event-" + seq, seq, type: "turn/started", scope: { kind: "turn", turnId },
    data: { parentToolCallId }, createdAt,
  };
}

test("cold and restarted lookups page past nested turns and keep the same root clock", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: 25_000 });
  const events = [
    ...Array.from({ length: 40 }, (_, i) => started(42 - i, "child-" + i, 3000, "tool")),
    started(2, "root", 2000, null),
  ];
  let pages = 0;
  const threads = {
    get: async () => ({ runtime: { displayStatus: "active" }, parentThreadId: "parent" }),
    interactions: { list: async () => [] },
    events: { list: async ({ types, beforeSeq, limit }) => {
      if (types[0] === "client/turn/requested") return [];
      pages++;
      return events.filter(event => !beforeSeq || event.seq < Number(beforeSeq)).slice(0, Number(limit));
    } },
  };
  const first = startHost({ threads });
  const expected = { kind: "running", label: "running", nested: true, since: 2000 };
  assert.deepEqual((await first.status("nested")).nested, expected);
  assert.equal(pages, 2);
  const restarted = startHost({ threads });
  assert.deepEqual((await restarted.status("nested")).nested, expected);
  assert.equal(pages, 4);

  events.unshift(started(44, "new-root", 24_000), {
    ...started(43, "root", 23_000), type: "turn/completed",
  });
  restarted.notify("thread.active", "nested");
  assert.equal((await restarted.status("nested")).nested.since, 24_000);
});

test("parallel windows share a read and a marker written during the read invalidates it", async () => {
  const kv = new Map();
  const readStarted = Promise.withResolvers();
  const releaseRead = Promise.withResolvers();
  let lookups = 0;
  const threads = {
    get: async () => ({ createdAt: 0, runtime: { displayStatus: "idle" }, parentThreadId: "parent" }),
    interactions: { list: async () => {
      lookups++;
      if (lookups === 1) {
        readStarted.resolve();
        await releaseRead.promise;
      }
      return [];
    } },
  };
  const host = startHost({ threads, kv });
  const first = host.status("waiter", "waiter");
  const second = host.status("waiter");
  await readStarted.promise;
  assert.equal(lookups, 1);
  const manualTime = "1970-01-01T00:00:03Z";
  await host.run("waiter", "set", "waiter", "peer", "--note", "Manual review", "--since", manualTime);
  releaseRead.resolve();

  const expected = {
    kind: "waiting-on-thread", label: "Waiting on thread peer — Manual review",
    since: 3000, nested: true,
  };
  for (const result of await Promise.all([first, second])) assert.deepEqual(result.waiter, expected);
  assert.equal(lookups, 2);

  const restarted = startHost({ threads, kv });
  assert.deepEqual((await restarted.status("waiter")).waiter, expected);
  await restarted.run("waiter", "clear", "waiter");
  assert.equal((await restarted.status("waiter")).waiter.kind, "idle");
});

test("a pending interaction overrides active turns and workflow badges", async () => {
  let status = "active";
  let interactions = [{ createdAt: 1200 }];
  const host = startHost({
    threads: {
      get: async () => ({ runtime: { displayStatus: status } }),
      interactions: { list: async () => interactions },
    },
    workflows: async () => ({ runs: [{ status: "queued", createdAt: 1000, startedAt: null }] }),
  });
  assert.deepEqual((await host.status("sample")).sample, {
    kind: "attention", label: "waiting", since: 1200, nested: false,
  });
  interactions = [];
  status = "idle";
  host.notify("thread.idle", "sample");
  assert.equal((await host.status("sample")).sample.label, "Workflow queued");
});
