import { CanActivate, ExecutionContext, Injectable, UnauthorizedException, ForbiddenException, BadRequestException, ConflictException, SetMetadata, createParamDecorator } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { createHash, randomBytes, randomUUID, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { Db } from './db';
const derive=promisify(scrypt);
export type Role='OWNER'|'ADMIN'|'STAFF'|'VIEWER';
export type Actor={userId:string;organizationId:string;role:Role};
export const Roles=(...roles:Role[])=>SetMetadata('roles',roles);
export const CurrentActor=createParamDecorator((_d:unknown,c:ExecutionContext)=>c.switchToHttp().getRequest().actor as Actor);
export const hash=(s:string)=>createHash('sha256').update(s).digest('hex');
const token=()=>randomBytes(32).toString('base64url');
const dummy='clearcheck-demo-local-only:'+ '0'.repeat(128);
async function passwordHash(password:string){const salt=randomBytes(24).toString('hex');return salt+':'+(await derive(password,salt,64) as Buffer).toString('hex');}
async function matches(password:string,stored:string){const [salt,key]=stored.split(':');const actual=await derive(password,salt,64) as Buffer;const expected=Buffer.from(key,'hex');return expected.length===actual.length&&timingSafeEqual(expected,actual);}
export function cookie(req:any):string{const item=String(req.headers.cookie??'').split(';').map((s:string)=>s.trim()).find((s:string)=>s.startsWith('cc_session='));return item?.slice(11)??'';}
export function sessionCookie(value:string,seconds=28800){return `cc_session=${value}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${seconds}${process.env.COOKIE_SECURE==='true'?'; Secure':''}`;}
@Injectable() export class Identity {
 constructor(private readonly db:Db){}
 async register(b:{email:string;name:string;password:string;organizationName:string;npi:string}){const email=b.email.toLowerCase(),uid=randomUUID(),org=randomUUID(),pw=await passwordHash(b.password);return this.db.tx(async c=>{const r=await c.query('INSERT INTO users(id,email,display_name,password_hash) VALUES($1,$2,$3,$4) ON CONFLICT(email) DO NOTHING RETURNING id',[uid,email,b.name,pw]);if(!r.rowCount)throw new ConflictException('Account already exists');await c.query('INSERT INTO organizations VALUES($1,$2,$3)',[org,b.organizationName,b.npi]);await c.query("INSERT INTO memberships VALUES($1,$2,'OWNER')",[org,uid]);return {organizationId:org};});}
 async changeMember(a:Actor,userId:string,role:Role|'REMOVE'){if(a.role!=='OWNER'||role==='OWNER'||a.userId===userId)throw new ForbiddenException();return this.db.tenant(a.organizationId,async c=>{const result=role==='REMOVE'?await c.query("DELETE FROM memberships WHERE organization_id=$1 AND user_id=$2 AND role<>'OWNER' RETURNING user_id",[a.organizationId,userId]):await c.query("UPDATE memberships SET role=$3 WHERE organization_id=$1 AND user_id=$2 AND role<>'OWNER' RETURNING user_id",[a.organizationId,userId,role]);if(!result.rowCount)throw new BadRequestException('Member not found or owner is protected');await c.query('INSERT INTO workspace_events(organization_id,actor_id,event,target_id) VALUES($1,$2,$3,$4)',[a.organizationId,a.userId,role==='REMOVE'?'MEMBER_REMOVED':'MEMBER_ROLE_CHANGED',userId]);return {ok:true};});}

 private async consumePasswordAttempt(ip:string){
  const identity=hash(ip);const limit=await this.db.pool.query(`INSERT INTO login_limits VALUES($1,1,now()) ON CONFLICT(identity_hash) DO UPDATE SET attempts=CASE WHEN login_limits.window_start<now()-interval '15 minutes' THEN 1 ELSE login_limits.attempts+1 END,window_start=CASE WHEN login_limits.window_start<now()-interval '15 minutes' THEN now() ELSE login_limits.window_start END RETURNING attempts`,[identity]);
  if(limit.rows[0].attempts>30)throw new ForbiddenException('Too many authentication attempts; try again later');
 }
 async login(email:string,password:string,ip:string){
  email=email.trim().toLowerCase();await this.consumePasswordAttempt(ip);
  const user=(await this.db.pool.query('SELECT id,password_hash FROM users WHERE email=$1',[email])).rows[0];
  if(!await matches(password,user?.password_hash??dummy)||!user)throw new UnauthorizedException('Invalid credentials');
  const session=token();await this.db.tx(async c=>{await c.query('DELETE FROM sessions WHERE expires_at<now()');await c.query("INSERT INTO sessions VALUES($1,$2,now()+interval '8 hours')",[hash(session),user.id]);});return session;
 }
 async user(req:any){const raw=cookie(req);if(!/^[\w-]{43}$/.test(raw))throw new UnauthorizedException();const u=(await this.db.pool.query('SELECT u.id,u.email,u.display_name FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token_hash=$1 AND s.expires_at>now()',[hash(raw)])).rows[0];if(!u)throw new UnauthorizedException();return u;}
 async me(req:any){const u=await this.user(req);const memberships=(await this.db.pool.query('SELECT o.id,o.name,o.npi,m.role FROM memberships m JOIN organizations o ON o.id=m.organization_id WHERE m.user_id=$1 ORDER BY o.name',[u.id])).rows;return {...u,memberships};}
 async logout(req:any){await this.db.pool.query('DELETE FROM sessions WHERE token_hash=$1',[hash(cookie(req))]);}
 async invite(actor:Actor,email:string,role:Role){if(role==='OWNER'||(actor.role==='ADMIN'&&role==='ADMIN'))throw new ForbiddenException();const raw=token();await this.db.tenant(actor.organizationId,async c=>{const exists=await c.query('SELECT 1 FROM memberships m JOIN users u ON u.id=m.user_id WHERE m.organization_id=$1 AND u.email=$2',[actor.organizationId,email.toLowerCase()]);if(exists.rowCount)throw new ConflictException('Already a member');await c.query("INSERT INTO invitations(token_hash,organization_id,email,role,created_by,expires_at) VALUES($1,$2,$3,$4,$5,now()+interval '24 hours')",[hash(raw),actor.organizationId,email.toLowerCase(),role,actor.userId]);await c.query("INSERT INTO workspace_events(organization_id,actor_id,event) VALUES($1,$2,'MEMBER_INVITED')",[actor.organizationId,actor.userId]);});return {code:raw,expiresInHours:24};}
 async accept(code:string,name:string,password:string,ip:string){await this.consumePasswordAttempt(ip);const pw=await passwordHash(password);await this.db.tx(async c=>{const i=(await c.query('SELECT * FROM invitations WHERE token_hash=$1 AND accepted_at IS NULL AND expires_at>now() FOR UPDATE',[hash(code)])).rows[0];if(!i)throw new BadRequestException('Invalid or expired invitation');const existing=(await c.query('SELECT id,password_hash FROM users WHERE email=$1',[i.email])).rows[0];let uid=existing?.id;if(existing){if(!await matches(password,existing.password_hash))throw new UnauthorizedException('Use your existing account password');}else{uid=randomUUID();await c.query('INSERT INTO users(id,email,display_name,password_hash) VALUES($1,$2,$3,$4)',[uid,i.email,name,pw]);}await c.query('INSERT INTO memberships VALUES($1,$2,$3) ON CONFLICT DO NOTHING',[i.organization_id,uid,i.role]);await c.query('UPDATE invitations SET accepted_at=now() WHERE token_hash=$1',[hash(code)]);});return {accepted:true};}
}
@Injectable() export class TenantGuard implements CanActivate {
 constructor(private readonly identity:Identity,private readonly db:Db,private readonly reflector:Reflector){}
 async canActivate(ctx:ExecutionContext){const req=ctx.switchToHttp().getRequest();const user=await this.identity.user(req);const org=req.headers['x-organization-id'];if(typeof org!=='string'||!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(org))throw new BadRequestException('Organization header required');const member=(await this.db.pool.query('SELECT role FROM memberships WHERE organization_id=$1 AND user_id=$2',[org,user.id])).rows[0];if(!member)throw new ForbiddenException('No clinic membership');const roles=this.reflector.getAllAndOverride<Role[]>('roles',[ctx.getHandler(),ctx.getClass()]);if(roles&&!roles.includes(member.role))throw new ForbiddenException('Insufficient permissions');req.actor={userId:user.id,organizationId:org,role:member.role};return true;}
}
