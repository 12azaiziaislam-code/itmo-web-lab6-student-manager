import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

export function createAuditStore(dataDir) {
  const dir = dataDir || '/data';
  const filePath = path.join(dir, 'audit.ndjson');
  const events = [];
  const eventIds = new Set();

  mkdirSync(dir, { recursive: true });

  if (existsSync(filePath)) {
    const content = readFileSync(filePath, 'utf8');
    for (const line of content.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const record = JSON.parse(trimmed);
        if (record && record.eventId && !eventIds.has(record.eventId)) {
          eventIds.add(record.eventId);
          events.push(record);
        }
      } catch {
      }
    }
  }

  function addEvent(event) {
    const id = String(event.eventId);
    if (eventIds.has(id)) {
      return { added: false };
    }

    const record = {
      eventId: id,
      timestamp: event.timestamp ? String(event.timestamp) : new Date().toISOString(),
      action: String(event.action),
      actor: event.actor ? String(event.actor) : 'system',
      isuId: String(event.isuId),
      fullName: event.fullName ? String(event.fullName) : '',
      details: event.details ? String(event.details) : ''
    };

    appendFileSync(filePath, JSON.stringify(record) + '\n', 'utf8');
    eventIds.add(id);
    events.push(record);

    return { added: true, record };
  }

  function getEvents(params = {}) {
    const actionFilter = typeof params.action === 'string' ? params.action.trim().toUpperCase() : '';
    const actorFilter = typeof params.actor === 'string' ? params.actor.trim().toLowerCase() : '';
    const searchFilter = typeof params.search === 'string' ? params.search.trim().toLowerCase() : '';
    const limit = Math.max(1, Math.min(Number(params.limit) || 50, 200));
    const offset = Math.max(0, Number(params.offset) || 0);

    const filtered = [];
    for (let i = events.length - 1; i >= 0; i -= 1) {
      const item = events[i];
      if (actionFilter && item.action.toUpperCase() !== actionFilter) continue;
      if (actorFilter && !item.actor.toLowerCase().includes(actorFilter)) continue;
      if (searchFilter) {
        const haystack = `${item.isuId} ${item.fullName} ${item.actor} ${item.action} ${item.details}`.toLowerCase();
        if (!haystack.includes(searchFilter)) continue;
      }
      filtered.push(item);
    }

    return {
      items: filtered.slice(offset, offset + limit),
      total: filtered.length
    };
  }

  return {
    addEvent,
    getEvents
  };
}
