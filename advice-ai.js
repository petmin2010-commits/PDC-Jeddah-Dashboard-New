const crypto=require('crypto');
const openAi=require('./openai-connection');

const HISTORY_SHEET='🔒 سجل الإفادات التاريخي';
const HEADERS=[
 'معرف الحدث','تاريخ ووقت الرصد','المصدر','صف المصدر','رقم أمر العمل','المهندس المسؤول','المقاول','مرحلة التنفيذ',
 'الإفادة الحالية','تاريخ آخر تعديل للإفادة','الإفادة بعد التنظيف','الإفادة السابقة','تاريخ التعديل السابق',
 'نسبة التشابه','تصنيف وكيل الذكاء الاصطناعي','درجة جودة الإفادة','سبب التصنيف','المعلومات الجديدة',
 'هل التحديث جوهري','آخر متابعة جوهرية','نموذج الذكاء الاصطناعي','وقت التحليل','بصمة الإفادة السابقة','بصمة الإفادة الحالية'
];

const clean=v=>String(v==null?'':v).replace(/\s+/g,' ').trim();
const norm=v=>clean(v).normalize('NFKC')
 .replace(/[\u064B-\u065F\u0670]/g,'').replace(/[أإآ]/g,'ا').replace(/ى/g,'ي').replace(/ة/g,'ه')
 .replace(/[\s\-_/\\|.,،؛;:!?؟"'()\[\]{}]+/g,'').toLowerCase();
const hash=v=>crypto.createHash('sha1').update(String(v||'')).digest('hex').slice(0,16);
const keyOf=(source,wo,row)=>clean(source)+'|'+clean(wo)+'|'+String(row||'');
const isClosingStage=v=>clean(v)==='مرحلة الإغلاق';
const qSheet=name=>"'"+String(name).replace(/'/g,"''")+"'";
const nowKsa=()=>new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Riyadh',year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',second:'2-digit',hour12:false}).format(new Date());
function similarity(a,b){
 const A=new Set(clean(a).toLowerCase().split(/\s+/).filter(Boolean));
 const B=new Set(clean(b).toLowerCase().split(/\s+/).filter(Boolean));
 if(!A.size&&!B.size)return 1;
 let inter=0;for(const x of A)if(B.has(x))inter++;
 return inter/Math.max(1,new Set([...A,...B]).size);
}
const latinDigits=v=>String(v||'').replace(/[٠-٩]/g,d=>'٠١٢٣٤٥٦٧٨٩'.indexOf(d)).replace(/[۰-۹]/g,d=>'۰۱۲۳۴۵۶۷۸۹'.indexOf(d));
function ksaDateNumber(date=new Date()){
 const parts=Object.fromEntries(new Intl.DateTimeFormat('en-US',{timeZone:'Asia/Riyadh',year:'numeric',month:'2-digit',day:'2-digit'}).formatToParts(date).filter(p=>p.type!=='literal').map(p=>[p.type,p.value]));
 return Number(parts.year)*10000+Number(parts.month)*100+Number(parts.day);
}
function waitDateInfo(advice){
 const raw=latinDigits(clean(advice));if(!raw)return null;
 const txt=raw.normalize('NFKC').replace(/[أإآ]/g,'ا').replace(/ى/g,'ي').replace(/ة/g,'ه');
 if(!/(متوقف|معلق|مؤجل|انتظار|بانتظار|لحين|حتى|الي حين|موعد|فصل التيار|فصل الكهرباء)/i.test(txt))return null;
 const found=[];
 const add=(y,m,d,label)=>{y=Number(y);m=Number(m);d=Number(d);if(y<100)y+=2000;if(y<2000||y>2100||m<1||m>12||d<1||d>31)return;found.push({n:y*10000+m*100+d,label:String(d).padStart(2,'0')+'/'+String(m).padStart(2,'0')+'/'+y})};
 for(const m of raw.matchAll(/\b(\d{1,2})[\/\-.](\d{1,2})[\/\-.](\d{2,4})\b/g))add(m[3],m[2],m[1],m[0]);
 for(const m of raw.matchAll(/\b(20\d{2})[\/\-.](\d{1,2})[\/\-.](\d{1,2})\b/g))add(m[1],m[2],m[3],m[0]);
 if(!found.length)return null;
 found.sort((a,b)=>b.n-a.n);const latest=found[0],today=ksaDateNumber();
 return {...latest,isFuture:latest.n>today,isToday:latest.n===today,isPast:latest.n<today};
}
function futureWaitAnalysis(item,info=waitDateInfo(item?.advice)){
 if(!info||info.isPast)return null;
 return {enabled:true,classification:'مقبولة - انتظار موعد مستقبلي',score:100,reason:'الإفادة توضح توقف/انتظار حتى موعد مستقبلي ('+info.label+')؛ تكرارها قبل حلول الموعد لا يعد إفادة وهمية أو تعديلًا شكليًا.',newInformation:['موعد المتابعة المستقبلي: '+info.label],substantive:true,model:'future-date-rule'};
}
function effectiveCurrentAdviceState(h){
 const info=waitDateInfo(h?.advice);
 if(info&&!info.isPast)return {...h,classification:'مقبولة - انتظار موعد مستقبلي',score:100,reason:'الإفادة توضح توقف/انتظار حتى موعد محدد ('+info.label+') لم يمر بعد؛ لا تُعاقب بسبب التطابق حتى نهاية الموعد.',substantive:true,lastSubstantiveAt:h.adviceTimestamp||h.capturedAt||h.lastSubstantiveAt,model:h.model||'future-date-rule'};
 if(info&&!info.isFuture&&h?.classification==='مقبولة - انتظار موعد مستقبلي')return {...h,classification:'ضعيف',score:20,reason:'انتهى الموعد المستقبلي المذكور في الإفادة ('+info.label+') ولم تُسجل إفادة أحدث؛ يلزم تحديث المتابعة.',substantive:false};
 return h;
}

async function ensureHistorySheet({sheets,spreadsheetId}){
 const meta=await sheets.spreadsheets.get({spreadsheetId,fields:'sheets.properties(sheetId,title,gridProperties(rowCount))'});
 let sheet=(meta.data.sheets||[]).find(s=>s.properties?.title===HISTORY_SHEET);
 if(!sheet){
  const add=await sheets.spreadsheets.batchUpdate({spreadsheetId,requestBody:{requests:[{addSheet:{properties:{title:HISTORY_SHEET,gridProperties:{rowCount:10000,columnCount:24,frozenRowCount:1},rightToLeft:true}}}]}});
  sheet={properties:add.data.replies?.[0]?.addSheet?.properties};
 }
 const range=`${qSheet(HISTORY_SHEET)}!A1:X1`;
 const current=(await sheets.spreadsheets.values.get({spreadsheetId,range})).data.values?.[0]||[];
 if(HEADERS.some((h,i)=>current[i]!==h)){
  await sheets.spreadsheets.values.update({spreadsheetId,range,valueInputOption:'RAW',requestBody:{values:[HEADERS]}});
 }
 return sheet.properties;
}
function findHeader(row,names){
 const normHeader=v=>clean(v).normalize('NFKC').replace(/[أإآ]/g,'ا').replace(/ى/g,'ي').replace(/ة/g,'ه').toLowerCase();
 const wanted=names.map(normHeader);
 for(let i=0;i<row.length;i++){const x=normHeader(row[i]);if(wanted.includes(x))return i;}
 return -1;
}

async function readAdviceSource({sheets,spreadsheetId,sheetName,source}){
 const range=`${qSheet(sheetName)}!A:AE`;
 const values=(await sheets.spreadsheets.values.get({spreadsheetId,range,valueRenderOption:'FORMATTED_VALUE'})).data.values||[];
 if(!values.length)return [];
 const h=values[0]||[];
 const woI=findHeader(h,['رقم امر العمل','أمر العمل','امر العمل']);
 const engI=findHeader(h,['المهندس المسئول','المهندس المسؤول']);
 const conI=findHeader(h,['المقاول']);
 const stageI=findHeader(h,['مرحلة التنفيذ']);
 const out=[];
 for(let i=1;i<values.length;i++){
  const r=values[i]||[],workOrder=clean(r[woI]);
  if(!workOrder)continue;
  out.push({source,row:i+1,workOrder,engineer:clean(r[engI]),contractor:clean(r[conI]),stage:clean(r[stageI]),advice:clean(r[28]),adviceTimestamp:clean(r[29]),sheetName});
 }
 return out;
}
function extractResponseText(data){
 if(data&&typeof data.output_text==='string')return data.output_text;
 for(const item of data?.output||[])for(const c of item?.content||[])if(c?.type==='output_text'&&c.text)return c.text;
 return '';
}

let aiUnavailableUntil=0;
const aiReady=()=>openAi.status().active&&Date.now()>=aiUnavailableUntil;
async function analyzeWithAI(change){
 if(Date.now()<aiUnavailableUntil)throw new Error('OPENAI_HTTP_404');
 let apiKey=openAi.getApiKey();
 const model=process.env.ADVICE_AI_MODEL||'gpt-5-mini';
 if(!apiKey)return {enabled:false,classification:'بانتظار وكيل الذكاء الاصطناعي',score:null,reason:openAi.reason()||'لم يتم تفعيل مفتاح OpenAI API بعد.',newInformation:[],substantive:null,model:''};
 const system='أنت وكيل رقابة جودة إفادات أوامر العمل في مشروع هندسي. حلل قيمة المتابعة لا أسلوب الكتابة. لا تعتبر إضافة مسافة أو شرطة أو / أو إعادة صياغة بلا معلومة جديدة متابعة حقيقية. التحديث الجوهري يجب أن يضيف واقعة أو إجراء أو نتيجة أو عائق أو موعد أو خطوة تالية أو تغير حالة يمكن التحقق منه. إذا كانت الإفادة تنص على توقف أو انتظار حتى تاريخ مستقبلي لم يحن بعد، فلا تعتبر تكرارها بلا معلومة جديدة مشكلة قبل حلول ذلك التاريخ. لا تعاقب الاختصار: إفادة قصيرة قد تكون عالية القيمة. أعد JSON فقط.';
 const user={
  task:'قارن الإفادة السابقة بالجديدة وصنف التحديث.',
  source:change.source,work_order:change.workOrder,engineer:change.engineer,contractor:change.contractor,stage:change.stage,
  previous_advice:change.previousAdvice||'',previous_timestamp:change.previousTimestamp||'',
  current_advice:change.advice||'',current_timestamp:change.adviceTimestamp||'',
  normalized_equivalent:norm(change.previousAdvice||'')===norm(change.advice||''),word_similarity:Math.round(similarity(change.previousAdvice||'',change.advice||'')*1000)/10,
  output:{classification:'جوهري|ضعيف|شكلي|مشتبه بلا معلومة جديدة',score:'0-100',substantive:'boolean',reason:'سبب عربي موجز',new_information:'array of strings'}
 };
 const requestBody=JSON.stringify({model,input:[{role:'system',content:[{type:'input_text',text:system}]},{role:'user',content:[{type:'input_text',text:JSON.stringify(user)}]}],reasoning:{effort:'low'},max_output_tokens:500});
 const request=key=>fetch('https://api.openai.com/v1/responses',{method:'POST',headers:{'Authorization':'Bearer '+key,'Content-Type':'application/json'},body:requestBody});
 let resp=await request(apiKey);
 if(resp.status===401){
  openAi.recordHttpError(401,apiKey);
  const backupKey=openAi.getApiKey();
  if(backupKey&&backupKey!==apiKey){apiKey=backupKey;resp=await request(apiKey);}
 }
 if(!resp.ok){if(resp.status===404)aiUnavailableUntil=Date.now()+5*60*1000;openAi.recordHttpError(resp.status,apiKey);throw new Error('OPENAI_HTTP_'+resp.status);}
 const data=await resp.json(),raw=extractResponseText(data).trim();
 const parsed=JSON.parse(raw.replace(/^```json\s*/i,'').replace(/```$/,'').trim());
 return {enabled:true,classification:clean(parsed.classification)||'ضعيف',score:Number.isFinite(Number(parsed.score))?Math.max(0,Math.min(100,Number(parsed.score))):null,reason:clean(parsed.reason),newInformation:Array.isArray(parsed.new_information)?parsed.new_information.map(clean).filter(Boolean).slice(0,8):[],substantive:parsed.substantive===true,model};
}
function historyObj(r,rowNumber){
 return {
  rowNumber,eventId:clean(r[0]),capturedAt:clean(r[1]),source:clean(r[2]),sourceRow:Number(r[3]||0),workOrder:clean(r[4]),engineer:clean(r[5]),contractor:clean(r[6]),stage:clean(r[7]),
  advice:clean(r[8]),adviceTimestamp:clean(r[9]),adviceNormalized:clean(r[10]),previousAdvice:clean(r[11]),previousTimestamp:clean(r[12]),similarity:Number(r[13]||0),
  classification:clean(r[14]),score:r[15]===''||r[15]==null?null:Number(r[15]),reason:clean(r[16]),newInformation:clean(r[17]),substantive:String(r[18]).toUpperCase()==='TRUE',
  lastSubstantiveAt:clean(r[19]),model:clean(r[20]),analyzedAt:clean(r[21]),previousHash:clean(r[22]),currentHash:clean(r[23])
 };
}

const HISTORY_WINDOW=1000;
const HISTORY_SCAN_BLOCK=10000;
async function readHistory({sheets,spreadsheetId,properties}){
 const props=properties||await ensureHistorySheet({sheets,spreadsheetId});
 const gridRows=Number(props?.gridProperties?.rowCount||0);
 if(!Number.isInteger(gridRows)||gridRows<1)throw Error('تعذر تحديد حجم سجل الإفادات');
 const found=[];
 let lastDataRow=1;
 for(let end=gridRows;end>=2&&found.length<HISTORY_WINDOW;){
  const start=Math.max(2,end-HISTORY_SCAN_BLOCK+1);
  const values=(await sheets.spreadsheets.values.get({spreadsheetId,range:`${qSheet(HISTORY_SHEET)}!A${start}:E${end}`,valueRenderOption:'UNFORMATTED_VALUE'})).data.values||[];
  for(let i=values.length-1;i>=0;i--){
   const row=values[i]||[],physical=start+i;
   if(row.some(v=>clean(v))&&lastDataRow===1)lastDataRow=physical;
   if(clean(row[0])&&clean(row[4])&&found.length<HISTORY_WINDOW)found.push(physical);
  }
  end=start-1;
 }
 found.reverse();
 // Read actual populated records only; group adjacent rows into bounded requests.
 const groups=[];
 for(const row of found){const g=groups[groups.length-1];if(g&&row===g.end+1)g.end=row;else groups.push({start:row,end:row});}
 const history=[];
 for(let i=0;i<groups.length;i+=50){
  const batch=groups.slice(i,i+50);
  const ranges=batch.map(g=>`${qSheet(HISTORY_SHEET)}!A${g.start}:X${g.end}`);
  const response=await sheets.spreadsheets.values.batchGet({spreadsheetId,ranges,valueRenderOption:'UNFORMATTED_VALUE'});
  const lists=response.data.valueRanges||[];
  if(lists.length!==batch.length)throw Error('تعذر استكمال قراءة آخر سجلات الإفادات');
  lists.forEach((entry,j)=>(entry.values||[]).forEach((row,k)=>{
   if(clean(row[0])&&clean(row[4]))history.push(historyObj(row,batch[j].start+k));
  }));
 }
 if(history.length!==found.length)throw Error('تغير سجل الإفادات أثناء القراءة؛ أعد المحاولة');
 Object.defineProperties(history,{lastDataRow:{value:lastDataRow},gridRows:{value:gridRows}});
 return history;
}
// References from live sources prevent treating orders outside the rolling history window
// as new records. They are process-local and are never written as artificial history.
const observedByWorkbook=new Map();

function makeEventId(change,capturedAt){
 return hash([change.source,change.workOrder,change.row,change.adviceTimestamp,change.advice,capturedAt].join('|'));
}
function baselineAnalysis(item){
 const hasTrace=!!clean(item.advice)&&!!clean(item.adviceTimestamp);
 return {enabled:false,classification:'خط أساس',score:null,reason:'أول نسخة محفوظة؛ لا توجد نسخة سابقة للحكم على جوهر التغيير.',newInformation:[],substantive:hasTrace,model:''};
}

function cosmeticAnalysis(item,prev){
 return {enabled:true,classification:'شكلي',score:0,reason:'لم يتغير مضمون الإفادة بعد تجاهل المسافات والشرطات وعلامات الترقيم.',newInformation:[],substantive:false,model:'rule-prefilter'};
}

function eventRow(item,prev,analysis,capturedAt){
 const n=norm(item.advice),prevN=norm(prev?.advice||'');
 const lastSubstantive=analysis.substantive===true?(item.adviceTimestamp||capturedAt):(prev?.lastSubstantiveAt||prev?.adviceTimestamp||'');
 return [
  makeEventId(item,capturedAt),capturedAt,item.source,item.row,item.workOrder,item.engineer,item.contractor,item.stage,
  item.advice,item.adviceTimestamp,n,prev?.advice||'',prev?.adviceTimestamp||'',Math.round(similarity(prev?.advice||'',item.advice)*1000)/10,
  analysis.classification,analysis.score==null?'':analysis.score,analysis.reason,JSON.stringify(analysis.newInformation||[]),
  analysis.substantive===true?'TRUE':analysis.substantive===false?'FALSE':'',lastSubstantive,analysis.model||'',analysis.classification==='خط أساس'?'':capturedAt,
  prev?hash(prev.adviceNormalized||norm(prev.advice)):'',hash(n)
 ];
}
let syncPromise=null;
async function syncAdviceHistory(opts){
 if(syncPromise)return syncPromise;
 syncPromise=(async()=>{
  const {sheets,spreadsheetId,projectsSheet,connectionsSheet}=opts;
  const properties=await ensureHistorySheet({sheets,spreadsheetId});
  const history=await readHistory({sheets,spreadsheetId,properties});
  const priorObserved=observedByWorkbook.get(spreadsheetId)||new Map();
  const latest=new Map(priorObserved);
  for(const h of history){const key=keyOf(h.source,h.workOrder,h.sourceRow),old=latest.get(key);if(!old||!old.rowNumber||h.rowNumber>=old.rowNumber)latest.set(key,h);}
  const currentAll=[
   ...await readAdviceSource({sheets,spreadsheetId,sheetName:projectsSheet,source:'المشاريع'}),
   ...await readAdviceSource({sheets,spreadsheetId,sheetName:connectionsSheet,source:'التوصيلات'})
  ];
  const current=currentAll.filter(item=>!isClosingStage(item.stage));
  const activeKeys=new Set(current.map(item=>keyOf(item.source,item.workOrder,item.row)));
  let referenceOnlyOrders=0;
  const changes=currentAll.filter(item=>{const key=keyOf(item.source,item.workOrder,item.row),p=latest.get(key);
   if(!p&&history.length){latest.set(key,{...item,sourceRow:item.row,referenceOnly:true,lastSubstantiveAt:''});referenceOnlyOrders++;return false;}
   return !p||p.advice!==item.advice||p.adviceTimestamp!==item.adviceTimestamp||p.stage!==item.stage;
  });
  const rows=[],created=[];let aiCalls=0,maxAi=Math.max(1,Number(process.env.ADVICE_AI_MAX_PER_SYNC||20));
  for(const item of changes){
   const prev=latest.get(keyOf(item.source,item.workOrder,item.row)),capturedAt=nowKsa();let analysis;
   if(isClosingStage(item.stage))analysis={enabled:false,classification:'مستبعد - مرحلة الإغلاق',score:null,reason:'أمر العمل في مرحلة الإغلاق؛ يُحفظ التغيير تاريخيًا ولا يُرسل لوكيل الذكاء الاصطناعي ولا يدخل في مؤشرات جودة الإفادات.',newInformation:[],substantive:null,model:''};
   else if(futureWaitAnalysis(item))analysis=futureWaitAnalysis(item);
   else if(!prev)analysis=baselineAnalysis(item);
   else if(aiReady()&&aiCalls<maxAi){try{aiCalls++;analysis=await analyzeWithAI({...item,previousAdvice:prev.advice,previousTimestamp:prev.adviceTimestamp});}catch(e){analysis={enabled:false,classification:'بانتظار وكيل الذكاء الاصطناعي',score:null,reason:openAi.reason()||'تعذر تحليل الإفادة مؤقتًا. تحقق من اتصال النموذج وإعداداته.',newInformation:[],substantive:null,model:''};}}
   else analysis={enabled:false,classification:'بانتظار وكيل الذكاء الاصطناعي',score:null,reason:norm(prev.advice)===norm(item.advice)?'التحقق الأولي يشير إلى تعديل شكلي، لكن الحكم النهائي متروك لوكيل الذكاء الاصطناعي.':'بانتظار وكيل الذكاء الاصطناعي لتحليل القيمة التشغيلية للتغيير.',newInformation:[],substantive:null,model:''};
   const row=eventRow(item,prev,analysis,capturedAt);rows.push(row);
   const obj=historyObj(row,history.lastDataRow+rows.length);created.push(obj);latest.set(keyOf(item.source,item.workOrder,item.row),obj);
  }
  if(rows.length){
   if(history.lastDataRow+rows.length>history.gridRows)throw Error('لا توجد صفوف مخصصة كافية لحفظ الإفادات؛ يلزم تحرير مساحة دون حذف السجل');
   const response=await sheets.spreadsheets.values.append({spreadsheetId,range:`${qSheet(HISTORY_SHEET)}!A${Math.max(1,history.lastDataRow)}:X${history.gridRows}`,valueInputOption:'RAW',insertDataOption:'OVERWRITE',requestBody:{values:rows}});
   const updated=String(response.data?.updates?.updatedRange||''),match=updated.match(/!\$?A\$?(\d+):\$?X\$?(\d+)$/i);
   if(!match||Number(match[2])-Number(match[1])+1!==rows.length)throw Error('تعذر التحقق من نطاق حفظ الإفادات؛ ستعاد القراءة قبل أي محاولة جديدة');
   created.forEach((h,i)=>{h.rowNumber=Number(match[1])+i;latest.set(keyOf(h.source,h.workOrder,h.sourceRow),h)});
  }
  // Retain one observation per current source row; discard removed keys.
  observedByWorkbook.set(spreadsheetId,new Map(currentAll.map(item=>{const key=keyOf(item.source,item.workOrder,item.row);return [key,latest.get(key)]}).filter(x=>x[1])));
  let finalHistory=[...history,...created].slice(-HISTORY_WINDOW);
  if(aiReady()){
   const remaining=Math.max(1,maxAi-aiCalls),reanalyzed=await reanalyzePending({sheets,spreadsheetId,limit:remaining,activeKeys,history:finalHistory});
   if(reanalyzed)finalHistory=await readHistory({sheets,spreadsheetId});
  }
  const verified=new Map([...latest].filter(([,h])=>!h.referenceOnly));
  for(const h of finalHistory)verified.set(keyOf(h.source,h.workOrder,h.sourceRow),h);
  const missingHistory=current.filter(item=>!verified.has(keyOf(item.source,item.workOrder,item.row))).length;
  return {...buildSummary(finalHistory,{created:created.length,agentEnabled:openAi.status().active,agentStatus:openAi.status().code,activeKeys,excludedClosed:currentAll.length-current.length,latestByKey:verified}),historyWindowLimit:HISTORY_WINDOW,historyWindowRows:finalHistory.length,historyWindowLastRow:finalHistory.at(-1)?.rowNumber||null,referenceOnlyOrders,missingHistoryOrders:missingHistory,historyScope:'latest-1000-records'};
 })();
 try{return await syncPromise}finally{syncPromise=null}
}
function parseKsaStamp(v){
 const s=clean(v);if(!s)return null;
 const iso=/^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}/.test(s)?s.replace(' ','T')+(s.includes('+')||s.endsWith('Z')?'':'+03:00'):s;
 const d=new Date(iso);return isNaN(d)?null:d;
}
function daysSince(v){const d=parseKsaStamp(v);return d?Math.max(0,(Date.now()-d.getTime())/86400000):null}

function buildSummary(history,meta={}){
 const latest=new Map(meta.latestByKey||[]);for(const h of history){const key=keyOf(h.source,h.workOrder,h.sourceRow),old=latest.get(key);if(!old||h.rowNumber>=old.rowNumber)latest.set(key,h);}
 const activeKeys=meta.activeKeys instanceof Set?meta.activeKeys:null;
 const current=[...latest.values()].filter(h=>!activeKeys||activeKeys.has(keyOf(h.source,h.workOrder,h.sourceRow))).map(effectiveCurrentAdviceState);
 const events=history.filter(h=>h.classification&&h.classification!=='خط أساس'&&!h.classification.startsWith('مستبعد')&&(!activeKeys||activeKeys.has(keyOf(h.source,h.workOrder,h.sourceRow)))).map(h=>latest.get(keyOf(h.source,h.workOrder,h.sourceRow))?.rowNumber===h.rowNumber?effectiveCurrentAdviceState(h):h);
 const isSusp=h=>h.classification==='شكلي'||h.classification.includes('مشتبه');
 const currentAnalyzed=current.filter(h=>h.classification&&h.classification!=='خط أساس'&&!h.classification.startsWith('مستبعد'));
 const counts={substantive:currentAnalyzed.filter(h=>h.classification==='جوهري'||h.classification==='مقبولة - انتظار موعد مستقبلي').length,acceptedFuture:currentAnalyzed.filter(h=>h.classification==='مقبولة - انتظار موعد مستقبلي').length,weak:currentAnalyzed.filter(h=>h.classification==='ضعيف').length,cosmetic:currentAnalyzed.filter(h=>h.classification==='شكلي').length,suspicious:currentAnalyzed.filter(isSusp).length,pending:currentAnalyzed.filter(h=>h.classification.includes('بانتظار')).length};
 const age={fresh:0,old:0,veryOld:0,neglect:0,severe:0,unknown:0};
 current.forEach(h=>{const d=daysSince(h.lastSubstantiveAt);if(d==null)age.unknown++;else if(d>=15)age.severe++;else if(d>=10)age.neglect++;else if(d>=6)age.veryOld++;else if(d>=3)age.old++;else age.fresh++;});
 const engineerMap=new Map();for(const h of events.filter(isSusp)){const k=h.engineer||'غير محدد';engineerMap.set(k,(engineerMap.get(k)||0)+1)}
 const suspiciousByEngineer=[...engineerMap.entries()].sort((a,b)=>b[1]-a[1]).slice(0,15).map(([engineer,count])=>({engineer,count}));
 const recent=events.slice(-120).reverse().map(h=>({eventId:h.eventId,capturedAt:h.capturedAt,source:h.source,row:h.sourceRow,workOrder:h.workOrder,engineer:h.engineer,contractor:h.contractor,stage:h.stage,previousAdvice:h.previousAdvice,currentAdvice:h.advice,previousTimestamp:h.previousTimestamp,currentTimestamp:h.adviceTimestamp,similarity:h.similarity,classification:h.classification,score:h.score,reason:h.reason,newInformation:h.newInformation,lastSubstantiveAt:h.lastSubstantiveAt,model:h.model}));
 const currentOrders=current.map(h=>({source:h.source,row:h.sourceRow,workOrder:h.workOrder,engineer:h.engineer,contractor:h.contractor,stage:h.stage,previousAdvice:h.previousAdvice,currentAdvice:h.advice,previousTimestamp:h.previousTimestamp,currentTimestamp:h.adviceTimestamp,lastSubstantiveAt:h.lastSubstantiveAt,daysSinceSubstantive:daysSince(h.lastSubstantiveAt),classification:h.classification,score:h.score,reason:h.reason,newInformation:h.newInformation,model:h.model}));
 return {sheet:HISTORY_SHEET,agentEnabled:!!meta.agentEnabled,agentStatus:meta.agentStatus||'not_configured',created:meta.created||0,totalEvents:events.length,trackedOrders:current.length,excludedClosed:Number(meta.excludedClosed||0),counts,age,suspiciousByEngineer,recent,currentOrders};
}

async function reanalyzePending({sheets,spreadsheetId,limit=20,activeKeys=null,history:providedHistory}){
 if(!aiReady())return 0;
 const history=providedHistory||await readHistory({sheets,spreadsheetId});
 const pending=history.filter(h=>h.classification.includes('بانتظار وكيل')&&(!activeKeys||activeKeys.has(keyOf(h.source,h.workOrder,h.sourceRow)))).slice(-Math.max(1,limit));
 let done=0;
 for(const h of pending){
  try{
   const analysis=futureWaitAnalysis(h)||await analyzeWithAI({source:h.source,workOrder:h.workOrder,engineer:h.engineer,contractor:h.contractor,stage:h.stage,advice:h.advice,adviceTimestamp:h.adviceTimestamp,previousAdvice:h.previousAdvice,previousTimestamp:h.previousTimestamp});
   const lastSub=analysis.substantive===true?(h.adviceTimestamp||h.capturedAt):h.lastSubstantiveAt;
   const values=[[analysis.classification,analysis.score==null?'':analysis.score,analysis.reason,JSON.stringify(analysis.newInformation||[]),analysis.substantive?'TRUE':'FALSE',lastSub,analysis.model||'',nowKsa()]];
   await sheets.spreadsheets.values.update({spreadsheetId,range:`${qSheet(HISTORY_SHEET)}!O${h.rowNumber}:V${h.rowNumber}`,valueInputOption:'RAW',requestBody:{values}});
   done++;
  }catch(e){if(!aiReady())break;console.warn('Advice AI pending analysis failed:',/^OPENAI_HTTP_\d+$/.test(String(e.message))?e.message:'AI_ANALYSIS_FAILED')}
 }
 return done;
}
module.exports={HISTORY_SHEET,HEADERS,ensureHistorySheet,readAdviceSource,readHistory,syncAdviceHistory,buildSummary,analyzeWithAI,reanalyzePending,norm};