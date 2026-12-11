import { mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';

export const FLEET_MAP_SCHEMA_VERSION = 1;

const isValidCoordinate = (value, min, max) =>
  typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max;

const validateFreshness = (item, label, errors) => {
  if ('observedAt' in item && item.observedAt !== null &&
    (typeof item.observedAt !== 'string' || Number.isNaN(Date.parse(item.observedAt)))) {
    errors.push(`${label}.observedAt must be null or a parseable date string`);
  }
  if ('stale' in item && typeof item.stale !== 'boolean') {
    errors.push(`${label}.stale must be a boolean`);
  }
};

export function validateFleetMap(payload) {
  const errors = [];

  try {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      return { ok: false, errors: ['payload must be an object'] };
    }

    if (payload.schemaVersion !== FLEET_MAP_SCHEMA_VERSION) {
      errors.push(`schemaVersion must be ${FLEET_MAP_SCHEMA_VERSION}`);
    }
    if (typeof payload.generatedAt !== 'string' || Number.isNaN(Date.parse(payload.generatedAt))) {
      errors.push('generatedAt must be a parseable date string');
    }
    if (typeof payload.lanesSource !== 'string') {
      errors.push('lanesSource must be a string');
    }

    const layers = payload.layers;
    if (!layers || typeof layers !== 'object' || Array.isArray(layers)) {
      errors.push('layers must be an object');
    }
    const edge = Array.isArray(layers?.edge) ? layers.edge : [];
    const origin = Array.isArray(layers?.origin) ? layers.origin : [];
    const local = Array.isArray(layers?.local) ? layers.local : [];
    const unresolved = Array.isArray(layers?.unresolved) ? layers.unresolved : [];

    if (!Array.isArray(layers?.edge)) errors.push('layers.edge must be an array');
    if (!Array.isArray(layers?.origin)) errors.push('layers.origin must be an array');
    if ('local' in (layers ?? {}) && !Array.isArray(layers.local)) errors.push('layers.local must be an array');
    if (!Array.isArray(layers?.unresolved)) errors.push('layers.unresolved must be an array');

    edge.forEach((pin, index) => {
      validateFreshness(pin ?? {}, `layers.edge[${index}]`, errors);
      if (pin?.plane !== 'EDGE') errors.push(`layers.edge[${index}].plane must be EDGE`);
      if (typeof pin?.lane !== 'string') errors.push(`layers.edge[${index}].lane must be a string`);
      if (!isValidCoordinate(pin?.lat, -90, 90)) errors.push(`layers.edge[${index}].lat must be a finite coordinate in [-90,90]`);
      if (!isValidCoordinate(pin?.lon, -180, 180)) errors.push(`layers.edge[${index}].lon must be a finite coordinate in [-180,180]`);
    });

    const originConfidences = new Set(['ANCHORED', 'CORROBORATED', 'INDICATED']);
    origin.forEach((pin, index) => {
      validateFreshness(pin ?? {}, `layers.origin[${index}]`, errors);
      if (pin?.plane !== 'ORIGIN') errors.push(`layers.origin[${index}].plane must be ORIGIN`);
      if (typeof pin?.lane !== 'string') errors.push(`layers.origin[${index}].lane must be a string`);
      if (!isValidCoordinate(pin?.lat, -90, 90)) errors.push(`layers.origin[${index}].lat must be a finite coordinate in [-90,90]`);
      if (!isValidCoordinate(pin?.lon, -180, 180)) errors.push(`layers.origin[${index}].lon must be a finite coordinate in [-180,180]`);
      if (!originConfidences.has(pin?.confidence)) {
        errors.push(`layers.origin[${index}].confidence must be ANCHORED, CORROBORATED, or INDICATED`);
      }
    });

    local.forEach((pin, index) => {
      validateFreshness(pin ?? {}, `layers.local[${index}]`, errors);
      if (pin?.plane !== 'LOCAL') errors.push(`layers.local[${index}].plane must be LOCAL`);
      if (typeof pin?.lane !== 'string') errors.push(`layers.local[${index}].lane must be a string`);
      if (!isValidCoordinate(pin?.lat, -90, 90)) errors.push(`layers.local[${index}].lat must be a finite coordinate in [-90,90]`);
      if (!isValidCoordinate(pin?.lon, -180, 180)) errors.push(`layers.local[${index}].lon must be a finite coordinate in [-180,180]`);
    });

    unresolved.forEach((item, index) => {
      validateFreshness(item ?? {}, `layers.unresolved[${index}]`, errors);
      if (typeof item?.lane !== 'string') errors.push(`layers.unresolved[${index}].lane must be a string`);
      if (typeof item?.confidence !== 'string') errors.push(`layers.unresolved[${index}].confidence must be a string`);
    });

    if (!Array.isArray(payload.lanes)) errors.push('lanes must be an array');
    const lanes = Array.isArray(payload.lanes) ? payload.lanes : [];
    lanes.forEach((lane, index) => validateFreshness(lane ?? {}, `lanes[${index}]`, errors));
    const summary = payload.summary;
    if (!summary || typeof summary !== 'object' || Array.isArray(summary)) {
      errors.push('summary must be an object');
    } else {
      if (summary.totalLanes !== payload.lanes?.length) errors.push('summary.totalLanes must equal lanes.length');
      if (summary.edgePins !== edge.length) errors.push('summary.edgePins must equal layers.edge.length');
      if (summary.originPins !== origin.length) errors.push('summary.originPins must equal layers.origin.length');
      if ('localPins' in summary && summary.localPins !== local.length) {
        errors.push('summary.localPins must equal layers.local.length');
      }
      if (summary.unresolvedOrigin !== unresolved.length) {
        errors.push('summary.unresolvedOrigin must equal layers.unresolved.length');
      }
      if ('staleLanes' in summary && summary.staleLanes !== lanes.filter((lane) => lane?.stale === true).length) {
        errors.push('summary.staleLanes must equal lanes with stale === true');
      }
    }
  } catch (error) {
    errors.push(`payload validation failed: ${error?.message ?? String(error)}`);
  }

  return { ok: errors.length === 0, errors };
}

export function writeFeedFile(file, payload) {
  const temp = `${file}.tmp-${process.pid}`;
  try {
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(temp, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
    renameSync(temp, file);
  } catch (error) {
    try {
      rmSync(temp, { force: true });
    } catch {
      // Preserve the original write or rename error.
    }
    throw error;
  }
}
