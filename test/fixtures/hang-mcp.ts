// Stdio "MCP server" for tests that never answers anything, so startup hangs until it is closed.
process.stdin.resume();
process.stdin.on('end', () => process.exit(0));
setInterval(() => {}, 1_000_000);
