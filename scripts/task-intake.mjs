import { runTaskIntake } from '../apps/local-hub/intake-cli.mjs';

process.exitCode = await runTaskIntake(process.argv.slice(2), { command: 'node scripts/task-intake.mjs' });
