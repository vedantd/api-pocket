import 'reflect-metadata';
import { Db } from './db';
import { MockProvider, StediProvider } from './provider';
import { Worker } from './worker';
async function main(){const mode=process.env.STEDI_MODE??'mock';if(!['mock','stedi-test'].includes(mode))throw new Error('Invalid provider mode');const provider=mode==='stedi-test'?new StediProvider(process.env.STEDI_TEST_API_KEY??''):new MockProvider();const db=new Db(), worker=new Worker(db,provider);let stop=false;for(const sig of ['SIGINT','SIGTERM'] as const)process.on(sig,()=>{stop=true;});console.log(`Worker started (${mode})`);while(!stop){try{if(!await worker.tick())await new Promise(r=>setTimeout(r,400));}catch{console.error('Worker tick failed; lease recovery will handle uncertain jobs');await new Promise(r=>setTimeout(r,1500));}}await db.onModuleDestroy();}
main().catch(()=>{console.error('Worker startup failed');process.exit(1);});
