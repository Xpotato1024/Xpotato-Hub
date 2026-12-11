import { runInspectBackup } from '../packages/hub-backup/inspect-cli.mjs';

process.exitCode = await runInspectBackup(process.argv.slice(2));
