import { runApplyCLI } from './controlBridgeApply';
try{runApplyCLI()}catch{console.error('Control bridge apply refused or unavailable.');process.exitCode=1}