import { MemoryConstraintGuard } from '../../dist/runtime/memory/memory-constraint-guard.js';
// One isolated event loop and SQLite connection per competing task. No network or real mailbox.
import { parentPort, workerData } from 'node:worker_threads';
import { createSqliteStorage } from '../../dist/adapters/storage/sqlite-database.js';
import { EventBus } from '../../dist/kernel/event-bus.js';
import { TaskApprovalGate } from '../../dist/runtime/permissions/task-approval-gate.js';
import { ResourceLockManager } from '../../dist/runtime/tasks/resource-lock.js';
import { TaskStoreService } from '../../dist/runtime/tasks/task-store-service.js';
import { ExternalActionGuard } from '../../dist/runtime/tasks/external-action-guard.js';
import { createInternalToolHandlers } from '../../dist/runtime/internal-tool-handlers.js';
const {dir,dbFile,taskId,identity,mail,flag}=workerData;
const a=new Int32Array(flag),s=createSqliteStorage(dbFile,dir),bus=new EventBus(),tasks=new TaskStoreService(s.tasks,bus);
const gate=new TaskApprovalGate(s.tasks,s.approvals,new ResourceLockManager(s.locks),{notify:async()=>{}},bus,dir,undefined,{
  mailMandates:s.mailMandates,senderIdentity:()=>identity,checkMemoryConstraint:i=>new MemoryConstraintGuard({localConstraints:s.localConstraints}).checkAction(i)});
const task=s.tasks.getById(taskId),active={task,resourceKeys:[],traceEvents:[],onLocksReleased(){},signal:new AbortController().signal};
gate.bindActiveTaskLookup(id=>id===taskId?active:undefined);
const guard=new ExternalActionGuard({repo:s.actions,mailMandates:s.mailMandates,eventBus:bus});
const h=createInternalToolHandlers({workspaceDir:dir,tasks,actionGuard:guard,authorizeToolCall:gate.authorizeToolCall.bind(gate),
  email:{senderIdentity:()=>identity,sendEmail:async input=>{
    Atomics.add(a,1,1);return {ok:true,accountId:input.account,from:identity.email,to:input.to,accepted:input.to,rejected:[],messageId:taskId};
  }}});
parentPort.postMessage('ready');
try {
  if(Atomics.wait(a,0,0,10000)==='timed-out') throw Error('Barrier timeout');
  await h.emailSend(mail,{lane:'task',taskId});parentPort.postMessage({ok:true});
} catch(e) { parentPort.postMessage({ok:false,reason:e.message}); }
finally { gate.dispose();s.close(); }
