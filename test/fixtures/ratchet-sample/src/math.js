export function classify(n) {
  if (n > 0) return 'positive';
  if (n < 0) return 'negative';
  return 'zero';
}

export function unused(n) {
  return n * 2;
}
