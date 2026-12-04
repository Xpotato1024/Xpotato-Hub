import { once } from "node:events";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";

const require = createRequire(import.meta.url);
const manifest = require.resolve("@tailwindcss/cli/package.json");
const cli = resolve(dirname(manifest), require(manifest).bin.tailwindcss);
const cwd = dirname(fileURLToPath(import.meta.url));
const output = resolve(cwd, "styles.css");
const checking = process.argv.includes("--check");
const argv = ["--cwd", cwd, "-i", resolve(cwd, "tailwind.css")];
if (!checking) argv.push("-o", output);

// The CLI can run in a Node worker where Windows blocks child-process pipes.
const worker = new Worker(cli, { argv, stdout: checking });
const chunks = [];
if (checking) worker.stdout.on("data", chunk => chunks.push(chunk));
const [code] = await once(worker, "exit");
process.exitCode = code;
if (checking && code === 0) {
  // Tailwind 4.3.5 appends one LF when printing the compiled file to stdout.
  if (!Buffer.concat(chunks).equals(Buffer.concat([readFileSync(output), Buffer.from("\n")]))) {
    console.error("styles.css is stale. Run npm run build:css.");
    process.exitCode = 1;
  }
}
