import {listingId} from './upstream-v6/evidence.mjs';

const dateOK=s=>typeof s==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(s)&&
  Number.isFinite(Date.parse(s))&&new Date(s).toISOString().slice(0,10)===s;
const safeUrl=raw=>{
  if(typeof raw!=='string'||raw.length>800)return null;
  try{const u=new URL(raw);if(u.protocol==='https:'&&!u.username&&!u.password&&!u.port){u.hash='';return u.href;}}catch{}
  return null;
};

// Accept only approved brief-specific, observed public page summaries.
// A price is an observation, not revenue; location is the storefront view.
export function reviewCompetitors(briefId,rows,{freeSearchChecked=false}={}){
  const paid=new Map(),free=new Map();
  let excluded=0;
  for(const row of Array.isArray(rows)?rows.slice(0,40):[]){
    const url=safeUrl(row?.url);
    if(typeof briefId!=='string'||!briefId.trim()||row?.briefId!==briefId||row.opened!==true||!url||
       !dateOK(row.observedOn)||typeof row.title!=='string'||!row.title.trim()){
      excluded++;continue;
    }
    const id=listingId(url), title=row.title.trim().slice(0,250);
    if(row.kind==='FREE_ALTERNATIVE'&&row.confirmedFree===true){
      if(!free.has(id))free.set(id,{id,title,url,observedOn:row.observedOn});
      continue;
    }
    if(row.kind!=='LISTED_OFFER'){excluded++;continue;}
    if(!paid.has(id))paid.set(id,{id,title,url,observedOn:row.observedOn,priceObservations:[],displayedReviews:null});
    const item=paid.get(id);
    if(Number.isSafeInteger(row.amountMinor)&&row.amountMinor>0&&typeof row.currency==='string'&&/^[A-Z]{3}$/.test(row.currency)){
      const view=typeof row.view==='string'&&row.view.trim()?row.view.trim().slice(0,80):'UNKNOWN';
      const p={amountMinor:row.amountMinor,currency:row.currency,view,observedOn:row.observedOn};
      if(!item.priceObservations.some(x=>JSON.stringify(x)===JSON.stringify(p)))item.priceObservations.push(p);
    }
    if(Number.isSafeInteger(row.displayedReviews)&&row.displayedReviews>=0)
      item.displayedReviews=Math.max(item.displayedReviews??0,row.displayedReviews);
  }
  const offers=[...paid.values()];
  const offersWithPrice=offers.filter(item=>item.priceObservations.length>0).length;
  const minimumOpenedOffers=5;
  const freeStatus=free.size?'FOUND':freeSearchChecked===true?'CHECKED_NONE_VERIFIED':'NOT_CHECKED';
  const missing=[
    ...(offers.length<minimumOpenedOffers?['MINIMUM_OPENED_OFFERS']:[]),
    ...(!offersWithPrice?['NO_QUALIFIED_LIST_PRICE']:[]),
    ...(freeStatus==='NOT_CHECKED'?['FREE_ALTERNATIVES_NOT_CHECKED']:[])
  ];
  const coverage={status:missing.length?'HOLD':'PASS_COMPARISON',minimumOpenedOffers,
    distinctOffers:offers.length,offersWithPrice,offersMissingPrice:offers.length-offersWithPrice,
    freeAlternatives:freeStatus,missing};
  return {briefId,status:paid.size?'COMPARISON_ONLY':'INSUFFICIENT_COMPARISON',offers,freeAlternatives:[...free.values()],excluded,coverage,
    buyerGeography:'UNKNOWN',paidOrders:'UNVERIFIED',selectionAuthorized:false,release:'BLOCKED'};
}
