# User Notifications

- Route all transient user-facing messages (success, error, warning, cache and network notices) through the existing right-side `window.AppToast.show` component. Do not render notification text inside page sections or status paragraphs.
- Use `success` for completed operations, `error` for failures, and `info` for informational notices. Deduplicate persistent background conditions; do not emit a new toast on every focus or status event.
- Loading indicators belong on the relevant control. Keep persistent data labels, empty states, destructive-action confirmations and the browser's unsaved-changes protection separate from transient notifications.
- Keep logout loading until navigation completes. An already-expired session (HTTP 401) is not a logout failure. Local-cache cleanup errors must not prevent attempting server-side session revocation.
