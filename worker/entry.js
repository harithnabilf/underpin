// Entry point on Cloudflare only. Node cannot import `cloudflare:workers`, so index.js stays free of it.
import { DurableObject } from 'cloudflare:workers';
import app from './index.js';
import { createTable, isCapped, takeCall } from './limits.js';

/** One object for the whole deployment, so every Worker instance counts against the same numbers. */
export class Limiter extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    createTable(ctx.storage.sql);
  }

  take(visitor, limits) { return takeCall(this.ctx.storage.sql, visitor, limits); }

  capped(visitor, limits) { return isCapped(this.ctx.storage.sql, visitor, limits); }
}

export default app;
