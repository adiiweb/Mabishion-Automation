import {parseResearchCapture} from './research-capture.mjs';

const cleanUrl = raw => {
  if (typeof raw !== 'string' || raw.length > 800) return;
  try {
    const u=new URL(raw);
    if (u.protocol==='https:'&&!u.username&&!u.password&&!u.port) {
      u.hash='';
      return u;
    }
  } catch {}
};

export function researchReadback({briefId,checkedDate,allowedHosts,found,opened}) {
  const holds = {buyerGeography:'UNKNOWN',paidDemand:'UNVERIFIED',selectionAuthorized:false};
  if (typeof briefId!=='string'||!briefId.trim()||!/^\d{4}-\d{2}-\d{2}$/.test(checkedDate)||
      !Array.isArray(allowedHosts)||!allowedHosts.length||!Array.isArray(found)||!Array.isArray(opened)) {
    return {...holds,status:'BLOCKED_SCOPE'};
  }
  const seen=new Set();
  const candidates=new Set(found.slice(0,20).map(raw=>cleanUrl(raw)?.href).filter(Boolean));
  const pages=[];
  for (const row of opened.slice(0,20)) {
    const u=cleanUrl(row?.url);
    if (!u||!allowedHosts.includes(u.hostname)||!candidates.has(u.href)||seen.has(u.href)||row.state!=='OPENED') continue;
    if (typeof row.title!=='string'||!row.title.trim()||typeof row.summary!=='string'||!row.summary.trim()) continue;
    seen.add(u.href);
    pages.push({url:u.href,title:row.title.trim().slice(0,250),body:`Public source readback ${checkedDate}. Context only, not paid demand. ${row.summary.trim().slice(0,1000)}`});
    if(pages.length===3) break;
  }
  if (!pages.length) return {...holds,status:'BLOCKED_NO_OPEN_SOURCES'};
  const capture={version:1,briefId,provenance:'replayed-public',pages};
  parseResearchCapture(JSON.stringify(capture),briefId);
  return {...holds,status:'CAPTURE_READY',capture};
}
