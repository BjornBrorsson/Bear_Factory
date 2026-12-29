import { loadConfig } from './config';
import { absoluteFile } from './safeInputs';
import { startRemoteRead } from './server';
async function main():Promise<void>{
  const args=process.argv.slice(2);
  if(args.length===1&&args[0]==='--help'){
    console.log('bear-factory-remote-read --config <protected-absolute-json> (default-off read-only REST + MCP, loopback)');return;
  }
  if(args.length!==2||args[0]!=='--config'||!absoluteFile(args[1]))throw Error('Explicit config required');
  const config=loadConfig(args[1]);if(!config){console.log('Remote read disabled');return;}
  const listener=await startRemoteRead(config);
  if(!listener)return;
  console.log('Factory remote read listening only on 127.0.0.1:'+listener.port);
  for(const signal of ['SIGINT','SIGTERM'] as const)process.once(signal,()=>{void listener.close().catch(()=>{process.exitCode=1;});});
}
void main().catch(()=>{console.error('Remote read startup refused');process.exitCode=1;});
