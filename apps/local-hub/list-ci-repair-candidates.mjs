import { runCiRepairCandidates } from './ci-repair-candidates-cli.mjs';

process.exitCode = runCiRepairCandidates(process.argv.slice(2));
