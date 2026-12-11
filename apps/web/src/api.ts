let csrfToken = '';
export const setCsrf = (value:string) => { csrfToken = value; };
export class ApiError extends Error { status:number; constructor(status:number,message:string){super(message);this.status=status;} }
export async function api<T>(path:string, init:RequestInit = {}):Promise<T>{
  const headers = new Headers(init.headers);
  if (init.body && !(init.body instanceof FormData) && !headers.has('Content-Type')) headers.set('Content-Type','application/json');
  if (['POST','PUT','PATCH','DELETE'].includes((init.method || 'GET').toUpperCase()) && csrfToken) headers.set('x-csrf-token',csrfToken);
  const response = await fetch('/api/v1' + path,{credentials:'include',...init,headers});
  const body = await response.json().catch(()=>({error:response.statusText}));
  if (!response.ok) throw new ApiError(response.status,body.error || response.statusText);
  return body as T;
}
export async function uploadScan(file:File,applyCalibration=true){ const form = new FormData(); form.append('image',file); form.append('applyCalibration',String(applyCalibration)); return api<{scan:{id:string}}>('/scans',{method:'POST',body:form}); }
export const write = <T>(path:string, method:'POST'|'PUT'|'PATCH'|'DELETE', body?:unknown) => api<T>(path,{method,body:body === undefined ? undefined : JSON.stringify(body)});
