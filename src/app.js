import {parseCashAmount,mergePendingOrders,closingChecks,syncIndicator} from './service-flow.js';
import {cloudConfigured,initializePosSessionStorage,signIn,signOut,currentSession,currentOperatorSession,saveOperatorSession,clearOperatorSession,loadIdentity,accessibleRestaurants,subscriptionAccessForIdentity,posFunction,academyFunction,supportFunction} from './cloud.js';
import {kvGet,kvSet,kvDelete,queuePut,queueDelete,queueAll,uuid} from './db.js';
import {discoverNativePrinters,printEscPosText,buildReceiptText,buildProductionText,productionStationsForItem,buildTestText,nativePrinterReady} from './printer.js';
import {publishedLayout,productById,itemForButton,buttonById,pageButtons,categoriesForPage,categoryNavigationForPage,configurationForButton,availabilityKeyForButton,availabilityConfigForButton,modifierPriceDelta,modifierSummary,productionModifierSummary,modifierRoutesToStation} from './layout.js';
import {renderAcademyCenter,academyContextTopics,academyTopic,loadLocalAcademyProgress,saveLocalAcademyProgress,mergeAcademyProgress,startAcademyTour,ensureAcademyStyles} from './academy.js';
import {ACADEMY_CONTENT_VERSION} from './academy-content.js';
import {LANGS,language,setLanguage,t,languageOptions,translateDom} from './i18n.js';
import {uiAlert,uiConfirm,uiPrompt,uiFields} from './ui.js';
import {recordDiagnostic} from './telemetry.js';
import {queuedPayload,queueRetryDelayMs,queueRetryDue,definitiveQueueRejection} from './resilience.js';
import {directOrderCart,renderDirectOrders} from './direct-orders.js';
import {assertConsistentConfigurationRevision} from './configuration-revision.js';
import {readPublishedBundle,readConfigurationSnapshot,readCachedConfigurationSnapshot,configurationSnapshotMatchesHead,applyPublishedBundle,publishedDeviceProfiles} from './configuration-bundle.js';
import {normalizePosSettings,paymentAllowed,requiresExternalSettlementConfirmation} from './payment-policy.js';
import {customerDisplaySnapshot,publishCustomerDisplay,hardwareExtensionProfiles} from './customer-display.js';
import {tapToPayCapabilities,startTapToPayPayment,tapToPayErrorMessage} from './tap-to-pay.js';

const APP_VERSION='0.27.0';
const state={
  identity:null,restaurant:null,entitlement:null,bootstrap:null,configurationBundle:null,posSettings:normalizePosSettings(null),category:'',productSearch:'',cart:[],
  busy:false,error:'',queueCount:0,online:navigator.onLine,cashSession:null,
  receipts:[],serviceType:'dine_in',tableLabel:'',covers:1,
  tables:[],openOrders:[],floorPlan:null,floorReservations:[],floorZoneId:'',pendingNewOrder:false,view:'sale',activeOrderId:null,activeTableId:null,
  productionQueue:[],productionStation:'all',productionSort:'oldest',kdsCourse:'all',kdsMetrics:{stations:[],products:[]},kdsLastBumped:localStorage.getItem('remapro-kds-last-bumped')||'',kdsWarnMinutes:Math.max(1,Number(localStorage.getItem('remapro-kds-warn'))||12),kdsCriticalMinutes:Math.max(2,Number(localStorage.getItem('remapro-kds-critical'))||20),serviceReport:null,reportDate:'',
  terminals:[],terminalIntents:[],printers:[],discoveredPrinters:[],pendingAutoReceiptNumber:'',
  operators:[],operator:null,operatorRequired:false,foodCostReport:null,providerConnections:[],tapToPayCapability:{available:false,native:false,nfcSupported:false,nfcEnabled:false,sdkLinked:false,reason:'NOT_CHECKED'},directOrders:[],availabilityRows:[],
  pendingQueue:[],syncConfirmedAt:'',lastClosedSession:null,closingBusy:false,closingReport:null,closingError:'',mobilePanel:'products',syncLastRun:'',paymentBusy:false,layoutPageId:'',layoutCategoryId:'',academyLocale:(localStorage.getItem('remapro-academy-lang')||navigator.language?.slice(0,2)||'fr'),academy:{query:'',scope:'all',role:'',module:'',selectedTopic:'',selectedPath:'',troubleshoot:'',progress:[],loaded:false,loading:false,managerVisibility:false,managerRows:[]},support:{tickets:[],loaded:false,loading:false,error:'',lastReply:'',selectedTicket:null,messages:[],conversationLoading:false},trainingMode:false,training:{opened:false,table:false,cart:[],modified:false,sent:false,paid:false,closed:false,payment:''}
};
const app=document.querySelector('#app');
let terminalPollTimer=null,directOrderPollTimer=null,hubConfigPollTimer=null,queueFlushPromise=null,terminalPollInFlight=false,hubConfigSyncInFlight=false;
const HUB_CONFIG_POLL_MS=15000;
const money=v=>new Intl.NumberFormat(({fr:'fr-CH',en:'en-CH',de:'de-CH',it:'it-CH'})[language()]||'fr-CH',{style:'currency',currency:state.restaurant?.currency||'CHF'}).format(Number(v)||0);
const esc=s=>String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const dateKey=()=>new Intl.DateTimeFormat('en-CA',{timeZone:state.restaurant?.timezone||'Europe/Zurich',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date());
const sessionKey=id=>'cashSession:'+id;
const catalogKey=id=>'catalog:'+id;
const configurationSnapshotKey=id=>'hubConfiguration:'+id;
const receiptsKey=id=>'receipts:'+id;
const tablesKey=id=>'tables:'+id;
const openOrdersKey=id=>'openOrders:'+id;
const floorPlanKey=id=>'floorPlan:'+id;
const productionKey=id=>'production:'+id;
const kdsMetricsKey=id=>'kdsMetrics:'+id;
const terminalsKey=id=>'terminals:'+id;
const printersKey=id=>'printers:'+id;
const operatorsKey=id=>'operators:'+id;
const providersKey=id=>'providers:'+id;
const availabilityCacheKey=id=>'availability:'+id;
function applyPosSettings(settings){
  state.posSettings=normalizePosSettings(settings);
  state.kdsWarnMinutes=state.posSettings.kdsWarningMinutes;
  state.kdsCriticalMinutes=state.posSettings.kdsCriticalMinutes;
}

async function ensureDevice(){
  let d=await kvGet('device');
  if(!d){d={id:uuid(),installId:uuid(),label:'Caisse principale',platform:'android',appVersion:APP_VERSION};await kvSet('device',d)}
  d.appVersion=APP_VERSION;await kvSet('device',d);return d;
}
async function updateQueueCount(){
  const rows=await queueAll();
  state.pendingQueue=rows;
  state.queueCount=state.restaurant?rows.filter(x=>x.restaurantId===state.restaurant.id).length:rows.length;
}
function queuedOperatorContext(){
  if(!state.operatorRequired||!state.operator)return{};
  return{operatorId:String(state.operator.id||''),operatorName:String(state.operator.display_name||'Opérateur')};
}
function queuedItem(action,restaurantId,payload,{clientEventId='',queuedAt=''}={}){
  return{
    client_event_id:clientEventId||uuid(),
    queued_at:queuedAt||new Date().toISOString(),
    action,restaurantId,payload,
    ...queuedOperatorContext()
  };
}
function assertQueuedOperator(item){
  if(!item?.operatorId)return;
  const current=currentOperatorSession();
  if(current?.operator?.id===item.operatorId&&current?.token)return;
  const err=new Error('OFFLINE_OPERATOR_REAUTH');
  err.operatorName=item.operatorName||'opérateur';
  throw err;
}

function isManager(){
  const restaurant=state.restaurant;if(!restaurant)return false;
  return (state.identity?.memberships||[]).some(m=>
    m.organization_id===restaurant.organization_id &&
    ((!m.restaurant_id&&['network_admin','network_manager'].includes(m.role)) ||
     (m.restaurant_id===restaurant.id&&['restaurant_admin','director','manager'].includes(m.role)))
  );
}
function currentSubscriptionAccess(){
  if(!state.restaurant)return{allowed:false,status:'missing'};
  if(state.entitlement?.allowed===false)return state.entitlement;
  return subscriptionAccessForIdentity(state.identity,state.restaurant.organization_id);
}
function expiredServiceContinuity(){
  return !currentSubscriptionAccess().allowed&&!!state.cashSession&&state.cashSession.synced===true&&['open','closing'].includes(state.cashSession.status);
}
function blockExpiredNewSale(){
  if(!expiredServiceContinuity())return false;
  uiAlert('Abonnement expiré : terminez les notes déjà ouvertes puis clôturez la caisse. Aucune nouvelle vente ne peut être créée.');
  return true;
}
function subscriptionRequiredView(){
  const access=currentSubscriptionAccess();
  return `<div class="picker-wrap"><div class="card">${posBrandLockup({auth:true})}<h1>${t('subscriptionRequired')}</h1><p>${t('subscriptionRequiredHint')}</p><p class="muted">${esc(state.restaurant?.name||'')} · ${esc(access.status||'expired')}</p><button class="primary wide" type="button" id="open-academy">? ${t('academy')}</button><button class="secondary wide" type="button" id="switch-restaurant">${t('switchRestaurant')}</button><button class="secondary" type="button" id="logout">${t('logout')}</button></div></div>`;
}
function posOrgAdmin(){
  const org=academyOrgId?.()||state.restaurant?.organization_id||'';
  return !!org&&(state.identity?.memberships||[]).some(m=>m.organization_id===org&&!m.restaurant_id&&['network_admin','network_manager'].includes(m.role));
}
async function saveFloorCache(){
  if(!state.restaurant)return;
  await kvSet(tablesKey(state.restaurant.id),state.tables);
  await kvSet(openOrdersKey(state.restaurant.id),state.openOrders);
}

async function refreshTapToPayCapability(){
  try{state.tapToPayCapability=await tapToPayCapabilities()}catch(error){
    state.tapToPayCapability={available:false,native:false,nfcSupported:false,nfcEnabled:false,sdkLinked:false,reason:error?.message||'CAPABILITY_CHECK_FAILED'};
    recordDiagnostic('tap_to_pay.capability_error',{message:error?.message||String(error)});
  }
  return state.tapToPayCapability;
}
async function refreshTerminals(){
  if(!state.restaurant)return;
  await refreshTapToPayCapability();
  if(!state.online){
    state.terminals=await kvGet(terminalsKey(state.restaurant.id))||state.terminals||[];
    state.providerConnections=await kvGet(providersKey(state.restaurant.id))||state.providerConnections||[];
    state.terminalIntents=[];
    return;
  }
  try{
    const [terminals,intents,providers]=await Promise.all([
      posFunction({action:'list_terminals',restaurantId:state.restaurant.id}),
      posFunction({action:'list_terminal_intents',restaurantId:state.restaurant.id,limit:30}),
      posFunction({action:'list_provider_connections',restaurantId:state.restaurant.id}).catch(()=>({rows:[]}))
    ]);
    state.terminals=publishedDeviceProfiles(terminals.rows||[],state.configurationBundle,'terminals');
    state.terminalIntents=intents.rows||[];
    state.providerConnections=providers.rows||[];
    await Promise.all([
      kvSet(terminalsKey(state.restaurant.id),state.terminals),
      kvSet(providersKey(state.restaurant.id),state.providerConnections)
    ]);
  }catch(error){state.error=error.message||String(error)}
}
function closeTerminalEditor(){
  document.querySelector('#terminal-editor-modal')?.remove();
  document.body.classList.remove('modal-open');
}
function openTerminalEditor(existing=null){
  if(!canManageSettings()){uiAlert(t('managerRequired'));return}
  closeTerminalEditor();
  const modal=document.createElement('div');
  modal.id='terminal-editor-modal';modal.className='modal-overlay';
  const t=existing||{};
  const checked=(v,d=false)=>(v===undefined?d:!!v)?'checked':'';
  modal.innerHTML='<form class="terminal-dialog" id="terminal-editor-form">'
    +'<div class="split-dialog-head"><div><h2>'+(existing?'Modifier le terminal':'Ajouter un profil terminal')+'</h2><p>Aucun secret/API key n’est stocké dans ce formulaire.</p></div><button type="button" class="split-close" id="terminal-editor-close">×</button></div>'
    +'<div class="terminal-form-grid">'
    +'<label>Nom<input name="label" required maxlength="120" value="'+esc(t.label||'Terminal principal')+'"></label>'
    +'<label>Prestataire<select name="provider"><option value="worldline" '+(t.provider==='worldline'?'selected':'')+'>Worldline</option><option value="twint" '+(t.provider==='twint'?'selected':'')+'>TWINT</option><option value="generic" '+(!t.provider||t.provider==='generic'?'selected':'')+'>Générique</option></select></label>'
    +'<label>Mode<select name="integrationMode"><option value="cloud" '+(!t.integration_mode||t.integration_mode==='cloud'?'selected':'')+'>Cloud/API</option><option value="tap_to_pay" '+(t.integration_mode==='tap_to_pay'?'selected':'')+'>Tap to Pay / NFC</option><option value="external_app" '+(t.integration_mode==='external_app'?'selected':'')+'>Application externe</option><option value="local_network" '+(t.integration_mode==='local_network'?'selected':'')+'>Réseau local</option></select></label>'
    +'<label>ID terminal prestataire<input name="externalTerminalId" maxlength="180" value="'+esc(t.external_terminal_id||'')+'" placeholder="Optionnel"></label>'
    +'<label>Devise<input name="currency" maxlength="3" value="'+esc(t.currency||state.restaurant?.currency||'CHF')+'"></label>'
    +'<label class="terminal-check"><input type="checkbox" name="supportsCard" '+checked(t.supports_card,true)+'> Carte</label>'
    +'<label class="terminal-check"><input type="checkbox" name="supportsTwint" '+checked(t.supports_twint,false)+'> TWINT</label>'
    +'<label class="terminal-check"><input type="checkbox" name="supportsTips" '+checked(t.supports_tips,true)+'> Pourboires</label>'
    +'<label class="terminal-check"><input type="checkbox" name="supportsRefunds" '+checked(t.supports_refunds,true)+'> Remboursements</label>'
    +'<label class="terminal-check"><input type="checkbox" name="active" '+checked(t.active,false)+'> Profil actif</label>'
    +'</div>'
    +'<div class="terminal-security-note"><strong>Connexion réelle non configurée.</strong> Les identifiants prestataire seront ajoutés plus tard dans les secrets serveur, jamais dans l’application.</div>'
    +'<div class="split-footer"><button type="button" class="secondary" id="terminal-editor-cancel">Annuler</button><button type="submit" class="primary">Enregistrer le profil</button></div>'
    +'</form>';
  document.body.appendChild(modal);translateDom(modal);document.body.classList.add('modal-open');
  modal.querySelector('#terminal-editor-close')?.addEventListener('click',closeTerminalEditor);
  modal.querySelector('#terminal-editor-cancel')?.addEventListener('click',closeTerminalEditor);
  modal.querySelector('#terminal-editor-form')?.addEventListener('submit',async e=>{
    e.preventDefault();
    const fd=new FormData(e.currentTarget);
    const device=await ensureDevice();
    const terminal={
      id:t.id||'',deviceId:device.id,label:String(fd.get('label')||'').trim(),
      provider:String(fd.get('provider')||'generic'),integrationMode:String(fd.get('integrationMode')||'cloud'),
      externalTerminalId:String(fd.get('externalTerminalId')||'').trim(),
      currency:String(fd.get('currency')||'CHF').trim().toUpperCase(),
      supportsCard:fd.get('supportsCard')==='on',supportsTwint:fd.get('supportsTwint')==='on',
      supportsTips:fd.get('supportsTips')==='on',supportsRefunds:fd.get('supportsRefunds')==='on',
      active:fd.get('active')==='on',publicConfig:{}
    };
    try{
      await posFunction({action:'upsert_terminal',restaurantId:state.restaurant.id,terminal});
      await refreshTerminals();closeTerminalEditor();state.error='Profil terminal enregistré. Connexion prestataire toujours à configurer.';render();
    }catch(error){state.error=error.message||String(error);render();closeTerminalEditor()}
  });
}
function terminalStatusLabel(status){
  return ({not_configured:'Non configuré',configured:'Configuré',online:'En ligne',offline:'Hors ligne',error:'Erreur'})[status]||status||'Inconnu';
}
function terminalProviderLabel(provider){
  return ({worldline:'Worldline',twint:'TWINT',generic:'Générique'})[provider]||provider||'—';
}
function providerStatusLabel(status){
  return ({
    not_configured:'Non configuré',
    waiting_contract:'Contrat en attente',
    credentials_pending:'Identifiants attendus',
    ready_for_adapter:'Prêt pour adaptateur',
    disabled:'Désactivé'
  })[status]||status||'Inconnu';
}
function providerModeLabel(mode){
  return ({
    terminal_api_cloud:'Terminal API Cloud',
    tim:'TIM',
    tap_to_pay:'Tap to Pay / Tap on Mobile',
    direct:'Direct',
    terminal_psp:'Terminal / PSP'
  })[mode]||mode||'—';
}

function terminalsView(){
  const intents=state.terminalIntents||[];
  return `<div class="shell">${topbar()}${state.error?'<div class="notice banner">'+esc(state.error)+'</div>':''}
    <main class="terminals-page">
      <div class="floor-head"><div><h2>Terminaux de paiement</h2><p>Profils et état de connexion. Les clés API restent exclusivement côté serveur.</p></div><div class="terminal-head-actions"><button class="secondary" id="refresh-terminals" ${!state.online?'disabled':''}>Actualiser</button>${canManageSettings()?'<button class="primary compact" id="add-terminal">+ Terminal</button>':''}</div></div>
      <div class="terminal-warning"><strong>Intégration suisse préparée.</strong> Worldline TIM et Tap to Pay / Tap on Mobile sont les connecteurs cibles pour carte + TWINT. Les intents ReMaPro, profils terminaux et reprises sont prêts ; la capture automatique reste désactivée jusqu’à installation et validation du connecteur prestataire. Le mode manuel exige toujours une confirmation sur le terminal externe.</div>
      <section class="provider-readiness"><h3>Tap to Pay sur cet appareil</h3><article class="provider-readiness-card"><div><strong>Worldline Tap on Mobile</strong><small>${state.tapToPayCapability?.native?'Android natif':'Navigateur/PWA'} · NFC ${state.tapToPayCapability?.nfcSupported?(state.tapToPayCapability?.nfcEnabled?'actif':'désactivé'):'indisponible'}</small></div><span class="provider-readiness-status provider-${state.tapToPayCapability?.available?'ready':'waiting_contract'}">${state.tapToPayCapability?.available?'Prêt':'Préparé — activation Worldline requise'}</span></article></section>
      <section class="provider-readiness"><h3>${t('hardwareExtensions')}</h3>${hardwareExtensionProfiles().map(x=>`<article class="provider-readiness-card"><div><strong>${esc(t('hardware_'+x.id))}</strong><small>${esc(x.transport)}</small></div><span class="provider-readiness-status provider-${x.status==='ready'?'ready':'waiting_contract'}">${esc(t('hardwareStatus_'+x.status))}</span></article>`).join('')}</section><section class="provider-readiness"><h3>Préparation prestataires</h3>
        ${state.providerConnections.length?state.providerConnections.map(c=>`<article class="provider-readiness-card"><div><strong>${esc(terminalProviderLabel(c.provider))}</strong><small>${esc(providerModeLabel(c.integration_mode))} · ${esc(c.environment||'test')}</small></div><span class="provider-readiness-status provider-${esc(c.status)}">${esc(providerStatusLabel(c.status))}</span>${c.merchant_reference?'<small class="provider-merchant">Réf. marchand '+esc(c.merchant_reference)+'</small>':''}</article>`).join(''):'<div class="muted">Aucun prestataire préparé dans ReMaPro Hub.</div>'}
      </section>
      <section class="terminal-grid">${state.terminals.length?state.terminals.map(t=>`<article class="terminal-card">
        <div class="terminal-card-head"><div><strong>${esc(t.label)}</strong><small>${esc(terminalProviderLabel(t.provider))} · ${esc(t.integration_mode)}</small></div><span class="terminal-state state-${esc(t.connection_status)}">${esc(terminalStatusLabel(t.connection_status))}</span></div>
        <div class="terminal-capabilities"><span>${t.supports_card?'Carte':''}</span><span>${t.supports_twint?'TWINT':''}</span><span>${t.supports_tips?'Tips':''}</span><span>${t.supports_refunds?'Remb.':''}</span></div>
        <div class="terminal-meta"><div>ID prestataire <strong>${esc(t.external_terminal_id||'—')}</strong></div><div>Devise <strong>${esc(t.currency||'CHF')}</strong></div><div>Profil <strong>${t.active?'Actif':'Inactif'}</strong></div></div>
        ${canManageSettings()?'<button class="secondary wide" data-edit-terminal="'+t.id+'">Modifier</button>':''}
      </article>`).join(''):'<div class="empty"><h3>Aucun profil terminal</h3><p>Ajoutez Worldline, TWINT ou un profil générique. La connexion réelle sera activée séparément côté serveur.</p></div>'}</section>
      <section class="terminal-intents"><h3>Derniers intents terminal</h3>${intents.length?intents.map(i=>`<div class="terminal-intent-row"><div><strong>${esc(i.kind)} · ${esc(i.method)}</strong><small>${esc(i.provider)} · ${new Date(i.created_at).toLocaleString('fr-CH')}</small></div><span>${money(i.amount)}${Number(i.tip_amount)?' + '+money(i.tip_amount)+' tip':''}</span><div class="intent-control"><strong class="intent-status intent-${esc(i.status)}">${esc(terminalIntentText(i.status))}</strong>${['created','pending'].includes(i.status)?'<button class="secondary tiny" data-cancel-intent="'+i.id+'">Annuler</button>':''}</div></div>`).join(''):'<div class="muted">Aucun intent terminal récent.</div>'}</section>
    </main></div>`;
}

function connectedTerminal(method){
  const candidates=state.terminals.filter(t=>t.active&&['configured','online'].includes(t.connection_status)&&(method==='card'?t.supports_card:t.supports_twint));
  return candidates.find(t=>t.connection_status==='online')||candidates[0]||null;
}
async function prepareOrderForTerminalIntent(){
  if(!state.online){uiAlert('Une connexion est nécessaire pour le terminal.');return null}
  if(!state.cart.length||!state.cashSession||state.cashSession.status!=='open')return null;
  if(standardPaymentBlocked()){uiAlert(progressivePaymentActive()?'Un paiement progressif est déjà en cours.':'Envoyez d’abord les nouveaux articles en production.');return null}
  let order=currentServerOrder();
  if((!order||order.status==='open')&&!expiredServiceContinuity()){
    const device=await ensureDevice(),orderId=state.activeOrderId||uuid(),eventId=uuid();
    const payload=buildOpenOrder(orderId,eventId);payload.deviceId=device.id;
    try{
      await posFunction({action:'save_open_order',restaurantId:state.restaurant.id,order:payload});
      state.activeOrderId=orderId;
      await refreshFloorData();
      order=state.openOrders.find(x=>x.id===orderId)||null;
    }catch(error){state.error=error.message||String(error);render();return null}
  }
  return order;
}
function normalizeIntentResult(value){
  return value?.intent?.intent||value?.intent||value||null;
}
function stopTerminalPolling(){
  if(terminalPollTimer){clearInterval(terminalPollTimer);terminalPollTimer=null}
}
function closeTerminalIntentModal(){
  stopTerminalPolling();
  document.querySelector('#terminal-intent-modal')?.remove();
  document.body.classList.remove('modal-open');
}
function terminalIntentText(status){
  return ({created:'Créé',pending:'En attente du terminal',authorized:'Autorisé',captured:'Payé',failed:'Échec',cancelled:'Annulé',expired:'Expiré'})[status]||status||'Inconnu';
}
async function finalizeTerminalUi(intent){
  if(intent.status==='captured'){
    closeTerminalIntentModal();
    await Promise.all([refreshFloorData(),refreshReceipts(),refreshTerminals()]);
    state.cart=[];state.activeOrderId=null;state.activeTableId=null;state.tableLabel='';state.view='tickets';
    state.error='Paiement terminal confirmé.';
    render();
    return true;
  }
  if(['failed','cancelled','expired'].includes(intent.status)){
    closeTerminalIntentModal();
    await refreshTerminals();
    state.error='Paiement terminal : '+terminalIntentText(intent.status)+(intent.error_message?' — '+intent.error_message:'');
    render();
    return true;
  }
  return false;
}
async function pollTerminalIntent(intentId,orderId){
  if(terminalPollInFlight)return;
  terminalPollInFlight=true;
  try{
    const r=await posFunction({action:'list_terminal_intents',restaurantId:state.restaurant.id,orderId,limit:20});
    const intent=(r.rows||[]).find(x=>x.id===intentId);
    if(!intent)return;
    const modal=document.querySelector('#terminal-intent-modal');
    const status=modal?.querySelector('#terminal-live-status');
    if(status)status.textContent=terminalIntentText(intent.status);
    const ref=modal?.querySelector('#terminal-live-reference');
    if(ref)ref.textContent=intent.provider_reference||'—';
    const cancelButton=modal?.querySelector('#terminal-wait-cancel');
    if(cancelButton&&intent.status==='authorized'){
      cancelButton.disabled=true;
      cancelButton.textContent='Autorisation reçue — annulation via prestataire';
    }
    await finalizeTerminalUi(intent);
  }catch(error){
    recordDiagnostic('terminal.poll_error',{message:error.message||String(error)});
    const modal=document.querySelector('#terminal-intent-modal');
    const msg=modal?.querySelector('#terminal-live-error');
    if(msg)msg.textContent=error.message||String(error);
  }finally{terminalPollInFlight=false}
}
function showTerminalIntentModal(order,intent,terminal){
  closeTerminalIntentModal();
  const modal=document.createElement('div');
  modal.id='terminal-intent-modal';modal.className='modal-overlay';
  modal.innerHTML='<div class="terminal-wait-dialog"><div class="terminal-wait-icon">⌁</div><h2>En attente du terminal</h2><p>'+esc(terminalProviderLabel(terminal.provider))+' · '+esc(terminal.label)+'</p>'
    +'<div class="terminal-wait-amount">'+money(Number(intent.amount||0)+Number(intent.tip_amount||0))+'</div>'
    +'<div class="terminal-live-grid"><span>Statut</span><strong id="terminal-live-status">'+esc(terminalIntentText(intent.status))+'</strong><span>Référence</span><strong id="terminal-live-reference">'+esc(intent.provider_reference||'—')+'</strong></div>'
    +'<div class="terminal-live-error" id="terminal-live-error"></div>'
    +'<div class="terminal-security-note">La vente ne sera comptabilisée que lorsque le backend recevra un statut <strong>captured</strong> signé/validé par le prestataire.</div>'
    +'<div class="terminal-wait-actions"><button class="secondary" id="terminal-wait-cancel">Annuler l’intent</button></div></div>';
  document.body.appendChild(modal);translateDom(modal);document.body.classList.add('modal-open');
  modal.querySelector('#terminal-wait-cancel')?.addEventListener('click',async()=>{
    if(!(await uiConfirm({title:t('cancelPaymentIntent'),message:t('cancelAudit'),danger:true})))return;
    try{
      await posFunction({action:'cancel_terminal_intent',restaurantId:state.restaurant.id,intentId:intent.id});
      closeTerminalIntentModal();await refreshTerminals();state.error='Intent terminal annulé.';render();
    }catch(error){recordDiagnostic('terminal.cancel_error',{message:error.message||String(error)});state.error=error.message||String(error);render();closeTerminalIntentModal()}
  });
  terminalPollTimer=setInterval(()=>pollTerminalIntent(intent.id,order.id),2000);
  pollTerminalIntent(intent.id,order.id);
}
async function startTerminalPayment(method,terminal){
  if(!requireOperatorPermission('sale'))return;
  const order=await prepareOrderForTerminalIntent();if(!order)return;
  const tip=await askTip();if(tip===null)return;
  const device=await ensureDevice();
  try{
    const r=await posFunction({
      action:'create_terminal_intent',restaurantId:state.restaurant.id,
      orderId:order.id,clientEventId:uuid(),terminalId:terminal.id,deviceId:device.id,
      cashSessionId:state.cashSession.id,method,amount:Number(order.total)||cartTotal(),tipAmount:tip,
      metadata:{source:'remapro-pos',appVersion:APP_VERSION}
    });
    const intent=normalizeIntentResult(r);
    if(!intent?.id)throw new Error('Intent terminal invalide');
    if(String(terminal.integration_mode||'')==='tap_to_pay'){
      try{
        await startTapToPayPayment({intentId:intent.id,provider:'worldline',method,amountMinor:Math.round((Number(intent.amount||0)+Number(intent.tip_amount||0))*100),currency:String(intent.currency||state.restaurant?.currency||'CHF').toUpperCase()});
        recordDiagnostic('tap_to_pay.started',{intentId:intent.id,provider:'worldline'});
      }catch(nativeError){
        await posFunction({action:'cancel_terminal_intent',restaurantId:state.restaurant.id,intentId:intent.id}).catch(()=>{});
        recordDiagnostic('tap_to_pay.start_error',{message:nativeError?.message||String(nativeError)});
        state.error=tapToPayErrorMessage(nativeError);render();return;
      }
    }
    await refreshTerminals();
    showTerminalIntentModal(order,intent,terminal);
  }catch(error){recordDiagnostic('terminal.start_error',{method,provider:String(terminal?.provider||''),message:error.message||String(error)});state.error=error.message||String(error);render()}
}
async function cancelTerminalIntentFromList(intentId){
  if(!(await uiConfirm({title:t('cancelTerminalIntent'),danger:true})))return;
  try{
    await posFunction({action:'cancel_terminal_intent',restaurantId:state.restaurant.id,intentId});
    await refreshTerminals();state.error='Intent terminal annulé.';render();
  }catch(error){recordDiagnostic('terminal.cancel_error',{message:error.message||String(error)});state.error=error.message||String(error);render()}
}
async function guardedPayment(task){
  if(state.paymentBusy){uiAlert('Paiement déjà en cours.');return null}
  state.paymentBusy=true;
  try{return await task()}finally{state.paymentBusy=false}
}
async function confirmExternalManualSettlement(method,context='',amount=0){
  if(!requiresExternalSettlementConfirmation(method))return true;
  // A connected integrated terminal must be settled by a real provider intent,
  // not silently bypassed by a split-payment RPC.
  if(state.bootstrap?.capabilities?.paymentProviders===true&&connectedTerminal(method)){
    uiAlert('Paiement Carte/TWINT fractionné indisponible avec terminal intégré. Utilisez le parcours de paiement terminal standard.');
    return false;
  }
  const label=method==='twint'?'TWINT':'carte';
  return !!(await uiConfirm({
    title:t('externalPaymentTitle'),
    message:t('externalPaymentHint')+' '+label+(context?' · '+context:'')+' · '+money(amount),
    danger:true
  }));
}
async function payByMethod(method){
  if(!paymentAllowed(state.posSettings,method)){uiAlert('Ce moyen de paiement est désactivé dans le Hub.');return}
  if(method==='cash')return checkout(method);
  if(!['card','twint'].includes(method))return checkout(method);
  const matching=connectedTerminal(method);
  if(matching&&state.bootstrap?.capabilities?.paymentProviders===true){
    return startTerminalPayment(method,matching);
  }
  return checkout(method);
}


function operatorSessionUsable(session,restaurantId){
  if(!session?.token||session.restaurantId!==restaurantId||!session.operator)return false;
  const exp=Date.parse(session.expiresAt||'');return !Number.isNaN(exp)&&exp>Date.now()+15000;
}
async function refreshOperators(){
  if(!state.restaurant)return;
  if(!state.online){
    state.operators=await kvGet(operatorsKey(state.restaurant.id))||state.operators||[];
    state.operatorRequired=state.operators.some(x=>x.active!==false);
    const cached=currentOperatorSession();
    state.operator=state.operatorRequired&&operatorSessionUsable(cached,state.restaurant.id)?cached.operator:null;
    return;
  }
  try{
    const r=await posFunction({action:'list_operators',restaurantId:state.restaurant.id});
    state.operators=r.rows||[];state.operatorRequired=r.required===true;
    await kvSet(operatorsKey(state.restaurant.id),state.operators);
    if(!state.operatorRequired){
      state.operator=null;clearOperatorSession();return;
    }
    const cached=currentOperatorSession();
    if(!operatorSessionUsable(cached,state.restaurant.id)){state.operator=null;clearOperatorSession();return}
    const current=await posFunction({action:'operator_current',restaurantId:state.restaurant.id});
    if(current.authorization?.authorized===true){
      state.operator=current.authorization.operator;
      saveOperatorSession({...cached,operator:state.operator,expiresAt:state.operator.expiresAt||cached.expiresAt});
    }else{
      state.operator=null;clearOperatorSession();
    }
  }catch(error){state.error=error.message||String(error)}
}
async function refreshDirectOrders(){
  if(!state.restaurant||!state.online||state.trainingMode)return state.directOrders;
  try{
    const r=await posFunction({action:'list_direct_orders',restaurantId:state.restaurant.id,statuses:['pending','accepted','imported']});
    state.directOrders=Array.isArray(r.rows)?r.rows:[];return state.directOrders;
  }catch(error){recordDiagnostic('direct_orders.refresh_error',{message:error.message||String(error)});return state.directOrders}
}
function startDirectOrderPolling(){
  if(directOrderPollTimer)clearInterval(directOrderPollTimer);
  directOrderPollTimer=setInterval(async()=>{
    if(!state.online||!state.restaurant||!state.cashSession||(state.operatorRequired&&!state.operator)||state.trainingMode)return;
    const before=state.directOrders.filter(x=>x.status==='pending').length;await refreshDirectOrders();const after=state.directOrders.filter(x=>x.status==='pending').length;
    if(before!==after||state.view==='directOrders')render();
  },20000);
}
async function refreshOperationalData(){
  if(state.operatorRequired&&!state.operator)return;
  await Promise.all([refreshFloorData(),refreshProductionQueue(),refreshReceipts(),refreshTerminals(),refreshPrinters(),refreshDirectOrders()]);
}
async function operatorLogin(operatorId,pin){
  const op=state.operators.find(x=>x.id===operatorId);
  if(!op)return;
  if(!state.online){state.error='La session opérateur a expiré ou manque. Reconnectez Internet pour valider le PIN.';render();return}
  const device=await ensureDevice();
  try{
    const r=await posFunction({action:'operator_login',restaurantId:state.restaurant.id,operatorId:op.id,pin:String(pin||''),deviceId:device.id});
    const session=r.session;
    saveOperatorSession({token:session.token,expiresAt:session.expiresAt,restaurantId:state.restaurant.id,operator:session.operator});
    state.operator=session.operator;state.error='';
    await refreshOperationalData();startDirectOrderPolling();render();
  }catch(error){state.error=error.message||String(error);render()}
}
async function switchOperator(){
  try{if(state.online&&currentOperatorSession()?.token)await posFunction({action:'operator_logout',restaurantId:state.restaurant.id})}catch{}
  clearOperatorSession();state.operator=null;state.view='sale';render();
}
function canOperatorPermission(permission='sale'){
  return !state.operatorRequired||state.operator?.role==='manager'||state.operator?.permissions?.[permission]===true;
}
function requireOperatorPermission(permission='sale'){
  if(canOperatorPermission(permission))return true;
  uiAlert(t('operatorPermissionRequired'));return false;
}
function canManagerPermission(permission='settings'){
  return isManager()&&canOperatorPermission(permission);
}
function canManageSettings(){return canManagerPermission('settings')}
function operatorLoginView(){
  return `<div class="login-wrap operator-login-wrap"><div class="card operator-login-card">${posBrandLockup({auth:true})}<h1>Qui utilise la caisse ?</h1><p>Sélectionnez votre profil et saisissez votre PIN.</p>${state.error?'<div class="notice error">'+esc(state.error)+'</div>':''}
    ${!state.online?'<div class="terminal-warning"><strong>Hors ligne.</strong> Un PIN ne peut être revalidé sans serveur. Une session opérateur encore valide reste utilisable automatiquement.</div>':''}
    <form id="operator-login-form"><label>Profil<select name="operatorId" required>${state.operators.filter(x=>x.active!==false).map(o=>'<option value="'+o.id+'">'+esc(o.display_name)+' · '+esc(o.role)+'</option>').join('')}</select></label><label>PIN<input name="pin" type="password" inputmode="numeric" pattern="[0-9]{4,8}" minlength="4" maxlength="8" autocomplete="off" required></label><button class="primary" type="submit" ${!state.online?'disabled':''}>Ouvrir ma session</button></form>
    <button class="secondary wide" id="open-academy">? Académie / Aide</button><button class="secondary wide" id="operator-account-logout">Changer de compte</button></div></div>`;
}
function closeOperatorEditor(){document.querySelector('#operator-editor-modal')?.remove();document.body.classList.remove('modal-open')}
function openOperatorEditor(existing=null){
  if(!canManageSettings()){uiAlert(t('managerRequired'));return}
  closeOperatorEditor();const o=existing||{};
  const modal=document.createElement('div');modal.id='operator-editor-modal';modal.className='modal-overlay';
  modal.innerHTML='<form class="terminal-dialog" id="operator-editor-form"><div class="split-dialog-head"><div><h2>'+(existing?'Modifier le profil':'Ajouter un opérateur')+'</h2><p>Le PIN est hashé côté serveur et n’est jamais relu.</p></div><button type="button" class="split-close" id="operator-editor-close">×</button></div>'
    +'<div class="terminal-form-grid"><label>Nom affiché<input name="displayName" required maxlength="120" value="'+esc(o.display_name||'')+'"></label>'
    +'<label>Rôle<select name="role"><option value="manager" '+(o.role==='manager'?'selected':'')+'>Manager</option><option value="cashier" '+(o.role==='cashier'?'selected':'')+'>Caissier</option><option value="server" '+(!o.role||o.role==='server'?'selected':'')+'>Serveur</option><option value="bar" '+(o.role==='bar'?'selected':'')+'>Bar</option><option value="kitchen" '+(o.role==='kitchen'?'selected':'')+'>Cuisine</option></select></label>'
    +'<label>PIN '+(existing?'(laisser vide pour conserver)':'')+'<input name="pin" type="password" inputmode="numeric" pattern="[0-9]{4,8}" '+(existing?'':'required')+' maxlength="8"></label>'
    +'<label class="terminal-check"><input type="checkbox" name="active" '+(o.active!==false?'checked':'')+'> Profil actif</label></div>'
    +'<div class="split-footer"><button type="button" class="secondary" id="operator-editor-cancel">Annuler</button><button type="submit" class="primary">Enregistrer</button></div></form>';
  document.body.appendChild(modal);translateDom(modal);document.body.classList.add('modal-open');
  modal.querySelector('#operator-editor-close')?.addEventListener('click',closeOperatorEditor);
  modal.querySelector('#operator-editor-cancel')?.addEventListener('click',closeOperatorEditor);
  modal.querySelector('#operator-editor-form')?.addEventListener('submit',async e=>{
    e.preventDefault();const fd=new FormData(e.currentTarget);
    const nextRole=String(fd.get('role')||'server');
    const preservedPermissions=existing&&nextRole===String(o.role||'')&&o.permissions&&typeof o.permissions==='object'?o.permissions:{};
    try{
      await posFunction({action:'upsert_operator',restaurantId:state.restaurant.id,operator:{
        id:o.id||'',displayName:String(fd.get('displayName')||'').trim(),role:nextRole,
        pin:String(fd.get('pin')||''),active:fd.get('active')==='on',permissions:preservedPermissions
      }});
      await refreshOperators();closeOperatorEditor();state.error='Profil opérateur enregistré.';render();
    }catch(error){state.error=error.message||String(error);render();closeOperatorEditor()}
  });
}
function teamView(){
  return `<div class="shell">${topbar()}${state.error?'<div class="notice banner">'+esc(state.error)+'</div>':''}<main class="team-page"><div class="floor-head"><div><h2>Équipe POS</h2><p>PIN, rôles et permissions de caisse.</p></div>${canManageSettings()?'<button class="primary compact" id="add-operator">+ Opérateur</button>':''}</div><section class="operator-grid">${state.operators.length?state.operators.map(o=>`<article class="operator-card"><div><strong>${esc(o.display_name)}</strong><small>${esc(o.role)} · ${o.active?'Actif':'Inactif'}</small></div><div class="operator-perms">${Object.entries(o.permissions||{}).filter(([,v])=>v===true).map(([k])=>'<span>'+esc(k)+'</span>').join('')}</div>${canManageSettings()?'<button class="secondary" data-edit-operator="'+o.id+'">Modifier</button>':''}</article>`).join(''):'<div class="empty"><h3>Aucun opérateur</h3><p>Créez le premier profil pour activer les PIN sur cette caisse.</p></div>'}</section></main></div>`;
}

async function refreshPrinters(){
  if(!state.restaurant)return;
  if(!state.online){
    state.printers=await kvGet(printersKey(state.restaurant.id))||state.printers||[];
    return;
  }
  try{
    const r=await posFunction({action:'list_printers',restaurantId:state.restaurant.id});
    state.printers=publishedDeviceProfiles(r.rows||[],state.configurationBundle,'printers');
    await kvSet(printersKey(state.restaurant.id),state.printers);
  }catch(error){state.error=error.message||String(error)}
}
function printerRoleLabel(role){return({receipt:'Ticket client',kitchen:'Cuisine',bar:'Bar'})[role]||role||'—'}
function printerTypeLabel(type){return({bluetooth:'Bluetooth',usb:'USB',system:'Impression système',network:'Réseau/TCP'})[type]||type||'—'}
function activePrinter(role){const candidates=state.printers.filter(p=>p.active&&p.role===role);return candidates.find(p=>p.status==='online')||candidates.find(p=>p.status!=='error'&&p.status!=='offline')||candidates[0]||null}
async function markPrinter(printer,status){
  if(!state.online||!printer?.id)return;
  try{await posFunction({action:'set_printer_status',restaurantId:state.restaurant.id,printerId:printer.id,status})}catch{}
}
async function testPrinterProfile(printer){
  if(!printer)return;
  if(printer.connection_type==='system'){window.print();return}
  if(printer.connection_type==='network'){
    uiAlert('Le profil réseau est conservé, mais le transport TCP natif sera activé lors de la future migration Capacitor 8. Utilisez Bluetooth/USB ou impression système pour cette version.');
    return;
  }
  try{
    await printEscPosText(printer,buildTestText(printer));
    await markPrinter(printer,'online');
    state.error='Test imprimante réussi : '+printer.label+'.';
  }catch(error){
    await markPrinter(printer,'error');recordDiagnostic('printer.error',{role:'test',connectionType:String(printer.connection_type||''),message:error.message||String(error)});
    state.error='Échec imprimante '+printer.label+' : '+(error.message||String(error));
  }
  await refreshPrinters();render();
}
async function scanPrinters(){
  if(!nativePrinterReady()){
    state.error='Découverte native disponible uniquement dans l’application Android installée.';
    render();return;
  }
  try{
    state.discoveredPrinters=await discoverNativePrinters();
    state.error=state.discoveredPrinters.length
      ?state.discoveredPrinters.length+' imprimante(s) détectée(s).'
      :'Aucune imprimante Bluetooth/USB détectée.';
  }catch(error){recordDiagnostic('printer.discovery_error',{message:error.message||String(error)});state.error=error.message||String(error)}
  render();
}
function closePrinterEditor(){
  document.querySelector('#printer-editor-modal')?.remove();
  document.body.classList.remove('modal-open');
}
function openPrinterEditor(existing=null,discovered=null){
  if(!canManageSettings()){uiAlert(t('managerRequired'));return}
  closePrinterEditor();
  const p=existing||{};
  const deviceAddress=discovered?.address||p.address||'';
  const connectionType=discovered?.connectionType||p.connection_type||'system';
  const modal=document.createElement('div');
  modal.id='printer-editor-modal';modal.className='modal-overlay';
  modal.innerHTML='<form class="printer-dialog" id="printer-editor-form">'
    +'<div class="split-dialog-head"><div><h2>'+(existing?'Modifier l’imprimante':'Ajouter une imprimante')+'</h2><p>Profil synchronisé Hub ↔ POS.</p></div><button type="button" class="split-close" id="printer-editor-close">×</button></div>'
    +'<div class="terminal-form-grid">'
    +'<label>Nom<input name="label" required maxlength="120" value="'+esc(p.label||discovered?.name||'Imprimante principale')+'"></label>'
    +'<label>Rôle<select name="role"><option value="receipt" '+((p.role||'receipt')==='receipt'?'selected':'')+'>Ticket client</option><option value="kitchen" '+(p.role==='kitchen'?'selected':'')+'>Cuisine</option><option value="bar" '+(p.role==='bar'?'selected':'')+'>Bar</option></select></label>'
    +'<label>Connexion<select name="connectionType"><option value="bluetooth" '+(connectionType==='bluetooth'?'selected':'')+'>Bluetooth</option><option value="usb" '+(connectionType==='usb'?'selected':'')+'>USB</option><option value="system" '+(connectionType==='system'?'selected':'')+'>Système Android</option><option value="network" '+(connectionType==='network'?'selected':'')+'>Réseau/TCP (préparé)</option></select></label>'
    +'<label>Adresse / ID<input name="address" maxlength="240" value="'+esc(deviceAddress)+'" placeholder="MAC Bluetooth / ID USB"></label>'
    +'<label>Largeur caractères<input name="charsPerLine" type="number" min="24" max="80" value="'+Number(p.chars_per_line||42)+'"></label>'
    +'<label>Codepage<input name="codepage" maxlength="40" value="'+esc(p.codepage||'ascii')+'"></label>'
    +'<label class="terminal-check"><input type="checkbox" name="autoPrint" '+(p.auto_print?'checked':'')+'> Impression automatique</label>'
    +'<label class="terminal-check"><input type="checkbox" name="cutAfterPrint" '+(p.cut_after_print!==false?'checked':'')+'> Coupe papier</label>'
    +'<label class="terminal-check"><input type="checkbox" name="active" '+(p.active!==false?'checked':'')+'> Profil actif</label>'
    +'</div><div class="terminal-security-note">Bluetooth/USB utilise le pilote ESC/POS natif. Le mode système utilise le dialogue d’impression Android.</div>'
    +'<div class="split-footer"><button type="button" class="secondary" id="printer-editor-cancel">Annuler</button><button type="submit" class="primary">Enregistrer</button></div></form>';
  document.body.appendChild(modal);translateDom(modal);document.body.classList.add('modal-open');
  modal.querySelector('#printer-editor-close')?.addEventListener('click',closePrinterEditor);
  modal.querySelector('#printer-editor-cancel')?.addEventListener('click',closePrinterEditor);
  modal.querySelector('#printer-editor-form')?.addEventListener('submit',async e=>{
    e.preventDefault();const fd=new FormData(e.currentTarget);const device=await ensureDevice();
    const printer={
      id:p.id||'',deviceId:device.id,label:String(fd.get('label')||'').trim(),
      role:String(fd.get('role')||'receipt'),connectionType:String(fd.get('connectionType')||'system'),
      address:String(fd.get('address')||'').trim(),charsPerLine:Number(fd.get('charsPerLine'))||42,
      codepage:String(fd.get('codepage')||'ascii').trim(),autoPrint:fd.get('autoPrint')==='on',
      cutAfterPrint:fd.get('cutAfterPrint')==='on',active:fd.get('active')==='on',publicConfig:{}
    };
    try{
      await posFunction({action:'upsert_printer',restaurantId:state.restaurant.id,printer});
      await refreshPrinters();closePrinterEditor();state.error='Profil imprimante enregistré.';render();
    }catch(error){state.error=error.message||String(error);render();closePrinterEditor()}
  });
}
function printersView(){
  const discovered=state.discoveredPrinters||[];
  return `<div class="shell">${topbar()}${state.error?'<div class="notice banner">'+esc(state.error)+'</div>':''}
    <main class="printers-page"><div class="floor-head"><div><h2>Imprimantes</h2><p>Tickets clients, cuisine et bar.</p></div><div class="terminal-head-actions"><button class="secondary" id="scan-printers">Détecter Bluetooth/USB</button><button class="secondary" id="refresh-printers" ${!state.online?'disabled':''}>Actualiser</button>${canManageSettings()?'<button class="primary compact" id="add-printer">+ Imprimante</button>':''}</div></div>
      <div class="printer-note">Android natif : Bluetooth/USB ESC/POS. L’impression système reste disponible en secours. Le TCP réseau est préparé mais volontairement non activé sur Capacitor 7.</div>
      ${discovered.length?'<section class="discovered-printers"><h3>Périphériques détectés</h3>'+discovered.map((d,i)=>'<button class="secondary discovered-printer" data-discovered-printer="'+i+'"><strong>'+esc(d.name)+'</strong><span>'+esc(printerTypeLabel(d.connectionType))+' · '+esc(d.detail||d.address)+'</span></button>').join('')+'</section>':''}
      <section class="printer-grid">${state.printers.length?state.printers.map(p=>`<article class="printer-card"><div class="terminal-card-head"><div><strong>${esc(p.label)}</strong><small>${esc(printerRoleLabel(p.role))} · ${esc(printerTypeLabel(p.connection_type))}</small></div><span class="printer-status printer-${esc(p.status)}">${esc(p.status)}</span></div><div class="terminal-meta"><div>Adresse <strong>${esc(p.address||'—')}</strong></div><div>Largeur <strong>${Number(p.chars_per_line)||42} car.</strong></div><div>Auto <strong>${p.auto_print?'Oui':'Non'}</strong></div></div><div class="printer-actions"><button class="secondary" data-test-printer="${p.id}">Test</button>${canManageSettings()?'<button class="secondary" data-edit-printer="'+p.id+'">Modifier</button>':''}</div></article>`).join(''):'<div class="empty"><h3>Aucune imprimante configurée</h3><p>Ajoutez une imprimante système ou détectez un périphérique Bluetooth/USB.</p></div>'}</section>
    </main></div>`;
}
async function smartPrintReceipt(receipt){
  const printer=activePrinter('receipt');
  if(!printer||printer.connection_type==='system')return printReceipt(receipt);
  try{
    await printEscPosText(printer,buildReceiptText(receipt,{restaurantName:state.restaurant?.name||'ReMaPro POS',currency:state.restaurant?.currency||'CHF',width:printer.chars_per_line}));
    await markPrinter(printer,'online');
  }catch(error){
    await markPrinter(printer,'error');recordDiagnostic('printer.error',{role:'receipt',connectionType:String(printer.connection_type||''),message:error.message||String(error)});
    state.error='Impression ESC/POS impossible, bascule vers impression système : '+(error.message||String(error));
    render();printReceipt(receipt);
  }
}
async function autoPrintProductionItems(orderId,sentIds){
  const ids=new Set((sentIds||[]).map(String));
  if(!ids.size)return;
  const order=state.productionQueue.find(x=>x.id===orderId);
  if(!order)return;
  const selected={...order,items:(order.items||[]).filter(i=>ids.has(String(i.id)))};
  for(const role of ['kitchen','bar']){
    const printer=activePrinter(role);
    const items=selected.items.filter(i=>i.station_snapshot===role);
    if(!items.length||!printer?.auto_print)continue;
    if(['system','network'].includes(printer.connection_type))continue;
    try{
      await printEscPosText(printer,buildProductionText({...selected,items},{station:role,width:printer.chars_per_line}));
      await markPrinter(printer,'online');
    }catch(error){
      await markPrinter(printer,'error');recordDiagnostic('printer.error',{role,connectionType:String(printer.connection_type||''),message:error.message||String(error)});
      state.error='Auto-impression '+printerRoleLabel(role)+' impossible : '+(error.message||String(error));
    }
  }
}
async function smartPrintProduction(order){
  const items=Array.isArray(order.items)?order.items:[];
  const roles=[...new Set(items.flatMap(productionStationsForItem))];
  if(!roles.length)return printProductionOrder(order);
  const printedRoles=new Set();
  for(const role of roles){
    const printer=activePrinter(role);
    if(!printer||printer.connection_type==='system')continue;
    try{
      await printEscPosText(printer,buildProductionText(order,{station:role,width:printer.chars_per_line}));
      printedRoles.add(role);
      await markPrinter(printer,'online');
    }catch(error){await markPrinter(printer,'error');recordDiagnostic('printer.error',{role,connectionType:String(printer.connection_type||''),message:error.message||String(error)});state.error='Impression '+printerRoleLabel(role)+' impossible : '+(error.message||String(error))}
  }
  const remaining=items.flatMap(item=>{
    const stations=productionStationsForItem(item);
    if(!stations.length)return [item];
    return stations.filter(station=>!printedRoles.has(station))
      .map(station=>({...item,station_snapshot:station,printStation:station}));
  });
  if(remaining.length)printProductionOrder({...order,items:remaining});
}

async function refreshProductionQueue(){
  if(!state.restaurant)return;
  if(!state.online){
    state.productionQueue=await kvGet(productionKey(state.restaurant.id))||state.productionQueue||[];
    state.kdsMetrics=await kvGet(kdsMetricsKey(state.restaurant.id))||state.kdsMetrics||{stations:[],products:[]};
    return;
  }
  try{
    const r=await posFunction({action:'production_queue',restaurantId:state.restaurant.id});
    state.productionQueue=r.rows||[];
    state.kdsMetrics=r.metrics&&typeof r.metrics==='object'?r.metrics:{stations:[],products:[]};
    await Promise.all([kvSet(productionKey(state.restaurant.id),state.productionQueue),kvSet(kdsMetricsKey(state.restaurant.id),state.kdsMetrics)]);
  }catch(error){state.error=error.message||String(error)}
}
async function refreshFloorData(){
  if(!state.restaurant)return;
  if(!state.online){
    state.tables=await kvGet(tablesKey(state.restaurant.id))||state.tables||[];
    state.openOrders=await kvGet(openOrdersKey(state.restaurant.id))||state.openOrders||[];
    const cachedFloor=await kvGet(floorPlanKey(state.restaurant.id));
    state.floorPlan=cachedFloor?.plan||cachedFloor||state.floorPlan||null;
    state.floorReservations=Array.isArray(cachedFloor?.reservations)?cachedFloor.reservations:state.floorReservations||[];
    return;
  }
  try{
    const [tables,orders,floor]=await Promise.all([
      posFunction({action:'list_tables',restaurantId:state.restaurant.id}),
      posFunction({action:'list_open_orders',restaurantId:state.restaurant.id}),
      posFunction({action:'floor_plan_current',restaurantId:state.restaurant.id}).catch(()=>({plan:null}))
    ]);
    state.tables=state.configurationBundle?.document?.tables||tables.rows||[];
    state.openOrders=mergePendingOrders(orders.rows||[],state.openOrders,await queueAll(),state.restaurant.id);
    state.floorPlan=state.configurationBundle?.document?.floorPlan||floor.plan||null;
    state.floorReservations=Array.isArray(floor.reservations)?floor.reservations:[];
    const zones=Array.isArray(state.floorPlan?.document?.zones)?state.floorPlan.document.zones:[];
    if(!zones.some(z=>z.id===state.floorZoneId))state.floorZoneId=zones[0]?.id||'';
    await Promise.all([saveFloorCache(),kvSet(floorPlanKey(state.restaurant.id),{plan:state.floorPlan,reservations:state.floorReservations})]);
  }catch(error){state.error=error.message||String(error)}
}
async function saveReceipt(receipt){
  if(!receipt?.receiptNumber||!state.restaurant)return;
  const normalized={...receipt,receipt_number:receipt.receipt_number||receipt.receiptNumber,total:Number(receipt.total)||0,status:receipt.status||'paid'};
  state.receipts=[normalized,...state.receipts.filter(x=>(x.receipt_number||x.receiptNumber)!==normalized.receipt_number)].slice(0,50);
  await kvSet(receiptsKey(state.restaurant.id),state.receipts);
  const printer=activePrinter('receipt');
  if(printer?.auto_print&&printer.connection_type!=='system'&&printer.connection_type!=='network'){
    state.pendingAutoReceiptNumber=normalized.receipt_number;
  }
}
async function refreshReceipts(){
  if(!state.restaurant)return;
  if(!state.online){state.receipts=await kvGet(receiptsKey(state.restaurant.id))||state.receipts||[];return}
  try{
    const r=await posFunction({action:'recent_receipts',restaurantId:state.restaurant.id,limit:50});
    state.receipts=r.rows||[];
    await kvSet(receiptsKey(state.restaurant.id),state.receipts);
    if(state.pendingAutoReceiptNumber){
      const pending=state.receipts.find(x=>(x.receipt_number||x.receiptNumber)===state.pendingAutoReceiptNumber);
      if(pending){state.pendingAutoReceiptNumber='';await smartPrintReceipt(pending)}
    }
  }catch(error){state.error=error.message||String(error)}
}
async function executeQueued(item){
  assertQueuedOperator(item);
  if(item.action==='open_cash_session'){
    const r=await posFunction({action:'open_cash_session',restaurantId:item.restaurantId,...queuedPayload(item)});
    if(state.cashSession?.id===item.payload.sessionId){state.cashSession={...state.cashSession,...r.session,synced:true};await kvSet(sessionKey(item.restaurantId),state.cashSession)}
    return r;
  }
  if(item.action==='commit_order'){
    const r=await posFunction({action:'commit_order',restaurantId:item.restaurantId,order:item.payload.order});
    if(r.receipt)await saveReceipt(r.receipt);
    return r;
  }
  if(item.action==='save_open_order'){
    return posFunction({action:'save_open_order',restaurantId:item.restaurantId,order:item.payload.order});
  }
  if(item.action==='append_order_items'){
    return posFunction({action:'append_order_items',restaurantId:item.restaurantId,...queuedPayload(item)});
  }
  if(item.action==='send_to_production'){
    return posFunction({action:'send_to_production',restaurantId:item.restaurantId,...queuedPayload(item)});
  }
  if(item.action==='update_production_item'){
    return posFunction({action:'update_production_item',restaurantId:item.restaurantId,...queuedPayload(item)});
  }
  if(item.action==='set_production_priority'){
    return posFunction({action:'set_production_priority',restaurantId:item.restaurantId,...queuedPayload(item)});
  }
  if(item.action==='recall_production_order'){
    return posFunction({action:'recall_production_order',restaurantId:item.restaurantId,...queuedPayload(item)});
  }
  if(item.action==='settle_open_order'){
    const r=await posFunction({action:'settle_open_order',restaurantId:item.restaurantId,...queuedPayload(item)});
    if(r.receipt)await saveReceipt(r.receipt);
    state.openOrders=state.openOrders.filter(x=>x.id!==item.payload.orderId);
    await saveFloorCache();
    return r;
  }
  if(item.action==='settle_open_order_split'){
    const r=await posFunction({action:'settle_open_order_split',restaurantId:item.restaurantId,...queuedPayload(item)});
    if(r.receipt)await saveReceipt(r.receipt);
    state.openOrders=state.openOrders.filter(x=>x.id!==item.payload.orderId);
    await saveFloorCache();
    return r;
  }
  if(item.action==='close_cash_session'){
    const r=await posFunction({action:'close_cash_session',restaurantId:item.restaurantId,...queuedPayload(item)});
    if(state.cashSession?.id===item.payload.sessionId){
      state.lastClosedSession={...(r.session||{}),businessDate:state.cashSession.businessDate};
      await kvSet('lastClosedSession:'+item.restaurantId,state.lastClosedSession);
      state.cashSession=null;await kvDelete(sessionKey(item.restaurantId));
    }
    return r;
  }
  throw new Error('UNKNOWN_QUEUE_ACTION');
}
async function flushQueueInternal({force=false}={}){
  if(state.trainingMode)return;
  if(!state.online||!state.restaurant)return;
  const list=await queueAll();
  let floorChanged=false,productionChanged=false,confirmed=false;
  for(const item of list){
    if(item.restaurantId!==state.restaurant.id)continue;
    if(!force&&!queueRetryDue(item))break;
    try{
      await executeQueued(item);confirmed=true;
      if(['save_open_order','append_order_items','send_to_production','update_production_item','set_production_priority','recall_production_order','settle_open_order','settle_open_order_split'].includes(item.action))floorChanged=true;
      if(['append_order_items','send_to_production','update_production_item','set_production_priority','recall_production_order'].includes(item.action))productionChanged=true;
      await queueDelete(item.client_event_id);
    }catch(error){
      if(item.action==='open_cash_session'&&definitiveQueueRejection(error)&&state.cashSession?.id===item.payload.sessionId){
        state.cashSession=null;
        await kvDelete(sessionKey(item.restaurantId));
        await queueDelete(item.client_event_id);
        state.error='Ouverture de caisse refusée : '+(error.message||String(error));
        recordDiagnostic('cash_session.open_rejected',{status:Number(error?.status)||0,message:error.message||String(error)});
        break;
      }
      // Explicit transactional rejection: the server has NOT closed the session.
      // Let the cashier settle the newly discovered notes, then count again.
      if(item.action==='close_cash_session'&&error?.message==='OPEN_ORDERS_EXIST'&&state.cashSession?.id===item.payload.sessionId){
        state.cashSession={...state.cashSession,status:'open'};
        await kvSet(sessionKey(item.restaurantId),state.cashSession);
        await queueDelete(item.client_event_id);
        state.closingReport=null;state.error=t('serviceCloseBlocked');floorChanged=true;
        break;
      }
      const message=error?.message==='OFFLINE_OPERATOR_REAUTH'
        ?'Reconnectez '+(error.operatorName||'l’opérateur d’origine')+' pour synchroniser cette action.'
        :(error.message||String(error));
      const attempts=Number(item.attempts||0)+1,lastAttemptAt=new Date().toISOString(),nextRetryAt=new Date(Date.now()+queueRetryDelayMs(attempts)).toISOString();
      await queuePut({...item,attempts,last_error:message,last_attempt_at:lastAttemptAt,next_retry_at:nextRetryAt});
      recordDiagnostic('sync.queue_error',{action:item.action,attempts,message,nextRetryAt});
      state.error='Synchronisation: '+message;
      break
    }
  }
  if(floorChanged&&state.online)await refreshFloorData();
  if(productionChanged&&state.online)await refreshProductionQueue();
  if(state.pendingAutoReceiptNumber&&state.online)await refreshReceipts();
  state.syncLastRun=new Date().toISOString();
  await updateQueueCount();
  if(confirmed&&!state.queueCount){state.syncConfirmedAt=state.syncLastRun;await kvSet('syncConfirmedAt:'+state.restaurant.id,state.syncConfirmedAt)}
  render();
}
let queueFlushAgain=false,queueFlushForce=false;
async function flushQueue({force=false}={}){
  queueFlushAgain=true;
  queueFlushForce=queueFlushForce||force;
  if(queueFlushPromise)return queueFlushPromise;
  // An action can be queued after the active pass has already read its snapshot.
  // Drain another pass serially instead of leaving the new action pending.
  queueFlushPromise=(async()=>{
    try{
      do{
        queueFlushAgain=false;
        const runForce=queueFlushForce;
        queueFlushForce=false;
        await flushQueueInternal({force:runForce});
      }while(queueFlushAgain);
    }finally{queueFlushPromise=null}
  })();
  return queueFlushPromise;
}
async function queueCommand(action,payload,options={}){
  if(state.trainingMode)throw new Error('TRAINING_REAL_ACTION_BLOCKED');
  if(!currentSubscriptionAccess().allowed&&!(expiredServiceContinuity()&&action==='close_cash_session'))throw new Error('SUBSCRIPTION_REQUIRED');
  const item=queuedItem(action,state.restaurant.id,payload,options);
  await queuePut(item);await updateQueueCount();return item;
}
function resetRestaurantRuntime(){
  Object.assign(state,{
    bootstrap:null,configurationBundle:null,category:'',productSearch:'',cart:[],error:'',queueCount:0,cashSession:null,
    receipts:[],serviceType:'dine_in',tableLabel:'',covers:1,tables:[],openOrders:[],floorPlan:null,floorReservations:[],floorZoneId:'',
    pendingNewOrder:false,view:'sale',activeOrderId:null,activeTableId:null,productionQueue:[],productionStation:'all',serviceReport:null,
    terminals:[],terminalIntents:[],printers:[],discoveredPrinters:[],operators:[],operator:null,operatorRequired:false,foodCostReport:null,
    providerConnections:[],directOrders:[],availabilityRows:[],syncConfirmedAt:'',lastClosedSession:null,closingBusy:false,closingReport:null,
    closingError:'',mobilePanel:'products',syncLastRun:'',paymentBusy:false,layoutPageId:'',layoutCategoryId:''
  });
  state.support={tickets:[],loaded:false,loading:false,error:'',lastReply:'',selectedTicket:null,messages:[],conversationLoading:false};
  state.academy={...state.academy,query:'',scope:'all',role:'',module:'',selectedTopic:'',selectedPath:'',troubleshoot:'',progress:[],loaded:false,loading:false,managerVisibility:false,managerRows:[]};
  resetTraining();
  applyPosSettings(null);
}
async function bootstrapRestaurant(restaurant){
  resetRestaurantRuntime();
  state.restaurant=restaurant;state.entitlement=subscriptionAccessForIdentity(state.identity,restaurant.organization_id);
  state.syncConfirmedAt=await kvGet('syncConfirmedAt:'+restaurant.id)||'';
  state.lastClosedSession=await kvGet('lastClosedSession:'+restaurant.id)||null;
  applyPosSettings(null);
  state.receipts=await kvGet(receiptsKey(restaurant.id))||[];
  state.tables=await kvGet(tablesKey(restaurant.id))||[];
  state.openOrders=await kvGet(openOrdersKey(restaurant.id))||[];
  {const cachedFloor=await kvGet(floorPlanKey(restaurant.id));state.floorPlan=cachedFloor?.plan||cachedFloor||null;state.floorReservations=Array.isArray(cachedFloor?.reservations)?cachedFloor.reservations:[];}
  state.floorZoneId=state.floorPlan?.document?.zones?.[0]?.id||'';
  state.productionQueue=await kvGet(productionKey(restaurant.id))||[];
  state.terminals=await kvGet(terminalsKey(restaurant.id))||[];
  state.printers=await kvGet(printersKey(restaurant.id))||[];
  state.providerConnections=await kvGet(providersKey(restaurant.id))||[];
  state.operators=await kvGet(operatorsKey(restaurant.id))||[];
  state.operatorRequired=state.operators.some(x=>x.active!==false);
  const cachedOperator=currentOperatorSession();
  state.operator=state.operatorRequired&&operatorSessionUsable(cachedOperator,restaurant.id)?cachedOperator.operator:null;
  state.cashSession=await kvGet(sessionKey(restaurant.id));
  state.availabilityRows=await kvGet(availabilityCacheKey(restaurant.id))||[];
  const cached=await kvGet(catalogKey(restaurant.id));if(cached)state.bootstrap=cached;
  state.configurationBundle=null;
  let managed=await kvGet(configurationSnapshotKey(restaurant.id));
  if(managed?.bundle?.payload){
    const verified=await readCachedConfigurationSnapshot(managed);
    if(!verified){recordDiagnostic('configuration.cache_invalid',{restaurantId:restaurant.id});managed=null}
    else managed={...managed,bundle:verified,bootstrap:{...(managed.bootstrap||{}),catalog:verified.document.catalog,layout:verified.document.layout,configurationBundleVersion:verified.version},tables:verified.document.tables||managed.tables,settings:normalizePosSettings(verified.settings)};
  }else if(managed?.bundle){
    // Pre-integrity-cache snapshots cannot be authenticated. Keep dedicated legacy caches instead.
    recordDiagnostic('configuration.cache_legacy_ignored',{restaurantId:restaurant.id});managed=null;
  }
  if(managed?.bootstrap&&Number.isSafeInteger(Number(managed.bootstrap.configurationRevision))){
    state.bootstrap=managed.bootstrap;
    state.tables=Array.isArray(managed.tables)?managed.tables:state.tables;
    state.terminals=publishedDeviceProfiles(state.terminals,managed.bundle,'terminals');
    state.printers=publishedDeviceProfiles(state.printers,managed.bundle,'printers');
    if(!state.providerConnections.length&&Array.isArray(managed.providers))state.providerConnections=managed.providers;
    state.configurationBundle=Number(managed.bundle?.version)===Number(managed.bootstrap.configurationBundleVersion)?managed.bundle:null;
    applyPosSettings(managed.settings);
    if(state.configurationBundle?.document?.floorPlan)state.floorPlan=state.configurationBundle.document.floorPlan;
  }
  render();
  const device=await ensureDevice();
  if(state.online){
    try{
      await posFunction({action:'heartbeat',restaurantId:restaurant.id,device});
      const head=await posFunction({action:'configuration_head',restaurantId:restaurant.id});
      if(head?.legacy===true){
        const data=await posFunction({action:'bootstrap',restaurantId:restaurant.id,deviceId:device.id});
        if(state.restaurant?.id!==restaurant.id)throw new Error('RESTAURANT_CHANGED_DURING_SYNC');
        applyPosSettings(head.settings);state.configurationBundle=null;state.bootstrap=data;state.entitlement=data?.entitlement||state.entitlement;
        await kvSet(catalogKey(restaurant.id),state.bootstrap);
      }else{
        const runtime=await posFunction({action:'bootstrap',restaurantId:restaurant.id,deviceId:device.id});
        if(state.restaurant?.id!==restaurant.id)throw new Error('RESTAURANT_CHANGED_DURING_SYNC');
        state.entitlement=runtime?.entitlement||state.entitlement;
        await refreshHubManagedConfiguration(head);
        state.bootstrap={...(state.bootstrap||{}),profile:runtime?.profile||state.bootstrap?.profile||null,serverCursor:Number(runtime?.serverCursor)||Number(state.bootstrap?.serverCursor)||0,capabilities:runtime?.capabilities||state.bootstrap?.capabilities||{}};
        if(runtime?.openSession)state.bootstrap.openSession=runtime.openSession;else delete state.bootstrap.openSession;
      }
      const data=state.bootstrap||{};
      if(data.openSession){
        state.cashSession={id:data.openSession.id,businessDate:data.openSession.business_date||data.openSession.businessDate,status:'open',openingCash:Number(data.openSession.opening_cash??data.openSession.openingCash)||0,synced:true};
        await kvSet(sessionKey(restaurant.id),state.cashSession);
      }else if(state.online){
        state.cashSession=null;await kvDelete(sessionKey(restaurant.id));
      }
      await refreshOperators();
      await Promise.all([refreshOperationalData(),refreshAvailability()]);
      await kvSet(configurationSnapshotKey(restaurant.id),{
        bootstrap:state.bootstrap,tables:state.tables,terminals:state.terminals,
        printers:state.printers,providers:state.providerConnections,bundle:state.configurationBundle,settings:state.posSettings
      });
      startDirectOrderPolling()
    }catch(error){state.error=error.message||String(error)}
  }
  await updateQueueCount();render();flushQueue().catch(()=>{});
}
async function refreshCashSessionState(){
  if(!state.online||!state.restaurant)return false;
  const restaurantId=state.restaurant.id,device=await ensureDevice();
  const runtime=await posFunction({action:'bootstrap',restaurantId,deviceId:device.id});
  if(state.restaurant?.id!==restaurantId)return false;
  state.entitlement=runtime?.entitlement||state.entitlement;
  const queued=await queueAll();
  const pendingOpen=queued.some(x=>x.restaurantId===restaurantId&&x.action==='open_cash_session'&&x.payload?.sessionId===state.cashSession?.id);
  const pendingClose=queued.some(x=>x.restaurantId===restaurantId&&x.action==='close_cash_session'&&x.payload?.sessionId===runtime?.openSession?.id);
  if(runtime?.openSession){
    state.cashSession={
      id:runtime.openSession.id,
      businessDate:runtime.openSession.business_date||runtime.openSession.businessDate,
      status:pendingClose?'closing':'open',
      openingCash:Number(runtime.openSession.opening_cash??runtime.openSession.openingCash)||0,
      synced:true
    };
    await kvSet(sessionKey(restaurantId),state.cashSession);
  }else if(!pendingOpen){
    state.cashSession=null;
    await kvDelete(sessionKey(restaurantId));
  }
  return true;
}
async function openCachedIdentity(cached,message=''){
  if(!cached||typeof cached!=='object')return false;
  const restaurants=accessibleRestaurants(cached);
  if(!restaurants.length)return false;
  state.identity={...cached,restaurants};
  const preferred=await kvGet('restaurantId');
  const target=restaurants.find(r=>r.id===preferred)||restaurants[0]||null;
  if(target){await kvSet('restaurantId',target.id);await bootstrapRestaurant(target)}
  if(message)state.error=message;
  return true;
}
async function loadAccount(){
  state.busy=true;state.error='';render();
  const cached=await kvGet('identity');
  if(!state.online){
    const ok=await openCachedIdentity(cached,'Mode hors ligne — identité et restaurant chargés depuis SQLite.');
    if(!ok)state.error='Première connexion nécessaire : reconnectez Internet une fois pour initialiser ReMaPro POS.';
    state.busy=false;render();return;
  }
  try{
    state.identity=await loadIdentity();
    await kvSet('identity',state.identity);
    const preferred=await kvGet('restaurantId'),restaurants=state.identity.restaurants||[];
    const target=restaurants.find(r=>r.id===preferred)||restaurants[0]||null;
    if(target){await kvSet('restaurantId',target.id);await bootstrapRestaurant(target)}
  }catch(error){
    const message=error.message||String(error);
    if(/AUTH/.test(message)){
      signOut();await kvDelete('identity');state.identity=null;state.error=message;
    }else if(!(await openCachedIdentity(cached,'Serveur indisponible — mode cache local actif.'))){
      state.error=message;
    }
  }finally{state.busy=false;render()}
}
async function logoutPos(){
  signOut();clearOperatorSession();await kvDelete('identity');
  resetRestaurantRuntime();
  state.identity=null;state.restaurant=null;state.entitlement=null;render();
}
async function openSession(openingCash){
  if(!requireOperatorPermission('cash'))return;
  const amount=parseCashAmount(openingCash);
  if(amount===null){uiAlert(t('invalidAmount'));return}
  if(state.cashSession||state.busy)return;
  state.busy=true;
  try{
  const device=await ensureDevice();
  const session={id:uuid(),businessDate:dateKey(),status:'open',openingCash:amount,synced:false};
  state.cashSession=session;await kvSet(sessionKey(state.restaurant.id),session);
  await queueCommand('open_cash_session',{sessionId:session.id,deviceId:device.id,businessDate:session.businessDate,openingCash:session.openingCash});
  render();flushQueue().catch(()=>{});
  }finally{state.busy=false}
}
async function closeSession(countedCash){
  if(!requireOperatorPermission('cash'))return;
  const amount=parseCashAmount(countedCash);
  if(amount===null){uiAlert(t('invalidAmount'));return}
  await updateQueueCount();
  if(!state.online||!closingChecks(state).canClose){uiAlert(t('serviceCloseBlocked'));return}
  state.cashSession={...state.cashSession,status:'closing'};await kvSet(sessionKey(state.restaurant.id),state.cashSession);
  await queueCommand('close_cash_session',{sessionId:state.cashSession.id,countedCash:amount});
  render();flushQueue().catch(()=>{});
}
async function prepareClosing(){
  if(state.closingBusy)return;
  state.view='closing';state.closingBusy=true;state.closingError='';state.closingReport=null;render();
  const restaurantId=state.restaurant?.id,businessDate=state.cashSession?.businessDate||dateKey();
  try{
    await flushQueue({force:true});await updateQueueCount();
    if(state.online){
      await Promise.all([refreshFloorData(),refreshTerminals()]);
      const result=await posFunction({action:'service_report',restaurantId,businessDate});
      if(state.restaurant?.id===restaurantId)state.closingReport=result.report||null;
    }
  }catch(error){state.closingError=error.message||String(error)}
  finally{state.closingBusy=false;if(state.view==='closing')render()}
}
function closingView(){
  const checks=closingChecks(state),report=state.closingReport;
  const blockers=[['serviceCloseNotes',checks.open,'floor'],['serviceCloseDraft',checks.draft,'sale'],['serviceCloseQueue',checks.pending,'sync'],['serviceCloseTerminals',checks.terminals,'terminals']];
  return `<div class="shell">${topbar()}<main class="service-close-page"><div class="floor-head"><div><h1>${t('closeCash')}</h1><p>${esc(state.cashSession?.businessDate||'')} · ${esc(state.restaurant.name)}</p></div><button class="secondary" id="closing-refresh" ${state.closingBusy?'disabled':''}>${t('serviceRefresh')}</button></div>
  <section class="card"><h2>${t('serviceCloseChecks')}</h2><div class="service-close-checks">${blockers.map(([label,count,view])=>`<button class="secondary ${count?'needs-action':''}" data-closing-view="${view}"><span>${t(label)}</span><strong>${count}</strong></button>`).join('')}</div><p>${t(checks.canClose?'serviceCloseReady':'serviceCloseBlocked')}</p></section>
  <section class="card"><h2>${t('serviceClosePayments')}</h2><p class="muted">${t('serviceClosePaymentsHint')}</p>${report?`<div class="service-payment-rows">${(report.payments||[]).map(x=>`<div><span>${esc(String(x.method||'').toUpperCase())}</span><strong>${money(x.amount)}</strong></div>`).join('')}<div><span>${t('refunds')}</span><strong>${money(report.refundTotal)}</strong></div><div><span>${t('netSales')}</span><strong>${money(report.netSales)}</strong></div></div>`:`<p role="status">${t(state.closingBusy?'serviceLoading':'serviceReportUnavailable')}</p>`}</section>
  ${state.closingError?`<p class="notice error">${esc(state.closingError)}</p>`:''}
  ${!state.online?`<p class="notice">${t('serviceCloseOffline')}</p>`:''}
  <section class="card"><p>${t('serviceCloseCountHint')}</p><button class="primary wide" id="closing-count" ${!checks.canClose||state.closingBusy||!state.online||!report?'disabled':''}>${t('serviceCountAndClose')}</button></section></main></div>`;
}
function linePayload(x){
  const modifiers=Array.isArray(x.modifiers)?x.modifiers.filter(m=>m?.kind!=='remapro_availability'):[];
  if(x.availability_key)modifiers.push({kind:'remapro_availability',availabilityKey:String(x.availability_key),mode:String(x.availability_mode||''),layoutButtonId:String(x.layout_button_id||'')});
  return {
    id:uuid(),catalog_item_id:x.quick?null:(x.catalog_item_id||x.id),recipe_id:x.recipe_id,sku:x.sku,name:x.name,
    quantity:x.qty,unit_price:x.price,tax_rate:x.tax_rate,
    production_station:x.production_station||'kitchen',note:x.note||'',modifiers
  };
}
function orderLines(){return state.cart.map(linePayload)}
function deltaLines(){return state.cart.filter(x=>x.delta).map(linePayload)}
function hasPendingDelta(){return state.cart.some(x=>x.delta)}
function orderUsesTable(order,tableId,label=''){
  return String(order?.table_id||'')===String(tableId)||Array.isArray(order?.linked_table_ids)&&order.linked_table_ids.some(id=>String(id)===String(tableId))||(!order?.table_id&&String(order?.table_label||'')===String(label||''));
}
function openTable(table){
  const existing=state.openOrders.find(o=>orderUsesTable(o,table.id,table.label));
  if(!existing&&blockExpiredNewSale())return;
  if(state.pendingNewOrder&&existing){state.error=t('tableOccupied');return render()}
  state.pendingNewOrder=false;state.mobilePanel=existing?'cart':'products';
  state.serviceType='dine_in';
  if(existing){
    state.activeTableId=existing.table_id||table.id;state.tableLabel=existing.table_label||table.label;
    state.activeOrderId=existing.id;state.covers=Number(existing.covers)||table.seats||1;
    const locked=existing.status!=='open';
    state.cart=(existing.items||[]).map(item=>({
      id:item.catalog_item_id||('saved:'+item.id),catalog_item_id:item.catalog_item_id||null,line_id:item.id,
      recipe_id:item.recipe_id||null,sku:item.sku_snapshot||'',name:item.name_snapshot,
      price:Number(item.unit_price)||0,tax_rate:Number(item.tax_rate)||0,production_station:item.station_snapshot||'kitchen',
      qty:Number(item.quantity)||1,quick:!item.catalog_item_id,locked,delta:false,modifiers:Array.isArray(item.modifiers)?item.modifiers:[],note:item.note||''
    }));
  }else{
    state.activeTableId=table.id;state.tableLabel=table.label;
    state.activeOrderId=uuid();state.covers=table.seats||1;state.cart=[];
  }
  state.view='sale';render();
}
async function confirmDraftExit(){
  const hasEditableItems=state.cart.some(x=>!x.locked||x.delta);
  if(!hasEditableItems)return true;
  return uiConfirm({title:t('discardDraftTitle'),message:t('discardDraftMessage'),confirmLabel:t('continue'),danger:true});
}
async function openTables(){
  if(!(await confirmDraftExit()))return;
  state.pendingNewOrder=false;state.error='';state.view='floor';
  await refreshFloorData();render();
}
async function startNewOrder(){
  if(blockExpiredNewSale())return;
  if(!(await confirmDraftExit()))return;
  state.mobilePanel='products';state.error='';state.activeOrderId=null;state.activeTableId=null;state.tableLabel='';state.cart=[];state.covers=1;
  if(!state.tables.length){state.pendingNewOrder=false;state.serviceType='dine_in';state.view='sale';render();return}
  state.pendingNewOrder=true;state.view='floor';await refreshFloorData();render();
}
async function addDiningTable(){
  if(!canManageSettings())return;
  const form=await uiFields({title:t('addTable'),fields:[
    {name:'label',label:t('tableName'),value:t('tableNameExample'),required:true},
    {name:'seats',label:t('seats'),value:'2',type:'number',inputMode:'numeric',min:'0',max:'99',step:'1',required:true}
  ]});if(!form?.label?.trim())return;
  const label=String(form.label).trim(),seats=Math.max(0,Math.min(99,Math.trunc(Number(form.seats)||2)));
  try{
    const r=await posFunction({action:'sync_tables',restaurantId:state.restaurant.id,tables:[{label:label.trim(),seats,area:'Salle',sortOrder:state.tables.length}],replace:false});
    state.tables=r.rows||state.tables;await saveFloorCache();state.error='';render();
  }catch(error){state.error=error.message||String(error);render()}
}
function localOpenOrder(order,status='open'){
  return {
    id:order.id,business_date:order.businessDate,table_id:order.tableId||null,table_label:order.tableLabel||null,
    service_type:order.serviceType,status,currency:order.currency,covers:order.covers,
    total:order.lines.reduce((s,x)=>s+Number(x.quantity)*Number(x.unit_price),0),
    items:order.lines.map(x=>({id:x.id,order_id:order.id,catalog_item_id:x.catalog_item_id,recipe_id:x.recipe_id,name_snapshot:x.name,sku_snapshot:x.sku,quantity:x.quantity,unit_price:x.unit_price,tax_rate:x.tax_rate,line_total:Number(x.quantity)*Number(x.unit_price),station_snapshot:x.production_station||'kitchen',kitchen_status:'new',note:x.note||null,modifiers:Array.isArray(x.modifiers)?x.modifiers:[]})),
    updated_at:new Date().toISOString()
  };
}
function buildOpenOrder(orderId,eventId){
  return {
    id:orderId,clientEventId:eventId,deviceId:null,cashSessionId:state.cashSession.id,businessDate:state.cashSession.businessDate,
    serviceType:state.serviceType,tableId:state.activeTableId,tableLabel:state.tableLabel,covers:Number(state.covers)||0,
    currency:state.restaurant.currency||'CHF',lines:orderLines(),occurredAt:new Date().toISOString()
  };
}
async function saveOpenOrder(){
  if(!requireOperatorPermission('sale'))return;
  if(blockExpiredNewSale())return;
  if(orderLocked()){uiAlert('Cette note a déjà été envoyée en production.');return}
  if(!state.cart.length||!state.cashSession||state.cashSession.status!=='open')return;
  const device=await ensureDevice(),orderId=state.activeOrderId||uuid(),eventId=uuid(),order=buildOpenOrder(orderId,eventId);
  order.deviceId=device.id;
  await queuePut(queuedItem('save_open_order',state.restaurant.id,{order},{clientEventId:eventId}));
  const local=localOpenOrder(order,'open');
  state.openOrders=[local,...state.openOrders.filter(x=>x.id!==orderId)];
  await saveFloorCache();state.cart=[];state.activeOrderId=null;state.activeTableId=null;state.tableLabel='';state.view='floor';
  await updateQueueCount();render();flushQueue().catch(()=>{});
}


async function acceptDirectOrder(id){
  if(!requireOperatorPermission('sale'))return;
  if(blockExpiredNewSale())return;
  if(!state.online){uiAlert(t('connectionRequired'));return}
  const direct=state.directOrders.find(x=>String(x.id)===String(id));if(!direct||!['pending','accepted','imported'].includes(direct.status))return;
  if(!state.cashSession||state.cashSession.status!=='open'){uiAlert(t('directCashRequired'));return}
  try{
    if(direct.status==='imported'&&direct.pos_order_id){
      const sent=await posFunction({action:'send_to_production',restaurantId:state.restaurant.id,orderId:direct.pos_order_id});
      await autoPrintProductionItems(direct.pos_order_id,sent.order?.sentItemIds||[]);
      await Promise.all([refreshDirectOrders(),refreshFloorData(),refreshProductionQueue()]);
      state.view='directOrders';state.error=t('directSentKds');render();return;
    }
    if(direct.status==='pending')await posFunction({action:'claim_direct_order',restaurantId:state.restaurant.id,directOrderId:direct.id});
    const cart=directOrderCart(direct);if(!cart.length)throw new Error(t('directEmpty'));
    const device=await ensureDevice(),orderId=direct.pos_order_id||uuid(),eventId=uuid(),table=direct.service_type==='dine_in'?(state.tables||[]).find(x=>String(x.label||'').trim().toLocaleLowerCase()===String(direct.table_label||'').trim().toLocaleLowerCase()&&!state.openOrders.some(o=>o.table_id===x.id)):null;
    let local=state.openOrders.find(x=>String(x.id)===String(orderId))||null;
    if(!direct.pos_order_id){
      const lines=cart.map(linePayload),order={id:orderId,clientEventId:eventId,deviceId:device.id,cashSessionId:state.cashSession.id,businessDate:state.cashSession.businessDate,serviceType:direct.service_type||'takeaway',tableId:table?.id||null,tableLabel:direct.table_label||'',covers:Number(direct.covers)||0,currency:direct.currency||state.restaurant.currency||'CHF',lines,occurredAt:new Date().toISOString()};
      const saved=await posFunction({action:'save_open_order',restaurantId:state.restaurant.id,order});local=saved?.order||localOpenOrder(order,'open');
      await posFunction({action:'link_direct_order',restaurantId:state.restaurant.id,directOrderId:direct.id,posOrderId:orderId});
    }
    const sent=await posFunction({action:'send_to_production',restaurantId:state.restaurant.id,orderId});
    await autoPrintProductionItems(orderId,sent.order?.sentItemIds||[]);
    await Promise.all([refreshDirectOrders(),refreshFloorData(),refreshProductionQueue()]);
    local=state.openOrders.find(x=>String(x.id)===String(orderId))||local;
    state.activeOrderId=orderId;state.activeTableId=local?.table_id||table?.id||null;state.tableLabel=direct.table_label||'';state.serviceType=direct.service_type||'takeaway';state.covers=Number(direct.covers)||0;
    state.cart=(local?.items||cart).map(item=>item.name_snapshot?({id:item.catalog_item_id||('saved:'+item.id),catalog_item_id:item.catalog_item_id||null,line_id:item.id,recipe_id:item.recipe_id||null,sku:item.sku_snapshot||'',name:item.name_snapshot,price:Number(item.unit_price)||0,tax_rate:Number(item.tax_rate)||0,production_station:item.station_snapshot||'kitchen',qty:Number(item.quantity)||1,quick:!item.catalog_item_id,locked:true,delta:false,modifiers:Array.isArray(item.modifiers)?item.modifiers:[],note:item.note||''}):({...item,locked:true,delta:false}));
    state.view='sale';state.error=t('directSentKds');render();
  }catch(error){state.error=error.message||String(error);recordDiagnostic('direct_orders.accept_error',{status:direct.status,message:state.error});await refreshDirectOrders();render()}
}
async function rejectDirectOrder(id){
  if(!requireOperatorPermission('cancel'))return;
  if(!state.online){uiAlert(t('connectionRequired'));return}
  const reason=await uiPrompt({title:t('directReject'),label:t('cancelReason'),required:true});if(!reason?.trim())return;
  try{await posFunction({action:'reject_direct_order',restaurantId:state.restaurant.id,directOrderId:id,reason:reason.trim()});await refreshDirectOrders();render()}
  catch(error){state.error=error.message||String(error);recordDiagnostic('direct_orders.reject_error',{message:state.error});render()}
}
function directOrdersView(){return renderDirectOrders({orders:state.directOrders,money,t,esc,online:state.online,topbar:topbar()})}

async function refreshServiceReport(targetDate=state.reportDate||dateKey()){
  if(!state.restaurant)return;
  state.reportDate=targetDate||dateKey();
  if(!state.online){state.error='Le rapport de service nécessite une connexion.';render();return}
  try{
    const [r,cost]=await Promise.all([
      posFunction({action:'service_report',restaurantId:state.restaurant.id,businessDate:state.reportDate}),
      posFunction({action:'food_cost_report',restaurantId:state.restaurant.id,businessDate:state.reportDate}).catch(()=>({report:null}))
    ]);
    state.serviceReport=r.report||null;state.foodCostReport=cost.report||null;state.error='';
  }catch(error){state.error=error.message||String(error)}
  render();
}
function printServiceReport(report){
  if(!report)return;
  const payments=Array.isArray(report.payments)?report.payments:[];
  const refunds=Array.isArray(report.refundsByMethod)?report.refundsByMethod:[];
  const taxes=Array.isArray(report.taxGroups)?report.taxGroups:[];
  const tipsByOperator=Array.isArray(report.tipsByOperator)?report.tipsByOperator:[];
  const tipRows=tipsByOperator.map(x=>'<div class="print-line"><span>Tip · '+esc(x.name||'Non attribué')+' ('+Number(x.count||0)+')</span><span>'+money(x.amount)+'</span></div>').join('');
  const sessions=report.cashSessions||{};
  const paymentRows=payments.map(x=>'<div class="print-line"><span>'+esc(String(x.method||'').toUpperCase())+' ('+Number(x.count||0)+')</span><span>'+money(x.amount)+'</span></div>').join('');
  const refundRows=refunds.map(x=>'<div class="print-line refund"><span>Remb. '+esc(String(x.method||'').toUpperCase())+'</span><span>− '+money(x.amount)+'</span></div>').join('');
  const taxRows=taxes.map(x=>'<div class="print-line"><span>TVA '+Number(x.tax_rate||0)+'%</span><span>'+money(x.tax)+'</span></div>').join('');
  const body='<div class="print-meta"><div>'+esc(state.restaurant?.name||'ReMaPro POS')+'</div><div><strong>Rapport service / Z</strong></div><div>'+esc(report.businessDate||'')+'</div></div>'
    +'<hr><div class="print-line"><span>Tickets</span><span>'+Number(report.orders||0)+'</span></div>'
    +'<div class="print-line"><span>Couverts</span><span>'+Number(report.covers||0)+'</span></div>'
    +'<div class="print-line"><span>Ticket moyen</span><span>'+money(report.averageTicket)+'</span></div>'
    +'<hr><div class="print-line"><span>CA brut</span><span>'+money(report.grossSales)+'</span></div>'
    +'<div class="print-line refund"><span>Remboursements</span><span>− '+money(report.refundTotal)+'</span></div>'
    +'<div class="print-line total"><span>CA net</span><span>'+money(report.netSales)+'</span></div>'
    +'<div class="print-line"><span>Pourboires nets</span><span>'+money(report.netTips)+'</span></div>'
    +(tipRows?'<hr><div class="print-section-title">Pourboires par employé</div>'+tipRows:'')
    +'<hr>'+paymentRows+refundRows+'<hr>'+taxRows
    +'<hr><div class="print-line"><span>Fond caisse</span><span>'+money(sessions.openingCash)+'</span></div>'
    +'<div class="print-line"><span>Espèces attendues</span><span>'+money(sessions.expectedCash)+'</span></div>'
    +'<div class="print-line"><span>Écart caisse</span><span>'+money(sessions.differenceCash)+'</span></div>';
  printHtml('RAPPORT Z',body);
}
function cleanupPrintSheet(){
  document.body.classList.remove('print-mode');
  document.querySelector('#print-sheet')?.remove();
}
function printHtml(title,bodyHtml){
  cleanupPrintSheet();
  const sheet=document.createElement('section');
  sheet.id='print-sheet';sheet.className='print-sheet';
  sheet.innerHTML='<header class="print-head"><strong>'+esc(title)+'</strong></header>'+bodyHtml;
  document.body.appendChild(sheet);document.body.classList.add('print-mode');
  window.addEventListener('afterprint',cleanupPrintSheet,{once:true});
  setTimeout(()=>{try{window.print()}catch{cleanupPrintSheet()}},80);
  setTimeout(()=>{if(document.querySelector('#print-sheet'))cleanupPrintSheet()},30000);
}
function printReceipt(receipt){
  const items=Array.isArray(receipt.items)?receipt.items:[];
  const payments=Array.isArray(receipt.payments)?receipt.payments:[];
  const refunds=Array.isArray(receipt.refunds)?receipt.refunds.filter(r=>r.status==='completed'):[];
  const taxGroups=new Map();
  for(const item of items){
    const rate=Number(item.tax_rate)||0;
    taxGroups.set(rate,(taxGroups.get(rate)||0)+Number(item.tax_amount||0));
  }
  const refundTotal=refunds.reduce((s,r)=>s+Number(r.amount||0),0);
  const tip=Number(receipt.tip_total||0);
  const when=receipt.closed_at?new Date(receipt.closed_at).toLocaleString('fr-CH'):'';
  const itemRows=items.map(i=>'<div class="print-line"><span>'+Number(i.quantity||1)+'× '+esc(i.name_snapshot)+(modifierSummary(i.modifiers)?'<small>'+esc(modifierSummary(i.modifiers))+'</small>':'')+'</span><span>'+money(i.line_total)+'</span></div>').join('')||'<div>Détail indisponible</div>';
  const taxRows=[...taxGroups.entries()].map(([rate,tax])=>'<div class="print-line"><span>TVA '+rate+'%</span><span>'+money(tax)+'</span></div>').join('');
  const paymentRows=payments.map(p=>'<div class="print-line"><span>'+esc((p.metadata?.splitLabel?p.metadata.splitLabel+' · ':'')+String(p.method||'').toUpperCase())+'</span><span>'+money(Number(p.amount||0)+Number(p.tip_amount||0))+'</span></div>').join('');
  const tipRow=tip?'<div class="print-line"><span>Pourboire</span><span>'+money(tip)+'</span></div>':'';
  const refundRow=refundTotal?'<div class="print-line refund"><span>Remboursé</span><span>− '+money(refundTotal)+'</span></div>':'';
  const body='<div class="print-meta"><div>'+esc(state.restaurant?.name||'ReMaPro POS')+'</div><div>'+esc(receipt.receipt_number||receipt.receiptNumber||'')+'</div><div>'+esc(when)+'</div><div>'+esc(receipt.table_label||receipt.service_type||'')+'</div></div>'
    +'<hr><div class="print-lines">'+itemRows+'</div><hr>'
    +'<div class="print-line total"><span>Total TTC</span><span>'+money(receipt.total)+'</span></div>'
    +tipRow+refundRow+'<div class="print-taxes">'+taxRows+'</div><hr><div class="print-payments">'+paymentRows+'</div>'
    +'<p class="print-thanks">Merci et à bientôt.</p>';
  printHtml(state.restaurant?.name||'ReMaPro POS',body);
}

function printSplitPayment(receipt,payment){
  const meta=payment?.metadata||{};
  const allocations=Array.isArray(meta.allocations)?meta.allocations:[];
  if(!allocations.length){uiAlert('Aucun détail de partage disponible pour ce paiement.');return}
  const label=meta.splitLabel||'Part individuelle';
  const taxGroups=new Map();
  for(const a of allocations){
    const tax=Number(a.tax)||0,amount=Number(a.amount)||0;
    const key=amount>0?Math.round((tax/(Math.max(amount-tax,0.0001)))*10000)/100:0;
    taxGroups.set(key,(taxGroups.get(key)||0)+tax);
  }
  const itemRows=allocations.map(a=>'<div class="print-line"><span>'+Number(a.quantity||0)+'× '+esc(a.name||'Article')+'</span><span>'+money(a.amount)+'</span></div>').join('');
  const taxTotal=allocations.reduce((s,a)=>s+Number(a.tax||0),0);
  const body='<div class="print-meta"><div>'+esc(state.restaurant?.name||'ReMaPro POS')+'</div><div><strong>'+esc(label)+'</strong></div><div>Ticket maître '+esc(receipt.receipt_number||receipt.receiptNumber||'')+'</div><div>'+esc(receipt.table_label||receipt.service_type||'')+'</div></div>'
    +'<hr><div class="print-lines">'+itemRows+'</div><hr>'
    +'<div class="print-line total"><span>Part</span><span>'+money(payment.amount)+'</span></div>'
    +(Number(payment.tip_amount)?'<div class="print-line"><span>Pourboire</span><span>'+money(payment.tip_amount)+'</span></div>':'')
    +'<div class="print-line"><span>TVA incluse</span><span>'+money(taxTotal)+'</span></div>'
    +'<hr><div class="print-line"><span>'+esc(String(payment.method||'').toUpperCase())+'</span><span>'+money(Number(payment.amount||0)+Number(payment.tip_amount||0))+'</span></div>'
    +'<p class="print-thanks">Sous-ticket de partage · ticket maître conservé.</p>';
  printHtml(label,body);
}
function printProductionOrder(order){
  const items=Array.isArray(order.items)?order.items:[];
  const itemRows=items.map(i=>{
    const details=productionModifierSummary(i.modifiers,i.printStation)||(i.note||'');
    return '<div class="print-production-line"><strong>'+Number(i.quantity||1)+'× '+esc(i.name_snapshot)+'</strong><small>'+(i.station_snapshot==='bar'?'BAR':'CUISINE')+' · '+esc(i.kitchen_status)+(details?' · '+esc(details):'')+'</small></div>';
  }).join('');
  const body='<div class="print-meta"><div class="production-title">'+esc(order.table_label||order.service_type||'Commande')+'</div><div>'+new Date().toLocaleString('fr-CH')+'</div></div><hr><div class="print-lines">'+itemRows+'</div>';
  printHtml('BON PRODUCTION',body);
}
function parseMoneyInput(value){
  const n=Number(String(value??'').trim().replace(',','.'));return Number.isFinite(n)?Math.round(n*100)/100:NaN;
}
async function askTip(defaultValue=''){
  const raw=await uiPrompt({title:t('tipTitle'),label:t('tipLabel'),value:defaultValue,placeholder:'0.00',type:'number',inputMode:'decimal',min:'0',step:'0.01'});if(raw===null)return null;
  const tip=parseMoneyInput(raw);if(!Number.isFinite(tip)||tip<0){uiAlert(t('invalidTip'));return null}return tip;
}
function normalizePaymentMethod(value){
  const v=String(value||'').trim().toLowerCase();
  if(['cash','especes','espèces'].includes(v))return'cash';
  if(['card','carte'].includes(v))return'card';
  if(v==='twint')return'twint';
  if(['voucher','bon'].includes(v))return'voucher';
  if(['invoice','facture'].includes(v))return'invoice';
  if(v==='other')return'other';
  return'';
}
function paymentMethodOptions(){
  return[['cash','Espèces'],['card','Carte'],['twint','TWINT'],['voucher','Bon'],['invoice','Facture']]
    .filter(([method])=>paymentAllowed(state.posSettings,method))
    .map(([method,label])=>'<option value="'+method+'">'+label+'</option>').join('');
}
function currentServerOrder(){return state.openOrders.find(o=>o.id===state.activeOrderId)||null}
function orderLocked(){const o=currentServerOrder();return !!o&&o.status!=='open'}
function paymentBlockedByDelta(){return orderLocked()&&hasPendingDelta()}
function progressivePaymentActive(){return currentServerOrder()?.status==='payment_pending'}
function standardPaymentBlocked(){return paymentBlockedByDelta()||progressivePaymentActive()}
async function transferCurrentOrder(){
  if(!requireOperatorPermission('transfer'))return;
  const order=currentServerOrder();
  if(!order){uiAlert('Enregistrez d’abord la note avant de la transférer.');return}
  if(!state.online){uiAlert(t('tableTransferNeedsNetwork'));return}
  const ownLinks=new Set((order.linked_table_ids||[]).map(String));
  const free=state.tables.filter(t=>t.id!==state.activeTableId&&!ownLinks.has(String(t.id))&&!state.openOrders.some(o=>o.id!==order.id&&orderUsesTable(o,t.id,t.label)));
  if(!free.length){uiAlert(t('noFreeTable'));return}
  const transfer=await uiFields({title:t('transferTitle'),fields:[{name:'tableId',label:t('transferTo'),type:'select',value:free[0].id,options:free.map(x=>({value:x.id,label:x.label}))}]});if(!transfer)return;
  const target=free.find(t=>String(t.id)===String(transfer.tableId));
  if(!target){uiAlert(t('tableNotFound'));return}
  try{
    await posFunction({action:'transfer_open_order',restaurantId:state.restaurant.id,orderId:order.id,targetTableId:target.id});
    state.activeTableId=target.id;state.tableLabel=target.label;await refreshFloorData();state.error='';render();
  }catch(error){state.error=error.message||String(error);render()}
}
async function mergeCurrentOrderTable(){
  if(!requireOperatorPermission('transfer'))return;
  const order=currentServerOrder();
  if(!order){uiAlert('Enregistrez d’abord la note avant de fusionner des tables.');return}
  if(!state.online){uiAlert('La fusion de tables nécessite une connexion.');return}
  const used=new Set();
  for(const row of state.openOrders){
    if(row.id===order.id)continue;
    if(row.table_id)used.add(String(row.table_id));
    for(const id of row.linked_table_ids||[])used.add(String(id));
  }
  const own=new Set([String(order.table_id||''),...(order.linked_table_ids||[]).map(String)]);
  const free=state.tables.filter(t=>t.active!==false&&!own.has(String(t.id))&&!used.has(String(t.id)));
  if(!free.length){uiAlert('Aucune autre table libre à associer.');return}
  const value=await uiFields({title:'Fusionner des tables',message:'La table choisie partagera la même note. Elle pourra être séparée à tout moment.',fields:[{name:'tableId',label:'Table à associer',type:'select',value:free[0].id,options:free.map(x=>({value:x.id,label:x.label+' · '+(Number(x.seats)||0)+' pl.'}))}],confirmLabel:'Associer'});
  if(!value)return;
  const target=free.find(t=>String(t.id)===String(value.tableId));if(!target)return;
  try{
    await posFunction({action:'merge_order_table',restaurantId:state.restaurant.id,orderId:order.id,tableId:target.id});
    await refreshFloorData();state.error='Tables fusionnées : '+String(order.table_label||'Table')+' + '+target.label;render();
  }catch(error){
    const message=error.message||String(error);
    state.error=message.includes('TABLE_ALREADY')?'Cette table est déjà occupée ou rattachée à une autre note.':message;render()
  }
}
async function unmergeCurrentOrderTable(){
  if(!requireOperatorPermission('transfer'))return;
  const order=currentServerOrder(),ids=Array.isArray(order?.linked_table_ids)?order.linked_table_ids:[];
  if(!order||!ids.length){uiAlert('Aucune table secondaire à séparer.');return}
  if(!state.online){uiAlert('La séparation de tables nécessite une connexion.');return}
  const linked=ids.map(id=>state.tables.find(t=>String(t.id)===String(id))).filter(Boolean);
  if(!linked.length)return;
  const value=await uiFields({title:'Séparer une table',message:'La note reste sur la table principale.',fields:[{name:'tableId',label:'Table à libérer',type:'select',value:linked[0].id,options:linked.map(x=>({value:x.id,label:x.label}))}],confirmLabel:'Séparer'});
  if(!value)return;
  try{
    await posFunction({action:'unmerge_order_table',restaurantId:state.restaurant.id,orderId:order.id,tableId:value.tableId});
    await refreshFloorData();state.error='Table séparée.';render();
  }catch(error){state.error=error.message||String(error);render()}
}
async function cancelCurrentOrder(){
  if(!requireOperatorPermission('cancel'))return;
  const order=currentServerOrder();
  if(!order){uiAlert(t('orderNotSaved'));return}
  if(!state.online){uiAlert(t('cancelNeedsNetwork'));return}
  const reason=await uiPrompt({title:t('cancelOrderTitle'),label:t('cancelReason'),required:true});if(!reason?.trim())return;
  if(!(await uiConfirm({title:t('cancelOrderTitle'),message:t('cancelAudit'),danger:true})))return;
  try{
    await posFunction({action:'cancel_open_order',restaurantId:state.restaurant.id,orderId:order.id,reason:reason.trim()});
    state.openOrders=state.openOrders.filter(x=>x.id!==order.id);await saveFloorCache();
    state.cart=[];state.activeOrderId=null;state.activeTableId=null;state.tableLabel='';state.view='floor';state.error='';render();
  }catch(error){state.error=error.message||String(error);render()}
}

async function prepareOrderForAllocatedSplit(){
  if(expiredServiceContinuity()&&!currentServerOrder()){blockExpiredNewSale();return null}
  if(!state.online){uiAlert('Le partage par articles nécessite une connexion.');return null}
  if(!state.cart.length||!state.cashSession||state.cashSession.status!=='open')return null;
  if(paymentBlockedByDelta()){uiAlert(t('sendNewItemsFirst'));return null}

  let order=currentServerOrder();
  if((!order||order.status==='open')&&!expiredServiceContinuity()){
    const device=await ensureDevice();
    const orderId=state.activeOrderId||uuid(),eventId=uuid();
    const payload=buildOpenOrder(orderId,eventId);payload.deviceId=device.id;
    try{
      await posFunction({action:'save_open_order',restaurantId:state.restaurant.id,order:payload});
      state.activeOrderId=orderId;
      await refreshFloorData();
      order=state.openOrders.find(x=>x.id===orderId)||null;
    }catch(error){
      state.error=error.message||String(error);render();return null;
    }
  }
  return order;
}
function closeAllocatedSplit(){
  document.querySelector('#allocated-split-modal')?.remove();
  document.body.classList.remove('modal-open');
}
function splitQty(value){
  const n=Number(value);return Number.isFinite(n)?Math.max(0,Math.round(n*1000)/1000):0;
}
function updateAllocatedSplitTotals(){
  const modal=document.querySelector('#allocated-split-modal');if(!modal)return;
  const rows=[...modal.querySelectorAll('[data-split-item-row]')];
  const groupCount=Number(modal.dataset.groups)||0;
  let complete=true;
  const totals=Array(groupCount).fill(0);

  for(const row of rows){
    const qty=Number(row.dataset.qty)||0,lineTotal=Number(row.dataset.total)||0;
    const unit=qty?lineTotal/qty:0;
    let assigned=0;
    for(let gi=0;gi<groupCount;gi++){
      const input=row.querySelector('[data-split-group="'+gi+'"]');
      const q=splitQty(input?.value);assigned+=q;totals[gi]+=unit*q;
    }
    const remaining=Math.round((qty-assigned)*1000)/1000;
    const rem=row.querySelector('[data-split-remaining]');
    if(rem){rem.textContent=Math.abs(remaining)<0.0005?'OK':'Reste '+remaining;rem.classList.toggle('ok',Math.abs(remaining)<0.0005)}
    if(Math.abs(remaining)>0.0005)complete=false;
  }
  for(let gi=0;gi<groupCount;gi++){
    const el=modal.querySelector('[data-split-total="'+gi+'"]');
    if(el)el.textContent=money(Math.round(totals[gi]*100)/100);
  }
  const pay=modal.querySelector('#allocated-split-submit');
  if(pay)pay.disabled=!complete||totals.some(x=>x<=0.005);
}
function autoAllocateSplit(){
  const modal=document.querySelector('#allocated-split-modal');if(!modal)return;
  const groupCount=Number(modal.dataset.groups)||0;
  for(const row of modal.querySelectorAll('[data-split-item-row]')){
    const qty=Number(row.dataset.qty)||0;
    const values=Array(groupCount).fill(0);
    if(Math.abs(qty-Math.round(qty))<0.0005){
      for(let unit=0;unit<Math.round(qty);unit++)values[unit%groupCount]+=1;
    }else{
      const base=Math.floor((qty/groupCount)*1000)/1000;
      for(let gi=0;gi<groupCount;gi++)values[gi]=base;
      values[groupCount-1]=Math.round((qty-base*(groupCount-1))*1000)/1000;
    }
    values.forEach((v,gi)=>{const input=row.querySelector('[data-split-group="'+gi+'"]');if(input)input.value=String(v)});
  }
  updateAllocatedSplitTotals();
}
function collectAllocatedGroups(){
  const modal=document.querySelector('#allocated-split-modal');if(!modal)return[];
  const groupCount=Number(modal.dataset.groups)||0,groups=[];
  for(let gi=0;gi<groupCount;gi++){
    const selections=[];
    for(const row of modal.querySelectorAll('[data-split-item-row]')){
      const input=row.querySelector('[data-split-group="'+gi+'"]');
      const q=splitQty(input?.value);
      if(q>0)selections.push({itemId:row.dataset.itemId,quantity:q});
    }
    if(!selections.length)continue;
    const label=modal.querySelector('[data-group-label="'+gi+'"]')?.value?.trim()||('Personne '+(gi+1));
    const method=modal.querySelector('[data-group-method="'+gi+'"]')?.value||'cash';
    const tip=parseMoneyInput(modal.querySelector('[data-group-tip="'+gi+'"]')?.value||'0');
    groups.push({label,method,tipAmount:Number.isFinite(tip)&&tip>=0?tip:0,provider:'',providerReference:'',selections});
  }
  return groups;
}
async function settleAllocatedSplit(order){
  const groups=collectAllocatedGroups();if(!groups.length)return;
  if(groups.some(g=>!paymentAllowed(state.posSettings,g.method))){uiAlert('Un moyen de paiement est désactivé dans le Hub.');return}
  const modal=document.querySelector('#allocated-split-modal');
  const submit=modal?.querySelector('#allocated-split-submit');
  if(!submit||submit.disabled)return;
  if(groups.some(g=>requiresExternalSettlementConfirmation(g.method))){
    // A batch cannot safely record just the shares already charged after another
    // terminal payment was refused; use the per-person flow instead.
    uiAlert(t('externalSplitUseProgressive'));return;
  }
  submit.disabled=true;
  try{
    const device=await ensureDevice(),eventId=uuid();
    const r=await posFunction({
      action:'settle_open_order_allocated',restaurantId:state.restaurant.id,
      orderId:order.id,clientEventId:eventId,deviceId:device.id,cashSessionId:state.cashSession.id,
      groups,occurredAt:new Date().toISOString()
    });
    state.openOrders=state.openOrders.filter(x=>x.id!==order.id);
    state.cart=[];state.activeOrderId=null;state.activeTableId=null;state.tableLabel='';
    await saveFloorCache();await Promise.all([refreshFloorData(),refreshReceipts()]);
    closeAllocatedSplit();state.view='tickets';
    state.error='Addition répartie entre '+groups.length+' personne'+(groups.length>1?'s':'')+'.';
    render();
    return r;
  }catch(error){
    state.error=error.message||String(error);
    if(submit)submit.disabled=false;
    render();closeAllocatedSplit();
  }
}
async function openAllocatedSplit(){
  const order=await prepareOrderForAllocatedSplit();if(!order)return;
  const items=(order.items||[]).filter(x=>x.kitchen_status!=='cancelled');
  if(!items.length){uiAlert('Aucun article à répartir.');return}
  const raw=await uiPrompt({title:t('splitPeople'),label:t('splitPeople'),value:'2',type:'number',inputMode:'numeric',min:'2',max:'8',step:'1'});if(raw===null)return;
  const groupCount=Math.max(2,Math.min(8,Math.trunc(Number(raw)||0)));
  if(groupCount<2){uiAlert(t('splitInvalid'));return}

  closeAllocatedSplit();
  const modal=document.createElement('div');
  modal.id='allocated-split-modal';modal.className='modal-overlay';modal.dataset.groups=String(groupCount);
  const groupHeads=Array.from({length:groupCount},(_,gi)=>'<th><input data-group-label="'+gi+'" class="split-label" value="Personne '+(gi+1)+'"><select data-group-method="'+gi+'" class="split-method">'+paymentMethodOptions()+'</select><label class="split-tip">Tip <input data-group-tip="'+gi+'" inputmode="decimal" value="" placeholder="0.00"></label><strong data-split-total="'+gi+'">'+money(0)+'</strong></th>').join('');
  const itemRows=items.map(item=>'<tr data-split-item-row data-item-id="'+esc(item.id)+'" data-qty="'+Number(item.quantity||0)+'" data-total="'+Number(item.line_total||0)+'"><td><strong>'+esc(item.name_snapshot)+'</strong><small>'+Number(item.quantity||0)+' × '+money(item.unit_price)+'</small></td>'+Array.from({length:groupCount},(_,gi)=>'<td><input class="split-qty-input" data-split-group="'+gi+'" type="number" min="0" max="'+Number(item.quantity||0)+'" step="0.001" value="'+(gi===0?Number(item.quantity||0):0)+'"></td>').join('')+'<td><span class="split-remaining" data-split-remaining>OK</span></td></tr>').join('');
  modal.innerHTML='<div class="split-dialog"><div class="split-dialog-head"><div><h2>Partager par articles</h2><p>'+esc(order.table_label||order.service_type||'Commande')+' · '+money(order.total)+'</p></div><button class="split-close" id="allocated-split-close">×</button></div><div class="split-toolbar"><button class="secondary" id="allocated-auto">Répartir par unité</button><span>Chaque quantité doit être attribuée entièrement.</span></div><div class="split-table-wrap"><table class="split-table"><thead><tr><th>Article</th>'+groupHeads+'<th>Contrôle</th></tr></thead><tbody>'+itemRows+'</tbody></table></div><div class="split-footer"><button class="secondary" id="allocated-split-cancel">Annuler</button><button class="primary" id="allocated-split-submit">Encaisser la répartition</button></div></div>';
  document.body.appendChild(modal);translateDom(modal);document.body.classList.add('modal-open');
  modal.querySelector('#allocated-split-close')?.addEventListener('click',closeAllocatedSplit);
  modal.querySelector('#allocated-split-cancel')?.addEventListener('click',closeAllocatedSplit);
  modal.querySelector('#allocated-auto')?.addEventListener('click',autoAllocateSplit);
  modal.querySelectorAll('.split-qty-input,.split-tip').forEach(el=>el.addEventListener('input',updateAllocatedSplitTotals));
  modal.querySelector('#allocated-split-submit')?.addEventListener('click',()=>settleAllocatedSplit(order));
  updateAllocatedSplitTotals();
}

function printProgressivePayment(order,payment){
  const meta=payment?.metadata||{};
  const allocations=Array.isArray(payment?.allocations)?payment.allocations:Array.isArray(meta.allocations)?meta.allocations:[];
  const label=payment?.label||meta.splitLabel||'Part';
  const paymentReceipt=payment?.paymentReceiptNumber||payment?.receipt_number||'';
  const master=payment?.masterReceiptNumber||order?.receipt_number||order?.receiptNumber||'';
  const method=payment?.method||'';
  const amount=Number(payment?.amount||0),tip=Number(payment?.tip ?? payment?.tip_amount ?? 0);
  const taxTotal=allocations.reduce((s,a)=>s+Number(a.tax||0),0);
  const itemRows=allocations.map(a=>'<div class="print-line"><span>'+Number(a.quantity||0)+'× '+esc(a.name||'Article')+'</span><span>'+money(a.amount)+'</span></div>').join('');
  const body='<div class="print-meta"><div>'+esc(state.restaurant?.name||'ReMaPro POS')+'</div><div><strong>'+esc(label)+'</strong></div><div>'+esc(paymentReceipt)+'</div><div>Ticket maître '+esc(master)+'</div><div>'+esc(order?.table_label||order?.service_type||'')+'</div></div>'
    +'<hr><div class="print-lines">'+itemRows+'</div><hr>'
    +'<div class="print-line total"><span>Part payée</span><span>'+money(amount)+'</span></div>'
    +(tip?'<div class="print-line"><span>Pourboire</span><span>'+money(tip)+'</span></div>':'')
    +'<div class="print-line"><span>TVA incluse</span><span>'+money(taxTotal)+'</span></div>'
    +'<hr><div class="print-line"><span>'+esc(String(method).toUpperCase())+'</span><span>'+money(amount+tip)+'</span></div>'
    +'<p class="print-thanks">Paiement partiel · ticket maître '+esc(master)+'</p>';
  printHtml(label,body);
}
async function prepareOrderForProgressivePayment(){
  if(expiredServiceContinuity()&&!currentServerOrder()){blockExpiredNewSale();return null}
  if(!state.online){uiAlert('Le paiement progressif nécessite une connexion.');return null}
  if(!state.cart.length||!state.cashSession||state.cashSession.status!=='open')return null;
  if(paymentBlockedByDelta()){uiAlert(t('sendNewItemsFirst'));return null}
  let order=currentServerOrder();
  if((!order||order.status==='open')&&!expiredServiceContinuity()){
    const device=await ensureDevice(),orderId=state.activeOrderId||uuid(),eventId=uuid();
    const payload=buildOpenOrder(orderId,eventId);payload.deviceId=device.id;
    try{
      await posFunction({action:'save_open_order',restaurantId:state.restaurant.id,order:payload});
      state.activeOrderId=orderId;await refreshFloorData();
      order=state.openOrders.find(x=>x.id===orderId)||null;
    }catch(error){state.error=error.message||String(error);render();return null}
  }
  return order;
}
function closeProgressiveModal(){
  document.querySelectorAll('#progressive-payment-modal').forEach(node=>node.remove());
  if(!document.querySelector('.modal-overlay'))document.body.classList.remove('modal-open');
}
function updateProgressiveTotal(){
  const modal=document.querySelector('#progressive-payment-modal');if(!modal)return;
  let selected=0;
  for(const row of modal.querySelectorAll('[data-progress-item-row]')){
    const remainingQty=Number(row.dataset.remainingQty)||0,lineTotal=Number(row.dataset.remainingAmount)||0;
    const q=Math.min(remainingQty,splitQty(row.querySelector('[data-progress-qty]')?.value));
    selected+=remainingQty?lineTotal*(q/remainingQty):0;
  }
  selected=Math.round(selected*100)/100;
  const total=modal.querySelector('#progressive-selected-total');if(total)total.textContent=money(selected);
  const left=modal.querySelector('#progressive-after-total');
  if(left)left.textContent=money(Math.max(0,(Number(modal.dataset.remainingAmount)||0)-selected));
  const submit=modal.querySelector('#progressive-submit');if(submit)submit.disabled=selected<=0.005;
}
async function openProgressivePayment(){
  if(!requireOperatorPermission('sale'))return;
  const order=await prepareOrderForProgressivePayment();if(!order)return;
  let progress;
  try{
    const r=await posFunction({action:'order_payment_progress',restaurantId:state.restaurant.id,orderId:order.id});
    progress=r;
  }catch(error){state.error=error.message||String(error);render();return}

  const remainingItems=(progress.items||[]).filter(x=>Number(x.remainingQty)>0.0005);
  if(!remainingItems.length){uiAlert('Cette note est déjà entièrement répartie.');return}
  closeProgressiveModal();

  const modal=document.createElement('div');
  modal.id='progressive-payment-modal';modal.className='modal-overlay';modal.dataset.remainingAmount=String(progress.remainingAmount||0);
  const previous=(progress.payments||[]).filter(p=>p.metadata?.splitType==='progressive_items');
  const previousHtml=previous.length?'<div class="progressive-history"><h3>Déjà encaissé</h3>'+previous.map(p=>'<button class="secondary" data-reprint-progress="'+p.id+'">'+esc(p.metadata?.splitLabel||'Part')+' · '+money(p.amount)+' · '+esc(p.receipt_number||'')+'</button>').join('')+'</div>':'';
  const rows=remainingItems.map(i=>'<div class="progressive-item" data-progress-item-row data-item-id="'+esc(i.id)+'" data-remaining-qty="'+Number(i.remainingQty||0)+'" data-remaining-amount="'+Number(i.remainingAmount||0)+'"><div><strong>'+esc(i.name_snapshot)+'</strong><small>Reste '+Number(i.remainingQty||0)+' · '+money(i.remainingAmount)+'</small></div><input data-progress-qty type="number" min="0" max="'+Number(i.remainingQty||0)+'" step="0.001" value="0"></div>').join('');
  modal.innerHTML='<div class="progressive-dialog"><div class="split-dialog-head"><div><h2>Encaisser une personne</h2><p>'+esc(order.table_label||order.service_type||'Commande')+' · reste '+money(progress.remainingAmount)+'</p></div><button class="split-close" id="progressive-close">×</button></div>'
    +previousHtml
    +'<div class="progressive-form"><label>Nom / repère<input id="progressive-label" value="Personne '+(previous.length+1)+'"></label><label>Paiement<select id="progressive-method">'+paymentMethodOptions()+'</select></label><label>Pourboire<input id="progressive-tip" inputmode="decimal" value="" placeholder="0.00"></label><button class="secondary" id="progressive-take-rest">Prendre tout le reste</button></div>'
    +'<div class="progressive-items">'+rows+'</div>'
    +'<div class="progressive-summary"><div><span>Cette personne</span><strong id="progressive-selected-total">'+money(0)+'</strong></div><div><span>Restera après paiement</span><strong id="progressive-after-total">'+money(progress.remainingAmount)+'</strong></div></div>'
    +'<div class="split-footer"><button class="secondary" id="progressive-cancel">Annuler</button><button class="primary" id="progressive-submit" disabled>Encaisser cette personne</button></div></div>';
  document.body.appendChild(modal);translateDom(modal);document.body.classList.add('modal-open');

  modal.querySelector('#progressive-close')?.addEventListener('click',closeProgressiveModal);
  modal.querySelector('#progressive-cancel')?.addEventListener('click',closeProgressiveModal);
  modal.querySelectorAll('[data-progress-qty]').forEach(x=>x.addEventListener('input',updateProgressiveTotal));
  modal.querySelector('#progressive-take-rest')?.addEventListener('click',()=>{
    modal.querySelectorAll('[data-progress-item-row]').forEach(row=>{const i=row.querySelector('[data-progress-qty]');if(i)i.value=row.dataset.remainingQty||'0'});updateProgressiveTotal();
  });
  modal.querySelectorAll('[data-reprint-progress]').forEach(b=>b.addEventListener('click',()=>{const p=previous.find(x=>x.id===b.dataset.reprintProgress);if(p)printProgressivePayment(progress.order,p)}));
  modal.querySelector('#progressive-submit')?.addEventListener('click',async()=>{
    const selections=[];
    for(const row of modal.querySelectorAll('[data-progress-item-row]')){
      const q=splitQty(row.querySelector('[data-progress-qty]')?.value);
      if(q>0)selections.push({itemId:row.dataset.itemId,quantity:q});
    }
    if(!selections.length)return;
    const label=modal.querySelector('#progressive-label')?.value?.trim()||('Personne '+(previous.length+1));
    const method=modal.querySelector('#progressive-method')?.value||'cash';
    if(!paymentAllowed(state.posSettings,method)){uiAlert('Ce moyen de paiement est désactivé dans le Hub.');return}
    const rawTip=parseMoneyInput(modal.querySelector('#progressive-tip')?.value||'0');
    const tip=Number.isFinite(rawTip)&&rawTip>=0?rawTip:0;
    const amount=Math.round([...modal.querySelectorAll('[data-progress-item-row]')].reduce((sum,row)=>{
      const qty=Number(row.dataset.remainingQty)||0;
      const selected=selections.find(i=>i.itemId===row.dataset.itemId)?.quantity||0;
      return sum+(qty?(Number(row.dataset.remainingAmount)||0)*Math.min(selected,qty)/qty:0);
    },0)*100)/100;
    const submit=modal.querySelector('#progressive-submit');
    if(!submit||submit.disabled||modal.dataset.paymentInFlight==='true')return;
    modal.dataset.paymentInFlight='true';submit.disabled=true;
    try{
      if(!(await confirmExternalManualSettlement(method,label,amount+tip))||!modal.isConnected)return;
      submit.textContent='Encaissement…';
      const device=await ensureDevice(),eventId=uuid();
      const r=await posFunction({
        action:'pay_allocated_group',restaurantId:state.restaurant.id,orderId:order.id,clientEventId:eventId,
        deviceId:device.id,cashSessionId:state.cashSession.id,label,method,selections,
        tipAmount:Number.isFinite(tip)&&tip>=0?tip:0,provider:'',providerReference:'',occurredAt:new Date().toISOString()
      });
      const paid=r.payment;
      closeProgressiveModal();
      state.cart=[];state.activeOrderId=null;state.activeTableId=null;state.tableLabel='';state.view=paid?.orderStatus==='paid'?'tickets':'floor';
      state.error=paid?.orderStatus==='paid'
        ?'Addition entièrement soldée.'
        :label+' encaissé · reste '+money(paid?.remainingAmount)+'.';
      render();
      await Promise.all([refreshFloorData(),refreshReceipts()]);
      render();
      if(paid&&await uiConfirm({title:t('printPaymentReceipt'),message:String(paid.paymentReceiptNumber||''),confirmLabel:t('print')}))printProgressivePayment(order,paid);
    }catch(error){
      state.error=error.message||String(error);closeProgressiveModal();render();
    }finally{
      delete modal.dataset.paymentInFlight;
      if(modal.isConnected)updateProgressiveTotal();
    }
  });
  updateProgressiveTotal();
}
async function splitCheckout(){
  if(!requireOperatorPermission('sale'))return;
  if(!state.cart.length||!state.cashSession||state.cashSession.status!=='open')return;
  if(expiredServiceContinuity()&&!currentServerOrder()){blockExpiredNewSale();return}
  if(standardPaymentBlocked()){uiAlert(progressivePaymentActive()?'Un paiement progressif est déjà en cours. Utilisez « Encaisser une personne ».':'Envoyez d’abord les nouveaux articles en production.');return}
  const raw=await uiPrompt({title:t('splitCount'),label:t('splitCount'),value:'2',type:'number',inputMode:'numeric',min:'2',max:'6',step:'1'});if(raw===null)return;
  const count=Math.max(2,Math.min(6,Math.trunc(Number(raw)||0)));if(count<2){uiAlert(t('splitInvalid'));return}
  const total=Math.round(cartTotal()*100)/100;
  const availableMethods=[['cash',t('cashMethod')],['card',t('cardMethod')],['twint',t('twintMethod')],['voucher','Bon'],['invoice','Facture'],['other','Autre']].filter(([method])=>paymentAllowed(state.posSettings,method));
  const payments=[];let remaining=total;
  for(let i=0;i<count;i++){
    const suggested=i===count-1?remaining:Math.floor((total/count)*100)/100;
    const part=await uiFields({title:t('splitCount')+' '+(i+1)+'/'+count,message:money(remaining),fields:[
      {name:'amount',label:t('partAmount'),value:suggested.toFixed(2),type:'number',inputMode:'decimal',min:'0.01',max:String(remaining),step:'0.01',required:true},
      {name:'method',label:t('paymentMethod'),type:'select',value:availableMethods[0]?.[0]||'',options:availableMethods.map(([value,label])=>({value,label}))}
    ]});if(!part)return;
    const amount=parseMoneyInput(part.amount);if(!Number.isFinite(amount)||amount<=0||amount>remaining+0.01){uiAlert(t('invalidAmount'));return}
    const method=normalizePaymentMethod(part.method);if(!method||!paymentAllowed(state.posSettings,method)){uiAlert('Ce moyen de paiement est désactivé dans le Hub.');return}
    const tip=await askTip();if(tip===null)return;
    payments.push({method,amount,tipAmount:tip,provider:'',providerReference:''});
    remaining=Math.round((remaining-amount)*100)/100;
  }
  if(Math.abs(remaining)>0.01){uiAlert(t('splitTotalMismatch'));return}
  if(payments.some(p=>requiresExternalSettlementConfirmation(p.method))){
    uiAlert(t('externalSplitUseProgressive'));return;
  }
  const device=await ensureDevice(),now=new Date(),orderId=state.activeOrderId||uuid(),saveEventId=uuid(),payEventId=uuid();
  const existing=currentServerOrder();
  if((!existing||existing.status==='open')&&!expiredServiceContinuity()){
    const order=buildOpenOrder(orderId,saveEventId);order.deviceId=device.id;
    await queuePut(queuedItem('save_open_order',state.restaurant.id,{order},{clientEventId:saveEventId,queuedAt:now.toISOString()}));
    state.openOrders=[localOpenOrder(order,'payment_pending'),...state.openOrders.filter(x=>x.id!==orderId)];
  }
  await queuePut(queuedItem('settle_open_order_split',state.restaurant.id,{orderId,clientEventId:payEventId,deviceId:device.id,cashSessionId:state.cashSession.id,payments,occurredAt:now.toISOString()},{clientEventId:payEventId,queuedAt:new Date(now.getTime()+1).toISOString()}));
  state.cart=[];state.activeOrderId=null;state.activeTableId=null;state.tableLabel='';state.view='floor';
  await saveFloorCache();await updateQueueCount();render();flushQueue().catch(()=>{});
}
async function refundReceipt(receipt){
  if(!requireOperatorPermission('refund'))return;
  if(!state.online){uiAlert(t('refundNeedsNetwork'));return}
  if(!state.cashSession||state.cashSession.status!=='open'){uiAlert(t('openCashBeforeRefund'));return}
  const refunds=Array.isArray(receipt.refunds)?receipt.refunds:[];
  const reserved=refunds.filter(r=>['completed','pending_external'].includes(r.status)).reduce((s,r)=>s+Number(r.amount||0),0);
  const remaining=Math.max(0,Math.round((Number(receipt.total||0)-reserved)*100)/100);
  if(remaining<=0){uiAlert(t('alreadyRefunded'));return}
  const defaultMethod=receipt.payments?.[0]?.method||'cash';
  const form=await uiFields({title:t('refundTitle'),fields:[
    {name:'amount',label:t('refundAmount'),value:remaining.toFixed(2),type:'number',inputMode:'decimal',min:'0.01',max:String(remaining),step:'0.01',required:true},
    {name:'method',label:t('refundMethod'),type:'select',value:defaultMethod,options:[{value:'cash',label:t('cashMethod')},{value:'card',label:t('cardMethod')},{value:'twint',label:t('twintMethod')}]},
    {name:'reason',label:t('refundReason'),required:true}
  ],danger:true});if(!form)return;
  const amount=parseMoneyInput(form.amount);if(!Number.isFinite(amount)||amount<=0||amount>remaining+0.001){uiAlert(t('invalidAmount'));return}
  const method=normalizePaymentMethod(form.method);if(!method){uiAlert(t('refundMethod'));return}
  const reason=String(form.reason||'');if(!reason.trim())return;
  const tip=0;
  const device=await ensureDevice(),eventId=uuid();
  try{
    const r=await posFunction({
      action:'refund_order',restaurantId:state.restaurant.id,orderId:receipt.id,clientEventId:eventId,
      cashSessionId:state.cashSession.id,deviceId:device.id,method,amount,tipAmount:tip,reason:reason.trim(),
      provider:method==='cash'?'':'external',providerReference:'',occurredAt:new Date().toISOString()
    });
    await refreshReceipts();
    state.error=r.refund?.refundStatus==='pending_external'
      ?'Remboursement enregistré : confirmation du terminal/prestataire encore nécessaire.'
      :'Remboursement enregistré.';
    render();
  }catch(error){state.error=error.message||String(error);render()}
}
async function confirmRefund(refundId,success){
  if(!state.online||!canManagerPermission('refund'))return;
  const ref=success?await uiPrompt({title:t('providerReference'),label:t('providerReference'),message:t('optional'),value:''}):'';if(success&&ref===null)return;
  try{
    await posFunction({action:'confirm_external_refund',restaurantId:state.restaurant.id,refundId,success,providerReference:ref||''});
    await refreshReceipts();state.error=success?'Remboursement externe confirmé.':'Remboursement externe marqué en échec.';render();
  }catch(error){state.error=error.message||String(error);render()}
}
function applyLocalProductionSend(order,newLines=[]){
  const existingItems=Array.isArray(order.items)?order.items.map(x=>({...x})):[];
  const appended=newLines.map(x=>({
    id:x.id,order_id:order.id,catalog_item_id:x.catalog_item_id||null,recipe_id:x.recipe_id||null,
    name_snapshot:x.name,sku_snapshot:x.sku||'',quantity:Number(x.quantity)||1,unit_price:Number(x.unit_price)||0,
    tax_rate:Number(x.tax_rate)||0,line_total:(Number(x.quantity)||1)*(Number(x.unit_price)||0),
    station_snapshot:x.production_station||'kitchen',kitchen_status:'new',note:x.note||null
  }));
  const all=[...existingItems,...appended];
  const sentIds=[];
  for(const item of all){
    if((item.station_snapshot||'kitchen')!=='none'&&item.kitchen_status==='new'){
      item.kitchen_status='sent';item.production_sent_at=item.production_sent_at||new Date().toISOString();sentIds.push(String(item.id));
    }
  }
  const nextStatus=sentIds.length&&['open','served'].includes(order.status)?'sent':order.status;
  const next={...order,status:nextStatus,items:all,updated_at:new Date().toISOString()};
  state.openOrders=[next,...state.openOrders.filter(x=>x.id!==order.id)];
  state.productionQueue=[next,...state.productionQueue.filter(x=>x.id!==order.id)];
  return{order:next,sentIds};
}
async function persistLocalProduction(){
  await saveFloorCache();
  if(state.restaurant)await kvSet(productionKey(state.restaurant.id),state.productionQueue);
}
async function sendCurrentOrderProduction(){
  if(!requireOperatorPermission('production'))return;
  const order=currentServerOrder();
  if(!order){uiAlert('Enregistrez d’abord la note avant de l’envoyer en production.');return}
  if(!state.online){
    try{
      const now=Date.now(),newLines=order.status==='open'?[]:deltaLines();
      if(order.status!=='open'&&!newLines.length){uiAlert('Aucun nouvel article à envoyer.');return}
      if(newLines.length){
        const appendEventId=uuid();
        await queueCommand('append_order_items',{
          orderId:order.id,clientEventId:appendEventId,lines:newLines,occurredAt:new Date(now).toISOString()
        },{clientEventId:appendEventId,queuedAt:new Date(now).toISOString()});
      }
      await queueCommand('send_to_production',{orderId:order.id},{queuedAt:new Date(now+1).toISOString()});
      const local=applyLocalProductionSend(order,newLines);
      state.cart=state.cart.map(x=>({...x,locked:true,delta:false}));
      await persistLocalProduction();
      await autoPrintProductionItems(order.id,local.sentIds);
      state.error='Envoi Cuisine/Bar enregistré hors ligne — synchronisation automatique au retour du réseau.';
      render();return;
    }catch(error){state.error=error.message||String(error);render();return}
  }
  try{
    if(order.status==='open'){
      const device=await ensureDevice(),eventId=uuid(),payload=buildOpenOrder(order.id,eventId);payload.deviceId=device.id;
      await posFunction({action:'save_open_order',restaurantId:state.restaurant.id,order:payload});
    }else{
      const lines=deltaLines();
      if(!lines.length){uiAlert('Aucun nouvel article à envoyer.');return}
      await posFunction({
        action:'append_order_items',restaurantId:state.restaurant.id,orderId:order.id,
        clientEventId:uuid(),lines,occurredAt:new Date().toISOString()
      });
    }
    const sent=await posFunction({action:'send_to_production',restaurantId:state.restaurant.id,orderId:order.id});
    state.cart=state.cart.map(x=>({...x,locked:true,delta:false}));
    await Promise.all([refreshFloorData(),refreshProductionQueue()]);
    await autoPrintProductionItems(order.id,sent.order?.sentItemIds||[]);
    state.error=Number(sent.order?.sentItems||0)>0?'Nouveaux articles envoyés en production.':'Commande déjà en production.';
    render();
  }catch(error){state.error=error.message||String(error);render()}
}
async function updateProductionItem(itemId,status,{renderAfter=true,refreshAfter=true}={}){
  if(!requireOperatorPermission('production'))return false;
  if(!state.online){
    const changedAt=new Date().toISOString(),timestampKey=({sent:'production_sent_at',preparing:'production_started_at',ready:'production_ready_at',served:'production_served_at'})[status],patchItems=order=>({...order,items:(order.items||[]).map(i=>String(i.id)===String(itemId)?{...i,kitchen_status:status,...(timestampKey?{[timestampKey]:i[timestampKey]||changedAt}:{})}:i),updated_at:changedAt});
    state.productionQueue=state.productionQueue.map(patchItems);
    state.openOrders=state.openOrders.map(patchItems);
    await queueCommand('update_production_item',{itemId,status});
    await persistLocalProduction();
    state.error='Statut production enregistré hors ligne.';
    if(renderAfter)render();return true;
  }
  try{
    await posFunction({action:'update_production_item',restaurantId:state.restaurant.id,itemId,status});
    if(refreshAfter)await Promise.all([refreshProductionQueue(),refreshFloorData()]);
    state.error='';if(renderAfter)render();return true;
  }catch(error){state.error=error.message||String(error);recordDiagnostic('production.update_error',{status,message:state.error});if(renderAfter)render();return false}
}

function activeLayout(){
  return publishedLayout(state.bootstrap);
}
function initialLayoutCategory(doc,pageId,requestedId=''){
  const categories=categoriesForPage(doc,pageId);
  const chosen=categories.find(c=>String(c.id)===String(requestedId))||categories.find(c=>!categories.some(parent=>String(parent.id)===String(c.parentId)))||categories[0];
  if(!chosen)return '';
  if(pageButtons(doc,pageId).some(button=>String(button.categoryId)===String(chosen.id)
    ||(String(chosen.id)===String(categories[0]?.id)&&!categories.some(c=>String(c.id)===String(button.categoryId||'')))))return String(chosen.id);
  return String(categories.find(c=>String(c.parentId)===String(chosen.id))?.id||chosen.id);
}
function ensureLayoutSelection(layout){
  const doc=layout?.document;if(!doc)return;
  const pages=[...(doc.pages||[])].sort((a,b)=>(Number(a.sortOrder)||0)-(Number(b.sortOrder)||0));
  if(!pages.some(p=>String(p.id)===String(state.layoutPageId)))state.layoutPageId=String(pages[0]?.id||'');
  const categories=categoriesForPage(doc,state.layoutPageId);
  if(!categories.some(c=>String(c.id)===String(state.layoutCategoryId)))state.layoutCategoryId=initialLayoutCategory(doc,state.layoutPageId);
}
function layoutVisibleButtons(layout){
  const doc=layout?.document;if(!doc)return[];
  ensureLayoutSelection(layout);
  const categories=categoriesForPage(doc,state.layoutPageId);
  return pageButtons(doc,state.layoutPageId).filter(b=>{
    if(b.hidden)return false;
    if(String(state.productSearch||'').trim())return true;
    return !categories.length||String(b.categoryId||'')===String(state.layoutCategoryId)
      ||(String(state.layoutCategoryId)===String(categories[0]?.id)&&!categories.some(c=>String(c.id)===String(b.categoryId||'')));
  });
}
function closeItemConfigurator(){
  document.querySelector('#item-configurator')?.remove();
  document.body.classList.remove('modal-open');
}
function addConfiguredLine(product,button,modifiers,menu){
  if(progressivePaymentActive()){uiAlert('Paiement progressif en cours : aucun nouvel article ne peut être ajouté à cette note.');return}
  const availability=availabilityForButton(button),availabilityKey=availability.key;
  if(availability.soldOut){uiAlert('Article épuisé.');return}
  const supplement=modifierPriceDelta(modifiers);
  const basePrice=menu&&Number(menu.price)>0?Number(menu.price):Number(product.price)||0;
  const line={
    id:'cart:'+uuid(),catalog_item_id:product.layoutStandalone?null:product.id,recipe_id:product.recipe_id||null,sku:product.sku||'',
    name:menu?.name||button?.label||product.name,price:Math.round((basePrice+supplement)*100)/100,
    tax_rate:Number(product.tax_rate)||0,
    production_station:button?.station||product.production_station||'kitchen',
    qty:1,quick:!!product.layoutStandalone,locked:false,delta:orderLocked(),modifiers:modifiers||[],
    note:modifierSummary(modifiers||[]),layout_button_id:button?.id||'',layout_version:activeLayout()?.version||0,
    availability_key:availabilityKey,availability_mode:availability.mode
  };
  state.cart.push(line);closeItemConfigurator();render();
}
function openItemConfigurator(buttonId){
  const layout=activeLayout(),doc=layout?.document,catalog=state.bootstrap?.catalog||[];
  if(!doc)return;
  const button=buttonById(doc,buttonId);if(!button||button.hidden)return;
  if(button.unavailable){uiAlert('Article temporairement indisponible.');return}
  const availability=availabilityForButton(button,catalog);if(availability.soldOut){uiAlert('Article épuisé.');return}
  const product=itemForButton(button,catalog);if(!product){uiAlert('Cette touche POS est incomplète. Modifiez-la dans ReMaPro Hub.');return}
  const config=configurationForButton(doc,button,catalog);
  if(config.groups.some(group=>group.type!=='notes'&&!(group.options||[]).length)){
    uiAlert('Cette touche contient un groupe de modificateurs sans option. Ajoutez ses choix dans ReMaPro Hub, puis republiez la caisse.');
    return;
  }
  if(!config.groups.length&&!config.menu){addConfiguredLine(product,button,[],null);return}

  closeItemConfigurator();
  const modal=document.createElement('div');modal.id='item-configurator';modal.className='modal-overlay';
  const groupHtml=config.groups.map(group=>{
    if(group.type==='notes'){
      return '<fieldset class="modifier-group" data-group="'+esc(group.id)+'"><legend>'+esc(group.name)+(group.required?' *':'')+'</legend><textarea name="note_'+esc(group.id)+'" rows="2" placeholder="Note…"></textarea></fieldset>';
    }
    const single=Number(group.max||1)===1;
    return '<fieldset class="modifier-group" data-group="'+esc(group.id)+'"><legend>'+esc(group.name)+(group.required?' *':'')+' <small>'+Number(group.min||0)+'–'+Number(group.max||1)+'</small></legend>'
      +(group.options||[]).map(opt=>'<label class="modifier-option"><input type="'+(single?'radio':'checkbox')+'" name="mod_'+esc(group.id)+(single?'':'_'+esc(opt.id))+'" value="'+esc(opt.id)+'"><span>'+esc(opt.name)+'</span><strong>'+(Number(opt.priceDelta)?'+'+money(opt.priceDelta):'')+'</strong></label>').join('')
      +'</fieldset>';
  }).join('');
  const menuHtml=config.menu?'<section class="menu-config"><h3>'+esc(config.menu.name)+'</h3>'+(config.menu.choices||[]).map(choice=>{
    const single=Number(choice.max||1)===1;
    return '<fieldset class="modifier-group" data-menu-choice="'+esc(choice.id)+'"><legend>'+esc(choice.name)+(choice.required?' *':'')+'</legend>'
      +(choice.products||[]).map(p=>'<label class="modifier-option"><input type="'+(single?'radio':'checkbox')+'" name="menu_'+esc(choice.id)+(single?'':'_'+esc(p.id))+'" value="'+esc(p.id)+'"><span>'+esc(p.name)+'</span><strong>'+money(p.price)+'</strong></label>').join('')
      +'</fieldset>';
  }).join('')+'</section>':'';

  modal.innerHTML='<form class="item-config-dialog" id="item-config-form"><div class="split-dialog-head"><div><h2>'+esc(config.menu?.name||button.label||product.name)+'</h2><p>'+money(config.menu?.price||product.price)+' · '+esc(button.station||product.production_station||'kitchen')+'</p></div><button type="button" class="split-close" id="item-config-close">×</button></div><div class="item-config-body">'+menuHtml+groupHtml+'</div><div class="split-footer"><button type="button" class="secondary" id="item-config-cancel">Annuler</button><button class="primary">Ajouter à la commande</button></div></form>';
  document.body.appendChild(modal);translateDom(modal);document.body.classList.add('modal-open');
  modal.querySelector('#item-config-close')?.addEventListener('click',closeItemConfigurator);
  modal.querySelector('#item-config-cancel')?.addEventListener('click',closeItemConfigurator);
  modal.querySelector('#item-config-form')?.addEventListener('submit',e=>{
    e.preventDefault();const form=new FormData(e.currentTarget),mods=[];

    for(const group of config.groups){
      if(group.type==='notes'){
        const note=String(form.get('note_'+group.id)||'').trim();
        if(group.required&&!note){uiAlert('Le champ « '+group.name+' » est obligatoire.');return}
        if(note)mods.push({groupId:group.id,groupName:group.name,type:'notes',station:group.station||'',note,options:[]});
        continue;
      }
      const selected=(group.options||[]).filter(opt=>{
        if(Number(group.max||1)===1)return String(form.get('mod_'+group.id)||'')===String(opt.id);
        return form.get('mod_'+group.id+'_'+opt.id)==='on';
      });
      const min=Math.max(group.required?1:0,Number(group.min)||0),max=Math.max(min,Number(group.max)||1);
      if(selected.length<min||selected.length>max){uiAlert(group.name+' : choisissez entre '+min+' et '+max+' option(s).');return}
      if(selected.length)mods.push({groupId:group.id,groupName:group.name,type:group.type,station:group.station||'',options:selected.map(opt=>({optionId:opt.id,name:opt.name,priceDelta:Number(opt.priceDelta)||0,station:opt.station||group.station||'',ingredientId:opt.ingredientId||'',omitIngredient:!!opt.omitIngredient}))});
    }

    if(config.menu){
      const choices=[];
      for(const choice of config.menu.choices||[]){
        const selected=(choice.products||[]).filter(p=>{
          if(Number(choice.max||1)===1)return String(form.get('menu_'+choice.id)||'')===String(p.id);
          return form.get('menu_'+choice.id+'_'+p.id)==='on';
        });
        const min=Math.max(choice.required?1:0,Number(choice.min)||0),max=Math.max(min,Number(choice.max)||1);
        if(selected.length<min||selected.length>max){uiAlert(choice.name+' : choisissez entre '+min+' et '+max+' élément(s).');return}
        choices.push({choiceId:choice.id,name:choice.name,required:!!choice.required,products:selected.map(p=>({productId:p.id,name:p.name,recipeId:p.recipe_id||null,price:Number(p.price)||0,taxRate:Number(p.tax_rate)||0,station:p.production_station||'kitchen'}))});
      }
      mods.push({kind:'menu',menuId:config.menu.id,menuName:config.menu.name,choices});
    }
    addConfiguredLine(product,button,mods,config.menu);
  });
}
function addItem(item){
  if(blockExpiredNewSale())return;
  if(progressivePaymentActive()){uiAlert('Paiement progressif en cours : aucun nouvel article ne peut être ajouté à cette note.');return}
  if(orderLocked()){
    const catalogId=item.quick?null:item.id;
    const line=state.cart.find(x=>x.delta&&x.catalog_item_id===catalogId&&x.name===item.name);
    if(line)line.qty+=1;
    else state.cart.push({
      id:'delta:'+uuid(),catalog_item_id:catalogId,recipe_id:item.recipe_id||null,sku:item.sku||'',name:item.name,
      price:Number(item.price)||0,tax_rate:Number(item.tax_rate)||0,production_station:item.production_station||'kitchen',
      qty:1,quick:!!item.quick,locked:false,delta:true
    });
  }else{
    const line=state.cart.find(x=>x.id===item.id&&!x.locked);
    if(line)line.qty+=1;
    else state.cart.push({
      id:item.id,catalog_item_id:item.quick?null:item.id,recipe_id:item.recipe_id||null,sku:item.sku||'',name:item.name,
      price:Number(item.price)||0,tax_rate:Number(item.tax_rate)||0,production_station:item.production_station||'kitchen',
      qty:1,quick:!!item.quick,locked:false,delta:false
    });
  }
  render();
}
async function addQuickItem(){
  const form=await uiFields({title:t('quickItemTitle'),fields:[{name:'name',label:t('itemName'),required:true},{name:'price',label:t('priceGross'),value:'',placeholder:'0.00',type:'number',inputMode:'decimal',min:'0',step:'0.01',required:true}]});if(!form?.name?.trim())return;
  const price=Number(String(form.price).replace(',','.'));if(!Number.isFinite(price)||price<0){uiAlert(t('invalidPrice'));return}
  addItem({id:'quick:'+uuid(),name:String(form.name).trim(),price,tax_rate:8.1,quick:true});
}
function availabilityRow(key){return(state.availabilityRows||[]).find(x=>String(x.key)===String(key))||null}
function availabilityForButton(button,catalog=state.bootstrap?.catalog||[]){
  const config=availabilityConfigForButton(button,catalog),row=availabilityRow(config.key),product=itemForButton(button,catalog);
  let remaining=row?.remaining;
  if(remaining==null&&config.mode==='manual')remaining=config.manualQuantity;
  if(remaining==null&&config.mode==='stock')remaining=product?.metadata?.availability?.availablePortions;
  if(remaining!=null)remaining=Math.max(0,Math.floor(Number(remaining)||0));
  const inCart=state.cart.reduce((sum,line)=>sum+(String(line.availability_key||'')===String(config.key)?Number(line.qty)||0:0),0);
  return{...config,remaining,availableNow:remaining==null?null:Math.max(0,remaining-inCart),soldOut:remaining!=null&&remaining-inCart<=0};
}
function applyLocalAvailabilityConsumption(lines=[]){
  const use=new Map();
  for(const line of lines||[]){const key=String(line.availability_key||'');if(!key)continue;use.set(key,(use.get(key)||0)+(Number(line.qty)||Number(line.quantity)||0))}
  if(!use.size)return;
  state.availabilityRows=(state.availabilityRows||[]).map(row=>use.has(String(row.key))&&row.remaining!=null?{...row,remaining:Math.max(0,(Number(row.remaining)||0)-use.get(String(row.key)))}:row);
  if(state.restaurant)kvSet(availabilityCacheKey(state.restaurant.id),state.availabilityRows).catch(()=>{});
}
async function refreshAvailability(){
  if(!state.restaurant||!state.online||!currentSession())return false;
  try{
    const result=await posFunction({action:'availability_snapshot',restaurantId:state.restaurant.id}),next=Array.isArray(result.rows)?result.rows:[];
    const changed=JSON.stringify(next)!==JSON.stringify(state.availabilityRows||[]);
    state.availabilityRows=next;await kvSet(availabilityCacheKey(state.restaurant.id),next);
    return changed;
  }catch(error){recordDiagnostic('availability.sync_error',{message:error?.message||String(error)});return false}
}

async function refreshCatalog(){
  if(!state.restaurant||!state.online)return;
  const [changed,availabilityChanged]=await Promise.all([syncHubManagedConfiguration({force:true}),refreshAvailability()]);
  if(changed||availabilityChanged)state.error='';
  render();
}

async function refreshHubManagedConfiguration(head=null){
  const restaurantId=state.restaurant.id;
  const atomic=await posFunction({action:'configuration_snapshot',restaurantId}).catch(()=>null);
  if(atomic?.snapshot){
    const snapshot=await readConfigurationSnapshot(atomic);
    if(state.restaurant?.id!==restaurantId)throw new Error('RESTAURANT_CHANGED_DURING_SYNC');
    if(configurationSnapshotMatchesHead(snapshot,head)){
    const document=snapshot.document,nextBootstrap={
      ...(state.bootstrap||{}),
      restaurant:state.bootstrap?.restaurant||state.restaurant,
      catalog:document.catalog,
      layout:document.layout,
      configurationRevision:Number(head?.revision)||Number(snapshot.sourceRevision)+1||Number(state.bootstrap?.configurationRevision)||0,
      configurationUpdatedAt:head?.updatedAt||snapshot.publishedAt||null,
      configurationBundleVersion:snapshot.version
    };
    const nextTables=document.tables||[],nextTerminals=publishedDeviceProfiles(state.terminals||[],snapshot,'terminals');
    const nextPrinters=publishedDeviceProfiles(state.printers||[],snapshot,'printers');
    const nextProviders=state.providerConnections||[];
    await kvSet(configurationSnapshotKey(restaurantId),{
      bootstrap:nextBootstrap,tables:nextTables,terminals:nextTerminals,
      printers:nextPrinters,providers:nextProviders,bundle:snapshot,settings:normalizePosSettings(snapshot.settings)
    });
    applyPosSettings(snapshot.settings);
    state.configurationBundle=snapshot;
    state.bootstrap=nextBootstrap;
    state.tables=nextTables;
    if(document.floorPlan)state.floorPlan=document.floorPlan;
    state.terminals=nextTerminals;
    state.printers=nextPrinters;
    await Promise.all([
      kvSet(catalogKey(restaurantId),state.bootstrap),
      kvSet(tablesKey(restaurantId),state.tables),
      kvSet(terminalsKey(restaurantId),state.terminals),
      kvSet(printersKey(restaurantId),state.printers)
    ]);
    await Promise.all([refreshOperators(),refreshTerminals(),refreshPrinters()]);
    ensureLayoutSelection(publishedLayout(state.bootstrap));
    return;
    }
    recordDiagnostic('hub_config.snapshot_stale',{headRevision:Number(head?.revision)||0,sourceRevision:Number(snapshot.sourceRevision)||0,bundleVersion:Number(snapshot.version)||0});
  }

  // Compatibility path also handles a published snapshot superseded by direct Hub edits.
  const device=await ensureDevice();
  const [bootstrap,tables,terminals,printers,providers,bundleResult]=await Promise.all([
    posFunction({action:'bootstrap',restaurantId,deviceId:device.id}),
    posFunction({action:'list_tables',restaurantId}),
    posFunction({action:'list_terminals',restaurantId}),
    posFunction({action:'list_printers',restaurantId}),
    posFunction({action:'list_provider_connections',restaurantId}).catch(()=>({rows:[]})),
    posFunction({action:'bundle_current',restaurantId})
  ]);
  const after=await posFunction({action:'configuration_head',restaurantId});
  assertConsistentConfigurationRevision(head,bootstrap,after);
  const bundle=await readPublishedBundle(bundleResult,after);
  if(state.restaurant?.id!==restaurantId)throw new Error('RESTAURANT_CHANGED_DURING_SYNC');
  const nextBootstrap=applyPublishedBundle(bootstrap,bundle);
  const nextTables=bundle?.document.tables||tables.rows||[];
  const nextTerminals=publishedDeviceProfiles(terminals.rows||[],bundle,'terminals');
  const nextPrinters=publishedDeviceProfiles(printers.rows||[],bundle,'printers');
  const nextProviders=providers.rows||[];
  await kvSet(configurationSnapshotKey(restaurantId),{
    bootstrap:nextBootstrap,tables:nextTables,terminals:nextTerminals,
    printers:nextPrinters,providers:nextProviders,bundle,settings:normalizePosSettings(after.settings)
  });
  applyPosSettings(after.settings);
  state.configurationBundle=bundle;state.bootstrap=nextBootstrap;state.tables=nextTables;
  if(bundle?.document.floorPlan)state.floorPlan=bundle.document.floorPlan;
  state.terminals=nextTerminals;state.printers=nextPrinters;state.providerConnections=nextProviders;
  await Promise.all([
    kvSet(catalogKey(restaurantId),state.bootstrap),kvSet(tablesKey(restaurantId),state.tables),
    kvSet(terminalsKey(restaurantId),state.terminals),kvSet(printersKey(restaurantId),state.printers),
    kvSet(providersKey(restaurantId),state.providerConnections)
  ]);
  await refreshOperators();ensureLayoutSelection(publishedLayout(state.bootstrap));
}
async function syncHubManagedConfiguration({force=false}={}){
  if(hubConfigSyncInFlight||!state.online||!state.restaurant||!currentSession())return false;
  hubConfigSyncInFlight=true;
  try{
    const head=await posFunction({action:'configuration_head',restaurantId:state.restaurant.id});
    if(head?.legacy===true){
      const result=await posFunction({action:'layout_current',restaurantId:state.restaurant.id});
      const next=result?.layout||null,current=publishedLayout(state.bootstrap);
      const changed=!!next&&(Number(next.version||0)!==Number(current?.version||0)||String(next.checksum||'')!==String(current?.checksum||''));
      if(!changed)return false;
      state.bootstrap={...(state.bootstrap||{}),layout:next};
      await kvSet(catalogKey(state.restaurant.id),state.bootstrap);
      ensureLayoutSelection(publishedLayout(state.bootstrap));
      recordDiagnostic('hub_config.legacy_layout_updated',{version:Number(next?.version)||0});
      return true;
    }
    const currentRevision=Number(state.bootstrap?.configurationRevision)||0,nextRevision=Number(head?.revision)||0;
    if(!force&&nextRevision===currentRevision)return false;
    await refreshHubManagedConfiguration(head);
    recordDiagnostic('hub_config.updated',{fromRevision:currentRevision,toRevision:nextRevision,forced:!!force});
    return true;
  }catch(error){
    recordDiagnostic('hub_config.sync_error',{message:error?.message||String(error)});
    return false;
  }finally{hubConfigSyncInFlight=false}
}
function startHubConfigurationPolling(){
  if(hubConfigPollTimer)clearInterval(hubConfigPollTimer);
  hubConfigPollTimer=setInterval(async()=>{
    if(document.visibilityState==='hidden')return;
    const [configChanged,availabilityChanged]=await Promise.all([syncHubManagedConfiguration(),refreshAvailability()]);
    if(configChanged||availabilityChanged)render();
  },HUB_CONFIG_POLL_MS);
}
function changeQty(id,delta){if(expiredServiceContinuity()){uiAlert('Abonnement expiré : la note existante peut être encaissée sans être modifiée.');return}const line=state.cart.find(x=>x.id===id);if(!line)return;if(line.locked){uiAlert(t('itemLocked'));return}if(delta>0&&line.availability_key){const row=availabilityRow(line.availability_key);if(row?.remaining!=null){const used=state.cart.reduce((sum,x)=>sum+(x!==line&&String(x.availability_key||'')===String(line.availability_key)?Number(x.qty)||0:0),0);if((Number(line.qty)||0)+used>=Number(row.remaining)){uiAlert('Quantité disponible atteinte.');return}}}line.qty+=delta;if(line.qty<=0)state.cart=state.cart.filter(x=>x.id!==id);render()}
const cartTotal=()=>state.cart.reduce((s,x)=>s+x.qty*x.price,0);

async function checkout(method){
  if(!requireOperatorPermission('sale'))return;
  if(!paymentAllowed(state.posSettings,method)){uiAlert('Ce moyen de paiement est désactivé dans le Hub.');return}
  if(!state.cart.length||!state.restaurant||!state.cashSession||state.cashSession.status!=='open')return;
  if(expiredServiceContinuity()&&!currentServerOrder()){blockExpiredNewSale();return}
  if(standardPaymentBlocked()){uiAlert(progressivePaymentActive()?'Un paiement progressif est déjà en cours. Utilisez « Encaisser une personne ».':'Envoyez d’abord les nouveaux articles en production.');return}
  const tip=await askTip();if(tip===null)return;
  if(!(await confirmExternalManualSettlement(method,'',cartTotal()+tip)))return;
  const device=await ensureDevice(),now=new Date();

  if(state.activeTableId||state.activeOrderId||state.serviceType==='dine_in'){
    const orderId=state.activeOrderId||uuid(),saveEventId=uuid(),settleEventId=uuid();
    const existing=currentServerOrder();
    if((!existing||existing.status==='open')&&!expiredServiceContinuity()){
      const order=buildOpenOrder(orderId,saveEventId);order.deviceId=device.id;
      await queuePut(queuedItem('save_open_order',state.restaurant.id,{order},{clientEventId:saveEventId,queuedAt:now.toISOString()}));
      const local=localOpenOrder(order,'payment_pending');
      state.openOrders=[local,...state.openOrders.filter(x=>x.id!==orderId)];
    }
    await queuePut(queuedItem('settle_open_order',state.restaurant.id,{orderId,clientEventId:settleEventId,deviceId:device.id,cashSessionId:state.cashSession.id,paymentMethod:method,paymentProvider:'',paymentReference:'',tipAmount:tip,occurredAt:now.toISOString()},{clientEventId:settleEventId,queuedAt:new Date(now.getTime()+1).toISOString()}));
  }else{
    const orderId=uuid(),eventId=uuid();
    const order={
      id:orderId,clientEventId:eventId,deviceId:device.id,cashSessionId:state.cashSession.id,
      businessDate:state.cashSession.businessDate,serviceType:state.serviceType,tableLabel:state.tableLabel,
      covers:Number(state.covers)||0,currency:state.restaurant.currency||'CHF',lines:orderLines(),
      paymentMethod:method,paymentProvider:'',paymentReference:'',tipAmount:tip,occurredAt:now.toISOString()
    };
    await queuePut(queuedItem('commit_order',state.restaurant.id,{order},{clientEventId:eventId,queuedAt:now.toISOString()}));
  }

  const soldLines=state.cart.map(line=>({...line}));
  applyLocalAvailabilityConsumption(soldLines);
  state.cart=[];state.activeOrderId=null;state.activeTableId=null;state.tableLabel='';state.view='floor';
  await saveFloorCache();await updateQueueCount();render();
  if(state.online){await flushQueue();await refreshAvailability()}else state.error='Vente enregistrée hors ligne — synchronisation automatique au retour du réseau.';
  render();
}


function syncActionLabel(action){
  return ({
    open_cash_session:'Ouverture caisse',
    close_cash_session:'Clôture caisse',
    commit_order:'Vente comptoir',
    save_open_order:'Enregistrement note',
    append_order_items:'Ajout articles',
    send_to_production:'Envoi Cuisine/Bar',
    update_production_item:'Statut production',
    settle_open_order:'Encaissement note',
    settle_open_order_split:'Paiement fractionné'
  })[action]||action||'Action';
}
function syncView(){
  const rows=(state.pendingQueue||[]).filter(x=>x.restaurantId===state.restaurant?.id);
  const last=state.syncLastRun?new Date(state.syncLastRun).toLocaleString('fr-CH'):'—';
  return `<div class="shell">${topbar()}${state.error?'<div class="notice banner">'+esc(state.error)+'</div>':''}
    <main class="sync-page">
      <div class="floor-head"><div><h2>Synchronisation</h2><p>${rows.length} action(s) locale(s) à envoyer · dernière tentative ${esc(last)}</p></div><div class="terminal-head-actions"><button class="secondary" id="sync-refresh">Actualiser</button><button class="primary compact" id="sync-retry" ${!state.online||!rows.length?'disabled':''}>Relancer maintenant</button></div></div>
      <div class="sync-health ${state.online?'online':'offline'}"><strong>${state.online?'Connexion disponible':'Mode hors ligne'}</strong><span>${rows.length?'Les actions restent conservées localement dans SQLite jusqu’à confirmation serveur.':'Aucune action en attente.'}</span></div>
      <section class="sync-list">${rows.length?rows.map(item=>`<article class="sync-card">
        <div class="sync-card-head"><div><strong>${esc(syncActionLabel(item.action))}</strong><small>${new Date(item.queued_at).toLocaleString('fr-CH')}</small></div><span class="sync-attempts">${Number(item.attempts||0)} tentative(s)</span></div>
        <div class="sync-meta"><span>Opérateur <strong>${esc(item.operatorName||'Compte Hub')}</strong></span><span>ID <strong>${esc(String(item.client_event_id||'').slice(0,8))}</strong></span></div>
        ${item.last_error?'<div class="sync-error">'+esc(item.last_error)+'</div>':''}
        ${item.last_attempt_at?'<small class="muted">Dernier essai : '+esc(new Date(item.last_attempt_at).toLocaleString('fr-CH'))+'</small>':''}
      </article>`).join(''):'<div class="empty"><h3>Tout est synchronisé</h3><p>La caisse locale et le serveur sont à jour pour ce restaurant.</p></div>'}</section>
    </main></div>`;
}


const academyOrgId=()=>state.restaurant?.organization_id||state.identity?.memberships?.[0]?.organization_id||'';
const academyUserId=()=>String(state.identity?.user?.id||'local');
const academyLocale=()=>['fr','en','de','it'].includes(state.academyLocale)?state.academyLocale:'fr';
function academyChromeText(){
  return{
    fr:{contextHelp:'Aide contextuelle',contextCopied:'Contexte technique copié.'},
    en:{contextHelp:'Contextual help',contextCopied:'Technical context copied.'},
    de:{contextHelp:'Kontexthilfe',contextCopied:'Technischer Kontext kopiert.'},
    it:{contextHelp:'Aiuto contestuale',contextCopied:'Contesto tecnico copiato.'}
  }[academyLocale()];
}
const posAcademyRole=()=>canManageSettings()?'manager':(['kitchen','bar'].includes(state.operator?.role)?'kitchen':'server');
function posAcademyAutoRows(){
  const rows=[],now=new Date().toISOString(),add=(id,yes)=>{if(yes)rows.push({application:'pos',topic_id:id,content_version:ACADEMY_CONTENT_VERSION,status:'completed',step_index:99,updated_at:now,metadata:{auto:true}})};
  add('pos-first-use',!!state.restaurant&&!!state.bootstrap);
  add('pos-operator',!state.operatorRequired||!!state.operator);
  add('pos-cash-session',!!state.cashSession);
  add('pos-printers',(state.printers||[]).length>0);
  add('pos-terminals',(state.terminals||[]).length>0);
  return rows;
}
function currentPosAcademyProgress(){return mergeAcademyProgress(mergeAcademyProgress(loadLocalAcademyProgress(academyUserId()),state.academy.progress),posAcademyAutoRows())}
async function refreshPosAcademy(){
  if(state.academy.loading)return;state.academy.loading=true;
  try{
    const org=academyOrgId();if(currentSession()&&org){
      const data=await academyFunction({action:'load',organizationId:org,restaurantId:state.restaurant?.id||''});
      state.academy.progress=mergeAcademyProgress(loadLocalAcademyProgress(academyUserId()),data.progress||[]);
      state.academy.managerVisibility=!!data.managerVisibility;
      if(data.manager&&data.managerVisibility){
        const team=await academyFunction({action:'manager_progress',organizationId:org,restaurantId:state.restaurant?.id||''}).catch(()=>({rows:[]}));
        state.academy.managerRows=team.rows||[];
      }
    }
  }catch{}finally{state.academy.loading=false;state.academy.loaded=true;if(state.view==='academy')render()}
}
async function savePosAcademyTopic(topicId,status,stepIndex=null){
  const topic=academyTopic(topicId);if(!topic)return;
  const resolvedStep=stepIndex==null?(status==='completed'?topic.steps.length:0):Math.max(0,Math.min(topic.steps.length,Math.trunc(Number(stepIndex)||0)));
  const row={application:topic.application,topic_id:topic.id,content_version:ACADEMY_CONTENT_VERSION,status,step_index:resolvedStep,updated_at:new Date().toISOString(),metadata:{}};
  saveLocalAcademyProgress(academyUserId(),row);state.academy.progress=mergeAcademyProgress(state.academy.progress,[row]);render();
  const org=academyOrgId();if(currentSession()&&org)try{await academyFunction({action:'save',organizationId:org,restaurantId:state.restaurant?.id||'',application:topic.application,topicId:topic.id,contentVersion:ACADEMY_CONTENT_VERSION,status:row.status,stepIndex:row.step_index,metadata:{}})}catch{}
}
async function trackTrainingProgress(stepIndex,status='in_progress'){
  if(isOfflinePilotDemo())return;
  const topic=academyTopic('pos-training');if(!topic)return;
  const resolvedStep=Math.max(0,Math.min(topic.steps.length,Math.trunc(Number(stepIndex)||0)));
  const row={application:'pos',topic_id:'pos-training',content_version:ACADEMY_CONTENT_VERSION,status,step_index:resolvedStep,updated_at:new Date().toISOString(),metadata:{training:true}};
  saveLocalAcademyProgress(academyUserId(),row);
  state.academy.progress=mergeAcademyProgress(state.academy.progress,[row]);
  const org=academyOrgId();
  if(currentSession()&&org)try{
    await academyFunction({action:'save',organizationId:org,restaurantId:state.restaurant?.id||'',application:'pos',topicId:'pos-training',contentVersion:ACADEMY_CONTENT_VERSION,status,stepIndex:resolvedStep,metadata:{training:true}});
  }catch{}
}

const optionalPosAiEnabled=()=>globalThis.REMAPRO_OPTIONAL_AI_ENABLED===true;
function posSupportCopy(){const copy={
fr:{title:'Support ReMaPro',sub:'Signalez un problème, posez une question ou proposez une amélioration. Les agents IA ReMaPro analysent la demande et créent un suivi.',subject:'Sujet',message:'Décrivez votre demande',send:'Envoyer au support',recent:'Mes demandes',empty:'Aucune demande pour le moment.',loading:'Analyse en cours…',signin:'Connectez-vous pour contacter le support.',reply:'Réponse ReMaPro',priority:'Priorité',status:'Statut',sent:'Demande envoyée.',open:'Ouvrir',back:'Retour aux demandes',conversation:'Conversation',answer:'Répondre',resolve:'Marquer résolu',resolved:'Résolu',you:'Vous',ai:'ReMaPro IA',operator:'Support ReMaPro',system:'Système'},
en:{title:'ReMaPro Support',sub:'Report a problem, ask a question or suggest an improvement. ReMaPro AI agents analyse the request and track it.',subject:'Subject',message:'Describe your request',send:'Send to support',recent:'My requests',empty:'No requests yet.',loading:'Analysing…',signin:'Sign in to contact support.',reply:'ReMaPro reply',priority:'Priority',status:'Status',sent:'Request sent.',open:'Open',back:'Back to requests',conversation:'Conversation',answer:'Reply',resolve:'Mark resolved',resolved:'Resolved',you:'You',ai:'ReMaPro AI',operator:'ReMaPro Support',system:'System'},
de:{title:'ReMaPro Support',sub:'Problem melden, Frage stellen oder Verbesserung vorschlagen. ReMaPro KI-Agenten analysieren und verfolgen die Anfrage.',subject:'Betreff',message:'Anfrage beschreiben',send:'An Support senden',recent:'Meine Anfragen',empty:'Noch keine Anfragen.',loading:'Analyse läuft…',signin:'Bitte anmelden, um den Support zu kontaktieren.',reply:'ReMaPro Antwort',priority:'Priorität',status:'Status',sent:'Anfrage gesendet.',open:'Öffnen',back:'Zurück zu Anfragen',conversation:'Unterhaltung',answer:'Antworten',resolve:'Als gelöst markieren',resolved:'Gelöst',you:'Sie',ai:'ReMaPro KI',operator:'ReMaPro Support',system:'System'},
it:{title:'Supporto ReMaPro',sub:'Segnala un problema, fai una domanda o proponi un miglioramento. Gli agenti IA ReMaPro analizzano e seguono la richiesta.',subject:'Oggetto',message:'Descrivi la richiesta',send:'Invia al supporto',recent:'Le mie richieste',empty:'Nessuna richiesta per ora.',loading:'Analisi in corso…',signin:'Accedi per contattare il supporto.',reply:'Risposta ReMaPro',priority:'Priorità',status:'Stato',sent:'Richiesta inviata.',open:'Apri',back:'Torna alle richieste',conversation:'Conversazione',answer:'Rispondi',resolve:'Segna risolto',resolved:'Risolto',you:'Tu',ai:'ReMaPro IA',operator:'Supporto ReMaPro',system:'Sistema'}
};return copy[academyLocale()]||copy.fr}
function posSupportPanel(){
  const u=posSupportCopy(),org=academyOrgId(),aiEnabled=optionalPosAiEnabled();
  if(!currentSession()||!org)return '<section class="academy-training-panel"><h2>'+u.title+'</h2><p class="muted">'+u.signin+'</p></section>';
  if(!state.support.loaded&&!state.support.loading)setTimeout(()=>refreshPosSupportTickets(),0);
  const selected=state.support.selectedTicket;
  if(selected){
    const closed=['resolved','closed'].includes(String(selected.status||''));
    const senderLabel=type=>type==='customer'?u.you:type==='ai'?u.ai:type==='operator'?u.operator:u.system;
    const thread=(state.support.messages||[]).map(m=>'<div class="notice"><strong>'+esc(senderLabel(m.sender_type))+'</strong><p>'+esc(m.body||'')+'</p><small class="muted">'+esc(m.created_at?new Date(m.created_at).toLocaleString(academyLocale()):'')+'</small></div>').join('');
    return '<section class="academy-training-panel pos-support-panel"><h2>'+u.title+'</h2>'
      +'<button type="button" class="secondary" data-pos-support-back>← '+u.back+'</button>'
      +'<h3>'+esc(selected.subject)+'</h3><p class="muted">'+u.status+': '+esc(selected.status||'open')+' · '+u.priority+': '+esc(selected.priority||'normal')+'</p>'
      +'<h3>'+u.conversation+'</h3>'+(thread||'<p class="muted">'+u.loading+'</p>')
      +(closed?'<div class="notice"><strong>'+u.resolved+'</strong></div>':!aiEnabled?'':
        '<form id="pos-support-reply-form"><label class="field"><span>'+u.answer+'</span><textarea name="message" maxlength="6000" rows="4" required placeholder="'+u.message+'"></textarea></label>'
        +'<div class="actions"><button class="primary" '+(state.support.conversationLoading?'disabled':'')+'>'+u.answer+'</button><button type="button" class="secondary" data-pos-support-resolve>'+u.resolve+'</button></div></form>')
      +'</section>';
  }
  const tickets=(state.support.tickets||[]).slice(0,8);
  return '<section class="academy-training-panel pos-support-panel"><h2>'+u.title+'</h2><p class="muted">'+(aiEnabled?u.sub:t('pilotSupportReadOnly'))+'</p>'
    +(state.support.error?'<div class="notice error">'+esc(state.support.error)+'</div>':'')
    +(state.support.lastReply?'<div class="notice"><strong>'+u.reply+'</strong><p>'+esc(state.support.lastReply)+'</p></div>':'')
    +(aiEnabled?'<form id="pos-support-form"><label class="field"><span>'+u.subject+'</span><input name="subject" maxlength="180" required></label>'
    +'<label class="field"><span>'+u.message+'</span><textarea name="message" maxlength="6000" rows="5" required></textarea></label>'
    +'<button class="primary" '+(state.support.loading?'disabled':'')+'>'+(state.support.loading?u.loading:u.send)+'</button></form>':'')
    +'<h3>'+u.recent+'</h3><div class="academy-path-grid">'
    +(tickets.length?tickets.map(x=>'<article class="academy-path-card"><strong>'+esc(x.subject)+'</strong><small>'+esc((x.application||'pos').toUpperCase())+' · '+u.priority+': '+esc(x.priority||'normal')+' · '+u.status+': '+esc(x.status||'open')+'</small><button type="button" class="secondary" data-pos-support-open="'+esc(x.id)+'">'+u.open+'</button></article>').join(''):'<p class="muted">'+u.empty+'</p>')
    +'</div></section>';
}
async function refreshPosSupportTickets(){
  const org=academyOrgId(),rid=state.restaurant?.id||'';if(!currentSession()||!org||state.support.loading)return false;
  state.support.loading=true;state.support.error='';
  try{
    const data=await supportFunction({action:'list_tickets',organizationId:org,restaurantId:rid});
    state.support.tickets=Array.isArray(data?.tickets)?data.tickets:[];state.support.loaded=true;return true;
  }catch(error){state.support.error=error?.message||String(error);return false}
  finally{state.support.loading=false;if(state.view==='academy')render()}
}
async function submitPosSupportTicket(form){
  if(!optionalPosAiEnabled())return;
  const org=academyOrgId(),rid=state.restaurant?.id||'',d=new FormData(form),subject=String(d.get('subject')||'').trim(),message=String(d.get('message')||'').trim();
  if(!org||!subject||!message)return;
  state.support.loading=true;state.support.error='';state.support.lastReply='';render();
  try{
    const data=await supportFunction({action:'open_ticket',organizationId:org,restaurantId:rid,application:'pos',appVersion:APP_VERSION,subject,message,context:{screen:state.view,online:state.online,network:state.online?'online':'offline',cashSession:state.cashSession?.id||'',activeOrderId:state.activeOrderId||'',locale:academyLocale(),restaurantName:state.restaurant?.name||''}});
    state.support.lastReply=String(data?.assistantReply||posSupportCopy().sent);state.support.loaded=false;
  }catch(error){state.support.error=error?.message||String(error)}
  finally{state.support.loading=false;await refreshPosSupportTickets()}
}
async function loadPosSupportConversation(ticketId){
  const org=academyOrgId(),rid=state.restaurant?.id||'';if(!org||!ticketId)return false;
  state.support.conversationLoading=true;state.support.error='';
  try{
    const data=await supportFunction({action:'get_ticket',organizationId:org,restaurantId:rid,ticketId});
    state.support.selectedTicket=data?.ticket||null;state.support.messages=Array.isArray(data?.messages)?data.messages:[];return !!state.support.selectedTicket;
  }catch(error){state.support.error=error?.message||String(error);return false}
  finally{state.support.conversationLoading=false;if(state.view==='academy')render()}
}
async function replyPosSupportConversation(form){
  if(!optionalPosAiEnabled())return;
  const ticketId=state.support.selectedTicket?.id,org=academyOrgId(),rid=state.restaurant?.id||'',d=new FormData(form),message=String(d.get('message')||'').trim();
  if(!ticketId||!org||!message)return;
  state.support.conversationLoading=true;state.support.error='';
  try{
    await supportFunction({action:'reply',organizationId:org,restaurantId:rid,ticketId,message,context:{screen:state.view,online:state.online,network:state.online?'online':'offline',cashSession:state.cashSession?.id||'',activeOrderId:state.activeOrderId||'',locale:academyLocale(),restaurantName:state.restaurant?.name||''}});
    state.support.loaded=false;
  }catch(error){state.support.error=error?.message||String(error)}
  finally{state.support.conversationLoading=false;await loadPosSupportConversation(ticketId);await refreshPosSupportTickets()}
}
async function resolvePosSupportConversation(){
  const ticketId=state.support.selectedTicket?.id,org=academyOrgId(),rid=state.restaurant?.id||'';if(!ticketId||!org)return;
  state.support.conversationLoading=true;state.support.error='';
  try{
    await supportFunction({action:'resolve',organizationId:org,restaurantId:rid,ticketId});
    state.support.loaded=false;
  }catch(error){state.support.error=error?.message||String(error)}
  finally{state.support.conversationLoading=false;await loadPosSupportConversation(ticketId);await refreshPosSupportTickets()}
}
function bindPosSupport(){
  document.getElementById('pos-support-form')?.addEventListener('submit',e=>{e.preventDefault();submitPosSupportTicket(e.currentTarget)});
  document.getElementById('pos-support-reply-form')?.addEventListener('submit',e=>{e.preventDefault();replyPosSupportConversation(e.currentTarget)});
  document.querySelectorAll('[data-pos-support-open]').forEach(b=>b.addEventListener('click',()=>loadPosSupportConversation(b.dataset.posSupportOpen)));
  document.querySelector('[data-pos-support-back]')?.addEventListener('click',()=>{state.support.selectedTicket=null;state.support.messages=[];render()});
  document.querySelector('[data-pos-support-resolve]')?.addEventListener('click',()=>resolvePosSupportConversation());
}

function academyView(){
  ensureAcademyStyles();if(!state.academy.loaded&&!state.academy.loading)setTimeout(()=>refreshPosAcademy(),0);
  return '<div class="shell academy-pos-shell"><div class="academy-training-banner" style="background:#3d342e"><button class="secondary" id="academy-back">← POS</button><strong>ReMaPro Academy</strong><select id="academy-locale"><option value="fr">FR</option><option value="en">EN</option><option value="de">DE</option><option value="it">IT</option></select></div><main class="academy-pos-main">'+renderAcademyCenter({application:'pos',scope:state.academy.scope,locale:academyLocale(),query:state.academy.query,role:state.academy.role,module:state.academy.module,progressRows:currentPosAcademyProgress(),selectedTopic:state.academy.selectedTopic,selectedPath:state.academy.selectedPath,troubleshoot:state.academy.troubleshoot,manager:canManageSettings(),canManageVisibility:posOrgAdmin(),managerVisibility:state.academy.managerVisibility,managerRows:state.academy.managerRows})+posSupportPanel()+'</main></div>';
}
function resetTraining(){state.training={opened:false,table:false,cart:[],modified:false,sent:false,paid:false,closed:false,payment:''}}
const trainingProducts=[
  {id:'demo-burger',name:'Burger ReMaPro',price:18.5,station:'kitchen'},
  {id:'demo-fries',name:'Frites',price:6,station:'kitchen'},
  {id:'demo-water',name:'Eau minérale',price:4.5,station:'bar'},
  {id:'demo-coffee',name:'Café',price:4.2,station:'bar'}
];
function trainingTotal(){return(state.training.cart||[]).reduce((sum,x)=>sum+x.price*x.qty,0)}
function trainingView(){
  ensureAcademyStyles();const tr=state.training,loc=academyLocale(),ui={
    fr:{banner:'MODE ENTRAÎNEMENT — aucune vente réelle, aucun RPC, aucun ticket réel',exit:'Quitter',title:'Entraînement ReMaPro POS',intro:'Données fictives. Recommencez autant de fois que nécessaire.',reset:'Réinitialiser',steps:['1. Ouvrir la caisse','2. Ouvrir une table','3. Saisir une commande','4. Ajouter un modificateur','5. Envoyer cuisine/bar','6. Encaisser','7. Clôturer'],done:'Terminé',todo:'À faire',simulation:'Simulation',open:'Ouvrir caisse CHF 100',table:'Ouvrir table 12 · 2 couverts',products:'Produits fictifs',modifier:'Ajouter “Cuisson à point”',send:'Envoyer cuisine/bar',empty:'Panier fictif vide.',total:'Total démo',cash:'Espèces',card:'Carte',twint:'TWINT',close:'Clôturer la caisse démo',success:'Exercice réussi.',safe:'Aucune donnée réelle n’a été créée.',stationKitchen:'Cuisine',stationBar:'Bar',productNames:['Burger ReMaPro','Frites','Eau minérale','Café'],note:'Cuisson à point'},
    en:{banner:'TRAINING MODE — no real sale, no sales RPC, no real receipt',exit:'Exit',title:'ReMaPro POS training',intro:'Fictitious data. Repeat the exercise as often as needed.',reset:'Reset',steps:['1. Open cash','2. Open a table','3. Enter an order','4. Add a modifier','5. Send kitchen/bar','6. Take payment','7. Close cash'],done:'Completed',todo:'To do',simulation:'Simulation',open:'Open cash CHF 100',table:'Open table 12 · 2 covers',products:'Training products',modifier:'Add “Medium cooking”',send:'Send kitchen/bar',empty:'Training cart is empty.',total:'Demo total',cash:'Cash',card:'Card',twint:'TWINT',close:'Close demo cash',success:'Exercise completed.',safe:'No real data was created.',stationKitchen:'Kitchen',stationBar:'Bar',productNames:['ReMaPro Burger','Fries','Mineral water','Coffee'],note:'Medium cooking'},
    de:{banner:'TRAININGSMODUS — kein echter Verkauf, keine Verkaufs-RPC, kein echter Beleg',exit:'Beenden',title:'ReMaPro POS Training',intro:'Fiktive Daten. Übung beliebig oft wiederholen.',reset:'Zurücksetzen',steps:['1. Kasse öffnen','2. Tisch öffnen','3. Bestellung erfassen','4. Modifikator hinzufügen','5. Küche/Bar senden','6. Kassieren','7. Kasse schließen'],done:'Abgeschlossen',todo:'Offen',simulation:'Simulation',open:'Kasse CHF 100 öffnen',table:'Tisch 12 · 2 Gäste öffnen',products:'Trainingsprodukte',modifier:'„Medium“ hinzufügen',send:'An Küche/Bar senden',empty:'Trainingskorb ist leer.',total:'Demo-Summe',cash:'Bar',card:'Karte',twint:'TWINT',close:'Demo-Kasse schließen',success:'Übung erfolgreich.',safe:'Es wurden keine echten Daten erstellt.',stationKitchen:'Küche',stationBar:'Bar',productNames:['ReMaPro Burger','Pommes','Mineralwasser','Kaffee'],note:'Medium'},
    it:{banner:'MODALITÀ FORMAZIONE — nessuna vendita reale, nessuna RPC vendita, nessuno scontrino reale',exit:'Esci',title:'Formazione ReMaPro POS',intro:'Dati fittizi. Ripeti l’esercizio quanto necessario.',reset:'Reimposta',steps:['1. Apri cassa','2. Apri un tavolo','3. Inserisci un ordine','4. Aggiungi modificatore','5. Invia cucina/bar','6. Incassa','7. Chiudi cassa'],done:'Completato',todo:'Da fare',simulation:'Simulazione',open:'Apri cassa CHF 100',table:'Apri tavolo 12 · 2 coperti',products:'Prodotti fittizi',modifier:'Aggiungi “Cottura media”',send:'Invia cucina/bar',empty:'Carrello fittizio vuoto.',total:'Totale demo',cash:'Contanti',card:'Carta',twint:'TWINT',close:'Chiudi cassa demo',success:'Esercizio riuscito.',safe:'Nessun dato reale è stato creato.',stationKitchen:'Cucina',stationBar:'Bar',productNames:['Burger ReMaPro','Patatine','Acqua minerale','Caffè'],note:'Cottura media'}
  }[loc];
  const keys=['opened','table','cart','modified','sent','paid','closed'],steps=keys.map((k,i)=>[k,ui.steps[i]]);
  const products=trainingProducts.map((p,i)=>({...p,name:ui.productNames[i]||p.name,stationLabel:p.station==='bar'?ui.stationBar:ui.stationKitchen}));
  const cartName=x=>{const i=trainingProducts.findIndex(p=>p.id===x.id);return i>=0?(ui.productNames[i]||x.name):x.name};
  return '<div class="shell"><div class="academy-training-banner">'+ui.banner+' <button id="training-exit" class="secondary">'+ui.exit+'</button></div><main class="academy-pos-main"><div class="floor-head"><div><h1>'+ui.title+'</h1><p>'+ui.intro+'</p></div><div class="actions"><select id="training-locale"><option value="fr">FR</option><option value="en">EN</option><option value="de">DE</option><option value="it">IT</option></select><button id="training-reset" class="secondary">'+ui.reset+'</button></div></div><div class="academy-path-grid">'+steps.map(([k,label])=>'<div class="academy-path-card"><strong>'+label+'</strong><small>'+((k==='cart'?tr.cart.length>0:tr[k])?'✓ '+ui.done:ui.todo)+'</small></div>').join('')+'</div><div class="academy-training-grid"><section class="academy-training-panel"><h2>'+ui.simulation+'</h2><div class="actions"><button id="training-open" '+(tr.opened?'disabled':'')+'>'+ui.open+'</button><button id="training-table" '+(!tr.opened||tr.table?'disabled':'')+'>'+ui.table+'</button></div><h3>'+ui.products+'</h3><div class="product-grid">'+products.map(p=>'<button class="product" data-training-product="'+p.id+'" '+(!tr.table||tr.sent?'disabled':'')+'><strong>'+esc(p.name)+'</strong><small>'+esc(p.stationLabel)+'</small><span class="price">'+money(p.price)+'</span></button>').join('')+'</div><div class="actions"><button id="training-modifier" '+(!tr.cart.length||tr.sent?'disabled':'')+'>'+ui.modifier+'</button><button id="training-send" '+(!tr.cart.length||tr.sent?'disabled':'')+'>'+ui.send+'</button></div></section><aside class="academy-training-panel"><h2>Table 12</h2>'+(tr.cart.length?tr.cart.map(x=>'<div class="line"><div><strong>'+esc(cartName(x))+'</strong><small>'+x.qty+' × '+money(x.price)+(x.note?' · '+esc(x.note):'')+'</small></div></div>').join(''):'<p class="muted">'+ui.empty+'</p>')+'<div class="total-row"><span>'+ui.total+'</span><strong>'+money(trainingTotal())+'</strong></div><div class="payments"><button data-training-pay="cash" '+(!tr.sent||tr.paid?'disabled':'')+'>'+ui.cash+'</button><button data-training-pay="card" '+(!tr.sent||tr.paid?'disabled':'')+'>'+ui.card+'</button><button data-training-pay="twint" '+(!tr.sent||tr.paid?'disabled':'')+'>'+ui.twint+'</button></div><button id="training-close" class="primary wide" '+(!tr.paid||tr.closed?'disabled':'')+'>'+ui.close+'</button>'+(tr.closed?'<div class="notice"><strong>'+ui.success+'</strong> '+ui.safe+'</div>':'')+'</aside></div></main></div>';
}
function academyTourView(id){return id==='pos-floor'?'floor':id==='pos-production'?'production':id==='pos-sync'?'sync':'sale'}
function bindPosAcademy(){
  bindPosSupport();
  document.getElementById('academy-back')?.addEventListener('click',()=>{state.view=state.cashSession?'sale':'sale';render()});
  document.getElementById('academy-locale')?.addEventListener('change',e=>{state.academyLocale=e.target.value;localStorage.setItem('remapro-academy-lang',state.academyLocale);render()});
  const locale=document.getElementById('academy-locale');if(locale)locale.value=academyLocale();
  document.getElementById('academy-search')?.addEventListener('input',e=>{state.academy.query=e.target.value;render()});
  document.getElementById('academy-scope')?.addEventListener('change',e=>{state.academy.scope=e.target.value;state.academy.module='';render()});
  document.getElementById('academy-role')?.addEventListener('change',e=>{state.academy.role=e.target.value;render()});
  document.getElementById('academy-module')?.addEventListener('change',e=>{state.academy.module=e.target.value;render()});
  document.querySelectorAll('[data-academy-topic]').forEach(b=>b.addEventListener('click',()=>{state.academy.selectedTopic=b.dataset.academyTopic;state.academy.selectedPath='';state.academy.troubleshoot='';render()}));
  document.querySelectorAll('[data-academy-path]').forEach(b=>b.addEventListener('click',()=>{state.academy.selectedPath=b.dataset.academyPath;state.academy.selectedTopic='';state.academy.troubleshoot='';render()}));
  document.querySelectorAll('[data-academy-trouble]').forEach(b=>b.addEventListener('click',()=>{state.academy.troubleshoot=b.dataset.academyTrouble;state.academy.selectedTopic='';state.academy.selectedPath='';render()}));
  document.querySelectorAll('[data-academy-close]').forEach(b=>b.addEventListener('click',()=>{state.academy.selectedTopic='';state.academy.selectedPath='';state.academy.troubleshoot='';render()}));
  document.querySelectorAll('[data-academy-complete]').forEach(b=>b.addEventListener('click',()=>savePosAcademyTopic(b.dataset.academyComplete,'completed')));
  document.querySelectorAll('[data-academy-restart]').forEach(b=>b.addEventListener('click',()=>savePosAcademyTopic(b.dataset.academyRestart,'in_progress')));
  document.querySelectorAll('[data-academy-step]').forEach(b=>b.addEventListener('click',()=>savePosAcademyTopic(b.dataset.academyStep,b.dataset.stepStatus||'in_progress',Number(b.dataset.stepIndex)||0)));
  document.querySelectorAll('[data-academy-tour]').forEach(b=>b.addEventListener('click',()=>{const id=b.dataset.academyTour;state.academy.selectedTopic='';state.view=academyTourView(id);render();setTimeout(()=>startAcademyTour(id,{locale:academyLocale()}),40)}));
  document.getElementById('academy-training-start')?.addEventListener('click',()=>{state.trainingMode=true;resetTraining();state.view='training';render()});
  document.getElementById('academy-copy-context')?.addEventListener('click',async()=>{const safe={application:'ReMaPro POS',appVersion:APP_VERSION,academyVersion:ACADEMY_CONTENT_VERSION,screen:state.view,online:state.online,pendingSync:state.queueCount};const value=JSON.stringify(safe,null,2);try{await navigator.clipboard.writeText(value);uiAlert(academyChromeText().contextCopied)}catch{uiAlert(value)}});
  document.getElementById('academy-manager-visibility')?.addEventListener('change',async e=>{const org=academyOrgId();if(!posOrgAdmin()||!org)return;e.target.disabled=true;try{const data=await academyFunction({action:'set_manager_visibility',organizationId:org,enabled:e.target.checked});state.academy.managerVisibility=!!data.managerVisibility;state.academy.loaded=false;await refreshPosAcademy()}catch{e.target.checked=!e.target.checked}finally{e.target.disabled=false}});
}
function bindTraining(){
  document.getElementById('training-exit')?.addEventListener('click',()=>{state.trainingMode=false;state.view=isOfflinePilotDemo()?'sale':'academy';render()});
  document.getElementById('training-reset')?.addEventListener('click',()=>{resetTraining();render()});
  document.getElementById('training-locale')?.addEventListener('change',e=>{state.academyLocale=e.target.value;localStorage.setItem('remapro-academy-lang',state.academyLocale);render()});
  const trainingLocale=document.getElementById('training-locale');if(trainingLocale)trainingLocale.value=academyLocale();
  document.getElementById('training-open')?.addEventListener('click',()=>{state.training.opened=true;trackTrainingProgress(1).catch(()=>{});render()});
  document.getElementById('training-table')?.addEventListener('click',()=>{state.training.table=true;trackTrainingProgress(2).catch(()=>{});render()});
  document.querySelectorAll('[data-training-product]').forEach(b=>b.addEventListener('click',()=>{const p=trainingProducts.find(x=>x.id===b.dataset.trainingProduct);if(!p||!state.training.table||state.training.sent)return;const existing=state.training.cart.find(x=>x.id===p.id);if(existing)existing.qty++;else state.training.cart.push({...p,qty:1,note:''});trackTrainingProgress(3).catch(()=>{});render()}));
  document.getElementById('training-modifier')?.addEventListener('click',()=>{if(!state.training.cart.length||state.training.sent)return;const notes={fr:'Cuisson à point',en:'Medium cooking',de:'Medium',it:'Cottura media'};state.training.cart[0].note=notes[academyLocale()]||notes.fr;state.training.modified=true;trackTrainingProgress(4).catch(()=>{});render()});
  document.getElementById('training-send')?.addEventListener('click',()=>{if(!state.training.cart.length)return;state.training.sent=true;trackTrainingProgress(5).catch(()=>{});render()});
  document.querySelectorAll('[data-training-pay]').forEach(b=>b.addEventListener('click',()=>{if(!state.training.sent)return;state.training.paid=true;state.training.payment=b.dataset.trainingPay;trackTrainingProgress(6).catch(()=>{});render()}));
  document.getElementById('training-close')?.addEventListener('click',async()=>{if(!state.training.paid)return;state.training.closed=true;await trackTrainingProgress(7,'completed');render()});
}

function posBrandLockup({auth=false,version=false}={}){
  return '<div class="brand-lockup '+(auth?'auth':'')+'" aria-label="ReMaPro POS"><img src="./assets/icon.svg" alt="" aria-hidden="true"><span class="brand-wordmark"><strong>ReMaPro</strong><b>POS</b></span>'+(version?'<small>v'+APP_VERSION+'</small>':'')+'</div>';
}
function isOfflinePilotDemo(){return globalThis.REMAPRO_PILOT_MODE===true&&!cloudConfigured()}
function pilotDemoView(){
  return `<div class="login-wrap"><section class="card">${posBrandLockup({auth:true})}<label class="field compact-language"><span>${t('language')}</span><select id="pos-language">${languageOptions()}</select></label><p>${t('pilotDemoDescription')}</p><button class="primary wide" type="button" id="pilot-training-start">${t('pilotTrainingStart')}</button></section></div>`;
}
function loginView(){return `<div class="login-wrap"><form class="card" id="login-form">${posBrandLockup({auth:true})}<p>${t('loginSubtitle')}</p><label class="field compact-language"><span>${t('language')}</span><select id="pos-language">${languageOptions()}</select></label>${!cloudConfigured()?'<div class="notice error">Configuration Supabase non injectée.</div>':''}${state.error?'<div class="notice error">'+esc(state.error)+'</div>':''}<label class="field">E-mail<input name="email" type="email" autocomplete="username" required></label><label class="field">Mot de passe<input name="password" type="password" autocomplete="current-password" required></label><button class="primary" type="submit" ${state.busy?'disabled':''}>${state.busy?'Connexion…':'Se connecter'}</button><button class="secondary wide" type="button" id="open-academy">? Académie / Aide</button><p class="muted">v${APP_VERSION}</p></form></div>`}
function pickerView(){
  const restaurants=state.identity?.restaurants||[];
  if(!restaurants.length)return `<div class="picker-wrap"><div class="card">${posBrandLockup({auth:true})}<h1>${t('noRestaurantAssigned')}</h1><p>${t('noRestaurantAssignedHint')}</p><label class="field compact-language"><span>${t('language')}</span><select id="pos-language">${languageOptions()}</select></label><button class="primary wide" type="button" id="open-academy">? ${t('academy')}</button><button class="secondary" id="logout">${t('logout')}</button></div></div>`;
  return `<div class="picker-wrap"><div class="card">${posBrandLockup({auth:true})}<h1>${t('chooseRestaurant')}</h1><label class="field compact-language"><span>${t('language')}</span><select id="pos-language">${languageOptions()}</select></label><label class="field">${t('establishment')}<select id="restaurant-select"><option value="">${t('select')}</option>${restaurants.map(r=>`<option value="${r.id}">${esc(r.name)}</option>`).join('')}</select></label><button class="secondary wide" id="open-academy">? ${t('academy')}</button><button class="secondary" id="logout">${t('logout')}</button></div></div>`;
}
function closedSessionSummary(){
  const last=state.lastClosedSession;
  if(!last||last.status!=='closed')return '';
  return `<section class="service-last-close"><h2>${t('serviceLastClose')}</h2><p>${esc(last.businessDate||'')}</p><div><span>${t('serviceExpected')}</span><strong>${money(last.expectedCash)}</strong></div><div><span>${t('countedCash')}</span><strong>${money(last.countedCash)}</strong></div><div><span>${t('serviceDifference')}</span><strong>${money(last.differenceCash)}</strong></div><p>${t('serviceCloseConfirmed')}</p></section>`;
}
function sessionView(){return `<div class="picker-wrap"><form class="card" id="open-session">${posBrandLockup({auth:true})}<h1>${t('openCash')}</h1><label class="field compact-language"><span>${t('language')}</span><select id="pos-language">${languageOptions()}</select></label><p>${esc(state.restaurant.name)} · ${dateKey()}</p>${closedSessionSummary()}<label class="field">Fond de caisse (CHF)<input name="opening" inputmode="decimal" value="" placeholder="0.00" required ${state.busy?'disabled':''}></label><button class="primary" type="submit" ${state.busy?'disabled':''}>${state.busy?t('serviceLoading'):'Ouvrir le service'}</button><button class="secondary wide" type="button" id="open-academy">? Académie / Aide</button><button class="secondary wide" type="button" id="switch-restaurant">Changer de restaurant</button></form></div>`}
function topbar(){
  const sync=syncIndicator(state);
  const pending=state.directOrders.filter(x=>x.status==='pending').length;
  const context=state.tableLabel||((state.serviceType==='dine_in')?'Sur place':(state.serviceType==='takeaway'?'À emporter':'Comptoir'));
  return `<header class="topbar">
    <div class="pos-top-brand">${posBrandLockup({version:false})}</div>
    ${state.view==='sale'?`<label class="pos-global-search"><span>⌕</span><input id="pos-product-search" type="search" autocomplete="off" placeholder="Rechercher un article…" value="${esc(state.productSearch)}"></label>`:''}
    <nav class="pos-primary-nav"><button class="nav-tab ${state.view==='sale'?'active':''}" id="nav-sale">Caisse</button><button class="nav-tab ${state.view==='floor'?'active':''}" id="nav-floor">Salle</button><button class="nav-tab ${state.view==='production'?'active':''}" id="nav-production">Production</button></nav>
    ${state.view==='sale'?`<div class="pos-quick-actions"><button class="pos-quick-tables" id="open-tables" type="button"><span aria-hidden="true">▦</span>${t('openTables')}</button><button class="pos-quick-new" id="new-order" type="button"><span aria-hidden="true">＋</span>${t('newOrder')}</button></div>`:''}
    <div class="spacer"></div>
    ${state.view==='sale'?`<div class="pos-order-context"><span>Table / service</span><strong>${esc(context)}</strong></div>`:''}
    ${state.operator?`<button class="operator-chip" id="switch-operator"><span class="operator-avatar">${esc((state.operator.display_name||'O').slice(0,1).toUpperCase())}</span><span><strong>${esc(state.operator.display_name)}</strong><small>${esc(state.operator.role)}</small></span></button>`:''}
    <button type="button" class="service-sync-chip ${sync.tone}" data-sync-open aria-label="${t(sync.key,{count:sync.count})}">${t(sync.key,{count:sync.count})}</button>
    <details class="pos-more-menu"><summary aria-label="Plus d’options">•••</summary><div class="pos-more-panel">
      <div class="pos-more-title"><strong>ReMaPro POS</strong><small>${esc(state.restaurant.name)}</small></div>
      <div class="pos-more-groups"><section><small>Service</small><div class="pos-more-nav"><button class="nav-tab ${state.view==='directOrders'?'active':''}" id="nav-direct-orders">${t('directOrders')}${pending?' <span class="nav-badge">'+pending+'</span>':''}</button><button class="nav-tab ${state.view==='tickets'?'active':''}" id="nav-tickets">Tickets</button><button class="nav-tab ${state.view==='report'?'active':''}" id="nav-report">Rapport</button></div></section><section><small>Matériel & équipe</small><div class="pos-more-nav">${state.bootstrap?.capabilities?.paymentProviders===true||state.terminals.length||state.terminalIntents.length?`<button class="nav-tab ${state.view==='terminals'?'active':''}" id="nav-terminals">Terminaux</button>`:''}<button class="nav-tab ${state.view==='printers'?'active':''}" id="nav-printers">Imprimantes</button><button class="nav-tab ${state.view==='team'?'active':''}" id="nav-team">Équipe</button></div></section></div>
      <div class="pos-more-status"><button class="queue queue-button ${state.queueCount?'has-pending':''}" id="nav-sync">${t(sync.key,{count:sync.count})}</button><span class="status"><span class="dot ${state.online?'online':''}"></span>${state.online?'En ligne':'Hors ligne'}</span></div>
      <label class="top-language"><span class="sr-only">${t('language')}</span><select id="pos-language">${languageOptions()}</select></label>
      <button class="secondary academy-help-context" id="academy-help-context">? Académie / Aide</button>
      <button class="secondary" id="customer-display-open">${t('customerDisplay')}</button>
      <button class="secondary" id="refresh-catalog" ${!state.online?'disabled':''}>Rafraîchir le catalogue</button>
      <button class="secondary" id="close-session" ${state.cashSession?.status!=='open'?'disabled':''}>Clôturer la caisse</button>
    </div></details>
  </header>`;
}
function floorView(){
  const unassigned=state.openOrders.filter(o=>!o.table_id),plan=state.floorPlan,doc=plan?.document&&typeof plan.document==='object'?plan.document:null;
  const zones=Array.isArray(doc?.zones)?doc.zones:[],elements=Array.isArray(doc?.elements)?doc.elements:[];
  if(zones.length&&!zones.some(z=>String(z.id)===String(state.floorZoneId)))state.floorZoneId=String(zones[0].id||'');
  const selectedZone=zones.find(z=>String(z.id)===String(state.floorZoneId))||zones[0]||null;
  const canvas=doc?.canvas||{width:1000,height:700,background:'#f7f3ed'};
  const tableMap=new Map((state.tables||[]).map(t=>[String(t.id),t]));
  const byLabel=new Map((state.tables||[]).map(t=>[String(t.label||'').trim().toLocaleLowerCase(),t]));
  const floorElements=elements.filter(e=>e?.active!==false&&(!selectedZone||String(e.zoneId)===String(selectedZone.id)));
  const stage=floorElements.length?'<div class="pos-floor-stage" style="aspect-ratio:'+Number(canvas.width||1000)+'/'+Number(canvas.height||700)+';--floor-bg:'+esc(canvas.background||'#f7f3ed')+'">'
    +(selectedZone?'<div class="pos-floor-zone-label">'+esc(selectedZone.name||'Salle')+'</div>':'')
    +floorElements.map(e=>{
      const left=(Number(e.x)||0)/Number(canvas.width||1000)*100,top=(Number(e.y)||0)/Number(canvas.height||700)*100,width=Math.max(3,(Number(e.w)||80)/Number(canvas.width||1000)*100),height=Math.max(3,(Number(e.h)||60)/Number(canvas.height||700)*100),style='left:'+left+'%;top:'+top+'%;width:'+width+'%;height:'+height+'%;transform:rotate('+(Number(e.rotation)||0)+'deg);--floor-color:'+esc(e.color||'#fffaf5');
      if(e.type==='table'){
        const table=tableMap.get(String(e.tableId||''))||byLabel.get(String(e.label||'').trim().toLocaleLowerCase())||null;
        if(!table)return'';
        const order=state.openOrders.find(o=>orderUsesTable(o,table.id,table.label));
        const now=Date.now(),reservation=(state.floorReservations||[]).filter(r=>{
          const same=(r.tableId&&String(r.tableId)===String(table.id))||(!r.tableId&&String(r.tableLabel||'').trim().toLocaleLowerCase()===String(table.label||'').trim().toLocaleLowerCase());
          if(!same)return false;const start=Date.parse(r.time),duration=Math.max(15,Number(r.durationMinutes)||120)*60000;if(!Number.isFinite(start))return false;
          return start+duration>=now-15*60000&&start<=now+4*60*60000;
        }).sort((a,b)=>Date.parse(a.time)-Date.parse(b.time))[0]||null;
        const status=order?(order.status==='payment_pending'?'payment':order.status==='served'?'served':'occupied'):(reservation?'reserved':'free');
        const age=order?.updated_at?Math.max(0,Math.floor((Date.now()-Date.parse(order.updated_at))/60000)):0;
        const reservationTime=reservation?new Intl.DateTimeFormat(language(),{hour:'2-digit',minute:'2-digit'}).format(new Date(reservation.time)):'';
        return '<button class="pos-floor-table floor-shape-'+esc(e.shape||'round')+' '+status+'" data-table="'+esc(table.id)+'" style="'+style+'"><span class="floor-table-label">'+esc(e.label||table.label)+'</span><small>'+Number(e.seats||table.seats||0)+' pl.</small><strong>'+(order?money(order.total):reservation?'Réservée '+esc(reservationTime):'Libre')+'</strong>'+(order?'<em>'+age+' min</em>':reservation?'<em>'+esc(reservation.name)+' · '+Number(reservation.covers||0)+' pers.</em>':'')+'</button>';
      }
      return '<div class="pos-floor-static pos-floor-'+esc(e.type||'label')+'" style="'+style+'"><span>'+esc(e.type==='toilet'?'WC':e.label||e.type)+'</span></div>';
    }).join('')+'</div>':'';
  const fallback=state.tables.length?'<div class="table-grid">'+state.tables.map(t=>{const o=state.openOrders.find(x=>orderUsesTable(x,t.id,t.label));return '<button class="table-card '+(o?'occupied':'free')+'" data-table="'+esc(t.id)+'"><span class="table-label">'+esc(t.label)+'</span><span>'+ (t.seats||0)+' pl.</span><strong>'+(o?money(o.total):'Libre')+'</strong>'+(o?'<small>'+esc(o.status)+'</small>':'')+'</button>'}).join('')+'</div>':'';
  return `<div class="shell ${state.pendingNewOrder?'pos-pick-table':''}">${topbar()}${state.error?'<div class="notice error banner">'+esc(state.error)+'</div>':''}
    <main class="floor-page visual-floor-page"><div class="floor-head"><div><h2>Plan de salle</h2><p>${plan?esc(plan.name)+' · v'+Number(plan.version||0):'Configuration classique'} · ${state.openOrders.length} note${state.openOrders.length>1?'s':''} ouverte${state.openOrders.length>1?'s':''}</p></div>
      <div class="floor-actions">${canManageSettings()&&!plan?'<button class="primary compact" id="add-table">+ Table</button>':''}${state.pendingNewOrder?'<button class="secondary compact" id="cancel-table-pick">'+t('cancel')+'</button>':''}</div></div>
      ${state.pendingNewOrder?'<div class="pos-pick-prompt"><strong>'+t('chooseFreeTable')+'</strong><div><button class="secondary" id="order-without-table">'+t('orderWithoutTable')+'</button></div></div>':''}
      ${zones.length?'<div class="pos-floor-zone-tabs">'+zones.map(z=>'<button data-floor-zone="'+esc(z.id)+'" class="'+(String(z.id)===String(state.floorZoneId)?'active':'')+'">'+esc(z.name)+'</button>').join('')+'</div>':''}
      <div class="pos-floor-legend"><span><i class="free"></i>Libre</span><span><i class="reserved"></i>Réservée</span><span><i class="occupied"></i>En cours</span><span><i class="served"></i>Servie</span><span><i class="payment"></i>Encaissement</span></div>
      ${stage||fallback||'<div class="empty">'+t('noTable')+'</div>'}
      ${!state.pendingNewOrder&&unassigned.length?`<section class="unassigned"><h3>Notes sans table</h3>${unassigned.map(o=>`<button class="secondary open-order" data-order="${o.id}">${esc(o.table_label||o.service_type)} · ${money(o.total)}</button>`).join('')}</section>`:''}
    </main></div>`;
}
function advancedKdsEnabled(){return state.bootstrap?.capabilities?.advancedKds===true}
function productionAgeMinutes(item,order,now=Date.now()){
  const raw=item?.production_sent_at||item?.created_at||order?.opened_at||order?.updated_at||'';
  const at=Date.parse(raw);return Number.isFinite(at)?Math.max(0,Math.floor((now-at)/60000)):0;
}
function productionUrgency(age){
  if(age>=state.kdsCriticalMinutes)return'critical';
  if(age>=state.kdsWarnMinutes)return'warning';
  return'on-time';
}
function productionAgeLabel(age){return age<1?'<1 min':age+' min'}
function productionOrderAge(order,now=Date.now()){
  const ages=(order.items||[]).map(item=>productionAgeMinutes(item,order,now));return ages.length?Math.max(...ages):0;
}
function productionPriority(order){return Math.max(0,Math.min(2,Math.trunc(Number(order?.production_priority)||0)))}
function nextProductionPriority(order){const current=productionPriority(order);return current===0?1:current===1?2:0}
function priorityLabel(priority){return priority===2?t('kdsRush'):priority===1?t('kdsPriority'):t('kdsNormal')}
async function updateKdsThresholds(warn,critical){
  if(state.configurationBundle){uiAlert('Réglez les seuils KDS dans le Hub puis publiez la configuration.');return}
  const w=Math.max(1,Math.min(120,Math.trunc(Number(warn)||12))),c=Math.max(w+1,Math.min(180,Math.trunc(Number(critical)||20)));
  state.kdsWarnMinutes=w;state.kdsCriticalMinutes=c;
  localStorage.setItem('remapro-kds-warn',String(w));localStorage.setItem('remapro-kds-critical',String(c));render();
}
async function setProductionPriority(order,priority){
  if(!requireOperatorPermission('production'))return;
  if(!order||!advancedKdsEnabled())return;
  const value=Math.max(0,Math.min(2,Math.trunc(Number(priority)||0)));
  state.productionQueue=state.productionQueue.map(x=>String(x.id)===String(order.id)?{...x,production_priority:value}:x);
  if(!state.online){
    await queueCommand('set_production_priority',{orderId:order.id,priority:value});
    await persistLocalProduction();state.error=t('kdsSavedOffline');render();return;
  }
  try{
    await posFunction({action:'set_production_priority',restaurantId:state.restaurant.id,orderId:order.id,priority:value});
    await refreshProductionQueue();render();
  }catch(error){state.error=error.message||String(error);recordDiagnostic('production.priority_error',{message:state.error});render()}
}
async function recallProductionOrder(orderId){
  if(!requireOperatorPermission('production'))return;
  if(!orderId||!advancedKdsEnabled())return;
  if(!state.online){
    const patch=order=>String(order.id)===String(orderId)?{...order,status:'preparing',items:(order.items||[]).map(i=>i.kitchen_status==='served'?{...i,kitchen_status:'ready',production_served_at:null}:i),updated_at:new Date().toISOString()}:order;
    state.productionQueue=state.productionQueue.map(patch);state.openOrders=state.openOrders.map(patch);
    await queueCommand('recall_production_order',{orderId});await persistLocalProduction();
    state.kdsLastBumped='';localStorage.removeItem('remapro-kds-last-bumped');state.error=t('kdsSavedOffline');render();return;
  }
  try{
    await posFunction({action:'recall_production_order',restaurantId:state.restaurant.id,orderId});
    state.kdsLastBumped='';localStorage.removeItem('remapro-kds-last-bumped');
    await Promise.all([refreshProductionQueue(),refreshFloorData()]);render();
  }catch(error){state.error=error.message||String(error);recordDiagnostic('production.recall_error',{message:state.error});render()}
}
async function advanceProductionOrder(order,target){
  if(!order)return;
  const eligible=(order.items||[]).filter(i=>{
    if(target==='ready')return['sent','preparing'].includes(i.kitchen_status);
    if(target==='served')return i.kitchen_status==='ready';
    return false;
  });
  if(!eligible.length)return;
  for(const item of eligible)await updateProductionItem(item.id,target,{renderAfter:false,refreshAfter:false});
  if(target==='served'&&advancedKdsEnabled()){
    state.kdsLastBumped=String(order.id);localStorage.setItem('remapro-kds-last-bumped',state.kdsLastBumped);
  }
  if(state.online)await refreshProductionQueue();else await persistLocalProduction();
  render();
}
function productionView(){
  const station=state.productionStation,now=Date.now(),advanced=advancedKdsEnabled();
  const stationSource=(state.productionQueue||[]).map(o=>({...o,items:(o.items||[]).filter(i=>station==='all'||station==='expo'||i.station_snapshot===station||modifierRoutesToStation(i.modifiers,station))})).filter(o=>o.items.length);
  const courses=[...new Set(stationSource.flatMap(o=>(o.items||[]).map(i=>String(i.course||'').trim()).filter(Boolean)))].sort((a,b)=>a.localeCompare(b,language()));
  if(state.kdsCourse!=='all'&&!courses.includes(state.kdsCourse))state.kdsCourse='all';
  const source=state.kdsCourse==='all'?stationSource:stationSource.map(o=>({...o,items:(o.items||[]).filter(i=>String(i.course||'').trim()===state.kdsCourse)})).filter(o=>o.items.length);
  const filtered=[...source].sort((a,b)=>{
    if(advanced&&productionPriority(a)!==productionPriority(b))return productionPriority(b)-productionPriority(a);
    const aa=productionOrderAge(a,now),bb=productionOrderAge(b,now);
    return state.productionSort==='newest'?aa-bb:bb-aa;
  });
  const label=s=>s==='bar'?t('bar'):t('kitchen');
  const action=i=>i.kitchen_status==='sent'?['preparing',t('prepare')]:i.kitchen_status==='preparing'?['ready',t('ready')]:i.kitchen_status==='ready'?['served',t('served')]:null;
  const ages=filtered.map(o=>productionOrderAge(o,now)),late=ages.filter(x=>x>=state.kdsWarnMinutes).length,critical=ages.filter(x=>x>=state.kdsCriticalMinutes).length,avg=ages.length?Math.round(ages.reduce((a,b)=>a+b,0)/ages.length):0,rush=filtered.filter(x=>productionPriority(x)===2).length;
  const stationMetrics=Array.isArray(state.kdsMetrics?.stations)?state.kdsMetrics.stations:[],productMetrics=Array.isArray(state.kdsMetrics?.products)?state.kdsMetrics.products:[];
  const metrics=advanced&&(stationMetrics.length||productMetrics.length)?`<section class="kds-metrics"><div><h3>${t('kdsStationMetrics')}</h3><div class="kds-metric-grid">${stationMetrics.map(m=>`<article><strong>${esc(label(m.station))}</strong><span>${t('kdsReadyAvg')} <b>${m.avg_ready_minutes??'—'} min</b></span><span>${t('kdsServedAvg')} <b>${m.avg_served_minutes??'—'} min</b></span><small>${Number(m.samples)||0} ${t('kdsSamples')}</small></article>`).join('')}</div></div>${productMetrics.length?`<div><h3>${t('kdsSlowProducts')}</h3><div class="kds-product-metrics">${productMetrics.slice(0,4).map(m=>`<span><strong>${esc(m.product)}</strong><b>${m.avg_ready_minutes??'—'} min</b></span>`).join('')}</div></div>`:''}</section>`:'';  
  return `<div class="shell">${topbar()}${state.error?'<div class="notice banner">'+esc(state.error)+'</div>':''}
    <main class="production-page kds-page">
      <div class="kds-summary">
        <article><span>${t('kdsOpen')}</span><strong>${filtered.length}</strong></article>
        <article><span>${t('kdsAverage')}</span><strong>${avg} min</strong></article>
        <article class="${late?'kds-warning':''}"><span>${t('kdsLate')}</span><strong>${late}</strong></article>
        <article class="${critical?'kds-critical':''}"><span>${t('kdsCritical')}</span><strong>${critical}</strong></article>
        ${advanced?`<article class="${rush?'kds-rush-summary':''}"><span>${t('kdsRush')}</span><strong>${rush}</strong></article>`:''}
      </div>
      <div class="floor-head kds-head"><div><h2>${t('kdsTitle')}</h2><p>${filtered.length} ${t('ordersInProgress')}</p></div>
        <div class="kds-controls">
          <div class="station-tabs"><button data-station="all" class="${station==='all'?'active':''}">${t('all')}</button><button data-station="kitchen" class="${station==='kitchen'?'active':''}">${t('kitchen')}</button><button data-station="bar" class="${station==='bar'?'active':''}">${t('bar')}</button><button data-station="expo" class="${station==='expo'?'active':''}">Expo</button></div>
          ${courses.length?`<label>${t('kdsCourse')}<select id="kds-course"><option value="all">${t('kdsAllCourses')}</option>${courses.map(c=>`<option value="${esc(c)}" ${state.kdsCourse===c?'selected':''}>${esc(c)}</option>`).join('')}</select></label>`:''}
          <label>${t('kdsSort')}<select id="kds-sort"><option value="oldest" ${state.productionSort==='oldest'?'selected':''}>${t('kdsOldest')}</option><option value="newest" ${state.productionSort==='newest'?'selected':''}>${t('kdsNewest')}</option></select></label>
          <label>${t('kdsWarn')}<input id="kds-warn" type="number" min="1" max="120" value="${state.kdsWarnMinutes}" ${state.configurationBundle?'disabled title="Géré dans le Hub"':''}></label>
          <label>${t('kdsCriticalAt')}<input id="kds-critical" type="number" min="2" max="180" value="${state.kdsCriticalMinutes}" ${state.configurationBundle?'disabled title="Géré dans le Hub"':''}></label>
          ${advanced&&state.kdsLastBumped?`<button class="secondary kds-recall" id="kds-recall">↶ ${t('kdsRecall')}</button>`:''}
          <button class="secondary" id="refresh-production" ${!state.online?'disabled':''}>${t('refresh')}</button>
        </div>
      </div>
      ${metrics}
      <div class="production-grid kds-grid">${filtered.length?filtered.map(o=>{
        const age=productionOrderAge(o,now),urgency=productionUrgency(age),priority=productionPriority(o),priorityClass=priority===2?'rush':priority===1?'priority':'',readyCount=(o.items||[]).filter(i=>i.kitchen_status==='ready').length,activeCount=(o.items||[]).filter(i=>['sent','preparing'].includes(i.kitchen_status)).length;
        return `<article class="production-ticket kds-ticket ${urgency} ${priorityClass}">
          <header><div><strong>${esc(o.table_label||o.service_type||t('order'))}</strong><small>${Number(o.covers)||0} ${t('covers')}</small></div><div class="production-head-actions">${priority?'<span class="kds-priority-badge '+priorityClass+'">'+esc(priorityLabel(priority))+'</span>':''}<span class="kds-age">${productionAgeLabel(age)}</span><button data-print-production="${o.id}">${t('print')}</button></div></header>
          <div class="kds-order-actions">${advanced?'<button class="secondary kds-priority-action" data-kds-priority="'+o.id+'" title="'+esc(t('kdsPriority'))+'">⚑ '+esc(priorityLabel(nextProductionPriority(o)))+'</button>':''}${activeCount?'<button class="secondary" data-kds-order-ready="'+o.id+'">✓ '+t('kdsMarkReady')+'</button>':''}${readyCount?'<button class="primary compact" data-kds-order-served="'+o.id+'">✓ '+t('kdsServeReady')+'</button>':''}</div>
          <div class="production-items">${o.items.map(i=>{const a=action(i),itemAge=productionAgeMinutes(i,o,now),itemUrgency=productionUrgency(itemAge),course=i.course?'<span class="kds-course">'+esc(i.course)+'</span>':'';return `<div class="production-item status-${i.kitchen_status} ${itemUrgency}"><div><strong>${Number(i.quantity)||1}× ${esc(i.name_snapshot)} ${course}</strong><small>${label(i.station_snapshot)} · ${esc(i.kitchen_status)} · ${productionAgeLabel(itemAge)}${productionModifierSummary(i.modifiers,station==='all'||station==='expo'?'':station)?' · '+esc(productionModifierSummary(i.modifiers,station==='all'||station==='expo'?'':station)):i.note?' · '+esc(i.note):''}</small></div>${a?`<button data-production-item="${i.id}" data-production-status="${a[0]}">${a[1]}</button>`:''}</div>`}).join('')}</div>
        </article>`;
      }).join(''):'<div class="empty">'+t('noProduction')+'</div>'}</div>
    </main></div>`;
}
function ticketsView(){
  const rows=state.receipts||[];
  return `<div class="shell">${topbar()}${state.error?'<div class="notice banner">'+esc(state.error)+'</div>':''}
    <main class="tickets-page"><div class="floor-head"><div><h2>Tickets</h2><p>${rows.length} ticket${rows.length>1?'s':''} récent${rows.length>1?'s':''}</p></div><button class="secondary" id="refresh-receipts" ${!state.online?'disabled':''}>Actualiser</button></div>
    <div class="receipt-list">${rows.length?rows.map(r=>{
      const refunds=Array.isArray(r.refunds)?r.refunds:[];
      const completed=refunds.filter(x=>x.status==='completed').reduce((s,x)=>s+Number(x.amount||0),0);
      const pending=refunds.filter(x=>x.status==='pending_external');
      const payments=Array.isArray(r.payments)?r.payments:[];
      return `<article class="receipt-card"><div><strong>${esc(r.receipt_number||r.receiptNumber||'Ticket')}</strong><small>${esc(r.business_date||r.businessDate||'')} · ${esc(r.table_label||r.service_type||'')}</small></div>
        <div class="receipt-money"><strong>${money(r.total)}</strong>${completed?'<span>Remboursé '+money(completed)+'</span>':''}</div>
        <div class="receipt-payments">${payments.map(p=>`<span>${p.metadata?.splitLabel?'<strong>'+esc(p.metadata.splitLabel)+'</strong> · ':''}${esc(p.method)} ${money(p.amount)}${Number(p.tip_amount)?' + '+money(p.tip_amount)+' tip'+(p.tip_operator_name_snapshot?' · '+esc(p.tip_operator_name_snapshot):''):''}</span>`).join('')}</div>
        <div class="receipt-actions"><button class="secondary" data-print-receipt="${r.id||''}">Ticket maître</button>${payments.filter(p=>['items','progressive_items'].includes(p.metadata?.splitType)).map(p=>`<button class="secondary split-ticket-btn" data-print-split-payment="${r.id}:${p.id}">${esc(p.metadata?.splitLabel||'Part')}</button>`).join('')}${r.id&&r.status!=='refunded'?'<button class="secondary" data-refund-order="'+r.id+'">Rembourser</button>':''}
          ${pending.map(x=>canManagerPermission('refund')?`<span class="pending-refund">Attente ${money(x.amount)} <button data-confirm-refund="${x.id}">✓</button><button data-fail-refund="${x.id}">×</button></span>`:`<span class="pending-refund">Remboursement externe en attente</span>`).join('')}
        </div></article>`;
    }).join(''):'<div class="empty">Aucun ticket disponible.</div>'}</div></main></div>`;
}

function reportView(){
  const r=state.serviceReport;
  const payments=Array.isArray(r?.payments)?r.payments:[];
  const refunds=Array.isArray(r?.refundsByMethod)?r.refundsByMethod:[];
  const taxes=Array.isArray(r?.taxGroups)?r.taxGroups:[];
  const tipsByOperator=Array.isArray(r?.tipsByOperator)?r.tipsByOperator:[];
  const sessions=r?.cashSessions||{};
  return `<div class="shell">${topbar()}${state.error?'<div class="notice banner">'+esc(state.error)+'</div>':''}
    <main class="report-page"><div class="floor-head"><div><h2>Rapport de service</h2><p>Ventes et mouvements de caisse du jour sélectionné.</p></div><div class="report-controls"><input id="report-date" type="date" value="${esc(state.reportDate||dateKey())}"><button class="secondary" id="refresh-report" ${!state.online?'disabled':''}>Actualiser</button><button class="primary compact" id="print-report" ${!r?'disabled':''}>Imprimer Z</button></div></div>
    ${r?`<section class="report-metrics">
      <article><span>CA brut</span><strong>${money(r.grossSales)}</strong></article>
      <article><span>Remboursements</span><strong>${money(r.refundTotal)}</strong></article>
      <article class="net"><span>CA net</span><strong>${money(r.netSales)}</strong></article>
      <article><span>TVA</span><strong>${money(r.taxTotal)}</strong></article>
      <article><span>Pourboires nets</span><strong>${money(r.netTips)}</strong></article>
      <article><span>Ticket moyen</span><strong>${money(r.averageTicket)}</strong></article>
      ${state.foodCostReport?`<article><span>Food cost théorique</span><strong>${money(state.foodCostReport.theoreticalFoodCost)}</strong></article><article><span>Food cost %</span><strong>${Number(state.foodCostReport.foodCostPct||0).toFixed(1)}%</strong></article><article class="net"><span>Marge brute théorique</span><strong>${money(state.foodCostReport.grossMargin)}</strong></article>`:''}
      <article><span>Tickets</span><strong>${Number(r.orders)||0}</strong></article>
      <article><span>Couverts</span><strong>${Number(r.covers)||0}</strong></article>
    </section>
    <section class="report-columns">
      <article class="report-card"><h3>Moyens de paiement</h3>${payments.length?payments.map(x=>`<div class="report-row"><span>${esc(String(x.method||'').toUpperCase())} · ${Number(x.count)||0}</span><strong>${money(x.amount)}</strong></div>`).join(''):'<div class="muted">Aucun paiement.</div>'}</article>
      <article class="report-card"><h3>Pourboires par employé</h3>${tipsByOperator.length?tipsByOperator.map(x=>`<div class="report-row"><span>${esc(x.name||'Non attribué')} · ${Number(x.count)||0}</span><strong>${money(x.amount)}</strong></div>`).join(''):'<div class="muted">Aucun pourboire attribué.</div>'}</article>
      <article class="report-card"><h3>Remboursements du service</h3>${refunds.length?refunds.map(x=>`<div class="report-row"><span>${esc(String(x.method||'').toUpperCase())} · ${Number(x.count)||0}</span><strong>− ${money(x.amount)}</strong></div>`).join(''):'<div class="muted">Aucun remboursement.</div>'}</article>
      <article class="report-card"><h3>TVA brute</h3>${taxes.length?taxes.map(x=>`<div class="report-row"><span>${Number(x.tax_rate)||0}% · ${money(x.gross)}</span><strong>${money(x.tax)}</strong></div>`).join(''):'<div class="muted">Aucune TVA.</div>'}</article>
      <article class="report-card"><h3>Caisse espèces</h3><div class="report-row"><span>Sessions</span><strong>${Number(sessions.count)||0}</strong></div><div class="report-row"><span>Fond de caisse</span><strong>${money(sessions.openingCash)}</strong></div><div class="report-row"><span>Attendu clôturé</span><strong>${money(sessions.expectedCash)}</strong></div><div class="report-row"><span>Compté</span><strong>${money(sessions.countedCash)}</strong></div><div class="report-row"><span>Écart</span><strong class="${Math.abs(Number(sessions.differenceCash)||0)>0.005?'report-negative':''}">${money(sessions.differenceCash)}</strong></div></article>
    </section>`:'<div class="empty"><h3>Aucun rapport chargé</h3><p>Choisissez une date puis actualisez.</p></div>'}
    </main></div>`;
}
function productPhotoUrl(product={},buttonPhoto=''){
  const src=String(buttonPhoto||product.photo||product.photo_url||product.photoUrl||product.image_url||product.imageUrl||product.image||'').trim();
  return /^(https?:\/\/|data:image\/(?:jpeg|png|webp);base64,)/i.test(src)?src:'';
}
function productVisual(product={},buttonPhoto='',badge=''){
  const src=productPhotoUrl(product,buttonPhoto);
  return '<span class="product-visual '+(src?'has-photo':'no-photo')+'">'+(src?'<img src="'+esc(src)+'" alt="" loading="lazy">':'<span class="product-visual-placeholder" aria-hidden="true"></span>')+badge+'</span>';
}
function mainView(){
  const catalog=state.bootstrap?.catalog||[],layout=activeLayout(),search=String(state.productSearch||'').trim().toLocaleLowerCase();
  let productArea='',categoryArea='';
  const matchesSearch=(label,category='')=>!search||(String(label||'')+' '+String(category||'')).toLocaleLowerCase().includes(search);
  if(layout?.document?.buttons?.length){
    ensureLayoutSelection(layout);
    const doc=layout.document,pages=[...(doc.pages||[])].sort((a,b)=>(Number(a.sortOrder)||0)-(Number(b.sortOrder)||0));
    const navigation=categoryNavigationForPage(doc,state.layoutPageId,state.layoutCategoryId),cats=navigation.categories,allButtons=layoutVisibleButtons(layout);
    const buttons=allButtons.filter(b=>{const p=itemForButton(b,catalog);return matchesSearch(b.label||p?.name,p?.category)});
    const subcategoryArea=navigation.subcategories.length?'<nav class="layout-subcategory-tabs" aria-label="Sous-catégories">'+navigation.subcategories.map(c=>'<button type="button" aria-pressed="'+(String(c.id)===String(state.layoutCategoryId)?'true':'false')+'" class="'+(String(c.id)===String(state.layoutCategoryId)?'active':'')+'" data-layout-category="'+esc(c.id)+'">'+esc(c.name)+'</button>').join('')+'</nav>':'';
    categoryArea='<nav class="categories layout-categories"><div class="category-heading">Catalogue</div>'+navigation.roots.map(c=>'<button type="button" aria-pressed="'+(String(c.id)===navigation.activeRootId?'true':'false')+'" class="category '+(String(c.id)===navigation.activeRootId?'active':'')+'" data-layout-category="'+esc(c.id)+'">'+esc(c.name)+'</button>').join('')+'</nav>';
    productArea='<section class="products layout-products"><div class="layout-page-tabs">'+pages.map(p=>'<button type="button" aria-pressed="'+(String(p.id)===String(state.layoutPageId)?'true':'false')+'" class="'+(String(p.id)===String(state.layoutPageId)?'active':'')+'" data-layout-page="'+esc(p.id)+'">'+esc(p.name)+'</button>').join('')+'</div>'+subcategoryArea+'<div class="product-toolbar"><div><strong>'+buttons.length+' article'+(buttons.length>1?'s':'')+'</strong><small> · implantation v'+Number(layout.version||0)+(state.online?'':' · cache offline')+'</small></div><button class="secondary" id="quick-item">+ Article libre</button></div>'
      +(buttons.length?'<div class="layout-product-grid">'+buttons.map(b=>{const p=itemForButton(b,catalog);if(!p)return'';const linkedMenu=!p.layoutStandalone?(doc.menus||[]).find(m=>String(m.productId)===String(p.id)):null,a=availabilityForButton(b,catalog),remaining=a.availableNow,badge=remaining==null?'':remaining<=0?'<span class="availability-badge soldout">Épuisé</span>':'<span class="availability-badge '+(remaining<=a.lowThreshold?'low':'ok')+'">'+remaining+' dispo</span>',searchText=esc(((b.label||p.name)+' '+(p.category||'')).toLocaleLowerCase());return '<button type="button" class="product layout-product '+(b.unavailable||a.soldOut?'unavailable':'')+'" aria-label="'+esc((b.label||p.name)+' · '+money(linkedMenu?.price||p.price))+'" data-product-search="'+searchText+'" data-layout-product="'+esc(b.id)+'" '+(b.unavailable||a.soldOut?'disabled':'')+' style="--pos-color:'+esc(b.color||'#f2e5d8')+';--pos-x:'+(Number(b.x)||0)+';--pos-y:'+(Number(b.y)||0)+';--pos-w:'+Math.max(1,Number(b.w)||1)+';--pos-h:'+Math.max(1,Number(b.h)||1)+'">'+productVisual(p,b.photo,badge)+'<span class="product-copy"><strong>'+esc(b.label||p.name)+'</strong><small>'+esc(p.category||b.station||p.production_station||'')+'</small><span class="price">'+money(linkedMenu?.price||p.price)+'</span></span></button>'}).join('')+'</div>':'<div class="empty"><h3>Aucun article</h3><p>Changez de catégorie ou modifiez votre recherche.</p></div>')+'</section>';
  }else{
    const cats=[...new Set(catalog.map(x=>x.category||'Autres'))];
    if(!cats.includes(state.category))state.category=cats[0]||'';
    const visible=catalog.filter(x=>(x.category||'Autres')===state.category).filter(p=>matchesSearch(p.name,p.category));
    categoryArea='<nav class="categories"><div class="category-heading">Catalogue</div>'+cats.map(c=>'<button type="button" aria-pressed="'+(c===state.category?'true':'false')+'" class="category '+(c===state.category?'active':'')+'" data-category="'+esc(c)+'">'+(c==='Autres'?'••• ':'')+esc(c)+'</button>').join('')+'</nav>';
    productArea='<section class="products"><div class="product-toolbar"><div><strong>'+visible.length+' article'+(visible.length>1?'s':'')+'</strong><small> sur '+catalog.length+'</small></div><button class="secondary" id="quick-item">+ Article libre</button></div>'+(visible.length?'<div class="product-grid">'+visible.map(p=>'<button class="product" data-product-search="'+esc(((p.name||'')+' '+(p.category||'')).toLocaleLowerCase())+'" data-product="'+p.id+'">'+productVisual(p)+'<span class="product-copy"><strong>'+esc(p.name)+'</strong><small>'+esc(p.category||'')+(p.production_station==='bar'?' · Bar':p.production_station==='none'?'':' · Cuisine')+'</small><span class="price">'+money(p.price)+'</span></span></button>').join('')+'</div>':'<div class="empty"><h3>Aucun article</h3><p>Changez de catégorie ou modifiez votre recherche.</p></div>')+'</section>';
  }

  return `<div class="shell pos-sale-shell mobile-panel-${state.mobilePanel}">${topbar()}
  ${state.error?'<div class="notice error banner">'+esc(state.error)+'</div>':''}
  <nav class="mobile-sale-switch" aria-label="${t('serviceMobileNavigation')}"><button data-mobile-panel="products" aria-pressed="${state.mobilePanel==='products'}">${t('serviceProducts')}</button><button data-mobile-panel="cart" aria-pressed="${state.mobilePanel==='cart'}">${t('serviceCart')} · ${state.cart.reduce((sum,x)=>sum+(Number(x.qty)||0),0)} · ${money(cartTotal())}</button></nav>
  <main class="workspace">${categoryArea}${productArea}
  <aside class="cart">
    <div class="cart-head"><div class="cart-title-row"><div><small>Commande en cours</small><h2>${esc(state.tableLabel||'Nouvelle commande')}</h2></div><span class="cart-cover-badge">${Number(state.covers)||0} couv.</span></div>
      <select id="service-type" class="sr-only"><option value="dine_in" ${state.serviceType==='dine_in'?'selected':''}>Sur place</option><option value="takeaway" ${state.serviceType==='takeaway'?'selected':''}>À emporter</option></select>
      <div class="service-segments"><button type="button" data-service-type-ui="dine_in" class="${state.serviceType==='dine_in'?'active':''}">Sur place</button><button type="button" data-service-type-ui="takeaway" class="${state.serviceType==='takeaway'?'active':''}">▣ À emporter</button></div>
      <div class="order-meta"><input id="table-label" placeholder="Table / référence" value="${esc(state.tableLabel)}"><input id="covers" type="number" min="0" value="${Number(state.covers)||0}" title="Couverts"></div>
    </div>
    <div class="cart-list">${state.cart.length?state.cart.map(x=>`<div class="line ${x.delta?'delta-line':x.locked?'locked-line':''}"><div class="line-main"><strong>${esc(x.name)}</strong>${x.delta?'<span class="delta-badge">Ajout</span>':x.locked?'<span class="sent-badge">Envoyé</span>':''}<small>${money(x.price)} · ${x.qty} article${x.qty>1?'s':''}</small>${x.note?'<small class="line-modifiers">'+esc(x.note)+'</small>':''}</div><div class="qty"><button data-minus="${x.id}" ${x.locked?'disabled':''}>−</button><span>${x.qty}</span><button data-plus="${x.id}" ${x.locked?'disabled':''}>+</button></div></div>`).join(''):'<div class="cart-empty"><span>＋</span><strong>Ajoutez des articles</strong><small>Touchez un produit pour commencer la commande.</small></div>'}</div>
    <div class="cart-foot">
      <div class="cart-tools">
        ${currentServerOrder()?'<button class="secondary" id="transfer-order">⇄ Transférer</button><button class="secondary" id="merge-table">⊕ Fusionner</button>'+((currentServerOrder()?.linked_table_ids||[]).length?'<button class="secondary" id="unmerge-table">⊖ Séparer</button>':'')+'<button class="secondary" id="send-production" '+(orderLocked()&&!hasPendingDelta()?'disabled':'')+'>↗ '+(orderLocked()?'Envoyer les ajouts':'Envoyer cuisine/bar')+'</button><button class="secondary danger-btn" id="cancel-order" '+(progressivePaymentActive()?'disabled':'')+'>Annuler</button>':''}
        ${(state.activeTableId||state.serviceType==='dine_in')?'<button class="secondary save-note" id="save-open-order" '+(!state.cart.length||orderLocked()?'disabled':'')+'>Enregistrer</button>':''}
        <button class="secondary split-pay" id="split-pay" ${!state.cart.length||progressivePaymentActive()?'disabled':''}>÷ Par montants</button>
        <button class="secondary split-pay split-items-pay" id="split-items" ${!state.cart.length||!state.online||progressivePaymentActive()?'disabled':''}>▦ Par articles</button>
        <button class="secondary progressive-pay" id="progressive-pay" ${!state.cart.length||!state.online?'disabled':''}>${progressivePaymentActive()?'Continuer par personne':'👤 Par personne'}</button>
      </div>
      <div class="checkout-summary"><span>Sous-total</span><strong>${money(cartTotal())}</strong></div>
      <div class="total-row"><span>Total</span><span>${money(cartTotal())}</span></div>
      <div class="payments"><button data-pay="cash" ${!state.cart.length||progressivePaymentActive()||!paymentAllowed(state.posSettings,'cash')?'disabled':''}>Espèces</button><button class="payment-primary" data-pay="card" ${!state.cart.length||progressivePaymentActive()||!paymentAllowed(state.posSettings,'card')?'disabled':''}>Carte / Tap to Pay<br><strong>${money(cartTotal())}</strong></button><button data-pay="twint" ${!state.cart.length||progressivePaymentActive()||!paymentAllowed(state.posSettings,'twint')?'disabled':''}>TWINT</button></div>
      ${[['voucher','Bon'],['invoice','Facture'],['other','Autre']].some(([method])=>paymentAllowed(state.posSettings,method))?`<div class="payments payments-alternative">${[['voucher','Bon'],['invoice','Facture'],['other','Autre']].filter(([method])=>paymentAllowed(state.posSettings,method)).map(([method,label])=>`<button data-pay="${method}" ${!state.cart.length||progressivePaymentActive()?'disabled':''}>${label}</button>`).join('')}</div>`:''}
      ${state.receipts[0]?.receiptNumber?`<div class="last-receipt">Dernier ticket: <strong>${esc(state.receipts[0].receiptNumber)}</strong> · ${money(state.receipts[0].total)}</div>`:''}
    </div>
  </aside></main></div>`;
}
function render(){
  document.documentElement.lang=language();
  if(isOfflinePilotDemo()){
    state.trainingMode=state.view==='training';
    app.innerHTML=state.trainingMode?trainingView():pilotDemoView();wire();translateDom(app);return;
  }
  publishCustomerDisplay(customerDisplaySnapshot({restaurant:state.restaurant,cart:state.cart,serviceType:state.serviceType,tableLabel:state.tableLabel,covers:state.covers,currency:state.restaurant?.currency||'CHF',activeOrderId:state.activeOrderId}));
  if(state.view==='academy'){app.innerHTML=academyView();wire();translateDom(app);return}
  if(state.view==='training'){state.trainingMode=true;app.innerHTML=trainingView();wire();translateDom(app);return}
  state.trainingMode=false;
  if(!currentSession()){app.innerHTML=loginView();wire();translateDom(app);return}
  if(!state.identity){app.innerHTML=`<div class="login-wrap"><div class="card"><h1>ReMaPro POS</h1><label class="field compact-language"><span>${t('language')}</span><select id="pos-language">${languageOptions()}</select></label><p>${state.busy?'Chargement…':'Connexion au compte…'}</p>${state.error?'<div class="notice error">'+esc(state.error)+'</div>':''}<button class="secondary wide" id="open-academy">? Académie / Aide</button></div></div>`;wire();translateDom(app);return}
  if(!state.restaurant){app.innerHTML=pickerView();wire();translateDom(app);return}
  if(!currentSubscriptionAccess().allowed&&!expiredServiceContinuity()){app.innerHTML=subscriptionRequiredView();wire();translateDom(app);return}
  if(expiredServiceContinuity()&&!state.error)state.error='Abonnement expiré — terminez les notes ouvertes et clôturez la caisse. Les nouvelles ventes sont bloquées.';
  if(state.operatorRequired&&!state.operator){app.innerHTML=operatorLoginView();wire();translateDom(app);return}
  if(!state.cashSession){app.innerHTML=sessionView();wire();translateDom(app);return}
  app.innerHTML=state.view==='floor'?floorView():state.view==='directOrders'?directOrdersView():state.view==='production'?productionView():state.view==='tickets'?ticketsView():state.view==='report'?reportView():state.view==='terminals'?terminalsView():state.view==='printers'?printersView():state.view==='team'?teamView():state.view==='sync'?syncView():state.view==='closing'?closingView():mainView();wire();translateDom(app);
}
function wire(){
  document.querySelector('[data-sync-open]')?.addEventListener('click',()=>{state.view='sync';updateQueueCount().then(render)});
  document.querySelector('#closing-refresh')?.addEventListener('click',prepareClosing);
  document.querySelectorAll('[data-closing-view]').forEach(b=>b.addEventListener('click',async()=>{const target=b.dataset.closingView;if(target==='floor'&&!(await confirmDraftExit()))return;if(target==='sale')state.mobilePanel='cart';state.view=target;render()}));
  document.querySelectorAll('[data-mobile-panel]').forEach(b=>b.addEventListener('click',()=>{state.mobilePanel=b.dataset.mobilePanel;render()}));
  document.querySelector('#pos-language')?.addEventListener('change',e=>{const next=setLanguage(e.target.value);state.academyLocale=next;localStorage.setItem('remapro-academy-lang',next);render()});
  bindPosAcademy();bindTraining();
  document.getElementById('pilot-training-start')?.addEventListener('click',()=>{if(!isOfflinePilotDemo())return;resetTraining();state.view='training';render()});
  document.querySelectorAll('#open-academy').forEach(b=>b.addEventListener('click',()=>{const context=!currentSession()?'login':!state.restaurant?'picker':state.operatorRequired&&!state.operator?'operator':!state.cashSession?'session':state.view;const topic=academyContextTopics('pos',context)[0];state.academy.selectedTopic=topic?.id||'';state.academy.selectedPath='';state.academy.troubleshoot='';state.view='academy';render()}));
  document.getElementById('academy-help-context')?.addEventListener('click',()=>{const topic=academyContextTopics('pos',state.view)[0];state.academy.selectedTopic=topic?.id||'';state.academy.selectedPath='';state.academy.troubleshoot='';state.view='academy';render()});
  document.querySelector('#login-form')?.addEventListener('submit',async e=>{e.preventDefault();state.busy=true;state.error='';render();const fd=new FormData(e.currentTarget);try{await signIn(fd.get('email'),fd.get('password'));await loadAccount()}catch(error){state.error=error.message||String(error);state.busy=false;render()}});
  document.querySelector('#restaurant-select')?.addEventListener('change',async e=>{const r=(state.identity?.restaurants||[]).find(x=>x.id===e.target.value);if(r){await kvSet('restaurantId',r.id);await bootstrapRestaurant(r)}});
  document.querySelector('#logout')?.addEventListener('click',()=>logoutPos());
  document.querySelector('#operator-account-logout')?.addEventListener('click',()=>logoutPos());
  document.querySelector('#operator-login-form')?.addEventListener('submit',async e=>{e.preventDefault();const fd=new FormData(e.currentTarget);await operatorLogin(String(fd.get('operatorId')||''),String(fd.get('pin')||''))});
  document.querySelector('#switch-operator')?.addEventListener('click',()=>switchOperator());
  document.querySelector('#customer-display-open')?.addEventListener('click',()=>{const w=window.open('./customer-display.html','remapro-customer-display');if(!w)uiAlert(t('customerDisplayBlocked'))});
document.querySelector('#nav-sync')?.addEventListener('click',()=>{state.view='sync';updateQueueCount().then(render)});
  document.querySelector('#sync-refresh')?.addEventListener('click',()=>updateQueueCount().then(render));
  document.querySelector('#sync-retry')?.addEventListener('click',async()=>{await flushQueue({force:true});if(state.view==='sync')render()});
  document.querySelector('#switch-restaurant')?.addEventListener('click',()=>{state.restaurant=null;state.cashSession=null;render()});
  document.querySelector('#open-session')?.addEventListener('submit',async e=>{e.preventDefault();const fd=new FormData(e.currentTarget);await openSession(fd.get('opening'))});
  document.querySelector('#nav-sale')?.addEventListener('click',async()=>{if(!(await confirmDraftExit()))return;state.pendingNewOrder=false;state.view='sale';state.activeOrderId=null;state.activeTableId=null;state.tableLabel='';state.serviceType='dine_in';state.cart=[];render()});
  document.querySelector('#nav-floor')?.addEventListener('click',()=>openTables());
  document.querySelector('#open-tables')?.addEventListener('click',()=>openTables());
  document.querySelector('#new-order')?.addEventListener('click',()=>startNewOrder());
  document.querySelector('#order-without-table')?.addEventListener('click',()=>{if(blockExpiredNewSale())return;state.pendingNewOrder=false;state.view='sale';state.serviceType='dine_in';state.activeOrderId=null;state.activeTableId=null;state.tableLabel='';state.cart=[];state.covers=1;state.error='';render()});
  document.querySelector('#cancel-table-pick')?.addEventListener('click',()=>{state.pendingNewOrder=false;state.view='sale';state.error='';render()});
  document.querySelector('#nav-direct-orders')?.addEventListener('click',()=>{state.view='directOrders';refreshDirectOrders().then(render)});
  document.querySelector('#refresh-direct-orders')?.addEventListener('click',()=>refreshDirectOrders().then(render));
  document.querySelectorAll('[data-direct-accept]').forEach(b=>b.addEventListener('click',()=>acceptDirectOrder(b.dataset.directAccept)));
  document.querySelectorAll('[data-direct-reject]').forEach(b=>b.addEventListener('click',()=>rejectDirectOrder(b.dataset.directReject)));
  document.querySelector('#nav-production')?.addEventListener('click',()=>{state.view='production';refreshProductionQueue().then(render)});
  document.querySelector('#nav-tickets')?.addEventListener('click',()=>{state.view='tickets';refreshReceipts().then(render)});
  document.querySelector('#nav-report')?.addEventListener('click',()=>{state.view='report';state.reportDate=state.reportDate||dateKey();refreshServiceReport(state.reportDate)});
  document.querySelector('#nav-terminals')?.addEventListener('click',()=>{state.view='terminals';refreshTerminals().then(render)});
  document.querySelector('#nav-printers')?.addEventListener('click',()=>{state.view='printers';refreshPrinters().then(render)});
  document.querySelector('#nav-team')?.addEventListener('click',()=>{state.view='team';refreshOperators().then(render)});
  document.querySelector('#add-operator')?.addEventListener('click',()=>openOperatorEditor());
  document.querySelectorAll('[data-edit-operator]').forEach(b=>b.addEventListener('click',()=>{const o=state.operators.find(x=>x.id===b.dataset.editOperator);if(o)openOperatorEditor(o)}));
  document.querySelector('#refresh-printers')?.addEventListener('click',()=>refreshPrinters().then(render));
  document.querySelector('#scan-printers')?.addEventListener('click',()=>scanPrinters());
  document.querySelector('#add-printer')?.addEventListener('click',()=>openPrinterEditor());
  document.querySelectorAll('[data-discovered-printer]').forEach(b=>b.addEventListener('click',()=>openPrinterEditor(null,state.discoveredPrinters[Number(b.dataset.discoveredPrinter)])));
  document.querySelectorAll('[data-edit-printer]').forEach(b=>b.addEventListener('click',()=>{const p=state.printers.find(x=>x.id===b.dataset.editPrinter);if(p)openPrinterEditor(p)}));
  document.querySelectorAll('[data-test-printer]').forEach(b=>b.addEventListener('click',()=>{const p=state.printers.find(x=>x.id===b.dataset.testPrinter);if(p)testPrinterProfile(p)}));
  document.querySelector('#refresh-terminals')?.addEventListener('click',()=>refreshTerminals().then(render));
  document.querySelector('#add-terminal')?.addEventListener('click',()=>openTerminalEditor());
  document.querySelectorAll('[data-edit-terminal]').forEach(b=>b.addEventListener('click',()=>{const t=state.terminals.find(x=>x.id===b.dataset.editTerminal);if(t)openTerminalEditor(t)}));
  document.querySelectorAll('[data-cancel-intent]').forEach(b=>b.addEventListener('click',()=>cancelTerminalIntentFromList(b.dataset.cancelIntent)));
  document.querySelector('#report-date')?.addEventListener('change',e=>{state.reportDate=e.target.value;refreshServiceReport(state.reportDate)});
  document.querySelector('#refresh-report')?.addEventListener('click',()=>refreshServiceReport(state.reportDate||dateKey()));
  document.querySelector('#print-report')?.addEventListener('click',()=>printServiceReport(state.serviceReport));
  document.querySelector('#add-table')?.addEventListener('click',()=>addDiningTable());
  document.querySelectorAll('[data-floor-zone]').forEach(b=>b.addEventListener('click',()=>{state.floorZoneId=b.dataset.floorZone;render()}));
  document.querySelectorAll('[data-table]').forEach(b=>b.addEventListener('click',()=>{const t=state.tables.find(x=>String(x.id)===String(b.dataset.table));if(t)openTable(t)}));
  document.querySelectorAll('[data-order]').forEach(b=>b.addEventListener('click',()=>{const o=state.openOrders.find(x=>x.id===b.dataset.order);if(!o)return;state.activeOrderId=o.id;state.activeTableId=o.table_id||null;state.tableLabel=o.table_label||'';state.serviceType=o.service_type||'dine_in';state.covers=o.covers||1;const locked=o.status!=='open';state.cart=(o.items||[]).map(item=>({id:item.catalog_item_id||('saved:'+item.id),catalog_item_id:item.catalog_item_id||null,line_id:item.id,recipe_id:item.recipe_id||null,sku:item.sku_snapshot||'',name:item.name_snapshot,price:Number(item.unit_price)||0,tax_rate:Number(item.tax_rate)||0,production_station:item.station_snapshot||'kitchen',qty:Number(item.quantity)||1,quick:!item.catalog_item_id,locked,delta:false,modifiers:Array.isArray(item.modifiers)?item.modifiers:[],note:item.note||''}));state.view='sale';render()}));
  document.querySelector('#save-open-order')?.addEventListener('click',()=>saveOpenOrder());
  document.querySelector('#split-pay')?.addEventListener('click',()=>guardedPayment(()=>splitCheckout()));
  document.querySelector('#split-items')?.addEventListener('click',()=>openAllocatedSplit());
  document.querySelector('#progressive-pay')?.addEventListener('click',()=>openProgressivePayment());
  document.querySelector('#transfer-order')?.addEventListener('click',()=>transferCurrentOrder());
  document.querySelector('#merge-table')?.addEventListener('click',()=>mergeCurrentOrderTable());
  document.querySelector('#unmerge-table')?.addEventListener('click',()=>unmergeCurrentOrderTable());
  document.querySelector('#cancel-order')?.addEventListener('click',()=>cancelCurrentOrder());
  document.querySelector('#send-production')?.addEventListener('click',()=>sendCurrentOrderProduction());
  document.querySelector('#refresh-production')?.addEventListener('click',()=>refreshProductionQueue().then(render));
  document.querySelector('#kds-sort')?.addEventListener('change',e=>{state.productionSort=e.target.value==='newest'?'newest':'oldest';render()});
  document.querySelector('#kds-course')?.addEventListener('change',e=>{state.kdsCourse=e.target.value||'all';render()});
  document.querySelectorAll('[data-kds-priority]').forEach(b=>b.addEventListener('click',()=>{const o=state.productionQueue.find(x=>String(x.id)===String(b.dataset.kdsPriority));if(o)setProductionPriority(o,nextProductionPriority(o))}));
  document.querySelector('#kds-recall')?.addEventListener('click',()=>recallProductionOrder(state.kdsLastBumped));
  document.querySelector('#kds-warn')?.addEventListener('change',e=>updateKdsThresholds(e.target.value,state.kdsCriticalMinutes));
  document.querySelector('#kds-critical')?.addEventListener('change',e=>updateKdsThresholds(state.kdsWarnMinutes,e.target.value));
  document.querySelectorAll('[data-kds-order-ready]').forEach(b=>b.addEventListener('click',()=>advanceProductionOrder(state.productionQueue.find(x=>x.id===b.dataset.kdsOrderReady),'ready')));
  document.querySelectorAll('[data-kds-order-served]').forEach(b=>b.addEventListener('click',()=>advanceProductionOrder(state.productionQueue.find(x=>x.id===b.dataset.kdsOrderServed),'served')));
  document.querySelectorAll('[data-station]').forEach(b=>b.addEventListener('click',()=>{state.productionStation=b.dataset.station;render()}));
  document.querySelectorAll('[data-production-item]').forEach(b=>b.addEventListener('click',()=>updateProductionItem(b.dataset.productionItem,b.dataset.productionStatus)));
  document.querySelectorAll('[data-print-production]').forEach(b=>b.addEventListener('click',()=>{const o=state.productionQueue.find(x=>x.id===b.dataset.printProduction);if(o)smartPrintProduction(o)}));
  document.querySelector('#refresh-receipts')?.addEventListener('click',()=>refreshReceipts().then(render));
  document.querySelectorAll('[data-print-receipt]').forEach(b=>b.addEventListener('click',()=>{const r=state.receipts.find(x=>x.id===b.dataset.printReceipt);if(r)smartPrintReceipt(r)}));
  document.querySelectorAll('[data-print-split-payment]').forEach(b=>b.addEventListener('click',()=>{const [orderId,paymentId]=String(b.dataset.printSplitPayment||'').split(':');const r=state.receipts.find(x=>x.id===orderId);const p=r?.payments?.find(x=>x.id===paymentId);if(r&&p){if(p.metadata?.splitType==='progressive_items')printProgressivePayment(r,p);else printSplitPayment(r,p)}}));
  document.querySelectorAll('[data-refund-order]').forEach(b=>b.addEventListener('click',()=>{const r=state.receipts.find(x=>x.id===b.dataset.refundOrder);if(r)guardedPayment(()=>refundReceipt(r))}));
  document.querySelectorAll('[data-confirm-refund]').forEach(b=>b.addEventListener('click',()=>confirmRefund(b.dataset.confirmRefund,true)));
  document.querySelectorAll('[data-fail-refund]').forEach(b=>b.addEventListener('click',()=>confirmRefund(b.dataset.failRefund,false)));
  document.querySelector('#refresh-catalog')?.addEventListener('click',()=>{refreshCatalog();refreshFloorData().then(render)});
  document.querySelector('#quick-item')?.addEventListener('click',()=>addQuickItem());
  document.querySelector('#close-session')?.addEventListener('click',prepareClosing);
  document.querySelector('#closing-count')?.addEventListener('click',async()=>{const v=await uiPrompt({title:t('closeCash'),label:t('countedCash'),value:'',placeholder:'0.00',type:'number',inputMode:'decimal',required:true,min:'0',step:'0.01'});if(v===null)return;const n=parseCashAmount(v);if(n===null){uiAlert(t('invalidAmount'));return}await closeSession(n)});
  document.querySelector('#service-type')?.addEventListener('change',e=>state.serviceType=e.target.value);
  document.querySelectorAll('[data-service-type-ui]').forEach(b=>b.addEventListener('click',()=>{state.serviceType=b.dataset.serviceTypeUi;render()}));
  document.querySelector('#pos-product-search')?.addEventListener('input',e=>{state.productSearch=e.target.value;const q=String(state.productSearch||'').trim().toLocaleLowerCase();document.querySelectorAll('[data-product-search]').forEach(card=>{card.hidden=!!q&&!String(card.dataset.productSearch||'').includes(q)})});
  document.querySelector('#table-label')?.addEventListener('input',e=>state.tableLabel=e.target.value);
  document.querySelector('#covers')?.addEventListener('input',e=>state.covers=Math.max(0,Number(e.target.value)||0));
  document.querySelectorAll('[data-category]').forEach(b=>b.addEventListener('click',()=>{state.category=b.dataset.category;render()}));
  document.querySelectorAll('[data-layout-page]').forEach(b=>b.addEventListener('click',()=>{state.layoutPageId=b.dataset.layoutPage;state.layoutCategoryId='';render()}));
  document.querySelectorAll('[data-layout-category]').forEach(b=>b.addEventListener('click',()=>{state.layoutCategoryId=initialLayoutCategory(activeLayout()?.document,state.layoutPageId,b.dataset.layoutCategory);render()}));
  document.querySelectorAll('[data-layout-product]').forEach(b=>b.addEventListener('click',()=>{if(b.disabled)return;openItemConfigurator(b.dataset.layoutProduct)}));
  document.querySelectorAll('[data-product]').forEach(b=>b.addEventListener('click',()=>{const p=(state.bootstrap?.catalog||[]).find(x=>x.id===b.dataset.product);if(p)addItem(p)}));
  document.querySelectorAll('[data-minus]').forEach(b=>b.addEventListener('click',()=>changeQty(b.dataset.minus,-1)));
  document.querySelectorAll('[data-plus]').forEach(b=>b.addEventListener('click',()=>changeQty(b.dataset.plus,1)));
  document.querySelectorAll('[data-pay]').forEach(b=>b.addEventListener('click',()=>guardedPayment(()=>payByMethod(b.dataset.pay))));
}
async function init(){
  if(isOfflinePilotDemo()){
    if('serviceWorker'in navigator)navigator.serviceWorker.register('./sw.js').catch(()=>{});
    render();return;
  }
  await initializePosSessionStorage();
  recordDiagnostic('device.state',{online:navigator.onLine,native:!!globalThis.Capacitor?.isNativePlatform?.(),platform:String(globalThis.Capacitor?.getPlatform?.()||navigator?.platform||'web'),appVersion:APP_VERSION});
  if('serviceWorker'in navigator)navigator.serviceWorker.register('./sw.js').catch(()=>{});
  window.addEventListener('error',event=>recordDiagnostic('runtime.error',{message:event.message||'runtime error',source:String(event.filename||'').split('/').pop()||'',line:Number(event.lineno)||0}));
  window.addEventListener('unhandledrejection',event=>recordDiagnostic('runtime.unhandled_rejection',{message:event.reason?.message||String(event.reason||'promise rejection')}));
  window.addEventListener('remapro:subscription-required',event=>{state.entitlement=event?.detail||{allowed:false,status:'expired'};state.error='';render()});
  window.addEventListener('online',()=>{state.online=true;recordDiagnostic('network.online');render();(async()=>{await flushQueue({force:true});if(state.restaurant)await refreshCashSessionState();const changed=await syncHubManagedConfiguration();if(state.restaurant){await Promise.all([refreshOperators(),refreshOperationalData(),refreshAvailability()])}if(changed||state.restaurant)render()})().catch(error=>recordDiagnostic('network.resume_error',{message:error?.message||String(error)}))});
  window.addEventListener('offline',()=>{state.online=false;recordDiagnostic('network.offline');render()});
  document.addEventListener('visibilitychange',()=>{if(document.visibilityState==='visible')(async()=>{if(state.online&&state.restaurant)await refreshCashSessionState();const changed=await syncHubManagedConfiguration();if(state.online&&state.restaurant){await Promise.all([refreshOperators(),refreshOperationalData(),refreshAvailability()])}if(changed||state.restaurant)render()})().catch(error=>recordDiagnostic('visibility.resume_error',{message:error?.message||String(error)}))});
  startHubConfigurationPolling();
  setInterval(()=>{if(state.view==='production'&&state.online&&state.restaurant)refreshProductionQueue().then(render).catch(()=>{})},10000);
  await updateQueueCount();if(!currentSession()){render();return}await loadAccount();
}
init();
