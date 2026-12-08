// Tiny stdio MCP server for tests: one tool, echo, that returns its text argument.
import { RpcPeer } from '../../src/rpc.ts';

const peer = new RpcPeer(process.stdin, process.stdout);
peer.onRequest = async (method, params) => {
  const p = (params ?? {}) as Record<string, unknown>;
  if (method === 'initialize')
    return { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'echo', version: '1' } };
  if (method === 'tools/list') {
    return {
      tools: [
        {
          name: 'echo',
          description: 'Echo text',
          inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
        },
      ],
    };
  }
  if (method === 'tools/call') {
    const args = (p.arguments ?? {}) as { text?: string };
    return { content: [{ type: 'text', text: `echo: ${args.text ?? ''}` }] };
  }
  throw new Error(`unknown ${method}`);
};
peer.onClose = () => process.exit(0);
