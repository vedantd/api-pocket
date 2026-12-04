import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { createHash, randomUUID } from 'node:crypto';
import { Db } from './db';
import { Scenario } from './provider';
const projection='id, appointment_id, status, result, provider_id, error_code, attempts, created_at, updated_at';
@Injectable()
export class Eligibility {
 constructor(private readonly db:Db){}
 async appointments(org:string){return this.db.tenant(org,async c=>(await c.query(`SELECT a.id,a.starts_at,p.first_name,p.last_name,pol.payer_id FROM appointments a JOIN patients p ON (p.organization_id,p.id)=(a.organization_id,a.patient_id) JOIN policies pol ON (pol.organization_id,pol.id)=(a.organization_id,a.policy_id) WHERE a.organization_id=$1 ORDER BY a.starts_at LIMIT 100`,[org])).rows);}
 async create(org:string,appointment:string,scenario:Scenario,key:string,actor:string){
  if(typeof key!=='string'||! /^[A-Za-z0-9._:-]{1,128}$/.test(key))throw new BadRequestException('Valid Idempotency-Key required');
  const hash=createHash('sha256').update(JSON.stringify([appointment,scenario])).digest('hex');
  return this.db.tenant(org,async c=>{
   const previous=await c.query(`SELECT ${projection},request_hash FROM verifications WHERE organization_id=$1 AND idempotency_key=$2`,[org,key]);
   if(previous.rowCount){const {request_hash,...v}=previous.rows[0];if(request_hash!==hash)throw new ConflictException('Idempotency key reused for different request');return v;}
   const a=(await c.query(`SELECT o.npi,p.first_name,p.last_name,p.dob::text,pol.payer_id,pol.member_id FROM appointments a JOIN organizations o ON o.id=a.organization_id JOIN patients p ON (p.organization_id,p.id)=(a.organization_id,a.patient_id) JOIN policies pol ON (pol.organization_id,pol.id)=(a.organization_id,a.policy_id) WHERE a.organization_id=$1 AND a.id=$2`,[org,appointment])).rows[0];
   if(!a)throw new NotFoundException();
   const request={payerId:a.payer_id,provider:{npi:a.npi},subscriber:{dateOfBirth:a.dob,memberId:a.member_id,name:{person:{firstName:a.first_name,lastName:a.last_name}}},encounter:{services:[{system:'STC',value:'30'}]}};
   const inserted=await c.query(`INSERT INTO verifications(id,organization_id,appointment_id,idempotency_key,request_hash,request_snapshot,requested_by) VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT DO NOTHING RETURNING ${projection}`,[randomUUID(),org,appointment,key,hash,JSON.stringify({request,scenario}),actor]);
   if(inserted.rowCount){await c.query('INSERT INTO audit_events(organization_id,verification_id,event,actor_id) VALUES($1,$2,$3,$4)',[org,inserted.rows[0].id,'QUEUED',actor]);return inserted.rows[0];}
   const existing=(await c.query(`SELECT ${projection},request_hash FROM verifications WHERE organization_id=$1 AND idempotency_key=$2`,[org,key])).rows[0];
   if(!existing)throw new ConflictException('Another verification is already in progress; open its history');
   const {request_hash,...v}=existing;
   if(request_hash!==hash)throw new ConflictException('Idempotency key reused for different request');return v;
  });
 }
 async history(org:string,appointment:string){return this.db.tenant(org,async c=>(await c.query(`SELECT ${projection} FROM verifications WHERE organization_id=$1 AND appointment_id=$2 ORDER BY created_at DESC LIMIT 50`,[org,appointment])).rows);}
 async get(org:string,id:string){return this.db.tenant(org,async c=>{const v=(await c.query(`SELECT ${projection} FROM verifications WHERE organization_id=$1 AND id=$2`,[org,id])).rows[0];if(!v)throw new NotFoundException();return {...v,review:(await c.query('SELECT decision,note,created_at FROM verification_reviews WHERE organization_id=$1 AND verification_id=$2',[org,id])).rows[0]??null,audit:(await c.query('SELECT event,created_at,actor_id FROM audit_events WHERE organization_id=$1 AND verification_id=$2 ORDER BY id',[org,id])).rows};});}
 async review(org:string,id:string,actor:string,decision:string,note:string){return this.db.tenant(org,async c=>{
  const v=(await c.query('SELECT status,result FROM verifications WHERE organization_id=$1 AND id=$2',[org,id])).rows[0];if(!v)throw new NotFoundException();if(!['NEEDS_REVIEW','FAILED','COMPLETED'].includes(v.status))throw new ConflictException('Verification still in progress');
  const r=await c.query('INSERT INTO verification_reviews(organization_id,verification_id,actor_id,decision,note) VALUES($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING RETURNING decision,note,created_at',[org,id,actor,decision,note]);if(!r.rowCount)throw new ConflictException('Already reviewed');await c.query("INSERT INTO audit_events(organization_id,verification_id,event,actor_id) VALUES($1,$2,'REVIEW_RECORDED',$3)",[org,id,actor]);return r.rows[0];
 });}

}
