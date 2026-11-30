/** Device-local data stays scoped to the browser origin / Electron userData.
 * Server settings never enter this adapter; credentials retain their existing
 * local-vs-tab lifetime and backend connection keys.
 */
const localKeys = new Set([
  "viewer.connections", "viewer.auth.connection-auth", "viewer.auth.token",
  "viewer.auth.remembered-credentials", "terminal.browser.headerRules",
  "runweave.terminal.sidecar.width.v1", "runweave.terminal.preview.projects.v1",
  "runweave.terminal.sidecar.tabs.v1",
  "runweave.terminal.conversation.positions.v1", "runweave.branch-updates.positions.v1",
  "runweave.terminal.preview.drafts.v1", "viewer.desktop-companion.failure-seen.v1",
  "viewer.terminal.perfLogs", "suiji.accounts.v1", "suiji.endpoint.v1",
  "runweave:resource-mac-notifications",
  "runweave:desktop-notification-preferences",
