/**
 * `@braidlabs/core/mcp-app`: hosting MCP Apps (MCP Apps 2026-01-26, `io.modelcontextprotocol/ui`)
 * inline, on core's untrusted tier. See `docs/packages/core.md#mcp-apps`.
 */
export { McpAppElement, defineMcpAppElement, type McpAppResource } from './mcp-app/element.js';
export {
  McpAppSession,
  McpAppRefusal,
  MCP_APP_INVALID_PARAMS,
  MCP_APPS_PROTOCOL_VERSION,
  isExtensionNotification,
  visibleToApp,
  type McpAppHandler,
  type McpAppHostContext,
  type McpAppSessionInit,
  type McpAppTool,
} from './mcp-app/session.js';
export { mcpAppPolicy, mcpAppFeatures, type McpAppResourceCsp, type McpAppResourcePermissions } from './mcp-app/policy.js';
export { MCP_APP_PROXY_HTML } from './mcp-app/proxy-html.js';
