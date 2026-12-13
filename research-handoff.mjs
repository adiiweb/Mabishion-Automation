import {createHash} from 'node:crypto';
import {researchReadback} from './research-readback.mjs';

// The trusted private dispatcher supplies public read permission. A saved brief
// alone does not grant it. This module never opens a network connection.
export function prepareResearchHandoff(db,briefId,{publicReadApproved,allowedHosts}={}){
  if(publicReadApproved!==true||!Array.isArray(allowedHosts)||!allowedHosts.length||allowedHosts.length>12||
     !allowedHosts.every(h=>typeof h==='string'&&/^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/.test(h))){
    return {status:'BLOCKED_SCOPE'};
  }
  const current=db.readScopedResumeCheckpoint(briefId);
  if(current.status!=='AVAILABLE_FOR_HANDOFF')return {status:'BLOCKED_BRIEF'};
  const c=current.checkpoint;
  if(c.stage!=='AWAITING_RESEARCH'||c.scope.budgetInr!==0||c.scope.runMode!=='PRIVATE_ONLY'||c.approval) {
    return {status:'BLOCKED_BRIEF'};
  }
  const policy=[...new Set(allowedHosts)].sort();
  const requestId=createHash('sha256').update(JSON.stringify([c.briefId,c.brief,c.scope,policy])).digest('hex');
  return {status:'AWAITING_PUBLIC_READBACK',requestId,briefId:c.briefId,topic:c.brief,allowedHosts:policy};
}

export async function finishResearchHandoff(db,request,policy,response){
  const current=prepareResearchHandoff(db,request?.briefId,policy);
  if(current.status!=='AWAITING_PUBLIC_READBACK'||current.requestId!==request?.requestId) {
    return {status:'BLOCKED_STALE_REQUEST'};
  }
  if(!response)return {status:'BLOCKED_SEARCH_UNAVAILABLE'};
  if(response.requestId!==current.requestId)return {status:'BLOCKED_WRONG_RESPONSE'};
  const record=researchReadback({briefId:current.briefId,allowedHosts:current.allowedHosts,
    checkedDate:response.checkedDate,found:response.found,opened:response.opened});
  if(record.status!=='CAPTURE_READY')return {status:record.status};
  const result=await db.importResearch(new URLSearchParams({
    brief_id:current.briefId,capture:JSON.stringify(record.capture),confirm:'yes',token:'private-dispatch'
  }));
  if(result!==303)return {status:'BLOCKED_IMPORT'};
  return {status:'CAPTURE_IMPORTED',opened:record.capture.pages.length,approval:null,release:'BLOCKED'};
}
