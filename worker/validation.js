export class Problem extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}
export function str(value, label, max, required = true) {
  if (value == null && !required) return '';
  if (typeof value !== 'string' || (required && !value.trim()) || value.length > max)
    throw new Problem(`${label} must be a string of 1–${max} characters.`);
  return value.trim();
}
export function id(value, label = 'id') {
  if (typeof value !== 'string' || !/^[-_a-zA-Z0-9]{1,64}$/.test(value)) throw new Problem(`Invalid ${label}.`);
  return value;
}
