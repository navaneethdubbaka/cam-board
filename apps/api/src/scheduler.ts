import type { DatabaseSync } from 'node:sqlite'; import { now } from './lib.js';
/** Single persisted authority. It never backfills more than one missed interval. */
export class Scheduler { private timer?:NodeJS.Timeout; private running=false; constructor(private db:DatabaseSync,private run:()=>Promise<void>){}
 start(){this.timer=setInterval(()=>void this.tick(),30_000);void this.tick();} stop(){if(this.timer)clearInterval(this.timer);} async tick(){if(this.running)return;const s=this.db.prepare('SELECT * FROM automation_schedule WHERE id=?').get('default') as any;if(!s?.enabled)return;const due=!s.next_run_at||Date.parse(s.next_run_at)<=Date.now();if(!due)return;this.running=true;try{await this.run();const n=new Date(Date.now()+Number(s.interval_minutes)*60000).toISOString();this.db.prepare('UPDATE automation_schedule SET last_run_at=?,next_run_at=?,updated_at=? WHERE id=?').run(now(),n,now(),'default');}finally{this.running=false;}}
}
