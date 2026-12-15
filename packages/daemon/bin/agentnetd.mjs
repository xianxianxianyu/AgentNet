#!/usr/bin/env node

import { runDaemonCli } from "../src/server.mjs";

runDaemonCli(process.argv.slice(2)).catch((err) => {
  console.error(err?.stack || err?.message || String(err));
  process.exit(1);
});
