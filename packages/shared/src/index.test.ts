import { describe,it,expect } from 'vitest'; import { taskCreateSchema,visionResultSchema } from './index.js';
describe('shared schemas',()=>{it('accepts a manual task',()=>expect(taskCreateSchema.parse({title:'Write tests'}).title).toBe('Write tests'));it('rejects malformed vision output',()=>expect(()=>visionResultSchema.parse({scan_id:'bad'})).toThrow());});
