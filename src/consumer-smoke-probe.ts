export function percentile(values: number[], p: number): number {
  if (!values) {
    return 0;
  }
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(p * sorted.length)];
}
