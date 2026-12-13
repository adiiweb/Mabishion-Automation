// Private, synthetic, in-memory replay for a one-time digital download. No I/O.
const kinds=new Set(['payment_confirmed','receipt_confirmed','download_confirmed','download_failed','payout_pending','payout_received','refund_confirmed']);
export function replaySyntheticOrder({mode,orderId,events}){
 if(mode!=='PRIVATE_SYNTHETIC'||!/^SYN-[A-Z0-9-]+$/.test(orderId)||!Array.isArray(events))throw Error('synthetic only');
 const seen=new Map();
 const result={payment:'UNCONFIRMED',receipt:'UNCONFIRMED',download:'UNCONFIRMED',payout:'UNCONFIRMED',entitlement:'UNCONFIRMED',charged:0,refunded:0,duplicates:0,externalActions:false};
 for(const e of events){
   if(!e||e.orderId!==orderId||typeof e.id!=='string'||!e.id||!kinds.has(e.kind))throw Error('invalid event');
   const hasAmount=e.kind==='payment_confirmed'||e.kind==='refund_confirmed';
   const keys=Object.keys(e).sort().join(',');
   if(keys!==(hasAmount?'amount,id,kind,orderId':'id,kind,orderId')||(hasAmount&&(!Number.isSafeInteger(e.amount)||e.amount<=0)))throw Error('invalid event');
   const identity=JSON.stringify([e.kind,e.amount??null,e.orderId]);
   if(seen.has(e.id)){
     if(seen.get(e.id)!==identity)throw Error('conflicting event');
     result.duplicates++;
     continue;
   }
   seen.set(e.id,identity);
   switch(e.kind){
     case 'payment_confirmed':
       if(result.charged)throw Error('second payment cannot replace the original');
       result.charged=e.amount; result.payment='PAID'; result.entitlement='ACTIVE'; break;
     case 'receipt_confirmed': result.receipt='CONFIRMED'; break;
     case 'download_confirmed': result.download='CONFIRMED'; break;
     case 'download_failed': if(result.download!=='CONFIRMED')result.download='FAILED'; break;
     case 'payout_pending': if(result.payout!=='RECEIVED')result.payout='PENDING'; break;
     case 'payout_received': result.payout='RECEIVED'; break;
     case 'refund_confirmed':
       if(!result.charged||e.amount>result.charged-result.refunded)throw Error('refund exceeds the recorded payment');
       result.refunded+=e.amount;
       const fully=result.refunded===result.charged;
       result.payment=fully?'FULLY_REFUNDED':'PARTIALLY_REFUNDED';
       if(fully)result.entitlement='REVOKED';
       break;
   }
 }
 return result;
}
