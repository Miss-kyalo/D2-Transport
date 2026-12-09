const express = require('express');
const router = express.Router();
const { GoogleGenAI, Type } = require('@google/genai');
const pool = require('../config/db');
const {
  requireAnyDomainRole,
  stripRestrictedFinanceFields,
  writeAuditLog,
} = require('../middleware/domainAccessMiddleware');

const ALLOWED_INSPECT_ROLES = [
  'Mechanic',
  'GarageLead',
  'Storekeeper',
  'FleetManager',
  'Dispatcher',
  'Auditor',
];

const ALLOWED_MIME_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp']);
const ALLOWED_MODES = new Set(['FAULT_CODE', 'PART_LABEL']);

const PART_LABEL_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    part_name: { type: Type.STRING },
    oem_number: { type: Type.STRING },
    aftermarket_numbers: { type: Type.ARRAY, items: { type: Type.STRING } },
    batch_or_serial: { type: Type.STRING },
    brand_guess: { type: Type.STRING },
    summary: { type: Type.STRING },
  },
  required: ['part_name', 'summary'],
};

const FAULT_CODE_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    fault_codes: { type: Type.ARRAY, items: { type: Type.STRING } },
    likely_system: { type: Type.STRING },
    possible_causes: { type: Type.ARRAY, items: { type: Type.STRING } },
    suggested_parts: { type: Type.ARRAY, items: { type: Type.STRING } },
    severity_suggestion: {
      type: Type.STRING,
      enum: ['LOW', 'MEDIUM', 'HIGH', 'CRITICAL'],
    },
    summary: { type: Type.STRING },
  },
  required: ['fault_codes', 'likely_system', 'severity_suggestion', 'summary'],
};

function normalizeBase64Payload(rawBase64) {
  if (typeof rawBase64 !== 'string') return '';
  const trimmed = rawBase64.trim();
  const match = trimmed.match(/^data:image\/(?:jpeg|png|webp);base64,(.+)$/i);
  return (match ? match[1] : trimmed).replace(/\s+/g, '');
}

function escapeLikePattern(term) {
  const cleaned = String(term).trim().slice(0, 80).replace(/[%_\\]/g, '\\$&');
  return `%${cleaned}%`;
}

router.post(
  '/inspect-image',
  requireAnyDomainRole(...ALLOWED_INSPECT_ROLES),
  async (req, res) => {
    const tenantId = req.tenantId || req.user?.tenant_id || 'default_tenant';
    const actorRoles = req.userRoles || (req.user?.role ? [req.user.role] : []);

    const {
      image_base64,
      mime_type = 'image/jpeg',
      mode = 'FAULT_CODE',
      vehicle_make = null,
      notes = null,
    } = req.body || {};

    const cleanBase64 = normalizeBase64Payload(image_base64);

    if (
      !cleanBase64 ||
      cleanBase64.length > 9_000_000 ||
      !ALLOWED_MIME_TYPES.has(mime_type) ||
      !ALLOWED_MODES.has(mode)
    ) {
      return res.status(400).json({
        error: 'A supported image, MIME type, and inspection mode are required.',
      });
    }

    if (!process.env.GEMINI_API_KEY) {
      return res.status(500).json({ error: 'GEMINI_API_KEY is not configured' });
    }

    const safeMake = typeof vehicle_make === 'string' ? vehicle_make.trim().slice(0, 80) : '';
    const safeNotes = typeof notes === 'string' ? notes.trim().slice(0, 500) : '';

    const isPartLabel = mode === 'PART_LABEL';
    const promptText = isPartLabel
      ? [
          'Extract part details from this heavy commercial truck/trailer part label or box photo.',
          safeMake ? `Vehicle context make: ${safeMake}.` : '',
          safeNotes ? `Mechanic/storekeeper notes: ${safeNotes}.` : '',
          'Return strict JSON with keys: part_name, oem_number, aftermarket_numbers (array), batch_or_serial, brand_guess, summary.',
        ]
          .filter(Boolean)
          .join(' ')
      : [
          'Inspect this heavy-duty commercial truck/trailer fault display, diagnostic readout, or component photo.',
          safeMake ? `Vehicle make: ${safeMake}.` : '',
          safeNotes ? `Mechanic notes: ${safeNotes}.` : '',
          'Return strict JSON with keys: fault_codes (array), likely_system, possible_causes (array), suggested_parts (array of part names/numbers), severity_suggestion (LOW|MEDIUM|HIGH|CRITICAL), summary.',
        ]
          .filter(Boolean)
          .join(' ');

    try {
      const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });
      const response = await ai.models.generateContent({
        model: 'gemini-2.5-flash',
        contents: [
          {
            inlineData: {
              data: cleanBase64,
              mimeType: mime_type,
            },
          },
          promptText,
        ],
        config: {
          responseMimeType: 'application/json',
          responseSchema: isPartLabel ? PART_LABEL_SCHEMA : FAULT_CODE_SCHEMA,
          temperature: 0.2,
        },
      });

      let parsed = {};
      try {
        parsed = JSON.parse(response.text || '{}');
      } catch {
        parsed = { raw_text: response.text };
      }

      let matchedInventory = [];
      const candidateTerms = [
        parsed.oem_number,
        ...(Array.isArray(parsed.aftermarket_numbers) ? parsed.aftermarket_numbers : []),
        ...(Array.isArray(parsed.suggested_parts) ? parsed.suggested_parts : []),
        parsed.part_name,
      ]
        .filter((term) => typeof term === 'string' && term.trim().length > 0)
        .slice(0, 12);

      if (candidateTerms.length > 0) {
        const patterns = candidateTerms.map(escapeLikePattern);
        const invRes = await pool.query(
          `SELECT id, sku, part_name, category, oem_number, aftermarket_equivalents,
                  qty_on_hand, qty_reserved, (qty_on_hand - qty_reserved) AS qty_available,
                  selling_price
           FROM inventory_items
           WHERE tenant_id = $2
             AND (
               part_name ILIKE ANY($1::text[]) ESCAPE '\\'
               OR COALESCE(oem_number, '') ILIKE ANY($1::text[]) ESCAPE '\\'
               OR aftermarket_equivalents::text ILIKE ANY($1::text[]) ESCAPE '\\'
             )
           LIMIT 10`,
          [patterns, tenantId]
        );
        matchedInventory = stripRestrictedFinanceFields(invRes.rows, actorRoles);
      }

      await writeAuditLog(pool, {
        tenantId,
        actorId: req.user?.id || null,
        actorRoles,
        action: 'GARAGE_AI_INSPECT_IMAGE',
        entityType: 'garage_ai_inspection',
        entityId: null,
        reason: safeNotes || null,
        payload: {
          mode,
          mime_type,
          vehicle_make: safeMake || null,
          matched_count: matchedInventory.length,
        },
      });

      return res.json({
        mode,
        extraction: parsed,
        matched_inventory: matchedInventory,
      });
    } catch (error) {
      console.error('Garage AI image inspection failed:', error);
      return res.status(500).json({ error: 'Garage AI image inspection failed.' });
    }
  }
);

module.exports = router;