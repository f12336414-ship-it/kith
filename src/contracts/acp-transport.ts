import type {AgentSessionOptions} from './ports.js';

/** An ACP protocol connection; transport controls process placement and termination. */
export interface AcpProcessTransport {
  writable:WritableStream<Uint8Array>;
  readable:ReadableStream<Uint8Array>;
  exited:Promise<Error>;
  cwd:string;
  mcpServers:AgentSessionOptions['mcpServers'];
  authMethod:string;requiredMode?:string;
  diagnostic():string;
  stop():Promise<void>;
}
export interface AcpTransportFactory{
  open(options:AgentSessionOptions):Promise<AcpProcessTransport>;
}
