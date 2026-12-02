// Bounded two-phase simplex for max c*x subject to A*x <= b and x >= 0.
// This is a domain helper, not a general code/formula execution interface.
import {fail} from './policy.js';
export function linearProgram(matrix, bounds, objective) {
  const m = bounds.length, n = objective.length, epsilon = 1e-9;
  if (m > 120 || n > 500 || matrix.length !== m || matrix.some(row => row.length !== n)
    || [...bounds, ...objective, ...matrix.flat()].some(value => !Number.isFinite(value))) fail('invalid_input');
  if (!n) return {status: bounds.every(value => value >= -epsilon) ? 'optimal' : 'infeasible', value: 0, x: []};
  const basis = Array.from({length: m}, (_, i) => n + i), nonbasis = [...Array.from({length: n}, (_, i) => i), -1];
  const tab = Array.from({length: m + 2}, () => Array(n + 2).fill(0));
  for (let i = 0; i < m; i++) {for (let j = 0; j < n; j++) tab[i][j] = matrix[i][j]; tab[i][n] = -1; tab[i][n + 1] = bounds[i];}
  objective.forEach((value, j) => {tab[m][j] = -value;}); tab[m + 1][n] = 1;
  let pivots = 0;
  const pivot = (row, col) => {
    const reciprocal = 1 / tab[row][col];
    for (let i = 0; i < m + 2; i++) if (i !== row) for (let j = 0; j < n + 2; j++) if (j !== col) tab[i][j] -= tab[row][j] * tab[i][col] * reciprocal;
    for (let j = 0; j < n + 2; j++) if (j !== col) tab[row][j] *= reciprocal;
    for (let i = 0; i < m + 2; i++) if (i !== row) tab[i][col] *= -reciprocal;
    tab[row][col] = reciprocal; [basis[row], nonbasis[col]] = [nonbasis[col], basis[row]]; pivots++;
  };
  const phase = auxiliary => {
    const cost = auxiliary ? m + 1 : m;
    while (pivots < 10000) {
      let entering = -1;
      for (let j = 0; j <= n; j++) {
        if (!auxiliary && nonbasis[j] === -1) continue;
        if (entering === -1 || tab[cost][j] < tab[cost][entering] - epsilon
          || Math.abs(tab[cost][j] - tab[cost][entering]) <= epsilon && nonbasis[j] < nonbasis[entering]) entering = j;
      }
      if (entering === -1 || tab[cost][entering] >= -epsilon) return 'optimal';
      let leaving = -1;
      for (let i = 0; i < m; i++) if (tab[i][entering] > epsilon) {
        const ratio = tab[i][n + 1] / tab[i][entering], prior = leaving < 0 ? Infinity : tab[leaving][n + 1] / tab[leaving][entering];
        if (leaving < 0 || ratio < prior - epsilon || Math.abs(ratio - prior) <= epsilon && basis[i] < basis[leaving]) leaving = i;
      }
      if (leaving < 0) return 'unbounded'; pivot(leaving, entering);
    }
    return 'iteration-limit';
  };
  let lowest = -1;
  for (let i = 0; i < m; i++) if (lowest < 0 || tab[i][n + 1] < tab[lowest][n + 1]) lowest = i;
  if (lowest >= 0 && tab[lowest][n + 1] < -epsilon) {
    pivot(lowest, n); const status = phase(true); if (status !== 'optimal') return {status};
    if (Math.abs(tab[m + 1][n + 1]) > epsilon) return {status: 'infeasible'};
    for (let i = 0; i < m; i++) if (basis[i] === -1) {
      let col = -1;
      for (let j = 0; j <= n; j++) if (Math.abs(tab[i][j]) > epsilon && (col < 0 || nonbasis[j] < nonbasis[col])) col = j;
      if (col >= 0) pivot(i, col);
    }
  }
  const status = phase(false); if (status !== 'optimal') return {status};
  const x = Array(n).fill(0);
  basis.forEach((id, i) => {if (id >= 0 && id < n) x[id] = Math.max(0, tab[i][n + 1]);});
  if (matrix.some((row, i) => row.reduce((sum, value, j) => sum + value * x[j], 0) > bounds[i] + 1e-6 * Math.max(1, Math.abs(bounds[i])))) return {status: 'numerical-error'};
  return {status, x, value: tab[m][n + 1], pivots};
}
