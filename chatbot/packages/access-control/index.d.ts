export interface Actor {id:string;key:string;kind:'user';owner:boolean;agentId:string;sessionKey:string;accountId:'default'}
export class AccessError extends Error {code:string;constructor(code?:string)}
export const HARD_DENIED_TOOLS: readonly ['message', 'gateway'];
export const BLOCKED_BUILTINS_IN_EXPERIMENTAL: readonly ['message', 'gateway', 'cron', 'nodes', 'canvas', 'sessions_send', 'tts'];
export interface ToolPolicyOptions {
  experimentalToolRegistry?: {plugins: Record<string, {enabled: boolean; tools?: string[]; allowUnlistedTools?: boolean}>};
  detail?: {experimental_plugin?: boolean};
}
export function assertToolAccess(ctx:unknown,cfg:unknown,name:string,args?:unknown,options?:ToolPolicyOptions):Actor;
export function toolPolicyDecision(event:{toolName:string;params?:unknown},ctx:unknown,cfg:unknown,options?:ToolPolicyOptions):{block:true;blockReason:string}|undefined;
export interface Subject {qq:string;role:'owner'|'member';enabled:boolean;permissions:Record<string,boolean>}
export function activeSubject(cfg:unknown,qq:string,permission:string):Subject;
export function primaryOwner(cfg:unknown):Subject;
export function sessionFor(subject:Subject):string;
