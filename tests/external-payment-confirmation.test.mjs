import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import {requiresExternalSettlementConfirmation} from '../src/payment-policy.js';

assert.equal(requiresExternalSettlementConfirmation('card'),true);
assert.equal(requiresExternalSettlementConfirmation('twint'),true);
assert.equal(requiresExternalSettlementConfirmation('cash'),false);
assert.equal(requiresExternalSettlementConfirmation('voucher'),false);
assert.equal(requiresExternalSettlementConfirmation('invoice'),false);

const code=fs.readFileSync(new URL('../src/app.js',import.meta.url),'utf8');
function section(start,end){
  const i=code.indexOf(start),j=code.indexOf(end,i+start.length);
  assert.ok(i>=0&&j>i,'missing POS handler '+start);
  return code.slice(i,j);
}
const helper=section('async function confirmExternalManualSettlement(', 'function operatorSessionUsable(');
let onlineTerminal=false,decisions=[],alerts=[],checkouts=[],intents=[],prompts=[];
const state={posSettings:{payments:{}},bootstrap:{capabilities:{paymentProviders:false}}};
const ctx=vm.createContext({
  state,requiresExternalSettlementConfirmation,
  connectedTerminal:()=>onlineTerminal?{id:'terminal'}:null,
  uiAlert:message=>alerts.push(message),
  uiConfirm:async opts=>{prompts.push(opts);return decisions.shift()??true},
  checkout:async method=>{if(await ctx.confirmExternalManualSettlement(method,'',42.5))checkouts.push(method);return method},
  money:amount=>amount.toFixed(2)+' CHF',
  startTerminalPayment:async(method,terminal)=>{intents.push(method);return terminal},
  paymentAllowed:()=>true,t:k=>k
});
vm.runInContext(helper,ctx);
assert.equal(await ctx.confirmExternalManualSettlement('cash'),true);
assert.equal(prompts.length,0,'cash must not demand an external-terminal confirmation');
decisions=[false];assert.equal(await ctx.confirmExternalManualSettlement('card','Part 1'),false);
assert.equal(prompts.length,1);assert.ok(prompts[0].message.includes('Part 1'));
decisions=[true];assert.equal(await ctx.confirmExternalManualSettlement('twint','Personne 2'),true);
assert.equal(prompts.length,2);
decisions=[false];await ctx.payByMethod('card');
assert.equal(checkouts.length,0,'a declined manual card confirmation must not settle an order');
decisions=[true];await ctx.payByMethod('twint');
assert.deepEqual(checkouts,['twint']);
onlineTerminal=true;state.bootstrap.capabilities.paymentProviders=true;
assert.equal(await ctx.confirmExternalManualSettlement('card','Personne 1'),false);
assert.equal(alerts.length,1,'split card settlement must be blocked when an integrated terminal is present');
await ctx.payByMethod('card');
assert.deepEqual(intents,['card'],'standard payment must instead use the integrated provider intent');
assert.deepEqual(checkouts,['twint'],'integrated path must not mark a manual card payment');

assert.ok(prompts.at(-1).message.includes('42.50 CHF'),'the exact amount is visible');
const direct=section('async function checkout(', 'function syncActionLabel(');
const actual=vm.createContext({
  state:{posSettings:{},restaurant:{id:'r'},cashSession:{status:'open'},cart:[{qty:2,price:20}]},
  requireOperatorPermission:()=>true,paymentAllowed:()=>true,expiredServiceContinuity:()=>false,
  standardPaymentBlocked:()=>false,askTip:async()=>2.5,cartTotal:()=>40,
  confirmExternalManualSettlement:async(...args)=>{assert.deepEqual(args,['card','',42.5]);return false},
  ensureDevice:async()=>assert.fail('declined confirmation must not touch device or queue')
});
vm.runInContext(direct,actual);await actual.checkout('card');
assert.equal(actual.state.cart.length,1,'declining keeps the active cart');
const allocated=section('async function settleAllocatedSplit(', 'async function openAllocatedSplit(');
let noticed=0;
const submit={disabled:false};
const alloc=vm.createContext({collectAllocatedGroups:()=>[{method:'card'}],paymentAllowed:()=>true,state:{posSettings:{}},
  requiresExternalSettlementConfirmation,uiAlert:()=>noticed++,t:k=>k,
  document:{querySelector:()=>({querySelector:()=>submit})},ensureDevice:async()=>assert.fail('batch card cannot submit')});
vm.runInContext(allocated,alloc);await alloc.settleAllocatedSplit({});assert.equal(noticed,1);
const progressive=section('async function openProgressivePayment(', 'async function splitCheckout(');
assert.ok(progressive.includes('await confirmExternalManualSettlement(method,label,amount+tip)'));
assert.ok(progressive.indexOf('confirmExternalManualSettlement')<progressive.indexOf("action:'pay_allocated_group'"));
assert.ok(progressive.indexOf("modal.dataset.paymentInFlight='true'")<progressive.indexOf('confirmExternalManualSettlement'));
const split=section('async function splitCheckout(', 'async function refundReceipt(');
assert.ok(split.indexOf('payments.some(p=>requiresExternalSettlementConfirmation')<split.indexOf("queuedItem('settle_open_order_split'"));
console.log('Manual POS: amounts, integration routing, cancellation and progressive-only external shares passed');
