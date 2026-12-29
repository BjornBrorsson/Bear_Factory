import * as path from 'path';
import * as fs from 'fs';
import { DaemonClient } from '../daemon/daemonClient';
import { OrchestratorDaemon } from '../daemon/orchestratorDaemon';
import { planHeadlessBoards } from '../scheduler/headlessBoardPlan';
import { startFactoryDashboard } from '../dashboard/factoryDashboard';
import { syncPortfolio } from '../dashboard/portfolioSync';
import { processPublishQueue } from '../dashboard/ticketPublisher';
import {processDirectTicketActions} from '../dashboard/directTicketActions';
import {readDirectTicketLane,DirectTicketLaneConfig} from '../dashboard/directTicketLane';
import { processTicketReviewQueue, runFreeTicketReviewer } from '../review/ticketReviewWorker';
import { processAutoQueue } from '../dashboard/autoRouter';
import { processJobIntake } from '../dashboard/jobIntake';
import { processScopePlanQueue } from '../review/scopePlannerWorker';
import { applySingleFilePatch, processCodeCandidateQueue, runFreeCodeGenerator } from '../review/codeCandidateWorker';
import { processCodeDraftQueue } from '../review/codeDraftPublisher';
import { processCodeTestQueue } from '../review/codeCiVerifier';
import { processCodeMergeQueue } from '../review/codeAutoMerge';
import { processReviewEvidenceQueue } from '../review/reviewEvidenceWorker';
import { processReviewQuestions } from '../review/reviewQuestionPublisher';
import { runDevinPilot } from './devinPilot';

export interface CliResult {
  exitCode: number;
  output: string;
}

export async function runCli(args: string[], workspaceRoot: string = process.cwd()): Promise<CliResult> {
  const client = new DaemonClient(workspaceRoot);
  const command = args[0] || 'help';

  try {
    switch (command) {
      case 'status': {
        const isJson = args.includes('--json');
        const isRunning = await client.isDaemonRunning();
        if (!isRunning) {
          const out = isJson
            ? JSON.stringify({ running: false, workspaceRoot }, null, 2)
            : `Orchestrator daemon is not running in ${workspaceRoot}`;
          return { exitCode: 0, output: out };
        }

        const status = await client.getStatus();
        if (isJson) {
          return { exitCode: 0, output: JSON.stringify(status, null, 2) };
        }

        const lines = [
          `=== Kanban Orchestrator Status ===`,
          `Daemon PID:      ${status.pid}`,
          `Started At:      ${new Date(status.startedAt).toISOString()}`,
          `Queue Paused:    ${status.scheduler.paused ? 'YES' : 'NO'}`,
          `Active Global:   ${status.scheduler.activeGlobal} / ${status.scheduler.maxGlobal}`,
          `Profile:         ${status.profile.profile}`,
          `Consecutive Fails: ${status.profile.consecutiveFailures}`,
          `Total Spent:     €${status.profile.totalSpent.toFixed(2)}`,
          `Active Leases:   ${status.leases.length}`,
          `Interventions:   ${status.interventions.length}`
        ];
        return { exitCode: 0, output: lines.join('\n') };
      }

      case 'pause': {
        const res = await client.pause();
        return { exitCode: 0, output: `Orchestrator queue paused.` };
      }

      case 'resume': {
        const res = await client.resume();
        return { exitCode: 0, output: `Orchestrator queue resumed.` };
      }

      case 'pilot-devin': {
        let executable = 'devin', model: string | undefined;
        for (let i = 1; i < args.length; i++) {
          if (args[i] === '--executable') executable = args[++i];
          else if (args[i] === '--model') model = args[++i];
          else throw new Error('Unknown pilot option: ' + args[i]);
        }
        if (!model || !executable) throw new Error('Usage: pilot-devin --model <exact free ID> [--executable <path>]');
        const result = await runDevinPilot(workspaceRoot, executable, model);
        return { exitCode: result.status === 'verified' ? 0 : 1, output: JSON.stringify(result, null, 2) };
      }

      case 'sync-snapshot': {
        let config: string | undefined, output: string | undefined;
        for (let i = 1; i < args.length; i++) {
          if (args[i] === '--config') config = args[++i];
          else if (args[i] === '--output') output = args[++i];
          else throw new Error('Unknown sync option: ' + args[i]);
        }
        if (!config || !output || config.startsWith('--') || output.startsWith('--')) throw new Error('Usage: sync-snapshot --config <private file> --output <private file>');
        const data = JSON.parse(fs.readFileSync(path.resolve(workspaceRoot, config), 'utf8'));
        const count = await syncPortfolio(data, path.resolve(workspaceRoot, output));
        return { exitCode: 0, output: 'Synced ' + count + ' registered project boards (read-only).' };
      }

      case 'collect-review-evidence': {
        if(args.length!==3||args[1]!=='--config'||!args[2])throw new Error('Usage: collect-review-evidence --config <private file>');
        const config=JSON.parse(fs.readFileSync(path.resolve(workspaceRoot,args[2]),'utf8'));
        return {exitCode:0,output:'Processed '+await processReviewEvidenceQueue(config)+' private review evidence tickets'};
      }
      case 'publish-review-questions': {
        if(args.length!==3||args[1]!=='--config'||!args[2])throw new Error('Usage: publish-review-questions --config <private file>');
        const config=JSON.parse(fs.readFileSync(path.resolve(workspaceRoot,args[2]),'utf8'));
        return {exitCode:0,output:JSON.stringify(await processReviewQuestions(config))};
      }

      case 'merge-code-prs': {
        if(args.length!==3||args[1]!=='--config'||!args[2])throw new Error('Usage: merge-code-prs --config <private file>');
        const config=JSON.parse(fs.readFileSync(path.resolve(workspaceRoot,args[2]),'utf8'));
        return {exitCode:0,output:'Processed '+await processCodeMergeQueue(config)+' exact code merge candidates'};
      }

      case 'verify-code-tests': {
        if(args.length!==3||args[1]!=='--config'||!args[2])throw new Error('Usage: verify-code-tests --config <private file>');
        const config=JSON.parse(fs.readFileSync(path.resolve(workspaceRoot,args[2]),'utf8'));
        return {exitCode:0,output:'Processed '+await processCodeTestQueue(config)+' exact code CI verification receipts'};
      }

      case 'publish-code-drafts': {
        if(args.length!==3||args[1]!=='--config'||!args[2])throw new Error('Usage: publish-code-drafts --config <private file>');
        const config=JSON.parse(fs.readFileSync(path.resolve(workspaceRoot,args[2]),'utf8'));
        return {exitCode:0,output:'Processed '+await processCodeDraftQueue(config)+' exact reviewed code draft publications'};
      }

      case 'code-candidates': {
        if(args.length!==3||args[1]!=='--config'||!args[2])throw new Error('Usage: code-candidates --config <private file>');
        const config=JSON.parse(fs.readFileSync(path.resolve(workspaceRoot,args[2]),'utf8'));
        return {exitCode:0,output:'Processed '+await processCodeCandidateQueue(config,applySingleFilePatch)+' read-only code candidates'};
      }
      case 'pilot-code-candidate': {
        if(args.length!==3||args[1]!=='--config'||!args[2])throw new Error('Usage: pilot-code-candidate --config <private file>');
        const config=JSON.parse(fs.readFileSync(path.resolve(workspaceRoot,args[2]),'utf8'));
        const original='def add(a, b):\n    return a - b\n',filename='add.py';
        const generated=await runFreeCodeGenerator(config.runner,'Do not call tools. Synthetic fixture only. Return only a canonical unified diff with --- a/add.py and +++ b/add.py fixing add.py; no prose, metadata or fences. Source:\n'+original+'\nAcceptance: add(2, 3) == 5.');
        const patch=applySingleFilePatch(generated.diff,filename,original);
        if(patch.after!=='def add(a, b):\n    return a + b\n')return {exitCode:1,output:'Synthetic source did not match expected fix'};
        const reviewed=await runFreeTicketReviewer(config.runner,'Independent synthetic source review. No tools or tests. Verify only the exact proposed add.py patch against acceptance add(2, 3) == 5. Return JSON {"approved":true or false,"criteria":[{"criterion":"arithmetic implementation","passed":true or false}],"blockingFindings":[]}. '+JSON.stringify({before:original,after:patch.after,diff:patch.diff}));
        const ok=reviewed.sessionId!==generated.sessionId&&reviewed.startedAt>=generated.finishedAt&&reviewed.approved&&reviewed.criteria.every(c=>c.passed)&&!reviewed.blockingFindings.length;
        return {exitCode:ok?0:1,output:JSON.stringify({patchVerified:true,independentReview:ok,implementationSessionId:generated.sessionId,reviewSessionId:reviewed.sessionId,testsRun:false})};
      }

      case 'plan-scopes': {
        if(args.length!==3||args[1]!=='--config'||!args[2])throw new Error('Usage: plan-scopes --config <private file>');
        const config=JSON.parse(fs.readFileSync(path.resolve(workspaceRoot,args[2]),'utf8'));
        return {exitCode:0,output:JSON.stringify(await processScopePlanQueue(config))};
      }

      case 'intake-jobs': {
        if(args.length!==3||args[1]!=='--config'||!args[2])throw new Error('Usage: intake-jobs --config <private file>');
        const config=JSON.parse(fs.readFileSync(path.resolve(workspaceRoot,args[2]),'utf8'));
        return {exitCode:0,output:JSON.stringify(processJobIntake(config))};
      }
      case 'route-auto': {
        if(args.length!==3||args[1]!=='--config'||!args[2])throw new Error('Usage: route-auto --config <private file>');
        const config=JSON.parse(fs.readFileSync(path.resolve(workspaceRoot,args[2]),'utf8'));
        return {exitCode:0,output:JSON.stringify(processAutoQueue(config))};
      }
      case 'pilot-ticket-review': {
        if(args.length!==3||args[1]!=='--config'||!args[2])throw new Error('Usage: pilot-ticket-review --config <private file>');
        const config=JSON.parse(fs.readFileSync(path.resolve(workspaceRoot,args[2]),'utf8'));
        const prompt='Synthetic ticket-only review test; do not use tools, edit files or contact services. A new task has title Example and one acceptance criterion Verify result. The owner requested this exact title and criterion. There is only one new Markdown file. Return JSON object {"approved":true or false,"criteria":[{"criterion":"Title and criterion match","passed":true or false}],"blockingFindings":[]} with an honest verdict.';
        const review=await runFreeTicketReviewer(config.runner,prompt);
        return {exitCode:review.approved&&review.criteria.every(c=>c.passed)&&!review.blockingFindings.length?0:1,output:JSON.stringify({sessionId:review.sessionId,approved:review.approved,criteria:review.criteria,blockingFindings:review.blockingFindings})};
      }
      case 'review-ticket-prs': {
        if(args.length!==3||args[1]!=='--config'||!args[2])throw new Error('Usage: review-ticket-prs --config <private file>');
        const config=JSON.parse(fs.readFileSync(path.resolve(workspaceRoot,args[2]),'utf8'));
        return {exitCode:0,output:'Processed '+await processTicketReviewQueue(config)+' exact ticket publication reviews'};
      }
      case 'publish-tickets': {
        if(args.length!==3||args[1]!=='--config'||!args[2])throw new Error('Usage: publish-tickets --config <private file>');
        const config=JSON.parse(fs.readFileSync(path.resolve(workspaceRoot,args[2]),'utf8'));
        return {exitCode:0,output:'Processed '+await processPublishQueue(config)+' explicitly queued ticket publications'};
      }
      case 'commit-ticket-actions': {
        if(args.length!==3||args[1]!=='--config'||!args[2])throw new Error('Usage: commit-ticket-actions --config <private file>');
        const config=JSON.parse(fs.readFileSync(path.resolve(workspaceRoot,args[2]),'utf8'));
        return {exitCode:0,output:JSON.stringify(await processDirectTicketActions(config))};
      }
      case 'dashboard': {
        const boards: string[] = [];
        let port = 8765;
        let snapshotFile: string | undefined;
        let capacityFile: string | undefined;
        let sessionObservationFile: string | undefined;
        let sessionObservationPublisherUid: number | undefined;
        let jobDirectory: string | undefined;
        let codeResults: string | undefined;
        let codePublications: string | undefined;
        let codeTests: string | undefined;
        let scopePlans: string | undefined;
        let publishQueue: string | undefined;
        let publishResults: string | undefined;
        let directTicketLane:DirectTicketLaneConfig|undefined;
        let controlFile: string | undefined;
        let reviewEvidenceFile: string | undefined;
        let machineControlFile: string | undefined;
        let noLocalBoards = false;
        for (let i = 1; i < args.length; i++) {
          if (args[i] === '--board') {
            const board = args[++i];
            if (!board || board.startsWith('--')) throw new Error('Missing path after --board');
            boards.push(board);
          } else if (args[i] === '--snapshot') {
            snapshotFile = args[++i];
            if (!snapshotFile || snapshotFile.startsWith('--')) throw new Error('Missing private snapshot path');
            snapshotFile = path.resolve(workspaceRoot, snapshotFile);
          } else if(args[i]==='--direct-ticket-lane'){
            const value=args[++i];if(!value||value.startsWith('--'))throw new Error('Missing private direct ticket lane config');directTicketLane=readDirectTicketLane(path.resolve(workspaceRoot,value));
          } else if (args[i] === '--publish-queue' || args[i] === '--publish-results') {
            const flag=args[i], value=args[++i];
            if(!value||value.startsWith('--'))throw new Error('Missing publication directory');
            if(flag==='--publish-queue')publishQueue=path.resolve(workspaceRoot,value);else publishResults=path.resolve(workspaceRoot,value);
          } else if (args[i] === '--jobs' || args[i] === '--code-results' || args[i] === '--code-publications' || args[i] === '--code-tests' || args[i] === '--scope-plans') {
            const flag=args[i],value=args[++i];
            if(!value||value.startsWith('--'))throw new Error('Missing execution metadata directory');
            if(flag==='--jobs')jobDirectory=path.resolve(workspaceRoot,value);else if(flag==='--code-results')codeResults=path.resolve(workspaceRoot,value);else if(flag==='--code-publications')codePublications=path.resolve(workspaceRoot,value);else if(flag==='--code-tests')codeTests=path.resolve(workspaceRoot,value);else scopePlans=path.resolve(workspaceRoot,value);
          } else if (args[i] === '--review-evidence') {
            const value=args[++i];if(!value||value.startsWith('--')) throw new Error('Missing private review evidence config');reviewEvidenceFile=path.resolve(workspaceRoot,value);
          } else if (args[i] === '--session-observations') {
            const value=args[++i];
            if(!value||value.startsWith('--')||!path.isAbsolute(value))throw new Error('Session observation snapshot path must be absolute');
            sessionObservationFile=path.resolve(value);
          } else if (args[i] === '--session-observation-uid') {
            const value=args[++i];
            if(!value||!/^\d+$/.test(value)||!Number.isInteger(Number(value))||Number(value)>=0xffffffff)throw new Error('Invalid session observation publisher UID');
            sessionObservationPublisherUid=Number(value);
          } else if (args[i] === '--capacity-snapshot') {
            capacityFile = args[++i];
            if (!capacityFile || capacityFile.startsWith('--')) throw new Error('Missing private capacity snapshot path');
            capacityFile = path.resolve(workspaceRoot,capacityFile);
          } else if (args[i] === '--machine-control-config') {
            machineControlFile = args[++i];
            if (!machineControlFile || machineControlFile.startsWith('--')) throw new Error('Missing private machine control config path');
            machineControlFile = path.resolve(workspaceRoot,machineControlFile);
          } else if (args[i] === '--control-config') {
            controlFile = args[++i];
            if (!controlFile || controlFile.startsWith('--')) throw new Error('Missing private control config path');
            controlFile = path.resolve(workspaceRoot,controlFile);
          } else if (args[i] === '--no-local-boards') {
            noLocalBoards = true;
          } else if (args[i] === '--port') {
            port = Number(args[++i]);
            if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('Invalid dashboard port');
          } else throw new Error('Unknown dashboard option: ' + args[i]);
        }
        if(!!sessionObservationFile!==(sessionObservationPublisherUid!==undefined))throw new Error('--session-observations requires --session-observation-uid and vice versa');
        if(codeResults&&(!jobDirectory||codeResults===jobDirectory))throw new Error('--code-results requires a separate --jobs directory');
        if(codePublications&&(!jobDirectory||!codeResults||codePublications===jobDirectory||codePublications===codeResults))throw new Error('--code-publications requires distinct --jobs and --code-results directories');
        if(codeTests&&(!jobDirectory||!codeResults||!codePublications||new Set([jobDirectory,codeResults,codePublications,codeTests]).size!==4))throw new Error('--code-tests requires distinct --jobs, --code-results and --code-publications directories');
        if(scopePlans&&[jobDirectory,codeResults,codePublications,codeTests,publishQueue,publishResults].includes(scopePlans))throw new Error('--scope-plans requires a separate directory');
        const server = await startFactoryDashboard({ workspaceRoot, boardPaths: noLocalBoards ? [] : boards.length ? boards : undefined, snapshotFile, capacityFile, sessionObservationFile, sessionObservationPublisherUid, jobDirectory, codeResults, codePublications, codeTests, scopePlans, controlFile, reviewEvidenceFile, machineControlFile, publishQueue, publishResults, directTicketLane,port });
        return { exitCode: 0, output: 'Factory dashboard listening locally on http://127.0.0.1:' + server.port };
      }

      case 'plan': {
        const boards: string[] = [];
        for (let i = 1; i < args.length; i++) {
          if (args[i] === '--board') {
            const board = args[++i];
            if (!board || board.startsWith('--')) throw new Error('Missing path after --board');
            boards.push(board);
          } else if (args[i] !== '--json') throw new Error('Unknown plan option: ' + args[i]);
        }
        const plan = planHeadlessBoards(workspaceRoot, boards.length ? boards : undefined);
        const result = { mode: 'plan-only', dispatched: 0, boards: plan };
        const output = args.includes('--json') ? JSON.stringify(result, null, 2) : [
          'Read-only Factory plan (no dispatch)',
          ...plan.flatMap(board => [board.board + ': ' + board.ready.length + ' ready, ' + board.blocked.length + ' blocked',
            ...board.ready.map(ticket => '  READY ' + ticket.id + ' ' + ticket.title),
            ...board.blocked.map(ticket => '  BLOCKED ' + ticket.id + ' ' + ticket.reason)])
        ].join('\n');
        return { exitCode: 0, output };
      }

      case 'run': {
        const boardIndex = args.indexOf('--board');
        const boardId = boardIndex !== -1 && args[boardIndex + 1] ? args[boardIndex + 1] : undefined;
        const res = await client.run({ boardId });
        return { exitCode: 0, output: `Run completed: Dispatched ${res.dispatched} task(s). Status: ${res.status || 'ok'}` };
      }

      case 'cancel': {
        const ticketId = args[1];
        const attemptId = args[2] || 'active';
        if (!ticketId) {
          return { exitCode: 1, output: 'Usage: kanban-orch cancel <ticketId> [attemptId]' };
        }
        const res = await client.cancel(ticketId, attemptId);
        return { exitCode: 0, output: `Cancelled attempt for ticket ${ticketId}: ${JSON.stringify(res)}` };
      }

      case 'review': {
        const ticketId = args[1];
        if (!ticketId) {
          return { exitCode: 1, output: 'Usage: kanban-orch review <ticketId>' };
        }
        const review = await client.getReview(ticketId);
        const lines = [
          `=== Review for Ticket: ${review.ticketId} ===`,
          `Status: ${review.status}`,
          `--- Patch Unified ---`,
          review.diff || '(No patch generated)'
        ];
        return { exitCode: 0, output: lines.join('\n') };
      }

      case 'stop': {
        const res = await client.stop();
        return { exitCode: 0, output: `Daemon stopping: ${res.message || 'ok'}` };
      }

      case 'start': {
        const portIndex = args.indexOf('--port');
        const desiredPort = portIndex !== -1 && args[portIndex + 1] ? parseInt(args[portIndex + 1], 10) : 0;
        const daemon = new OrchestratorDaemon({ workspaceRoot });
        const info = await daemon.start(desiredPort);
        return { exitCode: 0, output: `Daemon started on port ${info.port} (PID: ${info.pid})` };
      }

      case 'help':
      default: {
        const helpText = [
          `Usage: kanban-orch <command> [options]`,
          ``,
          `Commands:`,
          `  status [--json]          Display daemon status, queue state, and active leases`,
          `  pilot-devin --model <id> [--executable <path>]  Supervised synthetic test, verified Free model only`,
          `  sync-snapshot --config <file> --output <file>  Sync approved GitHub board metadata (read-only)`,
          `  dashboard [--port <port>] [--session-observations <absolute-file> --session-observation-uid <uid>] [--board <path>] [--snapshot <file>] [--jobs <directory>] [--code-results <directory>] [--code-publications <directory>] [--code-tests <directory>] [--scope-plans <directory>] [--no-local-boards]  Start read-only local web dashboard`,
          `  plan-scopes --config <file>  Read-only independent scope suggestions (no assignment or execution)`,
          `  plan [--board <path>] [--json]  Read ready/blocked tickets (repeat --board; no dispatch)`,
          `  run [--board <path>]     Trigger scheduler loop for ready tasks`,
          `  pause                    Pause queue dispatch`,
          `  resume                   Resume queue dispatch`,
          `  cancel <ticket> [att]    Cancel active attempt`,
          `  review <ticketId>        Display verification evidence and patch diff`,
          `  start [--port <port>]    Start daemon process`,
          `  stop                     Stop running daemon`
        ].join('\n');
        return { exitCode: 0, output: helpText };
      }
    }
  } catch (err: any) {
    return { exitCode: 1, output: `Error: ${err.message}` };
  }
}

// Direct execution entrypoint
const isDirectCliInvocation = typeof process !== 'undefined' && Boolean(process.argv[1]) && (
  path.basename(process.argv[1]) === 'cli.js' ||
  path.basename(process.argv[1]) === 'orchestratorCli.js' ||
  path.basename(process.argv[1]) === 'kanban-orch'
);

if (isDirectCliInvocation) {
  const args = process.argv.slice(2);
  runCli(args).then(result => {
    console.log(result.output);
    process.exitCode = result.exitCode; // Keep a started daemon alive until graceful shutdown.
  });
}
