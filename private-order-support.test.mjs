import test from 'node:test';
import assert from 'node:assert/strict';
import {privateSupportNote} from './private-order-support.mjs';
const orderId='SYN-01';
const event=(id,kind,extra={})=>({id,kind,orderId,...extra});
const pay=event('p','payment_confirmed',{amount:1200});
const failed=event('d','download_failed');
const run=(events,mode='PRIVATE_SYNTHETIC')=>privateSupportNote({mode,orderId,events});
test('confirmed download failure calls for human review, not resending or refunding',()=>{
 const r=run([pay,failed,event('q','payout_pending')]);
 assert.equal(r.decision,'REVIEW_DOWNLOAD_FAILURE');
 assert.match(r.note,/check the exact file/i);
 assert.match(r.note,/Nothing was sent or refunded/);
 assert.equal(r.externalActions,false);
});
test('unknown download is not called a failure and does not trigger a support action',()=>{
 const r=run([pay,event('q','payout_pending')]);
 assert.equal(r.decision,'WAIT_FOR_EVIDENCE');
 assert.match(r.note,/Download not confirmed/);
});
test('full refund takes precedence over an earlier failure and access is not restored',()=>{
 const r=run([pay,failed,event('r','refund_confirmed',{amount:1200})]);
 assert.equal(r.decision,'KEEP_REFUNDED_ACCESS_CLOSED');
 assert.match(r.note,/Do not restore access/);
 assert.throws(()=>run([pay],'LIVE'),/synthetic only/);
});
