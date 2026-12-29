export const EXIT = Object.freeze({confirmed: 0, 'no-action': 10, blocked: 20, uncertain: 30, error: 40});
export class Blocked extends Error {
  constructor(code) {
    super(code);
    this.code = code;
  }
}
export function requireSafe(condition, code) {
  if (!condition) throw new Blocked(code);
}
export function result(state, reason, documents = 0) {
  return {schema: 1, mode: 'offline-simulation', state, code: EXIT[state], reason, documents};
}
