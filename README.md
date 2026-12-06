# Thread Status Badges

See which agents are still working and how long they have been running, without replacing bb’s built-in thread list. No account, API key, or external service is required.

![Example sidebar with each thread aligned to its badge explanation, including an idle thread without a badge and an overnight wait showing the date and time.](screenshots/sidebar-demo.png)

- **Running:** one elapsed timer from the initiating request across agent turns and workflow continuations. A short idle handoff (up to 8 seconds) does not flash a completed badge.
- **Background workflows:** if the agent is idle but its thread owns a running workflow, the badge shows elapsed time from the initiating request when available (hover: `Workflow running`). Queued runs show `Workflow queued`. Completed runs and work owned by another thread do not count.
- **Waiting, reconnecting, starting, stopping, or failed:** a status icon and the local time the state began or was first observed. Dates before today include the month and day, for example `Nov 3, 21:37`.
- **Unread:** an unread result does not replace ongoing work or an explicit thread wait. An idle, read thread has no badge.

Badges hide when you hover over a row so bb's own action buttons remain accessible. The plugin targets the English built-in sidebar; replacement sidebars may use different markup.

## Waiting for another thread

When a result is needed, send one tracked request from the requesting thread. The responder gets a request ID and a reply command. Run the reply in the responding thread only when the final result is ready:

```sh
bb thread-dependency ask <responding-thread-id> 'Please review the change.'
bb thread-dependency reply <waiting-thread-id> <request-id> 'Review complete.'
```

Once BB accepts the message (sent or queued), `ask` starts the timer and `reply` clears the matching wait. A failed send leaves the marker unchanged. One request per waiting thread is supported. Use `bb thread tell` for FYIs and progress; it never creates or clears a wait. The plugin supplies these instructions when BB constructs an agent session; it does not intercept native commands.

For cancellation or a request already sent outside `ask`, use the manual commands:

```sh
bb thread-dependency set <waiting-thread-id> <responding-thread-id> --note "Review result"
bb thread-dependency clear <waiting-thread-id>
```

When adding a marker later, pass `--since` with the original request timestamp (ISO 8601 with timezone). Without it, updating the same dependency preserves its start time.

This local marker survives restarts and progress messages. Manual markers do not send messages; clear them explicitly on delivery or cancellation. An active turn, workflow, error, or user interaction takes precedence; when otherwise idle, the marked thread shows a purple chain-link icon and the elapsed wait duration, refreshed every second, instead of the idle or unread indicator.

## Install from a local checkout

With Node.js, npm and the bb CLI available, run from this directory:

```sh
npm ci
npm run check
npm run build
bb plugin install "path:$PWD" --yes
```

Built for bb 0.50.1 and Plugin SDK 0.6.157. Keep the checkout in place for a path installation. After editing the source, run `npm run build && bb plugin reload thread-status-badges`.
