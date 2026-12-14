import { DatabaseSync } from 'node:sqlite';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

const MAX=1_000_000_000_000;
const text=(v,max,required=false)=>{if(typeof v!=='string'||v.length>max||(required&&!v.trim()))throw Error('متن ارسالی نامعتبر است.');return v.trim()};
const integer=(v,max=MAX,min=0)=>{if(!Number.isSafeInteger(v)||v<min||v>max)throw Error('مبلغ یا تعداد نامعتبر است.');return v};
export function validateInvoice(raw){
 if(!raw||typeof raw!=='object')throw Error('اطلاعات فاکتور نامعتبر است.');
 const d={};
 const limits={customerName:100,customerPhone:24,customerId:20,reference:60,address:170,notes:230,companyName:100,supportPhone:30,companyId:20,registration:20,ceo:60,paymentMethod:30};
 for(const [k,max] of Object.entries(limits))d[k]=text(raw[k],max,['customerName','companyName','supportPhone','paymentMethod'].includes(k));
 if(!Array.isArray(raw.items)||raw.items.length<1||raw.items.length>60)throw Error('تعداد خدمات باید بین ۱ تا ۶۰ باشد.');
 d.items=raw.items.map(i=>({description:text(i.description,120,true),quantity:integer(i.quantity,100000,1),unitPrice:integer(i.unitPrice,1_000_000_000)}));
 d.discount=integer(raw.discount);d.paid=integer(raw.paid);
 if(typeof raw.taxPercent!=='number'||!Number.isFinite(raw.taxPercent)||raw.taxPercent<0||raw.taxPercent>100||Math.abs(raw.taxPercent*100-Math.round(raw.taxPercent*100))>1e-7)throw Error('نرخ مالیات نامعتبر است.');
 d.taxPercent=raw.taxPercent;
 const subtotal=integer(d.items.reduce((s,i)=>s+i.quantity*i.unitPrice,0));
 if(d.discount>subtotal)throw Error('تخفیف از جمع خدمات بیشتر است.');
 // The bounded integer numerator remains inside JavaScript's safe integer range.
 const base=subtotal-d.discount,bps=Math.round(d.taxPercent*100);
 const tax=Number((BigInt(base)*BigInt(bps)+5000n)/10000n);
 const total=integer(base+tax,MAX*2);
 if(d.paid>total)throw Error('مبلغ پرداختی از مبلغ نهایی بیشتر است.');
 return {data:d,totals:{subtotal,tax,total,balance:total-d.paid}};
}
const mapRow=r=>r?({id:r.id,number:r.number,createdAt:r.created_at,createdBy:r.created_by,status:r.status,voidReason:r.void_reason,voidedAt:r.voided_at,data:JSON.parse(r.payload),totals:JSON.parse(r.totals),currency:'TOMAN'}):null;
export function openInvoiceStore(filename){
 mkdirSync(dirname(filename),{recursive:true});
 const db=new DatabaseSync(filename);db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=10000;');
 db.exec(`CREATE TABLE IF NOT EXISTS bn_invoices (
 sequence INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, number TEXT UNIQUE,
 request_key TEXT NOT NULL UNIQUE, request_hash TEXT NOT NULL, created_at TEXT NOT NULL,
 created_by TEXT NOT NULL, customer_name TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'issued' CHECK(status IN ('issued','void')),
 currency TEXT NOT NULL DEFAULT 'TOMAN',payload TEXT NOT NULL,totals TEXT NOT NULL,
 void_reason TEXT, voided_at TEXT);
 CREATE TABLE IF NOT EXISTS bn_invoice_audit(id INTEGER PRIMARY KEY AUTOINCREMENT,invoice_id TEXT NOT NULL,action TEXT NOT NULL,actor TEXT NOT NULL,at TEXT NOT NULL,details TEXT NOT NULL);`);
 return {
  db,
  issue(raw,key,actor){
   if(typeof key!=='string'||!/^[a-zA-Z0-9_-]{20,100}$/.test(key))throw Error('کلید یکتای درخواست نامعتبر است.');
   const {data,totals}=validateInvoice(raw),payload=JSON.stringify(data),hash=createHash('sha256').update(payload).digest('hex');
   db.exec('BEGIN IMMEDIATE');
   try{
    const prior=db.prepare('SELECT * FROM bn_invoices WHERE request_key=?').get(key);
    if(prior){if(prior.request_hash!==hash)throw Error('این درخواست قبلاً با اطلاعات دیگری ثبت شده است؛ فاکتور را از بایگانی باز کنید.');db.exec('COMMIT');return mapRow(prior)}
    const id=randomUUID(),at=new Date().toISOString();
    const result=db.prepare('INSERT INTO bn_invoices(id,request_key,request_hash,created_at,created_by,customer_name,payload,totals) VALUES(?,?,?,?,?,?,?,?)').run(id,key,hash,at,String(actor),data.customerName,payload,JSON.stringify(totals));
    const year=new Intl.DateTimeFormat('en-US-u-ca-persian',{year:'numeric',timeZone:'Asia/Tehran'}).formatToParts(new Date(at)).find(p=>p.type==='year').value;
    const number=`BN-${year}-${String(result.lastInsertRowid).padStart(7,'0')}`;
    db.prepare('UPDATE bn_invoices SET number=? WHERE id=?').run(number,id);
    db.prepare('INSERT INTO bn_invoice_audit(invoice_id,action,actor,at,details) VALUES(?,?,?,?,?)').run(id,'issued',String(actor),at,JSON.stringify({number,total:totals.total,currency:'TOMAN'}));
    const row=db.prepare('SELECT * FROM bn_invoices WHERE id=?').get(id);db.exec('COMMIT');return mapRow(row);
   }catch(e){db.exec('ROLLBACK');throw e}
  },
  get(id){return mapRow(db.prepare('SELECT * FROM bn_invoices WHERE id=?').get(id))},
  list(q='',limit=100,offset=0){return db.prepare('SELECT id,number,created_at,customer_name,status,totals FROM bn_invoices WHERE instr(number,?)>0 OR instr(customer_name,?)>0 ORDER BY sequence DESC LIMIT ? OFFSET ?').all(q,q,limit,offset).map(r=>({id:r.id,number:r.number,createdAt:r.created_at,customerName:r.customer_name,status:r.status,total:JSON.parse(r.totals).total}))},
  void(id,reason,actor){
   reason=text(reason,300,true);if(reason.length<5)throw Error('دلیل ابطال حداقل ۵ حرف است.');
   db.exec('BEGIN IMMEDIATE');try{const old=this.get(id);if(!old)throw Error('فاکتور پیدا نشد.');if(old.status==='void'){db.exec('COMMIT');return old}
    const at=new Date().toISOString();db.prepare("UPDATE bn_invoices SET status='void',void_reason=?,voided_at=? WHERE id=?").run(reason,at,id);
    db.prepare('INSERT INTO bn_invoice_audit(invoice_id,action,actor,at,details) VALUES(?,?,?,?,?)').run(id,'void',String(actor),at,JSON.stringify({reason}));const row=this.get(id);db.exec('COMMIT');return row;
   }catch(e){db.exec('ROLLBACK');throw e}
  },
  close(){db.close()}
 };
}
const csvCell=v=>'"'+String(v??'').replace(/^[\s]*[=+@-]/,"'$&").replace(/"/g,'""')+'"';
export function registerInvoiceRoutes(app,{databaseFile,requireFinance,allowedOrigin}){
 if(typeof requireFinance!=='function'||!allowedOrigin||!databaseFile)throw Error('databaseFile, requireFinance and allowedOrigin are required.');
 const origin=new URL(allowedOrigin).origin,store=openInvoiceStore(databaseFile),prefix='/api/admin/invoices';
 app.use(prefix,requireFinance,(req,res,next)=>{
  res.set('Cache-Control','no-store');
  if(!req.user?.id)return res.status(403).json({error:'هویت حسابدار مشخص نیست.'});
  if(!['GET','HEAD'].includes(req.method)&&((req.get('Origin')&&req.get('Origin')!==origin)||req.get('Sec-Fetch-Site')==='cross-site'))return res.status(403).json({error:'مبدأ درخواست معتبر نیست.'});
  next();
 });
 app.get(prefix+'/export.csv',(_req,res)=>{
  const rows=store.db.prepare('SELECT * FROM bn_invoices ORDER BY sequence').all();
  const lines=[['شماره فاکتور','تاریخ میلادی','خریدار','تماس','واحد پول','جمع خدمات','تخفیف','مالیات','مبلغ نهایی','پرداخت‌شده','مانده','وضعیت','مرجع پرداخت','کاربر صادرکننده','دلیل ابطال','تاریخ ابطال']];
  for(const r of rows){const d=JSON.parse(r.payload),t=JSON.parse(r.totals);lines.push([r.number,r.created_at,d.customerName,d.customerPhone,'تومان',t.subtotal,d.discount,t.tax,t.total,d.paid,t.balance,r.status==='void'?'باطل‌شده':'صادرشده',d.reference,r.created_by,r.void_reason,r.voided_at])}
  res.set('Content-Disposition','attachment; filename="BioNOVA-Invoices.csv"').type('text/csv; charset=utf-8').send('\uFEFF'+lines.map(row=>row.map(csvCell).join(',')).join('\r\n'));
 });
 app.get(prefix,(req,res)=>{const q=String(req.query.q||'').slice(0,100),limit=Math.min(100,Math.max(1,parseInt(req.query.limit)||100)),offset=Math.max(0,parseInt(req.query.offset)||0);res.json(store.list(q,limit,offset))});
 app.get(prefix+'/:id',(req,res)=>{const row=store.get(req.params.id);if(!row)return res.status(404).json({error:'فاکتور پیدا نشد.'});res.json(row)});
 app.post(prefix,(req,res)=>{try{res.status(201).json(store.issue(req.body,req.get('Idempotency-Key'),req.user.id))}catch(e){res.status(400).json({error:e.message.includes('SQLITE')?'ثبت فاکتور انجام نشد. دوباره تلاش کنید.':e.message})}});
 app.post(prefix+'/:id/void',(req,res)=>{try{res.json(store.void(req.params.id,req.body?.reason,req.user.id))}catch(e){res.status(400).json({error:e.message})}});
 return store;
}
