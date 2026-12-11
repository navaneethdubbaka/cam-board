import { detectedItemSchema, type DetectedItem, type VisionResult } from '@cam-board/shared';

const itemTypes = new Set(['task', 'calendar_event', 'reminder', 'note', 'unknown']);
const priorities = new Set(['low', 'normal', 'high', 'urgent']);

export class InvalidVisionResponseError extends Error {}

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function quoted(value: unknown): string {
  return typeof value === 'string' ? `'${value}'` : JSON.stringify(value);
}

function validExplicitDate(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const text = value.trim();
  const match = /^(\d{4})-(\d{2})-(\d{2})(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/.exec(text);
  if (!match || Number.isNaN(Date.parse(text))) return false;
  const date = new Date(`${match[1]}-${match[2]}-${match[3]}T00:00:00.000Z`);
  return date.getUTCFullYear() === Number(match[1]) && date.getUTCMonth() + 1 === Number(match[2]) && date.getUTCDate() === Number(match[3]);
}

function coerceItem(value: unknown): { item: DetectedItem; coercedItemType: boolean } {
  const source = record(value);
  const ambiguities = Array.isArray(source?.ambiguities) ? source.ambiguities.filter((x): x is string => typeof x === 'string') : [];
  const note = (message: string) => ambiguities.push(message);
  if (source?.ambiguities !== undefined && !Array.isArray(source.ambiguities)) note('invalid ambiguities replaced with an empty list');

  const originalText = nonEmptyString(source?.original_text) ?? nonEmptyString(source?.normalized_title) ?? 'Unrecognized whiteboard item';
  const normalizedTitle = nonEmptyString(source?.normalized_title) ?? originalText;
  if (!source) note('item was not an object; coerced to note');
  if (!nonEmptyString(source?.original_text)) note('invalid original_text replaced from available item text');
  if (!nonEmptyString(source?.normalized_title)) note('invalid normalized_title replaced from available item text');

  const suppliedType = source?.item_type;
  const coercedItemType = !itemTypes.has(suppliedType as string);
  const itemType = coercedItemType ? 'note' : suppliedType as DetectedItem['item_type'];
  if (coercedItemType) note(suppliedType === undefined ? 'missing item_type coerced to note' : `item_type ${quoted(suppliedType)} coerced to note`);

  const suppliedPriority = source?.priority;
  const priority = priorities.has(suppliedPriority as string) ? suppliedPriority as DetectedItem['priority'] : 'normal';
  if (suppliedPriority !== undefined && !priorities.has(suppliedPriority as string)) note(suppliedPriority === null ? 'priority null coerced to normal' : `priority ${quoted(suppliedPriority)} coerced to normal`);

  const dateField = (name: 'due' | 'explicit_date_time') => {
    const supplied = source?.[name];
    if (supplied === undefined || supplied === null) return null;
    if (validExplicitDate(supplied)) return supplied.trim();
    note(`unparseable ${name} replaced with null`);
    return null;
  };

  const suppliedConfidence = source?.confidence;
  let confidence = typeof suppliedConfidence === 'number' && Number.isFinite(suppliedConfidence) && suppliedConfidence >= 0 && suppliedConfidence <= 1 ? suppliedConfidence : 0.5;
  if (suppliedConfidence !== undefined && confidence === 0.5 && suppliedConfidence !== 0.5) note('invalid confidence replaced with 0.5');
  if (coercedItemType) confidence = Math.min(confidence, 0.5);

  const suppliedDuration = source?.estimated_duration_minutes;
  const estimatedDuration = typeof suppliedDuration === 'number' && Number.isInteger(suppliedDuration) && suppliedDuration > 0 ? suppliedDuration : null;
  if (suppliedDuration !== undefined && estimatedDuration === null) note('invalid estimated_duration_minutes replaced with null');

  const suppliedCompleted = source?.completed;
  const completed = typeof suppliedCompleted === 'boolean' ? suppliedCompleted : false;
  if (suppliedCompleted !== undefined && typeof suppliedCompleted !== 'boolean') note('invalid completed replaced with false');

  const suppliedBbox = record(source?.bbox);
  const bbox = suppliedBbox && typeof suppliedBbox.x === 'number' && typeof suppliedBbox.y === 'number' && typeof suppliedBbox.width === 'number' && suppliedBbox.width > 0 && typeof suppliedBbox.height === 'number' && suppliedBbox.height > 0
    ? { x: suppliedBbox.x, y: suppliedBbox.y, width: suppliedBbox.width, height: suppliedBbox.height }
    : null;
  if (source?.bbox !== undefined && source.bbox !== null && !bbox) note('invalid bbox replaced with null');

  const suggestedActions = Array.isArray(source?.suggested_actions) ? source.suggested_actions.filter((x): x is string => typeof x === 'string') : [];
  if (source?.suggested_actions !== undefined && !Array.isArray(source.suggested_actions)) note('invalid suggested_actions replaced with an empty list');

  const item = detectedItemSchema.parse({
    original_text: originalText,
    normalized_title: normalizedTitle,
    description: typeof source?.description === 'string' ? source.description : '',
    item_type: itemType,
    explicit_date_time: dateField('explicit_date_time'),
    due: dateField('due'),
    estimated_duration_minutes: estimatedDuration,
    priority,
    completed,
    confidence,
    bbox,
    ambiguities,
    suggested_actions: suggestedActions
  });
  return { item, coercedItemType };
}

export function parseVisionResult(rawText: string, scanId: string): { result: VisionResult; coercedItemCount: number } {
  let payload: unknown;
  try {
    payload = JSON.parse(rawText);
  } catch {
    throw new InvalidVisionResponseError('model response was not JSON');
  }
  const envelope = record(payload);
  if (!envelope || !Array.isArray(envelope.detected_items)) throw new InvalidVisionResponseError('model response did not contain a detected_items array');

  const imageQuality = record(envelope.image_quality);
  const score = typeof imageQuality?.score === 'number' && Number.isFinite(imageQuality.score) && imageQuality.score >= 0 && imageQuality.score <= 1 ? imageQuality.score : 0;
  const issues = Array.isArray(imageQuality?.issues) ? imageQuality.issues.filter((x): x is string => typeof x === 'string') : [];
  const items = envelope.detected_items.map(coerceItem);
  return {
    result: { scan_id: scanId, image_quality: { score, issues }, detected_items: items.map(({ item }) => item) },
    coercedItemCount: items.filter(({ coercedItemType }) => coercedItemType).length
  };
}
