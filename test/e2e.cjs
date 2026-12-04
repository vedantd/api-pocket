const {test}=require('node:test');const assert=require('node:assert/strict');const {randomUUID}=require('node:crypto');const base=process.env.BASE_URL||'http://localhost:3000';const A='10000000-0000-4000-8000-000000000001',B='10000000-0000-4000-8000-000000000002';
async function call(path,{cookie='',org='',body,key,csrf=true}={}){const r=await fetch(base+'/api/v1'+path,{method:body===undefined?'GET':'POST',headers:{'Content-Type':'application/json',...(csrf?{'X-ClearCheck-Client':'1'}:{}),...(cookie?{Cookie:cookie}:{}),...(org?{'X-Organization-Id':org}:{}),...(key?{'Idempotency-Key':key}:{})},body:body===undefined?undefined:JSON.stringify(body)});return {status:r.status,data:await r.json(),cookie:r.headers.get('set-cookie')?.split(';')[0]};}
async function login(who){const r=await call('/auth/login',{body:{email:who+'@demo.clearcheck.local',password:'DemoAccess!2026'}});assert.equal(r.status,200);return r.cookie;}
async function done(id,cookie,org){for(let i=0;i<60;i++){const v=await call('/verifications/'+id,{cookie,org});if(!['QUEUED','PROCESSING'].includes(v.data.status))return v.data;await new Promise(r=>setTimeout(r,350));}throw Error('Worker did not complete');}
test('tenant isolation, RBAC, durable verification, concurrency and review',async()=>{const alex=await login('alex'),sam=await login('sam'),jordan=await login('jordan');assert.equal((await call('/appointments',{org:A})).status,401);assert.equal((await call('/appointments',{cookie:sam,org:B})).status,403);assert.equal((await call('/team',{cookie:sam,org:A})).status,403);assert.equal((await call('/patients',{cookie:alex,org:B,body:{}})).status,403);assert.equal((await call('/patients',{cookie:alex,org:A,body:{},csrf:false})).status,403);const p=await call('/patients',{cookie:alex,org:A,body:{firstName:'Synthetic',lastName:'Test',dob:'1980-01-01',payerId:'61101',memberId:'TEST1234'}});assert.equal(p.status,201);const ap=await call('/appointments',{cookie:sam,org:A,body:{patientId:p.data.id,policyId:p.data.policyId,startsAt:new Date(Date.now()+86400000).toISOString()}});assert.equal(ap.status,201);const body={appointmentId:ap.data.id,scenario:'temporary'},key=randomUUID();const req=()=>call('/verifications',{cookie:sam,org:A,body,key});const [x,y]=await Promise.all([req(),req()]);assert.equal(x.status,202);assert.equal(y.status,202);assert.equal(x.data.id,y.data.id);assert.equal((await call('/verifications',{cookie:sam,org:A,body:{...body,scenario:'inactive'},key})).status,409);assert.equal((await call('/verifications/'+x.data.id,{cookie:jordan,org:B})).status,404);assert.equal((await call('/verifications',{cookie:jordan,org:B,body,key:randomUUID()})).status,404);const v=await done(x.data.id,sam,A);assert.equal(v.status,'COMPLETED');assert.equal(v.attempts,2);assert.equal(v.result.coverage,'ACTIVE');assert.equal((await call('/verifications/'+v.id+'/review',{cookie:sam,org:A,body:{decision:'ACKNOWLEDGED',note:'Synthetic review'}})).status,201);assert.equal((await call('/verifications/'+v.id+'/review',{cookie:sam,org:A,body:{decision:'ACKNOWLEDGED',note:'Again'}})).status,409);assert.equal((await call('/auth/logout',{cookie:sam,body:{}})).status,200);assert.equal((await call('/appointments',{cookie:sam,org:A})).status,401);});


test('invitation acceptance and role revocation apply to existing sessions', async () => {
  const alex=await login('alex');
  const email='synthetic-'+randomUUID()+'@demo.clearcheck.local';
  const password='SyntheticPass!2026';
  const invitation=await call('/invitations',{cookie:alex,org:A,body:{email,role:'STAFF'}});
  assert.equal(invitation.status,201);
  const body={code:invitation.data.code,name:'Synthetic Invitee',password};
  assert.equal((await call('/auth/accept-invitation',{body})).status,201);
  assert.equal((await call('/auth/accept-invitation',{body})).status,400);
  const signedIn=await call('/auth/login',{body:{email,password}});
  assert.equal(signedIn.status,200);
  const cookie=signedIn.cookie;
  const me=await call('/auth/me',{cookie});
  assert.equal(me.status,200);
  assert.equal(me.data.memberships.find(m=>m.id===A).role,'STAFF');
  assert.equal((await call('/appointments',{cookie,org:A})).status,200);
  assert.equal((await call('/team/'+me.data.id+'/role',{cookie:alex,org:A,body:{role:'VIEWER'}})).status,201);
  assert.equal((await call('/verifications',{cookie,org:A,body:{appointmentId:'40000000-0000-4000-8000-000000000001',scenario:'active'},key:randomUUID()})).status,403);
  assert.equal((await call('/team/'+me.data.id+'/role',{cookie:alex,org:A,body:{role:'REMOVE'}})).status,201);
  assert.equal((await call('/appointments',{cookie,org:A})).status,403);
});

// Run last: this intentionally exhausts the shared per-IP password budget.
test('wrong invitation passwords consume the same durable attempt budget as login', async () => {
  const alex=await login('alex');
  const invite=await call('/invitations',{cookie:alex,org:A,body:{email:'jordan@demo.clearcheck.local',role:'VIEWER'}});
  assert.equal(invite.status,201);
  const body={code:invite.data.code,name:'Jordan',password:'IncorrectPassword!2026'};
  let blocked=false;
  let rejected=0;
  for(let i=0;i<31;i++){
    const r=await call('/auth/accept-invitation',{body});
    if(r.status===403){blocked=true;break;}
    assert.equal(r.status,401);
    rejected++;
  }
  assert.ok(rejected>0,'Expected password checks before the limit was reached');
  assert.ok(blocked,'Invitation route must enforce the shared password-attempt limit');
  assert.equal((await call('/auth/login',{body:{email:'jordan@demo.clearcheck.local',password:'DemoAccess!2026'}})).status,403);
  assert.equal((await call('/auth/accept-invitation',{body:{...body,password:'DemoAccess!2026'}})).status,403);
});
