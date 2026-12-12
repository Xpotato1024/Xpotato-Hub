import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const manifest = require.resolve("@tailwindcss/cli/package.json");
const cli = resolve(dirname(manifest), require(manifest).bin.tailwindcss);
const cwd = dirname(fileURLToPath(import.meta.url));
const output = resolve(cwd, "styles.css");
const checking = process.argv.includes("--check");
const argv = ["--cwd", cwd, "-i", resolve(cwd, "tailwind.css")];
if (!checking) argv.push("-o", output);

const child = spawn(process.execPath, [cli, ...argv], {
  stdio: ["ignore", checking ? "pipe" : "inherit", "inherit"],
});
const chunks = [];
if (checking) child.stdout.on("data", chunk => chunks.push(chunk));
const code = await new Promise((resolveExit, reject) => {
  child.once("error", reject);
  child.once("close", (exitCode, signal) => {
    if (signal || exitCode === null) reject(new Error(`Tailwind CLI terminated: ${signal ?? "unknown"}`));
    else resolveExit(exitCode);
  });
});
process.exitCode = code === 0 ? 0 : 1;
if (checking && code === 0) {
  // Tailwind 4.3.5 appends one LF when printing the compiled file to stdout.
  if (!Buffer.concat(chunks).equals(Buffer.concat([readFileSync(output), Buffer.from("\n")]))) {
    console.error("styles.css is stale. Run npm run build:css.");
    process.exitCode = 1;
  }
}
