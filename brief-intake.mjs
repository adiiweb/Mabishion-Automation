import {shortlistGate} from './shortlist-gate.mjs';
import {DatabaseSync} from 'node:sqlite';
import {createHash,randomUUID} from 'node:crypto';
import {buildAndVerifyPdf} from './private-pdf-runner.mjs';
import {buildAndVerifyAgent} from './private-agent-runner.mjs';
import {buildAndVerifyStock} from './private-stock-runner.mjs';
import {buildAndVerifyWorkbook} from './private-workbook-runner.mjs';
import {parseResearchCapture,parseEvidenceNotes,captureAdapter} from './research-capture.mjs';
import {isSupportIssue,supportIssueTypes,renderSupportTriage} from './private-support-triage.mjs';
import {isMarketingFormat,marketingFormats,marketingDraft} from './private-marketing-draft.mjs';
import {buildReviewPack} from './private-review-pack.mjs';
import {renderHandoffDrafts} from './private-handoff-drafts.mjs';
import {resolveApprovedSpec,describePrivateExecution} from './builder-spec.mjs';
import {isDirectListing} from './upstream-v6/research.mjs';
import {runOfficeResearch} from './upstream-v6/office-run.mjs';
const escape=x=>String(x).replace(/[&<>"']/g,k=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[k]));
const scopeKeys=['budget_inr','buyer','buyer_market','run_mode','seller_country'];
const basicBriefKeys=['brief','count','key','token'].sort().join(',');
const scopedBriefKeys=['brief','count','key','token',...scopeKeys].sort().join(',');
const depthBriefKeys=['brief','count','key','token',...scopeKeys,'research_depth'].sort().join(',');
const researchDepths=new Set(['quick','standard','deep']);
const scopedMarkets=new Map([['GLOBAL_FIRST',['international']],['INDIA_ONLY',['India']],['INDIA_AND_GLOBAL',['India','international']]]);
function parseBriefScope(params){
 const raw=Object.fromEntries(scopeKeys.map(k=>[k,params.get(k)?.trim()??'']));
 if(Object.values(raw).every(x=>!x))return null;
 if(!raw.buyer||raw.buyer.length>200||/[\p{Cc}\p{Cf}]/u.test(raw.buyer)||
    raw.seller_country!=='India'||!scopedMarkets.has(raw.buyer_market)||
    raw.budget_inr!=='0'||raw.run_mode!=='PRIVATE_ONLY')return false;
 return {sellerCountry:raw.seller_country,buyer:raw.buyer,buyerMarket:raw.buyer_market,
         buyerMarkets:scopedMarkets.get(raw.buyer_market),budgetInr:0,runMode:'PRIVATE_ONLY'};
}
const evidenceKinds=new Map([
 ['synthetic','SYNTHETIC_FIXTURE_ONLY'],
 ['replayed-public','REPLAYED_PUBLIC_CAPTURE_NOT_DEMAND_PROOF']
]);
const contextSignals=new Map([
 ['problem-report','OPERATOR_TAGGED_PROBLEM_REPORT'],
 ['alternative','OPERATOR_TAGGED_ALTERNATIVE']
]);
const contextGroups=[
 ['OPERATOR_TAGGED_PROBLEM_REPORT','Problem reports (operator-tagged)'],
 ['OPERATOR_TAGGED_ALTERNATIVE','Alternatives (operator-tagged)'],
 ['SUPPLIED_CONTEXT_ONLY','Other supplied context']
];
function parseRequirementTrace(raw,packet,tests){
 if(raw.length>16384)throw Error('Trace is too long.');
 const rows=JSON.parse(raw);
 if(!Array.isArray(rows)||rows.length<1||rows.length>12)throw Error('Trace must have 1 to 12 rows.');
 const usableSources=new Set([...packet.evidence.map(e=>e.url),
   ...packet.contextSources.filter(e=>e.signal==='OPERATOR_TAGGED_PROBLEM_REPORT').map(e=>e.url)]);
 const seen=new Set();
 return rows.map(row=>{
   if(!row||typeof row!=='object'||Array.isArray(row))throw Error('Trace row is invalid.');
   const {basis,sourceUrl,testNumber}=row;
   const requirement=typeof row.requirement==='string'?row.requirement.trim():'';
   const key=requirement.toLowerCase();
   const fields=Object.keys(row).sort().join(',');
   if(!requirement||requirement.length>350||seen.has(key)||!Number.isInteger(testNumber)||testNumber<1||testNumber>tests.length||
      !(basis==='source'&&fields==='basis,requirement,sourceUrl,testNumber'&&usableSources.has(sourceUrl)||
        basis==='assumption'&&fields==='basis,requirement,testNumber'))throw Error('Trace requires a current source or labeled assumption and a test number.');
   seen.add(key);
   return {requirement,basis,...(basis==='source'?{sourceUrl}:{}),testNumber};
 });
}
const knownStatuses=new Set(evidenceKinds.values());
const evidenceStatus=r=>knownStatuses.has(r.evidenceStatus)?r.evidenceStatus:'UNLABELED_ADAPTER_DATA';
const evidenceCopy={
 SYNTHETIC_FIXTURE_ONLY:'Synthetic research fixture. Not market evidence.',
 REPLAYED_PUBLIC_CAPTURE_NOT_DEMAND_PROOF:'Replayed public source capture, not checked live by this app. Listings and reviews are not proof of demand.',
 UNLABELED_ADAPTER_DATA:'Unlabeled adapter data. Public origin and demand are not verified.'
};
const stageActions=new Map([
 ['AWAITING_RESEARCH','Import or check evidence for this brief.'],
 ['RESEARCH_SOURCE_UNAVAILABLE','Check the source or import a verified capture.'],
 ['OWNER_EVIDENCE_ONLY','Add independent evidence before selecting.'],
 ['INSUFFICIENT_EVIDENCE','Gather stronger evidence; do not start a build.'],
 ['AWAITING_SELECTION','Review evidence and choose a lead for planning.'],
 ['AWAITING_SHORTLIST_REVIEW','Verify paid demand and the candidate’s distinct buyer outcome before selecting.'],
 ['AWAITING_PLAN','Fill in the private Planner worksheet and save a draft.'],
 ['AWAITING_TEST_APPROVAL','Review and explicitly approve the exact private plan.'],
 ['READY_FOR_PRIVATE_TEST','Run the separate private test if appropriate.'],
 ['PRIVATE_BUILD_BLOCKED','Review the spec or record why this output is unsupported.'],
 ['PRIVATE_QA_NOT_CURRENT','Stop downloads and review the current plan and file.'],
 ['PRIVATE_QA_PASS','Review the QA report and any unrun operator tests.'],
]);
export function openBriefIntake(path,{enforceShortlist=false,readShortlistReview,approvedPaidSources=[]}={}){
 const db=new DatabaseSync(path);
 db.exec("PRAGMA busy_timeout=5000; CREATE TABLE IF NOT EXISTS office_brief_inbox (id TEXT PRIMARY KEY, brief TEXT NOT NULL, idea_count INTEGER NOT NULL CHECK(idea_count BETWEEN 1 AND 15), stage TEXT NOT NULL CHECK(stage='AWAITING_RESEARCH')) STRICT;");
 const insert=db.prepare("INSERT INTO office_brief_inbox VALUES (?,?,?,'AWAITING_RESEARCH') ON CONFLICT(id) DO NOTHING");
 const get=db.prepare('SELECT brief,idea_count FROM office_brief_inbox WHERE id=?');
 db.exec('CREATE TABLE IF NOT EXISTS office_brief_scope (brief_id TEXT PRIMARY KEY REFERENCES office_brief_inbox(id), scope TEXT NOT NULL) STRICT');
 const insertScope=db.prepare('INSERT INTO office_brief_scope VALUES (?,?)');
 const getScope=db.prepare('SELECT scope FROM office_brief_scope WHERE brief_id=?');
 const confirmedLocalCapture=Symbol('validated local evidence capture');
 const scopeFor=id=>JSON.parse(getScope.get(id)?.scope??'null');
 const researchBrief=(id,row)=>{
   const scope=scopeFor(id);
   // Older manual rehearsals retain their original query template. It does not
   // constitute a recorded scope and cannot pass the scoped handoff gate.
   return {goal:row.brief,sellerCountry:scope?.sellerCountry??'India',
     markets:scope?.buyerMarkets??['India','international'],count:row.idea_count,depth:scope?.researchDepth??'quick'};
 };
 db.exec('CREATE TABLE IF NOT EXISTS office_brief_research (brief_id TEXT PRIMARY KEY, report TEXT NOT NULL) STRICT');
 db.exec('CREATE TABLE IF NOT EXISTS office_brief_choice (brief_id TEXT NOT NULL, revision TEXT NOT NULL, lead_id TEXT NOT NULL, PRIMARY KEY(brief_id,revision)) STRICT');
 const currentReport=db.prepare('SELECT report FROM office_brief_research WHERE brief_id=?');
 const findChoice=db.prepare('SELECT lead_id FROM office_brief_choice WHERE brief_id=? AND revision=?');
 const recordChoice=db.prepare('INSERT INTO office_brief_choice VALUES (?,?,?) ON CONFLICT(brief_id,revision) DO NOTHING');
 function shortlistResult(id,r,candidate){
   if(!enforceShortlist)return {status:'LEGACY_FIXTURE',missing:[]};
   const hold=(reason)=>({status:'HOLD',missing:[reason]});
   const scope=scopeFor(id);
   if(!scope||!r?.revision||r.state!=='REVIEW_ONLY'||typeof readShortlistReview!=='function')return hold('NO_CURRENT_REVIEW');
   try{
     const review=readShortlistReview({briefId:id,revision:r.revision,candidateId:candidate.id});
     if(review?.briefId!==id||review.revision!==r.revision||review.candidateId!==candidate.id||
        !Array.isArray(review.targetCountries)||!review.targetCountries.length)return hold('NO_CURRENT_REVIEW');
     if((scope.buyerMarket==='INDIA_ONLY'&&review.targetCountries.some(c=>c!=='IN'))||
        (scope.buyerMarket==='GLOBAL_FIRST'&&review.targetCountries.includes('IN')))return hold('BUYER_MARKET_MISMATCH');
     return shortlistGate(review,{approvedPaidSources});
   }catch{return hold('NO_CURRENT_REVIEW')}
 }
 const shortlistAllowed=(id,r,candidate)=>['LEGACY_FIXTURE','ELIGIBLE_FOR_OWNER_REVIEW'].includes(shortlistResult(id,r,candidate).status);
 const shortlistReasons={
   NO_CURRENT_REVIEW:'No trusted review recorded for the current evidence',
   BUYER_MARKET_MISMATCH:'Review does not match the saved buyer market',
   EXACT_SCOPED_COMPARISON_REQUIRED:'No matching completed competitor comparison',
   NO_VERIFIED_PAID_DEMAND_IN_SCOPE:'No verified paid demand in the target market',
   NO_VERIFIED_DISTINCT_OUTCOME:'No verified distinct buyer outcome'
 };
 function shortlistReceipt(id,r){
   if(!enforceShortlist||!r?.revision||r.state!=='REVIEW_ONLY')return [];
   const outcomes=(r.candidates??[]).map(c=>shortlistResult(id,r,c));
   const eligible=outcomes.filter(x=>x.status==='ELIGIBLE_FOR_OWNER_REVIEW').length;
   const reasons=[...new Set(outcomes.flatMap(x=>x.missing).map(k=>shortlistReasons[k]??'Review evidence is incomplete'))];
   const status=eligible?'OWNER REVIEW REQUIRED':outcomes.some(x=>x.status==='VALIDATE')?'VALIDATE':'HOLD';
   return ['Research revision: '+r.revision,
      'Shortlist: '+status+' · '+(eligible?'A separate owner selection is still required':reasons.join('; ')||'No qualified candidate')+'.'];
 }
 const selectable=(id,r)=>r?.state==='REVIEW_ONLY'?(r.candidates??[]).filter(c=>shortlistAllowed(id,r,c)):[];
 function decision(id,r){
   if(!r?.revision||r.state!=='REVIEW_ONLY')return null;
   const prior=findChoice.get(id,r.revision);
   return prior&&selectable(id,r).some(c=>c.id===prior.lead_id)?prior:null;
 }
 function plannerPacket(id,r,c){
   if(!c)return null;
   const row=get.get(id),lead=r.candidates.find(x=>x.id===c.lead_id);
   if(!row||!lead||!lead.evidence.length)return null;
   const binding=[id,r.revision,lead.id,row.brief,lead.evidence,r.observedAt];
   if(r.evidenceStatus)binding.push(evidenceStatus(r));
   return {packetId:createHash('sha256').update(JSON.stringify(binding)).digest('hex'),recipientRole:'PLANNING',
     briefId:id,brief:row.brief,revision:r.revision,candidateId:lead.id,candidateName:lead.name,evidence:lead.evidence,
     observedAt:r.observedAt,evidenceStatus:evidenceStatus(r),
     // Report revisions already bind the frozen scope and captured context.
     privateScope:r.scope?{...r.scope,sourceMode:'CONFIRMED_LOCAL_CAPTURE_ONLY'}:null,
     evidenceLimits:{buyerGeography:'UNKNOWN',itemSales:'UNKNOWN',willingnessToPay:'NOT_ESTABLISHED'},
     contextSources:r.contextSources??[],
     requiredOutput:['scope','requirements mapped to evidence','unknowns','tool options','acceptance tests'],
     nextGate:'OWNER_REVIEW_BEFORE_BUILD',maxUpfrontINR:0,toolsAllowed:[],plannerConnected:false,
     buildAuthorized:false,publishAuthorized:false,spendAuthorized:false};
 }
 db.exec('CREATE TABLE IF NOT EXISTS office_public_plan (packet_id TEXT NOT NULL, version INTEGER NOT NULL, digest TEXT NOT NULL, draft TEXT NOT NULL, PRIMARY KEY(packet_id,version)) STRICT');
 const latestPlan=db.prepare('SELECT version,digest,draft FROM office_public_plan WHERE packet_id=? ORDER BY version DESC LIMIT 1');
 const addPlan=db.prepare('INSERT INTO office_public_plan VALUES (?,?,?,?)');
 function currentPacket(id){
   const row=currentReport.get(id),r=row?JSON.parse(row.report):null;
   return plannerPacket(id,r,decision(id,r));
 }
 function planFor(packet){
   if(!packet)return null;
   const r=latestPlan.get(packet.packetId);
   if(!r)return null;
   const draft=JSON.parse(r.draft);
   return {packetId:packet.packetId,version:r.version,planHash:r.digest,draft,execution:describePrivateExecution(draft.buildSpec),
     status:'AWAITING_OWNER_REVIEW',buildAuthorized:false,publishAuthorized:false,spendAuthorized:false};
 }
 db.exec('CREATE TABLE IF NOT EXISTS office_test_plan_approval (packet_id TEXT NOT NULL, version INTEGER NOT NULL, digest TEXT NOT NULL, receipt TEXT NOT NULL, PRIMARY KEY(packet_id,version)) STRICT');
 const findApproval=db.prepare('SELECT receipt FROM office_test_plan_approval WHERE packet_id=? AND version=? AND digest=?');
 const addApproval=db.prepare('INSERT INTO office_test_plan_approval VALUES (?,?,?,?) ON CONFLICT(packet_id,version) DO NOTHING');
 const approvalFor=plan=>plan?JSON.parse(findApproval.get(plan.packetId,plan.version,plan.planHash)?.receipt??'null'):null;
 function handoffFor(packet,plan,receipt){
   const state=(status,fields={})=>({status,...fields,buildStarted:false,liveBuildAuthorized:false,publishAuthorized:false,spendAuthorized:false});
   if(!packet||!plan)return state('NO_CURRENT_PLAN');
   if(!receipt||receipt.mode!=='PRIVATE_TEST_ONLY'||receipt.planHash!==plan.planHash||
      receipt.packetId!==packet.packetId||receipt.briefId!==packet.briefId||receipt.version!==plan.version||
      receipt.buildAuthorized!==false||receipt.buildStarted!==false)return state('APPROVAL_REQUIRED');
   const resolved=resolveApprovedSpec(plan.draft.buildSpec);
   if(resolved.status!=='SUPPORTED')return state(resolved.status);
   const handoffId=createHash('sha256').update(JSON.stringify([packet.packetId,plan.planHash,receipt.id])).digest('hex');
   return state('READY_FOR_PRIVATE_TEST_BUILDER',{handoffId,briefId:packet.briefId,candidateId:packet.candidateId,
     packetId:packet.packetId,planHash:plan.planHash,version:plan.version,receiptId:receipt.id,spec:resolved.spec,
     nextGate:'SEPARATE_PRIVATE_BUILDER_RUN',mode:'PRIVATE_TEST_ONLY'});
 }
 db.exec('CREATE TABLE IF NOT EXISTS office_private_workbook (handoff_id TEXT PRIMARY KEY, sha256 TEXT NOT NULL, bytes BLOB NOT NULL, qa TEXT NOT NULL) STRICT');
 const getWorkbook=db.prepare('SELECT * FROM office_private_workbook WHERE handoff_id=?');
 const storeWorkbook=db.prepare('INSERT INTO office_private_workbook VALUES (?,?,?,?)');
 const workbookFor=(handoff)=>handoff?.handoffId?getWorkbook.get(handoff.handoffId):null;
 const currentHandoff=id=>{
   const packet=currentPacket(id),plan=planFor(packet);
   return handoffFor(packet,plan,approvalFor(plan));
 };
 const digest=bytes=>createHash('sha256').update(bytes).digest('hex');
 function verifiedWorkbook(id){
   const handoff=currentHandoff(id),row=workbookFor(handoff);
   if(!row||digest(row.bytes)!==row.sha256)return null;
   let qa;try{qa=JSON.parse(row.qa)}catch{return null}
   if(qa.status!=='PASS')return null;
   return {handoffId:handoff.handoffId,sha256:row.sha256,bytes:Buffer.from(row.bytes),qa};
 }

 db.exec('CREATE TABLE IF NOT EXISTS office_private_stock (handoff_id TEXT PRIMARY KEY, sha256 TEXT NOT NULL, bytes BLOB NOT NULL, qa TEXT NOT NULL) STRICT');
 const getStock=db.prepare('SELECT * FROM office_private_stock WHERE handoff_id=?');
 const storeStock=db.prepare('INSERT INTO office_private_stock VALUES (?,?,?,?)');
 function verifiedStock(id){
   const h=currentHandoff(id),r=h.handoffId?getStock.get(h.handoffId):null;
   if(!r||digest(r.bytes)!==r.sha256)return null;
   let qa;try{qa=JSON.parse(r.qa)}catch{return null}
   return qa.status==='PASS'?{handoffId:h.handoffId,sha256:r.sha256,bytes:Buffer.from(r.bytes),qa}:null;
 }
 db.exec('CREATE TABLE IF NOT EXISTS office_private_agent (handoff_id TEXT PRIMARY KEY, sha256 TEXT NOT NULL, bytes BLOB NOT NULL, qa TEXT NOT NULL) STRICT');
 const getAgent=db.prepare('SELECT * FROM office_private_agent WHERE handoff_id=?');
 const storeAgent=db.prepare('INSERT INTO office_private_agent VALUES (?,?,?,?)');
 function verifiedAgent(id){
   const h=currentHandoff(id),r=h.handoffId?getAgent.get(h.handoffId):null;
   if(!r||digest(r.bytes)!==r.sha256)return null;
   let qa;try{qa=JSON.parse(r.qa)}catch{return null}
   return qa.status==='PASS'?{handoffId:h.handoffId,sha256:r.sha256,bytes:Buffer.from(r.bytes),qa}:null;
 }
 db.exec('CREATE TABLE IF NOT EXISTS office_private_pdf (handoff_id TEXT PRIMARY KEY, sha256 TEXT NOT NULL, bytes BLOB NOT NULL, qa TEXT NOT NULL) STRICT');
 const getPdf=db.prepare('SELECT * FROM office_private_pdf WHERE handoff_id=?');
 const storePdf=db.prepare('INSERT INTO office_private_pdf VALUES (?,?,?,?)');
 function verifiedPdf(id){
   const h=currentHandoff(id),r=h.handoffId?getPdf.get(h.handoffId):null;
   if(!r||digest(r.bytes)!==r.sha256)return null;
   let qa;try{qa=JSON.parse(r.qa)}catch{return null}
   return qa?.status==='PASS'?{handoffId:h.handoffId,sha256:r.sha256,bytes:Buffer.from(r.bytes),qa}:null;
 }
 const verifiers=new Map([['workbook',verifiedWorkbook],['stock',verifiedStock],['agent',verifiedAgent],['pdf',verifiedPdf]]);
 db.exec("CREATE TABLE IF NOT EXISTS office_manual_acceptance (scope TEXT NOT NULL, version INTEGER NOT NULL, outcome TEXT NOT NULL CHECK(outcome IN ('PASS','FAIL')), environment TEXT NOT NULL, expected TEXT NOT NULL, actual TEXT NOT NULL, PRIMARY KEY(scope,version)) STRICT");
 const latestManual=db.prepare('SELECT version,outcome,environment,expected,actual FROM office_manual_acceptance WHERE scope=? ORDER BY version DESC LIMIT 1');
 const addManual=db.prepare('INSERT INTO office_manual_acceptance VALUES (?,?,?,?,?,?)');
 function manualScope(id,file,plan,idx){
   return digest(JSON.stringify([id,plan.version,plan.planHash,file.handoffId,file.sha256,idx,plan.draft.acceptanceTests[idx]]));
 }
 function verifiedContext(id,kind,file){
   if(!file||!verifiers.has(kind))return null;
   const packet=currentPacket(id),plan=planFor(packet);
   if(!plan||digest(JSON.stringify([packet.packetId,plan.version,plan.draft]))!==plan.planHash||
      !Array.isArray(plan.draft.acceptanceTests)||!plan.draft.acceptanceTests.length||
      plan.draft.acceptanceTests.some(x=>typeof x!=='string')||
      handoffFor(packet,plan,approvalFor(plan)).handoffId!==file.handoffId)return null;
   return plan;
 }
 function manualRecords(id,file,plan){
   return plan.draft.acceptanceTests.map((_,idx)=>latestManual.get(manualScope(id,file,plan,idx))??null);
 }
 function manualForms(token,id,kind,file){
   const plan=verifiedContext(id,kind,file);
   if(!plan)return '';
   return '<details><summary>Record manual acceptance results</summary>'+
     '<p>Operator-reported, not independent verification. Use fictional inputs only. A result does not authorize release.</p>'+
     manualRecords(id,file,plan).map((prior,index)=>{
       const fields={token,brief_id:id,kind,handoff_id:file.handoffId,sha256:file.sha256,plan_hash:plan.planHash,
         criterion:index,record_version:prior?.version??0};
       return '<form method="post" action="/brief-manual-qa"><fieldset><legend>'+escape(plan.draft.acceptanceTests[index])+'</legend>'+
         Object.entries(fields).map(([name,value])=>'<input type="hidden" name="'+name+'" value="'+escape(value)+'">').join('')+
         '<p>Current: '+(prior?'Operator-reported '+prior.outcome:'NOT_RUN')+'</p>'+
         '<label>Outcome <select name="outcome" required><option value="">Choose result</option><option>PASS</option><option>FAIL</option></select></label>'+
         '<label>Test environment <input name="environment" maxlength="250" required></label>'+
         '<label>Expected result <textarea name="expected" rows="2" maxlength="500" required></textarea></label>'+
         '<label>Actual result <textarea name="actual" rows="2" maxlength="500" required></textarea></label>'+
         '<button>Record this manual result</button></fieldset></form>';
     }).join('')+'</details>';
 }
 function downloadDraftForm(token,id,kind,file){
   const fields=Object.entries({token,brief_id:id,kind,handoff_id:file.handoffId,sha256:file.sha256}).map(([name,value])=>
       '<input type="hidden" name="'+name+'" value="'+escape(value)+'">').join('');
   return '<form method="post" action="/brief-handoff-drafts">'+fields+
     '<button>Download private listing and support drafts</button></form>'+
     '<form method="post" action="/brief-review-pack">'+fields+
     '<button>Download internal private review pack</button></form>'+
     '<form method="post" action="/brief-marketing-draft">'+fields+
     '<label>Private marketing rehearsal format <select name="channel" required><option value="">Choose a rehearsal format</option>'+
     marketingFormats().map(([id,label])=>'<option value="'+escape(id)+'">'+escape(label)+'</option>').join('')+
     '</select></label><button>Download unpublished marketing draft</button></form>'+
     '<form method="post" action="/brief-support-triage">'+fields+
     '<label>Synthetic support issue <select name="issue" required><option value="">Choose a fictional issue</option>'+
     supportIssueTypes().map(([id,label])=>'<option value="'+escape(id)+'">'+escape(label)+'</option>').join('')+
     '</select></label><button>Download internal triage note</button></form>';
 }
 function classifyBrief({report,packet,savedPlan,approved,next,workbook,verified,reportFile,stock,agentFile,agent,pdfFile,pdf,selectableLeads}){
   const passed=Boolean(verified||stock||agent||pdf);
       const hasOutput=Boolean(workbook||reportFile||agentFile||pdfFile);
       return passed?['PRIVATE_QA_PASS','Private QA passed · not approved for launch']:
         hasOutput?['PRIVATE_QA_NOT_CURRENT','Private file no longer matches QA · downloads blocked']:
         approved?(next.status==='READY_FOR_PRIVATE_TEST_BUILDER'?
           ['READY_FOR_PRIVATE_TEST','Ready for a separate private test run']:
           ['PRIVATE_BUILD_BLOCKED','Private Builder blocked: '+next.status.replaceAll('_',' ').toLowerCase()]):
         savedPlan?['AWAITING_TEST_APPROVAL','Awaiting your approval for this exact private plan']:
         packet?['AWAITING_PLAN','Awaiting a private plan draft']:
         report?.state==='REVIEW_ONLY'?(selectableLeads.length?['AWAITING_SELECTION','Awaiting owner selection']:['AWAITING_SHORTLIST_REVIEW','Validate evidence · selection on hold']):
         report?.state==='SOURCE_UNAVAILABLE'?['RESEARCH_SOURCE_UNAVAILABLE','Research source unavailable']:
         report?.ideas.length?['OWNER_EVIDENCE_ONLY','Owner-supplied evidence recorded · independent review required']:
         report?['INSUFFICIENT_EVIDENCE','Insufficient evidence · no selection or build']:
         ['AWAITING_RESEARCH','Awaiting research'];
 }
 function briefView(row){
   const report=row.report?JSON.parse(row.report):null;
   const chosen=decision(row.id,report),packet=plannerPacket(row.id,report,chosen);
   const savedPlan=planFor(packet),approved=approvalFor(savedPlan),next=handoffFor(packet,savedPlan,approved);
   const workbook=workbookFor(next),reportFile=next.handoffId?getStock.get(next.handoffId):null,
     agentFile=next.handoffId?getAgent.get(next.handoffId):null,pdfFile=next.handoffId?getPdf.get(next.handoffId):null;
   const verified=workbook?verifiedWorkbook(row.id):null,stock=reportFile?verifiedStock(row.id):null,
     agent=agentFile?verifiedAgent(row.id):null,pdf=pdfFile?verifiedPdf(row.id):null;
   const view={report,chosen,packet,savedPlan,approved,next,workbook,verified,reportFile,stock,agentFile,agent,pdfFile,pdf,selectableLeads:selectable(row.id,report)};
   return {...view,stage:classifyBrief(view),artifact:verified??stock??agent??pdf,
     artifactLabel:verified?'XLSX workbook':stock?'Stock JSON':agent?'Draft instructions':pdf?'Static PDF':null,
     artifactKind:verified?'workbook':stock?'stock':agent?'agent':pdf?'pdf':null};
 }
 const list=db.prepare('SELECT b.id,b.brief,b.idea_count,r.report FROM office_brief_inbox b LEFT JOIN office_brief_research r ON b.id=r.brief_id ORDER BY b.rowid DESC LIMIT 40 OFFSET ?');
 const countBriefs=db.prepare('SELECT count(*) n FROM office_brief_inbox');
 const newestIds=db.prepare('SELECT id FROM office_brief_inbox ORDER BY rowid DESC LIMIT 40');
 const briefIdOk=id=>typeof id==='string'&&/^[a-f0-9-]{36}$/.test(id);
 function briefPage(requested){
   const total=countBriefs.get().n,pages=Math.max(1,Math.ceil(total/40));
   const page=Number.isSafeInteger(requested)?Math.min(Math.max(requested,1),pages):1;
   return {total,pages,page,rows:list.all((page-1)*40)};
 }
 const pageLink=(route,page)=>page===1?route:route+'?page='+page;
 function pagination(route,{page,pages}){
   return pages<2?'':'<nav aria-label="Saved brief pages">'+
     (page>1?'<a href="'+pageLink(route,page-1)+'">Newer briefs</a> · ':'')+
     'Page '+page+' of '+pages+
     (page<pages?' · <a href="'+pageLink(route,page+1)+'">Older briefs</a>':'')+'</nav>';
 }
 const briefWithReport=db.prepare('SELECT b.id,b.brief,b.idea_count,r.report FROM office_brief_inbox b LEFT JOIN office_brief_research r ON b.id=r.brief_id WHERE b.id=?');
 const oneLine=x=>String(x).replace(/[\p{Cc}\p{Cf}\s]+/gu,' ').trim();
 const saveReport=db.prepare('INSERT INTO office_brief_research VALUES (?,?) ON CONFLICT(brief_id) DO UPDATE SET report=excluded.report');
 function readResumeCheckpoint(id,expectedPlanHash){
   if(!briefIdOk(id)||(expectedPlanHash!==undefined&&!/^[a-f0-9]{64}$/.test(expectedPlanHash)))return null;
   db.exec('BEGIN');
   try{
     const row=briefWithReport.get(id);
     if(!row)return null;
     const v=briefView(row),[stage,stageLabel]=v.stage;
     const plan=v.savedPlan?{version:v.savedPlan.version,planHash:v.savedPlan.planHash}:null;
     if(expectedPlanHash!==undefined&&plan?.planHash!==expectedPlanHash)return null;
     const scope=scopeFor(id);
     return {
       scope:scope?{...scope,sourceMode:'CONFIRMED_LOCAL_CAPTURE_ONLY'}:null,scopeStatus:scope?'RECORDED':'NEEDS_SCOPE',
       researchDepth:scope?.researchDepth??null,
       schema:'mabishion.private-resume.v1',briefId:id,brief:row.brief,stage,stageLabel,nextAction:stageActions.get(stage),
       plan,approval:v.approved?{version:v.approved.version,planHash:v.approved.planHash,scope:'PRIVATE_TEST_ONLY'}:null,
       release:'BLOCKED',snapshotOnly:true
     };
   }finally{db.exec('ROLLBACK')}
 }
 return {
   readScopedResumeCheckpoint(id,expectedPlanHash){
     const checkpoint=readResumeCheckpoint(id,expectedPlanHash);
     if(!checkpoint)return {status:'BLOCKED_UNKNOWN_OR_STALE',checkpoint:null};
     if(!checkpoint.scope)return {status:'BLOCKED_MISSING_SCOPE',checkpoint:null};
     return {status:'AVAILABLE_FOR_HANDOFF',checkpoint};
   },
   save(params){
     const fields=[...params.keys()].sort().join(',');
     if(fields!==basicBriefKeys&&fields!==scopedBriefKeys&&fields!==depthBriefKeys)return 400;
     const scope=parseBriefScope(params);
     if(scope===false)return 400;
     const depth=params.get('research_depth');
     if(depth){
       if(!scope||!researchDepths.has(depth))return 400;
       scope.researchDepth=depth;
     }
     const key=params.get('key'),brief=params.get('brief').trim(),countText=params.get('count');
     if(!/^[a-f0-9-]{36}$/.test(key)||!brief||brief.length>1800||!/^([1-9]|1[0-5])$/.test(countText))return 400;
     const count=Number(countText);
     db.exec('BEGIN IMMEDIATE');
     try{
       const inserted=insert.run(key,brief,count).changes===1;
       if(inserted&&scope)insertScope.run(key,JSON.stringify(scope));
       const row=get.get(key);
       const matches=row.brief===brief&&row.idea_count===count&&JSON.stringify(scopeFor(key))===JSON.stringify(scope);
       db.exec('COMMIT');
       return matches?303:409;
     }finally{if(db.isTransaction)db.exec('ROLLBACK')}
   },
   async research(params){
     if([...params.keys()].sort().join(',')!=='brief_id,excerpt,title,token,url')return 400;
     const id=params.get('brief_id'), row=get.get(id);
     if(!row)return 404;
     const raw=params.get('url').trim(), title=params.get('title').trim(), body=params.get('excerpt').trim();
     let captured=[];
     if(raw||title||body){
       if(!raw||!title||!body||raw.length>800||title.length>250||body.length>1800)return 400;
       let url; try{url=new URL(raw)}catch{return 400}
       if(url.protocol!=='https:'||url.username||url.password||url.hostname.endsWith('.invalid'))return 400;
       captured=[{url:url.origin+url.pathname.replace(/\/$/,''),title,body,page:true}];
     }
     const terms=new Set((row.brief.toLowerCase().match(/[a-z]{4,}/g)??[]).filter(w=>!['find','build','create','need','with','from','digital','product','ideas','make','please'].includes(w)).map(w=>w.replace(/s$/,'')));
     const research=await runOfficeResearch(
       researchBrief(id,row),
       {search:async()=>captured,open:async urls=>captured.filter(c=>urls.includes(c.url)),relevant:x=>{
         const titleTerms=new Set((x.title.toLowerCase().match(/[a-z]{4,}/g)??[]).map(w=>w.replace(/s$/,'')));
         return [...terms].filter(w=>titleTerms.has(w)).length>=2;
       }},
       {search:async()=>[],open:async()=>[]});
     const report={scope:scopeFor(id),count:row.idea_count,opened:research.opened,ideas:research.conceptReview.ideas.map(i=>i.name),observedAt:research.observedAt};
     saveReport.run(id,JSON.stringify(report));
     return 303;
   },
   async importResearch(params){
     const plain=params.has('provenance')&&!params.has('capture');
     if((!plain&&[...params.keys()].sort().join(',')!=='brief_id,capture,confirm,token')||params.get('confirm')!=='yes')return 400;
     const id=params.get('brief_id');
     if(!get.get(id))return 404;
     let capture;
     try{capture=plain?parseEvidenceNotes(params,id):parseResearchCapture(params.get('capture'),id)}catch{return 400}
     if(capture.pages.some(page=>page.contextKind&&isDirectListing(page.url)))return 400;
     const contextSources=capture.pages.filter(page=>!isDirectListing(page.url)).map(page=>({
       url:page.url,title:page.title,signal:contextSignals.get(page.contextKind)??'SUPPLIED_CONTEXT_ONLY'
     }));
     await this.researchPublic(id,captureAdapter(capture),{provenance:capture.provenance,authority:confirmedLocalCapture,contextSources});
     return 303;
   },
   async researchPublic(id,adapter,{provenance,authority,contextSources}={}){
     const row=get.get(id);
     if(!row)return {state:'BRIEF_NOT_FOUND'};
     if(scopeFor(id)&&authority!==confirmedLocalCapture)return {state:'BLOCKED_SOURCE_NOT_AUTHORIZED'};
     if(typeof adapter?.search!=='function'||typeof adapter?.open!=='function')return {state:'SOURCE_UNAVAILABLE'};
     const query=researchBrief(id,row);
     const checked=await runOfficeResearch(query,adapter,{search:async()=>[],open:async()=>[]});
     const unavailable=checked.queryFailures.length===checked.queries.length||(checked.openAttempted>0&&checked.opened===0);
     const revision=randomUUID();
     const candidates=unavailable?[]:checked.conceptReview.ideas.map(i=>({
       id:createHash('sha256').update(JSON.stringify([id,revision,i.id])).digest('hex'),
       name:i.name,evidence:i.comparables.map(c=>({url:c.url,itemReviews:c.itemReviews}))
     }));
     const report={researchDepth:scopeFor(id)?.researchDepth??null,queryCount:checked.queries.length,scope:scopeFor(id),contextSources:authority===confirmedLocalCapture?contextSources:[],revision,candidates,origin:'public-source',evidenceStatus:evidenceKinds.get(provenance)??'UNLABELED_ADAPTER_DATA',state:unavailable?'SOURCE_UNAVAILABLE':checked.conceptReview.ideas.length?'REVIEW_ONLY':'INSUFFICIENT',count:row.idea_count,opened:checked.opened,ideas:candidates.map(i=>i.name),sources:[...new Set([...checked.ranked,...checked.validation].map(x=>x.url))],observedAt:checked.observedAt};
     saveReport.run(id,JSON.stringify(report));
     return report;
   },
   selectPublic(params){
     if([...params.keys()].sort().join(',')!=='brief_id,lead,revision,token')return 400;
     const id=params.get('brief_id'),revision=params.get('revision'),lead=params.get('lead');
     db.exec('BEGIN IMMEDIATE');
     try{
       const row=currentReport.get(id),r=row?JSON.parse(row.report):null;
       if(r?.origin!=='public-source'||r.revision!==revision||r.state!=='REVIEW_ONLY'||!selectable(id,r).some(c=>c.id===lead))return 409;
       recordChoice.run(id,revision,lead);
       const result=findChoice.get(id,revision).lead_id===lead?303:409;
       db.exec('COMMIT');return result;
     }finally{if(db.isTransaction)db.exec('ROLLBACK')}
   },
   readPublicDecision(id){
     const row=currentReport.get(id),r=row?JSON.parse(row.report):null,c=decision(id,r);
     return c?{briefId:id,revision:r.revision,leadId:c.lead_id,planningStarted:false,buildAuthorized:false,publishAuthorized:false}:null;
   },
   readPublicPlannerPacket:id=>currentPacket(id),
   readPublicPlan:id=>planFor(currentPacket(id)),
   capturePublicPlan(params){
     if(params.getAll('requirement_trace').length>1)return 400;
     const keys=[...params.keys()].filter(k=>k!=='requirement_trace').sort().join(',');
     if(!['brief_id,expected_version,packet_id,scope,steps,tests,token,unknowns','brief_id,build_spec,expected_version,packet_id,scope,steps,tests,token,unknowns'].includes(keys))return 400;
     const raw=params.get('expected_version');
     if(!/^(0|[1-9][0-9]{0,5})$/.test(raw))return 400;
     const listOf=k=>params.get(k).split(/\r?\n/).map(x=>x.trim()).filter(Boolean);
     const draft={scope:params.get('scope').trim(),steps:listOf('steps'),acceptanceTests:listOf('tests'),unknowns:listOf('unknowns'),origin:'PRIVATE_MANUAL_DRAFT'};
     if(!draft.scope||draft.scope.length>600||[draft.steps,draft.acceptanceTests,draft.unknowns].some(a=>!a.length||a.length>12||a.some(x=>x.length>350)))return 400;
     const spec=params.get('build_spec')?.trim();
     if(spec){
       if(spec.length>1800)return 400;
       let parsed;
       try{parsed=JSON.parse(spec)}catch{return 400}
       if(!parsed||typeof parsed!=='object'||Array.isArray(parsed))return 400;
       draft.buildSpec=parsed;
     }
     db.exec('BEGIN IMMEDIATE');
     try{
       const packet=currentPacket(params.get('brief_id'));
       if(!packet||packet.packetId!==params.get('packet_id'))return 409;
       const trace=params.get('requirement_trace')?.trim();
       if(trace){try{draft.requirementTrace=parseRequirementTrace(trace,packet,draft.acceptanceTests)}catch{return 400}}
       const body=JSON.stringify(draft),old=latestPlan.get(packet.packetId),version=old?.version??0;
       if(old?.draft===body){db.exec('COMMIT');return 303}
       if(Number(raw)!==version)return 409;
       const hash=createHash('sha256').update(JSON.stringify([packet.packetId,version+1,draft])).digest('hex');
       addPlan.run(packet.packetId,version+1,hash,body);
       db.exec('COMMIT');return 303;
     }finally{if(db.isTransaction)db.exec('ROLLBACK')}
   },
   readPublicApproval:id=>approvalFor(planFor(currentPacket(id))),
   readPublicBuilderHandoff(id){
     const packet=currentPacket(id),plan=planFor(packet);
     return handoffFor(packet,plan,approvalFor(plan));
   },
   approvePublicPlan(params){
     if([...params.keys()].sort().join(',')!=='brief_id,confirm,packet_id,plan_hash,token,version'||params.get('confirm')!=='yes'||!(/^[1-9][0-9]{0,5}$/.test(params.get('version'))))return 400;
     const briefId=params.get('brief_id');
     db.exec('BEGIN IMMEDIATE');
     try{
       const p=planFor(currentPacket(briefId));
       if(!p||p.packetId!==params.get('packet_id')||p.version!==Number(params.get('version'))||p.planHash!==params.get('plan_hash'))return 409;
       if(!approvalFor(p)){
         const receipt={id:randomUUID(),briefId,packetId:p.packetId,version:p.version,planHash:p.planHash,approvedAt:new Date().toISOString(),mode:'PRIVATE_TEST_ONLY',buildAuthorized:false,buildStarted:false,publishAuthorized:false,spendAuthorized:false};
         addApproval.run(p.packetId,p.version,p.planHash,JSON.stringify(receipt));
       }
       db.exec('COMMIT');return 303;
     }finally{if(db.isTransaction)db.exec('ROLLBACK')}
   },
   runPrivateWorkbook(params){
     if([...params.keys()].sort().join(',')!=='brief_id,confirm,handoff_id,token'||params.get('confirm')!=='yes')return 400;
     db.exec('BEGIN IMMEDIATE');
     try{
       const handoff=currentHandoff(params.get('brief_id'));
       if(handoff.status!=='READY_FOR_PRIVATE_TEST_BUILDER'||handoff.spec.format!=='xlsx'||handoff.handoffId!==params.get('handoff_id'))return 409;
       const prior=workbookFor(handoff);
       if(prior){
         if(digest(prior.bytes)!==prior.sha256)return 409;
         db.exec('COMMIT');return 303;
       }
       const {bytes,qa}=buildAndVerifyWorkbook(handoff);
       if(!bytes.length||qa.status!=='PASS')return 422;
       storeWorkbook.run(handoff.handoffId,digest(bytes),bytes,JSON.stringify(qa));
       db.exec('COMMIT');return 303;
     }catch(e){console.error(e.message);return 503}
     finally{if(db.isTransaction)db.exec('ROLLBACK')}
   },
   readPrivateWorkbook:verifiedWorkbook,
   downloadPrivateWorkbook(params){
     if([...params.keys()].sort().join(',')!=='brief_id,handoff_id,sha256,token')return null;
     const workbook=verifiedWorkbook(params.get('brief_id'));
     return workbook&&workbook.handoffId===params.get('handoff_id')&&workbook.sha256===params.get('sha256')?workbook.bytes:null;
   },
   runPrivateStock(params){
     if([...params.keys()].sort().join(',')!=='brief_id,confirm,handoff_id,token'||params.get('confirm')!=='yes')return 400;
     db.exec('BEGIN IMMEDIATE');
     try{
       const h=currentHandoff(params.get('brief_id'));
       if(h.status!=='READY_FOR_PRIVATE_TEST_BUILDER'||h.spec.kind!=='offline-json-runner'||!h.spec.rows||h.handoffId!==params.get('handoff_id'))return 409;
       const prior=getStock.get(h.handoffId);
       if(prior){
         if(digest(prior.bytes)!==prior.sha256)return 409;
         db.exec('COMMIT');return 303;
       }
       const {bytes,qa}=buildAndVerifyStock(h);
       if(!bytes.length||qa.status!=='PASS')return 422;
       storeStock.run(h.handoffId,digest(bytes),bytes,JSON.stringify(qa));
       db.exec('COMMIT');return 303;
     }catch(e){console.error(e.message);return 503}
     finally{if(db.isTransaction)db.exec('ROLLBACK')}
   },
   readPrivateStock:verifiedStock,
   downloadPrivateStock(params){
     if([...params.keys()].sort().join(',')!=='brief_id,handoff_id,sha256,token')return null;
     const report=verifiedStock(params.get('brief_id'));
     return report&&report.handoffId===params.get('handoff_id')&&report.sha256===params.get('sha256')?report.bytes:null;
   },
   runPrivateAgent(params){
     if([...params.keys()].sort().join(',')!=='brief_id,confirm,handoff_id,token'||params.get('confirm')!=='yes')return 400;
     db.exec('BEGIN IMMEDIATE');
     try{
       const h=currentHandoff(params.get('brief_id'));
       if(h.status!=='READY_FOR_PRIVATE_TEST_BUILDER'||h.spec.kind!=='portable-agent-instructions'||h.spec.tools.length||h.handoffId!==params.get('handoff_id'))return 409;
       const prior=getAgent.get(h.handoffId);
       if(prior){
         if(digest(prior.bytes)!==prior.sha256)return 409;
         db.exec('COMMIT');return 303;
       }
       const {bytes,qa}=buildAndVerifyAgent(h);
       if(!bytes.length||qa.status!=='PASS')return 422;
       storeAgent.run(h.handoffId,digest(bytes),bytes,JSON.stringify(qa));
       db.exec('COMMIT');return 303;
     }catch(e){console.error(e.message);return 503}
     finally{if(db.isTransaction)db.exec('ROLLBACK')}
   },
   readPrivateAgent:verifiedAgent,
   downloadPrivateAgent(params){
     if([...params.keys()].sort().join(',')!=='brief_id,handoff_id,sha256,token')return null;
     const report=verifiedAgent(params.get('brief_id'));
     return report&&report.handoffId===params.get('handoff_id')&&report.sha256===params.get('sha256')?report.bytes:null;
   },
   runPrivatePdf(params){
     if([...params.keys()].sort().join(',')!=='brief_id,confirm,handoff_id,token'||params.get('confirm')!=='yes')return 400;
     db.exec('BEGIN IMMEDIATE');
     try{
       const h=currentHandoff(params.get('brief_id'));
       if(h.status!=='READY_FOR_PRIVATE_TEST_BUILDER'||h.spec.kind!=='private-labeled-pdf'||h.handoffId!==params.get('handoff_id'))return 409;
       const prior=getPdf.get(h.handoffId);
       if(prior){
         if(digest(prior.bytes)!==prior.sha256)return 409;
         db.exec('COMMIT');return 303;
       }
       const {bytes,qa}=buildAndVerifyPdf(h);
       if(!bytes.length||qa.status!=='PASS')return 422;
       storePdf.run(h.handoffId,digest(bytes),bytes,JSON.stringify(qa));
       db.exec('COMMIT');return 303;
     }catch(e){console.error(e.message);return 503}
     finally{if(db.isTransaction)db.exec('ROLLBACK')}
   },
   downloadPrivatePdf(params){
     if([...params.keys()].sort().join(',')!=='brief_id,handoff_id,sha256,token')return null;
     const report=verifiedPdf(params.get('brief_id'));
     return report&&report.handoffId===params.get('handoff_id')&&report.sha256===params.get('sha256')?report.bytes:null;
   },
   downloadSupportTriage(params){
     const issue=params.get('issue'),kind=params.get('kind'),id=params.get('brief_id');
     if([...params.keys()].sort().join(',')!=='brief_id,handoff_id,issue,kind,sha256,token'||!isSupportIssue(issue))return {status:400};
     const verify=verifiers.get(kind);
     if(!verify)return {status:409};
     db.exec('BEGIN');
     try{
       const file=verify(id),plan=verifiedContext(id,kind,file);
       if(!plan||file.handoffId!==params.get('handoff_id')||file.sha256!==params.get('sha256'))return {status:409};
       return {status:200,bytes:renderSupportTriage(kind,issue,file,plan)};
     }finally{db.exec('ROLLBACK')}
   },
   downloadMarketingDraft(params){
     const channel=params.get('channel'),kind=params.get('kind'),id=params.get('brief_id');
     if([...params.keys()].sort().join(',')!=='brief_id,channel,handoff_id,kind,sha256,token'||!isMarketingFormat(channel))return {status:400};
     const verify=verifiers.get(kind);
     if(!verify)return {status:409};
     db.exec('BEGIN');
     try{
       const file=verify(id),plan=verifiedContext(id,kind,file);
       if(!plan||file.handoffId!==params.get('handoff_id')||file.sha256!==params.get('sha256'))return {status:409};
       return {status:200,bytes:marketingDraft(kind,channel,file,plan)};
     }finally{db.exec('ROLLBACK')}
   },
   downloadHandoffDrafts(params,{pack=false}={}){
     if([...params.keys()].sort().join(',')!=='brief_id,handoff_id,kind,sha256,token')return null;
     const kind=params.get('kind'),verify=verifiers.get(kind);
     if(!verify)return null;
     db.exec('BEGIN');
     try{
       const file=verify(params.get('brief_id'));
       if(!file||file.handoffId!==params.get('handoff_id')||file.sha256!==params.get('sha256'))return null;
       const id=params.get('brief_id'),plan=verifiedContext(id,kind,file);
       if(!plan)return null;
       const report=renderHandoffDrafts(kind,file,plan,manualRecords(id,file,plan));
       return pack?buildReviewPack(kind,file,plan,report):report;
     }finally{db.exec('ROLLBACK')}
   },
   recordManualQa(params){
     if([...params.keys()].sort().join(',')!=='actual,brief_id,criterion,environment,expected,handoff_id,kind,outcome,plan_hash,record_version,sha256,token')return 400;
     const outcome=params.get('outcome'),rawIndex=params.get('criterion'),rawVersion=params.get('record_version');
     const notes=['environment','expected','actual'].map(k=>params.get(k).trim().replace(/\s+/g,' '));
     if(!['PASS','FAIL'].includes(outcome)||!(/^(?:[0-9]|1[01])$/).test(rawIndex)||
        !(/^(?:0|[1-9][0-9]{0,5})$/).test(rawVersion)||notes.some((x,i)=>!x||x.length>(i===0?250:500)))return 400;
     const id=params.get('brief_id'),kind=params.get('kind'),verify=verifiers.get(kind);
     if(!verify)return 409;
     db.exec('BEGIN IMMEDIATE');
     try{
       const file=verify(id),plan=verifiedContext(id,kind,file),index=Number(rawIndex);
       if(!plan||file.handoffId!==params.get('handoff_id')||file.sha256!==params.get('sha256')||
          plan.planHash!==params.get('plan_hash')||index>=plan.draft.acceptanceTests.length)return 409;
       const scope=manualScope(id,file,plan,index),prior=latestManual.get(scope),version=prior?.version??0;
       if(Number(rawVersion)!==version)return 409;
       addManual.run(scope,version+1,outcome,...notes);
       db.exec('COMMIT');return 303;
     }finally{if(db.isTransaction)db.exec('ROLLBACK')}
   },
   readResumeCheckpoint,
   downloadResumeCheckpoint(params){
     if([...params.keys()].sort().join(',')!=='brief_id,format,token'||params.get('format')!=='json')return null;
     const current=readResumeCheckpoint(params.get('brief_id'));
     return current?Buffer.from(JSON.stringify(current,null,2)+'\n'):null;
   },
   downloadStatusReceipt(params){
     if([...params.keys()].sort().join(',')!=='brief_id,token')return null;
     const id=params.get('brief_id');
     if(!/^[a-f0-9-]{36}$/.test(id))return null;
     db.exec('BEGIN');
     try{
       const row=briefWithReport.get(id);
       if(!row)return null;
       const v=briefView(row),[stage,label]=v.stage;
       const currentFile=v.artifact&&verifiedContext(id,v.artifactKind,v.artifact)?v.artifact:null;
       return Buffer.from([
         'Mabishion AI | Internal private status receipt',
         'Current snapshot only. Not an audit trail, buyer document or approval.',
         'Saved brief: '+oneLine(row.brief),
         'Brief ID: '+id,
         'Current stage: '+label,
         'Research depth: '+(scopeFor(id)?.researchDepth??'Not recorded'),
         'Next action: '+stageActions.get(stage),
         'Evidence: '+(v.report?.origin==='public-source'?evidenceCopy[evidenceStatus(v.report)]:
           v.report?'Owner-supplied evidence; not independently verified.':'Not recorded.'),
         ...shortlistReceipt(id,v.report),
         'Selected lead: '+(v.packet?oneLine(v.packet.candidateName):'None current'),
         'Plan: '+(v.savedPlan?'v'+v.savedPlan.version+' | SHA-256 '+v.savedPlan.planHash:'None current'),
         'Private test approval: '+(v.approved?'Recorded for current plan v'+v.approved.version:'Not recorded'),
         'Private QA: '+(currentFile?'PASS | '+v.artifactLabel+' | SHA-256 '+currentFile.sha256:
           (stage==='PRIVATE_QA_PASS'||stage==='PRIVATE_QA_NOT_CURRENT')?'Current exact QA proof not available':'Not run'),
         'Live release: BLOCKED',
         'No publication, spending or payment authorized.',
         ''
       ].join('\n'),'utf8');
     }finally{db.exec('ROLLBACK')}
   },
   locationForBrief(id){
     return briefIdOk(id)&&get.get(id)&&!newestIds.all().some(x=>x.id===id)?'/briefs?brief='+id:'/briefs';
   },
   dashboard(page=1){
     db.exec('BEGIN');
     try{
       const window=briefPage(page),{rows:recent,total}=window;
       const counts=new Map();
       let verifiedCount=0,unrun=0;
       const rows=recent.map(row=>{
         const view=briefView(row),[code,label]=view.stage;
         const item=counts.get(code)??{label:code==='PRIVATE_BUILD_BLOCKED'?'Private Builder blocked':label,n:0};
         item.n++;counts.set(code,item);
         let sub='';
         if(view.artifact){
           verifiedCount++;
           const exactPlan=verifiedContext(row.id,view.artifactKind,view.artifact);
           if(exactPlan){
             const pending=manualRecords(row.id,view.artifact,exactPlan).filter(x=>!x).length;
             unrun+=pending;
             sub=' · '+view.artifactLabel+' · '+pending+' acceptance criteria not run';
           }else sub=' · '+view.artifactLabel+' · acceptance evidence unavailable';
         }
         const anchor='brief-'+escape(row.id);
         const target=window.page===1?'/briefs#'+anchor:'/briefs?brief='+escape(row.id);
         return '<li data-brief-stage="'+code+'" data-brief-id="'+escape(row.id)+'"><a href="'+target+
           '">'+escape(row.brief)+'</a><br><code>'+escape(row.id)+'</code><p>'+escape(label+sub)+'</p><p>Next action: '+escape(stageActions.get(code))+'</p></li>';
       }).join('');
       const summary=[...counts.values()].map(({label,n})=>'<li>'+escape(label)+': '+n+'</li>').join('');
       return '<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">'+
         '<title>Mabishion · Private owner dashboard</title><style>body{font:17px/1.5 system-ui,sans-serif;background:#f2f3f0;color:#183024}main{max-width:760px;margin:36px auto;padding:18px}li{overflow-wrap:anywhere}a{color:#13533c}code{font-size:.8em}</style>'+
         '<main><h1>Private owner dashboard</h1><p>Release: BLOCKED. Read-only rehearsal results, not a production monitor.</p>'+
         '<p><a href="'+pageLink('/briefs',window.page)+'">Open Brief Inbox</a> · <a href="/office">Open fictional rehearsal</a></p>'+
         '<p>Showing '+recent.length+' of '+total+' private briefs (up to 40 per page). Counts below cover the briefs shown.</p>'+pagination('/desk',window)+
         '<h2>Current stages</h2><ul>'+summary+'</ul><p>QA-verified outputs: '+verifiedCount+' · Unrun acceptance criteria on those current outputs: '+unrun+'</p>'+
         (rows?'<h2>Private briefs</h2><ul>'+rows+'</ul>':'<p>No private briefs yet.</p>')+'</main></html>';
     }finally{db.exec('ROLLBACK')}
   },
   page(token,message='',options={}){
     const exact=options.id!==undefined;
     const single=exact&&briefIdOk(options.id)?briefWithReport.get(options.id):null;
     if(exact&&!single)return null;
     const window=exact?null:briefPage(options.page);
     const rows=(exact?[single]:window.rows).map(r=>{
       const {report,chosen,packet,savedPlan,approved,next,workbook,verified,reportFile,stock,agentFile,agent,pdfFile,pdf,stage,selectableLeads}=briefView(r);
       const status=report?(report.state==='SOURCE_UNAVAILABLE'?'Research source unavailable':report.ideas.length?'Evidence for review':'Insufficient evidence')+' · '+report.ideas.length+' of '+report.count+' leads':'Awaiting research · '+r.idea_count+' ideas requested';
       const recordedDepth=scopeFor(r.id)?.researchDepth;
       const depthLabel=recordedDepth?'<p>Research depth: '+escape(recordedDepth)+' (confirmed captures only).</p>':'';
       const notes=report?'<p>'+(report.origin==='public-source'?evidenceCopy[evidenceStatus(report)]:'Owner-supplied evidence; not independently verified.')+' No plan, approval or build was created by this evidence check.</p>':'';
       const items=report?.origin==='public-source'&&report.candidates?.length
         ? '<p>Review leads only. Buyer geography: unknown. Item sales: unknown.</p><ul>'+
           report.candidates.map(c=>'<li>'+escape(c.name)+'<ul>'+
             c.evidence.map(e=>'<li>'+escape(e.itemReviews)+' item review'+(e.itemReviews===1?'':'s')+
               ' · <code>'+escape(e.url)+'</code></li>').join('')+'</ul></li>').join('')+'</ul>'
         : report?.ideas.length?'<ul>'+report.ideas.map(i=>'<li>'+escape(i)+'</li>').join('')+'</ul>':'';
       const alternatives=report?.contextSources?.length?'<details><summary>Supplied context sources</summary><p>References and possible alternatives, not evidence of demand.</p>'+
         (report.contextSources.some(x=>x.signal==='OPERATOR_TAGGED_PROBLEM_REPORT')?'<p>These labels describe the supplied reports, not proof of purchases or willingness to pay.</p>':'')+
         contextGroups.map(([signal,label])=>{
           const items=report.contextSources.filter(source=>source.signal===signal);
           return items.length?'<h3>'+label+'</h3><ul>'+items.map(source=>'<li>'+escape(source.title)+' <code>'+escape(source.url)+'</code></li>').join('')+'</ul>':'';
         }).join('')+'</details>':'';
       const worksheet=savedPlan?.draft??{
         scope:'',
         steps:['Review the selected lead and map each proposed requirement to evidence.',
           'Choose one supported private output, or record why the requested output is not supported.',
           'Submit the edited plan for exact-version owner review.'],
         acceptanceTests:['Use one synthetic input and record the expected output before any private run.',
           'Confirm missing or invalid input fails safely.',
           'Confirm a changed plan needs fresh approval and no outbound action occurs.'],
         unknowns:['Which customer requirement is supported by the captured evidence, and which is still an assumption?',
           'Are the target environment, buyer demand and intended price verified? No.']
       };
       const traceMarkup=worksheet.requirementTrace?.length?'<h3>Requirements and checks</h3><ul>'+
         worksheet.requirementTrace.map(r=>'<li>'+escape(r.requirement)+' · '+(r.basis==='source'?
           'Linked source, not proof: <code>'+escape(r.sourceUrl)+'</code>':'Assumption to test')+
           '<br>Check '+r.testNumber+': '+escape(worksheet.acceptanceTests[r.testNumber-1])+'</li>').join('')+'</ul>':'';
       const draftForm=packet?'<details><summary>Planner worksheet · edit and save for review</summary>'+
         '<p>Selected lead: <strong>'+escape(packet.candidateName)+'</strong></p>'+
         '<p>Original brief: '+escape(packet.brief)+'</p><p>'+evidenceCopy[packet.evidenceStatus]+'</p>'+
         '<p>Enter a scope you can test. The worksheet does not choose a Builder or authorize a run.</p>'+
         (savedPlan?'<p>Plan v'+savedPlan.version+(approved?' has a private test approval.':' awaiting owner review. No build authorized.')+'</p>':'')+
         traceMarkup+
         '<form method="post" action="/brief-plan"><input type="hidden" name="token" value="'+escape(token)+
         '"><input type="hidden" name="brief_id" value="'+escape(r.id)+
         '"><input type="hidden" name="packet_id" value="'+escape(packet.packetId)+
         '"><input type="hidden" name="expected_version" value="'+(savedPlan?.version??0)+
         '"><label>Scope <textarea name="scope" maxlength="600" required>'+escape(worksheet.scope)+'</textarea></label>'+
         '<label>Steps, one per line <textarea name="steps" rows="4" required>'+escape(worksheet.steps.join('\n'))+'</textarea></label>'+
         '<label>Acceptance tests, one per line <textarea name="tests" rows="4" required>'+escape(worksheet.acceptanceTests.join('\n'))+'</textarea></label>'+
         '<label>Unknowns, one per line <textarea name="unknowns" rows="4" required>'+escape(worksheet.unknowns.join('\n'))+'</textarea></label>'+
         '<label>Optional private Builder spec (structured JSON, not instructions or code)<textarea name="build_spec" maxlength="1800">'+
         (worksheet.buildSpec?escape(JSON.stringify(worksheet.buildSpec)):'')+'</textarea></label>'+
         '<label>Requirement trace (optional JSON) <textarea name="requirement_trace" maxlength="16384" rows="4">'+
         escape(worksheet.requirementTrace?JSON.stringify(worksheet.requirementTrace,null,2):'')+'</textarea></label>'+
         '<p>Each row links a requirement to a numbered acceptance check. Mark assumptions explicitly; a source link is not proof.</p>'+
         '<button>Save private plan draft</button></form></details>':'';

       const runMarkup=verified
         ? '<p>Private workbook QA passed. SHA-256: '+verified.sha256+'</p><form action="/brief-download-workbook" method="post"><input type="hidden" name="token" value="'+escape(token)+'"><input type="hidden" name="brief_id" value="'+escape(r.id)+'"><input type="hidden" name="handoff_id" value="'+verified.handoffId+'"><input type="hidden" name="sha256" value="'+verified.sha256+'"><button>Download verified test workbook</button></form>'
         : next.status==='READY_FOR_PRIVATE_TEST_BUILDER'&&next.spec.format==='xlsx'&&!workbook
           ? '<form action="/brief-build-workbook" method="post"><input type="hidden" name="token" value="'+escape(token)+'"><input type="hidden" name="brief_id" value="'+escape(r.id)+'"><input type="hidden" name="handoff_id" value="'+next.handoffId+'"><label><input type="checkbox" name="confirm" value="yes" required> Run synthetic workbook build only</label><button>Run private workbook</button></form>':'';
       const stockMarkup=stock
         ? '<p>Private stock report QA passed. SHA-256: '+stock.sha256+'</p><form action="/brief-download-stock" method="post"><input type="hidden" name="token" value="'+escape(token)+'"><input type="hidden" name="brief_id" value="'+escape(r.id)+'"><input type="hidden" name="handoff_id" value="'+stock.handoffId+'"><input type="hidden" name="sha256" value="'+stock.sha256+'"><button>Download verified test stock report</button></form>'
         : next.status==='READY_FOR_PRIVATE_TEST_BUILDER'&&next.spec.kind==='offline-json-runner'&&next.spec.rows&&!reportFile
           ? '<form action="/brief-build-stock" method="post"><input type="hidden" name="token" value="'+escape(token)+'"><input type="hidden" name="brief_id" value="'+escape(r.id)+'"><input type="hidden" name="handoff_id" value="'+next.handoffId+'"><label><input type="checkbox" name="confirm" value="yes" required> Run synthetic stock report only</label><button>Run private stock report</button></form>':'';
       const agentMarkup=agent
         ? '<p>Private draft agent QA passed. SHA-256: '+agent.sha256+'</p><form action="/brief-download-agent" method="post"><input type="hidden" name="token" value="'+escape(token)+'"><input type="hidden" name="brief_id" value="'+escape(r.id)+'"><input type="hidden" name="handoff_id" value="'+agent.handoffId+'"><input type="hidden" name="sha256" value="'+agent.sha256+'"><button>Download verified draft agent</button></form>'
         : next.status==='READY_FOR_PRIVATE_TEST_BUILDER'&&next.spec.kind==='portable-agent-instructions'&&!agentFile
           ? '<form action="/brief-build-agent" method="post"><input type="hidden" name="token" value="'+escape(token)+'"><input type="hidden" name="brief_id" value="'+escape(r.id)+'"><input type="hidden" name="handoff_id" value="'+next.handoffId+'"><label><input type="checkbox" name="confirm" value="yes" required> Run scripted draft-only agent test</label><button>Package private draft agent</button></form>':'';
       const pdfMarkup=pdf
         ? '<p>Private PDF QA passed. SHA-256: '+pdf.sha256+'</p><form action="/brief-download-pdf" method="post"><input type="hidden" name="token" value="'+escape(token)+'"><input type="hidden" name="brief_id" value="'+escape(r.id)+'"><input type="hidden" name="handoff_id" value="'+pdf.handoffId+'"><input type="hidden" name="sha256" value="'+pdf.sha256+'"><button>Download verified private PDF</button></form>'
         : next.status==='READY_FOR_PRIVATE_TEST_BUILDER'&&next.spec.kind==='private-labeled-pdf'&&!pdfFile
           ? '<form action="/brief-build-pdf" method="post"><input type="hidden" name="token" value="'+escape(token)+'"><input type="hidden" name="brief_id" value="'+escape(r.id)+'"><input type="hidden" name="handoff_id" value="'+next.handoffId+'"><label><input type="checkbox" name="confirm" value="yes" required> Run synthetic PDF build only</label><button>Build a private PDF</button></form>':'';
       const handoffDrafts=verified?downloadDraftForm(token,r.id,'workbook',verified)+manualForms(token,r.id,'workbook',verified):
         stock?downloadDraftForm(token,r.id,'stock',stock)+manualForms(token,r.id,'stock',stock):agent?downloadDraftForm(token,r.id,'agent',agent)+manualForms(token,r.id,'agent',agent):pdf?downloadDraftForm(token,r.id,'pdf',pdf)+manualForms(token,r.id,'pdf',pdf):'';
       const proposal=savedPlan?.execution;
       const executionMarkup=proposal?.status==='PROPOSED'?
         '<p>Proposed test tool: '+escape(proposal.tool)+'. '+escape(proposal.input)+' → '+escape(proposal.output)+
         '. Private and offline. ₹0 upfront. No automatic runs; one saved result per approved plan. If it fails, stop and review. Evidence: '+escape(proposal.evidenceOwner)+'.</p>':
         proposal?'<p>No runnable test tool proposed yet ('+escape(proposal.status)+').</p>':'';
       const approvalMarkup=approved?'<p>Test approval recorded for plan v'+approved.version+'. Private scope only.</p>':
         savedPlan?'<form method="post" action="/brief-approve"><input type="hidden" name="token" value="'+escape(token)+'"><input type="hidden" name="brief_id" value="'+escape(r.id)+'"><input type="hidden" name="packet_id" value="'+escape(savedPlan.packetId)+'"><input type="hidden" name="plan_hash" value="'+escape(savedPlan.planHash)+'"><input type="hidden" name="version" value="'+savedPlan.version+'"><label><input type="checkbox" name="confirm" value="yes" required> I approve this exact version for the private test only</label><button>Record test approval</button></form>':'';
       const review=report?.origin==='public-source'&&report.state==='REVIEW_ONLY'&&report.revision
         ? chosen
           ? '<p>Owner selection recorded: '+escape(report.candidates.find(c=>c.id===chosen.lead_id)?.name??'')+'.</p>'+(packet? '<details><summary>Planner packet ready · agent not connected</summary><p>Evidence is not proof of demand. The packet itself does not authorize a build.</p><pre>'+escape(JSON.stringify(packet,null,2))+'</pre></details>':'')
           : !selectableLeads.length? '<p>Validate evidence before choosing a lead. No selection, plan or build is available.</p>' : '<p>Awaiting owner selection</p><form method="post" action="/brief-select"><input type="hidden" name="token" value="'+escape(token)+'"><input type="hidden" name="brief_id" value="'+escape(r.id)+'"><input type="hidden" name="revision" value="'+escape(report.revision)+'"><label>Choose a lead for later planning<select name="lead" required><option value="">Choose one</option>'+selectableLeads.map(c=>'<option value="'+escape(c.id)+'">'+escape(c.name)+'</option>').join('')+'</select></label><button>Record test selection</button></form>'
         :'';
       const evidenceRows=[1,2,3].map(i=>'<fieldset><legend>Source '+i+(i===1?' (required)':' (optional)')+'</legend>'+
         '<label>Source '+i+' HTTPS URL <input type="url" name="url_'+i+'" maxlength="800"'+(i===1?' required':'')+'></label>'+
         '<label>Source '+i+' title <input name="title_'+i+'" maxlength="250"'+(i===1?' required':'')+'></label>'+
         '<label>Source '+i+' copied evidence <textarea name="body_'+i+'" maxlength="6000" rows="3"'+(i===1?' required':'')+'></textarea></label></fieldset>').join('');
       const evidenceNotes='<details><summary>Add source notes without JSON</summary>'+
         '<p>Paste one to three sources already inspected. This form does not open websites. Keep customer data out.</p>'+
         '<form method="post" action="/brief-import-research"><input type="hidden" name="token" value="'+escape(token)+
         '"><input type="hidden" name="brief_id" value="'+escape(r.id)+'">'+
         '<label>Evidence type <select name="provenance" required><option value="">Choose one</option>'+
         '<option value="synthetic">Synthetic test evidence</option><option value="replayed-public">Copied public evidence (not verified live)</option></select></label>'+
         evidenceRows+'<label><input type="checkbox" name="confirm" value="yes" required> Replace this brief’s research and reset earlier selections and approvals</label>'+
         '<button>Save and check source notes</button></form></details>';
       const importForm='<details><summary>Import an offline research capture</summary>'+
         '<p>Brief ID: <code>'+escape(r.id)+'</code>. Paste the matching version 1 JSON capture. No website is contacted.</p>'+
         '<form method="post" action="/brief-import-research"><input type="hidden" name="token" value="'+escape(token)+
         '"><input type="hidden" name="brief_id" value="'+escape(r.id)+
         '"><label>Capture JSON <textarea name="capture" rows="5" maxlength="65536" required spellcheck="false"></textarea></label>'+
         '<label><input type="checkbox" name="confirm" value="yes" required> Replace this brief’s research and reset earlier selections and approvals</label>'+
         '<button>Import capture for this brief</button></form></details>';
       const receipt='<form method="post" action="/brief-status-receipt"><input type="hidden" name="token" value="'+escape(token)+
         '"><input type="hidden" name="brief_id" value="'+escape(r.id)+'"><button>Download private status receipt</button><button name="format" value="json">Download private resume checkpoint</button></form>';
       return '<li id="brief-'+escape(r.id)+'" data-brief-stage="'+stage[0]+'" data-brief-id="'+escape(r.id)+'"><p>'+escape(r.brief)+'</p><p><strong>'+escape(stage[1])+'</strong></p><small>'+status+'</small><p>Handoff scope: '+(scopeFor(r.id)?'Recorded separately':'Needs confirmation; scoped handoff blocked')+'</p>'+depthLabel+notes+items+alternatives+review+draftForm+executionMarkup+approvalMarkup+runMarkup+stockMarkup+agentMarkup+pdfMarkup+handoffDrafts+receipt+evidenceNotes+importForm+'<details><summary>Run private evidence check</summary><form method="post" action="/brief-research"><input type="hidden" name="token" value="'+escape(token)+'"><input type="hidden" name="brief_id" value="'+escape(r.id)+'"><p>Optional: enter a listing you already inspected. This check does not browse the web. Leave all fields blank to record that evidence is missing.</p><label>Listing URL <input type="url" name="url" maxlength="800"></label><label>Listing title <input name="title" maxlength="250"></label><label>Copied item-review evidence <textarea name="excerpt" maxlength="1800" rows="3"></textarea></label><button>Check evidence for this brief</button></form></details></li>';
     }).join('');
     return '<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Mabishion | Brief inbox</title><style>body{font:17px/1.5 system-ui,sans-serif;background:#f2f3f0;color:#183024}main{max-width:720px;margin:36px auto;padding:18px}label,textarea{display:block;margin:10px 0}textarea{width:95%;font:inherit}li{overflow-wrap:anywhere}li p{white-space:pre-wrap}</style><main><a href="/desk">Back to private owner dashboard</a><h1>Private brief inbox</h1><p>Save a new brief to research later. No shortlist, approval or build was created by submitting this form.</p>'+(message?'<p role="alert">'+escape(message)+'</p>':'')+'<form method="post" action="/briefs"><input type="hidden" name="token" value="'+escape(token)+'"><input type="hidden" name="key" value="'+randomUUID()+'"><label>What should the Office research?<textarea name="brief" required maxlength="1800" rows="5"></textarea></label><label>Number of ideas <input type="number" name="count" value="3" min="1" max="15" required></label><details><summary>Record buyer and private scope</summary><p>Fill all five fields to use this brief in a scoped handoff. Blank scope remains unknown. Scoped research accepts confirmed local captures only. Saving scope does not approve any build.</p><label>Seller country <select name="seller_country"><option value="">Not recorded</option><option value="India">India</option></select></label><label>Target buyer <input name="buyer" maxlength="200"></label><label>Target buyer market <select name="buyer_market"><option value="">Not recorded</option><option value="GLOBAL_FIRST">Global first</option><option value="INDIA_ONLY">India only</option><option value="INDIA_AND_GLOBAL">India and global</option></select></label><label>Upfront budget <select name="budget_inr"><option value="">Not recorded</option><option value="0">INR 0</option></select></label><label>Run mode <select name="run_mode"><option value="">Not recorded</option><option value="PRIVATE_ONLY">Private testing only</option></select></label><label>Research depth <select name="research_depth"><option value="">Not recorded</option><option value="quick">Quick</option><option value="standard">Standard</option><option value="deep">Deep</option></select></label><p>Depth changes analysis of confirmed captures, not the number of ideas or source access.</p></details><button>Save brief</button></form><h2>Saved briefs</h2>'+(exact?'<p><a href="/briefs">Back to latest briefs</a></p>':pagination('/briefs',window))+'<ul>'+rows+'</ul></main></html>';
   },
   close(){db.close()}
 };
}
