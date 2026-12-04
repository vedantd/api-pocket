import { randomUUID } from 'node:crypto';
import { Db } from './db';
import { EligibilityProvider, normalize, ProviderFailure } from './provider';
export class Worker {
 constructor(private readonly db:Db,private readonly provider:EligibilityProvider){}
 async tick(){
  await this.db.tx(async c=>{await c.query(`WITH expired AS (UPDATE verifications SET status='NEEDS_REVIEW',error_code='LEASE_EXPIRED_OUTCOME_UNCERTAIN',lease_token=NULL,lease_until=NULL,updated_at=now() WHERE id IN (SELECT id FROM verifications WHERE status='PROCESSING' AND lease_until<now() LIMIT 100 FOR UPDATE SKIP LOCKED) RETURNING organization_id,id) INSERT INTO audit_events(organization_id,verification_id,event) SELECT organization_id,id,'LEASE_EXPIRED' FROM expired`);});
  const token=randomUUID();
  const job=await this.db.tx(async c=>{const r=await c.query(`WITH candidate AS (SELECT id FROM verifications WHERE status='QUEUED' AND available_at<=now() ORDER BY available_at,created_at FOR UPDATE SKIP LOCKED LIMIT 1) UPDATE verifications v SET status='PROCESSING',attempts=attempts+1,lease_token=$1,lease_until=now()+interval '180 seconds',updated_at=now() FROM candidate WHERE v.id=candidate.id RETURNING v.*`,[token]);const j=r.rows[0];if(j)await c.query('INSERT INTO audit_events(organization_id,verification_id,event) VALUES($1,$2,$3)',[j.organization_id,j.id,'PROCESSING']);return j;});
  if(!job)return false;
  // No open DB transaction or checked-out connection during the external call.
  let status='COMPLETED', result:null|object=null, providerId:string|null=null, error:string|null=null;
  try{const parsed=normalize(await this.provider.check(job.request_snapshot.request,job.request_snapshot.scenario,job.attempts));result=parsed.result;providerId=parsed.id;}
  catch(e){const f=e instanceof ProviderFailure?e:new ProviderFailure('OUTCOME_UNCERTAIN','review');error=f.code;providerId=f.providerId??null;status=f.disposition==='retry'&&job.attempts<3?'QUEUED':f.disposition==='fail'?'FAILED':'NEEDS_REVIEW';}
  await this.db.tx(async c=>{const r=await c.query(`UPDATE verifications SET status=$1,result=$2,provider_id=$3,error_code=$4,lease_token=NULL,lease_until=NULL,available_at=now()+($5::int * interval '1 second'),updated_at=now() WHERE id=$6 AND status='PROCESSING' AND lease_token=$7 AND lease_until>now() RETURNING organization_id,id`,[status,result?JSON.stringify(result):null,providerId,error,Math.min(30,2**job.attempts),job.id,token]);if(r.rowCount)await c.query('INSERT INTO audit_events(organization_id,verification_id,event) VALUES($1,$2,$3)',[job.organization_id,job.id,status==='QUEUED'?'RETRY_SCHEDULED':status]);});
  return true;
 }
}
