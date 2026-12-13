import {replaySyntheticOrder} from './private-order-replay.mjs';

// Builds an internal note from synthetic, validated evidence. No external calls.
export function privateSupportNote(input){
 const order=replaySyntheticOrder(input);
 let decision='NO_NEW_SUPPORT_ACTION', note='No confirmed support exception to act on.';
 if(order.payment==='FULLY_REFUNDED'){
   decision='KEEP_REFUNDED_ACCESS_CLOSED';
   note='The synthetic order was fully refunded. Do not restore access or create another refund.';
 }else if(order.download==='FAILED'){
   decision='REVIEW_DOWNLOAD_FAILURE';
   note='A download failure was recorded. Ask the operator to check the exact file and delivery evidence before any reply.';
 }else if(order.download==='UNCONFIRMED'){
   decision='WAIT_FOR_EVIDENCE';
   note='Download not confirmed. Wait for evidence; do not infer a delivery failure.';
 }
 return {decision,note:note+' Nothing was sent or refunded.', externalActions:false};
}
