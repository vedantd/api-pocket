import 'reflect-metadata';
import { Body, Controller, Get, Header, Headers, HttpCode, Module, Param, ParseUUIDPipe, Post, Req, Res, UseGuards, ValidationPipe } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { ApiCookieAuth, ApiHeader, ApiProperty, ApiTags, DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { IsIn, IsUUID, IsEmail, IsString, Length, IsDateString, Matches } from 'class-validator';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Db } from './db';
import { Identity, TenantGuard, Roles, CurrentActor, Actor, Role, sessionCookie } from './auth';
import { Eligibility } from './eligibility';
import { Workspace } from './workspace';
import { Scenario } from './provider';
const scenarios=['active','inactive','rejected','temporary','timeout'];
class CreateVerification { @ApiProperty({format:'uuid'}) @IsUUID() appointmentId!:string; @ApiProperty({enum:scenarios}) @IsIn(scenarios) scenario!:Scenario; }
class Login { @ApiProperty() @IsEmail() @Length(3,254) email!:string; @ApiProperty() @IsString() @Length(1,128) password!:string; }
class Invitation { @ApiProperty() @IsEmail() @Length(3,254) email!:string; @ApiProperty({enum:['ADMIN','STAFF','VIEWER']}) @IsIn(['ADMIN','STAFF','VIEWER']) role!:Role; }
class Accept { @ApiProperty() @Matches(/^[\w-]{43}$/) code!:string; @ApiProperty() @IsString() @Length(2,100) name!:string; @ApiProperty() @IsString() @Length(12,128) password!:string; }
class Patient { @ApiProperty() @IsString() @Length(1,100) firstName!:string; @ApiProperty() @IsString() @Length(1,100) lastName!:string; @ApiProperty() @IsDateString({strict:true}) @Matches(/^\d{4}-\d{2}-\d{2}$/) dob!:string; @ApiProperty() @Matches(/^[A-Za-z0-9-]{1,30}$/) payerId!:string; @ApiProperty() @Matches(/^[A-Za-z0-9-]{1,60}$/) memberId!:string; }
class Appointment { @ApiProperty() @IsUUID() patientId!:string; @ApiProperty() @IsUUID() policyId!:string; @ApiProperty() @IsDateString({strict:true}) @Matches(/T.*(?:Z|[+-]\d{2}:\d{2})$/) startsAt!:string; }
class Register { @ApiProperty() @IsEmail() @Length(3,254) email!:string; @ApiProperty() @IsString() @Length(2,100) name!:string; @ApiProperty() @IsString() @Length(12,128) password!:string; @ApiProperty() @IsString() @Length(2,100) organizationName!:string; @ApiProperty() @Matches(/^\d{10}$/) npi!:string; }
class MemberChange { @ApiProperty({enum:['ADMIN','STAFF','VIEWER','REMOVE']}) @IsIn(['ADMIN','STAFF','VIEWER','REMOVE']) role!:Role|'REMOVE'; }
class Review { @ApiProperty({enum:['ACKNOWLEDGED','FOLLOW_UP_REQUIRED']}) @IsIn(['ACKNOWLEDGED','FOLLOW_UP_REQUIRED']) decision!:string; @ApiProperty() @IsString() @Length(1,500) note!:string; }
@ApiTags('Identity') @Controller('api/v1/auth') class IdentityController {
 constructor(private readonly identity:Identity){}
 @Post('register') register(@Body() b:Register){return this.identity.register(b);}
 @Post('login') @HttpCode(200) async login(@Body() b:Login,@Req() req:any,@Res({passthrough:true}) res:any){const t=await this.identity.login(b.email,b.password,req.ip??'local');res.setHeader('Set-Cookie',sessionCookie(t));return {ok:true};}
 @Get('me') me(@Req() req:any){return this.identity.me(req);}
 @Post('logout') @HttpCode(200) async logout(@Req() req:any,@Res({passthrough:true}) res:any){await this.identity.logout(req);res.setHeader('Set-Cookie',sessionCookie('',0));return {ok:true};}
 @Post('accept-invitation') accept(@Body() b:Accept,@Req() req:any){return this.identity.accept(b.code,b.name,b.password,req.ip??'local');}
}
@ApiTags('Clinic workspace') @ApiCookieAuth('cc_session') @ApiHeader({name:'X-Organization-Id',required:true}) @UseGuards(TenantGuard) @Controller('api/v1')
class ClinicController {
 constructor(private readonly service:Eligibility,private readonly workspace:Workspace,private readonly identity:Identity){}
 @Get('appointments') appointments(@CurrentActor() a:Actor){return this.workspace.queue(a);}
 @Post('appointments') @Roles('OWNER','ADMIN','STAFF') schedule(@CurrentActor() a:Actor,@Body() b:Appointment){return this.workspace.schedule(a,b);}
 @Get('patients') patients(@CurrentActor() a:Actor){return this.workspace.patients(a);}
 @Post('patients') @Roles('OWNER','ADMIN','STAFF') patient(@CurrentActor() a:Actor,@Body() b:Patient){return this.workspace.createPatient(a,b);}
 @Get('team') @Roles('OWNER','ADMIN') team(@CurrentActor() a:Actor){return this.workspace.team(a);}
 @Post('invitations') @Roles('OWNER','ADMIN') invite(@CurrentActor() a:Actor,@Body() b:Invitation){return this.identity.invite(a,b.email,b.role);}
 @Post('team/:id/role') @Roles('OWNER') member(@CurrentActor() a:Actor,@Param('id',ParseUUIDPipe) id:string,@Body() b:MemberChange){return this.identity.changeMember(a,id,b.role);}
 @Get('activity') @Roles('OWNER','ADMIN') activity(@CurrentActor() a:Actor){return this.workspace.activity(a);}
 @Post('verifications') @Roles('OWNER','ADMIN','STAFF') @HttpCode(202) @ApiHeader({name:'Idempotency-Key',required:true}) create(@CurrentActor() a:Actor,@Body() b:CreateVerification,@Headers('idempotency-key') key:string){return this.service.create(a.organizationId,b.appointmentId,b.scenario,key,a.userId);}
 @Post('verifications/:id/review') @Roles('OWNER','ADMIN','STAFF') review(@CurrentActor() a:Actor,@Param('id',ParseUUIDPipe) id:string,@Body() b:Review){return this.service.review(a.organizationId,id,a.userId,b.decision,b.note);}
 @Get('verifications/:id') get(@CurrentActor() a:Actor,@Param('id',ParseUUIDPipe) id:string){return this.service.get(a.organizationId,id);}
 @Get('appointments/:id/verifications') history(@CurrentActor() a:Actor,@Param('id',ParseUUIDPipe) id:string){return this.service.history(a.organizationId,id);}
}
@Controller() class RootController {
 constructor(private readonly db:Db){}
 @Get() @Header('Content-Type','text/html; charset=utf-8') home(){return readFileSync(join(process.cwd(),'public','index.html'),'utf8');}
 @Get('health/live') live(){return {ok:true};}
 @Get('health/ready') async ready(){await this.db.pool.query('SELECT 1 FROM verifications LIMIT 1');return {ok:true};}
 @Get('config') config(){return {mode:process.env.STEDI_MODE??'mock'};}
}
@Module({controllers:[RootController,IdentityController,ClinicController],providers:[Db,Identity,TenantGuard,Eligibility,Workspace]}) class AppModule{}
async function main(){const app=await NestFactory.create(AppModule);app.enableShutdownHooks();app.useGlobalPipes(new ValidationPipe({whitelist:true,forbidNonWhitelisted:true,transform:true}));app.use((req:any,res:any,next:()=>void)=>{res.setHeader('Cache-Control','no-store');res.setHeader('X-Content-Type-Options','nosniff');res.setHeader('X-Frame-Options','DENY');res.setHeader('Referrer-Policy','no-referrer');if(req.path.startsWith('/api/')&&!['GET','HEAD','OPTIONS'].includes(req.method)&&req.headers['x-clearcheck-client']!=='1'){res.status(403).json({message:'Required anti-CSRF header missing'});return;}next();});const doc=SwaggerModule.createDocument(app,new DocumentBuilder().setTitle('ClearCheck Eligibility').setDescription('Synthetic-data local demo. On writes send X-ClearCheck-Client: 1; log in first to obtain a session cookie.').setVersion('1.0').addCookieAuth('cc_session',{type:'apiKey',in:'cookie'},'cc_session').build());SwaggerModule.setup('docs',app,doc);await app.listen(Number(process.env.PORT??3000),'0.0.0.0');}
main().catch(()=>{console.error('API startup failed');process.exit(1);});
