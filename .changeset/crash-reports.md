---
'web': minor
'hub': minor
'@renaissance/core': minor
---

Crash reports, if you want them. Settings asks once, on each device, whether to send reports about problems the player hits; nothing is sent until you say yes. A report holds what went wrong, the page, the app's build and the browser's name, never your sign-in, your name, your server's address or what you listen to (unless you tick "include what was playing"). When the hub has a Sentry or self-hosted GlitchTip address set (`RENAISSANCE_SENTRY_DSN`), it passes those reports on, along with its own errors, after removing anything private; without one, reports stay in the hub's own error log.
