export const captureBytesLimit=64*1024;

export function parseResearchCapture(raw,id){
 if(typeof raw!=='string'||Buffer.byteLength(raw,'utf8')>captureBytesLimit)throw Error('Capture exceeds 64 KiB.');
 const record=JSON.parse(raw);
 if(record?.version!==1||!['synthetic','replayed-public'].includes(record.provenance))throw Error('Capture version or provenance is not supported.');
 if(record.briefId!==id)throw Error('Capture does not match this brief.');
 if(!Array.isArray(record.pages)||!record.pages.length||record.pages.length>20)throw Error('Include 1 to 20 captured pages.');
 const seen=new Set();
 const pages=record.pages.map(row=>{
   const {url,title,body,contextKind}=row??{};
   if(contextKind!==undefined&&!["problem-report","alternative"].includes(contextKind))throw Error("Unknown context annotation.");
   if(typeof url!=='string'||url.length>800||typeof title!=='string'||!title.trim()||title.length>250||
      typeof body!=='string'||!body.trim()||body.length>6000)throw Error('Invalid capture page.');
   const parsed=new URL(url);
   if(parsed.protocol!=='https:'||parsed.username||parsed.password||seen.has(parsed.href))throw Error('Capture URLs must be distinct HTTPS source URLs without credentials.');
   seen.add(parsed.href);
   return {url:parsed.href,title,body,page:true,...(contextKind?{contextKind}:{})};
 });
 return {provenance:record.provenance,pages};
}

export function captureAdapter(capture){
 return {
   search:async()=>capture.pages.map(({url})=>({url})),
   open:async urls=>capture.pages.filter(page=>urls.includes(page.url))
 };
}

const evidenceNoteFields=['brief_id','confirm','provenance','token',
 ...[1,2,3].flatMap(i=>['url_'+i,'title_'+i,'body_'+i])].sort().join(',');

export function parseEvidenceNotes(params,id){
 if([...params.keys()].sort().join(',')!==evidenceNoteFields||params.get('confirm')!=='yes'||params.get('brief_id')!==id)throw Error('Incomplete evidence notes form.');
 const pages=[];
 for(let i=1;i<=3;i++){
   const [url,title,body]=['url','title','body'].map(field=>params.get(field+'_'+i).trim());
   if(i>1&&!url&&!title&&!body)continue;
   if(!url||!title||!body)throw Error('Every filled source requires a URL, title and note.');
   pages.push({url,title,body});
 }
 return parseResearchCapture(JSON.stringify({version:1,briefId:id,provenance:params.get('provenance'),pages}),id);
}
