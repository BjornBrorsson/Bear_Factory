/**
 * Pure, advisory-only quota recommendation. Input is normalized evidence, not proof.
 * No I/O, dispatch, lease mutation, credential reads, or provider integration.
 */
const LANES = Object.freeze({
  codex: ['5h', 'weekly'],
  claude: ['5h', 'weekly'],
  antigravity: ['5h', 'weekly'],
  'devin-pro-local': ['daily', 'weekly'],
  'devin-max-cloud': ['weekly'],
});
const HOUR = 3600000;
const PERIOD = Object.freeze({'5h':5*HOUR, daily:24*HOUR, weekly:7*24*HOUR});
const own = (o,k) => Object.hasOwn(o,k);
const plain = o => o !== null && typeof o === 'object' && Object.getPrototypeOf(o) === Object.prototype;
const exact = (o, keys) => plain(o) && Object.keys(o).length===keys.length && keys.every(k=>own(o,k));
// Strings only, canonical compact JSON. This rejects duplicate keys, accessors,
// non-JSON values, prototypes, whitespace tricks, and alternate numeric spellings.
function parseDto(text) {
  if(typeof text !== 'string' || text.length>65536) return null;
  try {const value=JSON.parse(text);return JSON.stringify(value)===text?value:null;}
  catch {return null;}
}
const periodList = a=>Array.isArray(a) && a.length<=3 && a.every(x=>typeof x==='string' && own(PERIOD,x)) && new Set(a).size===a.length;
const sameSet=(a,b)=>a.size===b.length && b.every(x=>a.has(x));
const token = v => typeof v === 'string' && /^[A-Za-z0-9._:-]{1,80}$/.test(v);
const percent = v => typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 100;
const fresh = (at, now, max) => Number.isSafeInteger(at) && at <= now && now-at <= max;
const modelKey = m => exact(m,['id','variant','effort']) && [m.id,m.variant,m.effort].every(token)
  ? [m.id,m.variant,m.effort].join('/') : null;
const reject = (lane,reason) => ({lane,reason});
const FREE_SWE = 'swe-2.1/standard/medium';

/**
 * @param {unknown} inputText canonical normalized evidence JSON, never raw provider output
 * @param {unknown} approvedText canonical independently configured allowlist JSON.
 * Both are untrusted transport values; provenance of the allowlist and evidence
 * must be established outside this function. A recommendation is not authorization.
 * @returns {object} recommendation (never permission to execute)
 */
export function recommendBudget(inputText, approvedText) {
  const input=parseDto(inputText), approved=parseDto(approvedText);
  const wait = (reason, assessments=[]) => ({kind:'paused',reason,assessments,advisoryOnly:true});
  if (!exact(input,['nowMs','workClass','priorAttempt','options','evidence']) || !Number.isSafeInteger(input.nowMs) || input.nowMs <= 0 ||
      !['routine','complex'].includes(input.workClass) ||
      !Array.isArray(input.options) || !Array.isArray(input.evidence) ||
      input.options.length > 5 || input.evidence.length > 5)
    return wait('invalid-input');
  // One decision about an existing ticket; unresolved or already applied work cannot be duplicated.
  if (!['none','not-started','drained-no-changes'].includes(input.priorAttempt))
    return wait('prior-attempt-unresolved');
  const now = input.nowMs;
  const opts = new Map(), rows = new Map(), accounts = new Set();
  if(!Array.isArray(approved)||approved.length>5)return wait('invalid-allowlist');
  const registry=new Map(), approvedAccounts=new Set();
  for(const a of approved) {
    if(!exact(a,['lane','accountRef','model','plan','surface','sourceId','providerPeriods','modelPeriods']) ||
       typeof a.lane!=='string'||!own(LANES,a.lane)||registry.has(a.lane)||
       !token(a.accountRef)||approvedAccounts.has(a.accountRef)||!modelKey(a.model)||
       !token(a.plan)||!token(a.sourceId)||!periodList(a.providerPeriods)||!periodList(a.modelPeriods)||
       LANES[a.lane].some(p=>!a.providerPeriods.includes(p))||
       a.surface!==(a.lane==='devin-max-cloud'?'cloud':'local')||
       (a.lane==='devin-pro-local'&&(a.plan!=='pro'||modelKey(a.model)!==FREE_SWE))||
       (a.lane==='devin-max-cloud'&&a.plan!=='max')) return wait('invalid-allowlist');
    registry.set(a.lane,a);approvedAccounts.add(a.accountRef);
  }
  for (const o of input.options) {
    if (!exact(o,['lane','accountRef','model','suitable']) || typeof o.lane !== 'string' || !own(LANES,o.lane) || opts.has(o.lane) ||
        !token(o.accountRef) || !modelKey(o.model) || typeof o.suitable !== 'boolean')
      return wait('ambiguous-options');
    if (accounts.has(o.accountRef)) return wait('ambiguous-account');
    accounts.add(o.accountRef); opts.set(o.lane,o);
  }
  for (const r of input.evidence) {
    if (!exact(r,['lane','accountRef','model','source','sourceId','status','observedAt','coverage','coverageVerified','coverageSourceId','windows','policy']) || typeof r.lane !== 'string' || !own(LANES,r.lane) || rows.has(r.lane)) return wait('ambiguous-evidence');
    rows.set(r.lane,r);
  }
  const eligible = [], assessments = [];
  for (const [lane,o] of opts) {
    const row = rows.get(lane), contract=registry.get(lane);
    const deny = reason => assessments.push(reject(lane,reason));
    if(!contract||contract.accountRef!==o.accountRef||modelKey(contract.model)!==modelKey(o.model)) {deny('model-account-not-approved');continue;}
    if (!o.suitable) {deny('model-unsuitable');continue;}
    if (!row || row.source !== 'official-live' || row.sourceId!==contract.sourceId || row.status !== 'live' ||
        row.accountRef !== o.accountRef || modelKey(row.model) !== modelKey(o.model) ||
        !fresh(row.observedAt,now,120000)) {deny('quota-evidence-unavailable');continue;}
    const p = row.policy;
    if (!exact(p,['model','accountRef','quotaObservedAt','checkedAt','expiresAt','noExtraMoney','paidFallbackDisabled','refillDisabled','included','plan','surface','pricing','sourceId']) ||
        p.sourceId!==contract.sourceId||p.plan!==contract.plan||p.surface!==contract.surface||p.accountRef !== o.accountRef || modelKey(p.model) !== modelKey(o.model) ||
        p.quotaObservedAt !== row.observedAt || (!fresh(p.checkedAt,now,60000) || p.checkedAt < row.observedAt) ||
        !Number.isSafeInteger(p.expiresAt) || p.expiresAt <= now ||
        p.expiresAt > p.checkedAt+60000 || p.noExtraMoney !== true ||
        p.paidFallbackDisabled !== true || p.refillDisabled !== true ||
        p.included !== true) {deny('spend-policy-unverified');continue;}
    const free = lane === 'devin-pro-local';
    if (free ? (modelKey(o.model) !== FREE_SWE || p.plan !== 'pro' || p.surface !== 'local' || p.pricing !== 'free')
             : (p.pricing !== 'included' || (lane === 'devin-max-cloud' &&
                    (p.plan !== 'max' || p.surface !== 'cloud')))) {deny('model-billing-unverified');continue;}
    // An authoritative adapter must attest complete applicable window coverage.
    if (!['provider-only','provider-and-model'].includes(row.coverage) ||
        row.coverageVerified !== true || row.coverageSourceId!==contract.sourceId ||
        row.coverage!==(contract.modelPeriods.length?'provider-and-model':'provider-only') || !Array.isArray(row.windows) ||
        row.windows.length === 0 || row.windows.length > 12) {deny('window-coverage-unverified');continue;}
    const seen = new Set(), providerPeriods = new Set();
    const modelPeriods=new Set();
    let invalid = false, low = false, headroom = Infinity;
    for (const w of row.windows) {
      if (!exact(w,['scope','period','modelKey','unit','total','used','available','reserved','estimated','resetAt']) || !['provider','model'].includes(w.scope) || !own(PERIOD,w.period) ||
          w.unit !== 'percent' || w.total !== 100 || !percent(w.used) ||
          !percent(w.available) || Math.abs(w.used+w.available-100) > 0.000001 ||
          !percent(w.reserved) || !percent(w.estimated) || w.estimated<=0 || w.estimated>10 ||
          !Number.isSafeInteger(w.resetAt) || w.resetAt <= now ||
          w.resetAt-now > PERIOD[w.period]+60000 ||
          (w.scope==='model' ? w.modelKey!==modelKey(o.model) : w.modelKey!==null)) {
        invalid=true; break;
      }
      const key = w.scope+'/'+w.period;
      if (seen.has(key)) {invalid=true;break;}
      seen.add(key);
      if (w.scope==='provider') providerPeriods.add(w.period);
      else modelPeriods.add(w.period);
      const limit=w.period==='weekly'
        ? Math.min(95,15+92*Math.max(0,1-(w.resetAt-now)/PERIOD.weekly))
        :90;
      const remaining=Math.max(0,Math.min(w.available,limit-w.used)-w.reserved);
      headroom=Math.min(headroom,remaining-w.estimated);
      if (w.estimated>remaining) low=true;
    }
    if (invalid || !sameSet(providerPeriods,contract.providerPeriods) || !sameSet(modelPeriods,contract.modelPeriods)) {deny('invalid-or-ambiguous-windows');continue;}
    if (low) {deny('insufficient-headroom');continue;}
    eligible.push({lane,model:o.model.id,variant:o.model.variant,effort:o.model.effort,free,headroom});
    assessments.push({lane,reason:'eligible'});
  }
  if (!eligible.length) return wait('no-eligible-provider',assessments);
  eligible.sort((a,b) => (input.workClass==='routine' ? Number(b.free)-Number(a.free):0) ||
    b.headroom-a.headroom || (a.lane<b.lane?-1:a.lane>b.lane?1:0));
  return {kind:'candidate',candidate:eligible[0],assessments,advisoryOnly:true};
}

