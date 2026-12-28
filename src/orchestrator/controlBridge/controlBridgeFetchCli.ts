import { runFetchCLI } from './controlBridgeFetch';
runFetchCLI().catch(()=>{console.error('Control bridge fetch refused or unavailable.');process.exitCode=1});