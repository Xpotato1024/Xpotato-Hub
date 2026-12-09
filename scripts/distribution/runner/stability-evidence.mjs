const MiB = 1024 ** 2;

export const profiles = {
  smoke: { intervalMs: 3000, warmup: 1, measured: 2 },
  soak: { intervalMs: 60000, warmup: 10, measured: 120 },
};

function median(values) {
  const sorted = values.toSorted((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return (sorted[middle] + sorted[sorted.length - 1 - middle]) / 2;
}

export function assessStability(mode, samples, finish) {
  const { intervalMs, warmup, measured } = profiles[mode];
  const ownedChildren = [...samples.flatMap(sample => sample.ownedChildren ?? []), ...(finish?.ownedChildren ?? [])];
  const orphanObserved = ownedChildren.length > 0;
  const validSample = (sample, index) => {
    const previous = samples[index - 1];
    return sample.cycle === index + 1 && Number.isSafeInteger(sample.elapsedMs) && sample.elapsedMs >= 0 &&
      Number.isSafeInteger(sample.privateBytes) && sample.privateBytes > 0 &&
      Number.isSafeInteger(sample.jobMs) && sample.jobMs >= 0 && Array.isArray(sample.ownedChildren) &&
      (!previous || (sample.elapsedMs > previous.elapsedMs && sample.elapsedMs - previous.elapsedMs <= intervalMs + 35000));
  };
  const observed = samples.slice(warmup);
  const complete = finish?.status === 'stopped' && Array.isArray(finish.ownedChildren) &&
    samples.length === warmup + measured && samples.every(validSample) &&
    observed.at(-1).elapsedMs - observed[0].elapsedMs >= (measured - 1) * intervalMs * 0.9;
  if (!complete || orphanObserved || mode === 'smoke') {
    return { complete, orphanObserved, growth: null,
      status: orphanObserved ? 'orphan-observed' : !complete ? 'incomplete' : 'smoke-completed' };
  }

  const third = measured / 3;
  const bytes = observed.map(sample => sample.privateBytes);
  const medians = [median(bytes.slice(0, third)), median(bytes.slice(third, 2 * third)), median(bytes.slice(2 * third))];
  const sustained = medians[1] - medians[0] >= MiB && medians[2] - medians[1] >= MiB && medians[2] - medians[0] >= 4 * MiB;
  return { complete, orphanObserved, growth: { sustained, mediansPrivateBytes: medians },
    status: sustained ? 'sustained-growth-observed' : 'no-sustained-growth-observed' };
}

export function stabilityExitCode({ status }) {
  return ['smoke-completed', 'no-sustained-growth-observed'].includes(status) ? 0 :
    ['orphan-observed', 'sustained-growth-observed'].includes(status) ? 3 : 2;
}
