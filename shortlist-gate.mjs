// The caller supplies scoped owner-reviewed inputs, not seller marketing
// claims. This module does not verify transactions or grant authority.
export function shortlistGate({briefId,candidateId,targetCountries,comparison,signals},{approvedPaidSources=[]}={}){
  const guards={selected:false,planningAuthorized:false,buildAuthorized:false,release:'BLOCKED'};
  if(typeof briefId!=='string'||!briefId.trim()||typeof candidateId!=='string'||!candidateId.trim()||
     comparison?.briefId!==briefId||comparison.coverage?.status!=='PASS_COMPARISON'||
     !Array.isArray(comparison.offers)||!Array.isArray(targetCountries)||!targetCountries.length||
     !targetCountries.every(x=>typeof x==='string'&&/^[A-Z]{2}$/.test(x)))
      return {...guards,status:'HOLD_COMPARISON',missing:['EXACT_SCOPED_COMPARISON_REQUIRED']};
  const facts=(Array.isArray(signals)?signals.slice(0,100):[]).filter(row=>
    row?.briefId===briefId&&row.candidateId===candidateId&&row.verified===true&&row.synthetic===false);
  const paid=facts.some(x=>x.kind==='VERIFIED_PAID_ITEM'&&targetCountries.includes(x.buyerCountry)&&approvedPaidSources.includes(x.source));
  const distinct=facts.some(x=>x.kind==='VERIFIED_DISTINCT_BUYER_OUTCOME'&&typeof x.comparedUrl==='string'&&
    comparison.offers.some(offer=>offer?.url===x.comparedUrl));
  const missing=[...(paid?[]:['NO_VERIFIED_PAID_DEMAND_IN_SCOPE']),...(distinct?[]:['NO_VERIFIED_DISTINCT_OUTCOME'])];
  return {...guards,status:missing.length?'VALIDATE':'ELIGIBLE_FOR_OWNER_REVIEW',missing};
}
