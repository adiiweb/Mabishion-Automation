import test from 'node:test';
import assert from 'node:assert/strict';
import {replaySyntheticOrder} from './private-order-replay.mjs';
const ev=(id,kind,fields={})=>({id,kind,orderId:'SYN-01',...fields});
const paid=ev('e1','payment_confirmed',{amount:1200});
const pending=ev('e2','payout_pending');
const partial=ev('e3','refund_confirmed',{amount:300});
const full=ev('e4','refund_confirmed',{amount:900});
const run=(events,mode='PRIVATE_SYNTHETIC')=>replaySyntheticOrder({mode,orderId:'SYN-01',events});
test('paid and payout pending do not prove receipt, download or bank deposit',()=>{
 const r=run([paid,pending]);
 assert.deepEqual([r.payment,r.receipt,r.download,r.payout,r.entitlement],['PAID','UNCONFIRMED','UNCONFIRMED','PENDING','ACTIVE']);
 assert.equal(r.externalActions,false);
});
test('duplicate partial refund does not change totals; full refund revokes access only, preserving observed download',()=>{
 const a=run([paid,pending,partial,partial]);
 assert.deepEqual([a.refunded,a.duplicates,a.payment,a.entitlement,a.payout],[300,1,'PARTIALLY_REFUNDED','ACTIVE','PENDING']);
 const b=run([paid,pending,ev('ed','download_confirmed'),partial,full,full]);
 assert.deepEqual([b.refunded,b.duplicates,b.payment,b.entitlement,b.download,b.payout],[1200,1,'FULLY_REFUNDED','REVOKED','CONFIRMED','PENDING']);
});
test('refuses changed duplicate, mismatched order, overshoot and live mode',()=>{
 assert.throws(()=>run([paid,partial,{...partial,amount:500}]),/conflicting event/);
 assert.throws(()=>run([paid,{...pending,orderId:'SYN-02'}]),/invalid event/);
 assert.throws(()=>run([paid,ev('bad','refund_confirmed',{amount:1201})]),/refund/);
 assert.throws(()=>run([paid],'LIVE'),/synthetic only/);
});
