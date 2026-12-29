// How long a pure function takes, for the tests that hold one to a few milliseconds.

/** The fastest of nine runs in milliseconds, after one unmeasured: a pause of the machine's lands in one run, not in the fastest. */
export function fastestMs(run: () => unknown): number {
  run();
  let fastest = Number.POSITIVE_INFINITY;
  for (let round = 0; round < 9; round += 1) {
    const start = performance.now();
    run();
    fastest = Math.min(fastest, performance.now() - start);
  }
  return fastest;
}
