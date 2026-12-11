import { z } from 'zod';

export const sourceSchema = z.enum(['whiteboard', 'manual', 'hermes']);
export const prioritySchema = z.enum(['low', 'normal', 'high', 'urgent']);
export const taskSchema = z.object({
  id: z.string().uuid(), title: z.string().min(1).max(500), description: z.string().max(10000).default(''),
  source: sourceSchema.default('manual'), priority: prioritySchema.default('normal'), completed: z.boolean().default(false),
  dueAt: z.string().datetime().nullable().optional(), scheduledAt: z.string().datetime().nullable().optional(),
  categoryId: z.string().uuid().nullable().optional(), tags: z.array(z.string().max(64)).default([]), subtasks: z.array(z.object({title:z.string(), completed:z.boolean().default(false)})).default([])
});
export const taskCreateSchema = taskSchema.omit({id:true, completed:true}).partial({description:true,source:true,priority:true,dueAt:true,scheduledAt:true,categoryId:true,tags:true,subtasks:true}).extend({title:z.string().min(1).max(500)});
export const detectedItemSchema = z.object({
  original_text:z.string(), normalized_title:z.string().min(1), description:z.string().default(''),
  item_type:z.enum(['task','calendar_event','reminder','note','unknown']), explicit_date_time:z.string().nullable().optional(), due:z.string().nullable().optional(),
  estimated_duration_minutes:z.number().int().positive().nullable().optional(), priority:prioritySchema.optional(), completed:z.boolean().default(false), confidence:z.number().min(0).max(1),
  bbox:z.object({x:z.number(),y:z.number(),width:z.number().positive(),height:z.number().positive()}).nullable().optional(), ambiguities:z.array(z.string()).default([]), suggested_actions:z.array(z.string()).default([])
});
export const visionResultSchema = z.object({scan_id:z.string().uuid(),image_quality:z.object({score:z.number().min(0).max(1),issues:z.array(z.string()).default([])}),detected_items:z.array(detectedItemSchema)});
export type TaskCreate = z.infer<typeof taskCreateSchema>; export type DetectedItem = z.infer<typeof detectedItemSchema>; export type VisionResult = z.infer<typeof visionResultSchema>;
