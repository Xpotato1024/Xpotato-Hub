// The isolated fixture uses IPC to request the CLI's normal SIGINT shutdown path.
// Windows ChildProcess.kill('SIGINT') would terminate it without running that path.
export const watchControl = 'data:text/javascript,' + encodeURIComponent(`
  process.once('message', message => { if (message === 'stop') process.emit('SIGINT'); });
  process.once('disconnect', () => { if (!process.emit('SIGINT')) process.exit(1); });
  process.channel.unref();
`);
