const SIM = Object.freeze({
  taskId: 'task:viewer:sim:pr:122',
  repositoryId: 'repo:viewer:sim',
  prNumber: 122,
  head: 'mock-sim-pr-122-head-r1',
  base: 'mock-sim-pr-122-base-main',
  revision: 1,
});

const DEVICE = Object.freeze({
  taskId: 'task:viewer:device:pr:122',
  repositoryId: 'repo:viewer:device',
  prNumber: 122,
  head: 'mock-device-pr-122-head-r1',
  base: 'mock-device-pr-122-base-main',
  revision: 1,
});

const schedule = Object.freeze([
  Object.freeze({
    at: 1,
    input: Object.freeze({
      type: 'mockRuns.observe',
      target: SIM,
      agent: 'codex',
      status: 'running',
    }),
  }),
  Object.freeze({
    at: 1,
    input: Object.freeze({
      type: 'mockRuns.observe',
      target: SIM,
      agent: 'claude',
      status: 'running',
    }),
  }),
  Object.freeze({
    at: 2,
    input: Object.freeze({
      type: 'mockRuns.observe',
      target: SIM,
      agent: 'codex',
      status: 'ended',
    }),
  }),
  Object.freeze({
    at: 2,
    input: Object.freeze({
      type: 'mockRuns.observe',
      target: SIM,
      agent: 'claude',
      status: 'missing',
    }),
  }),
  Object.freeze({
    at: 2,
    input: Object.freeze({
      type: 'mockCI.report',
      target: DEVICE,
      status: 'passed',
    }),
  }),
]);

export { SIM, DEVICE, schedule };
