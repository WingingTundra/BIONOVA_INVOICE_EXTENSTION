import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {openInvoiceStore,validateInvoice,registerInvoiceRoutes} from '../invoice-module.mjs';
const sample=()=>({customerName:'مشتری آزمایشی',customerPhone:'',customerId:'',reference:'',address:'',notes:'',companyName:'آینده سازان زیست پژوه',supportPhone:'02100000000',companyId:'',registration:'',ceo:'',paymentMethod:'واریز بانکی',items:[{description:'کارگاه آموزشی',quantity:2,unitPrice:500000}],discount:100000,taxPercent:10,paid:500000});
test('discount before tax and exact rounding',()=>{assert.deepEqual(validateInvoice(sample()).totals,{subtotal:1000000,tax:90000,total:990000,balance:490000});const d=sample();d.items[0].unitPrice=13;d.items[0].quantity=1;d.discount=0;d.paid=0;d.taxPercent=50;assert.equal(validateInvoice(d).totals.tax,7)});
test('reject malformed or excessive accounting values',()=>{for(const modify of [d=>d.items[0].quantity=-1,d=>d.paid=1e10,d=>d.discount=2e6,d=>d.taxPercent=NaN,d=>d.items[0].quantity=1.5,d=>d.items[0].unitPrice=Infinity,d=>d.supportPhone='',d=>d.items[0].description='']){const d=sample();modify(d);assert.throws(()=>validateInvoice(d))}});
test('persistence, unique numbers, idempotency, immutable cancellation and audit trail',()=>{const dir=mkdtempSync(join(tmpdir(),'bn-invoice-'));const path=join(dir,'invoices.sqlite');let s=openInvoiceStore(path);try{const first=s.issue(sample(),'request_key_for_invoice_0001','admin-1');assert.match(first.number,/^BN-\d{4}-0000001$/);assert.equal(s.issue(sample(),'request_key_for_invoice_0001','admin-1').id,first.id);const changed=sample();changed.customerName='تغییر';assert.throws(()=>s.issue(changed,'request_key_for_invoice_0001','admin-1'));const second=s.issue(sample(),'request_key_for_invoice_0002','admin-1');assert.notEqual(first.number,second.number);s.close();s=openInvoiceStore(path);assert.equal(s.get(first.id).number,first.number);assert.equal(s.list('مشتری').length,2);const cancelled=s.void(first.id,'اشتباه در ثبت مبلغ','admin-2');assert.equal(cancelled.status,'void');assert.deepEqual(cancelled.data,first.data);assert.equal(s.db.prepare('SELECT count(*) n FROM bn_invoice_audit').get().n,3);assert.equal(s.list('',1,1).length,1)}finally{s.close();rmSync(dir,{recursive:true,force:true})}});
test('route installation fails closed without financial authorization',()=>{assert.throws(()=>registerInvoiceRoutes({},{}))});
test('parallel workers obtain unique invoice numbers from one SQLite file',async()=>{
 const {Worker}=await import('node:worker_threads');const dir=mkdtempSync(join(tmpdir(),'bn-concurrent-'));const path=join(dir,'invoices.sqlite');const setup=openInvoiceStore(path);setup.close();
 const source=`const {parentPort,workerData}=require('node:worker_threads');(async()=>{const {openInvoiceStore}=await import(workerData.module);const s=openInvoiceStore(workerData.path);const row=s.issue(workerData.data,workerData.key,'parallel-admin');s.close();parentPort.postMessage(row.number)})().catch(e=>{throw e})`;
 try{const numbers=await Promise.all(Array.from({length:8},(_,i)=>new Promise((resolve,reject)=>{const w=new Worker(source,{eval:true,workerData:{module:new URL('../invoice-module.mjs',import.meta.url).href,path,data:sample(),key:'parallel_request_number_'+i}});w.once('message',resolve);w.once('error',reject);w.once('exit',code=>{if(code)reject(Error('worker failed'))})})));assert.equal(new Set(numbers).size,8)}finally{rmSync(dir,{recursive:true,force:true})}
});
test('financial routes reject foreign origins and export safe accounting CSV',()=>{
 const dir=mkdtempSync(join(tmpdir(),'bn-routes-'));const routes=new Map(),middlewares=[];
 const app={use:(path,...handlers)=>middlewares.push(...handlers),get:(path,handler)=>routes.set('GET '+path,handler),post:(path,handler)=>routes.set('POST '+path,handler)};
 const store=registerInvoiceRoutes(app,{databaseFile:join(dir,'db.sqlite'),requireFinance:(_q,_s,next)=>next(),allowedOrigin:'https://bionovaac.ir'});
 const res=()=>({code:200,headers:{},set(k,v){this.headers[k]=v;return this},status(c){this.code=c;return this},json(d){this.body=d;return this},type(t){this.contentType=t;return this},send(v){this.body=v;return this}});
 try{
 const guard=middlewares[1];let next=false;const blocked=res();guard({method:'POST',user:{id:'a'},get:key=>key==='Origin'?'https://evil.example':null},blocked,()=>next=true);assert.equal(blocked.code,403);assert.equal(next,false);
 const anonymous=res();guard({method:'GET',get:()=>null},anonymous,()=>{});assert.equal(anonymous.code,403);
 const d=sample();d.customerName='=SUM(1,2)';d.reference='+danger';const issued=store.issue(d,'csv_export_request_key_001','admin');const output=res();routes.get('GET /api/admin/invoices/export.csv')({},output);assert.ok(output.body.startsWith('\uFEFF'));assert.ok(output.body.includes("'=SUM(1,2)"));assert.ok(output.body.includes("'+danger"));assert.ok(output.body.includes(issued.number));
 assert.ok(output.headers['Content-Disposition'].includes('.csv'));
 }finally{store.close();rmSync(dir,{recursive:true,force:true})}
});
