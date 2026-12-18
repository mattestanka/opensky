#!/usr/bin/env node
const { createServer } = require("../app/mcp/server");

const server = createServer();
const transport = server.listen({
  stdin: process.stdin,
  stdout: process.stdout,
});

for (const sig of ["SIGINT", "SIGTERM"]) {
  process.once(sig, () => {
    transport.close();
    process.exit(0);
  });
}
