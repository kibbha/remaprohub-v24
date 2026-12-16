import {cp,mkdir,mkdtemp,readdir,readFile,rm,writeFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';

const ROOT=fileURLToPath(new URL('../',import.meta.url));
const KNOWN_PRODUCTION_REF='gkbzawjlmwjweuqckuxm';

export function pilotRuntime(env={}){
  const url=String(env.REMAPRO_STAGING_SUPABASE_URL||'').trim();
  const key=String(env.REMAPRO_STAGING_SUPABASE_PUBLISHABLE_KEY||'').trim();
  if(Boolean(url)!==Boolean(key))throw Error('Indiquez ensemble l’URL et la clé publique du projet de recette.');
  if(!url)return {origin:'',key:'',mode:'demo'};
  const match=url.match(/^https:\/\/([a-z0-9]{20})\.supabase\.co\/?$/);
  if(!match)throw Error('URL de recette attendue : https://<référence-du-projet>.supabase.co');
  if(match[1]===KNOWN_PRODUCTION_REF)throw Error('La production est interdite dans un paquet pilote.');
  if(!/^sb_publishable_[A-Za-z0-9_-]+$/.test(key))throw Error('Seule une clé publique sb_publishable_… est autorisée.');
  return {origin:'https://'+match[1]+'.supabase.co',key,mode:'recette'};
}

export function pilotConnectPolicy(html,origin=''){
  let count=0;
  const allowed=origin?"'self' "+origin+' '+origin.replace(/^https:/,'wss:'):"'self'";
  const result=html.replace(/(<meta\b[^>]*http-equiv="Content-Security-Policy"[^>]*content=")([^"]*)"/i,(_all,prefix,policy)=>{
    const patched=policy.replace(/(^|;\s*)connect-src\s+[^;]+/i,(_entry,separator)=>{
      count++;
      return separator+'connect-src '+allowed;
    });
    return prefix+patched+'"';
  });
  if(count!==1)throw Error('Directive connect-src du point d’entrée introuvable.');
  return result;
}

function runtimeSource({origin,key}){
  const flags={
    REMAPRO_PILOT_MODE:true,
    REMAPRO_OPTIONAL_AI_ENABLED:false,
    REMAPRO_SUPABASE_URL:origin,
    REMAPRO_SUPABASE_PUBLISHABLE_KEY:key,
    REMAPRO_REVENUECAT_ANDROID_API_KEY:''
  };
  return Object.entries(flags).map(([key,value])=>'globalThis.'+key+'='+JSON.stringify(value)+';').join('\n')+'\n';
}

async function copyTree(from,to){
  await cp(from,to,{recursive:true,force:true});
}
async function runtimeFiles(dir,prefix=''){
  const entries=await readdir(dir,{withFileTypes:true});
  return (await Promise.all(entries.map(entry=>{
    const path=join(dir,entry.name),name=prefix+entry.name;
    return entry.isDirectory()?runtimeFiles(path,name+'/'):Promise.resolve([[name,path]]);
  }))).flat();
}

export async function packagePilot({root=ROOT,env=process.env}={}){
  const config=pilotRuntime(env);
  const {name}=JSON.parse(await readFile(join(root,'package.json'),'utf8'));
  const variant=name==='remapro-hub'?'hub':name==='remapro-pos'?'pos':'';
  if(!variant)throw Error('Ce script attend le dépôt ReMaPro Hub ou POS.');
  const work=await mkdtemp(join(tmpdir(),'remapro-pilot-'));
  try{
    await copyTree(join(root,'src'),join(work,'src'));
    await mkdir(join(work,'scripts'),{recursive:true});
    if(variant==='hub'){
      await copyTree(join(root,'app'),join(work,'app'));
      await cp(join(root,'scripts/package-web.mjs'),join(work,'scripts/package-web.mjs'));
      await writeFile(join(work,'app/runtime-config.js'),runtimeSource(config));
      const index=join(work,'app/index.html');
      await writeFile(index,pilotConnectPolicy(await readFile(index,'utf8'),config.origin));
      execFileSync(process.execPath,['scripts/package-web.mjs'],{cwd:work,stdio:'inherit'});
    }else{
      for(const file of ['index.html','customer-display.html','manifest.webmanifest','sw.js'])await cp(join(root,file),join(work,file));
      await copyTree(join(root,'assets'),join(work,'assets'));
      await cp(join(root,'scripts/prepare-web.mjs'),join(work,'scripts/prepare-web.mjs'));
      await writeFile(join(work,'runtime-config.js'),runtimeSource(config));
      const index=join(work,'index.html');
      await writeFile(index,pilotConnectPolicy(await readFile(index,'utf8'),config.origin));
      execFileSync(process.execPath,['scripts/prepare-web.mjs'],{cwd:work,stdio:'inherit'});
    }
    const app=join(work,'app'),files=(await runtimeFiles(app)).sort(([a],[b])=>a.localeCompare(b)),hash=createHash('sha256');
    for(const [name,path] of files){
      if(name==='sw.js')continue;
      const bytes=await readFile(path);
      if(/\.(?:html|js|json)$/i.test(name)&&bytes.includes(Buffer.from(KNOWN_PRODUCTION_REF)))throw Error('Référence interdite dans le paquet : '+name);
      hash.update(name).update('\0').update(createHash('sha256').update(bytes).digest());
    }
    const sw=join(app,'sw.js'),cache='remapro'+(variant==='hub'?'hub':'-pos')+'-pilot-'+hash.digest('hex').slice(0,16);
    const swText=await readFile(sw,'utf8');
    if(!/const CACHE='[^']+';/.test(swText))throw Error('Nom de cache du service worker introuvable.');
    await writeFile(sw,swText.replace(/const CACHE='[^']+';/,"const CACHE='"+cache+"';"));
    const target=join(root,'dist/pilot-web');
    await mkdir(join(root,'dist'),{recursive:true});
    await rm(target,{recursive:true,force:true});
    await copyTree(app,target);
    console.log('ReMaPro '+variant.toUpperCase()+' : paquet '+config.mode+' isolé, sans IA ni achat intégré.');
    return {target,mode:config.mode,variant};
  }finally{
    await rm(work,{recursive:true,force:true});
  }
}

if(process.argv[1]&&pathToFileURL(resolve(process.argv[1])).href===import.meta.url)await packagePilot();
