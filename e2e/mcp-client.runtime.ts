import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';

/**
 * The official MCP client, bundled for the browser, driven step by step from `mcp-server.e2e.ts`
 * so the test can act on the server between steps.
 */
let client: Client | undefined;
let transport: StreamableHTTPClientTransport | undefined;
const notes: string[] = [];

function connected(): { client: Client; transport: StreamableHTTPClientTransport } {
  if (!client || !transport) throw new Error('connect first');
  return { client, transport };
}

const mcp = {
  notes,
  async connect(path: string, pin?: string): Promise<{ sessionId: string | undefined; modern: boolean }> {
    client = new Client({ name: 'browser', version: '1.0.0' }, pin ? { versionNegotiation: { mode: { pin } } } : undefined);
    client.setNotificationHandler('notifications/message', (note) => void notes.push(String(note.params.data)));
    transport = new StreamableHTTPClientTransport(new URL(path, location.href));
    await client.connect(transport);
    return { sessionId: transport.sessionId, modern: client.getDiscoverResult() !== undefined };
  },
  async call(name: string): Promise<string> {
    const result = await connected().client.callTool({ name, arguments: {} });
    return (result.content as { text: string }[])[0].text;
  },
  async terminate(): Promise<void> {
    await connected().transport.terminateSession();
    await connected().client.close();
  },
};

Object.assign(window, { mcp });
