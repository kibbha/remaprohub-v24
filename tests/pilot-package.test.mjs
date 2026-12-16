import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {pilotRuntime,pilotConnectPolicy,packagePilot} from '../scripts/package-pilot.mjs';

const demo=pilotRuntime({
  SUPABASE_URL:'https://gkbzawjlmwjweuqckuxm.supabase.co',
  SUPABASE_PUBLISHABLE_KEY:'sb_publishable_production_ignored',
  REVENUECAT_ANDROID_API_KEY:'ignored'
});
assert.deepEqual(demo,{origin:'',key:'',mode:'demo'});
const stage='https://abcdefghijklmnopqrst.supabase.co';
const stageEnv={REMAPRO_STAGING_SUPABASE_URL:stage,REMAPRO_STAGING_SUPABASE_PUBLISHABLE_KEY:'sb_publishable_example'};
assert.equal(pilotRuntime(stageEnv).mode,'recette');
assert.throws(()=>pilotRuntime({...stageEnv,REMAPRO_STAGING_SUPABASE_URL:'https://gkbzawjlmwjweuqckuxm.supabase.co'}),/production/);
assert.throws(()=>pilotRuntime({...stageEnv,REMAPRO_STAGING_SUPABASE_PUBLISHABLE_KEY:'sb_secret_example'}),/clé publique/);
assert.throws(()=>pilotRuntime({...stageEnv,REMAPRO_STAGING_SUPABASE_URL:stage+'/not-the-origin'}),/URL de recette/);
assert.throws(()=>pilotRuntime({REMAPRO_STAGING_SUPABASE_URL:stage}),/ensemble/);
assert.throws(()=>pilotConnectPolicy('<html></html>'),/connect-src/);
const sample=`<meta http-equiv="Content-Security-Policy" content="default-src 'self'; connect-src 'self' https://gkbzawjlmwjweuqckuxm.supabase.co; font-src 'self'">`;
assert.match(pilotConnectPolicy(sample),/connect-src 'self'; font-src/);
assert.match(pilotConnectPolicy(sample,stage),/connect-src 'self' https:\/\/abcdefghijklmnopqrst\.supabase\.co wss:\/\/abcdefghijklmnopqrst\.supabase\.co;/);
const out=await packagePilot({env:{}});
const read=name=>readFile(out.target+'/'+name,'utf8');
const config=await read('runtime-config.js'),index=await read('index.html'),worker=await read('sw.js');
assert.match(config,/REMAPRO_PILOT_MODE=true;/);
assert.match(config,/REMAPRO_OPTIONAL_AI_ENABLED=false;/);
assert.match(config,/REMAPRO_SUPABASE_URL="";/);
assert.match(config,/REMAPRO_REVENUECAT_ANDROID_API_KEY="";/);
assert.doesNotMatch(config+index,/gkbzawjlmwjweuqckuxm/);
assert.match(worker,/const CACHE='remapro(?:hub|-pos)-pilot-[a-f0-9]{16}'/);
assert.ok((await read('src/app.js')).length>10000);
const second=await packagePilot({env:{}});
assert.equal(await readFile(second.target+'/sw.js','utf8'),worker,'identical content must retain its cache identity');
console.log('Pilot package: no production, no AI/billing keys, deterministic isolated cache');
