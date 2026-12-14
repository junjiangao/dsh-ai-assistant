// Opt-in patched-host candidate, not a CLI or a fallback for stock DSH.
// A trusted bootstrap must wire the early hook before the named consumers,
// configure IM and Connector to start held, and keep physical intake paused.
// These services do not certify the artifact, all writers or storage closure.

/** @typedef {{get:(name:string,strict?:boolean)=>any,provide:(name:string,value:object)=>unknown}} Host
 * @typedef {{agent:symbol,dispatch:symbol,connector:symbol}} Holds */

/** @type {WeakMap<object,symbol>} */
const startup = new WeakMap();
const consumers = ['webServer','schedule','sessionController','settingsController'];

/** @param {unknown} condition @returns {asserts condition} */
function check(condition) {
  if (!condition) throw Error('native host admission unavailable');
}

/** @param {Host} ctx @param {string} key @param {string[]} methods */
function service(ctx,key,methods) {
  const value=ctx.get(key);
  check(methods.every(name=>typeof value?.[name]==='function'));
  return value;
}

/** The injection marker carries no releasable token. A late plugin cannot
 * retroactively prove startup ordering. @param {Host} ctx */
export function holdNativeHostBeforeStartup(ctx) {
  check(!ctx.get('profileAdmission',false) && consumers.every(key=>ctx.get(key,false)===undefined));
  const agents=service(ctx,'agents',['withAgentAdmission','tryHoldAgentAdmission','isAgentAdmissionHeld','releaseAgentAdmission']);
  const agent=agents.tryHoldAgentAdmission();
  check(typeof agent==='symbol' && agents.isAgentAdmissionHeld(agent)===true);
  const marker=Object.freeze({});
  startup.set(marker,agent);
  ctx.provide('profileAdmission',marker);
}

/** Claim once, only after the Loader composition and local bootstrap writes
 * have settled. A failed claim/partial transition must keep the worker out of
 * service; never infer permission to reopen from an exception.
 * @param {Host} ctx */
export function requireNativeHostHandover(ctx) {
  const marker=ctx.get('profileAdmission');
  const agent=startup.get(marker);
  check(typeof agent==='symbol');
  startup.delete(marker);
  check(!ctx.get('hmr',false) && consumers.every(key=>ctx.get(key)));
  const im=service(ctx,'im',['getReceivedEvent','isDispatchHeld','holdDispatchForHandover','waitHeldDispatch',
    'trySealHeldImWork','canReleaseHeldDispatch','releaseHeldDispatch']);
  const connector=service(ctx,'imConnector',['createExternal','isConfigurationHeld','tryHoldConfiguration','releaseConfiguration']);
  const credentials=service(ctx,'credentials',['bindWriteAdmission']);
  // Claim an existing startup hold, never create a late substitute.
  check(ctx.get('agents').isAgentAdmissionHeld(agent)===true &&
    im.isDispatchHeld()===true && connector.isConfigurationHeld()===true);
  check(credentials.bindWriteAdmission(ctx.get('agents'))===true);
  /** @type {Holds|undefined} */
  let holds={agent,connector:connector.tryHoldConfiguration(),dispatch:im.holdDispatchForHandover()};

  // Cordis supplies per-caller service proxies. Read back from the active
  // services, not from the presence of tokens or a cached boolean.
  function read() {
    const agents=ctx.get('agents'), im=ctx.get('im'), connector=ctx.get('imConnector');
    check(ctx.get('profileAdmission')===marker);
    if (!holds) {
      check(agents.isAgentAdmissionHeld()===false && im.isDispatchHeld()===false &&
        connector.isConfigurationHeld()===false);
    } else {
      check(typeof holds.agent==='symbol' && typeof holds.dispatch==='symbol' && typeof holds.connector==='symbol' &&
        agents.isAgentAdmissionHeld(holds.agent)===true && im.isDispatchHeld(holds.dispatch)===true &&
        connector.isConfigurationHeld(holds.connector)===true && im.canReleaseHeldDispatch(holds.dispatch)===true);
    }
    return holds;
  }
  read();
  return Object.freeze({
    get held() {return Boolean(read());},
    get connectorHeld() {read();return ctx.get('imConnector').isConfigurationHeld();},
    fence() {
      check(!read());
      const agents=ctx.get('agents'), agent=agents.tryHoldAgentAdmission();
      if (agent===undefined) return false;
      check(typeof agent==='symbol');
      const connector=ctx.get('imConnector').tryHoldConfiguration();
      if (connector===undefined) {
        check(agents.releaseAgentAdmission(agent)===true);
        read();
        return false;
      }
      holds={agent,connector,dispatch:ctx.get('im').holdDispatchForHandover()};
      read();
      return true;
    },
    async settle() {
      const current=read();
      check(current);
      const idle=await ctx.get('im').waitHeldDispatch(current.dispatch);
      check(read()===current);
      return idle===true && ctx.get('im').trySealHeldImWork(current.dispatch)===true;
    },
    open() {
      // Validate all three owners and IM composition before the first
      // release. No await or supervisor round trip between releases.
      const current=read();
      check(current);
      check(ctx.get('agents').releaseAgentAdmission(current.agent)===true &&
        ctx.get('imConnector').releaseConfiguration(current.connector)===true &&
        ctx.get('im').releaseHeldDispatch(current.dispatch)===true);
      holds=undefined;
      read();
      return true;
    },
  });
}
