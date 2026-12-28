// Arus Balik Crypto Desk — sandbox entrypoint for predicted-crypto-week-02.
// The make.fun sandbox is offline and scores only PREDICTED.json, so this
// program does exactly one deterministic thing: copy the bind receipt from
// the bot directory to the output directory, byte for byte. The live bot in
// node/bot.mjs runs on the entrant's own infrastructure, never here.

import { copyFileSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const botDir: string = process.env.MAKEFUN_BOT_DIR?.trim() || "/bot";
const outputDir: string = process.env.MAKEFUN_OUTPUT_DIR?.trim() || "/output";
const sourcePath: string = join(botDir, "PREDICTED.json");
const targetPath: string = join(outputDir, "PREDICTED.json");

try {
  // Fail loudly on a missing or malformed bind file instead of copying junk
  // into the graded output. Parsing does not alter the bytes we copy.
  const raw: string = readFileSync(sourcePath, "utf8");
  const parsed: unknown = JSON.parse(raw);
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("PREDICTED.json must contain a JSON object");
  }
  mkdirSync(outputDir, { recursive: true });
  copyFileSync(sourcePath, targetPath);
  console.log(`copied PREDICTED.json (${Buffer.byteLength(raw, "utf8")} bytes) to ${targetPath}`);
} catch (err) {
  const message: string = err instanceof Error ? err.message : String(err);
  console.error(`main.ts failed: ${message}`);
  process.exit(1);
}
