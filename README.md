# Thread Status Badges

See which agents are still working and how long they have been running, without replacing bb’s built-in thread list. No account, API key, or external service is required.

![Example sidebar with each thread aligned to its badge explanation, including an idle thread without a badge and an overnight wait showing the date and time.](screenshots/sidebar-demo.png)

- **Running:** an animated icon and elapsed time, refreshed every second.
- **Waiting, reconnecting, starting, stopping, or failed:** a status icon and the local time the state began or was first observed. Dates before today include the month and day, for example `Nov 3, 21:37`.
- **Unread:** an unread indicator takes priority until the thread is read. An idle, read thread has no badge.

Badges hide when you hover over a row so bb's own action buttons remain accessible. The plugin targets the English built-in sidebar; replacement sidebars may use different markup.

## Install from a local checkout

With Node.js, npm and the bb CLI available, run from this directory:

```sh
npm ci
npm run check
npm run build
bb plugin install "path:$PWD" --yes
```

Built for bb 0.50.1 and Plugin SDK 0.6.157. Keep the checkout in place for a path installation. After editing the source, run `npm run build && bb plugin reload thread-status-badges`.
