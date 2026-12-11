const outcome = Object.freeze({ matched:'success', dirty:'failed', mismatch:'failed', error:'failed' });

export function isRegisteredResultKind(kind, result) {
  return typeof kind === 'string' && typeof result === 'string' &&
    Object.hasOwn(outcome,kind) && outcome[kind] === result;
}
