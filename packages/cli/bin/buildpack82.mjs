#!/usr/bin/env bun
import { main } from "../src/index.ts";

main(process.argv.slice(2)).catch((err) => {
  console.error(`\x1b[31merror:\x1b[0m ${err?.message ?? err}`);
  process.exit(1);
});
