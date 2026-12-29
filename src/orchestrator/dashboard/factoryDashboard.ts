import * as http from 'http';
import * as path from 'path';
import { DaemonClient } from '../daemon/daemonClient';
import { planHeadlessBoards, BoardPlan } from '../scheduler/headlessBoardPlan';
import { dashboardHtml, dashboardCss, dashboardJs } from './dashboardAssets';
import { readPortfolioSnapshot, PortfolioSnapshotBoard } from './portfolioSnapshot';
import { readProviderCapacity, ProviderCapacity, readProviderSessions, ProviderSession } from './providerCapacity';
import { ManualCapacityStore } from './manualCapacity';
import { TicketPublishQueue } from './ticketPublisher';
import { readTicketDetail } from './ticketDetails';
import { TicketActionStore, assignableAgents } from './ticketActions';
import {DirectTicketLaneConfig,directLaneMatches,assertSeparateDirectLane} from './directTicketLane';
import { readTicketTriage, TicketTriage } from './ticketTriage';
import { readExecutionJobs } from './jobVisibility';
import { readReviewEvidenceConfig, readReviewEvidence, readReviewAttachment, requestReviewQuestion } from './reviewEvidenceStore';
import { readScopePlans } from './scopePlanVisibility';
import { readSessionObservations } from './sessionObservations';
import {createSessionMessageHttp,isSessionMessagePath,SessionMessageHttpConfig} from './sessionMessageHttp';
import { FactoryAccessVerifier, FactoryDraftStore, readControlConfig, readMachineControlConfig, readControlJson, KeyFetcher } from './factoryControl';

export interface FactoryDashboardOptions {
  workspaceRoot: string;
  boardPaths?: string[];
  snapshotFile?: string;
  capacityFile?: string;
  sessionObservationFile?: string;
  sessionObservationPublisherUid?: number;
  /** Deliberately unavailable to CLI; requires audited private integration. */
  sessionMessageIntake?:SessionMessageHttpConfig;
  jobDirectory?: string;
  codeResults?: string;
  codePublications?: string;
  codeTests?: string;
  scopePlans?: string;
  publishQueue?: string;
  publishResults?: string;
  directTicketLane?: DirectTicketLaneConfig;
  controlFile?: string;
  reviewEvidenceFile?: string;
  machineControlFile?: string;
  /** Optional test-only key source; CLI cannot configure it. */
  keyFetcher?: KeyFetcher;
  port?: number;
}

/** Read-only, loopback-only browser surface. Access remotely via an authenticated tunnel. */
export async function startFactoryDashboard(options: FactoryDashboardOptions): Promise<{ port: number; close: () => Promise<void> }> {
  const client = new DaemonClient(options.workspaceRoot);
  const machine=!!options.machineControlFile;
  const control = options.machineControlFile?readMachineControlConfig(options.machineControlFile):options.controlFile ? readControlConfig(options.controlFile) : undefined;
  assertSeparateDirectLane(options.directTicketLane,[control?.inboxRoot,options.publishQueue,options.publishResults,options.jobDirectory,options.codeResults,options.codePublications,options.codeTests,options.scopePlans]);
  const verifier = control ? new FactoryAccessVerifier(control,options.keyFetcher) : undefined;
  const reviewEvidence=!machine&&options.reviewEvidenceFile?readReviewEvidenceConfig(options.reviewEvidenceFile):undefined;
  const messageHttp=createSessionMessageHttp({config:options.sessionMessageIntake,machine,control,verifier,
    observationFile:options.sessionObservationFile,observationUid:options.sessionObservationPublisherUid,
    protectedRoots:[options.workspaceRoot,options.controlFile,options.machineControlFile,options.reviewEvidenceFile,control?.inboxRoot,options.publishQueue,options.publishResults,options.jobDirectory,options.codeResults,
      options.codePublications,options.codeTests,options.scopePlans,options.directTicketLane?.queue,options.directTicketLane?.results,
      options.snapshotFile?path.dirname(options.snapshotFile):undefined,options.capacityFile?path.dirname(options.capacityFile):undefined,
      reviewEvidence?.evidenceRoot,reviewEvidence?.questionsDirectory,reviewEvidence?.resultsDirectory,reviewEvidence?.discussionDirectory,...(options.boardPaths||[])]});
  const drafts = control ? new FactoryDraftStore(control.inboxRoot) : undefined;
  const manualCapacity = control ? new ManualCapacityStore(control.inboxRoot) : undefined;
  const publisher=control&&options.publishQueue&&options.publishResults?new TicketPublishQueue(options.publishQueue,options.publishResults):undefined;
  const actions=control?new TicketActionStore(control.inboxRoot,publisher,options.directTicketLane):undefined;
  const canWrite = (board: PortfolioSnapshotBoard | undefined): boolean => board?.mode === 'tickets' && board.writeEnabled === true;
  const ticketBoard = (key: string) => options.snapshotFile ? readPortfolioSnapshot(options.snapshotFile).find(b=>b.tickets?.some(t=>t.detailKey===key)) : undefined;
  const server = http.createServer(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'");
    // Prevent DNS rebinding and cross-origin browser reads with an explicit local Host check.
    if (!/^(127\.0\.0\.1|localhost)(:\d+)?$/i.test(req.headers.host || '') ||
        (req.headers['sec-fetch-site'] === 'cross-site' && (req.url || '').startsWith('/api/'))) {
      res.writeHead(403); res.end('Forbidden'); return;
    }
    const pathname = (req.url || '/').split('?')[0];
    const send = (body: string, type: string, code = 200) => { res.writeHead(code, { 'Content-Type': type + '; charset=utf-8' }); res.end(body); };
    if(isSessionMessagePath(req.url||'')){
      if(!messageHttp)return send('Session messaging not configured','text/plain',404);
      await messageHttp(req,send);return;
    }
    if(machine){
      if(!pathname.startsWith('/api/'))return send('Machine API only','text/plain',404);
      if(req.headers.origin!==undefined)return send('Browser origin refused','text/plain',403);
      if(!verifier||!await verifier.authorized(req.headers['cf-access-jwt-assertion']))return send('Service authentication required','text/plain',401);
    }
    if(/^\/api\/actions\/[a-f0-9-]{36}\/route$/i.test(pathname)){
      if(!machine||!verifier||!actions||!options.snapshotFile)return send('Machine-only route','text/plain',404);
      if(!await verifier.authorized(req.headers['cf-access-jwt-assertion']))return send('Authentication required','text/plain',401);
      if(req.method!=='POST'||!String(req.headers['content-type']||'').startsWith('application/json'))return send('Method or content type refused','text/plain',405);
      try{const id=pathname.split('/')[3];const item=actions.list().find(a=>a.id===id);if(!item)return send('Auto request not found','text/plain',404);
      const board=readPortfolioSnapshot(options.snapshotFile).find(b=>b.repository===item.repository);const ticket=board?.tickets?.find(t=>board.ticketRoot+'/'+t.ticketPath===item.ticketPath);
      if(!canWrite(board))return send('Project is read-only or repository-only','text/plain',403);
      if(!ticket?.detailKey||['completed','done'].includes(ticket.column.toLowerCase()))return send('Ticket unavailable or completed','text/plain',409);
      const detail=readTicketDetail(options.snapshotFile,ticket.detailKey).detail;return send(JSON.stringify(actions.resolveAuto(id,detail,ticket.title,await readControlJson(req))),'application/json',202);}
      catch{return send('Invalid routing decision, request or stale ticket','text/plain',400);}
    }
    if(pathname==='/api/session-observations'){
      if(machine||!verifier||!control||!options.sessionObservationFile)return send('Session observations not configured','text/plain',404);
      if(!await verifier.authorized(req.headers['cf-access-jwt-assertion']))return send('Authentication required','text/plain',401);
      if(req.method!=='GET')return send('Method not allowed','text/plain',405);
      const observations=readSessionObservations(options.sessionObservationFile,options.sessionObservationPublisherUid);
      // Actual private intake creation AND separately reviewed UI activation
      // AND owner-subject proof, never the ordinary read-only control flag.
      const ownerComposerEnabled=!!messageHttp&&options.sessionMessageIntake?.ownerComposerEnabled===true&&
        !!await verifier.verifiedMessageOwner(req.headers['cf-access-jwt-assertion']);
      return send(JSON.stringify({...observations,messageIntakeEnabled:ownerComposerEnabled}),'application/json');
    }
    if(pathname==='/api/actions'){
      if(!verifier||!actions||!await verifier.authorized(req.headers['cf-access-jwt-assertion']))return send('Authentication required','text/plain',401);
      if(req.method!=='GET')return send('Method not allowed','text/plain',405);
      try{return send(JSON.stringify({actions:actions.all()}),'application/json')}catch{return send('Actions unavailable','text/plain',500)}
    }
    if(/^\/api\/tickets\/[a-f0-9]{64}\/(?:review-evidence|review-question|review-attachments\/[a-f0-9]{64})$/.test(pathname)){
      if(machine||!options.snapshotFile||!verifier||!control||!reviewEvidence)return send('Review evidence not configured','text/plain',404);
      if(!await verifier.authorized(req.headers['cf-access-jwt-assertion']))return send('Authentication required','text/plain',401);
      const key=pathname.split('/')[3];
      try{
        const data=readTicketDetail(options.snapshotFile,key),board=ticketBoard(key);
        if(board?.mode!=='tickets'||board.repoStatus?.private!==true)return send('Private ticket required','text/plain',403);
        if(pathname.endsWith('/review-question')){
          if(req.method!=='POST')return send('Method not allowed','text/plain',405);
          if(req.headers.origin!==control.origin||!String(req.headers['content-type']||'').startsWith('application/json'))return send('Origin or content type refused','text/plain',403);
          return send(JSON.stringify(requestReviewQuestion(reviewEvidence,data.detail,data.ticket,data.board,canWrite(board),await readControlJson(req))),'application/json',202);
        }
        if(req.method!=='GET')return send('Method not allowed','text/plain',405);
        if(pathname.endsWith('/review-evidence'))return send(JSON.stringify(readReviewEvidence(reviewEvidence,data.detail,data.ticket,canWrite(board))),'application/json');
        const id=pathname.split('/')[5],attachment=readReviewAttachment(reviewEvidence,data.detail,id);
        if(!attachment)return send('Review attachment not found','text/plain',404);
        res.writeHead(200,{'Content-Type':attachment.mimeType,'Content-Length':attachment.bytes.length,'Content-Disposition':'inline'});
        res.end(attachment.bytes);return;
      }catch{return send('Review evidence unavailable or ticket changed; refresh','text/plain',400);}
    }

    if (/^\/api\/tickets\/[a-f0-9]{64}\/(?:comment|assign)$/.test(pathname)){
      if(!options.snapshotFile||!verifier||!control||!actions)return send('Ticket control not configured','text/plain',404);
      if(!await verifier.authorized(req.headers['cf-access-jwt-assertion']))return send('Authentication required','text/plain',401);
      if(req.method!=='POST')return send('Method not allowed','text/plain',405);
      if((!machine&&req.headers.origin!==control.origin)||!String(req.headers['content-type']||'').startsWith('application/json'))return send('Origin or content type refused','text/plain',403);
      try{const key=pathname.split('/')[3];const data=readTicketDetail(options.snapshotFile,key);if(!canWrite(ticketBoard(key)))return send('Project is read-only or repository-only','text/plain',403);const kind=pathname.endsWith('/comment')?'comment':'assign';if(kind==='assign'&&['completed','done'].includes(data.ticket.column.toLowerCase()))return send('Completed ticket must be reopened first','text/plain',409);return send(JSON.stringify(actions.request(kind,data.board,data.ticket.title,data.detail,await readControlJson(req))),'application/json',202);}
      catch{return send('Invalid ticket action or stale ticket; refresh','text/plain',400);}
    }
    if (/^\/api\/tickets\/[a-f0-9]{64}$/.test(pathname)) {
      if(!options.snapshotFile||!verifier)return send('Ticket detail not configured','text/plain',404);
      if(!await verifier.authorized(req.headers['cf-access-jwt-assertion']))return send('Authentication required','text/plain',401);
      if(req.method!=='GET')return send('Method not allowed','text/plain',405);
      try{const key=pathname.split('/')[3];const data=readTicketDetail(options.snapshotFile,key);const board=ticketBoard(key);const writeEnabled=canWrite(board);const directEnabled=writeEnabled&&board?.repoStatus?.private===true&&directLaneMatches(options.directTicketLane,{project:data.board,repository:data.detail.repository});return send(JSON.stringify({...data,actions:actions?.forTicket(data.detail.repository,data.detail.ticketPath)||[],assignableAgents:writeEnabled?assignableAgents:[],writeEnabled,directEnabled,publishEnabled:(!!publisher||directEnabled)&&writeEnabled}),'application/json');}
      catch{return send('Ticket detail no longer available; refresh','text/plain',404);}
    }
    if (pathname === '/api/capacity/manual') {
      if (!control || !verifier || !manualCapacity || !options.capacityFile) return send('Control not configured','text/plain',404);
      if (!await verifier.authorized(req.headers['cf-access-jwt-assertion'])) return send('Authentication required','text/plain',401);
      if (req.method !== 'POST') return send('Method not allowed','text/plain',405);
      if ((!machine&&req.headers.origin !== control.origin) || !String(req.headers['content-type']||'').startsWith('application/json')) return send('Origin or content type refused','text/plain',403);
      try { return send(JSON.stringify(manualCapacity.save(await readControlJson(req),readProviderCapacity(options.capacityFile))),'application/json',201); }
      catch { return send('Invalid quota entry or snapshot unavailable','text/plain',400); }
    }
    if (pathname === '/api/drafts' || /^\/api\/drafts\/[a-f0-9-]+\/(?:archive|publish)$/i.test(pathname)) {
      if (!control || !verifier || !drafts) return send('Control not configured','text/plain',404);
      if (!await verifier.authorized(req.headers['cf-access-jwt-assertion'])) return send('Authentication required','text/plain',401);
      if (req.method === 'GET' && pathname === '/api/drafts') {
        try { return send(JSON.stringify({ drafts:drafts.list().map(d=>({...d,publication:publisher?.status(d.id)})), publishEnabled:!!publisher }),'application/json'); }
        catch { return send('Draft store unavailable','text/plain',500); }
      }
      if (req.method !== 'POST') return send('Method not allowed','text/plain',405);
      if ((!machine&&req.headers.origin !== control.origin) || !String(req.headers['content-type']||'').startsWith('application/json')) return send('Origin or content type refused','text/plain',403);
      try {
        const body = await readControlJson(req);
        if (pathname === '/api/drafts') {
          const remoteBoards = options.snapshotFile ? readPortfolioSnapshot(options.snapshotFile) : [];
          const projects = [...planHeadlessBoards(options.workspaceRoot,options.boardPaths).filter(b=>!remoteBoards.some(remote=>remote.board===b.board)).map(b=>b.board), ...remoteBoards.filter(canWrite).map(b=>b.board)];
          return send(JSON.stringify(drafts.create(body,projects)),'application/json',201);
        }
        const id=pathname.split('/')[3];
        if(pathname.endsWith('/publish')){
          if(!publisher||!options.snapshotFile)return send('Publisher not configured','text/plain',404);
          const draft=drafts.list().find(d=>d.id===id);
          const board=draft&&readPortfolioSnapshot(options.snapshotFile).find(b=>b.board===draft.project);
          if(!draft||!board?.repository)return send('Draft or project not registered','text/plain',400);
          if(!canWrite(board))return send('Project is read-only or repository-only','text/plain',403);
          return send(JSON.stringify(publisher.enqueue(draft,board.repository)),'application/json',202);
        }
        if(publisher?.status(id))return send('Publication already queued; archive unavailable','text/plain',409);
        return send(JSON.stringify(drafts.archive(id)),'application/json');
      } catch { return send('Invalid draft request or unavailable store','text/plain',400); }
    }
    if (req.method !== 'GET') { res.writeHead(405, { Allow: 'GET' }); res.end('Read-only route'); return; }
    if (pathname === '/') return send(dashboardHtml, 'text/html');
    if (pathname === '/styles.css') return send(dashboardCss, 'text/css');
    if (pathname === '/app.js') return send(dashboardJs, 'application/javascript');
    if (pathname !== '/api/overview') return send('Not found', 'text/plain', 404);
    let daemon: any = { running: false };
    let boards: BoardPlan[] = [];
    const warnings: string[] = [];
    try {
      const current = await client.getStatus();
      // Project only operational fields; never return local control tokens, raw leases or stderr.
      daemon = {
        running: current.running === true,
        startedAt: current.startedAt,
        profile: { profile: current.profile?.profile },
        scheduler: { activeGlobal: current.scheduler?.activeGlobal, maxGlobal: current.scheduler?.maxGlobal, paused: current.scheduler?.paused },
        budget: { currency: current.budget?.currency, totalCeiling: current.budget?.totalCeiling, totalSpentReported: current.budget?.totalSpentReported, totalSpentEstimated: current.budget?.totalSpentEstimated, totalReserved: current.budget?.totalReserved },
        interventionsCount: Array.isArray(current.interventions) ? current.interventions.length : 0
      };
    } catch { warnings.push('Daemon is offline or unavailable. Read-only board planning remains available.'); }
    try { boards = planHeadlessBoards(options.workspaceRoot, options.boardPaths); }
    catch { warnings.push('One or more board paths could not be read. Check the configured board paths.'); }
    if (options.snapshotFile) {
      try { boards.push(...readPortfolioSnapshot(options.snapshotFile)); }
      catch { warnings.push('The private portfolio snapshot is unavailable or invalid.'); }
    }
    let capacity: ProviderCapacity[] = [];
    let sessions: ProviderSession[] = [];
    let triage:TicketTriage[]=[];
    if(options.snapshotFile){try{triage=readTicketTriage(options.snapshotFile)}catch{warnings.push('Ticket triage snapshot unavailable.')}}
    if (options.capacityFile) { try { capacity = readProviderCapacity(options.capacityFile); if (manualCapacity) capacity = manualCapacity.merge(capacity); sessions = readProviderSessions(options.capacityFile); } catch { warnings.push('Provider capacity snapshot unavailable.'); } }
    let jobActions:ReturnType<TicketActionStore['all']>=[];
    if(options.jobDirectory&&actions){try{jobActions=actions.all()}catch{/* Execution state stays readable without action labels. */}}
    const executionJobs=readExecutionJobs(options.jobDirectory,options.codeResults,boards,jobActions,options.codePublications,options.codeTests);
    if(executionJobs.configured&&!executionJobs.available)warnings.push('Execution job intake metadata unavailable.');
    if(executionJobs.runnerResultsConfigured&&!executionJobs.runnerResultsAvailable)warnings.push('Runner result metadata unavailable.');
    if(executionJobs.publicationReceiptsConfigured&&!executionJobs.publicationReceiptsAvailable)warnings.push('Draft publication receipt metadata unavailable.');
    if(executionJobs.testReceiptsConfigured&&!executionJobs.testReceiptsAvailable)warnings.push('CI test receipt metadata unavailable.');
    if(executionJobs.partial||executionJobs.invalidRecords)warnings.push('Execution job metadata is partial; unsafe or invalid records were omitted.');
    const scopePlans=readScopePlans(options.scopePlans,boards,[options.jobDirectory,options.codeResults,options.codePublications,options.codeTests,options.publishQueue,options.publishResults].filter((d):d is string=>!!d));
    if(scopePlans.configured&&!scopePlans.available)warnings.push('Scope suggestion metadata unavailable.');
    if(scopePlans.partial||scopePlans.invalidRecords)warnings.push('Scope suggestion metadata is partial; unsafe or invalid records were omitted.');
    send(JSON.stringify({ capacity, sessions, sessionObservationsConfigured: !machine && !!verifier && !!options.sessionObservationFile, triage, executionJobs, scopePlans, generatedAt: Date.now(), mode: control ? 'supervised-drafts' : 'read-only', controlEnabled: !!control, daemon, boards, warning: warnings.join(' ') || undefined }), 'application/json');
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port ?? 8765, '127.0.0.1', resolve);
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Dashboard listener unavailable');
  const close = () => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  const stop = () => { close().catch(() => {}); };
  process.once('SIGINT', stop); process.once('SIGTERM', stop);
  server.once('close', () => { process.removeListener('SIGINT', stop); process.removeListener('SIGTERM', stop); });
  return { port: address.port, close };
}
