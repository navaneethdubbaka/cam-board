import { describe, expect, it } from 'vitest';
import { parseVisionResult } from './vision.js';

describe('vision result parsing', () => {
  it('keeps valid items when an item_type is outside the enum', () => {
    const parsed = parseVisionResult(JSON.stringify({
      detected_items: [
        { original_text: 'WHITEBOARD - WEEK PLAN', normalized_title: 'WHITEBOARD - WEEK PLAN', item_type: 'heading', confidence: 0.94, priority: 'immediate', due: 'next Friday' },
        { original_text: 'Call client Friday 4pm', normalized_title: 'Call client', item_type: 'task', confidence: 0.93, priority: 'high', completed: false }
      ]
    }), '5c3b2a46-7f9d-466d-86c5-c9b7b8061bad');

    expect(parsed.coercedItemCount).toBe(1);
    expect(parsed.result.detected_items).toHaveLength(2);
    expect(parsed.result.detected_items[0]).toMatchObject({ item_type: 'note', confidence: 0.5, priority: 'normal', due: null });
    expect(parsed.result.detected_items[0].ambiguities).toEqual(expect.arrayContaining(["item_type 'heading' coerced to note", "priority 'immediate' coerced to normal", 'unparseable due replaced with null']));
    expect(parsed.result.detected_items[1]).toMatchObject({ item_type: 'task', priority: 'high' });
  });
});
