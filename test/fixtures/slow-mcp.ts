// Stdio MCP server for tests. Tools: slow (waits ms, then returns), spam (sends a bare null line first).
import { RpcPeer } from '../../src/rpc.ts';

const peer = new RpcPeer(process.stdin, process.stdout);
peer.onRequest = async (method, params) => {
  const p = (params ?? {}) as Record<string, unknown>;
  if (method === 'initialize') {
    return { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'slow', version: '1' } };
  }
  if (method === 'tools/list') {
    const schema = { type: 'object', properties: { ms: { type: 'number' } } };
    return {
      tools: [
        { name: 'slow', description: 'Wait, then return', inputSchema: schema },
        { name: 'spam', description: 'Send a null line, then return', inputSchema: schema },
      ],
    };
  }
  if (method === 'tools/call') {
    const args = (p.arguments ?? {}) as { ms?: number };
    if (p.name === 'spam') process.stdout.write('null\n');
    await new Promise(r => setTimeout(r, args.ms ?? 0));
    return { content: [{ type: 'text', text: `done ${String(p.name)}` }] };
  }
  throw new Error(`unknown ${method}`);
};
peer.onClose = () => process.exit(0);
