// Harborline FX Steady — sandbox entrypoint (Node 22, standard library only).
// The make.fun sandbox is offline and secret-free: this program's only job is
// to copy the bind receipt PREDICTED.json from the repository root (/bot) to
// /output/PREDICTED.json, byte for byte, so the scorer can verify the bind.
// The live trading bot is node/bot.mjs and runs on the entrant's own machine.

import { copyFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

const botDir = process.env.MAKEFUN_BOT_DIR ?? '/bot';
const outputDir = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

mkdirSync(outputDir, { recursive: true });
try {
  copyFileSync(join(botDir, 'PREDICTED.json'), join(outputDir, 'PREDICTED.json'));
} catch (err) {
  console.error(`could not copy PREDICTED.json from ${botDir}: ${(err as Error).message}`);
  process.exit(1);
}
