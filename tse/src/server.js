import './env.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { CertificateService, voterSchema } from './certificate-api.js';

const client = new CertificateService();
const server = new McpServer({ name: 'tse-certificate', version: '0.3.0' });
const sessionSchema = z.object({ sessionId: z.string().uuid() }).strict();

function handler(action) {
  return async input => {
    try {
      const value = await action(input);
      return { content: [{ type: 'text', text: JSON.stringify(value) }], structuredContent: value, ...(value.status === 'failed' ? { isError: true } : {}) };
    } catch {
      return { isError: true, content: [{ type: 'text', text: 'Unable to perform this operation. Check the input and session state.' }] };
    }
  };
}

server.registerTool('start_certificate_request', {
  title: 'Request an electoral clearance certificate',
  description: 'Start a local browser session for an authorized voter. Poll get_certificate_request for the document path.',
  inputSchema: voterSchema,
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true }
}, handler(input => client.start(input)));

server.registerTool('get_certificate_request', {
  description: 'Read session status without resubmitting. A completed session includes the PDF path on the server.',
  inputSchema: sessionSchema,
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }
}, handler(({ sessionId }) => client.getSession(sessionId)));

server.registerTool('cancel_certificate_request', {
  description: 'Stop waiting and close the browser. Existing PDFs are not deleted.',
  inputSchema: sessionSchema,
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false }
}, handler(({ sessionId }) => client.cancel(sessionId)));

server.server.onclose = () => { void client.close(); };
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.once(signal, async () => { await client.close(); await server.close(); process.exit(0); });
}
await server.connect(new StdioServerTransport());
