import { randomUUID } from 'node:crypto';
export type Scenario='active'|'inactive'|'rejected'|'temporary'|'timeout';
export interface Snapshot { payerId:string; provider:{npi:string}; subscriber:{dateOfBirth:string;memberId:string;name:{person:{firstName:string;lastName:string}}}; encounter:{services:{system:'STC';value:string}[]}; }
export type Benefit={kind:string; amount:string|null; percent:string|null; serviceCode:string|null; network:string|null; coverageLevel:string|null; period:string|null; plan:string|null};
export type Result={coverage:'ACTIVE'|'INACTIVE'|'UNKNOWN'; benefits:Benefit[]; planNames:string[]; requiresReview:boolean; checkedAt:string; scope:'GENERAL_PLAN'; disclaimer:string};
export class ProviderFailure extends Error { constructor(readonly code:string, readonly disposition:'retry'|'review'|'fail',readonly providerId?:string){super(code);} }
export interface EligibilityProvider { check(request:Snapshot,scenario:Scenario,attempt:number):Promise<unknown>; }
function obj(v:unknown):Record<string,unknown>{return v && typeof v==='object' && !Array.isArray(v)?v as Record<string,unknown>:{};}
function arr(v:unknown):unknown[]{return Array.isArray(v)?v:[];}
function str(v:unknown):string|null{return typeof v==='string'?v:null;}
export function normalize(raw:unknown):{id:string; result:Result} {
 const r=obj(raw), id=str(r.id); if(!id) throw new ProviderFailure('UNRECOGNIZED_RESPONSE','review');
 if(arr(r.errors).length) throw new ProviderFailure('PAYER_REJECTION','review',id);
 const plans=arr(r.plans).map(obj), statuses:string[]=[], benefits:Benefit[]=[];
 for(const p of plans){const b=obj(p.benefits); for(const item of arr(b.statuses)){const s=obj(item); if(obj(s.service).system==='STC' && obj(s.service).value==='30') statuses.push(str(s.status)??'UNKNOWN');}
  for(const kind of ['coPayment','deductible','coInsurance','outOfPocket','limitations','nonCovered','exclusions']) for(const item of arr(b[kind])){const x=obj(item); benefits.push({kind,amount:str(x.amount),percent:str(x.percent),serviceCode:str(obj(x.service).value),network:str(obj(x.network).indicator),coverageLevel:str(x.coverageLevel),period:str(x.timePeriod),plan:str(p.name)});}
 }
 const invalid=plans.some(p=>arr(obj(p.benefits).invalidEntries).length>0);
 const coverage=statuses.length && statuses.every(s=>s==='ACTIVE_COVERAGE')?'ACTIVE':statuses.length && statuses.every(s=>['INACTIVE','INACTIVE_COVERAGE'].includes(s))?'INACTIVE':'UNKNOWN';
 return {id,result:{coverage,benefits,planNames:plans.map(p=>str(p.name)).filter((v):v is string=>v!==null),requiresReview:coverage==='UNKNOWN'||invalid||arr(r.warnings).length>0,checkedAt:new Date().toISOString(),scope:'GENERAL_PLAN',disclaimer:'General plan eligibility only; not therapy-specific coverage, provider network participation, authorization, or a guarantee of payment.'}};
}
export class MockProvider implements EligibilityProvider {
 async check(_request:Snapshot,scenario:Scenario,attempt:number){await new Promise(r=>setTimeout(r,550));
 if(scenario==='temporary' && attempt===1) throw new ProviderFailure('RATE_LIMITED','retry');
 if(scenario==='timeout') throw new ProviderFailure('OUTCOME_UNCERTAIN','review');
 const id='ec_'+randomUUID(); if(scenario==='rejected')return {id,errors:[{code:'75'}]};
 const service={system:'STC',value:'30'}, network={indicator:'IN_NETWORK'};
 return {id,plans:[{name:'Synthetic PPO plan',benefits:{statuses:[{status:scenario==='inactive'?'INACTIVE_COVERAGE':'ACTIVE_COVERAGE',service}],coPayment:[{amount:'30',service:{system:'STC',value:'98'},network,coverageLevel:'INDIVIDUAL'}],deductible:[{amount:'500',service,network,coverageLevel:'INDIVIDUAL',timePeriod:'CALENDAR_YEAR'}],coInsurance:[{percent:'0.2',service,network}],outOfPocket:[{amount:'3000',service,network}]}}]};
 }
}
export class StediProvider implements EligibilityProvider {
 constructor(private readonly key:string){if(!key)throw new Error('STEDI_TEST_API_KEY required');}
 async check(request:Snapshot,scenario:Scenario){
  // Restrict outbound requests to the exact synthetic example and general benefits.
  if(scenario!=='active'||request.payerId!=='61101'||request.provider.npi!=='1999999984'||request.subscriber.memberId!=='HUMANA123'||request.subscriber.dateOfBirth!=='1975-05-05'||request.subscriber.name.person.firstName!=='Jane'||request.subscriber.name.person.lastName!=='Doe'||request.encounter.services.length!==1||request.encounter.services[0].value!=='30') throw new ProviderFailure('TEST_FIXTURE_ONLY','fail');
  let res:Response;
  try{res=await fetch('https://healthcare.us.stedi.com/2026-06-01/eligibility-check',{method:'POST',headers:{Authorization:this.key,'Content-Type':'application/json'},body:JSON.stringify({...request,provider:{...request.provider,name:{organization:'Provider Name'}}}),signal:AbortSignal.timeout(125000),redirect:'error'});}catch{throw new ProviderFailure('OUTCOME_UNCERTAIN','review');}
  if(res.status===429) throw new ProviderFailure('RATE_LIMITED','review'); // no blind replays without confirmed vendor retry contract
  if(res.status>=500) throw new ProviderFailure('UPSTREAM_UNCERTAIN','review');
  if(!res.ok) throw new ProviderFailure('STEDI_HTTP_'+res.status,'fail');
  try{return await res.json();}catch{throw new ProviderFailure('UNRECOGNIZED_RESPONSE','review');}
 }
}
