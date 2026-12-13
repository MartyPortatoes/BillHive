// Money stays in integral currency units until presentation. Used by both
// the browser and the invite service, including its exact decimal path.
(function (root) {
  'use strict';
  function distribute(total, weights, even) {
    if (!weights.length) return [];
    const sum = weights.reduce((a, b) => a + b, 0n);
    if (even || sum === 0n) {
      const count = BigInt(weights.length);
      const extraStart = count - total % count;
      return weights.map((_, i) => total / count + (BigInt(i) >= extraStart ? 1n : 0n));
    }
    const numerators = weights.map(weight => total * weight);
    const shares = numerators.map(value => value / sum);
    const remaining = total - shares.reduce((a, b) => a + b, 0n);
    const order = numerators.map((value, index) => ({index, remainder: value % sum}))
      .sort((a, b) => a.remainder === b.remainder ? a.index - b.index : a.remainder > b.remainder ? -1 : 1);
    for (let i = 0; i < Number(remaining); i++) shares[order[i].index]++;
    return shares;
  }

  function nonnegative(value) {
    const number = Number(value);
    return Number.isFinite(number) && number > 0 ? number : 0;
  }

  // Use decimal digits rather than multiplying floating point money by 100.
  function parts(value) {
    const [significand, power] = String(nonnegative(value)).split('e');
    const [whole, fraction = ''] = significand.split('.');
    return {digits: BigInt(whole + fraction), scale: fraction.length - Number(power || 0)};
  }
  function units(value, precision) {
    const {digits, scale} = parts(value);
    if (scale <= precision) return digits * 10n ** BigInt(precision - scale);
    const divisor = 10n ** BigInt(scale - precision);
    return (digits + divisor / 2n) / divisor;
  }

  function add(a, b, precision) {
    const signed = n => n < 0 ? -units(-n, precision) : units(n, precision);
    return Number(signed(a) + signed(b)) / 10 ** precision;
  }

  function percentages(lines, total, precision) {
    const values = lines.map(line => nonnegative(line.value));
    if (!values.length) return [];
    const share = 100 / values.length;
    const rounded = Math.round(share * 100) / 100;
    const last = 100 - rounded * (values.length - 1);
    const even = values.every(value => Math.abs(value - share) < 0.000001) ||
      values.every((value, i) => Math.abs(value - (i === values.length - 1 ? last : rounded)) < 0.005001);
    const parsed = values.map(parts);
    const scale = parsed.reduce((n, p) => Math.max(n, p.scale), 0);
    const weights = parsed.map(p => p.digits * 10n ** BigInt(scale - p.scale));
    return distribute(units(total, precision), weights, even)
      .map(amount => Number(amount) / 10 ** precision);
  }

  function shareHint(lines) {
    if (!lines.length) return 'Add a person to split this bill.';
    const sum = lines.reduce((n, line) => n + nonnegative(line.value), 0);
    if (sum === 0) return 'No percentages entered. The bill is split equally.';
    if (Math.abs(sum - 100) < 0.000001) return '';
    return 'Shares total ' + Number(sum.toFixed(4)) + '%. Amounts are scaled to split the full bill.';
  }

  // Compare calendar days, independent of daylight saving and month length.
  function dueDate(key, day, now = new Date()) {
    if (!Number.isInteger(day) || day < 1 || day > 31 || !/^\d{4}-(0[1-9]|1[0-2])$/.test(key)) return null;
    const [year, month] = key.split('-').map(Number);
    day = Math.min(day, new Date(Date.UTC(year, month, 0)).getUTCDate());
    const today = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate());
    const diff = (Date.UTC(year, month - 1, day) - today) / 86400000;
    return {day, urgency: diff < 0 ? 'overdue' : diff <= 3 ? 'soon' : 'upcoming'};
  }
  // Only an explicit household month can select historical results. Never
  // substitute the date a client was installed, or guess a missing receipt.
  function historical(settings, key) {
    const valid = value => typeof value === 'string' && /^\d{4}-(0[1-9]|1[0-2])$/.test(value);
    const start = settings?.billCalculationCutover;
    return valid(start) && valid(key) && key < start;
  }

  function legacyPercentages(lines, total, precision) {
    return lines.map(line => {
      const weight = parts(line.value);
      const amount = parts(total);
      const power = precision - 2 - weight.scale - amount.scale;
      const product = weight.digits * amount.digits;
      const divisor = 10n ** BigInt(Math.max(0, -power));
      return Number((product * 10n ** BigInt(Math.max(0, power)) + divisor / 2n) / divisor) / 10 ** precision;
    });
  }

  // Trip allocations break equal remainders by ascending participant ID.
  // Callers provide weights in that order, including a weight of 1 for equal shares.
  function tripAllocation(total, values, precision) {
    const parsed = values.map(parts);
    const scale = parsed.reduce((n, p) => Math.max(n, p.scale), 0);
    const weights = parsed.map(p => p.digits * 10n ** BigInt(scale - p.scale));
    if (weights.every(n => n === 0n)) weights.fill(1n);
    return distribute(units(total, precision), weights, false).map(Number);
  }

  const math = {tripAllocation, historical, legacyPercentages, distribute, percentages, shareHint, dueDate, nonnegative, add};
  if (typeof module !== 'undefined' && module.exports) module.exports = math;
  else root.BHBillMath = math;
})(globalThis);
