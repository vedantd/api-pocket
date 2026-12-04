import { Injectable, OnModuleDestroy } from '@nestjs/common';
import { Pool, PoolClient } from 'pg';
@Injectable()
export class Db implements OnModuleDestroy {
  readonly pool = new Pool({connectionString: process.env.DATABASE_URL, max: 10, connectionTimeoutMillis: 5000, statement_timeout: 10000});
  async tx<T>(fn: (c: PoolClient) => Promise<T>): Promise<T> {
    const c = await this.pool.connect();
    let discard = false;
    try {
      await c.query('BEGIN');
      const value = await fn(c);
      await c.query('COMMIT');
      return value;
    } catch (err) {
      // A failed rollback leaves connection/session state uncertain. Never
      // return that connection (or its tenant context) to the reusable pool.
      try { await c.query('ROLLBACK'); }
      catch { discard = true; }
      throw err;
    } finally {
      c.release(discard);
    }
  }
  async tenant<T>(org:string,fn:(c:PoolClient)=>Promise<T>):Promise<T>{
    return this.tx(async c=>{await c.query("SELECT set_config('app.organization_id',$1,true)",[org]);return fn(c);});
  }
  async onModuleDestroy() { await this.pool.end(); }
}
