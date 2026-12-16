import fs from 'node:fs';

const app=fs.readFileSync(new URL('../src/app.js',import.meta.url),'utf8');
for(const token of [
  'selectedTicket:null','messages:[]','pos-support-reply-form','data-pos-support-open',
  'data-pos-support-back','data-pos-support-resolve','loadPosSupportConversation',
  "action:'get_ticket'","action:'reply'","action:'resolve'",
  'replyPosSupportConversation','resolvePosSupportConversation'
]) {
  if(!app.includes(token)) throw new Error('Missing POS support conversation token: '+token);
}
console.log('POS support conversation lifecycle OK');

// A pilot can still list/read prior support requests, but must not request AI analysis.
const {default:vm}=await import('node:vm');
const assert=(await import('node:assert/strict')).default;
const context=vm.createContext({supportFunction:()=>assert.fail('support must not be called without AI opt-in')});
const section=app.slice(app.indexOf('const optionalPosAiEnabled='),app.indexOf('function bindPosSupport('));
vm.runInContext(section,context);
assert.equal(await context.submitPosSupportTicket({}),undefined);
assert.equal(await context.replyPosSupportConversation({}),undefined);
console.log('POS pilot support write paths are off unless explicitly enabled');
