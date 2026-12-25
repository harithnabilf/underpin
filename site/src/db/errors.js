/** The database process is gone. Callers wait for a reopen; they never retry blindly. */
export class DbGone extends Error {
  constructor(message = 'The database process is gone') {
    super(message);
    this.name = 'DbGone';
    this.code = 'DB_GONE';
  }
}

/** Rebuilds a database error after it crossed the worker boundary. */
export function dbError({ message, code, detail }) {
  return Object.assign(new Error(message), { code, detail });
}
