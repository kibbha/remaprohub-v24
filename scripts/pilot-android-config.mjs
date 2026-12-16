import {readFile,writeFile} from 'node:fs/promises';
const variant=process.argv[2];
const mode=process.argv[3];
const expected={hub:'com.remaprohub.app',pos:'com.remaprohub.pos'}[variant];
const pilot={hub:'com.remaprohub.pilothub',pos:'com.remaprohub.pilotpos'}[variant];
if(!expected||!['capacitor','gradle'].includes(mode))throw Error('Variante Android pilote inconnue.');
if(mode==='capacitor'){
  const path='capacitor.config.json';
  const config=JSON.parse(await readFile(path,'utf8'));
  if(config.appId!==expected||config.server?.url)throw Error('Configuration Capacitor inattendue.');
  config.appName='ReMaPro '+variant.toUpperCase()+' Pilote';
  config.webDir='dist/pilot-web';
  await writeFile(path,JSON.stringify(config,null,2)+'\n');
}else{
  const path='android/app/build.gradle';
  const gradle=await readFile(path,'utf8');
  const re=/^(\s*applicationId\s+)"([^"]+)"\s*$/m;
  const match=gradle.match(re);
  if(match?.[2]!==expected)throw Error('Application Android source inattendue.');
  // Retain the Java namespace used by the existing native plugins.
  await writeFile(path,gradle.replace(re,(_line,prefix)=>prefix+'"'+pilot+'"'));
}
