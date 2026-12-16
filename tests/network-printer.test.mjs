import assert from 'node:assert/strict';
import fs from 'node:fs';
const printer=fs.readFileSync(new URL('../src/printer.js',import.meta.url),'utf8');
const java=fs.readFileSync(new URL('../android-native/NetworkPrinterPlugin.java',import.meta.url),'utf8');
const patch=fs.readFileSync(new URL('../scripts/patch-network-printer.mjs',import.meta.url),'utf8');
const activity=fs.readFileSync(new URL('../android-native/MainActivity.java',import.meta.url),'utf8');
const workflow=fs.readFileSync(new URL('../.github/workflows/pos-android-validation.yml',import.meta.url),'utf8');
assert.ok(printer.includes("['bluetooth','usb','network']"));
assert.ok(printer.includes("nativeNetworkPrinterPlugin"));
assert.ok(printer.includes("plugin.print({host:host.trim(),port"));
assert.ok(!printer.includes('NETWORK_ESC_POS_NOT_AVAILABLE_ON_CAPACITOR7'));
assert.ok(java.includes('@CapacitorPlugin(name = "NetworkPrinter")'));
assert.ok(java.includes('new InetSocketAddress'));
assert.ok(java.includes('socket.setTcpNoDelay(true)'));
assert.ok(patch.includes('registerPlugin(NetworkPrinterPlugin.class)'));
assert.ok(workflow.includes('patch-network-printer.mjs'));
console.log('Network ESC/POS native TCP bridge checks passed');

assert.match(activity,/WindowCompat\.setDecorFitsSystemWindows\(getWindow\(\), false\)/);
assert.match(activity,/controller\.hide\(WindowInsetsCompat\.Type\.systemBars\(\)\)/);
assert.match(activity,/BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE/);
assert.match(activity,/onResume\(\)/);
assert.match(activity,/registerPlugin\(NetworkPrinterPlugin\.class\)/);

const vm=await import('node:vm');
const {buildProductionText,productionStationsForItem}=await import('../src/printer.js');
const app=fs.readFileSync(new URL('../src/app.js',import.meta.url),'utf8');
const printHandler=app.slice(app.indexOf('async function smartPrintProduction('),app.indexOf('async function refreshProductionQueue('));
const kitchen={id:'k',station_snapshot:'kitchen'},bar={id:'b',station_snapshot:'bar'},other={id:'o',station_snapshot:'other'};
const order={id:'order',items:[kitchen,bar,other]};
async function printScenario(profiles,failedRole,sourceOrder=order){
  const native=[],fallback=[],routes=[],diagnostics=[],state={};
  const c=vm.createContext({state,productionStationsForItem,activePrinter:role=>profiles[role],buildProductionText:(_order,{station})=>station,
    printEscPosText:async(_printer,role)=>{native.push(role);if(role===failedRole)throw new Error('test failure')},
    markPrinter:async()=>{},recordDiagnostic:(_name,info)=>diagnostics.push(info.role),printerRoleLabel:x=>x,
    printProductionOrder:payload=>{fallback.push(payload.items.map(x=>x.id).join(','));routes.push(payload.items.map(x=>x.station_snapshot).join(','))}});
  vm.runInContext(printHandler,c);
  await c.smartPrintProduction(sourceOrder);
  return {native,fallback,routes,diagnostics};
}
const usb={connection_type:'usb'},system={connection_type:'system'};
assert.deepEqual(await printScenario({kitchen:usb,bar:system}),{native:['kitchen'],fallback:['b,o'],routes:['bar,other'],diagnostics:[]});
assert.deepEqual(await printScenario({kitchen:usb,bar:usb},'bar'),{native:['kitchen','bar'],fallback:['b,o'],routes:['bar,other'],diagnostics:['bar']});
assert.deepEqual(await printScenario({kitchen:usb,bar:usb}),{native:['kitchen','bar'],fallback:['o'],routes:['other'],diagnostics:[]});
assert.deepEqual(await printScenario({}),{native:[],fallback:['k,b,o'],routes:['kitchen,bar,other'],diagnostics:[]});
const routed={...kitchen,name_snapshot:'Menu',modifiers:[{options:[{name:'Cocktail',station:'bar'}]}]};
const routedOrder={...order,items:[routed]};
assert.match(buildProductionText(routedOrder,{station:'bar'}),/Cocktail/);
assert.deepEqual(await printScenario({kitchen:usb,bar:system},undefined,routedOrder),{native:['kitchen'],fallback:['k'],routes:['bar'],diagnostics:[]});
assert.deepEqual(await printScenario({kitchen:usb,bar:usb},undefined,routedOrder),{native:['kitchen','bar'],fallback:[],routes:[],diagnostics:[]});
console.log('Kitchen/bar mixed printer and partial-failure fallback checked');
