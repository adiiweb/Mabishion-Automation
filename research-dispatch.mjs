import {openSync,closeSync,unlinkSync,fstatSync,lstatSync} from 'node:fs';
import {prepareResearchHandoff,finishResearchHandoff} from './research-handoff.mjs';

// lockFile is a fixed private operator-controlled path shared by workers of
// one database. A previous interrupted run reserves it until safely reviewed.
export async function dispatchPrivateResearch({db,briefId,policy,lockFile,readPublic}){
  if(typeof readPublic!=='function')return {status:'BLOCKED_SEARCH_UNAVAILABLE'};
  let fd;
  try {fd=openSync(lockFile,'wx',0o600);}
  catch(error){
    if(error?.code==='EEXIST')return {status:'BUSY_OR_INTERRUPTED'};
    return {status:'BLOCKED_LOCK_UNAVAILABLE'};
  }
  try {
    const request=prepareResearchHandoff(db,briefId,policy);
    if(request.status!=='AWAITING_PUBLIC_READBACK')return {status:request.status};
    let returned;
    try {returned=await readPublic({topic:request.topic,allowedHosts:[...request.allowedHosts]});}
    catch {return {status:'BLOCKED_SEARCH_UNAVAILABLE'};}
    if(!returned||typeof returned!=='object'||Array.isArray(returned))return {status:'BLOCKED_SEARCH_UNAVAILABLE'};
    return await finishResearchHandoff(db,request,policy,{...returned,requestId:request.requestId});
  } finally {
    try {
      const held=fstatSync(fd), current=lstatSync(lockFile,{throwIfNoEntry:false});
      if(current&&held.dev===current.dev&&held.ino===current.ino)unlinkSync(lockFile);
    } finally {closeSync(fd);}
  }
}
